'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { screen } = require('electron');
const { GoProxySidecar } = require('../src/services/goProxySidecar');
const { COLOR_PROPS, DisplayColor } = require('./display-color');

function findMpvBinary(install, root) {
  if (process.env.MOBILETV_MPV === '0') return '';
  if (process.env.MOBILETV_MPV_BIN) {
    return fs.existsSync(process.env.MOBILETV_MPV_BIN) ? process.env.MOBILETV_MPV_BIN : '';
  }
  const exe = process.platform === 'win32' ? 'mpv.exe' : 'mpv';
  const candidates = [
    path.join(install, 'tools', 'mpv', exe),
    path.join(install, 'tools', exe),
    path.join(root, 'build', 'tools', 'mpv', exe),
  ];
  try {
    const toolsDir = path.join(root, 'build', 'tools');
    if (fs.existsSync(toolsDir)) {
      for (const entry of fs.readdirSync(toolsDir)) {
        if (/^mpv-/i.test(entry)) candidates.push(path.join(toolsDir, entry, exe));
      }
    }
  } catch { /* Ignore scan errors */ }
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate; } catch { /* Ignore */ }
  }
  return '';
}

const OBSERVED_PROPS = [
  'time-pos', 'duration', 'pause', 'paused-for-cache', 'eof-reached',
  'track-list', 'width', 'height', 'speed', 'volume', 'mute',
  'demuxer-cache-duration', 'demuxer-cache-state', 'estimated-vf-fps',
  'frame-drop-count', 'video-codec', 'core-idle', 'vo-configured',
];

class MpvHost {
  constructor({ install, root, port, data, onEvent }) {
    this.binary = findMpvBinary(install, root);
    this.port = port;
    this.data = data || '';
    this.onEvent = onEvent;
    this.win = null;
    this.proc = null;
    this.socket = null;
    this.readyPromise = null;
    this.pipePath = process.platform === 'win32'
      ? `\\\\.\\pipe\\mobiletv-mpv-${port}-${process.pid}`
      : `/tmp/mobiletv-mpv-${port}-${process.pid}.sock`;
    this.reqId = 0;
    this.pending = new Map();
    this.active = false;
    this.voConfigured = false;
    this.videoReady = false;
    this.surfaceReady = false;
    this.revealTimer = null;
    this.closed = false;
    this.childHwnd = 0n;
    this.winHelper = process.platform === 'win32' ? new GoProxySidecar({ enabled: true }) : null;
    this.displayColor = null;
    this.syncQueued = false;
    this.syncDirty = false;
    this.syncTimer = null;
    this.syncRetryTimer = null;
    this.findWindowUntil = 0;
    this.loadSerial = 0;
    this.boundWin = null;
  }

  available() { return Boolean(this.binary && process.platform === 'win32' && !this.closed); }

  attachWindow(win) {
    if (this.boundWin === win) return;
    this.detachWindow();
    this.win = win;
    this.boundWin = win;
    const debounced = () => this.scheduleSync();
    const immediate = () => this.scheduleSync(true);
    const settled = () => {
      this.scheduleSync(true);
      setTimeout(() => this.scheduleSync(true), 80);
    };
    const displayChanged = () => {
      this.displayColor?.refresh();
      settled();
    };
    const bindings = [
      ['move', debounced],
      ['resize', debounced],
      ['focus', () => { this.displayColor?.refresh(); immediate(); }],
      ['minimize', immediate],
      ['show', immediate],
      ['hide', immediate],
      ['maximize', settled],
      ['unmaximize', settled],
      ['restore', settled],
      ['enter-full-screen', settled],
      ['leave-full-screen', settled],
    ];
    for (const [ev, handler] of bindings) win.on(ev, handler);
    const wc = win.webContents;
    const htmlFsEvents = ['enter-html-full-screen', 'leave-html-full-screen'];
    if (wc && !wc.isDestroyed()) {
      for (const ev of htmlFsEvents) wc.on(ev, settled);
    }
    const screenEvents = ['display-metrics-changed', 'display-added', 'display-removed'];
    for (const ev of screenEvents) screen.on(ev, displayChanged);
    this._detachListeners = () => {
      if (win && !win.isDestroyed()) {
        for (const [ev, handler] of bindings) win.removeListener(ev, handler);
        if (wc && !wc.isDestroyed()) {
          for (const ev of htmlFsEvents) wc.removeListener(ev, settled);
        }
      }
      for (const ev of screenEvents) screen.removeListener(ev, displayChanged);
    };
  }

