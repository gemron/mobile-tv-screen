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

async function checkSettings() {
  const { click, evaluate, wait, key, viewport } = browser;
  await click('#btnSettings');
  await wait('settingsDialog.open && !bilibiliCastEnabled.disabled');
  assert.ok(await evaluate('desktopUpdates.hidden'));
  await evaluate('deviceNameInput.focus(); deviceNameInput.value="   "');
  await key('Enter', { text: '\r' });
  await wait('deviceNameInput.getAttribute("aria-invalid")==="true"');
  await evaluate('deviceNameInput.value="起居室"; deviceNameInput.dispatchEvent(new Event("input"))');
  await key('Enter', { text: '\r' });
  await wait('headerDeviceName.textContent==="起居室" && deviceNameStatus.textContent.includes("已保存")');
  await key('Escape');
  // Load the same renderer with an isolated desktop bridge, without installing any files.
  await evaluate(`(async()=>{
    window.mobileTVUpdates = {
      onChange(fn) { this.render = (state) => fn({kind:"installed", currentVersion:"1.11.0", ...state}); },
      request(op) {
        this.last = op;
        if(op==="status") this.render({phase:"idle"});
        if(op==="check") this.render({phase:"checking",checkSource:"page"});
      }
    };
    await import("/js/updates.js");
  })()`);
  await click('#btnSettings');
  await wait('settingsDialog.open && !desktopUpdates.hidden && !bilibiliCastEnabled.disabled');
  await click('#btnUpdateAction');
  assert.ok(await evaluate('btnUpdateAction.disabled && updateStatus.textContent.includes("发布页")'));
  await evaluate('mobileTVUpdates.render({phase:"idle",error:"暂时无法获取版本信息，请检查网络后重试。"})');
  assert.ok(await evaluate('!btnUpdateNotes.hidden && !btnUpdateAction.disabled'));
  await click('#btnUpdateNotes');
  assert.equal(await evaluate('mobileTVUpdates.last'), 'notes');
  for (const [width, height] of [[850, 760], [390, 710], [320, 520]]) {
    await viewport(width, height);
    assert.ok(await evaluate(`settingsDialog.scrollWidth <= settingsDialog.clientWidth &&
      btnSaveName.offsetHeight === deviceNameInput.offsetHeight &&
      btnSaveName.scrollWidth <= btnSaveName.clientWidth &&
      btnUpdateAction.getBoundingClientRect().right <= settingsDialog.getBoundingClientRect().right`));
    if (process.argv.includes('--screenshots')) await browser.screenshot(path.resolve('data/ui-previews', 'settings-' + width + '.png'));
  }
  await viewport(1280, 820);
  await click('#btnUpdateAction');
  assert.equal(await evaluate('mobileTVUpdates.last'), 'check');
  await evaluate('mobileTVUpdates.render({phase:"available",latestVersion:"1.12.0",size:193045737})');
  await click('#btnUpdateAction');
  assert.equal(await evaluate('mobileTVUpdates.last'), 'download');
  await evaluate('mobileTVUpdates.render({phase:"downloading",latestVersion:"1.12.0",downloadSource:"npm",progress:42})');
  assert.ok(await evaluate('!updateProgress.hidden && updateProgress.value===42 && updateStatus.textContent.includes("npm 官方")'));
  await evaluate('mobileTVUpdates.render({phase:"ready",latestVersion:"1.12.0"})');
  assert.ok(await evaluate('updateProgress.hidden && btnUpdateAction.dataset.operation==="apply"'));
  await key('Escape');
}

