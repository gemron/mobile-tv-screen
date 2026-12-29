'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { randomBytes } = require('crypto');

function findSidecarBinary() {
  if (process.env.MOBILETV_GO_PROXY_BIN) {
    return fs.existsSync(process.env.MOBILETV_GO_PROXY_BIN) ? process.env.MOBILETV_GO_PROXY_BIN : '';
  }
  const name = process.platform === 'win32' ? 'mobiletv-media-proxy.exe' : 'mobiletv-media-proxy';
  const candidates = [
    path.join(path.dirname(process.execPath), '..', 'tools', name),
    path.join(path.dirname(process.execPath), 'tools', name),
    path.join(__dirname, '..', '..', '..', 'tools', name),
    path.join(__dirname, '..', '..', 'build', 'tools', name),
  ];
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch { /* Ignore */ }
  }
  return '';
}

class GoProxySidecar {
  constructor({ binary = findSidecarBinary(), enabled = process.env.MOBILETV_GO_PROXY !== '0' } = {}) {
    this.binary = enabled ? binary : '';
    this.token = randomBytes(24).toString('hex');
    this.child = null;
    this.port = 0;
    this.closed = false;
    this.readyPromise = null;
    this.retryAfter = 0;
    this.agent = new http.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16 });
    this.lastStats = {
      active: false, engine: 'go-sidecar', profile: '默认', highBitrate: false, targetSeconds: 0,
      bytes: 0, maxBytes: 32 * 1024 * 1024, blockBytes: 96 * 1024, parallelLimit: 96, aheadBytes: 0,
      contiguousAheadBytes: 0, forwardBytes: 0, historyBytes: 0, readOffset: 0, totalBytes: 0,
      headWaitingMs: 0, estimatedAheadSeconds: 0, entries: 0, filling: 0, queued: 0,
      hits: 0, misses: 0, coalesced: 0, downloadedBytes: 0, receivedBytes: 0,
      failures: 0, evictions: 0, retries: 0, timeouts: 0, failedAhead: 0,
      transport: { engine: 'go-http2', connectionsPerOrigin: 4, h2Requests: 0, fallbackRequests: 0 },
    };
    this.lastSegmentStats = {
      engine: 'go-sidecar', bytes: 0, maxBytes: 128 * 1024 * 1024, entries: 0, filling: 0,
      prefetching: 0, hits: 0, misses: 0, coalesced: 0, prefetched: 0, evictions: 0,
      transport: { engine: 'go-http2', h2Requests: 0, fallbackRequests: 0 },
    };
    this.segmentConfig = null;
    this.pollTimer = null;
    this.lastMedia = { url: '', status: 'IDLE' };
    this.lastInfo = null;
  }

  available() { return Boolean(this.binary && !this.closed); }
  isReady() { return Boolean(this.port > 0 && !this.closed && this.child && !this.child.killed); }

  start() {
    if (!this.available() || Date.now() < this.retryAfter) return Promise.resolve(false);
    if (this.readyPromise) return this.readyPromise;
    let child;
    try {
      child = spawn(this.binary, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, MOBILETV_PROXY_TOKEN: this.token },
      });
    } catch {
      this.retryAfter = Date.now() + 1000;
      return Promise.resolve(false);
    }
    this.child = child;
    this.readyPromise = new Promise(resolve => {
      let settled = false;
      const done = ok => { if (!settled) { settled = true; clearTimeout(timer); resolve(ok); } };
      child.unref?.();
      child.stdin?.unref?.();
      child.stdout?.unref?.();
      child.stderr?.unref?.();
      const disconnected = () => {
        if (this.child === child) {
          if (!settled) this.retryAfter = Date.now() + 1000;
          this.port = 0;
          this.child = null;
          this.readyPromise = null;
          this.stopPolling();
        }
        done(false);
      };
      const failed = () => {
        if (this.child !== child) return;
        disconnected();
        try { child.kill(); } catch { /* Already gone */ }
      };
      const timer = setTimeout(failed, 5000);
      timer.unref?.();
      let stdout = '';
      child.stdout.on('data', chunk => {
        if (this.child !== child || this.port > 0 || this.closed) return;
        stdout += chunk.toString('utf8');
        const nl = stdout.indexOf('\n');
        if (nl < 0) return;
        try {
          const info = JSON.parse(stdout.slice(0, nl));
          if (Number.isInteger(info?.port) && info.port > 0) {
            this.port = info.port;
            this.passiveReads = info.passiveReads === true;
            // The desktop window helper uses this binary too, without media.
            if (this.lastMedia.url || this.segmentConfig) this.startPolling();
            const initTasks = [];
            if (this.segmentConfig) initTasks.push(this.control('POST', '/segments/config', this.segmentConfig).catch(() => {}));
            if (this.lastMedia.url) initTasks.push(this.control('POST', '/media', this.lastMedia).catch(() => {}));
            if (this.lastInfo) initTasks.push(this.control('POST', '/playback-info', { ...this.lastInfo.info, media: this.lastInfo.media }).catch(() => {}));
            Promise.all(initTasks).finally(() => done(true));
            return;
          }
        } catch { /* Fall through */ }
        failed();
      });
      child.stderr.resume();
      child.on('error', failed);
      child.on('exit', disconnected);
    });
    return this.readyPromise;
  }

  startPolling() {
    if (this.pollTimer || this.closed) return;
    this.pollTimer = setInterval(() => this.refreshStats(), 500);
    this.pollTimer.unref?.();
    this.refreshStats();
  }

  stopPolling() {
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
  }

  async refreshStats() {
    if (!this.isReady()) return;
    if (this.pollPromise) return this.pollPromise;
    this.pollPromise = (async () => {
      try {
        const res = await this.control('GET', '/stats/all');
        if (res?.status === 200 && res.body) {
          const parsed = JSON.parse(res.body);
          if (parsed?.originalCache) this.lastStats = parsed.originalCache;
          if (parsed?.mediaCache) this.lastSegmentStats = parsed.mediaCache;
        }
      } catch { /* Keep previous snapshot on transient hiccup */ }
      finally { this.pollPromise = null; }
    })();
    return this.pollPromise;
  }

  control(method, pathname, jsonBody) {
    if (!this.isReady()) return Promise.resolve(null);
    const payload = jsonBody !== undefined ? Buffer.from(JSON.stringify(jsonBody), 'utf8') : null;
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: this.port,
        path: pathname,
        method,
        agent: this.agent,
        timeout: 3000,
        headers: {
          'X-Sidecar-Token': this.token,
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
        },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode || 500, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('timeout', () => req.destroy(new Error('sidecar timeout')));
      req.on('error', reject);
      if (payload) req.end(payload); else req.end();
    });
  }

  setMedia(url, status) {
    const active = url && status && !['IDLE', 'STOPPED'].includes(status);
    if (!active || url !== this.lastMedia.url) this.lastInfo = null;
    this.lastMedia = { url: active ? url : '', status: status || 'IDLE' };
    if (!active) this.stopPolling();
    if (!this.isReady()) return;
    if (active) this.startPolling();
    this.control('POST', '/media', this.lastMedia).then(async () => {
      // An in-flight sample may still describe the previous movie.
      await this.pollPromise;
      return this.refreshStats();
    }).catch(() => {});
  }

  setPlaybackInfo(info, media) {
    if (!info || !Number.isInteger(info.width) || !Number.isInteger(info.height)) return false;
    this.lastInfo = { info, media: media || this.lastMedia.url };
    if (this.isReady()) this.control('POST', '/playback-info', { ...info, media: this.lastInfo.media }).then(() => this.refreshStats()).catch(() => {});
    return true;
  }

  clear() {
    this.lastInfo = null;
    if (this.isReady()) this.control('POST', '/clear').then(() => this.refreshStats()).catch(() => {});
  }

  stats() { return { ...this.lastStats }; }

  configureSegments(config) {
    if (!config || typeof config !== 'object') return;
    this.segmentConfig = { ...config };
    if (this.isReady()) this.control('POST', '/segments/config', this.segmentConfig).catch(() => {});
  }

  async registerPlaylist(content, baseUrl, scope, upstreamHeaders) {
    if (!this.binary || this.closed || !content) return false;
    const isFinite = /^#EXT-X-ENDLIST\s*$/m.test(content) && !/\bBYTERANGE[=:]|#EXT-X-(?:PART|PRELOAD-HINT)[:\s]/.test(content);
    if (!isFinite && !this.isReady()) return false;
    if (!this.isReady()) {
      const ok = await this.start();
      if (!ok || !this.isReady()) return false;
    }
    const cleanHeaders = {};
    for (const [k, v] of Object.entries(upstreamHeaders || {})) {
      if (v !== undefined && v !== null && !/^(range|if-range|host)$/i.test(k)) cleanHeaders[k] = String(v);
    }
    try {
      const res = await this.control('POST', '/segments/register', { content, baseUrl, scope: scope || '', headers: cleanHeaders });
      return res?.status === 200;
    } catch { return false; }
  }

  clearSegments() {
    this.lastSegmentStats = { ...this.lastSegmentStats, bytes: 0, entries: 0, filling: 0, prefetching: 0 };
    if (this.isReady()) this.control('POST', '/segments/clear').then(() => this.refreshStats()).catch(() => {});
  }

  segmentStats() { return { ...this.lastSegmentStats }; }

  // A read-only miss never starts the sidecar or opens an origin connection.
  async readCached(targetUrl, scope, range, signal) {
    if (!this.isReady() || !this.passiveReads) return null;
    const query = new URLSearchParams({ url: targetUrl, scope, passive: 'only' });
    return new Promise(resolve => {
      const req = http.get({
        hostname: '127.0.0.1', port: this.port, agent: this.agent, signal,
        path: (range ? '/cache/range?' : '/proxy/segment?') + query,
        headers: { 'X-Sidecar-Token': this.token, ...(range ? { Range: range } : {}) },
      }, res => {
        clearTimeout(timer);
        if (res.statusCode !== (range ? 206 : 200)) {
          res.resume();
          return resolve(null);
        }
        const { connection, 'transfer-encoding': transfer, 'keep-alive': keepAlive, ...headers } = res.headers;
        resolve({ status: res.statusCode, headers, stream: res });
      });
      const timer = setTimeout(() => req.destroy(new Error('Cache lookup timed out')), 800);
      req.on('error', () => { clearTimeout(timer); resolve(null); });
    });
  }

  async openSegment(targetUrl, upstreamHeaders, scope, reqHeaders, signal) {
    if (!this.isReady()) {
      const ok = await this.start();
      if (!ok || !this.isReady()) return null;
    }
    const cleanHeaders = {};
    for (const [k, v] of Object.entries(upstreamHeaders || {})) {
      if (v !== undefined && v !== null && !/^(range|if-range|host)$/i.test(k)) cleanHeaders[k] = String(v);
    }
    const encodedHeaders = Buffer.from(JSON.stringify(cleanHeaders), 'utf8').toString('base64');
    const query = new URLSearchParams({ url: targetUrl, scope: scope || '' });
    if (reqHeaders?.clientPrefetch) {
      if (!this.passiveReads) return null;
      query.set('passive', 'fill');
    }
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })); return; }
      const req = http.request({
        hostname: '127.0.0.1',
        port: this.port,
        path: '/proxy/segment?' + query.toString(),
        method: 'GET',
        agent: this.agent,
        headers: {
          'X-Sidecar-Token': this.token,
          'X-Upstream-Headers': encodedHeaders,
          ...(reqHeaders?.range ? { Range: reqHeaders.range } : {}),
          ...(reqHeaders?.['if-range'] ? { 'If-Range': reqHeaders['if-range'] } : {}),
        },
        signal,
      }, res => {
        const headers = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (v !== undefined && !['connection', 'transfer-encoding', 'keep-alive'].includes(k.toLowerCase())) headers[k] = v;
        }
        res.once('end', () => this.refreshStats());
        resolve({ status: res.statusCode || 502, headers, stream: res });
      });
      req.on('error', reject);
      req.end();
      const quickRefresh = setTimeout(() => this.refreshStats(), 20);
      quickRefresh.unref?.();
    });
  }

  async displayColors() {
    if (!this.isReady() && !await this.start()) return {};
    const res = await this.control('GET', '/window/colors');
    return res?.status === 200 ? JSON.parse(res.body) : {};
  }

  async syncWindow(payload) {
    if (!this.binary || this.closed) return null;
    if (!this.isReady()) {
      const ok = await this.start();
      if (!ok) return null;
    }
    try {
      const res = await this.control('POST', '/window/sync', payload);
      return res?.status === 200 ? JSON.parse(res.body) : null;
    } catch { return null; }
  }

  async openRange(targetUrl, upstreamHeaders, scope, range, signal, { seekRead = false } = {}) {
    if (!this.isReady()) {
      const ok = await this.start();
      if (!ok || !this.isReady()) return null;
    }
    const cleanHeaders = {};
    for (const [k, v] of Object.entries(upstreamHeaders || {})) {
      if (v !== undefined && v !== null && !/^(range|if-range|host)$/i.test(k)) cleanHeaders[k] = String(v);
    }
    const encodedHeaders = Buffer.from(JSON.stringify(cleanHeaders), 'utf8').toString('base64');
    const query = new URLSearchParams({ url: targetUrl, scope: scope || '', ...(seekRead ? { seekRead: '1' } : {}) });
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })); return; }
      const req = http.request({
        hostname: '127.0.0.1',
        port: this.port,
        path: '/proxy/range?' + query.toString(),
        method: 'GET',
        agent: this.agent,
        headers: {
          'X-Sidecar-Token': this.token,
          'X-Upstream-Headers': encodedHeaders,
          ...(range ? { Range: range } : {}),
        },
        signal,
      }, res => {
        const headers = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (v !== undefined && !['connection', 'transfer-encoding', 'keep-alive'].includes(k.toLowerCase())) headers[k] = v;
        }
        resolve({ status: res.statusCode || 502, headers, stream: res });
      });
      req.on('error', reject);
      req.end();
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.stopPolling();
    const child = this.child;
    this.child = null;
    this.port = 0;
    this.agent.destroy();
    if (child) {
      try { child.stdin.end(); } catch { /* Ignore */ }
      const force = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* Ignore */ } }, 1500);
      force.unref?.();
      child.once('exit', () => clearTimeout(force));
    }
  }
}

module.exports = { GoProxySidecar, findSidecarBinary };
