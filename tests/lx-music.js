'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const { setTimeout: wait } = require('node:timers/promises');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'MobileTV LX '));
const dataDir = process.env.MOBILETV_DATA_DIR = path.join(root, 'profile');
const { createAppServer } = require('../src/server');
const { catalogue, Catalogue, entries, parseLink, verified } = require('../src/services/lx/catalogue');
const { runScript, qualities } = require('../src/services/lx/runtime');
const { address, publicAddress, cleanHeaders } = require('../src/services/lx/http');
const { parse, fetchSongs } = require('../src/services/lx/search');
const { inspect, matches, probe } = require('../src/services/lx/audio');
const { attempts, preferences } = require('../src/services/lx/online');
const { platforms, data, flac, fixture } = require('./lx-fixtures');

const raw = 'https://raw.githubusercontent.com/pdone/lx-music-source/main/';
const mirror = 'https://gh-proxy.org/';
const testScript = [
  '/* @name Test */',
  'lx.on(lx.EVENT_NAMES.request, async event => {',
  '  if (typeof process !== "undefined" || typeof require !== "undefined" || typeof __lxBridge !== "undefined") throw Error("isolation");',
  '  if (lx.utils.crypto.md5("abc") !== "900150983cd24fb0d6963f7d28e17f72") throw Error("digest");',
  '  await new Promise(r => setTimeout(r, 2));',
  '  return new Promise((ok, fail) => lx.request("https://audio.example.net/play", { method: "POST", body: event.info },',
  '    (error, res, body) => error ? fail(error) : ok(body.value)));',
  '});',
  'lx.send(lx.EVENT_NAMES.inited, {sources:{wy:{type:"music",actions:["musicUrl"],qualitys:["128k","flac"]}}});',
].join('\n');
const event = { action: 'musicUrl', source: 'wy', info: { type: 'flac', musicInfo: { songmid: 111 } } };

async function directory() {
  assert.equal(catalogue.length, 17);
  assert.equal(entries.size, catalogue.length);
  for (const { key, sha256, blob, platforms: support } of catalogue) {
    assert.match(sha256, /^[a-f0-9]{64}$/);
    assert.match(blob, /^[a-f0-9]{40}$/);
    const link = raw + key + '/latest.js';
    assert.equal(parseLink(link).key, key);
    assert.equal(parseLink(link.replace('/main/', '/refs/heads/main/')).key, key);
    for (const host of ['gh-proxy.org', 'gh.llkk.cc', 'github.moeyy.xyz', 'ghproxy.cn', 'gh.api.99988866.xyz', 'ghp.ci', 'ghproxy.net']) {
      const prefix = 'https://' + host + '/';
      assert.deepEqual(parseLink(prefix + link.slice(8)), { key, mirror: host });
      assert.deepEqual(parseLink(prefix + link + '?token=drop'), { key, mirror: host });
    }
    for (const [platform, types] of Object.entries(support || {})) {
      assert.ok(Object.hasOwn(platforms, platform));
      assert.deepEqual(types, qualities.filter(q => types.includes(q)));
    }
  }
  assert.deepEqual(parseLink('https://github.com/pdone/lx-music-source'), { key: 'auto' });
  assert.equal(parseLink('https://github.com/pdone/lx-music-source/blob/main/grass/latest.js').key, 'grass');
  assert.equal(parseLink('https://radio.example.net/live.m3u'), null);
  for (const value of [raw + 'other/latest.js', raw + 'xinghai/custom.js', 'https://evil.example.net/abc.js',
    raw.replace('https:', 'http:') + 'xinghai/latest.js', 'https://fake.example.com/' + raw + 'fish/latest.js',
    'https://name:pass@gh-proxy.org/' + raw + 'fish/latest.js', mirror + 'raw.githubusercontent.com/pdone/other/main/fish/latest.js']) {
    assert.throws(() => parseLink(value), /pdone/);
  }

  const digest = createHash('sha256').update(testScript).digest('hex');
  assert.ok(verified(Buffer.from(testScript), { sha256: digest }));
  const folder = path.join(root, 'cache');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, entries.get('xinghai').sha256 + '.txt'), testScript);
  const seen = [];
  const c = new Catalogue(folder, async url => {
    seen.push(url);
    return { statusCode: 200, bytes: Buffer.from('invalid script') };
  });
  await assert.rejects(c.check(parseLink(mirror + raw.slice(8) + 'xinghai/latest.js?secret=x'), AbortSignal.timeout(3000)), /版本与目录不符/);
  assert.equal(seen[0], mirror + raw.slice(8) + 'xinghai/latest.js');
  assert.ok(!seen.join('').includes('secret'));
  assert.equal(c.cached.size, 0);
}

