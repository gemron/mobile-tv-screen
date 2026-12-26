'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { Catalogue, catalogue, entries } = require('./catalogue');
const { platforms, qualities } = require('./runtime');
const { fetchSongs } = require('./search');
const { probe, matches } = require('./audio');
const { bounded } = require('./http');

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const preferred = {
  wy: ['xinghai', 'helloworld', 'qingliang', 'xinglan', 'jiexiang'],
  kw: ['xinglan', 'yuningxi', 'feichangdao', 'qdy', 'suyin'],
  kg: ['xinghai', 'helloworld', 'xinglan', 'qdy', 'jiexiang'],
  tx: ['helloworld', 'xinghai', 'xinglan', 'feichangdao', 'qingliang'],
  mg: ['xinghai', 'helloworld', 'xinglan', 'qdy', 'feichangdao'],
  qs: ['xinghai', 'feichangdao', 'xinglan', 'hyw'],
};
function preferences({ source = 'auto', quality = 'auto' } = {}) {
  if (source !== 'auto' && !entries.has(source)) throw fail('请选择目录中的音源');
  if (quality !== 'auto' && !qualities.includes(quality)) throw fail('请选择有效的音质');
  const support = entries.get(source)?.platforms;
  if (support && quality !== 'auto' && !Object.values(support).some(q => q.includes(quality)))
    throw fail('此音源不支持选定的音质，请先选择自动音质');
  return { source, quality };
}

function displayTrack({ lxInfo, ...publicFields }) { return publicFields; }
const fits = (key, platform, quality) => {
  if (key === 'auto') return true;
  const support = entries.get(key)?.platforms;
  return !support || Boolean(support[platform] && (quality === 'auto' || support[platform].includes(quality)));
};

function attempts(track, prefs, unavailable = new Set()) {
  const platform = track.platform;
  const auto = prefs.source === 'auto';
  const keys = auto ? [...new Set([...preferred[platform], ...entries.keys()])] : [prefs.source];
  const eligible = keys.filter(k => fits(k, platform, prefs.quality));
  if (!eligible.length) throw fail('所选音源不支持这首歌的平台或音质，请切到自动换源或调整音质');
  if (auto) eligible.sort((a, b) => Number(unavailable.has(a)) - Number(unavailable.has(b)));
  if (prefs.quality !== 'auto') return eligible.map(key => [key, prefs.quality]);
  // A quality request is a preference in automatic mode. The audio header,
  // not a provider's claimed bitrate, determines which answer wins.
  const groups = eligible.map(key => {
    const supported = entries.get(key).platforms?.[platform] || qualities;
    const choices = supported.filter(q => q !== 'flac24bit' || track.qualities.includes('flac24bit'));
    return choices.map(q => [key, q]);
  });
  if (!auto) return groups[0];
  const first = groups.map(g => g[0]).filter(Boolean);
  const fallback = groups.slice(0, 4).flatMap(g => g.slice(1).filter(([, q]) => q === '320k'));
  return [...first.slice(0, 3), ...fallback, ...first.slice(3)];
}

function score(info) {
  if (info.codec === 'flac') return 1000 + (info.bitDepth || 0);
  if (info.format === 'WAV') return 990;
  return Math.min(950, (info.bitrate || 128000) / 1000);
}

class Online {
  constructor(dir, options = {}) {
    this.catalogue = options.catalogue || new Catalogue(dir);
    this.fetch = options.search || fetchSongs;
    this.transport = options.transport;
    this.probe = options.probe || ((link, track, signal) => probe(link, track, signal, this.transport));
    this.queues = new Map();
    this.cache = new Map();
    this.failures = new Map();
    this.searching = 0;
  }

  summary(prefs, active) {
    return {
      ...prefs, platforms, catalogue: catalogue.map(({ key, name, slug, version, platforms }) => ({ key, name, slug, version, platforms })),
      queue: active && this.display(active),
    };
  }

  display(queue) {
    const { queueId, keyword, platform, page, partial, more, tracks } = queue;
    return { queueId, keyword, platform, page, partial, more, tracks: tracks.map(displayTrack) };
  }

