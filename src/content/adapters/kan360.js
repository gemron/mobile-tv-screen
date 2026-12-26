const { resource } = require('../http');
const { json, webUrl } = require('../format');

const origin = 'https://api.web.360kan.com';
const names = { qiyi: '爱奇艺', qq: '腾讯视频', youku: '优酷', imgo: '芒果 TV', bilibili1: '哔哩哔哩',
  bilibili: '哔哩哔哩', sohu: '搜狐视频', pptv: 'PPTV', m1905: '1905 电影网', leshi: '乐视视频' };
const official = /(?:^|\.)(?:iqiyi\.com|v\.qq\.com|youku\.com|mgtv\.com|bilibili\.com|tv\.sohu\.com|pptv\.com|1905\.com|le\.com)$/i;
const valid = id => /^[a-zA-Z0-9_=-]{1,100}$/.test(id || '');
const text = input => Array.isArray(input) ? input.join(' / ') : String(input || '');

async function search(site, keyword, page, signal) {
  const standard = new URL(site.api).origin === origin;
  const url = new URL('/index', standard ? 'https://api.so.360kan.com' : site.api);
  const term = String(keyword).trim().slice(0, 120);
  url.search = new URLSearchParams({ force_v: '1', kw: term, from: '', pageno: page, v_ap: '1', tab: 'all' });
  const headers = standard ? { 'user-agent': site.headers['user-agent'], referer: 'https://so.360kan.com/?kw=' + encodeURIComponent(term) } : site.headers;
  const result = json((await resource(url.href, { headers, signal, timeout: 8500 })).text);
  const data = (result.data || result).longData;
  const rows = new Map();
  for (const item of (Array.isArray(data?.rows) ? data.rows : [])) {
    const name = item.titleTxt || item.title;
    if (!name || !/^[1-4]$/.test(String(item.cat_id)) || !valid(item.en_id)) continue;
    const key = item.cat_id + ':' + item.en_id;
    rows.set(key, { vod_id: key, vod_name: name, vod_pic: item.cover, vod_remarks: text(item.cat_name || item.tag),
      vod_area: text(item.area), vod_year: text(item.year), vod_content: item.description });
  }
  return { list: [...rows.values()], page, pagecount: page, total: rows.size };
}

function entries(group, rows, variety) {
  const episodes = new Map();
  for (const row of rows.slice(0, 2000)) {
    const link = row?.url || row?.default_url || row?.playlink;
    if (!link) continue;
    let address;
    try { address = new URL(webUrl(link, 'https://www.360kan.com/')); } catch { continue; }
    const isOfficial = official.test(address.hostname) && !address.port;
    if (isOfficial) address.protocol = 'https:';
    const label = variety ? [row.period, row.name].filter(Boolean).join(' · ') : row.name;
    const number = Number(row.playlink_num);
    const name = label || (number ? '第 ' + number + ' 集' : rows.length === 1 ? '正片' : '第 ' + (episodes.size + 1) + ' 集');
    if (!episodes.has(address.href)) episodes.set(address.href, {
      id: address.href, name: name + (String(row.is_vip) === '1' ? ' · 会员' : ''),
      ...(isOfficial ? { officialPage: true } : {}),
    });
  }
  return { name: names[group] || group, episodes: [...episodes.values()] };
}

async function detail(site, id, signal, get) {
  const [cat, key, extra] = String(id).split(':');
  if (!/^[1-4]$/.test(cat) || !valid(key) || extra !== undefined) throw new Error('360 影片编号无效');
  const request = (params, sig) => get(site, '/v1/detail?' + new URLSearchParams({ cat, id: key, ...params }), sig);
  const data = (await request({}, signal)).data;
  if (!data) throw new Error('360 没有返回影片详情');
  const groups = new Map(), defaults = data.playlinksdetail || {};
  const add = (group, value) => {
    if (!valid(group) || !value) return;
    const rows = (Array.isArray(value) ? value : [value]).filter(Boolean);
    if (rows.length) groups.set(group, rows);
  };
  for (const [name, rows] of Object.entries(data.allepidetail || {})) add(name, rows);
  // Variety shows expose one flat array of recent editions under the default broadcaster.
  if (Array.isArray(data.defaultepisode)) {
    add(data.playlink_sites?.[0] || Object.keys(defaults)[0] || 'default', data.defaultepisode);
  } else {
    for (const [name, rows] of Object.entries(data.defaultepisode || {})) if (!groups.has(name)) add(name, rows);
  }
  for (const [name, row] of Object.entries(defaults)) if (!groups.has(name)) add(name, row);

  // The initial response for a long series only contains the first and last episode ranges.
  if (cat === '2' || cat === '4') {
    const jobs = [];
    for (const [name, total] of Object.entries(data.allupinfo || {}).slice(0, 6)) {
      if (!valid(name) || !Number.isSafeInteger(Number(total))) continue;
      const end = Math.min(Number(total), 2000);
      if (end > (groups.get(name)?.length || 0)) jobs.push({ site: name, start: '1', end });
    }
    if (jobs.length) {
      const timeout = AbortSignal.timeout(7500);
      const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const worker = async () => {
        while (jobs.length && !deadline.aborted) {
          const job = jobs.shift();
          try {
            const expanded = (await request(job, deadline)).data?.allepidetail?.[job.site];
            if (Array.isArray(expanded) && expanded.length > (groups.get(job.site)?.length || 0)) add(job.site, expanded);
          } catch { signal?.throwIfAborted(); } // Keep the published ranges if a supplemental request fails.
        }
      };
      await Promise.all([worker(), worker()]);
      signal?.throwIfAborted();
    }
  }
  const lines = [];
  for (const [name, rows] of groups) {
    const line = entries(name, rows, cat === '3');
    if (!line.episodes.length) continue;
    const count = Number(data.allupinfo?.[name]) || 0;
    if (count > line.episodes.length) line.name += ' · ' + (cat === '3' ? '最近 ' : '已加载 ') + line.episodes.length + ' / ' + count + (cat === '3' ? ' 期' : ' 集');
    lines.push(line);
  }
  if (!lines.length) throw new Error('360 此影片暂无可用正版站点链接');
  return { vod_id: id, vod_name: data.title, vod_pic: data.cdncover || data.cover, vod_content: data.description,
    vod_area: text(data.area), vod_actor: text(data.actor), vod_director: text(data.director),
    type_name: text(data.moviecategory), vod_year: text(data.pubdate).slice(0, 4), lines };
}
module.exports = { search, detail };