  detachWindow() {
    this._detachListeners?.();
    this._detachListeners = null;
    this.boundWin = null;
    this.win = null;
  }

  scheduleSync(immediate = false) {
    if (!this.win || this.win.isDestroyed() || !this.proc || this.closed) return;
    if (immediate) {
      if (this.syncTimer) { clearTimeout(this.syncTimer); this.syncTimer = null; }
      this.syncNow();
      return;
    }
    if (this.syncTimer) return;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      this.syncNow();
    }, 16);
  }

  clearRetryTimer() {
    if (this.syncRetryTimer) { clearTimeout(this.syncRetryTimer); this.syncRetryTimer = null; }
    this.findWindowUntil = 0;
  }

  retryWindowSync() {
    const win = this.win;
    if (this.closed || !this.active || !this.proc || !this.videoReady || !this.voConfigured ||
        !win || win.isDestroyed() || win.isMinimized() || !win.isVisible()) {
      this.clearRetryTimer();
      return;
    }
    // Only time a missing window once decoded video should actually be visible.
    this.findWindowUntil ||= Date.now() + 5000;
    if (Date.now() >= this.findWindowUntil) {
      this.clearRetryTimer();
      this.active = false;
      this.onEvent?.({ event: 'mpv-surface-error' });
      return;
    }
    if (!this.syncRetryTimer) {
      this.syncRetryTimer = setTimeout(() => {
        this.syncRetryTimer = null;
        this.scheduleSync(true);
      }, 150);
    }
  }

  clearRevealTimer() {
    if (this.revealTimer) { clearTimeout(this.revealTimer); this.revealTimer = null; }
  }

  setSurfaceReady(ready, delayMs = 0) {
    this.clearRevealTimer();
    const next = Boolean(ready);
    if (!next) {
      if (this.surfaceReady) {
        this.surfaceReady = false;
        this.onEvent?.({ event: 'mpv-surface-ready', ready: false });
      }
      return;
    }
    if (this.surfaceReady) return;
    const commit = () => {
      this.revealTimer = null;
      if (this.closed || !this.active || !this.voConfigured || !this.videoReady || !this.childHwnd || !this.win || this.win.isDestroyed() || this.win.isMinimized() || !this.win.isVisible()) {
        return;
      }
      if (!this.surfaceReady) {
        this.surfaceReady = true;
        this.onEvent?.({ event: 'mpv-surface-ready', ready: true });
      }
    };
    if (delayMs > 0) this.revealTimer = setTimeout(commit, delayMs);
    else commit();
  }

  async syncNow() {
    if (!this.winHelper || !this.win || this.win.isDestroyed() || !this.proc || this.closed) return;
    if (!this.active && !this.childHwnd) return;
    if (this.syncQueued) {
      this.syncDirty = true;
      return;
    }
    this.syncQueued = true;
    const win = this.win, proc = this.proc, serial = this.loadSerial;
    const current = () => !this.closed && this.win === win && !win.isDestroyed() &&
      this.proc === proc && this.loadSerial === serial;
    try {
      const content = this.win.getContentBounds();
      const physical = screen.dipToScreenRect(this.win, content);
      const handle = this.win.getNativeWindowHandle();
      const ownerHwnd = handle.length >= 8 ? Number(handle.readBigUInt64LE(0)) : handle.readUInt32LE(0);
      const visible = Boolean(this.active && !this.win.isMinimized() && this.win.isVisible());
      if (!visible) {
        this.clearRetryTimer();
        this.setSurfaceReady(false);
      }
      const res = await this.winHelper.syncWindow({
        ownerHwnd,
        childPid: this.proc.pid,
        childHwnd: Number(this.childHwnd || 0n),
        x: Math.round(physical.x),
        y: Math.round(physical.y),
        width: Math.round(physical.width),
        height: Math.round(physical.height),
        visible,
      });
      if (!current()) return;
      if (res?.childHwnd && res.ok !== false) {
        this.childHwnd = BigInt(res.childHwnd);
        this.clearRetryTimer();
        if (visible && this.active && this.voConfigured && this.videoReady) {
          // Wait for resized DXGI swapchain + DWM composition before revealing transparency.
          this.setSurfaceReady(true, 120);
        }
      } else {
        this.childHwnd = 0n;
        this.setSurfaceReady(false);
        this.retryWindowSync();
      }
    } catch (err) {
      if (!current()) return;
      console.error('[mpv] syncWindow failed:', err?.message || err);
      this.setSurfaceReady(false);
      this.retryWindowSync();
    } finally {
      this.syncQueued = false;
      if (this.syncDirty) {
        this.syncDirty = false;
        this.scheduleSync(true);
      }
    }
  }

  async ensureStarted() {
    if (!this.available()) return false;
    if (this.socket && !this.socket.destroyed && this.proc) return true;
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = (async () => {
      try {
        if (!this.proc) {
          const shaderCacheDir = this.data ? path.join(this.data, 'mpv-shaders') : '';
          if (shaderCacheDir) {
            try { fs.mkdirSync(shaderCacheDir, { recursive: true }); } catch { /* Ignore */ }
          }
          const args = [
            '--idle=yes',
            '--no-config',
            '--no-ytdl',
            '--no-border',
            '--no-osc',
            '--no-osd-bar',
            '--osd-level=0',
            '--force-window=no',
            '--geometry=1x1+-32000+-32000',
            '--no-window-dragging',
            '--no-keepaspect-window',
            '--ontop=no',
            '--keep-open=yes',
            '--background-color=#050b16',
            '--vo=gpu-next',
            '--gpu-api=auto',
            '--hwdec=auto-safe',
            '--hwdec-codecs=all',
            '--target-colorspace-hint=auto',
            '--tone-mapping=spline',
            '--hdr-compute-peak=auto',
            '--gamut-mapping-mode=perceptual',
            '--dither-depth=auto',
            '--deinterlace=auto',
            '--image-subs-hdr-peak=sdr',
            '--scale=lanczos',
            '--cscale=spline36',
            '--dscale=hermite',
            '--scale-antiring=0.6',
            '--correct-downscaling=yes',
            '--linear-downscaling=yes',
            '--video-sync=display-resample',
            '--hr-seek=yes',
            '--hr-seek-framedrop=yes',
            ...(shaderCacheDir ? ['--gpu-shader-cache=yes', `--gpu-shader-cache-dir=${shaderCacheDir}`] : []),
            '--cache=yes',
            '--demuxer-readahead-secs=30',
            '--demuxer-max-bytes=256MiB',
            '--demuxer-max-back-bytes=128MiB',
            '--network-timeout=20',
            '--audio-pitch-correction=yes',
            '--audio-channels=auto-safe',
            '--sub-auto=no',
            '--sub-fix-timing=yes',
            '--input-default-bindings=no',
            '--input-vo-keyboard=no',
            '--title=MobileTV-MPV',
            `--input-ipc-server=${this.pipePath}`,
          ];
          this.childHwnd = 0n;
          const proc = spawn(this.binary, args, { stdio: 'ignore', windowsHide: true });
          this.proc = proc;
          proc.on('exit', () => {
            if (this.proc === proc) this.proc = null;
            this.childHwnd = 0n;
            this.voConfigured = false;
            this.videoReady = false;
            this.setSurfaceReady(false);
            this.clearRetryTimer();
            this.socket?.destroy();
            this.socket = null;
            this.readyPromise = null;
            if (this.active && !this.closed) {
              this.active = false;
              this.onEvent?.({ event: 'mpv-exit' });
            }
          });
          proc.on('error', () => {
            if (this.proc === proc) this.proc = null;
            this.readyPromise = null;
          });
        }
        const socket = await this.connectPipe(4500);
        if (!socket) { this.readyPromise = null; return false; }
        this.socket = socket;
        const readColors = this.winHelper && this.data && process.env.MOBILETV_MPV_COLOR !== '0'
          ? () => this.winHelper.displayColors() : null;
        const color = new DisplayColor(path.join(this.data, 'mpv-shaders'), readColors, shaders => {
          if (this.closed || !this.active || this.socket !== socket || socket.destroyed) return { error: 'cancelled' };
          return this.command('set_property', 'file-local-options/glsl-shaders', shaders);
        });
        this.displayColor = color;
        let lineBuf = '';
        socket.on('data', chunk => {
          lineBuf += chunk.toString('utf8');
          let nl;
          while ((nl = lineBuf.indexOf('\n')) >= 0) {
            const line = lineBuf.slice(0, nl).trim();
            lineBuf = lineBuf.slice(nl + 1);
            if (!line) continue;
            let msg;
            try { msg = JSON.parse(line); } catch { continue; }
            if (msg.request_id !== undefined && this.pending.has(msg.request_id)) {
              const p = this.pending.get(msg.request_id);
              this.pending.delete(msg.request_id);
              p.resolve(msg);
            } else if (msg.event) {
              if (color?.onEvent(msg)) continue;
              if (msg.event === 'property-change' && msg.name === 'vo-configured') {
                this.voConfigured = msg.data === true;
                if (!this.voConfigured) {
                  this.videoReady = false;
                  this.clearRetryTimer();
                  this.setSurfaceReady(false);
                } else if (this.active) {
                  this.scheduleSync(true);
                }
              } else if (this.active) {
                if (msg.event === 'playback-restart') {
                  if (this.voConfigured) {
                    this.videoReady = true;
                    this.scheduleSync(true);
                  }
                } else if (msg.event === 'property-change' && msg.name === 'time-pos' && Number.isFinite(msg.data) && msg.data > 0 && this.voConfigured && !this.videoReady) {
                  this.videoReady = true;
                  this.scheduleSync(true);
                } else if (['start-file', 'video-reconfig', 'file-loaded'].includes(msg.event)) {
                  this.scheduleSync(true);
                }
              }
              if (msg.event === 'end-file' && msg.reason === 'error') {
                this.voConfigured = false;
                this.videoReady = false;
                this.setSurfaceReady(false);
                console.error('[mpv] end-file error:', msg.file_error || msg.reason);
              }
              this.onEvent?.(msg);
            }
          }
        });
        socket.on('close', () => {
          color?.reset();
          if (this.displayColor === color) this.displayColor = null;
          for (const p of this.pending.values()) p.resolve({ error: 'closed' });
          this.pending.clear();
          if (this.socket === socket) this.socket = null;
        });
        socket.on('error', () => {});
        const props = readColors ? OBSERVED_PROPS.concat(COLOR_PROPS) : OBSERVED_PROPS;
        for (let i = 0; i < props.length; i++) {
          this.sendRaw({ command: ['observe_property', i + 1, props[i]] });
        }
        if (this.active) this.scheduleSync(true);
        this.readyPromise = null;
        return true;
      } catch {
        this.readyPromise = null;
        return false;
      }
    })();
    return this.readyPromise;
  }

  connectPipe(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    return new Promise(resolve => {
      const attempt = () => {
        if (this.closed || !this.proc) { resolve(null); return; }
        const s = net.createConnection(this.pipePath);
        const fail = () => {
          s.destroy();
          if (Date.now() >= deadline) resolve(null);
          else setTimeout(attempt, 45);
        };
        s.once('error', fail);
        s.once('connect', () => { s.off('error', fail); resolve(s); });
      };
      attempt();
    });
  }

  sendRaw(obj) {
    if (!this.socket || this.socket.destroyed) return false;
    try { this.socket.write(JSON.stringify(obj) + '\n'); return true; } catch { return false; }
  }

  async command(...args) {
    if (!this.socket || this.socket.destroyed) {
      const ok = await this.ensureStarted();
      if (!ok) return { error: 'unavailable' };
    }
    const id = ++this.reqId;
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.pending.delete(id); resolve({ error: 'timeout' }); }, 5000);
      this.pending.set(id, { resolve: msg => { clearTimeout(timer); resolve(msg); } });
      if (!this.sendRaw({ command: args, request_id: id })) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ error: 'write-failed' });
      }
    });
  }

  async setDetail(enabled) {
    if (this.closed || !this.active || !this.displayColor) return false;
    return this.displayColor.setDetail(enabled);
  }

  async load(url, options = {}) {
    const serial = ++this.loadSerial;
    this.clearRetryTimer();
    this.videoReady = false;
    this.setSurfaceReady(false);
    const ok = await this.ensureStarted();
    if (!ok) {
      if (serial === this.loadSerial) this.active = false;
      return { error: 'unavailable' };
    }
    if (serial !== this.loadSerial || this.closed || !this.displayColor) return { error: 'cancelled' };
    this.displayColor.detail = options.detail === true;
    this.active = true;
    // A pause on the previous file must not override autoplay on the next one.
    const opts = { pause: options.pause ? 'yes' : 'no' };
    if (options.isLive === true) {
      // Follow audio across live timestamp jumps and rebuild a small reserve
      // after underruns. loadfile scopes these options to this stream.
      opts['video-sync'] = 'audio';
      opts['cache-pause-wait'] = '3';
    } else if (options.start > 0) {
      opts.start = String(Math.max(0, Number(options.start) || 0));
    }
    const optStr = Object.entries(opts).map(([k, v]) => `${k}=${v}`).join(',');
    const res = await this.command('loadfile', url, 'replace', -1, optStr);
    if (res?.error && res.error !== 'success') {
      console.error('[mpv] loadfile failed:', res.error);
    }
    if (serial === this.loadSerial && this.active && !this.closed) {
      this.scheduleSync(true);
    }
    return res;
  }

  async screenshot() {
    if (!this.active || !this.socket || this.socket.destroyed) return { error: 'inactive' };
    const tmpFile = path.join(os.tmpdir(), `mobiletv-shot-${process.pid}-${Date.now()}.png`);
    try {
      const res = await this.command('screenshot-to-file', tmpFile, 'video');
      if (res?.error && res.error !== 'success') return { error: res.error };
      const buf = fs.readFileSync(tmpFile);
      return { dataUrl: 'data:image/png;base64,' + buf.toString('base64') };
    } catch (err) {
      return { error: err?.message || 'screenshot-failed' };
    } finally {
      try { fs.unlinkSync(tmpFile); } catch { /* Ignore */ }
    }
  }

  async stop() {
    this.displayColor?.reset();
    this.loadSerial++;
    this.active = false;
    this.videoReady = false;
    this.setSurfaceReady(false);
    this.clearRetryTimer();
    this.scheduleSync(true);
    if (this.socket && !this.socket.destroyed) {
      await this.command('stop');
    }
  }

  setActive(visible) {
    this.active = Boolean(visible);
    if (!this.active) {
      this.videoReady = false;
      this.setSurfaceReady(false);
      this.clearRetryTimer();
    }
    this.scheduleSync(true);
  }

  close() {
    this.displayColor?.reset();
    this.closed = true;
    this.active = false;
    this.voConfigured = false;
    this.videoReady = false;
    this.clearRevealTimer();
    this.surfaceReady = false;
    this.clearRetryTimer();
    if (this.syncTimer) { clearTimeout(this.syncTimer); this.syncTimer = null; }
    this.detachWindow();
    if (this.socket) {
      try { this.sendRaw({ command: ['quit'] }); } catch { /* Ignore */ }
      this.socket.destroy();
      this.socket = null;
    }
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try { p.kill(); } catch { /* Ignore */ }
    }
    this.winHelper?.close();
    this.winHelper = null;
  }
}

module.exports = { MpvHost, findMpvBinary };
