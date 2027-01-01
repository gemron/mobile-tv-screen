'use strict';

const { PassThrough, pipeline } = require('stream');

// One-use read-ahead for the active native HLS reader. The live origin may
// recycle a filename, so URLs alone can never identify a buffered segment.
class LiveSegments {
  constructor(open) {
    this.open = open;
    this.serial = 0;
    this.parts = new Map();
    this.pending = new Map();
    this.clear();
  }

  clear() {
    this.refresh?.abort();
    this.future = null;
    this.lastRead = null;
    this.recent = [];
    for (const item of this.pending.values()) item.abort();
    this.pending.clear();
    this.parts.clear();
    this.window = [];
    this.sequenceOffset = 0;
    this.stats = { started: 0, used: 0, reads: 0, anchored: 0, corrections: 0, sequenceResets: 0 };
  }

  parse(text, base) {
    if (/^#EXT-X-(?:ENDLIST|KEY|MAP|BYTERANGE|PART|PRELOAD-HINT|SKIP|GAP|I-FRAMES-ONLY)\b/m.test(text)) return;
    const match = text.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)\s*$/m);
    if (!match) return;
    let seq = Number(match[1]), duration;
    const list = [];
    for (const line of text.split(/\r?\n/)) {
      const value = line.trim();
      if (value.startsWith('#EXTINF:')) duration = Number(value.slice(8).split(',')[0]);
      if (!value || value.startsWith('#')) continue;
      if (!(duration > 0 && duration <= 60) || !Number.isSafeInteger(seq) || list.length >= 128) return;
      let url;
      try { url = new URL(value, base); } catch { return; }
      if (!/^https?:$/.test(url.protocol) || !/\.ts$/i.test(url.pathname)) return;
      list.push({ url: url.href, duration, originSeq: seq, seq: seq++ });
      duration = undefined;
    }
    if (!list.length || new Set(list.map(p => p.url)).size !== list.length) return;
    return list;
  }

  register(text, base, source, scope) {
    const list = this.parse(text, base);
    if (!list) return;
    this.refresh?.abort();
    const last = this.window.at(-1);
    if (last && (last.scope !== scope || last.source !== source)) {
      this.clear();
    } else if (last) {
      // Some relays splice in an unrelated playlist counter and later
      // return to the original one. Keep the reader moving in both cases.
      const delta = list[0].seq + this.sequenceOffset - last.seq;
      if (Math.abs(delta) > Math.max(30, this.window.length + list.length)) {
        // The rest of the replacement window predates the switch. Appending
        // every entry here would add two old segments on every ad break.
        const newest = list.at(-1);
        const replay = this.recent.some(p => p.originSeq === newest.originSeq && p.url === newest.url);
        this.sequenceOffset = last.seq + (replay ? 0 : 1) - newest.seq;
        this.stats.sequenceResets++;
      }
    }
    for (const part of list) part.seq += this.sequenceOffset;
    const previous = new Map(this.window.map(p => [p.seq, p]));
    if (this.future) previous.set(this.future.seq, this.future);
    this.future = null;
    this.window = list.map(item => {
      const old = previous.get(item.seq);
      const part = old?.url === item.url ? old : {
        ...item, id: String(++this.serial), source, scope, clock: {},
      };
      this.parts.set(part.id, part);
      return part;
    });
    const valid = new Set(this.window.map(p => p.id));
    for (const [id, item] of this.pending) if (!valid.has(id)) item.abort();
    for (const id of this.parts.keys()) if (!valid.has(id)) this.parts.delete(id);
    return { parts: new Map(this.window.map(p => [p.url, p.id])), sequence: this.window[0].seq };
  }

  request(id, url, scope, headersFor, signal) {
    const part = this.parts.get(id);
    if (!part || part.url !== url || part.scope !== scope) return;
    const pending = this.pending.get(id);
    if (pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      signal.addEventListener('abort', pending.abort, { once: true });
    }
    // The manifest can slide past undelivered segments. Only anchor to
    // the previous demand read, never a listed but skipped segment.
    if (!part.requested) {
      if (this.lastRead && this.lastRead.seq < part.seq) part.previous = this.lastRead.clock;
      this.lastRead = part;
      this.recent.push({ originSeq: part.originSeq, url: part.url });
      if (this.recent.length > 16) this.recent.shift();
      this.stats.reads++;
      part.requested = true;
    }
    if (part === this.window.at(-1)) {
      // If the last download is still running after half a segment, check
      // once for the next publication. Never guess future segment URLs.
      this.refresh?.abort();
      const controller = this.refresh = new AbortController();
      const timer = setTimeout(() => {
        this.checkNext(part, headersFor, controller.signal).catch(() => {});
      }, Math.max(1000, part.duration * 500));
      timer.unref();
      controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
      signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    // Open the demand request first. Never hold it up for a future segment.
    setImmediate(() => {
      if (this.parts.get(id) !== part) return;
      const index = this.window.indexOf(part);
      for (const next of this.window.slice(index + 1, index + 3)) {
        if (next.requested || this.pending.has(next.id) || this.pending.size >= 2) continue;
        const headers = headersFor(next.url);
        if (headers) this.start(next, headers);
      }
    });
    return { part, opened: pending?.ready };
  }

  async checkNext(part, headersFor, signal) {
    if (this.pending.size >= 2 || this.future || signal.aborted) return;
    const headers = headersFor(part.source);
    if (!headers) return;
    delete headers.Range;
    const { upRes, finalUrl } = await this.open(part.source, headers, 5, signal);
    if (upRes.statusCode !== 200) { upRes.destroy(); return; }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of upRes) {
      if ((bytes += chunk.length) > 128 * 1024) return;
      chunks.push(chunk);
    }
    if (signal.aborted || this.pending.size >= 2 || this.window.at(-1) !== part) return;
    const list = this.parse(Buffer.concat(chunks).toString('utf8'), finalUrl);
    const item = list?.find(p => p.seq + this.sequenceOffset === part.seq + 1);
    if (!item) return;
    const nextHeaders = headersFor(item.url);
    if (!nextHeaders) return;
    this.future = { ...item, seq: part.seq + 1, id: String(++this.serial),
      source: part.source, scope: part.scope, clock: {} };
    this.start(this.future, nextHeaders);
  }

  start(part, headers) {
    const controller = new AbortController();
    const { id } = part;
    const item = { abort: () => {
      controller.abort();
      item.stream?.destroy();
      clearTimeout(item.timer);
      if (this.pending.get(id) === item) this.pending.delete(id);
    } };
    this.pending.set(id, item);
    this.stats.started++;
    item.timer = setTimeout(item.abort, Math.min(45000, Math.max(12000, part.duration * 3000)));
    item.timer.unref();
    item.ready = this.open(part.url, headers, 5, controller.signal).then(opened => {
      const { upRes } = opened;
      if (controller.signal.aborted || ![200, 206].includes(upRes.statusCode) ||
          (upRes.statusCode === 206 && !/^bytes 0-/.test(upRes.headers['content-range'] || '')) ||
          /^(?:application\/(?:json|xhtml\+xml)|text\/html)/i.test(upRes.headers['content-type'] || '')) {
        upRes.destroy();
        item.abort();
        return;
      }
      // Backpressure bounds unread data even for unexpectedly large files.
      // The player can join a download in progress without waiting for EOF.
      const stream = item.stream = new PassThrough({ highWaterMark: 4 * 1024 * 1024 });
      stream.statusCode = upRes.statusCode;
      stream.headers = upRes.headers;
      pipeline(upRes, stream, err => { if (err) item.abort(); });
      return { ...opened, upRes: stream };
    }).catch(() => { item.abort(); });
  }
}

module.exports = { LiveSegments };
