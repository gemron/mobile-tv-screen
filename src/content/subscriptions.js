const { createHash } = require('node:crypto');
const { webUrl } = require('./format');

const kinds = ['vod', 'live'];
const limit = 30;
const maxBackup = 16 * 1024 * 1024;
const idFor = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
const invalid = message => Object.assign(new Error(message), { status: 400 });

function checkKind(kind) {
  if (!kinds.includes(kind)) throw invalid('请选择点播或直播订阅');
  return kind;
}

// Keep the original base URL and array order. Relative links and saved channel IDs depend on them.
function part(document, kind) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) return null;
  const { lives, live, ...vod } = document;
  const lists = lives || live;
  const repository = Array.isArray(document.urls) && document.urls.length;
  if (kind === 'live') {
    if (Array.isArray(lists) && lists.length) return { lives: lists, ...(repository && { urls: document.urls }) };
    return repository && !document.sites?.length ? { urls: document.urls } : null;
  }
  return (Array.isArray(vod.sites) && vod.sites.length) || repository ? vod : null;
}

function readSubscriptions(stored) {
  let original = stored.sources;
  if (stored.version === 1 && stored.url && stored.document) {
    original = [{ id: idFor(stored.url), url: stored.url, baseUrl: stored.url, name: new URL(stored.url).hostname,
      document: stored.document, importedAt: stored.importedAt }];
  }
  if (![1, 2, 3].includes(stored.version) || !Array.isArray(original)) throw invalid('订阅文件格式无效');
  const result = {};
  for (const kind of kinds) {
    const live = kind === 'live';
    const items = live && stored.version === 3 ? stored.liveSubscriptions : original;
    const sources = [];
    for (const item of items.slice(0, limit)) {
      const document = part(item?.document, kind);
      if (item?.id && item.url && document) sources.push({ ...item, document });
    }
    const id = live && stored.version === 3 ? stored.liveId : stored.activeId;
    result[kind] = { sources, selected: sources.find(item => item.id === id) || sources[0] };
  }
  return result;
}

function backup(kind, sources, activeId) {
  checkKind(kind);
  if (!sources.length) throw invalid('暂无可导出的订阅');
  const value = { format: 'MobileTV-subscriptions', version: 1, kind, activeId, sources };
  if (Buffer.byteLength(JSON.stringify(value)) > maxBackup) throw invalid('订阅备份超过 16 MiB，请先精简订阅');
  return value;
}

function merge(kind, current, incoming, activeId) {
  checkKind(kind);
  if (!Array.isArray(incoming) || !incoming.length || incoming.length > limit) throw invalid('每类支持 1–30 个订阅');
  const sources = current.slice();
  const seen = new Set();
  let selected;
  for (const item of incoming) {
    const document = part(item?.document, kind);
    if (!document) throw invalid(kind === 'live' ? '没有直播列表，请检查地址或在点播页导入' : '没有点播站点，请检查地址或在直播页导入');
    const url = webUrl(item.url), baseUrl = webUrl(item.baseUrl || url);
    const index = sources.findIndex(source => source.url === url);
    const id = sources[index]?.id || idFor(url);
    if (seen.has(id)) throw invalid('备份包含重复订阅地址');
    seen.add(id);
    const name = String(item.name || '').trim().slice(0, 80) || sources[index]?.name || new URL(url).hostname;
    const source = { id, url, baseUrl, name, document, importedAt: Number(item.importedAt) || Date.now() };
    if (index < 0) sources.push(source);
    else sources[index] = source;
    if (item.id === activeId) selected = source;
  }
  if (sources.length > limit) throw invalid('每类最多保存 30 个地址，请先移除不用的地址');
  if (!selected) throw invalid('备份中找不到所选订阅');
  return { sources, selected };
}

function restore(kind, current, file) {
  if (file?.format !== 'MobileTV-subscriptions' || file.version !== 1 || !file.activeId) throw invalid('请导入 MobileTV 订阅备份 JSON 文件');
  if (file.kind !== checkKind(kind)) throw invalid(kind === 'live' ? '请在影视片库导入点播备份' : '请在直播电视导入直播备份');
  if (Buffer.byteLength(JSON.stringify(file)) > maxBackup) throw invalid('订阅备份超过 16 MiB');
  const ids = new Set();
  for (const item of Array.isArray(file.sources) ? file.sources : []) {
    if (typeof item?.url !== 'string' || typeof item.id !== 'string' || !item.id || ids.has(item.id)) throw invalid('订阅地址或标识无效');
    ids.add(item.id);
    // Never use IDs from another installation as local identities. merge() matches by URL.
    const entries = kind === 'live' ? (item.document?.lives || item.document?.live) : item.document?.sites;
    if (entries != null && (!Array.isArray(entries) || entries.some(entry => !entry || typeof entry !== 'object' || Array.isArray(entry)))) {
      throw invalid('订阅备份中的配置无效');
    }
  }
  return merge(kind, current, file.sources, file.activeId);
}

module.exports = { kinds, idFor, checkKind, part, readSubscriptions, backup, merge, restore };
