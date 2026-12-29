'use strict';
const assert = require('assert/strict');
const http = require('http');
const { GoProxySidecar } = require('../src/services/goProxySidecar');

(async () => {
  const payload = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 17 + 3) & 255;
  let block0Hits = 0;
  const upstream = http.createServer((req, res) => {
    const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    if (!match) { res.writeHead(200); res.end(payload); return; }
    const start = Number(match[1]);
    if (start === 0) block0Hits++;
    const end = match[2] ? Math.min(Number(match[2]), payload.length - 1) : payload.length - 1;
    res.writeHead(206, {
      'Content-Type': 'video/mp4',
      'Content-Range': `bytes ${start}-${end}/${payload.length}`,
      'Content-Length': String(end - start + 1),
      ETag: '"node-go-etag"',
    });
    res.end(payload.subarray(start, end + 1));
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const targetUrl = `http://127.0.0.1:${upstream.address().port}/video.mp4`;
  const sidecar = new GoProxySidecar({ enabled: true });
  try {
    assert.ok(sidecar.available(), 'Go sidecar binary must exist in build/tools');
    const ready = await sidecar.start();
    assert.equal(ready, true, 'Go sidecar failed to start');
    assert.equal(sidecar.pollTimer, null, 'idle window helper does not need media stats');
    sidecar.setMedia(targetUrl, 'PLAYING');
    assert.ok(sidecar.pollTimer);
    sidecar.setPlaybackInfo({ width: 3840, height: 2160, duration: 600 }, targetUrl);

    const readAll = stream => new Promise((resolve, reject) => {
      const chunks = [];
      stream.on('data', c => chunks.push(c));
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', reject);
    });

    const first = await sidecar.openRange(targetUrl, { 'user-agent': 'MobileTV-Test' }, 's1', 'bytes=0-196607', new AbortController().signal);
    assert.equal(first.status, 206);
    assert.equal(first.headers['x-media-proxy'], 'go-sidecar');
    const bytes1 = await readAll(first.stream);
    assert.deepEqual(bytes1, payload.subarray(0, 196608));

    assert.equal(block0Hits, 1, 'Block 0 must only be fetched once');
    const second = await sidecar.openRange(targetUrl, { 'user-agent': 'MobileTV-Test' }, 's1', 'bytes=1024-8191', new AbortController().signal, { seekRead: true });
    assert.equal(second.status, 206);
    const bytes2 = await readAll(second.stream);
    assert.deepEqual(bytes2, payload.subarray(1024, 8192));
    assert.equal(block0Hits, 1, 'Cached sub-range in block 0 must hit Go sidecar RAM without upstream roundtrip');

    await sidecar.refreshStats();
    const st = sidecar.stats();
    assert.equal(st.engine, 'go-sidecar');
    assert.equal(st.profile, '4K');
    assert.equal(st.active, true);
    assert.ok(st.hits >= 1);
    const signal = new AbortController().signal;
    const probe = await sidecar.readCached(targetUrl, 's1', 'bytes=98300-98310', signal);
    assert.equal(probe.status, 206);
    assert.equal(probe.headers['content-range'], 'bytes 98300-98310/' + payload.length);
    assert.deepEqual(await readAll(probe.stream), payload.subarray(98300, 98311));
    assert.equal(await sidecar.readCached(targetUrl, 's2', 'bytes=0-2047', signal), null);
    assert.equal(await sidecar.readCached(targetUrl + '?other', 's1', 'bytes=0-2047', signal), null);
    assert.equal(await sidecar.readCached(targetUrl, 's1', 'bytes=0-', signal), null);
    await sidecar.refreshStats();
    assert.equal(sidecar.stats().readOffset, st.readOffset, 'probe must not move the playback window');
    assert.equal(block0Hits, 1, 'read-only misses cannot fetch from the origin');

    // Verify Go HLS segment cache + concurrent read-ahead prefetching
    const segHits = new Map();
    const segPayload = Buffer.alloc(16384, 0x47);
    const hlsUpstream = http.createServer((req, res) => {
      segHits.set(req.url, (segHits.get(req.url) || 0) + 1);
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': String(segPayload.length) });
      setTimeout(() => res.end(segPayload), 20);
    });
    await new Promise(r => hlsUpstream.listen(0, '127.0.0.1', r));
    const hlsBase = `http://127.0.0.1:${hlsUpstream.address().port}`;
    try {
      const m3u8 = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\n0.ts\n#EXTINF:6,\n1.ts\n#EXTINF:6,\n2.ts\n#EXTINF:6,\n3.ts\n#EXT-X-ENDLIST\n';
      const regOk = await sidecar.registerPlaylist(m3u8, `${hlsBase}/index.m3u8`, 'hls-test', { 'user-agent': 'MobileTV-Test' });
      assert.equal(regOk, true);
      const zero = hlsBase + '/0.ts';
      assert.equal(await sidecar.readCached(zero, 'hls-test', '', signal), null);
      const browser = await sidecar.openSegment(zero, {}, 'hls-test', { clientPrefetch: true }, signal);
      assert.deepEqual(await readAll(browser.stream), segPayload);
      const peek = await sidecar.readCached(zero, 'hls-test', '', signal);
      assert.deepEqual(await readAll(peek.stream), segPayload);
      assert.equal(await sidecar.readCached(zero, 'other-scope', '', signal), null);
      await new Promise(r => setTimeout(r, 100));
      assert.deepEqual([...segHits], [['/0.ts', 1]], 'browser and probe must not start native lookahead');
      const s0 = await sidecar.openSegment(`${hlsBase}/0.ts`, { 'user-agent': 'MobileTV-Test' }, 'hls-test', {}, new AbortController().signal);
      assert.equal(s0.status, 200);
      assert.equal(s0.headers['x-media-cache'], 'HIT');
      assert.equal(segHits.get('/0.ts'), 1, 'native playback uses the browser fill');
      assert.equal(s0.headers['x-media-proxy'], 'go-sidecar');
      assert.deepEqual(await readAll(s0.stream), segPayload);
      // Give Go goroutines a brief moment to concurrently prefetch 1.ts..3.ts
      await new Promise(r => setTimeout(r, 200));
      for (const idx of [1, 2, 3]) {
        const s = await sidecar.openSegment(`${hlsBase}/${idx}.ts`, { 'user-agent': 'MobileTV-Test' }, 'hls-test', {}, new AbortController().signal);
        assert.equal(s.status, 200);
        assert.equal(s.headers['x-media-cache'], 'HIT', `segment ${idx}.ts should be prefetched HIT in Go`);
        assert.deepEqual(await readAll(s.stream), segPayload);
        assert.equal(segHits.get(`/${idx}.ts`), 1, `segment ${idx}.ts fetched only once`);
      }
      await sidecar.refreshStats();
      const segSt = sidecar.segmentStats();
      assert.equal(segSt.engine, 'go-sidecar');
      assert.ok(segSt.prefetched >= 3, 'Go must prefetch upcoming HLS segments concurrently');
      assert.ok(segSt.hits >= 3);
    } finally {
      await new Promise(r => hlsUpstream.close(r));
    }

    const previous = sidecar.child;
    await new Promise(resolve => {
      previous.once('exit', resolve);
      previous.kill();
    });
    assert.equal(sidecar.isReady(), false);
    const restart = sidecar.start();
    assert.equal(sidecar.start(), restart, 'Concurrent requests should share one replacement process');
    assert.equal(await restart, true);
    assert.notEqual(sidecar.child, previous);
    assert.ok(sidecar.isReady());
    assert.equal((await sidecar.control('GET', '/stats/all')).status, 200);
    sidecar.setMedia('', 'STOPPED');
    assert.equal(sidecar.pollTimer, null, 'stop releases the periodic stats task');
    console.log('PASS: Node -> Go sidecar Range + HLS, adaptive caching and restart after unexpected exit');
  } finally {
    sidecar.close();
    await new Promise(r => upstream.close(r));
  }
})().catch(err => { console.error(err); process.exitCode = 1; });