async function isolation() {
  for (const ip of ['127.0.0.1', '10.0.0.1', '192.168.0.1', '100.64.0.1', '169.254.169.254', '::1',
    'fe80::1', 'fd00::ff', '2001:db8::fe', '::ffff:127.0.0.1', '2002:7f00:1::', '64:ff9b::7f00:1']) assert.ok(!publicAddress(ip), ip);
  assert.ok(publicAddress('8.8.8.8'));
  assert.ok(publicAddress('2606:4700:4700::1111'));
  for (const url of ['file:///c:/x', 'http://localhost', 'http://127.1', 'http://[::1]/', 'https://printer.local',
    'https://user:pass@example.com', 'http://0x7f000001/', 'https://example.com:10080', 'http://127.0.0.1:46000']) {
    assert.throws(() => address(url, true), /公网/);
  }
  assert.throws(() => address('https://audio.example.net:46000/'), /公网/);
  assert.equal(address('https://audio.example.net:46000/', true).port, '46000');
  const safe = cleanHeaders({ Host: 'local', Cookie: 'secret', Authorization: 'secret', Range: 'bytes=5-10', Referer: '\r\nx: 1' });
  assert.equal(safe.range, 'bytes=5-10');
  assert.ok(!safe.host && !safe.cookie && !safe.authorization && !safe.referer);

  const init = await runScript(testScript, null);
  assert.deepEqual(init.wy, { qualities: ['flac', '128k'], search: false });
  let payload;
  const value = await runScript(testScript, event, { request: async (url, options) => {
    payload = options.body;
    return { statusCode: 200, body: { value: 'ok' } };
  } });
  assert.equal(value, 'ok');
  assert.deepEqual(payload, event.info);
  await assert.rejects(runScript(testScript, { ...event, source: 'tx' }), /不支持/);
  await assert.rejects(runScript('while(true) {}', null, { timeout: 300 }), /超时|运行失败/);
  await assert.rejects(runScript('lx.send("inited",{sources:{}}); lx.on("request",()=>0)', null), /未声明/);
  await assert.rejects(runScript(testScript.replace('if (typeof process', 'throw Error("https://token.example.net"); if (typeof process'), event),
    error => error.status === 502 && !error.message.includes('token'));
  const controller = new AbortController();
  let networkAborted = false;
  await assert.rejects(runScript(testScript, event, { signal: controller.signal, request: (url, opts, signal) =>
    new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { networkAborted = true; reject(signal.reason); });
      controller.abort();
    }) }), { name: 'AbortError' });
  assert.ok(networkAborted);
}

