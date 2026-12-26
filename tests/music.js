const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { once } = require('events');
const { setTimeout: delay } = require('timers/promises');
const { execFileSync } = require('child_process');
const { WebSocket } = require('ws');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'MobileTV music API '));
const dataDir = process.env.MOBILETV_DATA_DIR = path.join(directory, 'data');
const { createAppServer } = require('../src/server');
let receiver, base, tv, origin;

async function start() {
  receiver = await createAppServer({
    port: 0, dataDir, enableDlna: false, enableAirplay: false, enableTvbox: false, enableBilibiliCast: false,
  });
  base = 'http://127.0.0.1:' + receiver.port;
}

async function request(route, data, status = 200, headers = {}) {
  const multipart = data instanceof FormData;
  const response = await fetch(base + '/api/' + route, {
    method: data ? 'POST' : 'GET', body: multipart ? data : JSON.stringify(data),
    headers: multipart ? headers : { 'content-type': 'application/json', ...headers },
    signal: AbortSignal.timeout(10000),
  });
  const result = await response.json();
  assert.equal(response.status, status, route + ' ' + (result.error || ''));
  if (status >= 400) assert.ok(result.error);
  return result;
}
const getLibrary = () => request('music');
const getState = async () => (await request('status')).state;
const play = (sourceId, id, status) => request('music/play', { sourceId, id }, status);
const notify = (type, data) => tv.send(JSON.stringify({ type, data }));
const ended = sessionId => notify('player-telemetry', { sessionId, position: 2, duration: 2, status: 'STOPPED', ended: true });

async function until(check) {
  for (let i = 0; i < 100; i++) {
    const result = await check();
    if (result) return result;
    await delay(20);
  }
  throw new Error('Timed out waiting for a music event');
}

function waitForNext(sessionId) {
  return until(async () => {
    const state = await getState();
    return state.sessionId !== sessionId && state;
  });
}

async function verifyOriginal(route, bytes) {
  assert.match(route, /^\/api\/music\/stream\/[\da-f-]+$/);
  const original = await fetch(base + route);
  assert.equal(original.status, 200);
  assert.match(original.headers.get('content-type'), /^audio\/(?:x-)?wav/i);
  assert.ok(bytes.equals(Buffer.from(await original.arrayBuffer())), 'source bytes changed');
  const part = await fetch(base + route, { headers: { Range: 'bytes=103-274' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 103-274/' + bytes.length);
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), bytes.subarray(103, 275));
}

function upload(name, bytes, status) {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: 'audio/wav' }), name);
  return request('music/upload', form, status);
}

function noSecrets(result) {
  assert.doesNotMatch(JSON.stringify(result), /MobileTV music API|token=private|"file":|"copy":/);
}

async function testStations(address, bytes) {
  // Use the real subscription parser and station discovery but substitute only
  // the remote catalog calls. The audio server checks the resolved Referer.
  const catalog = require('../src/content/catalog');
  const { home, category, detail, resolve } = catalog;
  const browser = receiver.music.library.browser;
  const open = browser.open;
  const songs = site => ({ list: [{ id: 'song', title: site.plugin + ' 测试' }], classes: [] });
  try {
    catalog.home = async site => site.plugin === 'Music' ? { list: [], classes: [{ id: 'new' }] } : songs(site);
    catalog.category = async (site, options) => {
      assert.equal(options.id, 'new');
      return songs(site);
    };
    catalog.detail = async (site, id) => ({ lines: [{ episodes: [{ id }] }] });
    catalog.resolve = async (site, line, episode) => {
      assert.equal(episode.id, 'song');
      return { url: address + '/station.wav?token=private', mimeType: 'audio/wav', headers: { referer: address + '/station' } };
    };
    const previous = await request('library/config', { url: address + '/old.json', name: '旧订阅' });
    const current = await request('library/config', { url: address + '/current.json', name: '当前订阅' });
    const stations = (await getLibrary()).sources.filter(item => item.station);
    assert.deepEqual(stations.map(item => [item.name, item.provider]), [
      ['易听', '旧订阅'], ['舞曲', '当前订阅'], ['电台', '当前订阅'],
    ]);
    assert.equal(new Set(stations.map(item => item.id)).size, 3);
    let opened;
    browser.open = async url => { opened = url; };
    await request('music/verify', { id: stations[1].id }, 400);
    await request('music/verify', { id: stations[0].id, url: 'http://invalid.example/' });
    assert.equal(opened, receiver.music.find(stations[0].id).site.api);
    for (const [index, station] of stations.entries()) {
      assert.deepEqual(station.tracks, []);
      assert.deepEqual(await request('music/station', { id: station.id }), { id: station.id, count: 1 });
      const loaded = (await getLibrary()).sources.find(s => s.id === station.id);
      const [track] = loaded.tracks;
      assert.equal(track.title, ['Music', 'Djuu', 'QingtingFM'][index] + ' 测试');
      assert.equal(track.isLive, index === 2);
      await play(station.id, track.id);
      const state = await getState();
      noSecrets(state);
      assert.equal(state.metadata.music.sourceId, station.id);
      await verifyOriginal(state.url, bytes);
      assert.equal((await request('library/config')).sourceId, current.sourceId);
    }
    await request('control', { action: 'stop' });
    await request('library/sources/remove', { id: previous.sourceId });
    await request('music/station', { id: stations[0].id }, 409);
    assert.equal((await getLibrary()).sources.filter(item => item.station).length, 2);
  } finally {
    browser.open = open;
    Object.assign(catalog, { home, category, detail, resolve });
  }
}

