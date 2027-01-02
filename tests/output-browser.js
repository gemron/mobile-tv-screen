const assert = require('assert/strict');
const { once } = require('events');
const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');
const { fork, execFileSync } = require('child_process');
const { browserDriver } = require('./browser-driver');

const receiving = process.argv[2] === '--receiver';
const sandbox = receiving ? process.argv[3] : fs.mkdtempSync(path.join(os.tmpdir(), 'MobileTV output '));
process.env.MOBILETV_DATA_DIR = path.join(sandbox, receiving ? 'receiver' : 'sender');
const { createAppServer } = require('../src/server');
const controller = require('../src/protocols/dlna-controller');
const options = { port: 0, enableDlna: false, enableAirplay: false, enableTvbox: false, enableBilibiliCast: false };
const origin = port => 'http://127.0.0.1:' + port;

async function receive() {
  const app = await createAppServer(options);
  process.on('disconnect', () => app.close().then(() => process.exit(0)));
  process.send(app.port);
}

async function shot(browser, name) {
  await browser.evaluate('Promise.allSettled(document.getAnimations().filter(a=>a.effect?.getTiming().iterations!==Infinity).map(a=>a.finished)).then(()=>true)');
  assert.ok(await browser.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'Page overflow: ' + name);
  await browser.screenshot(path.resolve('data/ui-previews/output-' + name + '.png'));
}

async function checkLibrary(tv, phone, screen, mp4) {
  const playlist = path.join(sandbox, 'video.m3u8');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-i', mp4, '-c', 'copy', '-t', '30', '-hls_time', '2',
    '-hls_playlist_type', 'vod', playlist], { windowsHide: true });
  const headers = { Referer: 'https://fixture.test/watch' };
  let site;
  const provider = http.createServer((req, res) => {
    const url = new URL(req.url, site);
    if (url.pathname === '/config') return res.end(JSON.stringify({
      sites: [{ key: 'coast', name: '海岸', type: 4, api: site + '/episodes' }],
      lives: [{ name: '电视', url: site + '/channels', headers }],
    }));
    if (url.pathname === '/episodes') return res.end(JSON.stringify(url.searchParams.has('play')
      ? { url: site + '/video.m3u8?ep=' + url.searchParams.get('play'), parse: 0, header: headers }
      : { class: [], list: [{ vod_id: '1', vod_name: '海岸之旅', vod_play_from: '原画', vod_play_url: '第一集$first#第二集$second' }] }));
    if (url.pathname === '/channels') return res.end('#EXTM3U\n#EXTINF:-1,频道一\n' + site + '/video.m3u8?ch=1\n#EXTINF:-1,频道二\n' + site + '/video.m3u8?ch=2\n');
    if (req.headers.referer !== headers.Referer) {
      console.error('Fixture missing Referer on', url.pathname);
      return res.writeHead(403).end();
    }
    if (url.pathname === '/video.m3u8') {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      return res.end(fs.readFileSync(playlist));
    }
    if (/^\/video\d+\.ts$/.test(url.pathname)) {
      res.setHeader('Content-Type', 'video/mp2t');
      return res.end(fs.readFileSync(path.join(sandbox, url.pathname.slice(1))));
    }
    res.writeHead(404).end();
  });
  try {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    site = origin(provider.address().port);
    await tv.viewport(1280, 720);
    await tv.click('[data-library-nav=vod]');
    await tv.evaluate('librarySourceUrl.value=' + JSON.stringify(site + '/config') + ';librarySourceForm.requestSubmit()');
    await tv.wait('document.querySelector(".vod-card")?.title === "海岸之旅"');
    await tv.click('.vod-card');
    await tv.wait('libraryDetail.open && document.querySelectorAll(".episode-button").length === 2');
    await tv.click('.episode-button');
    await tv.wait('!tvVideo.paused && tvVideo.currentTime > 0.3 && !libraryPlayerTools.hidden', 7500);
    await tv.click('#btnOutput');
    await tv.wait('outputDialog.open && document.querySelector(".output-device")');
    await tv.click('.output-device');
    await screen.wait('MobileTVPlayerState()?.metadata.title.includes("第一集") && !tvVideo.paused && tvVideo.currentTime > 0.4');
    await tv.wait('outputStatus.textContent === "正在播放" && !outputStage.hidden && !outputDialog.open');
    await shot(tv, 'vod');
    await screen.evaluate('tvVideo.currentTime=tvVideo.duration-0.4');
    await screen.wait('MobileTVPlayerState()?.metadata.title.includes("第二集") && !tvVideo.paused && tvVideo.currentTime > 0.4', 10000);
    await tv.click('#btnStopCast');
    await tv.wait('!document.body.classList.contains("casting-active")');
    await tv.click('[data-library-nav=live]');
    await tv.evaluate('librarySourceUrl.value=' + JSON.stringify(site + '/config') + ';librarySourceForm.requestSubmit()');
    await tv.wait('document.querySelectorAll(".live-channel").length === 2');
    await tv.click('.live-channel');
    await tv.wait('MobileTVPlayerState()?.protocol === "Live" && !tvVideo.paused && tvVideo.currentTime > 0.3');
    await phone.click('#btnOutput');
    await phone.wait('outputDialog.open && document.querySelector(".output-device")');
    await phone.click('.output-device');
    await screen.wait('MobileTVPlayerState()?.metadata.title === "频道一" && MobileTVPlayerState().metadata.isLive && !tvVideo.paused && tvVideo.currentTime > 0.4');
    await tv.wait('!outputStage.hidden && !libraryPlayerNext.disabled && seekSlider.disabled');
    await shot(tv, 'live');
    await tv.click('#libraryPlayerNext');
    await screen.wait('MobileTVPlayerState()?.metadata.title === "频道二" && !tvVideo.paused && tvVideo.currentTime > 0.4');
    await phone.wait('nowTitle.textContent === "频道二" && timeline.hidden && !btnReturnLocal.hidden');
    await phone.click('#btnStop');
    await screen.wait('tvVideo.paused && !tvVideo.hasAttribute("src")');
    console.log('PASS: authenticated HLS from the library and live menu, automatic next episode, change channel and stop from phone');
  } finally {
    provider.closeAllConnections();
    provider.close();
  }
}

