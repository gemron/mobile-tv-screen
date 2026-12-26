const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'MobileTV workspace '));
process.env.MOBILETV_DATA_DIR = path.join(sandbox, 'data');
const { createAppServer } = require('../src/server');
const { browserDriver } = require('./browser-driver');
let receiver, browser, origin;

async function checkSwitching() {
  let url, slow, attempts = 0;
  origin = http.createServer((request, response) => {
    const route = new URL(request.url, url).pathname;
    const send = data => response.end(JSON.stringify(data));
    if (route === '/invalid') return response.end('<html>wrong endpoint</html>');
    if (route === '/first' || route === '/second') {
      const sites = (route === '/first' ? ['fast', 'retry'] : ['slow'])
        .map(key => ({ key, name: key, type: 4, api: url + '/' + key }));
      return send({ sites });
    }
    if (route === '/slow') { slow = response; return; }
    if (route === '/retry' && !attempts++) return response.end('invalid response');
    send({ class: [{ type_id: '1', type_name: '电影' }], list: [{ vod_id: '1', vod_name: route }] });
  });
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  url = 'http://127.0.0.1:' + origin.address().port;
  const { key, click, evaluate } = browser;
  const wait = condition => browser.wait(condition, 5000);
  await click('[data-library-nav=vod]');
  await key('/');
  await wait('document.activeElement.matches("#libraryVod .subscription-entry input")');
  await evaluate(`document.activeElement.value=${JSON.stringify(url + '/invalid')}`);
  await key('Enter', { text: '\r' });
  await wait('libraryStatus.classList.contains("error") && !document.querySelector("#libraryVod .subscription-entry button").disabled');
  await evaluate(`document.querySelector("#libraryVod .subscription-entry input").value=${JSON.stringify(url + '/first')}`);
  await click('#libraryVod .subscription-entry button');
  await wait('document.querySelector(".vod-card")?.title==="/fast"');
  await click('#libraryManageSources');
  await evaluate(`librarySourceUrl.value=${JSON.stringify(url + '/second')}`);
  await click('#libraryImport');
  await wait('!librarySourcesDialog.open && !librarySavedSource.disabled && libraryResults.querySelector(".source-skeleton")');
  assert.ok(slow && !slow.destroyed, 'Switching is available while the source is still loading');
  assert.equal(await evaluate('libraryResults.querySelector(".vod-card")'), null);
  await evaluate('librarySavedSource.selectedIndex=0; librarySavedSource.dispatchEvent(new Event("change"))');
  await wait('!libraryResults.hasAttribute("aria-busy") && document.querySelector(".vod-card")?.title==="/fast"');
  assert.ok(slow.destroyed, 'Switching subscriptions stops the previous upstream read');
  await evaluate('librarySite.value="retry";librarySite.dispatchEvent(new Event("change"))');
  await wait('!libraryVerifyRetry.hidden && !libraryResults.querySelector(".source-skeleton")');
  await click('#libraryVerifyRetry');
  await wait('libraryVerifyRetry.hidden && document.querySelector(".vod-card")?.title==="/retry"');
  assert.equal(attempts, 2);
  await click('[data-library-nav=live]');
  await wait('libraryChannelList.querySelector(".library-setup") && !libraryChannelList.querySelector(".live-channel")');
  console.log('PASS: first subscription, failed import, switching away from a slow source, retry and missing channels');
}