(async () => {
  const folder = path.join(directory, '收藏');
  const original = path.join(folder, '原音.wav');
  fs.mkdirSync(folder);
  execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2:sample_rate=48000',
    '-ac', '2', '-c:a', 'pcm_s24le', original,
  ], { windowsHide: true, timeout: 10000 });
  const bytes = fs.readFileSync(original);
  let available = true;
  origin = http.createServer((req, res) => {
    if (req.url === '/old.json') return res.end(JSON.stringify({ sites: [
      { key: 'shared', type: 3, api: 'csp_Music', name: '易听' },
    ] }));
    if (req.url === '/current.json') return res.end(JSON.stringify({ sites: [
      { key: 'shared', type: 3, api: 'csp_Djuu', name: '舞曲' },
      { key: 'radio', type: 3, api: 'csp_QingtingFM', name: '电台' },
      { key: 'film', type: 1, api: '/video', name: '电影' },
    ] }));
    if (req.url === '/list.m3u?token=private') {
      if (!available) return res.writeHead(404).end();
      return res.end('#EXTM3U\n#EXTINF:2,在线原声\noriginal.wav?token=private\n#EXTINF:2,音乐直播\nlive.m3u8');
    }
    if (req.url === '/live.m3u8') {
      return res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' })
        .end('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsegment.aac\n');
    }
    if (req.url === '/station.wav?token=private') {
      if (req.headers.referer !== 'http://' + req.headers.host + '/station') return res.writeHead(403).end();
    } else if (req.url !== '/original.wav?token=private') return res.writeHead(404).end();
    res.setHeader('content-type', 'audio/wav');
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range);
    if (!range) return res.end(bytes);
    res.writeHead(206, { 'content-range': 'bytes ' + range[1] + '-' + range[2] + '/' + bytes.length });
    res.end(bytes.subarray(+range[1], +range[2] + 1));
  });
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + origin.address().port + '/list.m3u?token=private';
  await start();
  tv = new WebSocket(base.replace('http', 'ws') + '/ws?role=tv');
  await once(tv, 'open');

  // HTTP clients can upload bytes or provide a web URL, never request a local path.
  await request('music/source', { url: 'file:///' + original }, 400);
  await request('music/source', { url }, 403, { origin: 'https://example.org' });
  await request('music/play', { sourceId: 'local', id: original, file: original }, 409);
  await upload('script.html', bytes, 400);
  await upload('song.mp3#other.html', bytes, 400);
  await upload('empty.wav', Buffer.alloc(0), 400);
  assert.deepEqual((await getLibrary()).sources[0].tracks, []);
  assert.equal((await fetch(base + '/api/music/stream/unknown?file=' + encodeURIComponent(original))).status, 404);

  const local = await receiver.music.addLocal([folder, original]);
  assert.equal(local.count, 1);
  assert.equal(local.skipped, 1);
  const mobile = await upload('手机曲目.wav', bytes);
  const copies = path.join(dataDir, 'music', 'uploads');
  assert.equal(fs.readdirSync(copies).length, 1);
  const library = await getLibrary();
  noSecrets(library);
  assert.deepEqual(library.sources[0].tracks.map(item => item.title), ['原音', '手机曲目']);
  const first = await play('local', local.firstId);
  const state = await getState();
  assert.equal(state.protocol, 'Music');
  assert.equal(state.mediaType, 'audio');
  assert.equal(state.sessionId, first.sessionId);
  assert.equal(state.metadata.music.sampleRate, 48000);
  assert.equal(state.metadata.music.bitDepth, 24);
  assert.equal(state.metadata.music.bitrate, 48000 * 24 * 2);
  await verifyOriginal(state.url, bytes);
  const outOfBounds = await fetch(base + state.url, { headers: { Range: 'bytes=' + bytes.length + '-' } });
  assert.equal(outOfBounds.status, 416);
  assert.equal(outOfBounds.headers.get('content-range'), 'bytes */' + bytes.length);
  await request('music/remove', { id: 'local', trackId: local.firstId }, 409);

  // Browser completion automatically advances once. Stale controls cannot
  // replace the new session and a new play clears the previous error.
  ended(first.sessionId);
  ended(first.sessionId);
  const second = await waitForNext(first.sessionId);
  assert.equal(second.metadata.music.id, mobile.firstId);
  assert.equal((await fetch(base + state.url)).status, 404);
  await verifyOriginal(second.url, bytes);
  await request('music/step', { sessionId: first.sessionId, direction: 1 }, 409);
  notify('music-failed', { sessionId: second.sessionId });
  await until(async () => (await getLibrary()).error?.sessionId === second.sessionId);
  assert.equal((await getState()).status, 'PAUSED');
  const back = await request('music/step', { sessionId: second.sessionId, direction: -1 });
  assert.equal((await getState()).metadata.music.id, local.firstId);
  assert.equal((await getLibrary()).error, undefined);
  await request('music/mode', { mode: 'one' });
  ended(back.sessionId);
  const repeat = await waitForNext(back.sessionId);
  assert.equal(repeat.metadata.music.id, local.firstId);
  await request('music/mode', { mode: 'shuffle' });
  ended(repeat.sessionId);
  assert.equal((await waitForNext(repeat.sessionId)).metadata.music.id, mobile.firstId);
  await request('music/mode', { mode: 'unknown' }, 400);

  const online = await request('music/source', { url, name: '收藏的歌单' });
  const playlist = (await getLibrary()).sources.find(item => item.id === online.id);
  assert.equal(playlist.name, '收藏的歌单');
  assert.equal(playlist.tracks.length, 2);
  available = false;
  await request('music/source', { id: online.id }, 502);
  assert.deepEqual((await getLibrary()).sources[1], playlist);
  available = true;
  assert.deepEqual(await request('music/source', { id: online.id }), online);
  await play(online.id, playlist.tracks[0].id);
  const status = await request('status');
  noSecrets(status);
  noSecrets(await getLibrary());
  assert.ok(!status.history.some(item => item.protocol === 'Music'));
  await verifyOriginal(status.state.url, bytes);
  await until(async () => (await getState()).metadata.music.sampleRate === 48000);
  assert.equal((await getState()).metadata.music.bitDepth, 24);
  await request('music/remove', { id: online.id }, 409);
  await play(online.id, playlist.tracks[1].id);
  const hls = await getState();
  const manifest = await fetch(base + hls.url);
  assert.match(manifest.headers.get('content-type'), /^application\/vnd.apple.mpegurl/i);
  assert.match(await manifest.text(), /\/api\/proxy\?.*segment\.aac/);
  await request('control', { action: 'stop', sessionId: hls.sessionId });
  assert.equal((await fetch(base + hls.url)).status, 404);
  await testStations(new URL(url).origin, bytes);

  // Restart against the saved index, then remove tracks. Only uploaded copies
  // are owned by MobileTV. Removing a desktop reference must keep the original.
  tv.terminate();
  await receiver.close();
  receiver = null;
  await start();
  assert.equal((await getLibrary()).mode, 'shuffle');
  assert.deepEqual((await getLibrary()).sources[1], playlist);
  await play('local', mobile.firstId);
  await verifyOriginal((await getState()).url, bytes);
  await request('control', { action: 'stop' });
  await request('music/remove', { id: online.id });
  await request('music/remove', { id: 'local', trackId: local.firstId });
  await request('music/remove', { id: 'local', trackId: mobile.firstId });
  await until(() => !fs.readdirSync(copies).length);
  assert.ok(bytes.equals(fs.readFileSync(original)));
  const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'music', 'library.json'), 'utf8'));
  assert.deepEqual(saved.sources, [{ id: 'local', name: '本地音乐', tracks: [] }]);
  console.log('PASS: desktop and mobile music, original ranges, online proxy, playback modes, error recovery and persistence');
})().catch(reason => { console.error(reason); process.exitCode = 1; }).finally(async () => {
  tv?.terminate();
  await receiver?.close();
  origin?.closeAllConnections();
  if (origin) await new Promise(resolve => origin.close(resolve));
  const target = fs.realpathSync(directory);
  assert.equal(path.dirname(target).toLowerCase(), fs.realpathSync(os.tmpdir()).toLowerCase());
  assert.ok(path.basename(target).startsWith('MobileTV music API '));
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