async function checkSearchHistory() {
  const { evaluate, wait, click, key, viewport, navigate } = browser;
  const terms = ['海上钢琴师', '很长的片名'.repeat(15), ...Array.from({ length: 14 }, (_, i) => '影片 ' + i)];
  const saved = 'mobiletv-search-history';
  await evaluate(`localStorage.setItem('${saved}', JSON.stringify(${JSON.stringify(terms)}))`);
  await navigate('http://127.0.0.1:' + receiver.port + '/?layout');
  await wait('document.readyState === "complete" && !librarySearchHistory.hidden && !libraryExpandSearchHistory.hidden');
  const visible = '[...librarySearchHistoryList.children].filter(el => el.getClientRects().length)';
  const measure = () => evaluate(`(() => {
    const items = ${visible};
    return {
      count: items.length,
      rows: new Set(items.map(el => el.offsetTop)).size,
      overflow: [libraryView,librarySearchHistory,librarySearchHistoryList,librarySearchForm,document.querySelector('.topbar')]
        .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.id || el.className),
    };
  })()`);
  for (const [width,height] of [[1440,900],[1081,700],[740,560],[390,820],[320,640]]) {
    await viewport(width,height);
    await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))');
    const folded = await measure();
    assert.deepEqual(folded.overflow, [], 'Workspace width ' + width);
    assert.equal(folded.rows, 1);
    assert.ok(folded.count > 0 && folded.count < terms.length);
    await evaluate(`${visible}.at(-1).lastElementChild.focus()`);
    await key('Tab');
    assert.ok(await evaluate('document.activeElement === libraryExpandSearchHistory'));
    await key('Enter', { text: '\r' });
    assert.ok(await evaluate(`librarySearchHistoryList.children[${folded.count}].firstElementChild === document.activeElement`));
    const expanded = await measure();
    assert.equal(expanded.count, terms.length);
    assert.ok(expanded.rows > 1);
    assert.deepEqual(expanded.overflow, []);
    await key('Escape');
    assert.deepEqual(await measure(), folded);
  }
  await viewport(1280,820);
  await click('#libraryExpandSearchHistory');
  await click('.search-history-del');
  assert.equal((await measure()).count, 15);
  assert.ok(await evaluate('document.activeElement.matches(".search-history-del")'));
  await click('#libraryClearSearchHistory');
  assert.ok(await evaluate('librarySearchHistory.hidden && !librarySearchUndo.hidden'));
  await click('#libraryUndoClearSearch');
  assert.deepEqual(await evaluate(`JSON.parse(localStorage.getItem('${saved}'))`), terms.slice(1));
  await click('#libraryExpandSearchHistory');
  await click('.search-history-item:last-child .search-history-term');
  await wait('!libraryResetSearch.hidden && !libraryResults.hasAttribute("aria-busy")');
  assert.equal(await evaluate('librarySearch.value'), terms.at(-1));
  assert.equal((await measure()).rows, 1);
  await click('#libraryResetSearch');
  await wait('!libraryResults.hasAttribute("aria-busy")');
  await evaluate(`localStorage.setItem('${saved}', '["短片","电影"]')`);
  await navigate('http://127.0.0.1:' + receiver.port + '/?short');
  await wait('document.readyState === "complete" && !librarySearchHistory.hidden && libraryResults.querySelector(".vod-card")');
  assert.ok(await evaluate('libraryExpandSearchHistory.hidden'));
  assert.equal((await measure()).count, 2);
  console.log('PASS: recent searches fold without scrollbars, keyboard expansion, deletion, undo and reuse');
}