  async search({ keyword, platform = 'all', page = 1, refresh }, prefs, signal, preview) {
    const term = typeof keyword === 'string' ? keyword.trim().replace(/\s+/g, ' ') : '';
    if (!term || term.length > 100) throw fail('请输入 1 至 100 个字符的歌名或歌手');
    if (!Number.isInteger(page) || page < 1 || page > 30) throw fail('搜索页码无效');
    if (platform !== 'all' && !Object.hasOwn(platforms, platform)) throw fail('请选择有效的音乐平台');
    const targets = (platform === 'all' ? Object.keys(platforms) : [platform])
      .filter(name => fits(prefs.source, name, prefs.quality));
    if (!targets.length) throw fail('所选音源不支持该平台或音质，建议切到自动换源');
    if (this.searching >= 4) throw fail('搜索请求较多，请稍后重试', 429);
    this.searching++;
    try {
      const deadline = bounded(signal, platform === 'all' ? 5400 : 12000);
      const queue = { id: 'lx', queueId: randomUUID(), keyword: term, platform, page, more: false, partial: [], tracks: [] };
      const remember = () => {
        if (this.queues.has(queue.queueId)) return;
        if (this.queues.size >= 24) this.queues.delete(this.queues.keys().next().value);
        this.queues.set(queue.queueId, queue);
      };
      const fetchOne = async target => {
        const key = JSON.stringify([target, term, page]);
        const saved = this.cache.get(key);
        if (!refresh && saved?.expires > Date.now()) return saved.result;
        const result = await this.fetch(target, term, page, deadline, this.catalogue);
        deadline.throwIfAborted();
        if (this.cache.size >= 48) this.cache.delete(this.cache.keys().next().value);
        this.cache.set(key, { expires: Date.now() + 90000, result });
        return result;
      };
      // Give the UI one immediately playable result per platform. Keep their
      // order stable as responses arrive so a tap always targets the same song.
      const shown = new Set();
      const results = await Promise.allSettled(targets.map(async target => {
        const response = await fetchOne(target);
        const first = response.tracks[0];
        if (preview && targets.length > 1 && first && !signal.aborted) {
          queue.tracks.push(first);
          shown.add(first.id);
          remember();
          preview(this.display(queue));
        }
        return response;
      }));
      signal.throwIfAborted();
      const partial = [], lists = [];
      let more = false;
      results.forEach((response, i) => {
        if (response.status === 'rejected') partial.push(platforms[targets[i]]);
        else { lists.push(response.value.tracks); more ||= response.value.more; }
      });
      if (!lists.length || (partial.length && !lists.some(list => list.length))) throw fail('音乐平台暂时没有响应，请换个平台或重试', 502);
      // Interleave results, retaining the precise platform ID for every recording.
      for (let i = 0; i < Math.max(...lists.map(l => l.length)); i++) {
        for (const list of lists) if (list[i] && !shown.has(list[i].id)) queue.tracks.push(list[i]);
      }
      Object.assign(queue, { more, partial });
      remember();
      return this.display(queue);
    } finally { this.searching--; }
  }

  queue(id, active) {
    const queue = active && (!id || id === active.queueId) ? active : this.queues.get(id);
    if (!queue) throw fail('搜索结果已过期，请重新搜索', 409);
    return queue;
  }

  async resolve(track, prefs, signal, progress, last, excluded = []) {
    const cooling = new Set([...this.failures].filter(([, until]) => until > Date.now()).map(([key]) => key)
      .filter(key => key.startsWith(track.platform + ':')).map(key => key.split(':')[1]));
    if (last) cooling.add(last);
    const list = attempts(track, prefs, cooling).filter(([key]) => !excluded.includes(key));
    const auto = prefs.source === 'auto';
    const controller = new AbortController();
    const stop = AbortSignal.any([signal, controller.signal]);
    let best, reason, lowQuality = false, tried = 0, finishSoon;
    const ranks = new Set();
    const resolveOne = async ([key, type]) => {
      stop.throwIfAborted();
      const entry = entries.get(key);
      const attempt = bounded(stop, auto ? (track.platform === 'qs' ? 11500 : 6700) : 13500);
      const event = { source: track.platform, action: 'musicUrl', info: { type, musicInfo: track.lxInfo } };
      progress?.({ source: entry.name, type, attempt: ++tried, automatic: auto });
      try {
        const raw = await this.catalogue.run(key, event, attempt);
        attempt.throwIfAborted();
        const link = typeof raw === 'string' ? raw.trim() : raw?.url;
        const audio = await this.probe(link, track, attempt);
        attempt.throwIfAborted();
        if (!matches(audio.info, prefs.quality)) {
          lowQuality = true;
          throw fail('返回的音质与所选音质不符', 502);
        }
        this.failures.delete(track.platform + ':' + key);
        const result = { online: true, url: audio.url, info: { ...displayTrack(track), ...audio.info,
          lxKey: key, lxName: entry.name, requestedQuality: prefs.quality, automatic: auto } };
        if (!best || score(result.info) > score(best.info)) best = result;
        if (!auto || prefs.quality !== 'auto' || score(audio.info) >= 1000 || type === '320k' && matches(audio.info, '320k')) controller.abort();
        else finishSoon ||= setTimeout(() => controller.abort(), 1250);
      } catch (error) {
        if (stop.aborted) return;
        this.failures.set(track.platform + ':' + key, Date.now() + 60000);
        reason = error.status === 502 ? error.message : '音源暂时无法连接';
      }
    };
    // Stagger two resolvers. A fast first response avoids contacting a second
    // service. Cancel every outstanding request once a usable answer wins.
    const worker = async delay => {
      if (delay) await wait(delay, undefined, { signal: stop }).catch(() => {});
      while (!stop.aborted && list.length && (!best || tried < 2) && tried < 9) {
        const index = list.findIndex(([key]) => !ranks.has(key));
        if (index < 0) break;
        const [task] = list.splice(index, 1);
        ranks.add(task[0]);
        try { await resolveOne(task); } finally { ranks.delete(task[0]); }
      }
    };
    try {
      await Promise.all(auto ? [worker(0), worker(1100)] : [worker(0)]);
      signal.throwIfAborted();
      if (best) return best;
      if (lowQuality) throw fail('可用音源未返回所选音质，试试自动音质或另一平台', 502);
      throw fail(auto ? '多个音源暂时无法播放这首歌，请换个平台或稍后重试' :
        entries.get(prefs.source).name + ' · ' + (reason || '无法播放') + '，可切回自动换源', 502);
    } finally {
      clearTimeout(finishSoon);
      controller.abort();
    }
  }
}

module.exports = { Online, preferences, attempts, fits };
