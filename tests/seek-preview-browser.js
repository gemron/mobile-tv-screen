// Edge and FFmpeg. Optionally exercise the bundled receiver tools via MOBILETV_TEST_TOOLS.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { browserDriver } = require('./browser-driver');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'MobileTV preview '));
process.env.MOBILETV_DATA_DIR = path.join(dir, 'data');
const { createAppServer } = require('../src/server');
const cast = require('../src/services/castState');
const ffmpeg = (args, input) => execFileSync('ffmpeg', ['-loglevel', 'error', ...args], { input, cwd: dir, windowsHide: true });

async function run() {
  let receiver, browser;
  try {
    ffmpeg(['-f', 'lavfi', '-i', 'color=red:s=640x360:r=25:d=8', '-vf',
      "drawbox=color=blue:t=fill:enable='gte(t,4)'", '-c:v', 'libx264', '-g', '50', '-movflags', 'faststart', 'movie.mp4']);
    ffmpeg(['-i', 'movie.mp4', '-c', 'copy', '-hls_time', '2', '-hls_playlist_type', 'vod', 'movie.m3u8']);
    const manifest = path.join(dir, 'movie.m3u8');
    fs.writeFileSync(manifest, fs.readFileSync(manifest, 'utf8').replaceAll('.ts', '.ts?signature=fixture'));
    if (process.env.MOBILETV_TEST_TOOLS) process.env.PATH = process.env.MOBILETV_TEST_TOOLS + path.delimiter + process.env.PATH;
    receiver = await createAppServer({ port: 0, enableDlna: false, enableAirplay: false, enableTvbox: false, enableBilibiliCast: false });
    let downloads = 0;
    receiver.app.use('/fixture', (req, res, next) => {
      if (req.path.endsWith('.ts')) downloads++;
      next();
    }, require('express').static(dir, { maxAge: 60000 }));
    const base = 'http://127.0.0.1:' + receiver.port;
    const play = (file, isLive = false) => cast.setMedia({
      protocol: 'Library', mediaType: 'video', url: base + '/fixture/' + file,
      metadata: { title: '时间轴预览', duration: 8, isLive }, autoPlay: false,
    }).sessionId;
    const frame = (id, position) => fetch(base + '/api/media/preview?sessionId=' + id + '&position=' + position);
    const live = play('movie.m3u8', true);
    assert.equal((await frame(live, 2)).status, 400);
    const hls = play('movie.m3u8');
    assert.equal((await frame(live, 2)).status, 409);
    assert.equal((await frame(hls, -1)).status, 400);
    const playlist = await fetch(base + '/api/proxy?hls=1&url=' + encodeURIComponent(base + '/fixture/movie.m3u8'));
    const urls = (await playlist.text()).split('\n').filter(line => line.startsWith('/api/proxy'));
    assert.ok(urls.length >= 3);
    for (const url of urls) {
      const segment = await fetch(base + url, { headers: { 'X-MobileTV-Prefetch': 'client' } });
      assert.equal(segment.status, 200);
      await segment.arrayBuffer();
    }
    assert.equal(downloads, urls.length);
    const concurrent = await Promise.all([frame(hls, 1.25), frame(hls, 1.25)]);
    for (const res of concurrent) assert.equal(res.status, 200);
    const [a, b] = await Promise.all(concurrent.map(async r => Buffer.from(await r.arrayBuffer())));
    assert.deepEqual(a, b);
    for (const t of [1, 5, 7.9]) {
      const res = await frame(hls, t);
      assert.equal(res.status, 200, 'HLS preview at ' + t + 's, HTTP ' + res.status);
      const bytes = Buffer.from(await res.arrayBuffer());
      const rgb = ffmpeg(['-i', 'pipe:0', '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], bytes);
      assert.ok(rgb[t < 4 ? 0 : 2] > 220, 'HLS frame ' + t + 's ' + [...rgb]);
    }
    const tracks = await fetch(base + '/api/media/tracks?sessionId=' + hls);
    assert.equal(tracks.status, 200, 'HLS track probe');
    await tracks.json();
    const stats = (await fetch(base + '/api/status').then(r => r.json())).playbackTasks;
    assert.ok(stats.joined >= 1 && stats.reuse.segmentHits >= 4);
    assert.equal(downloads, urls.length, 'FFmpeg thumbnails reuse browser HLS downloads');
    console.log('PASS: shared HLS frames, real colors, session, live and invalid input guards');
    play('movie.mp4');
    browser = await browserDriver(path.join(dir, 'browser'));
    await browser.viewport(1280, 720);
    await browser.navigate(base);
    await browser.wait('tvVideo.readyState >= 2 && tvVideo.paused && tvVideo.duration === 8');
    const hover = ratio => browser.evaluate(`(() => {
      const r=seekSlider.getBoundingClientRect();
      seekSlider.dispatchEvent(new PointerEvent('pointermove', { pointerType:'mouse', clientX:r.left + r.width * ${ratio}, bubbles:true }));
      return seekTime.textContent;
    })()`);
    const color = index => browser.wait(`(() => {
      if (seekFrame.hidden || !seekFrame.complete) return false;
      const ctx=document.createElement('canvas').getContext('2d');
      ctx.drawImage(seekFrame, 0, 0, 1, 1);
      return ctx.getImageData(0, 0, 1, 1).data[${index}] > 220;
    })()`, 8000);
    const position = await browser.evaluate('tvVideo.currentTime');
    assert.equal(await hover(0.25), '00:02');
    await color(0);
    assert.equal(await hover(0.75), '00:06');
    await color(2);
    assert.equal(await browser.evaluate('tvVideo.currentTime'), position);
    for (const [w, h] of [[1280, 720], [390, 810], [360, 204], [320, 640]]) {
      await browser.viewport(w, h);
      await hover(w === 1280 ? 0.75 : 0.99);
      await color(2);
      assert.ok(await browser.evaluate(`[seekFrame, btnFullscreen, playerRate, btnPlayPause].every(e=>{
        const r=e.getBoundingClientRect();return r.left>=-1 && r.right<=innerWidth+1 && r.top>=-1 && r.bottom<=innerHeight+1;
      })`), 'controls and image at ' + w);
      if (process.env.PREVIEW_SCREENSHOTS) await browser.screenshot(path.resolve('build', 'preview-' + w + '.png'));
    }
    await browser.evaluate("seekSlider.dispatchEvent(new PointerEvent('pointerleave'))");
    assert.ok(await browser.evaluate("seekPreview.hidden && !seekFrame.hasAttribute('src')"));
    await browser.evaluate("seekFrame.addEventListener('error',()=>window.failedPreview=true)");
    fs.renameSync(path.join(dir, 'movie.mp4'), path.join(dir, 'offline.mp4'));
    await hover(0.5);
    await browser.wait('window.failedPreview && seekFrame.hidden && !seekPreview.hidden && seekTime.textContent==="00:04"');
    console.log('PASS: MP4 hover colors, unchanged playback, narrow layouts, dismissal and time-only fallback');
  } finally {
    await browser?.close();
    await receiver?.close();
    const target = fs.realpathSync(dir);
    assert.equal(path.dirname(target).toLowerCase(), fs.realpathSync(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(target).startsWith('MobileTV preview '));
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
run().catch(err => { console.error(err); process.exitCode = 1; });