async function metadata() {
  for (const key of Object.keys(platforms)) {
    const output = await fetchSongs(key, '音乐 & 古典', 1, AbortSignal.timeout(2000),
      { run: async () => data[key] }, async (url, options) => ({
        statusCode: 200, bytes: Buffer.from(key === 'kw' ? JSON.stringify(data[key]).replaceAll('"', "'") : JSON.stringify(data[key])),
      }));
    assert.equal(output.tracks[0].duration, 30);
    assert.equal(output.tracks[0].platform, key);
    assert.equal(output.tracks[0].provider, platforms[key]);
  }
  const song = key => parse(key, data[key], 1).tracks[0];
  assert.equal(song('wy').cover, '');
  assert.equal(song('kw').lxInfo.rid, '61');
  assert.equal(song('kg').lxInfo._types.flac.hash, 'c'.repeat(32));
  assert.equal(song('mg').lxInfo.copyrightId, 'cp_7');
  assert.equal(song('tx').lxInfo.songmid, 'm_33');
  assert.equal(song('qs').lxInfo.meta.qs.id, '7923456789123456789');
  assert.throws(() => preferences({ source: 'grass', quality: 'flac' }), /不支持/);
  assert.throws(() => attempts(song('wy'), preferences({ source: 'grass' })), /不支持/);
  assert.deepEqual(attempts(song('kw'), preferences({ source: 'grass' })), [['grass', '128k']]);
  assert.equal(attempts(song('wy'), preferences(), new Set(['xinghai']))[0][0], 'helloworld');
  assert.ok(attempts(song('wy'), preferences({ quality: 'flac' })).every(([, q]) => q === 'flac'));

  const hi = inspect(flac());
  assert.ok(matches(hi, 'flac24bit'));
  assert.ok(!matches(inspect(flac(16)), 'flac24bit'));
  assert.ok(matches(hi, '320k'));
  assert.ok(!matches({ format: 'M4A' }, '128k'));
  assert.equal(hi.sampleRate, 96000);
  assert.equal(hi.duration, 30);
  const mp3 = Buffer.alloc(128);
  mp3.set([0xff, 0xfb, 0x90, 0]);
  assert.equal(inspect(mp3).bitrate, 128000);
  assert.ok(!matches(inspect(mp3), '320k'));
  const mp4 = Buffer.alloc(210);
  mp4.write('ftypM4A ', 4);
  mp4.write('mvhd', 40);
  mp4.writeUInt32BE(1000, 56);
  mp4.writeUInt32BE(30500, 60);
  mp4.write('mp4a', 90);
  mp4.writeUInt16BE(44100, 118);
  mp4.write('esds', 126);
  mp4.set([4, 13, 64, 21], 142);
  mp4.writeUInt32BE(64000, 153);
  assert.equal(inspect(mp4).bitrate, 64000);
  assert.equal(inspect(mp4).sampleRate, 44100);
  assert.equal(inspect(mp4).duration, 30.5);
  assert.equal(matches(inspect(mp4), '128k'), false);
  mp4.write('vide', 180);
  assert.equal(inspect(mp4), null);
  const link = 'https://sample.example.net/sound.flac';
  const transport = bytes => async () => ({
    url: link, response: Object.assign(Readable.from([bytes]), { statusCode: 200, headers: { 'content-length': String(bytes.length) } }),
  });
  for (const [duration, error] of [[30, /试听片段/], [140, /时长不匹配/]]) {
    await assert.rejects(probe(link, { duration: 200 }, undefined, transport(flac(16, duration))), error);
  }
  await assert.rejects(probe(link, {}, undefined, transport(Buffer.from('<html>fake audio</html>'))), /无法识别/);
  const tagged = Buffer.alloc(8192);
  tagged.write('ID3');
  tagged[8] = 70;
  const offsets = [];
  const got = await probe(link, {}, undefined, async (_, { headers }) => {
    const offset = Number(headers.range.match(/\d+/)[0]);
    offsets.push(offset);
    const data = offset ? mp3 : tagged;
    return { url: link, response: Object.assign(Readable.from([data]), { statusCode: 206,
      headers: { 'content-range': 'bytes ' + offset + '-' + (offset + data.length - 1) + '/99999' } }) };
  });
  assert.equal(got.info.format, 'MP3');
  assert.deepEqual(offsets, [0, 8970]);
}

