// Run with node tests/hls-buffer-browser.js on Windows with Edge and FFmpeg.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { browserDriver } = require('./browser-driver');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'MobileTV HLS buffer '));
process.env.MOBILETV_DATA_DIR = path.join(dir, 'data');
const { createAppServer } = require('../src/server');
const castState = require('../src/services/castState');

async function run() {
  execFileSync('ffmpeg', ['-loglevel','error','-f','lavfi','-i','testsrc2=size=320x180:rate=25:duration=184',
    '-c:v','libx264','-preset','ultrafast','-g','50','-sc_threshold','0','-hls_time','2','-hls_playlist_type','vod',
    '-hls_segment_filename','part-%03d.ts','main.m3u8'], { cwd: dir, windowsHide: true });
  let active = 0, peak = 0, browser, receiver;
  const requests = [], stopped = [];
  const origin = http.createServer(async (req, res) => {
    const [, mode, file] = req.url.split('/');
    if (file === 'main.m3u8') {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      return res.end(fs.readFileSync(path.join(dir, file)));
    }
    if (!/^part-\d{3}\.ts$/.test(file)) return res.writeHead(404).end();
    const index = Number(file.slice(5, 8));
    requests.push([mode, index]);
    peak = Math.max(peak, ++active);
    res.on('close', () => { active--; if (!res.writableEnded) stopped.push([mode, index]); });
    if (mode === 'jump' && index !== 0 && index !== 60) return;
    if (mode === 'slow' && index >= 2 && index < 11) await delay(2600);
    if (mode === 'retry' && index === 2 && requests.filter(([m,i]) => m === mode && i === index).length === 1) {
      return res.writeHead(403).end('temporary refusal');
    }
    if (res.destroyed) return;
    res.writeHead(200, { 'Content-Type': 'video/mp2t' });
    res.end(fs.readFileSync(path.join(dir, file)));
  });
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  const cast = mode => castState.setMedia({ protocol: 'Library', mediaType: 'video',
    url: 'http://127.0.0.1:' + origin.address().port + '/' + mode + '/main.m3u8', metadata: { title: '分片缓冲测试' } });
  const until = async condition => {
    for (let i = 0; i < 100; i++) { if (condition()) return; await delay(60); }
    throw new Error(JSON.stringify({ requests: requests.slice(-10), stopped, active, peak }));
  };
  try {
    receiver = await createAppServer({ port: 0, enableDlna: false, enableAirplay: false, enableTvbox: false, enableBilibili: false });
    browser = await browserDriver(path.join(dir, 'browser'));
    await browser.navigate('http://127.0.0.1:' + receiver.port);
    await browser.wait('document.readyState === "complete" && window.MobileTVPlayerState');
    await browser.evaluate('window.stalls=0; tvVideo.addEventListener("waiting",()=>{if(tvVideo.currentTime>0.3)window.stalls++})');
    cast('slow');
    await until(() => peak >= 3);
    await browser.wait('tvVideo.currentTime>0.5 && !tvVideo.paused && !hlsTransfer.hidden && parseFloat(hlsSpeed.textContent)>0');
    for (const width of [1366, 1000, 768, 390]) {
      await browser.viewport(width, 780);
      await browser.evaluate('playerStage.dispatchEvent(new MouseEvent("mousemove",{bubbles:true}))');
      const fits = await browser.evaluate(`(() => {
        const r = hlsTransfer.getBoundingClientRect();
        return r.left>=0 && r.right<=innerWidth && r.height>0 &&
          [...document.querySelectorAll('.controls-group, #seekRow')].every(el=>{
            const b=el.getBoundingClientRect(); return b.left>=r.right||b.right<=r.left||b.top>=r.bottom||b.bottom<=r.top;
          });
      })()`);
      assert.ok(fits, 'HUD overlaps controls at ' + width);
      if (width === 1366 || width === 390) await browser.screenshot(path.resolve('data/ui-previews/hls-speed-' + width + '.png'));
    }
    await browser.wait('tvVideo.currentTime>8 && tvVideo.buffered.length && tvVideo.buffered.end(0)-tvVideo.currentTime>120', 20000);
    assert.equal(peak, 3);
    assert.equal(await browser.evaluate('window.stalls'), 0);
    assert.equal(new Set(requests.map(([,index]) => index)).size, requests.length);
    await browser.wait('hlsAhead.textContent.includes("分")');
    console.log('PASS: three concurrent downloads, no duplicate transfers or rebuffering with 2.6s requests for 2s segments, over 120s playable');
    cast('jump');
    await until(() => requests.some(([m,i]) => m === 'jump' && i === 3));
    await browser.wait('tvVideo.currentTime > .1 && tvVideo.currentTime < 2');
    await browser.evaluate('tvVideo.currentTime = 120');
    await until(() => stopped.filter(([m,i]) => m === 'jump' && i < 4).length === 3);
    await until(() => requests.some(([m,i]) => m === 'jump' && i === 63));
    await browser.wait('tvVideo.currentTime >= 120 && tvVideo.readyState >= 2');
    cast('retry');
    await until(() => stopped.filter(([m,i]) => m === 'jump' && i > 60).length === 3);
    await browser.wait('tvVideo.currentTime>0.2 && tvVideo.currentTime<8 && tvVideo.buffered.length && tvVideo.buffered.end(0)>8');
    assert.equal(requests.filter(([m,i]) => m === 'retry' && i === 2).length, 2);
    castState.stop('Test');
    await browser.wait('hlsTransfer.hidden');
    console.log('PASS: seek and session changes cancel outstanding fragments, speculative failures recover and the HUD resets on stop');
  } finally {
    await browser?.close();
    await receiver?.close();
    origin.closeAllConnections();
    await new Promise(resolve => origin.close(resolve));
    const target = fs.realpathSync(dir);
    assert.equal(path.dirname(target).toLowerCase(), fs.realpathSync(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(target).startsWith('MobileTV HLS buffer '));
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
