const fs = require('fs');
const path = require('path');
const subscriptions = require('./subscriptions');
const { resource } = require('./http');
const { subscriptionResource } = require('./subscription-resource');
const { decodeDocument, webUrl, cleanHeaders } = require('./format');
const { parseLive } = require('./live');
const catalog = require('./catalog');
const mediaHeaders = require('../services/mediaHeaders');
const { traceRedirects, redirectsOf } = require('../services/upstreamError');
const { DATA_DIR } = require('../utils/paths');
const castState = require('../services/castState');
const { SourceBrowser } = require('./browser');
const { SourceMaterial } = require('./material');
const { RuntimeData } = require('./runtime-data');
const { Accounts } = require('./accounts');
const { Cloud } = require('./cloud');
const { Torrents } = require('./torrents');
const { Collection } = require('./collection');

const { idFor } = subscriptions;
const failure = (message, status = 400) => Object.assign(new Error(message), { status });
const CHANNEL_TTL = 5 * 60 * 1000;
function waitForRequest(promise, signal) {
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', cancel);
    const cancel = () => { cleanup(); reject(signal.reason || new DOMException('请求已取消', 'AbortError')); };
    Promise.resolve(promise).then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    if (signal.aborted) cancel(); else signal.addEventListener('abort', cancel, { once: true });
  });
}

class Library {
  constructor({ dataDir = DATA_DIR, fetchResource = resource, adFilter, subtitles, playTimeoutMs = 40000 } = {}) {
    this.adFilter = adFilter;
    this.subtitles = subtitles;
    this.playTimeoutMs = Math.max(25, Math.min(120000, Number(playTimeoutMs) || 40000));
    this.file = path.join(dataDir, 'library-config.json');
    this.sources = []; this.sourceId = ''; this.collection = new Collection(dataDir);
    this.liveSubscriptions = []; this.liveId = ''; this.liveConfig = null; this.liveRepositories = []; this.liveGeneration = 0;
    this.overridesFile = path.join(dataDir, 'library-overrides.json'); this.overrides = {};
    try { this.overrides = JSON.parse(fs.readFileSync(this.overridesFile, 'utf8')); } catch {}
    this.browser = new SourceBrowser(dataDir);
    this.runtime = new RuntimeData(dataDir);
    this.accounts = new Accounts(dataDir,this.browser); this.cloud = new Cloud(this.accounts,this.browser);
    this.cloud.cleanup.activeGuard = () => { const state=castState.getSnapshot(); return ['IDLE','STOPPED'].includes(state.status) || this.cloud.cleanup.active?.sessionId===state.sessionId || this.cloud.cleanup.finishedSessionId===state.sessionId; };
    this.accounts.validator = (provider,credentials,signal) => this.cloud.checkAccount(provider,credentials,signal);
    this.torrents = new Torrents(dataDir);
    this.onCastChange = state => {
      this.cloud.cleanup.stateChanged(state);
      this.trackProgress(state);
      if (['IDLE', 'STOPPED', 'PAUSED'].includes(state.status)) this.collection.flush();
      if (this.torrents.active?.selected >= 0 && (state.protocol !== 'Library' || !state.url.startsWith('/api/library/torrent/') || ['IDLE', 'STOPPED'].includes(state.status))) this.torrents.stop().catch(() => {});
    };
    castState.on('stateChange', this.onCastChange);
    this.onProgress = state => this.trackProgress(state);
    castState.on('progress', this.onProgress);
    this.onEnded = state => this.cloud.cleanup.ended(state.sessionId);
    castState.on('mediaEnded', this.onEnded);
    this.fetchResource = fetchResource;
    this.config = null; this.sites = []; this.liveSources = []; this.parsers = []; this.repositories = [];
    this.cache = new Map(); this.pending = new Map(); this.cacheBytes = 0; this.generation = 0; this.cloudGeneration = 0; this.playback = null; this.importController = null; this.playController = null;
    try {
      const stored = subscriptions.readSubscriptions(JSON.parse(fs.readFileSync(this.file, 'utf8')));
      this.sources = stored.vod.sources;
      this.liveSubscriptions = stored.live.sources;
      for (const kind of subscriptions.kinds) {
        const source = stored[kind].selected;
        if (!source) continue;
        try {
          const prepared = this.prepareConfig(source.document, source.baseUrl || source.url, source.importedAt);
          if (kind === 'live') this.liveId = source.id;
          else this.sourceId = source.id;
          this.activateConfig(prepared, null, kind);
        } catch { /* A bad subscription must not disable the other library. */ }
      }
    } catch { /* A missing or invalid saved source does not stop casting. */ }
  }

  apply(document, url, importedAt) {
    this.activateConfig(this.prepareConfig(document, url, importedAt));
  }

