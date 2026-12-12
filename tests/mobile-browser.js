const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { browserDriver } = require('./browser-driver');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'MobileTV remote '));
process.env.MOBILETV_DATA_DIR = path.join(sandbox, 'data');
const { createAppServer } = require('../src/server');
const castState = require('../src/services/castState');

async function run() {
  let server, browser, screen;
  try {
    server = await createAppServer({ port: 0, enableDlna: false, enableAirplay: false, enableTvbox: false });
    const base = 'http://127.0.0.1:' + server.port;
    browser = await browserDriver(path.join(sandbox, 'browser'));
    const { evaluate, wait, click, key, screenshot, viewport } = browser;
    const shot = async name => {
      await evaluate('Promise.allSettled(document.getAnimations().map(animation => animation.finished)).then(() => true)');
      assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'), 'Overflow on ' + name);
      await screenshot(path.resolve('data/ui-previews/mobile-' + name + '.png'));
    };

    await viewport(390, 844);
    await browser.navigate(base + '/mobile.html');
    await wait('document.querySelector("#wsBadge")?.textContent === "等待大屏就绪"');
    await shot('no-tv');
    screen = new WebSocket(base.replace('http:', 'ws:') + '/ws?role=tv');
    await wait('connectionNotice.hidden && !quickCast.hidden && playback.hidden');
    await shot('idle');
    await click('#quickUrl');
    await wait('document.activeElement === castUrlInput');
    await evaluate('castUrlInput.value = "https://";');
    await click('#btnCastUrl');
    await wait('!urlError.hidden && document.activeElement === castUrlInput');
    await shot('url');
    await evaluate('castUrlInput.value = location.origin + "/movie.mp4"; castUrlInput.dispatchEvent(new Event("input")); castTitleInput.value = "海岸之旅 · 第 1 集"');
    await evaluate('const originalFetch = window.fetch; window.fetch = () => Promise.reject(new Error("offline"))');
    await click('#btnCastUrl');
    await wait('!btnCastUrl.disabled && !urlError.hidden && urlError.textContent.includes("重试")');
    await evaluate('window.fetch = originalFetch');
    await click('#btnCastUrl');
    await wait('!playback.hidden && nowTitle.textContent.includes("海岸之旅") && timeline.hidden');
    const { sessionId } = castState.getSnapshot();
    castState.syncFromPlayer({ sessionId, duration: 5400, position: 1600 });
    await wait('!timeline.hidden && durationLabel.textContent === "01:30:00"');
    await shot('playing');
    await click('#btnPlayPause');
    await wait('nowCaption.textContent === "已暂停"');
    await click('#btnForward');
    await wait('Number(seekBar.value) >= 1615');
    await click('#btnFit');
    await wait('fitLabel.textContent === "填充"');
    await click('#btnMute');
    await wait('btnMute.getAttribute("aria-pressed") === "true"');
    await click('#btnTheme');
    await viewport(520, 900);
    await shot('dark');
    await viewport(320, 568);
    await shot('compact');
    assert.ok(await evaluate('btnStop.getBoundingClientRect().bottom <= innerHeight'));
    await click('#btnStop');
    await wait('!quickCast.hidden && remoteActions.hidden');
    await click('#nav-local');
    await evaluate(`const file = new DataTransfer();
      file.items.add(new File(['test'], 'photo.jpg', { type: 'image/jpeg' }));
      localFileInput.files = file.files;
      localFileInput.dispatchEvent(new Event('change'))`);
    await shot('file');
    await evaluate('btnUploadCast.click(); btnCancelUpload.click()');
    await wait('uploadHint.textContent.includes("取消") && !btnUploadCast.hidden');
    await click('#btnUploadCast');
    await wait('nowTitle.textContent === "photo.jpg" && playback.hidden && !remoteActions.hidden');
    await click('#btnStop');
    await wait('!quickCast.hidden');
    await click('#nav-local');
    await key('ArrowRight');
    await wait('!document.getElementById("tab-mirror").hidden');
    await shot('mirror');
    for (const client of server.wss.clients) client.terminate();
    await wait('!btnReconnect.hidden && !connectionNotice.hidden');
    await click('#btnReconnect');
    await wait('wsBadge.textContent === "等待大屏就绪"');
    console.log('PASS: Edge mobile remote layout, link validation, playback, upload cancellation and retry, keyboard tabs, reconnect');
  } finally {
    screen?.close();
    await browser?.close();
    await server?.close();
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