async function checkSwitching() {
  let url, slow, attempts = 0;
  origin = http.createServer((request, response) => {
    const route = new URL(request.url, url).pathname;
    const send = data => response.end(JSON.stringify(data));
    if (route === '/invalid') return response.end('<html>wrong endpoint</html>');
    if (route === '/tv') return send({ lives: [{ name: '精选直播', channels: [
      { name: '演示电视', group: '本地', urls: ['/line/1', '/line/2'] },
    ] }] });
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
  await checkSearchHistory();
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
  assert.ok(await evaluate('librarySavedSource.hidden'));
  await evaluate(`document.querySelector("#libraryLive .subscription-entry input").value=${JSON.stringify(url + '/tv')}`);
  await click('#libraryLive .subscription-entry button');
  await wait('document.querySelector(".live-channel") && librarySavedSource.options.length===1');
  assert.ok(await evaluate('!document.body.classList.contains("casting-active") && libraryLiveSource.selectedOptions[0].textContent==="精选直播"'));
  await checkBackups();
  console.log('PASS: first subscription, failed import, switching away from a slow source, retry and missing channels');
}

async function checkBackups() {
  const { click, wait, evaluate, viewport } = browser;
  await evaluate(`window.backups = {};
    window.originalClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = async function () {
      if (!this.download.startsWith('MobileTV-')) return originalClick.call(this);
      const file = await (await fetch(this.href)).json();
      backups[file.kind] = file;
    };
    window.loadBackup = kind => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([JSON.stringify(backups[kind])], 'backup.json', { type: 'application/json' }));
      libraryBackupFile.files = transfer.files;
      libraryBackupFile.dispatchEvent(new Event('change'));
    };`);
  for (const kind of ['live', 'vod']) {
    if (kind === 'vod') {
      await click('[data-library-nav=vod]');
      await wait('librarySavedSource.options.length===2 && librarySavedSource.selectedIndex===0');
    }
    await click('#libraryManageSources');
    await wait('librarySourcesDialog.open');
    await click('#libraryExportFile');
    await wait('backups.' + kind);
    await evaluate('loadBackup("' + kind + '")');
    await wait('!libraryBackupPreview.hidden');
    for (const width of [960, 390, 320]) {
      await viewport(width, 720);
      assert.ok(await evaluate('librarySourcesDialog.scrollWidth <= librarySourcesDialog.clientWidth + 1 && librarySavedSources.scrollWidth <= librarySavedSources.clientWidth + 1'), kind + ' at ' + width);
      if (process.argv.includes('--screenshots')) await browser.screenshot(path.resolve('data/ui-previews', 'subscriptions-' + kind + '-' + width + '.png'));
    }
    await viewport(1280, 820);
    await click('#libraryConfirmRestore');
    await wait('!librarySourcesDialog.open && !librarySavedSource.disabled');
  }
  assert.ok(await evaluate('backups.live.sources[0].document.lives[0].channels[0].urls.length===2 && backups.vod.sources.length===2'));
  await click('#libraryManageSources');
  await evaluate('loadBackup("live")');
  await wait('librarySourceStatus.classList.contains("error") && libraryBackupPreview.hidden');
  await click('#libraryCloseSources');
  await evaluate('HTMLAnchorElement.prototype.click = originalClick');
  await click('[data-library-nav=live]');
  await wait('document.querySelector(".live-channel") && librarySavedSource.value===backups.live.activeId');
  assert.ok(await evaluate('!document.body.classList.contains("casting-active")'));
  await browser.navigate('http://127.0.0.1:' + receiver.port + '/?restored');
  await wait('document.readyState==="complete" && !libraryLive.hidden && document.querySelector(".live-channel")');
  assert.ok(await evaluate('!document.body.classList.contains("casting-active") && tvVideo.paused'));
  console.log('PASS: independent VOD/live JSON backups, wrong-kind feedback, compact layout and manual live start');
}

async function run() {
  receiver = await createAppServer({ port: 0, enableDlna: false, enableAirplay: false, enableTvbox: false,
    identity: { deviceName: 'MobileTV 客厅' } });
  browser = await browserDriver(path.join(sandbox, 'browser'), { hideScrollbars: false });
  const base = 'http://127.0.0.1:' + receiver.port;
  await browser.navigate(base);
  await browser.wait('document.readyState === "complete" && qrImg.naturalWidth && !expandQr.disabled');
  assert.equal(await browser.evaluate('new URL(mobileUrlText.textContent).port'), String(receiver.port));
  async function layouts(view, theme) {
    for (const [width, height] of [[1280, 820], [1440, 950], [900, 690], [721, 550], [390, 810], [320, 640]]) {
      await browser.viewport(width, height);
      const overflow = await browser.evaluate(`[document.body, document.querySelector('.topbar'), ${view}].filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>e.className)`);
      assert.deepEqual(overflow, [], view + ' ' + width + ': ' + overflow);
      if (process.argv.includes('--screenshots')) {
        await browser.evaluate('Promise.allSettled(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished)).then(() => true)');
        await browser.screenshot(path.resolve('data/ui-previews', view + '-' + theme + '-' + width + '.png'));
      }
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
  await checkSettings();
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
