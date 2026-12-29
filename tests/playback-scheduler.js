'use strict';
const assert = require('node:assert/strict');
const { Readable, PassThrough } = require('node:stream');
const { buffer } = require('node:stream/consumers');
const { setImmediate: tick } = require('node:timers/promises');
const { PlaybackScheduler } = require('../src/services/playbackScheduler');
const { MediaCacheCenter } = require('../src/services/mediaCacheCenter');

function latch() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

async function scheduling() {
  let now = 1;
  const scheduler = new PlaybackScheduler({ limit: 1, now: () => now });
  const gate = latch(), order = [];
  const first = new AbortController();
  const request = scheduler.run('tracks', 'same', first.signal, async signal => {
    await gate.promise;
    assert.ok(!signal.aborted);
    return 42;
  });
  const joined = scheduler.run('tracks', 'same', null, () => assert.fail('duplicate worker'));
  first.abort();
  await assert.rejects(request, { name: 'AbortError' });
  const waiting = ['clock', 'subtitle', 'preview'].map(kind =>
    scheduler.run(kind, 'one', null, () => order.push(kind)));
  gate.release();
  assert.equal(await joined, 42);
  await Promise.all(waiting);
  assert.deepEqual(order, ['subtitle', 'clock', 'preview']);
  assert.equal(scheduler.stats().joined, 1);

  let cancelled = false;
  const slow = scheduler.run('preview', 11, null, signal => new Promise(resolve => {
    signal.addEventListener('abort', () => { cancelled = true; resolve(); });
  }));
  scheduler.seek();
  await assert.rejects(slow, { status: 429 });
  assert.ok(cancelled);
  await assert.rejects(scheduler.run('preview', 12, null, () => 1), { status: 429 });
  now += 700;
  assert.equal(await scheduler.run('preview', 13, null, () => 3), 3);
  scheduler.telemetry({ bufferAhead: 0.5 }, false);
  await assert.rejects(scheduler.run('preview', 14, null, () => 4), { status: 429 });
  now += 2100;
  assert.equal(scheduler.pressured, false, 'stale telemetry expires');
  scheduler.telemetry({ buffering: true }, true);
  assert.equal(scheduler.pressured, false, 'paused playback accepts hover frames');

  const block = latch();
  const old = scheduler.run('tracks', 99, null, () => block.promise);
  const queued = scheduler.run('subtitle', 1, null, () => assert.fail('stale session'));
  scheduler.reset();
  const next = scheduler.run('tracks', 99, null, () => 'new');
  block.release('old');
  await Promise.all([old, queued].map(p => assert.rejects(p, { status: 409 })));
  assert.equal(await next, 'new');
  assert.deepEqual(scheduler.stats().running, []);
}

async function bandwidth() {
  const scheduler = new PlaybackScheduler();
  const active = latch();
  const demand = scheduler.playback(() => active.promise);
  const open = signal => scheduler.open(() => ({ upRes: new PassThrough() }), signal);
  const one = await open(new AbortController().signal);
  const stop = new AbortController();
  const cancelled = open(stop.signal);
  const two = open(new AbortController().signal);
  assert.equal(scheduler.stats().downloading, 1);
  assert.equal(scheduler.stats().waiting, 2);
  stop.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal(await scheduler.playback(() => 'foreground'), 'foreground');
  active.release();
  await demand;
  const second = await two;
  assert.equal(scheduler.stats().downloading, 2);
  one.upRes.destroy();
  second.upRes.destroy();
  await tick();
  assert.equal(scheduler.stats().downloading, 0);
  assert.equal(scheduler.stats().waiting, 0);
}

async function sharedRanges() {
  const block = 96 * 1024, bytes = Buffer.alloc(2 * block + 13, 7);
  const url = 'https://video.example/movie.mp4', scope = 'referrer\nprivate-token';
  const gate = latch(), started = latch();
  let requests = 0;
  const open = async (_, { Range }) => {
    requests++;
    const [, a, b] = Range.match(/bytes=(\d+)-(\d+)/);
    const start = Number(a), end = Math.min(Number(b), bytes.length - 1);
    if (!start) { started.release(); await gate.promise; }
    const headers = { 'content-range': `bytes ${start}-${end}/${bytes.length}`,
      'cache-control': start >= 2 * block ? 'no-store' : 'max-age=30', etag: '"a"' };
    return { upRes: Object.assign(Readable.from([bytes.subarray(start, end + 1)]), { statusCode: 206, headers }) };
  };
  const center = new MediaCacheCenter({ originalCache: { open, ahead: 0 } }, open, () => ({}));
  const signal = new AbortController().signal;
  const state = { sessionId: 1, url, status: 'PLAYING' };
  const peek = (range, context = scope) => center.readRange({ url, scope: context }, { Range: range }, signal);
  try {
    center.setMedia(state);
    const main = center.playbackRange({ url, scope, range: 'bytes=0-', headers: {}, signal, nodeEligible: true });
    await started.promise;
    const probe = peek('bytes=1-9');
    gate.release();
    assert.deepEqual(await buffer((await main).stream), bytes);
    assert.deepEqual(await buffer((await probe).upRes), bytes.subarray(1, 10));
    const offset = center.rangeStats().readOffset;
    const cross = await peek('bytes=98301-98309');
    assert.equal(cross.upRes.headers['content-range'], 'bytes 98301-98309/' + bytes.length);
    assert.deepEqual(await buffer(cross.upRes), bytes.subarray(98301, 98310));
    assert.equal(await peek('bytes=0-3', 'different-token'), null);
    assert.equal(await peek('bytes=196608-196620'), null, 'no-store data stays private to playback');
    assert.equal(center.rangeStats().readOffset, offset);
    assert.equal(requests, 3);
    center.setMedia({ ...state, status: 'PAUSED' });
    assert.ok(await peek('bytes=0-3'));
    center.setMedia({ ...state, sessionId: 2 });
    assert.equal(await peek('bytes=0-3'), null, 'same URL in a new session must not reuse old blocks');
    assert.ok(!JSON.stringify(center.stats()).includes('private-token'));
  } finally { gate.release(); center.close(); }
}

(async () => {
  await scheduling();
  await bandwidth();
  await sharedRanges();
  console.log('PASS: playback priority, shared cancellation, pressure recovery, passive range joins and isolation');
})().catch(error => { console.error(error); process.exitCode = 1; });
