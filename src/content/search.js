const catalog = require('./catalog');
const { cleanMessage, sourceError, traceRedirects } = require('../services/upstreamError');
const {compileQuery,rankResults}=require('./search-match');

function canSearch(site) {
  if (!site.supported || site.searchable === false) return false;
  if (/^(sports-|discovery-|yueting)/.test(site.adapter || '')) return false;
  if (/^cloud-/.test(site.adapter || '')) return !['cloud-MyDrive', 'cloud-Push'].includes(site.adapter);
  return !['huya', 'douyu', 'alllive', 'xiaobei', 'extra-Kanqiu', 'extra-Music', 'extra-XPath', 'extra-YGP', 'extra-SixV'].includes(site.adapter);
}

async function searchSources(sites, keyword, { signal, onProgress, scope, query = catalog.category, timeout = 15000, siteTimeout = 6000, concurrency = 6, isCurrent = () => true } = {}) {
  keyword = String(keyword || '').trim().slice(0, 200);
  if (!keyword) throw Object.assign(new Error('请输入片名'), { status: 400 });
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(timeout), combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const sources = sites.filter(site => canSearch(site) && (scope !== 'api' || (!site.adapter && [0, 1, 4].includes(site.type))));
  const errors = [], seen = new Set(), compiled = compileQuery(keyword), sourceOrder = new Map(sources.map((site, index) => [site.key, index])); let results = [];
  let cursor = 0, completed = 0;
  const snapshot = done => ({
    list: results.slice(), errors: errors.slice(), keyword, completed, sources: sources.length, done,
    timedOut: deadline.aborted, page: 1, pageCount: 1,
    notice: `${done ? '搜索完成' : '正在搜索'} · ${results.length} 个结果 · ${completed}/${sources.length} 个片源${deadline.aborted ? '（部分站点超时，可单独重试）' : ''}`,
  });
  const emit = done => { if (!signal?.aborted && isCurrent()) onProgress?.(snapshot(done)); };
  emit(false);
  function boundRanked(list) {
    const ranked = rankResults(list, compiled, sourceOrder);
    if (ranked.length <= 300) return ranked;
    // Always retain the top-1 match from every responding source before filling the remaining budget.
    const kept = [], seenSites = new Set(), seenKeys = new Set();
    for (const item of ranked) {
      if (!seenSites.has(item.siteKey)) { seenSites.add(item.siteKey); seenKeys.add(item.siteKey + '\0' + item.id); kept.push(item); }
    }
    for (const item of ranked) {
      if (kept.length >= 300) break;
      const key = item.siteKey + '\0' + item.id;
      if (!seenKeys.has(key)) { seenKeys.add(key); kept.push(item); }
    }
    return rankResults(kept, compiled, sourceOrder);
  }
  async function worker() {
    while (cursor < sources.length && !combined.aborted && isCurrent()) {
      const site = sources[cursor++];
      const siteSignal = AbortSignal.any([combined, AbortSignal.timeout(siteTimeout)]);
      try {
        const data = await traceRedirects(() => query(site, { keyword, page: 1 }, siteSignal));
        if (combined.aborted || !isCurrent()) return;
        for (const item of data.list.slice(0, 20)) {
          const key = site.key + '\0' + item.id;
          if (!item.id || item.folder || seen.has(key)) continue;
          seen.add(key);
          // Search cards need metadata, not complete playlists or signed URLs.
          const { id, title, picture, remarks, year, area, category, searchTitle, actor } = item;
          const card = { id, title, picture, remarks, year, area, category, actor, ...(searchTitle ? { searchTitle } : {}) };
          results.push({ ...card, siteKey: site.key, sourceName: site.name });
        }
        results = boundRanked(results);
      } catch (error) {
        if (!signal?.aborted && isCurrent()) {
          const failure = siteSignal.aborted && !error.domain ? siteSignal.reason : error;
          errors.push({ siteKey: site.key, name: cleanMessage(site.name || site.key), ...sourceError(failure, site.api) });
        }
      } finally { completed++; emit(false); }
    }
  }
  const workers = Math.min(Math.max(1, Number(concurrency) || 6), Math.max(1, sources.length));
  await Promise.all(Array.from({ length: workers }, () => worker()));
  signal?.throwIfAborted();
  if (!isCurrent()) throw Object.assign(new Error('配置已切换，本次搜索已取消'), { status: 409 });
  emit(true);
  return snapshot(true);
}

module.exports = { canSearch, searchSources };
