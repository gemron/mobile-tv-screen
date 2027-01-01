const { SegmentCache } = require('./segmentCache');
const { LiveSegments } = require('./liveSegments');
const { OriginalRangeCache } = require('./originalRangeCache');
const { OriginalHttpPool } = require('./originalHttpPool');
const { GoProxySidecar } = require('./goProxySidecar');
const { PlaybackScheduler } = require('./playbackScheduler');

async function waitForFill(entry, signal) {
  if (!entry?.then) return entry;
  signal.throwIfAborted();
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([entry, cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}

// One owner for the two media stores. File offsets and HLS sequence numbers
// have different eviction rules; neither should be moved by a metadata read.
class MediaCacheCenter {
  constructor(options, open, snapshot) {
    this.snapshot = snapshot;
    this.generation = 0;
    this.scheduler = new PlaybackScheduler();
    this.segments = new SegmentCache(options.cache);
    this.live = new LiveSegments(open);
    this.pool = options.originalCache?.open ? null : new OriginalHttpPool({ fallback: open, connectionsPerOrigin: 4 });
    this.ranges = new OriginalRangeCache({
      open: this.pool ? this.pool.open.bind(this.pool) : open, adaptive: true, ...options.originalCache,
    });
    this.go = options.goSidecar !== undefined ? options.goSidecar
      : (this.pool && process.env.MOBILETV_GO_PROXY !== '0' ? new GoProxySidecar() : null);
    if (this.go && options.cache) {
      const { maxBytes, maxEntryBytes, ttlMs, maxFills, prefetchAhead = 0 } = options.cache;
      this.go.configureSegments({ maxBytes, maxEntryBytes, ttlMs, maxFills, prefetchAhead });
    }
    this.reuse = { segmentHits: 0, rangeHits: 0, bytes: 0 };
    // Preserve the existing router control/status API without overriding
    // the stores' own clear() and setMedia() methods.
    this.mediaCache = {
      clear: () => { this.live.clear(); this.segments.clear(); this.go?.clearSegments(); },
      stats: () => this.segmentStats(),
    };
    this.originalCache = {
      setMedia: (url, status) => this.setMedia({ url, status }),
      setPlaybackInfo: (info, media) => this.setPlaybackInfo(info, media),
      clear: () => { this.live.clear(); this.go?.clear(); this.ranges.clear(); this.segments.clear(); },
      close: () => this.close(),
      stats: () => this.rangeStats(),
    };
  }

  setMedia({ url, status, sessionId }) {
    const next = !url || ['IDLE', 'STOPPED'].includes(status) ? '' : url;
    if (next === this.media && this.sessionId === sessionId) return;
    this.generation++;
    this.live.clear();
    if (this.media && next === this.media) {
      this.ranges.clear();
      this.go?.clear();
    } else if (this.media && next) {
      this.go?.clearSegments();
    }
    this.segments.clear();
    this.scheduler.reset();
    this.media = next;
    this.sessionId = sessionId;
    this.ranges.setMedia(url, status);
    this.go?.setMedia(url, status);
  }

  // Scope is captured when the request starts. A late response from an old
  // session cannot be reused even if a source recycles the exact same URL.
  scope(referer, context) {
    return JSON.stringify([this.generation, referer, context]);
  }

  setPlaybackInfo(info, media) {
    const current = this.snapshot();
    if (current.url === media && (current.metadata?.isLive || /mpegurl|dash\+xml/i.test(current.metadata?.mimeType || ''))) return false;
    if (/[?&]hls=1(?:&|$)|\.(?:m3u8?|mpd)(?:$|[?#&]|%3f)/i.test(media || '')) return false;
    this.go?.setPlaybackInfo(info, media);
    return this.ranges.setPlaybackInfo(info, media);
  }

  async registerPlaylist(body, url, scope, headers, dynamic) {
    this.segments.registerPlaylist(body, url, scope);
    if (!dynamic && this.go?.available()) await this.go.registerPlaylist(body, url, scope, headers);
  }

  async playbackRange({ url, requestUrl, headers, scope, range, seekRead, signal, nodeEligible }) {
    if (this.go?.available()) {
      try {
        const entry = await this.go.openRange(requestUrl, headers, scope, range, signal, { seekRead });
        if (entry && [206, 416].includes(entry.status)) return entry;
        entry?.stream?.destroy();
      } catch { signal.throwIfAborted(); }
    }
    if (nodeEligible) return this.ranges.response(url, headers, scope, range, signal, { seekRead });
    return null;
  }

  async segment({ url, scope, key, headers, dynamic, clientPrefetch, passive, signal }) {
    if (passive) {
      const local = await waitForFill(this.segments.peek(key), signal);
      signal.throwIfAborted();
      const hit = local ? { status: 200, headers: { ...local.headers, 'X-Media-Cache': 'HIT' }, body: local.body }
        : !dynamic && await this.go?.readCached?.(url, scope, '', signal);
      if (hit) {
        this.reuse.segmentHits++;
        this.reuse.bytes += hit.body?.length || Number(hit.headers['content-length']) || 0;
      }
      return hit;
    }
    if (!dynamic && this.go?.available()) {
      try {
        const hit = await this.go.openSegment(url, headers, scope, { clientPrefetch }, signal);
        if (hit) return hit;
      } catch { signal.throwIfAborted(); }
    }
    const entry = this.segments.get(key);
    if (entry) return { status: 200, headers: { ...entry.headers, 'X-Media-Cache': 'HIT' }, body: entry.body };
    const pending = this.segments.pending(key);
    if (!pending) return { fill: this.segments.begin(key) };
    const shared = await waitForFill(pending, signal);
    signal.throwIfAborted();
    if (!shared) return { fill: this.segments.begin(key) };
    return { status: 200, headers: { ...shared.headers, 'X-Media-Cache': 'COALESCED' }, body: shared.body };
  }

  async readRange(source, headers, signal) {
    const range = headers.Range;
    if (source.dynamic || headers['If-Range'] || !/^bytes=\d+-\d+$/.test(range)) return null;
    const scope = source.scope || '';
    const local = await this.ranges.peek(source.url, scope, range, signal);
    signal.throwIfAborted();
    const upRes = local || (await this.go?.readCached?.(source.url, scope, range, signal))?.stream;
    if (!upRes) return null;
    this.reuse.rangeHits++;
    this.reuse.bytes += Number(upRes.headers['content-length']) || 0;
    return { upRes };
  }

  // Per-decoder readers keep their own cursors, deadlines and byte limits.
  // Only cold reads use their network allowance, shared across all tasks.
  reader(source, open) {
    const pool = new OriginalHttpPool({ fallback: open });
    return {
      open: (...args) => this.openAuxiliary(source, pool, ...args),
      close: () => pool.close(),
    };
  }

  async openAuxiliary(source, pool, url, headers, redirects, signal) {
    const hit = await this.readRange(source, headers, signal);
    if (hit) return hit;
    return this.scheduler.open(() => pool.open(url, headers, redirects, signal), signal);
  }

  segmentStats() {
    const js = this.segments.stats();
    if (!this.go?.isReady()) return js;
    const go = this.go.segmentStats();
    if (!js.misses && !js.hits && !js.filling) return go;
    const combined = { ...go, engine: 'go-sidecar+node' };
    for (const key of ['bytes', 'maxBytes', 'entries', 'filling', 'hits', 'misses', 'coalesced']) {
      combined[key] = (go[key] || 0) + js[key];
    }
    return combined;
  }

  rangeStats() {
    const js = this.ranges.stats();
    if (this.go?.isReady()) {
      const go = this.go.stats();
      if (go.active || !js.active) return go;
    }
    return this.pool ? { ...js, transport: this.pool.stats() } : js;
  }

  stats() { return { ...this.scheduler.stats(), reuse: { ...this.reuse },
    live: { ...this.live.stats, pending: this.live.pending.size } }; }

  close() {
    this.live.clear();
    this.scheduler.reset();
    this.segments.clear();
    this.go?.close();
    this.ranges.close();
    this.pool?.close();
  }
}

module.exports = { MediaCacheCenter };
