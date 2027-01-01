const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const castState = require('../src/services/castState');
const { createProxyRouter } = require('../src/services/proxy');

const listen = async server => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
};
const segment = time => execFileSync('ffmpeg', [
  '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=192x108:rate=25:duration=2',
  '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=2', '-c:v', 'libx264',
  '-bf', '2', '-c:a', 'aac', '-output_ts_offset', String(time), '-f', 'mpegts', 'pipe:1',
], { windowsHide: true });
const times = input => JSON.parse(execFileSync('ffprobe', [
  '-v', 'error', '-show_packets', '-show_entries', 'packet=codec_type,pts,dts',
  '-of', 'json', '-i', 'pipe:0',
], { input, windowsHide: true })).packets;

async function run() {
  const files = [0, 31526, 31528, 6].map(segment);
  let seq = 42, flags = '', release, slowEdge = false;
  const barrier = new Promise(resolve => { release = resolve; });
  const hits = [0, 0, 0, 0];
  const origin = http.createServer(async (req, res) => {
    if (req.url === '/list.m3u8') {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      const names = slowEdge && seq === 53 ? [1, 2, 3, 0] : [0, 1, 2, 3];
      res.end('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:' + seq + '\n' + flags +
        names.map(i => '#EXTINF:2,\n' + i + '.ts\n').join(''));
      return;
    }
    const i = Number(req.url[1]), bytes = files[i];
    hits[i]++;
    if (i === 3 && hits[i] === 1) { res.writeHead(404).end(); return; }
    res.writeHead(206, { 'Content-Type': 'video/mp2t', 'Content-Length': bytes.length,
      'Content-Range': 'bytes 0-' + (bytes.length - 1) + '/' + bytes.length });
    res.write(bytes.subarray(0, 1317));
    if (i === 0) await barrier;
    if (i === 3 && slowEdge) {
      seq++;
      for (let n = 0; n < 200 && hits[0] === 1; n++) await delay(10);
    }
    res.end(bytes.subarray(1317));
  });
  const router = createProxyRouter({ goSidecar: null });
  const proxy = http.createServer(express().use('/api', router));
  try {
    const source = await listen(origin), base = await listen(proxy);
    const url = '/api/proxy?url=' + encodeURIComponent(source + '/list.m3u8');
    const state = castState.setMedia({ url, mediaType: 'video', autoPlay: true, metadata: { isLive: true } });
    router.cacheCenter.setMedia(state);
    const list = async (sessionId = state.sessionId) => (await (await fetch(base + url + '&liveSession=' + sessionId)).text())
      .split('\n').filter(line => line.startsWith('/api/'));
    const paths = await list();
    const read = async link => {
      const r = await fetch(base + link, { headers: { Range: 'bytes=0-' }, signal: AbortSignal.timeout(5000) });
      assert.equal(r.status, 206);
      return { mode: r.headers.get('x-media-cache'), body: Buffer.from(await r.arrayBuffer()) };
    };
    assert.ok(paths[0].includes('livePart='));
    const first = read(paths[0]);
    for (let i = 0; i < 100 && hits.slice(0, 3).some(n => !n); i++) await delay(10);
    release();
    assert.deepEqual(hits, [1, 1, 1, 0], 'two future segments should start before first EOF');
    assert.deepEqual((await first).body, files[0]);
    assert.deepEqual(await list(), paths);
    const second = await read(paths[1]);
    assert.equal(second.mode, 'LIVE');
    await delay(50);
    const third = await read(paths[2]), fourth = await read(paths[3]);
    assert.equal(third.mode, 'LIVE');
    assert.deepEqual(hits, [1, 1, 1, 2], 'failed speculative fetch falls back to normal playback');
    const start = times(files[0]);
    for (const [index, result] of [second, third, fourth].entries()) {
      const actual = times(result.body);
      assert.equal(actual.length, start.length);
      assert.equal(result.body.length, files[index + 1].length);
      for (const [i, frame] of actual.entries()) {
        assert.equal(frame.codec_type, start[i].codec_type);
        for (const field of ['pts', 'dts']) assert.equal(frame[field] - start[i][field], (index + 1) * 180000);
      }
    }
    assert.equal(router.cacheCenter.stats().live.corrections, 2);
    seq += 4;
    assert.notDeepEqual(await list(), paths, 'recycled URLs get different sequence identities');
    // A counter switch introduces just the latest segment, not all four again.
    for (const [counter, expected] of [[60000, 47], [60001, 48], [52, 49]]) {
      seq = counter;
      const text = await (await fetch(base + url + '&liveSession=' + state.sessionId)).text();
      assert.ok(text.includes('#EXT-X-MEDIA-SEQUENCE:' + expected + '\n'));
    }
    assert.equal(router.cacheCenter.stats().live.sequenceResets, 2);
    slowEdge = true;
    await read((await list())[3]);
    assert.equal(hits[0], 2, 'a slow edge download overlaps the next publication');
    assert.equal((await read((await list())[3])).mode, 'LIVE');
    assert.equal(hits[0], 2, 'a newly published part is claimed without another download');
    slowEdge = false;
    seq = 62;
    const afterGap = await read((await list())[2]);
    assert.equal(times(afterGap.body)[0].dts - start[0].dts, 6 * 180000,
      'missing playlist entries do not break the timeline of the actual reader');
    assert.equal(router.cacheCenter.stats().live.anchored, 7);
    const edge = router.cacheCenter.live.window.at(-1).seq;
    seq = 50000;
    await list();
    assert.equal(router.cacheCenter.live.window.at(-1).seq, edge + 1);
    seq = 61;
    await list();
    // The original counter has returned to a segment already read. The
    // source in this fixture uses name 3.ts at the edge, so verify both
    // the sequence and address are part of the identity.
    assert.equal(router.cacheCenter.live.window.at(-1).seq, edge + 2);
    seq = 50000;
    await list();
    seq = 52;
    await list();
    assert.equal(router.cacheCenter.live.window.at(-1).seq, edge + 3, 'do not replay an already read edge');
    for (flags of ['#EXT-X-KEY:METHOD=AES-128,URI="key"\n', '#EXT-X-BYTERANGE:188@0\n', '#EXT-X-MAP:URI="init"\n']) {
      assert(!(await list()).some(path => path.includes('livePart=')));
    }
    flags = '';
    router.cacheCenter.setMedia({ status: 'STOPPED', sessionId: state.sessionId });
    assert.equal(router.cacheCenter.live.parts.size, 0);
    assert.equal(router.cacheCenter.live.pending.size, 0);
    assert(!(await list(state.sessionId + 1)).some(path => path.includes('livePart=')));
    console.log('PASS: two live reads ahead, fallback, TS PTS/DTS continuity both directions, sequence reuse and isolation');
  } finally {
    release();
    router.cacheCenter.close();
    await router.adFilter.close();
    for (const server of [proxy, origin]) { server.closeAllConnections(); server.close(); }
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