  // History can point at a different subscription. Resolve against its own sites,
  // parsers and channels without changing the visible library until playback commits.
  prepareConfig(document, url, importedAt = Date.now()) {
    if (!document || typeof document !== 'object' || Array.isArray(document) || !['sites', 'lives', 'live', 'urls'].some(key => Array.isArray(document[key]))) throw failure('未找到点播站点、直播列表或配置仓');
    const config = { url, importedAt, document };
    const candidates = (document.sites || []).filter(site => site && typeof site === 'object').slice(0, 300).map((site, index) => catalog.describeSite(site, url, index));
    const seen = new Set(); const sites = candidates.filter(site => { if (seen.has(site.key)) return false; seen.add(site.key); return true; });
    const material = new SourceMaterial(document.spider, url);
    const materials = new Map([[String(document.spider || ''), material]]);
    for (const site of sites) {
      site.browser = this.browser;
      const declaration = site.materialDeclaration || document.spider;
      if (!materials.has(declaration)) materials.set(declaration, new SourceMaterial(declaration, url));
      site.material = materials.get(declaration);
      site.accounts = this.accounts; site.cloud = this.cloud;
      site.parseFlags = Array.isArray(document.flags) ? document.flags.map(String).slice(0,100) : [];
      site.torrents = this.torrents;
      const override = this.overrides?.[site.key];
      if (override?.endpoint) { site.api = override.endpoint; site.endpointOverride = true; site.headers.referer = new URL(override.endpoint).origin + '/'; }
      if (override?.cookie) { site.headers.cookie = override.cookie; site.cookieOverride = true; }
      site.runtime = this.runtime?.scope(site.adapter || site.implementation, site.api);
    }
    const liveSources = (document.lives || document.live || []).filter(item => item && typeof item === 'object').slice(0, 200).map((item, index) => {
      const source = { key: idFor(index + ':' + (item.name || item.url)), name: String(item.name || `直播源 ${index + 1}`), headers: cleanHeaders({ ...(item.header || item.headers || {}), ...(item.ua ? { 'user-agent': item.ua } : {}) }), channels: Array.isArray(item.channels) ? item.channels : null, supported: true };
      try {
        if (item.url) source.url = webUrl(item.url, url);
        if (source.url && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(source.url).hostname) && new URL(source.url).pathname === '/proxy') { source.supported = false; source.reason = '这个频道组依赖尚未移植的 Android 插件本地代理'; }
        if (!source.url && !source.channels) throw new Error('直播源没有频道或地址');
      } catch (error) { source.supported = false; source.reason = error.message; }
      return source;
    });
    const parsers = (document.parses || []).slice(0, 100).flatMap((item, index) => {
      try {
        const type=Number(item.type||0),supported=[0,1].includes(type);
        const parserUrl=item.url?webUrl(item.url,url):[0,4].includes(type)?'':webUrl(item.url);
        return [{key:String(index),name:String(item.name||`解析器 ${index+1}`),type,url:parserUrl,headers:cleanHeaders(item.ext?.header||item.header),flags:Array.isArray(item.ext?.flag)?item.ext.flag.map(String):[],supported,reason:supported?'':[2,3].includes(type)?'依赖 Android 扩展解析器，尚未移植':type===4?'聚合解析尚未实现':'未知解析器类型'}];
      } catch { return []; }
    });
    const repositories = (document.urls || []).slice(0, 100).flatMap(item => { try { return [{ name: String(item.name || item.url), url: webUrl(item.url, url) }]; } catch { return []; } });
    return { config, sites, liveSources, parsers, repositories };
  }

  activateConfig(prepared, keepController, kind) {
    if (kind !== 'vod') {
      this.liveConfig = prepared.config;
      this.liveSources = prepared.liveSources;
      this.liveRepositories = prepared.repositories;
      this.liveGeneration++;
    }
    if (kind !== 'live') {
      this.config = prepared.config;
      this.sites = prepared.sites;
      this.parsers = prepared.parsers;
      this.repositories = prepared.repositories;
      this.subtitles?.setSubscriptionToken(this.config.document.assrt);
      this.adFilter?.setSubscription(this.config.document);
      this.generation++;
    }
    this.invalidateCache(key => !kind || key.startsWith('live:') === (kind === 'live'), '配置已切换，请重新选择');
    if ((!kind || this.pendingPlayKind === kind) && this.playController !== keepController) this.playController?.abort();
  }

  sourceList(kind) { return subscriptions.checkKind(kind) === 'live' ? this.liveSubscriptions : this.sources; }
  selectedId(kind) { return kind === 'live' ? this.liveId : this.sourceId; }

  summary() {
    const list = items => items.map(({ id, url, name, importedAt }) => ({ id, url, name, importedAt }));
    return {
      sourceId: this.sourceId, sources: list(this.sources), url: this.config?.url || '', importedAt: this.config?.importedAt || null,
      liveId: this.liveId, liveSubscriptions: list(this.liveSubscriptions), liveUrl: this.liveConfig?.url || '',
      sites: this.sites.map(({ key, name, type, supported, reason, implementation, searchable, discovery }) => ({ key, name, type, supported, reason, implementation, searchable, discovery: Boolean(discovery) })),
      lives: this.liveSources.map(({ key, name, supported, reason }) => ({ key, name, supported, reason })),
      parsers: this.parsers.map(({ key, name, type, supported, reason }) => ({ key, name, type, supported, reason })),
      repositories: this.repositories, liveRepositories: this.liveRepositories, implementation: 'nodejs',
    };
  }

  persistSources(changes = {}) {
    const data = {
      version: 3, activeId: changes.vod?.selected?.id ?? this.sourceId, sources: changes.vod?.sources ?? this.sources,
      liveId: changes.live?.selected?.id ?? this.liveId, liveSubscriptions: changes.live?.sources ?? this.liveSubscriptions,
    };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(this.file + '.tmp', this.file);
    this.sourceId = data.activeId; this.sources = data.sources;
    this.liveId = data.liveId; this.liveSubscriptions = data.liveSubscriptions;
  }

  savedSource(id, kind = 'vod') {
    const source = this.sourceList(kind).find(item => item.id === String(id));
    if (!source) throw failure('保存的地址不存在，请重新添加', 404);
    return source;
  }

  commitSubscriptions(changes, keepController) {
    const updates = Object.entries(changes);
    for (const [, change] of updates) {
      const source = change.selected;
      change.prepared ||= this.prepareConfig(source.document, source.baseUrl || source.url, source.importedAt);
    }
    this.persistSources(changes);
    for (const [kind, change] of updates) {
      if (this.playback?.kind === kind) {
        this.trackProgress(castState.getSnapshot()); this.collection.flush();
        if (!change.resuming && this.playbackSummary()) castState.stop('Library');
        this.playback = null;
      }
      this.activateConfig(change.prepared, keepController, kind);
    }
    return this.summary();
  }

  selectSource(id, prepared, keepController, kind = 'vod') {
    const selected = this.savedSource(id, kind);
    this.importController?.abort();
    if (this.selectedId(kind) === selected.id) return this.summary();
    return this.commitSubscriptions({ [kind]: { selected, prepared, resuming: Boolean(prepared) } }, keepController);
  }

  selectSubscription(id, kind) {
    if (kind !== undefined) return this.selectSource(id, null, null, kind);
    // Older clients used one selector for both parts of a mixed subscription.
    this.importController?.abort();
    const changes = {};
    for (const scope of subscriptions.kinds) {
      const selected = this.sourceList(scope).find(source => source.id === id);
      if (selected && this.selectedId(scope) !== id) changes[scope] = { selected };
    }
    if (Object.keys(changes).length) return this.commitSubscriptions(changes);
    if (!id || (id !== this.liveId && id !== this.sourceId)) throw failure('保存的地址不存在，请重新添加', 404);
    return this.summary();
  }

  renameSource(id, name, kind = 'vod') {
    this.savedSource(id, kind);
    name = String(name || '').trim();
    if (!name || name.length > 80) throw failure('请输入 1–80 字的地址名称');
    const sources = this.sourceList(kind).map(item => item.id === id ? { ...item, name } : item);
    this.persistSources({ [kind]: { sources } });
    return this.summary();
  }

  removeSource(id, kind = 'vod') {
    this.savedSource(id, kind);
    if (this.selectedId(kind) === id) throw failure('请先切换到其他地址，再移除此地址');
    const sources = this.sourceList(kind).filter(item => item.id !== id);
    this.persistSources({ [kind]: { sources } });
    return this.summary();
  }

  exportSubscriptions(kind) {
    return subscriptions.backup(kind, this.sourceList(kind), this.selectedId(kind));
  }

  restoreSubscriptions(kind, file) {
    const change = subscriptions.restore(kind, this.sourceList(kind), file);
    // Check the whole backup before changing either the file or the current player.
    for (const source of change.sources) {
      if (this.sourceList(kind).includes(source)) continue;
      const prepared = this.prepareConfig(source.document, source.baseUrl || source.url, source.importedAt);
      if (!prepared.repositories.length && !(kind === 'live' ? prepared.liveSources.length : prepared.sites.length)) {
        throw failure('订阅备份中没有有效配置');
      }
      if (source === change.selected) change.prepared = prepared;
    }
    this.importController?.abort();
    return this.commitSubscriptions({ [kind]: change });
  }

  siteSettings(key) {
    const site = this.sites.find(value => value.key === String(key));
    if (!site) throw failure('站点不存在', 404);
    const value = this.overrides[site.key] || {};
    return { siteKey: site.key, name: site.name, endpoint: value.endpoint || site.api, hasCookie: Boolean(value.cookie), browser: Boolean(this.browser) };
  }

  saveSiteSettings({siteKey, endpoint, cookie}) {
    this.siteSettings(siteKey);
    const next = {...this.overrides[siteKey]};
    if (endpoint != null) { if (String(endpoint).trim()) next.endpoint = webUrl(endpoint); else delete next.endpoint; }
    if (cookie != null) {
      if (String(cookie).length > 16000 || /[\r\n\0]/.test(cookie)) throw failure('Cookie 格式或长度不符合要求');
      if (cookie) next.cookie = String(cookie);
      else { delete next.cookie; const site = this.sites.find(v => v.key === String(siteKey)); if (site?.api) this.browser?.clearSession?.(site.api); }
    }
    const overrides = {...this.overrides,[siteKey]:next};
    fs.mkdirSync(path.dirname(this.overridesFile),{recursive:true});
    fs.writeFileSync(this.overridesFile+'.tmp',JSON.stringify(overrides),{encoding:'utf8',mode:0o600});fs.renameSync(this.overridesFile+'.tmp',this.overridesFile);
    this.overrides = overrides;
    if (this.config) this.activateConfig(this.prepareConfig(this.config.document, this.config.url, this.config.importedAt), null, 'vod');
    return this.siteSettings(siteKey);
  }

  async import(address, name, kind) {
    const url = webUrl(address);
    this.importController?.abort();
    const controller = this.importController = new AbortController();
    const response = await traceRedirects(() => this.fetchResource(url, { signal: controller.signal }));
    let document;
    const directLive = /^\s*#EXTM3U|#genre#/i.test(response.text);
    if (directLive) document = { lives: [{ name: '直播列表', url: response.url || url }] };
    else {
      document = decodeDocument(response.body);
      if (Array.isArray(document)) document = { lives: [{ name: '直播列表', channels: document }] };
    }
    if (controller !== this.importController || controller.signal.aborted) throw failure('已被新的配置导入替代', 409);
    const baseUrl = response.url || url;
    const channels = directLive ? parseLive(response.text, baseUrl) : null;
    const changes = {};
    // Legacy clients can still submit a combined TVBox document without specifying a tab.
    for (const scope of kind === undefined ? subscriptions.kinds : [subscriptions.checkKind(kind)]) {
      if (kind === undefined && !subscriptions.part(document, scope)) continue;
      const current = this.sourceList(scope);
      const original = current.find(item => item.url === url || item.baseUrl === url)?.url || url;
      const source = { id: idFor(original), url: original, baseUrl, document, name };
      changes[scope] = subscriptions.merge(scope, current, [source], source.id);
    }
    if (!Object.keys(changes).length) throw failure('未找到点播站点、直播列表或配置仓');
    const summary = this.commitSubscriptions(changes);
    if (channels?.length && changes.live) this.storeCache('live:' + this.liveSources[0].key, CHANNEL_TTL, channels);
    return summary;
  }

  site(key, sites = this.sites) {
    const site = sites.find(value => value.key === String(key));
    if (!site) throw failure('站点不存在，请重新导入配置', 404);
    if (!site.supported) throw failure(site.reason, 422);
    return site;
  }

  invalidateCloudCache() {
    this.cloudGeneration++;
    this.cloudPlayController?.abort();
    this.invalidateCache((key, entry) => entry.cloud, '网盘账号状态已变化，请重新读取');
  }

  invalidateCache(matches, message = '片源已刷新，请重新读取') {
    for (const [key, entry] of this.cache) {
      if (!matches(key, entry)) continue;
      this.cache.delete(key);
      this.cacheBytes -= entry.bytes;
    }
    for (const [key, job] of this.pending) {
      if (!matches(key, job)) continue;
      this.pending.delete(key);
      job.controller.abort(failure(message, 409));
    }
  }

  async cached(key, ttl, load, cloud = false, signal) {
    signal?.throwIfAborted();
    const existing = this.cache.get(key);
    if (existing && existing.expires > Date.now()) { this.cache.delete(key); this.cache.set(key, existing); return existing.data; }
    if (existing) { this.cacheBytes -= existing.bytes; this.cache.delete(key); }
    let job = this.pending.get(key);
    if (!job) {
      job = { controller: new AbortController(), users: 0, cloud };
      this.pending.set(key, job);
      job.promise = this.loadCache(key, ttl, load, job);
    }
    // Closing one view must not cancel a second view or a player waiting for the same metadata.
    job.users++;
    try { return await (signal ? waitForRequest(job.promise, signal) : job.promise); }
    finally {
      if (--job.users === 0 && this.pending.get(key) === job) {
        this.pending.delete(key);
        job.controller.abort();
      }
    }
  }

  async loadCache(key, ttl, load, job) {
    const { signal } = job.controller;
    try {
      const data = await traceRedirects(() => load(signal));
      signal.throwIfAborted(); // Some adapters cannot stop an already-started read.
      this.storeCache(key, ttl, data, job.cloud);
      return data;
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      if (this.pending.get(key) === job) this.pending.delete(key);
    }
  }

  storeCache(key, ttl, data, cloud = false) {
    const bytes = Buffer.byteLength(JSON.stringify(data));
    if (bytes <= 4 * 1024 * 1024) {
      const replaced = this.cache.get(key);
      if (replaced) { this.cacheBytes -= replaced.bytes; this.cache.delete(key); }
      while ((this.cacheBytes + bytes > 16 * 1024 * 1024 || this.cache.size >= 32) && this.cache.size) {
        const oldest = this.cache.keys().next().value; this.cacheBytes -= this.cache.get(oldest).bytes; this.cache.delete(oldest);
      }
      this.cache.set(key, { data, bytes, expires: Date.now() + ttl, cloud }); this.cacheBytes += bytes;
    }
  }

  invalidateSiteCache(key) {
    const site = JSON.stringify(key) + ':';
    this.invalidateCache(name => name === 'home:' + key || name.startsWith('list:' + site) || name.startsWith('detail:' + site));
  }
  home(key, refresh = false, signal) {
    const site = this.site(key);
    if (refresh) this.invalidateSiteCache(key);
    return this.cached('home:' + key, 120000, upstream => catalog.home(site, upstream), /^cloud-/.test(site.adapter || ''), signal);
  }
  list(key, options = {}, refresh = false, signal) {
    const site = this.site(key), cacheKey = 'list:' + JSON.stringify(key) + ':' + JSON.stringify(options);
    if (refresh) this.invalidateCache(name => name === cacheKey);
    return this.cached(cacheKey, 60000, async upstream => {
      const data = await catalog.category(site, options, upstream);
      return options.keyword ? { ...data, list: require('./search-match').rankResults(data.list, options.keyword) } : data;
    }, /^cloud-/.test(site.adapter || ''), signal);
  }
  detail(key, id, refresh = false, signal) {
    const site = this.site(key), cacheKey = 'detail:' + JSON.stringify(key) + ':' + id, cloud = /^cloud-/.test(site.adapter || '') || site.cloudDetail === true;
    if (refresh) {
      if (cloud) this.invalidateCloudCache();
      else this.invalidateCache(name => name === cacheKey);
    }
    return this.cached(cacheKey, 300000, upstream => catalog.detail(site, id, upstream), cloud, signal);
  }

  searchAll(keyword, options = {}) {
    const generation = this.generation;
    return require('./search').searchSources(this.sites, keyword, { ...options, isCurrent: () => generation === this.generation });
  }

  async channels(key, refresh = false, signal, prepared) {
    const source = (prepared || this).liveSources.find(item => item.key === String(key));
    if (!source) throw failure('直播源不存在', 404);
    if (!source.supported) throw failure(source.reason, 422);
    const cacheKey = 'live:' + key;
    if (refresh) this.invalidateCache(name => name === cacheKey);
    const load = async upstream => {
      const response = source.channels ? { text: JSON.stringify(source.channels), url: (prepared?.config || this.liveConfig).url } : await subscriptionResource(source.url, { headers: source.headers, signal: upstream }, this.fetchResource);
      const channels = parseLive(response.text, response.url, source.headers);
      if (!channels.length && /^#EXTM3U\b/i.test(response.text.trim()) && !/^#EXTINF:/mi.test(response.text)) {
        throw new Error('来源只返回了 M3U 列表头，没有频道。请稍后刷新或切换直播源。');
      }
      if (!channels.length) throw new Error('直播源未返回可识别频道，支持 M3U、TXT 和 JSON 分组列表');
      return channels;
    };
    return prepared ? load(signal) : this.cached(cacheKey, CHANNEL_TTL, load, false, signal);
  }

  playbackSummary() {
    const current = castState.getSnapshot();
    if (!this.playback || this.playback.sessionId !== current.sessionId || ['IDLE', 'STOPPED'].includes(current.status)) return null;
    const { kind, siteKey, vodId, title, line, index, sourceKey, channelId, channelLine, episodes, channels, parserKey, qualities, quality } = this.playback;
    return { kind, sourceId: this.playback.sourceId, siteKey, vodId, title, line, index, sourceKey, channelId, channelLine, episodes, channels, parserKey, qualities, quality, sessionId: this.playback.sessionId };
  }

  trackProgress(state) {
    if (this.playback?.historyId && state.sessionId === this.playback.sessionId && !['IDLE', 'STOPPED'].includes(state.status)) this.collection.progress(this.playback.historyId, state);
  }
  async favorite(selection) {
    const sourceId = this.selectedId(selection.kind);
    let item;
    if (selection.kind === 'live') {
      const channel = (await this.channels(selection.sourceKey)).find(item => item.id === selection.channelId);
      if (!channel) throw failure('频道不存在', 404);
      item = { kind: 'live', sourceId, sourceKey: selection.sourceKey, channelId: channel.id, title: channel.name, picture: channel.logo, group: channel.group };
    } else {
      const video = await this.detail(selection.siteKey, selection.vodId);
      item = { kind: 'vod', sourceId, siteKey: selection.siteKey, vodId: video.id, title: video.title, picture: video.picture };
    }
    if (sourceId !== this.selectedId(selection.kind)) throw failure('地址已切换，请重新收藏', 409);
    return this.collection.favorite(item, selection.saved);
  }
  async resume({ id, favorite = false }, { signal } = {}) {
    signal?.throwIfAborted();
    const item = this.collection.data[favorite ? 'favorites' : 'history'].find(item => item.id === id);
    if (!item) throw failure('记录不存在', 404);
    const source = this.savedSource(item.sourceId, item.kind);
    const prepared = source.id !== this.selectedId(item.kind)
      ? this.prepareConfig(source.document, source.baseUrl || source.url, source.importedAt) : null;
    const options = { signal, prepared, sourceId: source.id };
    if (item.kind === 'live') return this.playLive({ sourceKey: item.sourceKey, channelId: item.channelId }, options);
    const finished = item.duration > 0 && item.position >= item.duration - Math.min(20, item.duration * .05);
    return this.play({
      siteKey: item.siteKey, vodId: item.vodId, line: item.line || 0, index: item.index || 0,
      parserKey: item.parserKey || '', quality: item.quality, resumePosition: favorite || finished ? 0 : item.position || 0,
    }, { ...options, history: !favorite && item.episode ? item : null });
  }

  async recover({ sessionId, position, manual }, { signal } = {}) {
    const previous = this.playback, state = castState.getSnapshot();
    if (previous?.kind !== 'vod' || previous.sourceId !== this.sourceId || previous.sessionId !== sessionId ||
        state.sessionId !== sessionId || state.protocol !== 'Library' || state.metadata?.isLive || state.output ||
        !['PLAYING', 'PAUSED'].includes(state.status) || this.playController || !Number.isFinite(position) || position <= 0) {
      throw failure('播放已变化，已取消恢复。', 409);
    }
    const stalled = previous.recoveryPosition != null && position < previous.recoveryPosition + 30;
    if (manual !== true && (state.status !== 'PLAYING' || stalled)) {
      throw failure('该位置仍无法继续播放，请重新加载或手动换线。', 409);
    }
    return this.play({ ...previous, resumePosition: Math.max(0, position - 5) },
      { signal, recovery: { previous, position, status: state.status } });
  }

  async play({ siteKey, vodId, line = 0, index = 0, parserKey = '', quality, resumePosition = 0, sessionId, saveToDrive = false }, { signal, recovery, history, sourceId, prepared } = {}) {
    signal?.throwIfAborted();
    const initial = castState.getSnapshot();
    if (sessionId != null && (Number(sessionId) !== initial.sessionId || !initial.url)) throw failure('播放已切换，本次操作已取消', 409);
    this.playController?.abort();
    this.pendingPlayKind = 'vod';
    const controller = this.playController = new AbortController(), generation = this.generation, cloudGeneration = this.cloudGeneration;
    const abort = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', abort, { once: true });
    let timeout = setTimeout(() => controller.abort(new DOMException('片源解析超时', 'TimeoutError')), this.playTimeoutMs).unref();
    const wait = promise => waitForRequest(promise, controller.signal);
    let cloudLease;
    try {
    const site = this.site(siteKey, prepared?.sites);
    const parsers = prepared?.parsers || this.parsers;
    this.cloudPlayController=/^cloud-/.test(site.adapter||'')?controller:null;
    // Refresh signed links embedded in ordinary episode lists. Refreshing cloud detail
    // globally would invalidate the account generation and abort this same request.
    const refresh = Boolean(recovery && !recovery.previous.isCloud && !site.cloudDetail);
    const video = await wait(prepared
      ? catalog.detail(site, vodId, controller.signal)
      : this.detail(siteKey, vodId, refresh, controller.signal));
    // Match the stored names after acquiring the same cancellation/timeout guard
    // as ordinary playback. A late history lookup cannot override a newer click.
    if (history) {
      if (history.lineName && video.lines[line]?.name !== history.lineName) line = video.lines.findIndex(group => group.name === history.lineName);
      if (line < 0) throw failure('原播放线路已变化，请重新选择剧集', 409);
      if (video.lines[line]?.episodes[index]?.name !== history.episode) index = video.lines[line]?.episodes.findIndex(episode => episode.name === history.episode) ?? -1;
      if (index < 0) throw failure('原剧集已变化，请重新选择', 409);
    }
    const group = video.lines[Number(line)], episode = group?.episodes[Number(index)];
    if (!episode) throw failure('所选播放线路或剧集不存在');
    const isCloud = /^cloud-/.test(site.adapter || '') || episode.id.startsWith('cloud:');
    if (recovery && (group.name !== recovery.previous.lineName || episode.name !== recovery.previous.episodes[index] ||
        video.title !== recovery.previous.title || isCloud !== recovery.previous.isCloud)) {
      throw failure('线路或剧集已变化，请重新选择。', 409);
    }
    if (isCloud) this.cloudPlayController = controller;
    cloudLease=await wait(this.cloud.holdEpisode(episode.id,controller.signal));
    if(controller.signal.aborted||(isCloud&&cloudGeneration!==this.cloudGeneration))throw failure('网盘账号状态或播放选择已变化，请重新播放',409);
    let resolved;
    const saveAndResolve = async () => {
      if (!episode.id.startsWith('cloud:')) throw failure('此线路不支持保存到网盘');
      const media = await wait(this.cloud.saveShare(episode.id, { consent: true, signal: controller.signal }));
      return wait(require('./playback').resolvePlayback(site, media, { parsers, parserKey, signal: controller.signal, flag: group.name, quality }));
    };
    if (saveToDrive === true) {
      resolved = await saveAndResolve();
    } else {
      try {
        resolved = await traceRedirects(() => wait(catalog.resolve(site, group, episode, parsers, parserKey, controller.signal, { quality })));
      } catch (error) {
        if (!recovery && error.requiresSave && episode.id.startsWith('cloud:')) {
          clearTimeout(timeout);
          timeout = setTimeout(() => controller.abort(new DOMException('片源解析超时', 'TimeoutError')), this.playTimeoutMs).unref();
          resolved = await saveAndResolve();
        } else {
          throw error;
        }
      }
    }
    if(isCloud && cloudGeneration!==this.cloudGeneration)throw failure('网盘账号状态已变化，请重新播放',409);
    const current = castState.getSnapshot();
    if (controller.signal.aborted || generation !== this.generation || controller !== this.playController ||
        initial.sessionId !== current.sessionId || (initial.url && !current.url)) {
      throw failure('已被新的播放操作替代', 409);
    }
    if (recovery) {
      // Stop clears the URL but retains the session id. Never reopen a stopped or replaced show.
      if (!current.url || current.output || current.status !== recovery.status || this.playback !== recovery.previous) {
        throw failure('播放已变化，已取消恢复。', 409);
      }
      if (resolved.quality !== quality || resolved.qualities?.[quality] !== recovery.previous.qualities?.[quality]) {
        throw failure('原画质暂不可用，请手动选择画质。', 409);
      }
    }
    if (prepared) {
      this.selectSource(sourceId, prepared, controller);
      this.storeCache('detail:' + JSON.stringify(siteKey) + ':' + vodId, 300000, video, isCloud || site.cloudDetail === true);
    } else this.trackProgress(current);
    const redirects = [...redirectsOf(video), ...redirectsOf(resolved)];
    const state = castState.setMedia({ url: mediaHeaders.mediaUrl(resolved.url, resolved.headers, resolved.audioUrl, resolved.mimeType, resolved.playlistContext), protocol: 'Library', mediaType: /^audio\//.test(resolved.mimeType) || ['xs-web-Djuu', 'xs-search-QingtingFM'].includes(site.adapter) ? 'audio' : 'video', metadata: { title: video.title + ' · ' + episode.name, artist: site.name, artwork: video.picture, mimeType: resolved.mimeType, isLive: resolved.isLive, redirects }, clientName: '电脑独立点播', autoPlay: true,startPosition:Math.max(0,Math.min(604800,Number(resumePosition)||0)),startPositionUnit:'seconds' });
    if(cloudLease)this.cloud.cleanup.activate(cloudLease.key,cloudLease.fid,state.sessionId);
    this.subtitles?.setSources(state.sessionId, resolved.subtitles, site.api, resolved.url, resolved.headers);
    const entry = this.collection.record({ kind: 'vod', sourceId: this.sourceId, siteKey, vodId, title: video.title, picture: video.picture, episode: episode.name, lineName: group.name, line: Number(line), index: Number(index), parserKey, quality: resolved.quality, position: state.position, duration: 0 });
    this.playback = { kind: 'vod', lineName: group.name, isCloud, recoveryPosition: recovery?.position, sourceId: this.sourceId, historyId: entry.id, siteKey, vodId, title: video.title, line: Number(line), index: Number(index), parserKey, qualities:resolved.qualities,quality:resolved.quality,episodes: group.episodes.map(item => item.name), sessionId: state.sessionId };
    return { state, playback: this.playbackSummary() };
    } catch (error) {
      if (controller.signal.reason?.name === 'TimeoutError' || !controller.signal.aborted && (error.name === 'AbortError' || error.name === 'TimeoutError' || error.code === 'ETIMEDOUT')) {
        const timeoutError = failure('片源解析超时，请重试本集或更换线路。', 504);
        timeoutError.cause = error;
        timeoutError.domain = error.domain;
        throw timeoutError;
      }
      throw error;
    } finally {
      if (this.playController === controller) this.playController = null;
      cloudLease?.release();
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
  }

  async playLive({ sourceKey, channelId, line = 0 }, { signal, sourceId, prepared } = {}) {
    signal?.throwIfAborted();
    this.playController?.abort();
    this.pendingPlayKind = 'live';
    const controller = this.playController = new AbortController(), generation = this.liveGeneration;
    const initial = castState.getSnapshot();
    const request = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let channels;
    try {
      channels = await this.channels(sourceKey, false, request, prepared);
      signal?.throwIfAborted();
      const current = castState.getSnapshot();
      if (generation !== this.liveGeneration || controller !== this.playController ||
          initial.sessionId !== current.sessionId || (initial.url && !current.url)) {
        throw failure('已被新的播放操作替代', 409);
      }
    } finally {
      if (this.playController === controller) this.playController = null;
    }
    const channel = channels.find(item => item.id === channelId), selected = channel?.urls[Number(line)];
    if (!selected) throw failure('频道或播放线路不存在');
    if (prepared) {
      this.selectSource(sourceId, prepared, null, 'live');
      this.storeCache('live:' + sourceKey, CHANNEL_TTL, channels);
    } else this.trackProgress(castState.getSnapshot());
    const state = castState.setMedia({ url: mediaHeaders.mediaUrl(selected.url, selected.headers), protocol: 'Live', mediaType: 'video', metadata: { title: channel.name, artist: channel.group, artwork: channel.logo, mimeType: /^https?:/i.test(selected.url) ? catalog.mediaHint(selected.url) : '', isLive: true }, clientName: '电脑独立直播', autoPlay: true });
    const entry = this.collection.record({ kind: 'live', sourceId: this.liveId, sourceKey, channelId, title: channel.name, picture: channel.logo, group: channel.group });
    this.playback = { kind: 'live', sourceId: this.liveId, historyId: entry.id, title: channel.name, sourceKey, channelId, channelLine: Number(line), channels: channels.map(item => ({ id: item.id, name: item.name, group: item.group, lines: item.urls.length })), sessionId: state.sessionId };
    return { state, playback: this.playbackSummary() };
  }

  async next(direction = 1, expectedSessionId, { signal } = {}) {
    signal?.throwIfAborted();
    const current = this.playback;
    if (!this.playbackSummary() || (expectedSessionId != null && Number(expectedSessionId) !== current.sessionId)) throw failure('当前播放已经切换', 409);
    const step = Number(direction) < 0 ? -1 : 1;
    if (current.kind === 'vod') {
      const index = current.index + step;
      if (index < 0 || index >= current.episodes.length) throw failure('已经到达剧集边界', 409);
      return this.play({ ...current, index, quality: undefined }, { signal });
    }
    const index = current.channels.findIndex(item => item.id === current.channelId);
    const next = current.channels[(index + step + current.channels.length) % current.channels.length];
    return this.playLive({ sourceKey: current.sourceKey, channelId: next.id }, { signal });
  }

  close() { this.trackProgress(castState.getSnapshot()); this.collection.flush(); castState.off('stateChange',this.onCastChange); castState.off('progress',this.onProgress); castState.off('mediaEnded',this.onEnded); this.importController?.abort(); this.playController?.abort(); this.invalidateCache(() => true, '片库已关闭'); return Promise.allSettled([this.browser.close(),this.torrents.close(),this.cloud.cleanup.close()]); }
}

module.exports = { Library };
