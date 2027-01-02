const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const castState = require('../src/services/castState');

const stoppedSession = castState.setMedia({url:'https://fixture.test/video.mp4',protocol:'Library',mediaType:'video',autoPlay:true});
castState.syncFromPlayer({sessionId:stoppedSession.sessionId,status:'PLAYING',position:4,duration:12});
castState.stop('Test');
castState.syncFromPlayer({sessionId:stoppedSession.sessionId,status:'PLAYING',position:5,duration:12});
assert.equal(castState.getSnapshot().status,'IDLE','Telemetry already in flight cannot revive playback after Stop');
assert.equal(castState.getSnapshot().position,0);
assert.equal(castState.getSnapshot().duration,0);
const timedSession=castState.setMedia({url:'https://fixture.test/video.mp4',autoPlay:false});
castState.setDisplayOptions({ playbackRate: 1.25 });
castState.play('Test');
castState.pause('Test');
assert.equal(castState.play('Test').playbackRate, 1.25, 'Resuming the same video keeps the selected rate');
castState.setMediaDuration({sessionId:timedSession.sessionId-1,duration:99});assert.equal(castState.getSnapshot().duration,0,'An old probe cannot change the current movie duration');
castState.setMediaDuration({sessionId:timedSession.sessionId,duration:Infinity});assert.equal(castState.getSnapshot().duration,0);
castState.setMediaDuration({sessionId:timedSession.sessionId,duration:600});assert.equal(castState.getSnapshot().metadata.duration,600);
castState.stop('Test');

