const { setTimeout: delay } = require('timers/promises');

const priorities = { subtitle: 0, tracks: 1, clock: 2, preview: 3 };
const busy = () => Object.assign(new Error('正在优先缓冲视频，请稍后重试'), { status: 429 });

// Foreground reads and their bounded lookahead never queue behind FFmpeg.
// Jobs share work, but each HTTP caller owns only its own subscription.
class PlaybackScheduler {
  constructor({ now = Date.now, limit = 2, queueLimit = 8 } = {}) {
    this.now = now;
    this.limit = limit;
    this.queueLimit = queueLimit;
    this.jobs = new Map();
    this.running = new Set();
    this.queue = [];
    this.network = [];
    this.foreground = 0;
    this.downloading = 0;
    this.busyUntil = 0;
    this.seekUntil = 0;
    this.counts = { started: 0, joined: 0, cancelled: 0, deferred: 0 };
  }

  get pressured() { return this.now() < Math.max(this.busyUntil, this.seekUntil); }

  // Demand reads start immediately. Protect the wait for their first bytes
  // without throttling background work for the lifetime of a long stream.
  async playback(work) {
    this.foreground++;
    try { return await work(); }
    finally {
      this.foreground--;
      this.drainNetwork();
    }
  }

  seek() {
    this.seekUntil = this.now() + 650;
    this.cancelPreviews();
  }

  telemetry({ buffering, bufferAhead, position, duration }, paused) {
    if (typeof buffering !== 'boolean' && !Number.isFinite(bufferAhead)) return;
    const nearEnd = duration > 0 && position >= duration - 1.5;
    const low = !paused && !nearEnd && (buffering || (bufferAhead >= 0 && bufferAhead < 1.5));
    // A disconnected receiver must not suppress previews indefinitely.
    this.busyUntil = low ? this.now() + 2000 : 0;
    if (low) this.cancelPreviews();
    else this.drainNetwork();
  }

  cancelPreviews() {
    for (const job of this.jobs.values()) {
      if (job.kind === 'preview') this.cancel(job, busy());
    }
  }

  // Count responses until the body is consumed, not just until headers arrive.
  // Playback never uses these slots. During recovery only one cold probe read
  // is allowed at a time, including speculative blocks from the same decoder.
  async open(work, signal) {
    signal.throwIfAborted();
    if (this.network.length >= 24) throw busy();
    await new Promise((resolve, reject) => {
      const item = { signal, resolve, abort: () => {
        this.network = this.network.filter(entry => entry !== item);
        reject(signal.reason);
      } };
      signal.addEventListener('abort', item.abort, { once: true });
      this.network.push(item);
      this.drainNetwork();
    });
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.downloading--;
      this.drainNetwork();
    };
    try {
      signal.throwIfAborted();
      const result = await work();
      const stream = result.upRes;
      if (stream.destroyed || stream.readableEnded) release();
      else stream.once('end', release).once('close', release).once('error', release);
      return result;
    } catch (error) { release(); throw error; }
  }

  drainNetwork() {
    const limit = this.pressured || this.foreground ? 1 : 6;
    while (this.downloading < limit && this.network.length) {
      const item = this.network.shift();
      item.signal.removeEventListener('abort', item.abort);
      this.downloading++;
      item.resolve();
    }
  }

  async run(kind, key, signal, work) {
    signal?.throwIfAborted();
    if (kind === 'preview' && this.pressured) {
      this.counts.deferred++;
      throw busy();
    }
    const id = kind + ':' + key;
    let job = this.jobs.get(id);
    if (job) {
      this.counts.joined++;
    } else {
      if (kind === 'preview' || this.running.size >= this.limit) this.cancelPreviews();
      if (this.queue.length >= this.queueLimit) throw busy();
      job = { id, kind, work, controller: new AbortController(), readers: new Set() };
      this.jobs.set(id, job);
      this.queue.push(job);
      this.queue.sort((a, b) => priorities[a.kind] - priorities[b.kind]);
    }
    return new Promise((resolve, reject) => {
      const reader = { resolve, reject, signal, abort: () => {
        job.readers.delete(reader);
        reject(signal.reason);
        if (!job.readers.size) this.cancel(job, signal.reason);
      } };
      job.readers.add(reader);
      signal?.addEventListener('abort', reader.abort, { once: true });
      this.pump();
    });
  }

  pump() {
    while (this.queue.length && this.running.size < this.limit) {
      const job = this.queue.shift();
      this.running.add(job);
      this.counts.started++;
      this.execute(job);
    }
  }

  async execute(job) {
    const { signal } = job.controller;
    try {
      // Leave bandwidth for the new playback window on a seek. Explicit
      // actions still make progress when the network stays slow.
      if (this.pressured) await delay(250, undefined, { signal });
      signal.throwIfAborted();
      const value = await job.work(signal);
      this.finish(job, null, value);
    } catch (error) {
      this.finish(job, error);
    } finally {
      this.running.delete(job);
      this.pump();
    }
  }

  finish(job, error, value) {
    if (this.jobs.get(job.id) !== job) return;
    this.jobs.delete(job.id);
    for (const reader of job.readers) {
      reader.signal?.removeEventListener('abort', reader.abort);
      if (error) reader.reject(error);
      else reader.resolve(value);
    }
    job.readers.clear();
  }

  cancel(job, reason) {
    this.counts.cancelled++;
    this.queue = this.queue.filter(item => item !== job);
    this.finish(job, reason);
    job.controller.abort(reason);
  }

  reset() {
    const reason = Object.assign(new Error('播放已切换'), { status: 409 });
    for (const job of this.jobs.values()) this.cancel(job, reason);
    this.busyUntil = this.seekUntil = 0;
  }

  stats() {
    return { ...this.counts, pressured: this.pressured, foreground: this.foreground, downloading: this.downloading,
      waiting: this.network.length, running: [...this.running].map(j => j.kind),
      queued: this.queue.map(j => j.kind) };
  }
}

module.exports = { PlaybackScheduler };
