'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { randomUUID, createHash } = require('node:crypto');
const { audioMime, probeTrack, readMusicSource, observeAudio } = require('./music-source');
const catalog = require('../content/catalog');
const mediaHeaders = require('./mediaHeaders');
const cast = require('./castState');
const { Online, preferences, fits } = require('./lx/online');
const { parseLink, entries } = require('./lx/catalogue');

const MAX_TRACKS = 5000;
const MAX_SOURCES = 100;
const modes = ['loop', 'one', 'shuffle'];
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const local = () => ({ id: 'local', name: '本地音乐', tracks: [] });
const validFile = file => Boolean(audioMime(path.basename(file)));
const playable = track => {
  const { file, copy, url, vodId, lxInfo, ...info } = track;
  return info;
};
function validateAddress(value) {
  const url = typeof value === 'string' && value.length <= 8192 && URL.parse(value);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw fail('请填写 HTTP 或 HTTPS 音频或歌单地址');
  return url.href;
}

// Only the desktop file dialog supplies paths. Never use a path from an HTTP request.
async function collectFiles(paths, known, capacity) {
  const files = [];
  let skipped = 0, visited = 0;
  async function visit(file, depth) {
    if (++visited > 30000 || depth > 20) throw fail('文件夹过大，请分批选择子文件夹');
    const stat = await fs.promises.lstat(file).catch(() => null);
    if (!stat || stat.isSymbolicLink()) { skipped++; return; }
    if (stat.isDirectory()) {
      const names = await fs.promises.readdir(file).catch(() => null);
      if (!names) { skipped++; return; }
      for (const name of names.sort((a,b) => a.localeCompare(b, 'zh-CN', { numeric: true }))) {
        if (!name.startsWith('.')) await visit(path.join(file, name), depth + 1);
      }
    } else if (stat.isFile() && validFile(file)) {
      if (!stat.size || known.has(file)) { skipped++; return; }
      if (files.length >= capacity) throw fail('曲库最多保存 5000 首，请先移除部分歌曲');
      known.add(file);
      files.push(file);
    }
  }
  for (const name of paths) await visit(path.resolve(name), 0);
  return { files, skipped };
}