async function run() {
  const receiver = fork(__filename, ['--receiver', sandbox], { windowsHide: true });
  let server, tv, phone, screen;
  try {
    const [port] = await once(receiver, 'message');
    const service = type => ({ type: 'urn:schemas-upnp-org:service:' + type + ':1', url: origin(port) + '/upnp/control/' + type + '1' });
    const device = {
      id: 'local-test', name: '客厅电视 · MobileTV', ip: '127.0.0.1',
      transport: service('AVTransport'), rendering: service('RenderingControl'),
    };
    let scans = 0;
    server = await createAppServer({
      ...options,
      outputNetwork: () => ({ address: device.ip, netmask: '255.0.0.0' }),
      outputController: {
        ...controller,
        async discover() {
          if (++scans === 1) return [];
          if (scans === 2) throw new Error('局域网暂不可用');
          return [device];
        },
      },
    });
    const base = origin(server.port);
    const mp4 = path.join(process.env.MOBILETV_DATA_DIR, 'uploads', 'cast.mp4');
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12', '-t', '90',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '24', '-movflags', 'faststart', mp4], { windowsHide: true });

    tv = await browserDriver(path.join(sandbox, 'tv'));
    phone = await browserDriver(path.join(sandbox, 'phone'));
    screen = await browserDriver(path.join(sandbox, 'screen'));
    await tv.viewport(1280, 720);
    await phone.viewport(390, 844);
    await screen.navigate(origin(port));
    await tv.navigate(base);
    await phone.navigate(base + '/mobile.html');
    await phone.wait('document.querySelector("#connectionNotice")?.hidden && !quickCast.hidden');
    await shot(phone, 'idle');
    await phone.click('#quickUrl');
    await phone.wait('document.activeElement === castUrlInput', 3500);
    await phone.evaluate('castUrlInput.value = location.origin + "/uploads/cast.mp4"; castTitleInput.value = "漫游海岸 · 第 1 集"');
    await phone.click('#btnCastUrl');
    await tv.wait('tvVideo.currentTime > 0 && !btnOutput.hidden');
    await phone.wait('!btnOutput.hidden && !timeline.hidden');
    await tv.click('#btnOutput');
    await tv.wait('outputMessage.textContent.includes("未找到")');
    await shot(tv, 'empty');
    await tv.click('#btnRefreshOutputs');
    await tv.wait('document.querySelector(".output-error").textContent.includes("局域网")');
    await tv.click('#btnRefreshOutputs');
    await tv.wait('document.querySelector(".output-device")');
    await shot(tv, 'devices');
    await tv.click('.output-device');
    await tv.wait('outputStatus.textContent === "正在播放" && !outputDialog.open && !tvVideo.hasAttribute("src") && tvVideo.paused && tvVideo.readyState === 0');
    await phone.wait('nowMeta.textContent.includes("客厅电视") && !btnReturnLocal.hidden && !btnPlayPause.disabled');
    await screen.wait('tvVideo.readyState >= 2 && tvVideo.currentTime > 0 && !tvVideo.paused');
    const url = await screen.evaluate('MobileTVPlayerState().url');
    assert.match(url, /\/api\/output\/media\/.+\/video\.mp4$/);
    await shot(tv, 'connected');
    await shot(phone, 'mobile');
    await phone.click('#btnPlayPause');
    await screen.wait('tvVideo.paused');
    await tv.wait('outputStatus.textContent === "已暂停"');
    await tv.key('l');
    await screen.wait('tvVideo.currentTime >= 10');
    await phone.wait('Number(seekBar.value) >= 10');
    await phone.click('#btnMute');
    await screen.wait('tvVideo.muted');
    await screen.click('#btnPlayPause');
    await tv.wait('outputStatus.textContent === "正在播放"');
    await phone.viewport(320, 568);
    await phone.click('#btnTheme');
    await shot(phone, 'mobile-compact');
    await phone.click('#btnReturnLocal');
    await tv.wait('outputStage.hidden && !tvVideo.paused && tvVideo.currentTime >= 10 && !tvVideo.muted');
    await screen.wait('!tvVideo.hasAttribute("src") && tvVideo.paused');
    assert.equal((await fetch(url)).status, 404);

    await phone.click('#btnOutput');
    await phone.wait('outputDialog.open && document.querySelector(".output-device")');
    await shot(phone, 'mobile-devices');
    await phone.click('.output-device');
    await phone.wait('!outputDialog.open && !btnReturnLocal.hidden && !btnPlayPause.disabled');
    await screen.wait('tvVideo.currentTime >= 10 && !tvVideo.paused');
    await tv.viewport(760, 460);
    await shot(tv, 'compact');
    await tv.click('#btnStopCast');
    await screen.wait('!tvVideo.hasAttribute("src") && tvVideo.paused');
    await phone.wait('btnOutput.hidden && !quickCast.hidden');
    console.log('PASS: two MobileTV servers and three Edge clients, search/retry, real video, bidirectional controls, resume, stop and revocation');
    await checkLibrary(tv, phone, screen, mp4);
  } catch (error) {
    if (phone) await phone.screenshot(path.resolve('data/ui-previews/output-failure.png')).catch(() => {});
    if (tv) await tv.screenshot(path.resolve('data/ui-previews/output-desktop-failure.png')).catch(() => {});
    for (const page of [tv, phone, screen]) {
      if (page) console.error(await page.evaluate('({message:document.querySelector("#outputMessage")?.textContent,error:document.querySelector(".output-error")?.textContent,stage:document.querySelector("#outputStatus")?.textContent,src:document.querySelector("video")?.currentSrc,time:document.querySelector("video")?.currentTime})').catch(() => null));
    }
    throw error;
  } finally {
    await Promise.all([phone?.close(), tv?.close(), screen?.close()]);
    await server?.close();
    if (receiver.connected) receiver.disconnect();
    if (receiver.exitCode == null) await once(receiver, 'exit');
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

(receiving ? receive() : run()).catch(error => { console.error(error); process.exitCode = 1; });