// Run the actual TV script with browser boundaries stubbed. Inspect the URL
// handed to the media engine rather than duplicating the routing implementation.
function createPlayer({ hls = false, mpv = null, remuxPlayer = null, now = () => performance.now(), origin = 'http://127.0.0.1:8080', doubleClickMs, fetch = () => new Promise(() => {}) } = {}) {
  const elements = new Map();
  const intervals = [];
  const hlsSources = [];
  const hlsInstances = [];
  const sent = [];
  const timers = new Map();
  let nextTimer = 0;
  const documentEvents = {};
  let fullscreenCalls = 0;
  let socket;
  const makeElement = () => ({
    style: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    listeners: {},
    currentTime: 0,
    duration: NaN,
    buffered: { length: 0 },
    loadCalls: 0,
    playCalls: 0,
    addEventListener(event, handler) { this.listeners[event] = handler; },
    removeAttribute(name) { delete this[name]; },
    load() { this.loadCalls++; this.currentTime = 0; this.duration = NaN; this.error = null; },
    play() { this.playCalls++; this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
    focus() {},
  });
  const document = {
    body: makeElement(),
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement());
      return elements.get(id);
    },
    addEventListener(event, handler) { documentEvents[event] = handler; },
    querySelector() { return null; },
    documentElement: { classList: makeElement().classList, requestFullscreen() { fullscreenCalls += 1; document.fullscreenElement = this; return Promise.resolve(); } },
    exitFullscreen() { fullscreenCalls += 1; document.fullscreenElement = null; return Promise.resolve(); },
  };
  class FakeWebSocket {
    static OPEN = 1;
    constructor() { socket = this; this.readyState = 1; }
    send(data) { sent.push(JSON.parse(data)); }
  }
  class FakeHls {
    static isSupported() { return true; }
    static Events = { MANIFEST_PARSED: 'manifest', LEVEL_LOADED: 'level', ERROR: 'error' };
    static ErrorTypes = { NETWORK_ERROR: 'network', MEDIA_ERROR: 'media' };
    constructor(config) { this.config = config; this.handlers = {}; this.restarts = []; this.recoveries = 0; hlsInstances.push(this); }
    loadSource(url) { hlsSources.push(url); }
    attachMedia() {}
    on(event, handler) { this.handlers[event] = handler; }
    emit(event, data) { this.handlers[event]?.(event, data); }
    startLoad(position) { this.restarts.push(position); }
    recoverMediaError() { this.recoveries++; }
    destroy() { this.destroyed = true; }
  }
  const events = [];
  const context = vm.createContext({
    document, Event,
    window: { addEventListener() {}, dispatchEvent(event) { events.push(event.type); }, mobileTVMpv: mpv, mobileTVDoubleClickMs: doubleClickMs, ...(hls ? { Hls: FakeHls } : {}), ...(remuxPlayer ? { MobileTVRemuxPlayer: remuxPlayer } : {}) },
    location: new URL(origin),
    URL,
    AbortController,
    WebSocket: FakeWebSocket,
    performance: { now },
    setInterval(fn, ms) { intervals.push({ fn, ms }); },
    setTimeout(fn, ms) { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    fetch,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/tv.js'), 'utf8'), context);
  return {
    elements, window: context.window, events,
    hlsSources,
    hlsInstances,
    sent,
    runInterval(ms) { for (const interval of intervals) if (interval.ms === ms) interval.fn(); },
    runTimers(ms) { for (const [id, timer] of [...timers]) if (timer.ms === ms) { timers.delete(id); timer.fn(); } },
    advanceTimers(ms) {
      for (const [id, timer] of [...timers]) {
        timer.ms -= ms;
        if (timer.ms <= 0 && timers.delete(id)) timer.fn();
      }
    },
    seek(position) { socket.onmessage({ data: JSON.stringify({ type: 'command', data: { type: 'seek', position } }) }); },
    progress(data) { socket.onmessage({ data: JSON.stringify({ type: 'progress', data }) }); },
    get fullscreenCalls() { return fullscreenCalls; },
    press(key, options = {}) {
      const event = { key, target: {}, prevented: false, preventDefault() { this.prevented = true; }, ...options };
      documentEvents.keydown(event);
      return event;
    },
    cast(url, streamMode = 'auto', mediaType = 'video', extraState = {}) {
      socket.onmessage({ data: JSON.stringify({ type: 'state', data: {
        sessionId: 1, status: 'PLAYING', url, streamMode, mediaType, metadata: {},
        ...extraState,
      } }) });
      return elements.get(mediaType === 'image' ? 'tvImage' : 'tvVideo');
    },
  };
}

const phonePlaylist = 'http://192.168.1.50:10264/proxy/vod.m3u8?play_id=53&clip_id=1';
const originalPlayer = createPlayer();
const originalUrl = '/api/proxy?headerContext=private&url=' + encodeURIComponent('https://dl-pc-test.drive.quark.cn/original.mp4');
const originalVideo = originalPlayer.cast(originalUrl);
assert.equal(originalVideo.playCalls, 0, 'original files build a reserve before autoplay');
originalVideo.duration = 120;
originalVideo.buffered = { length: 1, start: () => 0, end: () => 12 };
originalPlayer.runTimers(200);
assert.equal(originalVideo.playCalls, 1, 'original playback starts once the short reserve is available');
const bufferedRemux = createPlayer();
const bufferedRemuxVideo = bufferedRemux.cast(originalUrl, 'transcode', 'video', { duration: 7380 });
assert.equal(bufferedRemuxVideo.playCalls, 0, 'protected originals also build a reserve when remuxing');
bufferedRemuxVideo.readyState = 2; bufferedRemuxVideo.videoWidth = 3840;
bufferedRemuxVideo.duration = 1;
bufferedRemuxVideo.buffered = { length: 1, start: () => 0.167, end: () => 1 };
bufferedRemux.runTimers(200);
assert.equal(bufferedRemuxVideo.playCalls, 0, 'a growing fragmented MP4 duration must not be mistaken for the end of the full movie');
bufferedRemuxVideo.buffered = { length: 1, start: () => 0.167, end: () => 3 };
bufferedRemux.runTimers(200);
assert.equal(bufferedRemuxVideo.playCalls, 1, 'a small initial timestamp offset does not block a ready remux buffer');
const matroskaPlayer = createPlayer();
const matroskaVideo = matroskaPlayer.cast(originalUrl, 'auto', 'video', { metadata: { mimeType: 'video/mp4' } });
matroskaVideo.readyState = 2; matroskaVideo.videoWidth = 3840; matroskaVideo.videoHeight = 1600; matroskaVideo.duration = 7380;
matroskaPlayer.runTimers(200);
assert.equal(matroskaVideo.playCalls, 1, 'a decoded first frame can start even when the browser exposes no buffered time range before play');
let bufferClock = 0;
const metadataPlayer = createPlayer({ now: () => bufferClock });
const metadataVideo = metadataPlayer.cast(originalUrl);
metadataVideo.readyState = 1; metadataVideo.duration = 7380;
metadataPlayer.runTimers(200);
assert.equal(metadataVideo.playCalls, 0);
bufferClock = 12001; metadataPlayer.runTimers(200);
assert.equal(metadataVideo.playCalls, 1, 'metadata starts the bounded prebuffer deadline even without buffered ranges');
const missingMkvVideo = createPlayer();
const audioOnlyMkv = missingMkvVideo.cast(originalUrl, 'auto', 'video', { metadata: { mimeType: 'video/x-matroska' } });
audioOnlyMkv.videoWidth = 0; audioOnlyMkv.duration = 7380; audioOnlyMkv.listeners.loadedmetadata();
const compatibleMkv = new URL(audioOnlyMkv.src, 'http://127.0.0.1:8080');
assert.equal(compatibleMkv.pathname, '/api/transcode', 'an MKV with only its audio accepted is remuxed instead of reporting video playback');
const protectedInput = new URL(compatibleMkv.searchParams.get('url'));
assert.equal(protectedInput.pathname, '/api/proxy');
assert.equal(protectedInput.searchParams.get('headerContext'), 'private', 'MKV remux retains the protected parallel input proxy');
const lanPlayer = createPlayer({ origin: 'http://192.168.1.8:8080' });
const lanVideo = lanPlayer.cast(originalUrl, 'transcode');
lanPlayer.seek(40);
const lanInput = new URL(new URL(lanVideo.src, 'http://localhost').searchParams.get('url'));
assert.equal(lanInput.searchParams.get('seekRead'), '1', 'LAN receivers preserve the original read-ahead window during a container index probe');
assert.equal(lanInput.searchParams.get('headerContext'), 'private');
audioOnlyMkv.duration = Infinity; audioOnlyMkv.listeners.loadedmetadata();
assert.equal(missingMkvVideo.elements.get('seekSlider').max, 7380, 'remux retains the original duration for seeking');
assert.equal(audioOnlyMkv.paused, true, 'an unsupported video track cannot silently continue as audio-only playback');
assert.match(missingMkvVideo.elements.get('bufferingPill').textContent, /无法解码/);
const clockMkv = createPlayer();
const clockVideo = clockMkv.cast(originalUrl, 'auto', 'video', { metadata: { mimeType: 'video/x-matroska' } });
clockVideo.videoWidth = 3840; clockVideo.videoHeight = 1608; clockVideo.duration = 7380; clockVideo.listeners.loadedmetadata();
const clockUrl = new URL(clockVideo.src, 'http://127.0.0.1:8080');
assert.equal(clockUrl.pathname, '/api/transcode', 'MKV uses compatible packaging even when native HEVC video metadata is available');
assert.equal(clockUrl.searchParams.get('reencode'), null, '4K video is copied without scaling or re-encoding');
for (const [startPosition, startPositionUnit, expected] of [[133, 'seconds', 133], [0.5, 'auto', 3690]]) {
  const resumedMkv = createPlayer();
  const resumedVideo = resumedMkv.cast(originalUrl, 'auto', 'video', { duration: 7380, startPosition, startPositionUnit, metadata: { mimeType: 'video/x-matroska' } });
  resumedVideo.videoWidth = 3840; resumedVideo.duration = 7380; resumedVideo.listeners.loadedmetadata();
  const resumedUrl = new URL(resumedVideo.src, 'http://127.0.0.1:8080');
  assert.equal(Number(resumedUrl.searchParams.get('start')), expected, 'automatic MKV remux preserves the requested resume position before native seeking');
  resumedVideo.duration = Infinity; resumedVideo.currentTime = 2; resumedVideo.listeners.loadedmetadata();
  resumedVideo.listeners.playing();
  assert.equal(resumedMkv.sent.filter(message => message.type === 'player-telemetry').at(-1).data.position, expected + 2);
}
const joinedMkv = createPlayer();
const joinedVideo = joinedMkv.cast(originalUrl, 'transcode', 'video', { duration: 7380, position: 519, metadata: { mimeType: 'video/x-matroska' } });
assert.equal(new URL(joinedVideo.src, 'http://127.0.0.1:8080').searchParams.get('start'), '519', 'a newly opened player resumes the current session rather than replaying its original start position');
let fpsClock = 0;
const fpsPlayer = createPlayer({ now: () => fpsClock });
const fpsVideo = fpsPlayer.cast('/fixture.mp4','transcode');
fpsVideo.getVideoPlaybackQuality = () => ({ totalVideoFrames: 24, droppedVideoFrames: 5 });
fpsClock = 1000; fpsPlayer.runInterval(1000);
assert.match(fpsPlayer.elements.get('metricPerf').textContent, /FPS: 19 \| 丢帧:21%/, 'FPS counts presented frames rather than including dropped frames');
let syncClock = 0, nextFrame = 0;
const syncPlayer = createPlayer({ now: () => syncClock });
const syncVideo = syncPlayer.cast('/video.mp4', 'auto');
syncVideo.readyState = 4;
syncVideo.videoWidth = 3840;
syncVideo.duration = 3600;
const frameCallbacks = new Map();
syncVideo.requestVideoFrameCallback = callback => { frameCallbacks.set(++nextFrame, callback); return nextFrame; };
syncVideo.cancelVideoFrameCallback = id => frameCallbacks.delete(id);
function videoSample(position, lag, displayDelay = 0) {
  syncVideo.currentTime = position;
  syncClock += 1000;
  syncPlayer.runInterval(1000);
  for (const [id, callback] of [...frameCallbacks]) {
    frameCallbacks.delete(id);
    callback(syncClock, { mediaTime: position - lag, expectedDisplayTime: syncClock - displayDelay });
  }
  return syncVideo.currentTime;
}
assert.equal(videoSample(100, 0.6), 100);
assert.equal(videoSample(101, 0.02), 101, 'An aligned frame resets the persistent-lag test');
assert.equal(videoSample(102, 0.9, 300), 102, 'A delayed JavaScript callback cannot count as video lag');
assert.equal(videoSample(103, 0.6), 103);
assert.equal(videoSample(104, 0.6), 104);
assert.equal(videoSample(105, 0.6), 105, 'A seek outside the existing buffer is never automatic');
syncVideo.buffered = { length: 1, start: () => 0, end: () => 200 };
assert.ok(Math.abs(videoSample(106, 0.65) - 105.85) < 1e-6, 'Sustained frame lag is corrected in the existing buffer');
const syncLoads = syncVideo.loadCalls;
assert.equal(videoSample(107, 0.8), 107);
assert.equal(videoSample(108, 0.8), 108);
assert.equal(videoSample(109, 0.8), 109, 'Recovery cooldown prevents repeated playback interruptions');
assert.equal(syncVideo.loadCalls, syncLoads, 'Resynchronization preserves the source and media engine');
syncClock += 10000;
assert.equal(videoSample(119, 0.8), 119);
assert.equal(videoSample(120, 0.8), 120);
videoSample(121, 0.8);
const syncRemux = new URL(syncVideo.src, 'http://localhost');
assert.equal(syncRemux.pathname, '/api/transcode');
assert.equal(syncRemux.searchParams.get('syncAudio'), '1', 'Recurring lag enables audio-timestamp correction');
assert.equal(syncRemux.searchParams.get('start'), '121', 'A compatible stream resumes at the absolute playback position');
assert.equal(syncRemux.searchParams.get('reencode'), null, 'Audio synchronization preserves the original video');
syncVideo.listeners.error();
assert.equal(syncVideo.src, '/video.mp4', 'A failed synchronization stream restores the original playback route');
const manualPlayer = createPlayer();
const manualVideo = manualPlayer.cast('/video.mp4');
manualVideo.readyState = 4; manualVideo.videoWidth = 3840;
manualVideo.duration = 3600; manualVideo.currentTime = 109;
manualPlayer.elements.get('btnResyncVideo').listeners.click();
const manualSync = new URL(manualVideo.src, 'http://localhost');
assert.equal(manualSync.searchParams.get('syncAudio'), '1', 'The manual synchronization button calibrates audio on the first click');
assert.equal(manualSync.searchParams.get('start'), '109', 'The manual synchronization button preserves the current position');
const selectedCompatible = createPlayer().cast('/video.mp4', 'transcode');
assert.equal(new URL(selectedCompatible.src, 'http://localhost').searchParams.get('syncAudio'), '1', 'Selecting compatible playback also calibrates audio');
syncPlayer.cast('/live.m3u8', 'auto', 'video', { sessionId: 2, metadata: { isLive: true } });
assert.equal(syncPlayer.elements.get('btnResyncVideo').hidden, true);
assert.equal(videoSample(110, 1.2), 110, 'Live playback does not seek to resynchronize');
console.log('PASS: bounded resync, timestamp-corrected fallback for recurring lag, and safe restoration on stream errors');

async function testAudioClockProbe() {
  const requests = [];
  const player = createPlayer({ fetch(url, { signal } = {}) {
    return new Promise(resolve => {
      if (url.startsWith('/api/media/audio-clock?')) requests.push({ url, signal, resolve });
    });
  } });
  function cast(url, sessionId) {
    const video = player.cast(url, 'auto', 'video', { sessionId, metadata: { mimeType: 'video/mp4' } });
    Object.assign(video, { readyState: 4, videoWidth: 3840, duration: 3600, currentTime: 820.5 });
    player.runInterval(1000);
    return video;
  }
  cast('/previous.mp4', 10);
  const video = cast('/current.mp4', 11);
  assert.equal(requests[0].signal.aborted, true);
  requests[0].resolve({ ok: true, json: async () => ({ needsSync: true }) });
  await new Promise(resolve => setImmediate(resolve));
  player.runInterval(1000);
  assert.equal(video.src, '/current.mp4', 'A late clock scan cannot replace new playback');
  assert.equal(requests.length, 2, 'Each source is scanned once');
  assert.ok(requests[1].url.endsWith('sessionId=11'));
  requests[1].resolve({ ok: true, json: async () => ({ needsSync: true }) });
  await new Promise(resolve => setImmediate(resolve));
  video.seeking = true;
  player.runInterval(1000);
  assert.equal(video.src, '/current.mp4', 'An in-progress seek finishes before switching playback');
  video.seeking = false;
  player.runInterval(1000);
  const calibrated = new URL(video.src, 'http://localhost');
  assert.equal(calibrated.searchParams.get('syncAudio'), '1');
  assert.equal(calibrated.searchParams.get('start'), '820.5');
  assert.equal(calibrated.searchParams.get('reencode'), null);
  console.log('PASS: a timestamp scan proactively calibrates the current source without waiting for dropped frames');
}
testAudioClockProbe().catch(error => { console.error(error); process.exitCode = 1; });

fpsVideo.readyState = 4; fpsVideo.videoWidth = 3840; fpsVideo.videoHeight = 1608; fpsVideo.listeners.playing();
const resolutionTelemetry = fpsPlayer.sent.filter(message => message.type === 'player-telemetry').at(-1).data;
assert.equal(resolutionTelemetry.videoWidth, 3840); assert.equal(resolutionTelemetry.videoHeight, 1608);
fpsPlayer.progress({ sessionId: 1, originalBuffer: { active: true, profile: '4K', bytes: 20 * 1048576, maxBytes: 256 * 1048576, targetSeconds: 180 } });
assert.match(fpsPlayer.elements.get('metricBuffer').textContent, /4K.*20 \/ 256 MB/);
assert.equal(fpsPlayer.elements.get('metricBuffer').hidden, false);
const fpsRequest=new URL(fpsVideo.src,'http://localhost').searchParams.get('requestId');
fpsPlayer.progress({sessionId:1,originalBuffer:{active:true,profile:'4K',bytes:20*1048576,maxBytes:512*1048576,contiguousAheadBytes:12*1048576,estimatedAheadSeconds:8,targetSeconds:180},remuxBuffer:{active:true,bytes:80*1048576,maxBytes:128*1048576,buffers:[{requestId:'old-request',start:0,bytes:64*1048576,maxBytes:64*1048576,ranges:[]},{requestId:fpsRequest,start:0,bytes:16*1048576,maxBytes:64*1048576,ranges:[]}]}});
assert.match(fpsPlayer.elements.get('metricRemux').textContent,/16.0 \/ 64 MB/);
assert.match(fpsPlayer.elements.get('metricBuffer').title,/连续缓存 12.0 MB.*约 8 秒/);
fpsPlayer.progress({sessionId:0,remuxBuffer:{active:false}});
assert.equal(fpsPlayer.elements.get('metricRemux').hidden,false,'stale telemetry cannot hide the active remux reserve');
fpsPlayer.progress({ sessionId: 2, originalBuffer: { active: false } });
assert.equal(fpsPlayer.elements.get('metricBuffer').hidden, false, 'stale buffer telemetry cannot hide the active session');
fpsPlayer.seek(200);
assert.equal(fpsPlayer.elements.get('metricBuffer').hidden, false, 'Replacing the output stream keeps the original-file cache readout');
fpsPlayer.cast('', 'auto', 'video', { status: 'IDLE' });
assert.equal(fpsPlayer.elements.get('metricBuffer').hidden, true);
const cancelledOriginal = createPlayer();
const stoppedOriginal = cancelledOriginal.cast(originalUrl);
cancelledOriginal.cast('', 'auto', 'video', { status: 'IDLE' });
cancelledOriginal.runTimers(200);
assert.equal(stoppedOriginal.playCalls, 0, 'a cancelled buffering task cannot restart stopped playback');
const hlsPlayer = createPlayer({ hls: true });
hlsPlayer.cast(phonePlaylist);
assert.strictEqual(hlsPlayer.hlsSources[0], `/api/proxy?url=${encodeURIComponent(phonePlaylist)}`,
  'HLS served by a phone without CORS must load through the receiver proxy');

for (const url of [
  'http://192.168.1.50:10264/video.mp4',
  'http://10.0.0.2/video.mp4',
  'http://172.16.0.2/video.mp4',
  'http://127.0.0.1:9000/video.mp4',
  'http://localhost:8080/video.mp4',
  'https://127.0.0.1:8080/video.mp4',
  '//192.168.1.50:10264/video.mp4',
  'https://media.example/video.mp4',
]) {
  const absoluteUrl = new URL(url, 'http://127.0.0.1:8080/').href;
  assert.strictEqual(createPlayer().cast(url).src, `/api/proxy?url=${encodeURIComponent(absoluteUrl)}`,
    `A different origin must use the proxy: ${url}`);
}

for (const url of ['/uploads/video.mp4', 'http://127.0.0.1:8080/uploads/video.mp4', 'blob:http://127.0.0.1:8080/test']) {
  assert.strictEqual(createPlayer().cast(url).src, url, 'Receiver-owned media should load directly');
}

const phoneVideo = 'http://192.168.1.50:10264/video.mp4';
assert.strictEqual(createPlayer().cast(phoneVideo, 'proxy').src, `/api/proxy?url=${encodeURIComponent(phoneVideo)}`);
const tokenizedRemux=new URL(createPlayer().cast(phoneVideo,'transcode').src,'http://127.0.0.1');assert.equal(tokenizedRemux.pathname,'/api/transcode');assert.equal(tokenizedRemux.searchParams.get('url'),phoneVideo);assert.ok(tokenizedRemux.searchParams.get('requestId'));
const directVideo = createPlayer().cast(phoneVideo, 'direct');
assert.strictEqual(directVideo.src, phoneVideo, 'An explicit direct mode should be respected');
directVideo.listeners.error();
assert.strictEqual(directVideo.src, `/api/proxy?url=${encodeURIComponent(phoneVideo)}`,
  'A failed direct LAN stream should retry through the proxy before transcoding');

const photo = 'http://192.168.1.50:10264/photo.jpg';
assert.strictEqual(createPlayer().cast(photo, 'auto', 'image').src, `/api/proxy?url=${encodeURIComponent(photo)}`);

for (const [unit, expected] of [['seconds', 0.5], ['auto', 50]]) {
  const video = createPlayer().cast(phoneVideo, 'auto', 'video', { startPosition: 0.5, startPositionUnit: unit });
  video.duration = 100;
  video.listeners.loadedmetadata();
  assert.strictEqual(video.currentTime, expected, 'TVBox seconds and AirPlay ratios must remain distinct');
}

console.log('PASS: TV player routes phone media through the proxy and preserves direct playback for its own origin');

const keyboard = createPlayer();
const keyboardVideo = keyboard.cast(phoneVideo, 'auto', 'video', { volume: 98, duration: 100, muted: false });
const lastControl = () => keyboard.sent.filter(message => message.type === 'control').at(-1)?.data;
keyboard.press(' ');
assert.strictEqual(lastControl().action, 'pause');
let count = keyboard.sent.length;
assert.strictEqual(keyboard.press(' ', { repeat: true }).prevented, true);
assert.strictEqual(keyboard.sent.length, count, 'holding Space must not repeatedly toggle playback');
keyboardVideo.currentTime = 96;
keyboardVideo.duration = 100;
keyboard.press('5');
assert.strictEqual(lastControl().position, 50);
keyboard.press('Home');
assert.strictEqual(lastControl().position, 0);
keyboard.press('End');
assert.strictEqual(lastControl().position, 100);
keyboard.press('ArrowRight');
assert.strictEqual(lastControl().position, 100, 'keyboard seek must respect duration');
keyboardVideo.currentTime = 3;
keyboard.press('ArrowLeft');
assert.strictEqual(lastControl().position, 0, 'keyboard seek must respect zero');
keyboard.press('ArrowUp');
assert.strictEqual(lastControl().volume, 100, 'keyboard volume must stay within bounds');
keyboard.press('m');
assert.strictEqual(lastControl().muted, true);
keyboard.press('F');
assert.strictEqual(keyboard.fullscreenCalls, 1);
count = keyboard.sent.length;
for (const key of [' ', 'k', 'm', 'f', 'ArrowLeft', 'ArrowUp']) {
  assert.strictEqual(keyboard.press(key, { target: { tagName: 'INPUT' } }).prevented, false);
  keyboard.press(key, { ctrlKey: true });
}
keyboard.press(' ', { target: { closest() { return {}; } } });
assert.strictEqual(keyboard.sent.length, count, 'typing, browser shortcuts and native control activation must remain untouched');
const idleKeyboard = createPlayer();
assert.strictEqual(idleKeyboard.press('ArrowLeft').prevented, false);
const liveKeys = createPlayer();
liveKeys.cast(phoneVideo, 'auto', 'video', { metadata: { isLive: true } });
assert.equal(liveKeys.press('ArrowRight').prevented, false);
assert.equal(liveKeys.sent.some(m => m.data?.action === 'seek'), false);

async function testDelayedStatus() {
  const pending = [];
  const player = createPlayer({ fetch(url) {
    if (url !== '/api/status') return new Promise(() => {});
    const reply = Promise.withResolvers();
    pending.push(state => reply.resolve({ json: async () => ({ state }) }));
    return reply.promise;
  } });
  const stopped = { sessionId: 1, protocol: 'Library', status: 'IDLE', url: '' };
  const load = (sessionId, status) => player.cast('/item-' + sessionId + '.mp4', 'auto', 'video', {
    protocol: 'Library', sessionId, status,
  });
  load(1, 'PLAYING');
  player.cast('', 'auto', 'video', stopped);
  const video = load(2, 'PLAYING'), loads = video.loadCalls;
  assert.equal(pending.length, 2);
  pending[1](stopped);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(player.window.MobileTVPlayerState().sessionId, 2, 'A late stop refresh cannot undo the next episode');
  assert.equal(video.loadCalls, loads);
  load(2, 'PAUSED');
  pending[0]({ ...stopped, sessionId: 2, status: 'PLAYING' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(player.window.MobileTVPlayerState().status, 'PAUSED', 'An old bootstrap response cannot undo pause');
  console.log('PASS: late status requests do not replace playback or override user controls');
}
testDelayedStatus().catch(error => { console.error(error); process.exitCode = 1; });

function testLibraryStartup() {
  let clock = 0, notify;
  const mpv = {
    available: true, onEvent(fn) { notify = fn; }, stop() {}, setProperty() {}, command() {},
    load: async () => ({ error: 'success' }),
  };
  const native = createPlayer({ mpv, now: () => clock });
  const cast = (player, sessionId, status = 'PLAYING') => player.cast(originalUrl, 'auto', 'video', {
    protocol: 'Library', metadata: { title: '片名 · ' + sessionId }, sessionId, status,
  });
  const title = native.elements.get('startupTitle'), retry = native.elements.get('btnRetryStream');
  cast(native, 5);
  notify({ event: 'file-loaded' });
  notify({ event: 'mpv-surface-ready', ready: true });
  notify({ event: 'property-change', name: 'paused-for-cache', data: false });
  assert.equal(title.hidden, false, 'A window and container metadata are not decoded playback');
  clock = 8001;
  native.runTimers(1000);
  assert.equal(retry.hidden, false, 'Offer retry when the first frame takes too long');
  notify({ event: 'playback-restart' });
  assert.equal(title.hidden, true);
  assert.equal(retry.hidden, true);
  cast(native, 6);
  notify({ event: 'playback-restart' });
  assert.equal(title.textContent, '片名 · 6', 'Still waiting for the native surface');
  notify({ event: 'mpv-surface-ready', ready: true });
  assert.equal(title.hidden, true);
  clock += 9000;
  native.runTimers(1000);
  assert.equal(retry.hidden, true, 'Old wait timer must be gone');

  cast(native, 11);
  notify({ event: 'playback-restart' });
  notify({ event: 'property-change', name: 'track-list', data: [{ type: 'audio', id: 1 }] });
  assert.equal(title.hidden, true, 'A late audio-only track list has no video surface to wait for');
  assert.match(native.elements.get('bufferingPill').textContent, /只有音频/);

  const web = createPlayer({ now: () => clock });
  const video = cast(web, 7);
  video.listeners.loadedmetadata();
  assert.equal(web.elements.get('startupTitle').hidden, false);
  clock += 7700;
  cast(web, 8);
  clock += 1100;
  web.runTimers(1000);
  assert.equal(web.elements.get('startupTitle').textContent, '片名 · 8');
  assert.equal(web.elements.get('btnRetryStream').hidden, true);
  video.listeners.playing();
  assert.equal(web.elements.get('startupTitle').hidden, true);
  cast(web, 9, 'PAUSED');
  video.readyState = 2;
  video.listeners.loadeddata();
  assert.equal(web.elements.get('startupTitle').hidden, true, 'A paused first frame needs no playing event');
  cast(web, 10);
  video.listeners.loadeddata();
  cast(web, 10, 'PAUSED');
  assert.equal(web.elements.get('startupTitle').hidden, true, 'Pausing while filling the reserve reveals an available frame');
  cast(web, 11);
  web.cast('', 'auto', 'video', { sessionId: 11, status: 'IDLE' });
  clock += 9000;
  web.runTimers(1000);
  assert.equal(web.elements.get('startupHint').hidden, true, 'Stop clears the pending load timer');
  console.log('PASS: Library first frame, slow-start retry and timer cleanup for native and browser playback');
}
testLibraryStartup();

async function testShortEpisode() {
  let notify;
  const player = createPlayer({ mpv: {
    available: true, onEvent(fn) { notify = fn; }, stop() {}, setProperty() {}, command() {},
    load: async () => ({ error: 'success' }),
  } });
  const calls = [];
  player.window.MobileTVRecoverEpisode = async (...args) => { calls.push(args); throw new Error('HTTP 403'); };
  const load = sessionId => {
    player.cast(originalUrl, 'auto', 'video', { sessionId, protocol: 'Library' });
    notify({ event: 'file-loaded' });
  };
  const prop = (name, data) => notify({ event: 'property-change', name, data });
  const telemetry = () => player.sent.filter(m => m.type === 'player-telemetry').at(-1).data;
  load(3);
  prop('duration', 3293);
  prop('time-pos', 2831);
  prop('eof-reached', true);
  prop('eof-reached', true);
  prop('time-pos', 3293);
  assert.deepEqual(calls.map(args => args.slice(0,3)), [[3,2831,false]]);
  assert.equal(telemetry().ended, false);
  assert.equal(telemetry().position, 2831);
  assert.ok(!player.events.includes('mobiletv-media-ended'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(telemetry().status, 'PAUSED');
  assert.equal(player.elements.get('btnRetryStream').hidden, false);
  player.elements.get('btnRetryStream').listeners.click();
  assert.deepEqual(calls.at(-1).slice(0,3), [3,2831,true]);
  player.seek(2000);
  assert.equal(calls.at(-1)[3].aborted, true);
  load(4);
  prop('duration', 3293);
  prop('demuxer-cache-state', { eof: true, 'cache-end': 2831 });
  prop('time-pos', 3293);
  prop('eof-reached', true);
  assert.deepEqual(calls.at(-1).slice(0,3), [4,2831,false]);
  load(5);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(player.elements.get('btnRetryStream').hidden, true, 'An older failure cannot cover the new video');
  prop('duration', 3293);
  prop('time-pos', 3292.8);
  prop('eof-reached', true);
  assert.equal(telemetry().ended, true);
  assert.equal(player.events.filter(e=>e==='mobiletv-media-ended').length, 1);
  assert.equal(calls.length,3);
  console.log('PASS: interrupted native VOD retains progress, deduplicates recovery and never triggers auto-next');
}
testShortEpisode().catch(error => { console.error(error); process.exitCode = 1; });

const nativeLoads = [], nativeCommands = [];
let notifyMpv;
const nativePlayer = createPlayer({ mpv: {
  available: true, onEvent(fn) { notifyMpv = fn; }, stop() {}, setProperty() {},
  load(url, options) { nativeLoads.push(options); return Promise.resolve({ error: 'success' }); },
  command(...args) { nativeCommands.push(args); },
} });
nativePlayer.cast(phoneVideo, 'auto', 'video', { startPosition: 35 });
assert.equal(nativeLoads[0].start, 35, 'Automatic units greater than one start at absolute seconds');
assert.equal(nativeLoads[0].detail, false, 'Native video starts without sharpening');
notifyMpv({ event: 'file-loaded' });
notifyMpv({ event: 'property-change', name: 'time-pos', data: 48 });
nativePlayer.cast(phoneVideo, 'direct');
assert.equal(nativeLoads[1].start, 48, 'Changing connection keeps the latest position, not the initial resume point');
nativePlayer.cast(phoneVideo, 'auto', 'video', { sessionId: 2, startPosition: 0.25 });
notifyMpv({ event: 'file-loaded' });
notifyMpv({ event: 'property-change', name: 'duration', data: 120 });
notifyMpv({ event: 'property-change', name: 'duration', data: 124 });
assert.deepEqual(nativeCommands, [['seek', 30, 'absolute+exact']], 'Apply a proportional native resume only once');
const nativeSlider = nativePlayer.elements.get('seekSlider');
nativeSlider.getBoundingClientRect = () => ({ left: 0, width: 400 });
const image = nativePlayer.elements.get('seekFrame');
notifyMpv({ event: 'property-change', name: 'demuxer-cache-duration', data: 0.4 });
nativeSlider.listeners.pointermove({ pointerType: 'mouse', clientX: 100 });
nativePlayer.runTimers(170);
assert.ok(!image.src, 'Do not compete with native playback while low on buffer');
notifyMpv({ event: 'property-change', name: 'demuxer-cache-duration', data: 12 });
nativeSlider.listeners.pointermove({ pointerType: 'mouse', clientX: 130 });
nativeSlider.listeners.pointermove({ pointerType: 'mouse', clientX: 200 });
assert.ok(!image.src);
nativePlayer.runTimers(170);
assert.equal(image.src, '/api/media/preview?sessionId=2&position=62.000');
assert.equal(nativeCommands.length, 1, 'Native hover never issues an mpv seek');
const fallbackSurface = nativePlayer.cast(phoneVideo, 'auto', 'video', { sessionId: 22 });
assert.ok(image.hidden && !image.src, 'A new native session cancels the previous preview');
notifyMpv({ event: 'property-change', name: 'time-pos', data: 47.5 });
const loadsBeforeFailure = nativeLoads.length;
notifyMpv({ event: 'mpv-surface-error' });
assert.equal(nativeLoads.length, loadsBeforeFailure, 'A missing window must not reload the same native player');
assert.ok(fallbackSurface.src);
fallbackSurface.duration = 120;
fallbackSurface.listeners.loadedmetadata();
assert.equal(fallbackSurface.currentTime, 47.5, 'Browser fallback keeps the native position after window failure');
nativePlayer.cast(phoneVideo, 'auto', 'video', { sessionId: 3, metadata: { isLive: true }, startPosition: 33, startPositionUnit: 'seconds' });
assert.equal(nativeLoads.at(-1).start, 0, 'Live playback ignores stored positions');
assert.equal(nativeLoads.at(-1).isLive, true, 'The native player receives the live flag independently of the URL');
nativePlayer.cast(phoneVideo, 'auto', 'video', { sessionId: 4, startPosition: 42, startPositionUnit: 'seconds' });
assert.equal(nativeLoads.at(-1).isLive, false, 'A movie after a live stream uses the VOD clock');
assert.equal(nativeLoads.at(-1).start, 42, 'VOD resume remains available after a channel switch');

{
  let clock = 0, notify;
  const loads = [];
  const player = createPlayer({ now: () => clock, mpv: {
    available: true, onEvent(fn) { notify = fn; }, stop() {}, setProperty() {},
    async load(url, options) { loads.push({ url, ...options }); return { error: 'success' }; },
  } });
  const prop = (name, data) => notify({ event: 'property-change', name, data });
  const advance = ms => { clock += ms; player.runInterval(1000); };
  const tune = (sessionId, status = 'PLAYING') => player.cast('/channel-' + sessionId + '.m3u8', 'auto', 'video',
    { sessionId, status, metadata: { isLive: true } });
  tune(1);
  assert.equal(new URL(loads[0].url).searchParams.get('liveSession'), '1');
  prop('time-pos', 300);
  prop('paused-for-cache', true);
  advance(11000);
  prop('demuxer-cache-state', { 'total-bytes': 1024 });
  advance(11000);
  assert.equal(loads.length, 1, 'Incoming bytes protect a slow live stream');
  prop('demuxer-cache-state', { 'total-bytes': 1024 });
  advance(1000);
  assert.deepEqual(loads[1], loads[0], 'Reopen the same live source with no seek');
  prop('eof-reached', true);
  advance(12000);
  assert.equal(loads.length, 3, 'Abrupt live EOF can recover');
  advance(12000);
  advance(30000);
  assert.equal(loads.length, 3, 'Two retries per outage');
  const retry = player.elements.get('btnRetryStream');
  assert.equal(retry.hidden, false);
  retry.listeners.click();
  assert.equal(loads.length, 4);
  assert.equal(retry.hidden, true);
  tune(1, 'PAUSED');
  advance(30000);
  tune(1);
  advance(11000);
  assert.equal(loads.length, 4, 'A pause does not count as an outage');
  tune(2);
  advance(2000);
  assert.equal(loads.length, 5, 'Switching channels cancels the old countdown');
  assert.equal(new URL(loads.at(-1).url).searchParams.get('liveSession'), '2');
  advance(10000);
  assert.equal(loads.length, 6);
  notify({ event: 'playback-restart' });
  for (let i = 1; i <= 32; i++) { prop('time-pos', i); advance(1000); }
  prop('paused-for-cache', true);
  advance(12000);
  advance(12000);
  assert.equal(loads.length, 8, 'Sustained playback resets the retry budget');
  tune(2, 'STOPPED');
  advance(30000);
  assert.equal(loads.length, 8);
  player.cast(phoneVideo, 'auto', 'video', { sessionId: 3 });
  prop('paused-for-cache', true);
  advance(30000);
  assert.equal(loads.length, 9, 'Never reconnect a paused or buffering movie');
  assert.equal(new URL(loads.at(-1).url).searchParams.has('liveSession'), false);
  console.log('PASS: native live recovery, progress, retries, pause, manual retry, channel changes and VOD isolation');
}

(async () => {
  let clock = 0, notify, request, drift = -8.77;
  const loads = [];
  const player = createPlayer({ now: () => clock, mpv: {
    available: true, onEvent(fn) { notify = fn; }, stop() {}, setProperty() {},
    async load(url) { loads.push(url); return { error: 'success' }; },
    async command(...args) { request = args; return { data: drift }; },
  } });
  const tune = sessionId => {
    player.cast('/live-' + sessionId + '.m3u8', 'auto', 'video', { sessionId, metadata: { isLive: true } });
    notify({ event: 'playback-restart' });
  };
  const tick = async data => {
    clock += 1000;
    notify({ event: 'property-change', name: 'time-pos', data });
    player.runInterval(1000);
    await new Promise(resolve => setImmediate(resolve));
  };
  tune(1);
  await tick(170);
  await tick(171);
  assert.equal(request, undefined, 'A high initial timestamp is not a discontinuity');
  await tick(191);
  assert.deepEqual(request, ['get_property', 'avsync']);
  await tick(192);
  drift = 0.001;
  await tick(193);
  drift = 2;
  await tick(194);
  await tick(195);
  assert.equal(loads.length, 1, 'Short drift and recovered timestamps do not interrupt playback');
  await tick(196);
  assert.deepEqual(loads, [loads[0], loads[0]], 'Persistent drift after a jump reopens the same line');
  notify({ event: 'playback-restart' });
  await tick(400);
  await tick(1);
  await tick(2);
  const pending = tick(3);
  tune(2);
  await pending;
  assert.equal(loads.length, 3, 'An in-flight reading cannot reload a new channel');
  console.log('PASS: live timestamp jumps, transient drift, sustained drift and channel isolation');
})().catch(error => { console.error(error); process.exitCode = 1; });

(async () => {
  const changes = [];
  const player = createPlayer({ mpv: {
    available: true, onEvent() {}, stop() {}, setProperty() {}, load: async () => ({ error: 'success' }),
    togglePip: async active => { changes.push(active); return { active }; },
  } });
  player.cast(phoneVideo);
  const toggle = player.elements.get('btnPip').listeners.click;
  await toggle();
  player.cast(phoneVideo, 'transcode');
  await toggle();
  assert.deepEqual(changes, [true, false], 'Leaving native PiP after switching engines restores the desktop window');
  player.cast(phoneVideo);
  await toggle();
  player.cast('', 'auto', 'video', { status: 'IDLE' });
  assert.deepEqual(changes, [true, false, true, false], 'Stopping playback exits the compact always-on-top window');
})().catch(err => { console.error(err); process.exitCode = 1; });
assert.strictEqual(idleKeyboard.sent.length, 0, 'playback shortcuts must not send commands while idle');
keyboardVideo.videoWidth = 1920;
keyboardVideo.videoHeight = 1080;
keyboardVideo.listeners.resize();
assert.strictEqual(keyboard.elements.get('videoResolution').textContent, '1920 × 1080');
console.log('PASS: keyboard playback, seek/volume limits, input isolation and actual video resolution');

const resumeHls = createPlayer({ hls: true });
resumeHls.cast(phonePlaylist, 'auto', 'video', { startPosition: 43, startPositionUnit: 'seconds' });
const resumed = resumeHls.hlsInstances[0];
assert.equal(resumed.config.startPosition, 43);
resumed.emit('error', { fatal: true, type: 'network', details: 'manifestLoadTimeOut' });
resumeHls.runTimers(1500);
assert.deepEqual(resumeHls.hlsSources, [resumeHls.hlsSources[0], resumeHls.hlsSources[0]], 'A manifest timeout must reload the source');
assert.deepEqual(resumed.restarts, [], 'startLoad cannot retry an unparsed manifest');
resumed.emit('error', { fatal: true, type: 'network', details: 'manifestLoadError', response: { code: 503 } });
resumeHls.runTimers(1500);
assert.equal(resumeHls.hlsSources.length, 2, 'A broken manifest must not loop forever');
assert.match(resumeHls.elements.get('bufferingPill').textContent, /播放列表加载失败/);
const retryButton = resumeHls.elements.get('btnRetryStream');
assert.equal(retryButton.hidden, false);
retryButton.listeners.click();
assert.equal(resumeHls.hlsInstances[1].config.startPosition, 43, 'Manual retry keeps a pending resume position');
assert.equal(retryButton.hidden, true);
const invalidHls = createPlayer({ hls: true });
invalidHls.cast(phonePlaylist);
invalidHls.hlsInstances[0].emit('error', {
  fatal: true, type: 'network', details: 'manifestLoadError', response: { code: 502 },
  networkDetails: { getResponseHeader: name => name === 'X-Media-Segment-Error' ? 'invalid-playlist' : null },
});
invalidHls.runTimers(1500);
assert.equal(invalidHls.hlsSources.length, 1);
assert.match(invalidHls.elements.get('bufferingPill').textContent, /播放列表已失效/);
const changedHls = createPlayer({ hls: true });
const ratioVideo = changedHls.cast(phonePlaylist, 'auto', 'video', { startPosition: 0.5 });
assert.equal(changedHls.hlsInstances[0].config.startPosition, -1, 'AirPlay fraction is not an absolute position');
ratioVideo.duration = 140;
ratioVideo.listeners.loadedmetadata();
assert.equal(ratioVideo.currentTime, 70);
changedHls.hlsInstances[0].emit('error', { fatal: true, type: 'network', details: 'manifestLoadError', response: { code: 502 } });
const liveVideo = changedHls.cast(phonePlaylist + '&live=1', 'auto', 'video', { sessionId: 2, metadata: { isLive: true }, startPosition: 100, startPositionUnit: 'seconds' });
assert.equal(changedHls.hlsInstances[1].config.startPosition, -1, 'Live keeps its default edge');
liveVideo.duration = 120;
liveVideo.listeners.loadedmetadata();
assert.equal(liveVideo.currentTime, 0, 'A finite live window must not seek to the old timestamp');
changedHls.runTimers(1500);
assert.equal(changedHls.hlsSources.length, 2, 'Switching streams cancels a scheduled manifest retry');
const earlyFailure = createPlayer({ hls: true });
const failedVideo = earlyFailure.cast(phonePlaylist, 'auto', 'video', { startPosition: 21 });
const failedEngine = earlyFailure.hlsInstances[0];
failedEngine.emit('error', { fatal: true, type: 'network' });
earlyFailure.runTimers(1500);
assert.deepEqual(failedEngine.restarts, [21], 'A segment retry before metadata retains the requested position');
failedEngine.emit('error', { fatal: true, type: 'network' });
assert.match(failedVideo.src, /&start=21$/, 'Remux fallback before metadata also preserves the resume point');
console.log('PASS: HLS resumes at the requested segment, retries transient manifests once and respects stream changes');

const recovery = createPlayer({ hls: true });
const recoveryVideo = recovery.cast(phonePlaylist);
const engine = recovery.hlsInstances[0];
assert.equal(engine.config.maxBufferLength, 60);
assert.equal(engine.config.maxMaxBufferLength, 90);
engine.emit('level', { details: { live: true } });
assert.equal(engine.config.maxMaxBufferLength, 30, 'Live streams keep a shorter moving buffer');
engine.emit('level', { details: { live: false } });
assert.equal(engine.config.maxBufferLength, 60);
recoveryVideo.currentTime = 14;
recoveryVideo.listeners.error();
assert.equal(engine.destroyed, undefined, 'The HLS engine handles its own native errors');
engine.emit('error', { fatal: true, type: 'network' });
recovery.runTimers(1500);
assert.deepEqual(engine.restarts, [14], 'A bounded network recovery retains the playhead');
engine.emit('error', { fatal: true, type: 'network' });
assert.equal(engine.destroyed, true);
assert.match(recoveryVideo.src, /^\/api\/transcode\?/);
assert.match(recoveryVideo.src, /&start=14$/);
assert.equal(recovery.hlsInstances.length, 1, 'Remuxed MP4 is never handed to the HLS parser');

const mediaRecovery = createPlayer({ hls: true });
const brokenVideo = mediaRecovery.cast(phonePlaylist);
brokenVideo.error = { code: 3 };
const brokenEngine = mediaRecovery.hlsInstances[0];
brokenEngine.emit('error', { fatal: true, type: 'media' });
assert.equal(brokenEngine.recoveries, 1);
brokenEngine.emit('error', { fatal: true, type: 'media' });
assert.equal(brokenEngine.destroyed, true, 'Repeated decoding errors do not loop forever');

const fallback = createPlayer();
const fallbackVideo = fallback.cast(phoneVideo, 'direct');
fallbackVideo.currentTime = 42.5; fallbackVideo.duration = 100;
fallbackVideo.listeners.error();
fallbackVideo.duration = 100; fallbackVideo.listeners.loadedmetadata();
assert.equal(fallbackVideo.currentTime, 42.5, 'Proxy fallback keeps playback position');
const loaded = fallbackVideo.loadCalls;
fallback.cast(phoneVideo, 'direct', 'video', { status: 'PAUSED', volume: 50 });
fallback.cast(phoneVideo, 'direct', 'video', { status: 'PLAYING', volume: 60 });
assert.equal(fallbackVideo.loadCalls, loaded, 'Pause, volume and telemetry must not reload an automatic fallback');
assert.equal(fallback.elements.get('selectStreamMode').value, 'proxy');
fallbackVideo.currentTime = 43; fallbackVideo.duration = 100;
fallbackVideo.listeners.error();
assert.match(fallbackVideo.src, /&start=43$/);
fallbackVideo.currentTime = 2; fallbackVideo.duration = 57;
fallbackVideo.listeners.playing();
const telemetry = fallback.sent.filter(message => message.type === 'player-telemetry').at(-1).data;
assert.equal(telemetry.position, 45, 'Remux telemetry keeps absolute timeline position');
assert.equal(telemetry.duration, 100);
fallback.seek(80);
assert.match(fallbackVideo.src, /&start=80$/, 'Seeking outside a remuxed buffer restarts from the requested position');
const remuxOnly = createPlayer({ hls: true });
assert.match(remuxOnly.cast(phonePlaylist, 'transcode').src, /^\/api\/transcode\?/);
assert.equal(remuxOnly.hlsSources.length, 0);
console.log('PASS: bounded HLS recovery, live/VOD buffering, stable fallback, remux routing and absolute seek position');
const prepared=createPlayer();const remuxUrl='/api/transcode?url='+encodeURIComponent('https://fixture.test/video.m4s')+'&audioUrl='+encodeURIComponent('https://fixture.test/audio.m4s')+'&headerContext=fixture';
const preparedVideo=prepared.cast(remuxUrl,'auto','video',{duration:600,startPosition:120,startPositionUnit:'seconds'});assert.ok(preparedVideo.src.startsWith('/api/transcode?url=https%3A%2F%2Ffixture.test%2Fvideo.m4s'));assert.ok(preparedVideo.src.includes('headerContext=fixture'));assert.match(preparedVideo.src,/start=120/);
preparedVideo.duration=5;preparedVideo.currentTime=2;preparedVideo.listeners.playing();const preparedTelemetry=prepared.sent.filter(message=>message.type==='player-telemetry').at(-1).data;assert.equal(preparedTelemetry.position,122);assert.equal(preparedTelemetry.duration,600);prepared.seek(300);assert.match(preparedVideo.src,/start=300/);assert.ok(!preparedVideo.src.includes(encodeURIComponent('/api/transcode')),'Prepared DASH remux URLs are never wrapped again');
console.log('PASS: prepared DASH remux preserves original duration, absolute resume/seek and credential context');
const pendingAudio=createPlayer();pendingAudio.cast(originalUrl,'auto','video',{duration:7380,startPosition:1491.15,startPositionUnit:'seconds'});
const changedAudio=pendingAudio.cast(originalUrl,'transcode','video',{duration:7380,startPosition:1491.15,startPositionUnit:'seconds',audioTrack:0});
assert.equal(new URL(changedAudio.src,'http://127.0.0.1').searchParams.get('start'),'1491.15','Choosing a compatible audio track before metadata arrives preserves the queued resume position');
assert.equal(new URL(changedAudio.src,'http://127.0.0.1').searchParams.get('audioTrack'),'0');
console.log('PASS: early audio compatibility switches retain the pending resume position and selected track');
const timeline = createPlayer(), timelineVideo = timeline.cast('http://example.test/movie.mp4');
timelineVideo.duration = 100; timelineVideo.currentTime = 25;
timelineVideo.buffered = { length: 2, start: index => [0, 70][index], end: index => [40, 80][index] };
timelineVideo.listeners.progress();
assert.equal(timeline.elements.get('seekPlayed').style.width, '25%');
assert.ok(timeline.elements.get('seekBuffered').style.background.includes('#b7d4ee99 40%'));
assert.ok(timeline.elements.get('seekBuffered').style.background.includes('transparent 70%'));
assert.match(timeline.elements.get('seekTrack').title, /15 秒/);
preparedVideo.duration = 300; preparedVideo.currentTime = 5;
preparedVideo.buffered = { length: 1, start: () => 0, end: () => 30 };
preparedVideo.listeners.progress();
assert.ok(prepared.elements.get('seekBuffered').style.background.includes('transparent 50%'), 'Remux buffered ranges include the absolute seek offset');
assert.ok(prepared.elements.get('seekBuffered').style.background.includes('#b7d4ee99 55%'));
timeline.cast('', 'auto', 'video', { status: 'IDLE' });
assert.equal(timeline.elements.get('seekBuffered').style.background, 'none');
console.log('PASS: seek bar displays disjoint playable buffer ranges, remux offsets and clears old media');
const localBuffer=createPlayer();const localVideo=localBuffer.cast('/fixture.mp4','transcode','video',{duration:600,startPosition:120,startPositionUnit:'seconds'});
localVideo.currentTime=2;localVideo.buffered={length:1,start:()=>0,end:()=>4};
const firstRequest=new URL(localVideo.src,'http://localhost').searchParams.get('requestId');
localBuffer.progress({sessionId:1,remuxBuffer:{active:true,bytes:123456,maxBytes:67108864,buffers:[{requestId:firstRequest,start:120,ranges:[[0,30]],bytes:123456,maxBytes:67108864}]}});localBuffer.runInterval(1000);
assert.match(localBuffer.elements.get('metricPerf').textContent,/本机可播: 28.0s/,'Completed remux timestamps extend local availability beyond the tiny native browser range');
assert.ok(localBuffer.elements.get('seekBuffered').style.background.includes('#539ee5a8 25%'),'The progress bar includes the true prepared-media range');
localBuffer.seek(400);const secondRequest=new URL(localVideo.src,'http://localhost').searchParams.get('requestId');assert.notEqual(firstRequest,secondRequest);
localBuffer.progress({sessionId:1,remuxBuffer:{active:true,buffers:[{requestId:firstRequest,start:120,ranges:[[0,500]]}]}});localBuffer.runInterval(1000);assert.match(localBuffer.elements.get('metricPerf').textContent,/本机可播: 4.0s/,'Late data from a previous seek cannot inflate the current buffer');
localBuffer.progress({sessionId:1,remuxBuffer:{active:true,buffers:[{requestId:secondRequest,start:400,ranges:[[0,40]]}]}});localBuffer.runInterval(1000);assert.match(localBuffer.elements.get('metricPerf').textContent,/本机可播: 40.0s/);
console.log('PASS: prepared ranges, native buffers and seek epochs produce an honest local playable duration and progress bar');
const seekReuse = createPlayer();
const seekReuseVideo = seekReuse.cast('/fixture.mp4', 'transcode', 'video', { duration: 600 });
seekReuseVideo.buffered = { length: 1, start: () => 0, end: () => 20 };
const seekReuseUrl = seekReuseVideo.src, seekReuseLoads = seekReuseVideo.loadCalls;
seekReuse.seek(12);
assert.equal(seekReuseVideo.currentTime, 12);
assert.equal(seekReuseVideo.src, seekReuseUrl, 'A seek inside native buffered data keeps the existing remux request');
assert.equal(seekReuseVideo.loadCalls, seekReuseLoads);
seekReuse.elements.get('seekSlider').value = 300;
seekReuse.elements.get('seekSlider').listeners.input();
assert.equal(seekReuse.elements.get('seekPlayed').style.width, '2%', 'The preview thumb must not paint over the buffered range');
assert.equal(seekReuseVideo.loadCalls, seekReuseLoads, 'Dragging previews the target without restarting downloads for every pointer movement');
seekReuse.elements.get('seekSlider').listeners.pointercancel();
assert.equal(seekReuse.elements.get('seekSlider').value, 12, 'A cancelled drag restores the current position');
seekReuseVideo.seekable = { length: 1, start: () => 0, end: () => 0 };
seekReuse.seek(15);
assert.equal(new URL(seekReuseVideo.src, 'http://localhost').searchParams.get('start'), '15', 'Native streaming with no seekable interval must reopen at the requested time');
seekReuse.seek(200); seekReuse.seek(40); seekReuse.seek(320);
assert.equal(new URL(seekReuseVideo.src, 'http://localhost').searchParams.get('start'), '320');
assert.equal(seekReuse.elements.get('metricRemux').hidden, true, 'A replacement seek hides the old reserve until the current request reports data');
console.log('PASS: buffered seeks reuse the stream, dragging previews without downloads, and rapid seeks retain only the latest timeline');
const unknownLength=createPlayer(),unknownVideo=unknownLength.cast('/fixture.mp4','transcode','video',{startPosition:120,startPositionUnit:'seconds'});
unknownVideo.currentTime=2;unknownVideo.duration=3.5;unknownVideo.buffered={length:1,start:()=>0,end:()=>3.5};
const unknownRequest=new URL(unknownVideo.src,'http://localhost').searchParams.get('requestId');
unknownLength.progress({sessionId:1,remuxBuffer:{active:true,buffers:[{requestId:unknownRequest,start:120,ranges:[[0,40]]}]}});unknownLength.runInterval(1000);
assert.match(unknownLength.elements.get('metricPerf').textContent,/本机可播: 38.0s/,'A growing stream duration cannot truncate completed fragments');
unknownVideo.listeners.playing();assert.equal(unknownLength.sent.filter(m=>m.type==='player-telemetry').at(-1).data.duration,0,'Partial fMP4 duration is never reported as the full movie');
const loads=unknownVideo.loadCalls;unknownLength.cast('/fixture.mp4','transcode','video',{startPosition:120,startPositionUnit:'seconds',duration:600,metadata:{duration:600}});
assert.equal(unknownVideo.loadCalls,loads,'Source duration updates do not restart playback');assert.equal(unknownLength.elements.get('seekSlider').max,600);
unknownVideo.listeners.progress();assert.ok(unknownLength.elements.get('seekBuffered').style.background.includes('#539ee5a8 26.6667%'));
console.log('PASS: unknown source length never caps the prepared timeline; source duration updates the seek bar without reloading media');
const hoverTest = createPlayer();
hoverTest.cast('/fixture.mp4', 'direct', 'video', { duration: 120, metadata: { duration: 120 } });
const hoverSlider = hoverTest.elements.get('seekSlider');
const seekPreview = hoverTest.elements.get('seekPreview');
hoverSlider.getBoundingClientRect = () => ({ left: 100, width: 400 });
hoverSlider.listeners.pointermove({ pointerType: 'mouse', clientX: 200 });
assert.equal(hoverTest.elements.get('seekTime').textContent, '00:30', 'Hover previews the time under the pointer');
assert.equal(seekPreview.hidden, false);
assert.ok(!hoverTest.sent.some(message => message.type === 'control'), 'Hover does not request a seek');
hoverSlider.listeners.pointerleave();
assert.equal(seekPreview.hidden, true);
const viewportTest = createPlayer();
const vpVideo = viewportTest.cast('/fixture.mp4', 'direct', 'video', { status: 'PLAYING' });
const vp = viewportTest.elements.get('mediaViewport');
vp.listeners.pointerdown({ button: 0, target: vpVideo });
vp.listeners.click({ target: vpVideo, detail: 1 });
assert.equal(viewportTest.sent.filter(m => m.type === 'control').length, 0, 'Single click waits briefly so a double click does not toggle pause');
viewportTest.advanceTimers(550);
assert.equal(viewportTest.sent.filter(m => m.type === 'control').at(-1)?.data?.action, 'pause', 'Single click on video pauses playback');
viewportTest.cast('/fixture.mp4', 'direct', 'video', { status: 'PAUSED' });
vp.listeners.pointerdown({ button: 0, target: vpVideo });
vp.listeners.click({ target: vpVideo, detail: 1 });
viewportTest.advanceTimers(550);
assert.equal(viewportTest.sent.filter(m => m.type === 'control').at(-1)?.data?.action, 'play', 'Single click on paused video resumes playback');
const beforeDblControls = viewportTest.sent.filter(m => m.type === 'control').length;
for (const status of ['PLAYING', 'PAUSED']) {
  viewportTest.cast('/fixture.mp4', 'direct', 'video', { status });
  vp.listeners.pointerdown({ button: 0, target: vpVideo });
  vp.listeners.click({ target: vpVideo, detail: 1 });
  viewportTest.advanceTimers(440);
  vp.listeners.mousedown({ button: 0, detail: 2 });
  viewportTest.advanceTimers(300);
  vp.listeners.click({ target: vpVideo, detail: 2 });
  vp.listeners.dblclick({ target: vpVideo });
  viewportTest.advanceTimers(550);
}
assert.equal(viewportTest.fullscreenCalls, 2, 'Double clicks enter and exit fullscreen');
assert.equal(viewportTest.sent.filter(m => m.type === 'control').length, beforeDblControls, 'Double click cancels pending single-click pause');
viewportTest.elements.get('playerOptions').open = true;
vp.listeners.pointerdown({ button: 0, target: vpVideo });
viewportTest.elements.get('playerOptions').open = false;
vp.listeners.click({ target: vpVideo, detail: 1 });
viewportTest.advanceTimers(550);
assert.equal(viewportTest.sent.filter(m => m.type === 'control').length, beforeDblControls, 'Dismissing player options by clicking video does not pause playback');
console.log('PASS: single-click video toggles pause/play, double-click toggles fullscreen without pausing, and overlay dismissal does not pause');
const slowMouse = createPlayer({ doubleClickMs: 1000 });
const slowVideo = slowMouse.cast('/fixture.mp4', 'direct', 'video');
const clicks = slowMouse.elements.get('mediaViewport').listeners;
clicks.click({ target: slowVideo, detail: 1 });
slowMouse.advanceTimers(850);
clicks.mousedown({ button: 0, detail: 2 });
clicks.click({ target: slowVideo, detail: 2 });
clicks.dblclick({ target: slowVideo });
slowMouse.advanceTimers(1050);
assert.equal(slowMouse.fullscreenCalls, 1);
assert.equal(slowMouse.sent.filter(message => message.type === 'control').length, 0);

// Exercise the VOD loader independently of the controller's own scheduling.
{
  const window = {}, requests = [];
  let now = 0;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/hls-buffer.js'), 'utf8'),
    { window, URL, location: new URL('http://localhost/'), performance: { now: () => now } });
  class Loader {
    load(context, config, callbacks) {
      requests.push(context.frag.sn);
      if (context.frag.sn === 0) callbacks.onSuccess();
    }
    destroy() {}
  }
  const initial = [0, 1, 2].map(sn => ({ sn, duration: 4, type: 'main', url: '/api/proxy?url=' + sn }));
  for (const [label, options, expected] of [
    ['simple VOD', {}, 3], ['live playlist', { live: true }, 1], ['adaptive', { levels: [{}, {}] }, 1],
    ['separate audio', { audioTracks: [{}] }, 1], ['low latency', { partList: [{}] }, 1],
    ['range', { next: { byteRange: [0, 512] } }, 1], ['encrypted', { next: { encrypted: true } }, 1],
    ['discontinuity', { next: { cc: 2 } }, 1], ['external link', { next: { url: 'https://other.example/1.ts' } }, 1],
  ]) {
    requests.length = 0;
    const buffer = window.MobileTVHlsBuffer.create({ DefaultConfig: { loader: Loader } });
    const engine = { config: {}, levels: options.levels || [{}], audioTracks: options.audioTracks || [] };
    const fragments = [initial[0], { ...initial[1], ...options.next }, initial[2]];
    buffer.setLevel(engine, { live: !!options.live, fragments, partList: options.partList });
    new buffer.config.fLoader().load({ frag: fragments[0], url: fragments[0].url }, {}, { onSuccess() {} });
    assert.equal(requests.length, expected, label);
    if (label === 'simple VOD') {
      buffer.loaded(initial[0], 12 * 1024 * 1024);
      assert.ok(engine.config.maxMaxBufferLength < 30, 'High bitrate limits forward memory');
      engine.config.maxMaxBufferLength = 15;
      buffer.loaded(initial[0], 512);
      assert.equal(engine.config.maxMaxBufferLength, 15, 'Respect player quota pressure');
      for (const cache of ['HIT', 'MISS', 'COALESCED']) {
        const handlers = {};
        buffer.config.xhrSetup({ status: 200, responseURL: 'http://localhost/api/proxy', getResponseHeader: () => cache,
          addEventListener: (event, fn) => { handlers[event] = fn; } }, '', { frag: initial[0] });
        handlers.progress({ loaded: 3000 }); handlers.load({ loaded: 5000 });
      }
      now += 1000;
      assert.equal(buffer.speed(), 5000, 'Cache reads and overlapping progress/load events do not inflate throughput');
      now += 5000;
      assert.equal(buffer.speed(), 0);
    }
    buffer.destroy();
  }
  console.log('PASS: VOD preloading excludes live, encrypted, adaptive and byte-range streams; bitrate bounds and transfer measurements hold');
}
// Verify non-MKV VOD remux/syncAudio playback uses MobileTVRemuxPlayer so seeks
// reuse the prepared server reserve instead of restarting FFmpeg on every jump.
{
  const opens = [], preparedSeeks = [];
  let fakeOffset = 0;
  const fakeRemux = {
    open(video, url, duration) {
      opens.push({ url, duration });
      return {
        get offset() { return fakeOffset; },
        seekPrepared(relative, ranges, base) {
          preparedSeeks.push({ relative, ranges, base });
          return ranges.some(([start, end]) => start <= relative + base && relative + base < end);
        },
        destroy() {},
      };
    },
  };
  const mp4Mse = createPlayer({ remuxPlayer: fakeRemux });
  const mp4Video = mp4Mse.cast('/movie.mp4', 'transcode', 'video', { duration: 600, startPosition: 100, startPositionUnit: 'seconds', metadata: { mimeType: 'video/mp4', duration: 600 } });
  assert.equal(opens.length, 1, 'MP4 VOD transcode/syncAudio must attach MobileTVRemuxPlayer when available');
  const reqId = new URL(opens[0].url, 'http://localhost').searchParams.get('requestId');
  assert.equal(opens[0].duration, 500);
  fakeOffset = 5.5;
  mp4Video.currentTime = 5.5;
  mp4Video.buffered = { length: 1, start: () => 5.5, end: () => 17.5 };
  mp4Video.seekable = { length: 1, start: () => 0, end: () => 505.5 };
  mp4Mse.progress({ sessionId: 1, remuxBuffer: { active: true, buffers: [{ requestId: reqId, start: 100, ranges: [[0, 120]] }] } });
  mp4Mse.seek(145);
  assert.equal(opens.length, 1, 'Forward seek within the prepared remux reserve must not reopen FFmpeg');
  assert.equal(preparedSeeks.length, 1);
  assert.equal(preparedSeeks[0].relative, 45);
  mp4Mse.seek(108);
  assert.equal(opens.length, 1, 'Backward seek within MSE buffered range must reuse the existing stream');
  assert.equal(mp4Video.currentTime, 13.5, 'Backward seek translates absolute position into the shifted MSE timeline');
  console.log('PASS: MP4 VOD remux/syncAudio attaches MobileTVRemuxPlayer, translates preroll offsets, and reuses prepared ranges on seeks');
}