async function run() {
  receiver = await createAppServer({ port: 0, enableDlna: false, enableAirplay: false, enableTvbox: false,
    identity: { deviceName: 'MobileTV 客厅' } });
  browser = await browserDriver(path.join(sandbox, 'browser'));
  const base = 'http://127.0.0.1:' + receiver.port;
  await browser.navigate(base);
  await browser.wait('document.readyState === "complete" && qrImg.naturalWidth && !expandQr.disabled');
  assert.equal(await browser.evaluate('new URL(mobileUrlText.textContent).port'), String(receiver.port));
  async function layouts(view, theme) {
    for (const [width, height] of [[1280, 820], [1440, 950], [900, 690], [721, 550], [390, 810], [320, 640]]) {
      await browser.viewport(width, height);
      const overflow = await browser.evaluate(`[document.body, document.querySelector('.topbar'), ${view}].filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>e.className)`);
      assert.deepEqual(overflow, [], view + ' ' + width + ': ' + overflow);
      if (process.argv.includes('--screenshots')) await browser.screenshot(path.resolve('data/ui-previews',view+'-'+theme+'-'+width+'.png'));
    }
    await browser.viewport(1280, 820);
  }
  await layouts('standbyView', 'light');
  await browser.click('#btnTheme');
  await layouts('standbyView', 'dark');
  await browser.click('#expandQr');
  await browser.wait('qrDialog.open && largeQr.naturalWidth && largeQr.src === qrImg.src');
  await browser.key('Escape');
  await browser.wait('!qrDialog.open && document.activeElement === expandQr');
  await browser.click('#openCastGuide');
  await browser.wait('castGuide.open');
  await browser.click('#closeCastGuide');
  await browser.click('#changeNetwork');
  await browser.wait('settingsDialog.open && document.activeElement === ipSelect');
  await browser.key('Escape');
  await browser.click('#openFilmLibrary');
  await browser.wait('!libraryView.hidden && document.querySelector("#libraryVod .library-setup")');
  await layouts('libraryView', 'dark');
  await browser.click('#btnTheme');
  await browser.click('[data-library-nav=live]');
  await browser.wait('document.querySelector("#libraryLive .library-setup")');
  await layouts('libraryView', 'light');
  await checkSwitching();
  await browser.click('#brandHome');
  await browser.key('/');
  await browser.wait('document.activeElement === quickUrlInput');
  await browser.evaluate('quickUrlInput.value="bad-url";quickUrlInput.dispatchEvent(new Event("input"))');
  await browser.key('Enter');
  await browser.wait('quickUrlInput.getAttribute("aria-invalid")==="true"');
  await browser.click('#clearQuickUrl');
  assert.equal(await browser.evaluate('!quickUrlInput.value && !quickUrlInput.hasAttribute("aria-invalid") && document.activeElement===quickUrlInput'),true);
  await browser.click('#playSample');
  await browser.wait('tvVideo.currentTime>0.1 && !tvVideo.paused');
  await browser.click('#btnPlayPause');
  await browser.wait('tvVideo.paused');
  await browser.click('#btnFullscreen');
  await browser.wait('!!document.fullscreenElement');
  await browser.click('#btnFullscreen');
  await browser.wait('!document.fullscreenElement');
  for (const [width,height] of [[1280,820],[825,510],[700,440],[601,480],[560,316],[390,810],[360,204],[320,640]]) {
    await browser.viewport(width,height);
    await browser.click('#playerOptions > summary');
    await browser.wait('playerOptions.open');
    const layout = await browser.evaluate(`(() => {
      const panel=document.querySelector('.player-options-panel').getBoundingClientRect();
      const content=document.querySelector('.player-options-layout'), close=btnClosePlayerOptions.getBoundingClientRect();
      const controls=[btnRewind15,btnPlayPause,btnForward15,btnMute,volumeSlider,playerRate,btnSubtitles,playerOptions,btnFullscreen];
      return {
        fits:panel.left>=0 && panel.right<=innerWidth+1 && panel.top>=0 && panel.bottom<=innerHeight+1,
        overflow:content.scrollWidth-content.clientWidth,
        close:document.elementFromPoint(close.x+close.width/2,close.y+close.height/2)?.closest('button')?.id,
        outside:controls.filter(e=>e.getBoundingClientRect().right>innerWidth+1 || e.getBoundingClientRect().left<0).map(e=>e.id),
        nativeDetail:playerDetail.getBoundingClientRect().width>0,
      };
    })()`);
    assert.deepEqual(layout,{fits:true,overflow:0,close:'btnClosePlayerOptions',outside:[],nativeDetail:false},JSON.stringify({width,height,layout}));
    await browser.key('Escape');
    await browser.wait('!playerOptions.open && document.activeElement===playerOptions.querySelector("summary")');
  }
  await browser.viewport(1280,820);
  console.log('PASS: fullscreen, settings, keyboard focus and compact controls on desktop, narrow and short viewports');
  await browser.evaluate('btnStopCast.click()');
  await browser.wait('!document.body.classList.contains("casting-active")');
  await browser.evaluate(`quickUrlInput.value=${JSON.stringify(base + '/api/sample-video.mp4')}; quickUrlInput.focus()`);
  await browser.key('Enter');
  await browser.wait('tvVideo.currentTime>0.1 && !tvVideo.paused');
  console.log('PASS: workspace layouts, QR, guides, keyboard, validation, sample and link playback in Edge');
}

run().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  await browser?.close();
  if (origin) {
    origin.closeAllConnections();
    await new Promise(resolve => origin.close(resolve));
  }
  await receiver?.close();
  const target = fs.realpathSync(sandbox);
  assert.equal(path.dirname(target).toLowerCase(), fs.realpathSync(os.tmpdir()).toLowerCase());
  assert.ok(path.basename(target).startsWith('MobileTV workspace '));
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
