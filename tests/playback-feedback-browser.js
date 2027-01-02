'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { browserDriver } = require('./browser-driver');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'MobileTV playback feedback '));
process.env.MOBILETV_DATA_DIR = path.join(temp, 'data');
const { createAppServer } = require('../src/server');
const shots = process.argv.includes('--screenshots');
let origin, app, browser;
const frames = Promise.withResolvers();

async function run() {
  const video = path.join(temp, 'fixture.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12:duration=60',
    '-an', '-c:v', 'libx264', '-threads', '1', '-crf', '32', '-preset', 'ultrafast', '-movflags', '+faststart', video],
  { windowsHide: true, timeout: 20000 });
  const { size } = fs.statSync(video);
  const requests = [];
  let source;
  origin = http.createServer(async (req, res) => {
    const url = new URL(req.url, source);
    if (url.pathname.endsWith('.mp4')) {
      await frames.promise;
      if (res.destroyed) return;
      const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
      const start = Number(range?.[1] || 0), end = Math.min(size - 1, Number(range?.[2] || size - 1));
      res.writeHead(range ? 206 : 200, {
        'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': end - start + 1,
        ...(range && { 'content-range': 'bytes ' + start + '-' + end + '/' + size }),
      });
      fs.createReadStream(video, { start, end }).pipe(res);
      return;
    }
    res.setHeader('content-type', 'application/json');
    const episode = url.searchParams.get('play');
    if (episode) {
      const request = {
        episode, closed: false,
        release: () => res.end(JSON.stringify({ url: source + '/' + episode + '.mp4', type: 'mp4', parse: 0 })),
        fail: () => { res.writeHead(403); res.end('{}'); },
      };
      requests.push(request);
      res.on('close', () => { request.closed = true; });
      return;
    }
    res.end(JSON.stringify({ list: [{
      vod_name: '远山来信', vod_id: '1', vod_year: '2026', type_name: '电视剧', vod_area: '中国大陆',
      vod_content: '一封寄往山间小镇的信，串起了三个夏天的故事。',
      vod_play_from: '高清线路', vod_play_url: '第 1 集$one#第 2 集$two#第 3 集$three',
    }] }));
  });
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  source = 'http://127.0.0.1:' + origin.address().port;
  fs.mkdirSync(process.env.MOBILETV_DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.MOBILETV_DATA_DIR, 'library-config.json'), JSON.stringify({
    version: 2, activeId: 'sample', sources: [{ id: 'sample', name: '本地测试', url: source, baseUrl: source,
      document: { sites: [{ key: 'test', name: '测试片源', type: 4, api: source + '/api' }] } },
      { id: 'other', name: '其他订阅', url: source + '/other', baseUrl: source,
        document: { sites: [{ key: 'test', name: '其他片源', type: 4, api: source + '/other' }] } }],
  }));
  app = await createAppServer({ port: 0, enableDlna: false, enableAirplay: false, enableTvbox: false, enableBilibili: false });
  browser = await browserDriver(path.join(temp, 'browser'), { hideScrollbars: false });
  const { evaluate: read, viewport, click, key } = browser;
  const wait = expr => browser.wait(expr, 8000);
  const until = async check => {
    for (let i = 0; i < 160; i++) { if (check()) return; await delay(25); }
    throw Error('Unexpected request state: ' + JSON.stringify(requests));
  };
  const shot = async name => {
    if (!shots) return;
    await delay(240);
    await browser.screenshot(path.resolve('data/ui-previews/feedback-' + name + '.png'));
  };
  await viewport(1160, 740);
  await browser.navigate('http://127.0.0.1:' + app.port);
  await wait('document.readyState==="complete" && librarySite.options.length');
  await read('if(document.documentElement.dataset.theme!=="dark")btnTheme.click()');
  await click('[data-library-nav=vod]');
  await wait('document.querySelector(".vod-card")');
  await click('.vod-card');
  await wait('libraryDetail.open && libraryEpisodes.children.length===3');
  const top = await read('libraryEpisodes.getBoundingClientRect().top');
  await click('.episode-button');
  await wait('libraryDetailStatus.classList.contains("is-resolving") && libraryEpisodes.firstElementChild.disabled');
  await until(() => requests.length === 1);
  assert.ok(Math.abs(await read('libraryEpisodes.getBoundingClientRect().top') - top) < 2, 'Episode grid shifted');
  await shot('selection');
  await viewport(360, 630);
  await read('btnTheme.click()');
  await shot('selection-small');
  assert.ok(await read('libraryDetail.scrollWidth <= libraryDetail.clientWidth && document.querySelector(".episode-cancel").getBoundingClientRect().right <= innerWidth'));
  await read('btnTheme.click()');
  await viewport(1160, 740);
  await click('.episode-cancel');
  await until(() => requests[0].closed);
  await wait('!libraryEpisodes.firstElementChild.disabled && !libraryDetailStatus.textContent');
  await click('.episode-button');
  await until(() => requests.length === 2);
  requests[1].release();
  await wait('!libraryDetail.open && playerStage.classList.contains("is-starting") && !startupTitle.hidden');
  await wait('!startupHint.hidden');
  await shot('starting');
  await viewport(360, 630);
  await shot('starting-small');
  await browser.wait('!btnRetryStream.hidden && startupHint.textContent.includes("重新加载")', 9500);
  await shot('slow');
  const openingSession = await read('MobileTVPlayerState().sessionId');
  // Emulate browsers that require a muted first play after an asynchronous request.
  await read('tvVideo.play = function(){ delete this.play; return Promise.reject(new DOMException("Blocked", "NotAllowedError")); }; void 0');
  await click('#btnRetryStream');
  await wait('btnRetryStream.hidden && startupHint.hidden && !startupTitle.hidden && tvVideo.muted');
  assert.ok(!await read('bufferingPill.textContent.includes("已自动静音")'), 'Do not announce playback before the first frame');
  assert.equal(await read('MobileTVPlayerState().sessionId'), openingSession, 'Retry reloads the current media only');
  await viewport(1160, 740);
  frames.resolve();
  await wait('tvVideo.currentTime>0.3 && !tvVideo.paused && !playerStage.classList.contains("is-starting") && btnRetryStream.hidden');
  await wait('bufferingPill.textContent.includes("已自动静音") && tvVideo.muted');
  await key('x');
  await wait('!tvVideo.muted && !bufferingPill.classList.contains("show")');
  const session = await read('MobileTVPlayerState().sessionId');
  console.log('PASS: inline selection, cancel, delayed first frame, reload and autoplay fallback');
  await read('libraryChooseEpisode.click()');
  await wait('libraryDetail.open && libraryEpisodes.querySelector("[aria-current]")');
  await click('.episode-button:nth-child(3)');
  await until(() => requests.length === 3);
  await wait('!libraryDetail.open && !libraryPlayNotice.hidden && libraryPlayTarget.textContent.includes("第 3 集")');
  await read('skipIntro.value="0";skipEnding.value="5";skipEnabled.checked=true;skipForm.requestSubmit();libraryAutoNext.checked=true;tvVideo.currentTime=54.25');
  await wait('tvVideo.currentTime >= 54 && !tvVideo.seeking');
  const start = await read('tvVideo.currentTime');
  await read('window.dispatchEvent(new Event("mobiletv-media-ended"))');
  await shot('switch');
  await delay(550);
  await wait('tvVideo.currentTime>55.45 && !tvVideo.paused');
  assert.equal(requests.length, 3, 'Neither ending nor the outro skip overrides the current selection');
  assert.ok(await read('tvVideo.currentTime') > start + .2, 'Old episode keeps playing during resolution');
  await read('skipEnding.value="0";skipForm.requestSubmit();tvVideo.currentTime=2');
  await viewport(360, 630);
  await shot('switch-small');
  await viewport(620, 340);
  await shot('switch-landscape');
  assert.ok(await read('libraryPlayCancel.getBoundingClientRect().bottom < seekRow.getBoundingClientRect().top'));
  await viewport(360, 630);
  await key('Escape');
  await until(() => requests[2].closed);
  await wait('libraryPlayNotice.hidden && !tvVideo.paused');
  await viewport(1160, 740);
  await key('n');
  await wait('!libraryPlayNotice.hidden && libraryPlayerNext.disabled');
  await until(() => requests.length === 4);
  await key('n');
  await delay(950);
  assert.equal(requests.length, 4, 'Repeated shortcut did not create duplicate requests');
  await click('#libraryPlayCancel');
  await until(() => requests[3].closed);
  assert.equal(await read('MobileTVPlayerState().sessionId'), session);
  await wait('!libraryPlayerNext.disabled && libraryPlayNotice.hidden');
  await key('n');
  await until(() => requests.length === 5);
  requests[4].fail();
  await wait('!libraryPlayRetry.hidden && !libraryPlayNotice.hidden');
  await shot('error');
  assert.equal(await read('MobileTVPlayerState().sessionId'), session);
  await click('#libraryPlayRetry');
  await until(() => requests.length === 6);
  requests[5].release();
  await wait('MobileTVLibraryPlayback()?.index===1 && tvVideo.currentTime>.2 && !tvVideo.paused && libraryPlayNotice.hidden');
  assert.equal(requests.at(-1).episode, 'two');
  console.log('PASS: old episode remains playing, Escape, duplicate clicks, retry and next episode');
  await key('p');
  await until(() => requests.length === 7);
  await key('n');
  await until(() => requests[6].closed && requests.length === 8);
  assert.equal(requests[7].episode, 'three');
  await wait('libraryPlayTarget.textContent.includes("第 3 集") && !libraryPlayerPrevious.disabled');
  // Hold the real IDLE response until the next player is already on screen.
  await read(`
    window.holdStatus = Promise.withResolvers();
    const underlyingFetch = window.fetch;
    window.fetch = async (...args) => {
      if (args[0] !== '/api/status') return underlyingFetch(...args);
      window.fetch = underlyingFetch;
      const response = await underlyingFetch(...args);
      window.heldState = (await response.clone().json()).state.status;
      await holdStatus.promise;
      return response;
    };
    btnStopCast.click();
  `);
  await wait('!document.body.classList.contains("casting-active") && libraryPlayNotice.hidden && window.heldState==="IDLE"');
  await until(() => requests[7].closed);
  await read('librarySavedSource.value="other"; librarySavedSource.dispatchEvent(new Event("change"))');
  await wait('!librarySavedSource.disabled && librarySite.selectedOptions[0].textContent.includes("其他片源")');
  const activeSource = () => read('fetch("/api/library/config").then(res=>res.json()).then(config=>config.sourceId)');
  await click('[data-library-shelf=history]');
  await wait('document.querySelector(".collection-open")');
  await click('.collection-open');
  await until(() => requests.length === 9);
  await wait('!libraryPlayNotice.hidden && libraryPlayTarget.textContent.includes("远山来信")');
  await shot('history');
  await click('#libraryPlayCancel');
  await until(() => requests[8].closed);
  await wait('libraryPlayNotice.hidden && !document.querySelector(".collection-open").disabled && !document.body.classList.contains("casting-active")');
  assert.equal(await activeSource(), 'other', 'Cancel keeps the existing subscription');
  await click('.collection-open');
  await until(() => requests.length === 10);
  requests[9].fail();
  await wait('!libraryPlayNotice.hidden && !libraryPlayRetry.hidden');
  assert.equal(await activeSource(), 'other', 'A failed resume keeps the existing subscription');
  await click('#libraryPlayRetry');
  await until(() => requests.length === 11);
  requests[10].release();
  await wait('MobileTVLibraryPlayback()?.index===1 && librarySavedSource.value==="sample" && tvVideo.currentTime>.3 && !tvVideo.paused');
  assert.equal(await activeSource(), 'sample');
  const resumedPosition = await read('tvVideo.currentTime');
  await read('holdStatus.resolve()');
  await wait('tvVideo.currentTime > ' + (resumedPosition + .35) + ' && !tvVideo.paused && MobileTVLibraryPlayback()?.index===1');
  await read('btnStopCast.click()');
  await wait('!document.body.classList.contains("casting-active") && librarySavedSource.value==="other" && !libraryView.inert');
  assert.equal(await activeSource(), 'other', 'Return restores the originating subscription');
  // Return before the config refresh completes, then release its stale response.
  await click('.collection-open');
  await until(() => requests.length === 12);
  await read(`
    window.holdConfig = Promise.withResolvers();
    const fetchConfig = window.fetch;
    window.fetch = async (...args) => {
      if (args[0] !== '/api/library/config') return fetchConfig(...args);
      window.fetch = fetchConfig;
      const response = await fetchConfig(...args);
      window.heldSource = (await response.clone().json()).sourceId;
      await holdConfig.promise;
      return response;
    };
    void 0;
  `);
  requests[11].release();
  await wait('window.heldSource==="sample" && MobileTVLibraryPlayback()?.index===1');
  await read('btnStopCast.click()');
  await wait('!document.body.classList.contains("casting-active") && !libraryView.inert');
  await read('holdConfig.resolve()');
  assert.equal(await activeSource(), 'other', 'A quick return restores the subscription even before the UI updated');
  await delay(150);
  assert.equal(await read('librarySavedSource.value'), 'other', 'A stale config response cannot undo a quick return');
  console.log('PASS: latest selection, stop, cross-subscription cancel/retry, stale IDLE response and quick return');
}

run().catch(async error => {
  console.error(error);
  if (browser && shots) await browser.screenshot(path.resolve('data/ui-previews/feedback-error-debug.png')).catch(() => {});
  process.exitCode = 1;
}).finally(async () => {
  frames.resolve();
  await browser?.close();
  await app?.close();
  origin?.closeAllConnections();
  origin?.close();
  if (path.dirname(temp) === os.tmpdir() && path.basename(temp).startsWith('MobileTV playback feedback ')) {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
  }
});