class Music {
  constructor(dataDir, library, broadcast) {
    this.library = library;
    this.broadcast = broadcast;
    this.dir = path.join(dataDir, 'music');
    this.file = path.join(this.dir, 'library.json');
    this.copies = path.join(this.dir, 'uploads');
    this.online = new Online(path.join(this.dir, 'lx'));
    this.preferences = preferences();
    this.sources = [local()];
    this.mode = 'loop';
    this.stations = new Map();
    this.shutdown = new AbortController();
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (data.sources?.[0]?.id !== 'local' || !data.sources.every(s => Array.isArray(s.tracks))) throw fail('曲库格式错误');
      this.sources = data.sources;
      try { this.preferences = preferences(data.lx); } catch { /* Older or retired source choice. */ }
      if (modes.includes(data.mode)) this.mode = data.mode;
    } catch (error) {
      if (error.code !== 'ENOENT') this.readError = '无法读取已有曲库，请检查 music/library.json';
    }
    this.onEnded = snap => {
      if (snap.protocol !== 'Music' || snap.metadata.isLive || this.pending) return;
      this.step(snap.sessionId, 1, true).catch(error => {
        if (error.status !== 409 && cast.getSnapshot().sessionId === snap.sessionId) this.report(snap.sessionId, error.message);
      });
    };
    this.onState = snap => {
      if (this.active && snap.url !== this.active.path) {
        const hadQueue = !!this.active.queue;
        this.release();
        if (hadQueue) this.changed();
      }
      if (this.pending && (snap.sessionId !== this.pending.sessionId || (this.pending.url && !snap.url))) {
        this.controller.abort();
      }
    };
    cast.on('mediaEnded', this.onEnded);
    cast.on('stateChange', this.onState);
  }

  // Replace the entire index atomically. Failed refreshes leave the previous list playable.
  save(sources, mode = this.mode, lx = this.preferences) {
    if (this.readError) throw fail(this.readError, 500);
    if (sources.length > MAX_SOURCES || sources.reduce((sum, s) => sum + s.tracks.length, 0) > MAX_TRACKS)
      throw fail('曲库最多保存 5000 首和 99 个在线源');
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.file + '.tmp', JSON.stringify({ version: 1, mode, sources, lx }), { mode: 0o600 });
      fs.renameSync(this.file + '.tmp', this.file);
    } catch { throw fail('保存曲库失败，请检查可用空间和写入权限', 500); }
    this.sources = sources;
    this.mode = mode;
    this.preferences = lx;
    this.changed();
  }

  changed() { this.broadcast({ type: 'music-changed' }); }
  configureOnline(changes) {
    const next = preferences({ ...this.preferences, ...changes });
    if (this.preferences.source !== next.source || this.preferences.quality !== next.quality) {
      this.save(this.sources, this.mode, next);
      if (this.pendingOnline) this.controller?.abort();
    }
    return next;
  }

  async searchOnline(query, signal, preview) {
    const result = await this.online.search(query, this.preferences, AbortSignal.any([signal, this.shutdown.signal]), preview);
    if (this.active?.queue?.queueId === result.queueId) this.changed();
    return result;
  }

  setMode(mode) {
    if (!modes.includes(mode)) throw fail('未知播放模式');
    this.save(this.sources, mode);
    return { mode };
  }

  // Use the same adapters as the film library without changing its selected subscription.
  syncStations() {
    if (this.selection === this.library.sources && this.generation === this.library.generation) return;
    const current = new Map();
    for (const source of this.library.sources) {
      const sites = source.id === this.library.sourceId ? this.library.sites :
        (Array.isArray(source.document.sites) ? source.document.sites : []).slice(0, 300).flatMap((raw, index) =>
          /^csp_(?:Music(?:Guard)?|Djuu|QingtingFM)$/.test(raw?.api) ? [catalog.describeSite(raw, source.baseUrl || source.url, index)] : []);
      for (const site of sites) {
        if (!site.supported || !['extra-Music', 'xs-web-Djuu', 'xs-search-QingtingFM'].includes(site.adapter)) continue;
        const id = 'site-' + createHash('sha256').update(source.id + '\n' + site.key).digest('hex').slice(0, 24);
        const old = this.stations.get(id);
        const entry = old?.source === source ? old : { id, name: site.name, source, tracks: [], station: true };
        site.browser = this.library.browser;
        entry.site = site;
        current.set(id, entry);
      }
    }
    this.selection = this.library.sources;
    this.generation = this.library.generation;
    this.stations = current;
  }

  summary() {
    if (this.readError) throw fail(this.readError, 500);
    this.syncStations();
    return {
      mode: this.mode,
      lx: this.online.summary(this.preferences, this.active?.queue),
      sources: [...this.sources, ...this.stations.values()].map(({ id, name, tracks, station, source, loaded }) => ({
        id, name, station, loaded, provider: source?.name, tracks: tracks.map(playable),
      })),
      error: this.active?.error,
    };
  }

  async loadStation(id, signal) {
    this.syncStations();
    const entry = this.stations.get(id);
    if (!entry) throw fail('订阅已切换，请刷新曲库', 409);
    const { site } = entry;
    const bounded = AbortSignal.any([signal, this.shutdown.signal, AbortSignal.timeout(20000)]);
    const home = await catalog.home(site, bounded);
    const preferred = site.plugin === 'QingtingFM' && home.classes.find(item => item.name === '音乐');
    const category = preferred || (!home.list.length && home.classes[0]);
    const data = category ? await catalog.category(site, { id: category.id }, bounded) : home;
    if (!data.list.length) throw fail('音乐站暂时没有返回歌曲，请稍后刷新');
    bounded.throwIfAborted();
    this.syncStations();
    if (this.stations.get(id) !== entry || entry.site !== site) throw fail('订阅已更新，请重试', 409);
    const old = new Map(entry.tracks.map(t => [t.vodId, t.id]));
    entry.tracks = data.list.map(item => ({
      id: old.get(item.id) || randomUUID(), title: item.title, vodId: item.id, artist: site.name,
      isLive: site.plugin === 'QingtingFM',
    }));
    entry.loaded = true;
    this.changed();
    return { id, count: entry.tracks.length };
  }

  async verify(id) {
    const entry = this.find(id);
    if (!entry.station || entry.site.plugin !== 'Music') throw fail('该音乐站无需浏览器验证');
    await this.library.browser.open(entry.site.api);
    return { opened: true };
  }

  async addSource({ id, url, name }, signal) {
    const link = !id && parseLink(url);
    if (link) {
      const selection = this.preferences;
      const bounded = AbortSignal.any([signal, this.shutdown.signal]);
      const support = await this.online.catalogue.check(link, bounded);
      bounded.throwIfAborted();
      if (selection !== this.preferences) throw fail('音源选择已改变，请重新确认', 409);
      const { quality } = selection;
      if (link.key !== 'auto' && quality !== 'auto' && !Object.values(support).some(value => value.qualities?.includes(quality)))
        throw fail('该音源不支持当前音质，请在在线搜歌页调整音质后再添加');
      this.configureOnline({ source: link.key, quality });
      return { lx: true, name: entries.get(link.key)?.name || '自动换源', source: link.key, quality };
    }
    const existing = this.sources.find(s => s.id === id && s.url);
    if (id && !existing) throw fail('该音乐源已移除', 404);
    const address = existing?.url || validateAddress(url);
    const initial = existing || this.sources.find(s => s.url === address);
    const data = await readMusicSource(address, { signal: AbortSignal.any([signal, this.shutdown.signal]) });
    if (initial !== this.sources.find(s => s.url === address)) throw fail('音乐源已变动，请重新选择', 409);
    const old = new Map(initial?.tracks.map(t => [t.url, t.id]));
    const tracks = data.tracks.map(t => {
      const track = { ...t, id: old.get(t.url) || randomUUID() };
      old.delete(t.url);
      return track;
    });
    const customName = String(name || '').trim().slice(0, 80) || initial?.customName;
    const source = { id: initial?.id || randomUUID(), name: customName || data.name || new URL(address).hostname, customName, url: address, tracks };
    this.save(initial ? this.sources.map(s => s === initial ? source : s) : [...this.sources, source]);
    return { id: source.id, count: tracks.length };
  }

  async addLocal(paths) {
    const known = new Set(this.sources[0].tracks.map(t => t.file));
    const { files, skipped } = await collectFiles(paths, known, MAX_TRACKS - known.size);
    const fresh = new Set(this.sources[0].tracks.map(t => t.file));
    const tracks = files.filter(file => !fresh.has(file)).map(file => ({
      id: randomUUID(), title: path.parse(file).name, file, format: path.extname(file).slice(1).toUpperCase(), mimeType: audioMime(file),
    }));
    if (tracks.length) this.append(tracks);
    return { count: tracks.length, skipped: skipped + files.length - tracks.length, firstId: tracks[0]?.id };
  }

  append(tracks) {
    const [source, ...rest] = this.sources;
    this.save([{ ...source, tracks: [...source.tracks, ...tracks] }, ...rest]);
  }

  async upload(file) {
    const bytes = Buffer.from(file.originalname, 'latin1');
    const name = bytes.toString('utf8').includes('\ufffd') ? file.originalname : bytes.toString('utf8');
    try {
      if (!file.size || !validFile(name)) throw fail('请选择非空音频文件');
      const info = await probeTrack(file.path, { name, signal: this.shutdown.signal });
      const track = { id: randomUUID(), copy: file.filename, ...info };
      this.append([track]);
      return { firstId: track.id, count: 1 };
    } catch (error) {
      await fs.promises.unlink(file.path).catch(() => {});
      throw error;
    }
  }

  remove({ id, trackId }) {
    const source = this.sources.find(s => s.id === id);
    const track = source?.tracks.find(t => t.id === trackId);
    if (!source || (id === 'local' ? !track : trackId)) throw fail('找不到要移除的音乐', 404);
    if (this.active?.sourceId === id && (!track || track.id === this.active.track.id))
      throw fail('请先停止播放或切换歌曲，再移除正在使用的音乐', 409);
    this.save(id === 'local' ? [{ ...source, tracks: source.tracks.filter(t => t !== track) }, ...this.sources.slice(1)] :
      this.sources.filter(s => s !== source));
    if (track?.copy) fs.promises.unlink(this.filename(track)).catch(() => {});
    return { removed: true };
  }

  filename(track) {
    return track.copy ? path.join(this.copies, path.basename(track.copy)) : track.file;
  }

  find(id) {
    this.syncStations();
    const source = this.sources.find(s => s.id === id) || this.stations.get(id);
    if (!source) throw fail('音乐源已变动，请刷新曲库', 409);
    return source;
  }

  async resolve(source, track, signal) {
    if (source.station) {
      const { site } = source;
      const detail = await catalog.detail(site, track.vodId, signal);
      const line = detail.lines?.find(l => l.episodes?.length);
      if (!line) throw fail('站点没有返回可播放音频');
      const result = await catalog.resolve(site, line, line.episodes[0], [], '', signal);
      const url = validateAddress(result.url);
      if (/^video\//.test(result.mimeType) || /\.mp4(?:[?#]|$)/i.test(url)) throw fail('此条目为视频，请在影视片库播放');
      const mimeType = result.mimeType || audioMime(url);
      const format = ({ 'audio/mp4': 'M4A', 'audio/mpeg': 'MP3', 'audio/flac': 'FLAC' })[mimeType];
      const context = mediaHeaders.create(result.headers, url, result.playlistContext);
      return { url, context, info: { ...playable(track), format, mimeType, isLive: result.isLive || track.isLive } };
    }
    if (track.url) return { url: track.url, info: playable(track) };
    const file = this.filename(track);
    const stat = await fs.promises.lstat(file).catch(() => null);
    if (!stat?.isFile()) throw fail('本地文件已移动或不可用，请重新选择', 404);
    let info = playable(track);
    if (!track.copy && track.modified !== stat.mtimeMs) {
      info = { ...info, ...await probeTrack(file, { signal }), modified: stat.mtimeMs };
      signal.throwIfAborted();
      const [latest, ...rest] = this.sources;
      if (latest.tracks.includes(track)) {
        Object.assign(track, info);
        this.save([latest, ...rest]);
      }
    }
    const { compatibleAudio } = require('./music-compat');
    const compatible = await compatibleAudio(file, info, { signal, dir: path.join(this.dir, 'compat') });
    if (!compatible) return { file, info };
    return { ...compatible, info: { ...info, mimeType: 'audio/flac', compatible: true } };
  }

  release() {
    const item = this.active;
    this.active = null;
    return item?.cleanup?.().catch(() => {});
  }

  async play({ sourceId, id, queueId, resumeSession }, signal, recovery) {
    const online = sourceId === 'lx';
    if (resumeSession != null && (!online || !this.active?.queue || this.active.track.id !== id ||
        cast.getSnapshot().sessionId !== resumeSession)) throw fail('正在播放的歌曲已经切换', 409);
    const source = online ? this.online.queue(queueId, this.active?.queue) : this.find(sourceId);
    const track = source.tracks.find(t => t.id === id);
    if (!track) throw fail('歌曲列表已变动，请刷新后重试', 409);
    this.controller?.abort();
    const controller = this.controller = new AbortController();
    const bounded = AbortSignal.any([controller.signal, this.shutdown.signal, AbortSignal.timeout(sourceId === 'local' ? 90000 : 25000), ...(signal ? [signal] : [])]);
    this.pending = cast.getSnapshot();
    this.pendingOnline = online;
    let result;
    try {
      if (online) {
        const previous = this.active?.track.id === id ? this.active.info.lxKey : '';
        result = await this.online.resolve(track, this.preferences, bounded, details => {
          if (!bounded.aborted) this.broadcast({ type: 'music-resolving', data: { id, ...details } });
        }, previous, recovery?.failed);
      } else result = await this.resolve(source, track, bounded);
      bounded.throwIfAborted();
      if (!online && !this.find(sourceId).tracks.includes(track)) throw fail('播放内容已切换', 409);
    } catch (err) {
      await result?.cleanup?.().catch(() => {});
      throw err;
    } finally {
      if (this.controller === controller) { this.pending = null; this.pendingOnline = false; }
    }
    const route = '/api/music/stream/' + randomUUID();
    const current = cast.getSnapshot();
    const resume = resumeSession != null || !!recovery;
    const position = recovery ? recovery.position : resume ? current.position : 0;
    const hadQueue = !!this.active?.queue;
    this.release();
    this.active = { ...result, path: route, sourceId, track, queue: online ? source : undefined, failed: recovery?.failed };
    const { info } = result;
    const state = cast.setMedia({
      protocol: 'Music', mediaType: 'audio', url: route, streamMode: 'direct', clientName: '音乐',
      startPosition: position < info.duration ? position : 0, startPositionUnit: 'seconds',
      autoPlay: !resume || current.status !== 'PAUSED',
      metadata: { ...info, music: { ...info, sourceId } },
    });
    if (online || hadQueue) this.changed();
    return { sessionId: state.sessionId };
  }

  observe(item, stream) {
    if (item !== this.active || item.observed) return;
    item.observed = true;
    observeAudio(stream, { signal: this.shutdown.signal, onInfo: info => {
      if (item !== this.active) return;
      if (!info.format) delete info.format;
      cast.setMusicInfo(item.path, info);
    } });
  }

  async step(sessionId, direction, automatic = false, signal) {
    const snap = cast.getSnapshot();
    if (!this.active || sessionId !== snap.sessionId) throw fail('播放已切换', 409);
    const { sourceId, track, queue } = this.active;
    const { source, quality } = this.preferences;
    const tracks = queue ? queue.tracks.filter(t => fits(source, t.platform, quality)) : this.find(sourceId).tracks;
    if (!tracks.length) throw fail('当前音源不支持队列中的歌曲，请切换音源或重新搜索');
    const index = tracks.findIndex(t => t.id === track.id);
    let offset = direction < 0 ? -1 : 1;
    if (automatic && this.mode === 'one') offset = 0;
    else if (this.mode === 'shuffle' && tracks.length > 1) offset = 1 + Math.floor(Math.random() * (tracks.length - 1));
    const next = tracks[(Math.max(0, index) + offset + tracks.length) % tracks.length];
    return this.play({ sourceId, queueId: queue?.queueId, id: index < 0 ? tracks[0]?.id : next?.id }, signal);
  }

  // The CDN can reject a second request after a successful header probe, or the
  // receiver can fail to decode a stream. Only retry the very same recording.
  async playbackFailed(sessionId, position) {
    const item = this.active, snap = cast.getSnapshot();
    if (!item || snap.sessionId !== sessionId || snap.output || item.recovering || this.pending) return;
    if (!item.queue || !item.info.automatic || this.preferences.source !== 'auto' || (item.failed?.length || 0) >= 2) {
      return this.report(sessionId, '无法播放原音频，请检查音源或切换歌曲');
    }
    const failed = [...(item.failed || []), item.info.lxKey];
    const resume = Number.isFinite(position) && position > 0 && position < item.info.duration ? position : 0;
    item.recovering = true;
    this.broadcast({ type: 'music-recovering', data: { sessionId } });
    try {
      await this.play({ sourceId: 'lx', queueId: item.queue.queueId, id: item.track.id }, undefined, { failed, position: resume });
    } catch {
      if (this.active === item && !this.shutdown.signal.aborted && !this.pending)
        this.report(sessionId, '自动换源未成功，请更换音源或重试');
    } finally { item.recovering = false; }
  }

  report(sessionId, message) {
    if (this.active && sessionId === cast.getSnapshot().sessionId) {
      this.active.error = { sessionId, message };
      cast.pause('Music');
      this.broadcast({ type: 'music-error', data: this.active.error });
    }
  }

  close() {
    this.shutdown.abort();
    cast.off('mediaEnded', this.onEnded);
    cast.off('stateChange', this.onState);
    return this.release();
  }
}

module.exports = { Music };