let receiver;
async function start() {
  receiver = await createAppServer({ port: 0, host: '127.0.0.1', dataDir,
    enableDlna: false, enableAirplay: false, enableTvbox: false, enableBilibiliCast: false });
  return 'http://127.0.0.1:' + receiver.port;
}
async function integration() {
  let base = await start();
  const api = async (route, body, status = 200) => {
    const result = await fetch(base + '/api/' + route, {
      method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json' },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(7000),
    });
    const data = await result.json();
    assert.equal(result.status, status, route + ' ' + (data.error || ''));
    return data;
  };
  const state = async () => (await api('status')).state;
  const summary = async () => (await api('music')).lx;
  const settings = (body, code) => api('music/lx/settings', body, code);
  const search = (body, code) => api('music/lx/search', body, code);
  const calls = fixture(receiver.music);
  assert.equal((await summary()).catalogue.length, 17);
  assert.equal((await summary()).source, 'auto');
  await settings({ source: 'not-listed' }, 400);
  await settings({ quality: 'unknown' }, 400);
  await api('music/source', { url: 'https://not-allowed.example.net/demo.js' }, 400);
  assert.equal(calls.loads.length, 0);
  await settings({ quality: 'flac' });
  await api('music/source', { url: raw + 'grass/latest.js' }, 400);
  assert.equal((await summary()).quality, 'flac');
  assert.equal((await summary()).source, 'auto');
  const imported = await api('music/source', { url: mirror + raw.slice(8) + 'xinghai/latest.js' });
  assert.equal(imported.lx, true);
  assert.equal((await summary()).source, 'xinghai');
  assert.equal(calls.loads.at(-1).mirror, 'gh-proxy.org');
  await settings({ source: 'auto', quality: 'flac24bit' });
  await search({ keyword: '   ' }, 400);
  await search({ keyword: 'x', platform: '__proto__' }, 400);
  await search({ keyword: 'x', page: -1 }, 400);
  await search({ keyword: '断线' }, 502);
  const query = { keyword: '部分失败', platform: 'all' };
  const queue = await search(query);
  assert.deepEqual(queue.partial, [platforms.tx]);
  assert.deepEqual(queue.tracks.map(t => t.platform), ['wy', 'kg', 'kw', 'mg', 'qs', 'wy']);
  assert.ok(!JSON.stringify(queue).includes('lxInfo'));
  const initial = calls.queries.length;
  await search(query);
  assert.equal(calls.queries.length, initial + 1, 'only uncached platform retried');
  const play = (index, code) => api('music/play', { sourceId: 'lx', queueId: queue.queueId, id: queue.tracks[index].id }, code);
  await api('music/play', { sourceId: 'lx', queueId: 'fake', id: queue.tracks[0].id }, 409);
  calls.failures.add('helloworld');
  const { sessionId } = await play(0);
  let snap = await state();
  assert.equal(snap.metadata.music.bitDepth, 24);
  assert.ok(!JSON.stringify(snap).includes('signature=private'));
  assert.ok(!JSON.stringify(snap).includes('songmid'));
  assert.equal(calls.runs[0].key, 'helloworld');
  assert.equal(calls.runs.length, 2);
  assert.notEqual(snap.metadata.music.lxKey, 'helloworld');
  assert.ok(calls.runs.every(r => r.event.info.type === 'flac24bit'));
  assert.match(snap.url, /^\/api\/music\/stream\//);
  const bytes = await fetch(base + snap.url, { headers: { range: 'bytes=2-25' } });
  assert.equal(bytes.status, 206);
  assert.equal(bytes.headers.get('set-cookie'), null);
  assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), flac().subarray(2, 26));
  await api('control', { action: 'toggle', sessionId });
  assert.equal((await state()).status, 'PAUSED');
  await api('control', { action: 'toggle', sessionId });
  assert.equal((await state()).status, 'PLAYING');
  const fresh = await search({ keyword: '另一首', platform: 'wy' });
  assert.equal((await summary()).queue.queueId, queue.queueId);
  assert.notEqual(fresh.queueId, queue.queueId);
  calls.failures.add('xinghai');
  await settings({ source: 'xinghai', quality: 'flac' });
  const before = calls.runs.length;
  await play(0, 502);
  assert.equal(calls.runs.length, before + 1, 'manual source never switches');
  assert.equal((await state()).sessionId, sessionId, 'failed selection preserves playback');
  calls.failures.clear();
  calls.stalled.add('xinghai');
  const stalled = play(0, 409);
  for (let i = 0; i < 60 && calls.runs.length < before + 2; i++) await wait(10);
  assert.equal(calls.runs.length, before + 2);
  await settings({ source: 'grass', quality: 'auto' });
  await stalled;
  await search({ platform: 'wy', keyword: 'x' }, 400);
  await api('music/step', { direction: 1, sessionId });
  assert.equal((await state()).metadata.music.platform, 'kw');
  assert.equal((await state()).metadata.music.lxKey, 'grass');
  assert.equal((await fetch(base + snap.url)).status, 404);
  await api('control', { action: 'stop', sessionId: (await state()).sessionId });
  assert.ok(!(await summary()).queue);
  await receiver.close();
  receiver = null;
  base = await start();
  assert.equal((await summary()).source, 'grass');
  assert.equal((await summary()).quality, 'auto');
  assert.ok(!fs.readFileSync(path.join(dataDir, 'music/library.json'), 'utf8').includes('部分失败'));
  await settings({ source: 'auto' });
  fixture(receiver.music, flac(16));
  const list = await search({ keyword: '钢琴', platform: 'wy' });
  await settings({ source: 'helloworld', quality: 'flac24bit' });
  assert.match((await api('music/play', { sourceId: 'lx', queueId: list.queueId, id: list.tracks[0].id }, 502)).error, /音质/);
  assert.ok(!(await state()).url);
  await settings({ source: 'auto', quality: 'flac' });
  await api('music/play', { sourceId: 'lx', queueId: list.queueId, id: list.tracks[0].id });
  const used = new Set();
  for (let i = 0; i < 3; i++) {
    const current = await state();
    assert.equal(current.metadata.music.id, list.tracks[0].id);
    assert.equal(current.metadata.music.requestedQuality, 'flac');
    assert.ok(!used.has(current.metadata.music.lxKey));
    used.add(current.metadata.music.lxKey);
    if (i) assert.equal(current.startPosition, 7);
    await Promise.all([receiver.music.playbackFailed(current.sessionId, 7), receiver.music.playbackFailed(current.sessionId, 9)]);
  }
  assert.equal((await state()).status, 'PAUSED', 'recovery stops after two different alternatives');
  assert.ok((await api('music')).error);
}

async function main() {
  await directory();
  await isolation();
  await metadata();
  await integration();
  console.log('PASS: LX catalogue, hash validation, sandbox, six search adapters, format detection, switching, queue, stream and persistence');
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  await receiver?.close();
  const target = fs.realpathSync(root);
  assert.equal(path.dirname(target), fs.realpathSync(os.tmpdir()));
  assert.ok(path.basename(target).startsWith('MobileTV LX '));
  await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
});
