const { loadMarkup, webUrl } = require('../format');
const { publicSite } = require('./public-site');

const home = 'https://dongpian17.com/';
const classes = new Map([['all', '全部'], ['movie', '电影'], ['series', '剧集'], ['short_drama', '短剧'], ['anime', '动漫'], ['variety', '综艺']]);
const idPattern = /^av_[A-Za-z0-9_-]{8,512}$/;
const sources = new WeakMap();
function cacheFor(site) {
  let cache = sources.get(site);
  if (!cache || cache.api !== site.api || cache.expires < Date.now()) {
    cache = { api: site.api, origin: new URL(site.api).origin, expires: Date.now() + 15 * 60000, cards: new Map(), pages: new Map() };
    sources.set(site, cache);
  }
  return cache;
}
function allowed(site, url) {
  const initial = new URL(site.api);
  return url.origin === initial.origin || (initial.origin === new URL(home).origin && /^https:\/\/(?:www\.)?dongpian\d{1,3}\.com$/.test(url.origin));
}

function checkPage(site, state) {
  const here = new URL(state.url);
  if (!allowed(site, here)) throw new Error('懂片帝跳转的访问地址已变化，请检查站点设置');
  if (/访问线路|正在为您智能分配线路/.test(state.title)) return false;
  if (/额度已用完|额度不足|今日次数已用尽/.test(state.html.slice(0, 120000))) throw new Error('懂片帝当前播放额度已用完，请在站点恢复额度后重试');
  if (/影片信息暂时未准备好|该影片已下架/.test(state.html)) throw new Error('懂片帝的影片信息暂不可用，请刷新片单后再试');
  return true;
}

function card(item) {
  const join = list => Array.isArray(list) ? list.slice(0, 15).join(' / ') : list;
  return { vod_id: item.id, vod_name: item.title || item.normalized_title, vod_pic: item.poster_url || item.backdrop_url,
    vod_year: item.year, vod_area: item.area, vod_actor: join(item.actors), vod_director: join(item.directors),
    vod_remarks: item.episode_progress_text || item.remarks, vod_content: item.summary || item.description,
    type_name: join(item.genres) };
}

function remember(cache, items) {
  for (const item of items) {
    if (!item?.vod_name || !idPattern.test(item.vod_id)) continue;
    cache.cards.set(item.vod_id, item);
    if (cache.cards.size > 600) cache.cards.delete(cache.cards.keys().next().value);
  }
}

function homeCards(text) {
  const $ = loadMarkup(text), result = new Map();
  $('a.home-feed-card-link[href^="/player/"]').each((_, el) => {
    const link = $(el), id = link.attr('href').slice('/player/'.length);
    const title = link.find('.home-feed-card-title').text().trim();
    if (!idPattern.test(id) || !title) return;
    result.set(id, { vod_id: id, vod_name: title, vod_pic: link.find('img').attr('src'),
      vod_remarks: link.find('.home-feed-card-status').text().trim(), vod_year: link.find('.home-feed-card-meta').text().match(/\d{4}/)?.[0] });
  });
  return [...result.values()];
}

// The site assigns a visitor domain and handles its own guest session in Chromium.
// Only the GET catalogue responses used by that page are consumed here.
async function browse(site, cache, id, page, signal) {
  const key = id + ':' + page;
  // A single navigation often preloads other categories or intermediate pages. Consume each
  // preload only once so a later explicit refresh always reaches the site.
  const prefetched = cache.pages.get(key);
  cache.pages.delete(key);
  if (prefetched?.expires > Date.now()) return prefetched.data;
  const loaded = new Map();
  let openedAt = 0, changed = false, advanced = 0;
  const requested = classes.get(id);
  const response = await site.browser.run(cache.origin + '/', {
    timeout: 28000, signal,
    catalogResponse: {
      matches: url => allowed(site, url) && url.pathname === '/v1/browse/catalog',
      receive(url, data) {
        if (!Array.isArray(data?.cards)) return;
        const list = data.cards.filter(x => idPattern.test(x?.id)).map(card);
        remember(cache, list);
        const params = url.searchParams, meta = data.pagination || {};
        if (params.get('window') !== 'day' || Number(meta.limit) !== 20) return;
        const type = params.get('kind') || 'all';
        const n = Math.max(1, Number(meta.page) || 1);
        if (!classes.has(type) || !Number.isInteger(n) || n > 10) return;
        const pageKey = type + ':' + n;
        const result = {
          list, page: n, pagecount: Math.min(10, Math.max(n, Math.ceil((Number(meta.total) || 0) / 20))), total: meta.total,
        };
        loaded.set(pageKey, result);
        if (pageKey !== key) cache.pages.set(pageKey, { expires: Date.now() + 60000, data: result });
      },
    },
    async pageReady(state, evaluate) {
      if (!checkPage(site, state)) return false;
      if (!id) return state.html.includes('home-feed-card-link');
      if (loaded.has(key)) return true;
      if (!state.html.includes('catalog-browse-drawer')) {
        if (Date.now() - openedAt < 2000 || !state.html.includes('home-feed-card-link')) return false;
        if (await evaluate('(()=>{const b=document.querySelector(".home-browse-button");if(!b||b.disabled)return false;b.click();return true})()')) openedAt = Date.now();
        return false;
      }
      if (!changed) {
        changed = await evaluate('(()=>{const b=Array.from(document.querySelectorAll(".catalog-browse-filter-option")).find(x=>x.textContent.trim()===' + JSON.stringify(requested) + ');if(!b)return false;if(!b.classList.contains("is-active"))b.click();return true})()');
        return false;
      }
      if (page > 1 && advanced < page - 1 && loaded.has(id + ':' + (advanced + 1))) {
        const next = await evaluate('(()=>{const b=document.querySelector(".catalog-browse-content [data-pagination-state=ready]");if(!b)return false;b.click();return true})()');
        if (next) advanced++;
      }
      return loaded.has(key);
    },
  });
  const here = new URL(response.url || site.api);
  if (allowed(site, here)) cache.origin = here.origin;
  if (id) {
    const result = loaded.get(key);
    if (!result) throw new Error('懂片帝榜单尚未加载完成，请稍后刷新');
    return result;
  }
  const list = homeCards(response.text);
  if (!list.length) throw new Error('懂片帝暂未返回热门影片，请稍后刷新');
  remember(cache, list);
  return { list };
}

async function list(site, { id = '', keyword = '', page = 1 } = {}, signal) {
  if (!site.browser?.run) throw new Error('懂片帝需要站点浏览器，请安装 Edge 或 Chrome');
  if (id && !classes.has(id)) throw new Error('懂片帝分类无效');
  const cache = cacheFor(site);
  if (keyword) {
    // The site's composer spends tokens even in quick mode. Never trigger it during aggregate search.
    if (!cache.cards.size) await browse(site, cache, '', 1, signal);
    const term = String(keyword).toLowerCase().trim();
    const list = [...cache.cards.values()].filter(x => [x.vod_name, x.vod_actor, x.vod_director].join(' ').toLowerCase().includes(term));
    return { list, notice: '仅搜索已加载的懂片帝公开片单。浏览更多分类可扩大搜索范围，不消耗站内搜索额度。' };
  }
  page = Math.min(10, Math.max(1, Number.parseInt(page, 10) || 1));
  const data = await browse(site, cache, id, page, signal);
  return { ...data, class: Array.from(classes, ([type_id, type_name]) => ({ type_id, type_name })) };
}

async function detail(site, id, signal) {
  if (!idPattern.test(id)) throw new Error('懂片帝影片编号无效');
  const cache = cacheFor(site), groups = new Map();
  const address = webUrl('/player/' + id, cache.origin);
  let title = '', metadata, total = 0, count = 0, limit = 48, requested = 0, requestedAt = 0, firstGroup = 0;
  const result = await site.browser.run(address, {
    signal, timeout: 26000,
    catalogResponse: {
      matches: url => allowed(site, url) && (url.pathname === '/v1/catalog/' + id + '/episodes' || url.pathname === '/v1/catalog/' + id + '/detail'),
      receive(url, data) {
        if (!data) return;
        if (url.pathname.endsWith('/detail')) {
          if (data.title) metadata = card({ ...data, id });
          return;
        }
        if (!Array.isArray(data.episodes)) return;
        title = data.title;
        total = Number(data.episode_count) || 0;
        const pagination = data.episode_pagination || {};
        count = Math.min(2000, Number(data.available_episode_count || pagination.total_count) || data.episodes.length);
        limit = Math.max(1, Number(pagination.limit) || 48);
        const offset = Number(pagination.offset) || 0;
        if (offset < 0 || offset >= 2000) return;
        groups.set(offset, data.episodes.slice(0, limit).map((ep, n) => {
          const name = ep?.display_name || ep?.title || (ep?.number && '第' + ep.number + '集');
          return name ? { id: id + ':' + (offset + n), name: String(name) } : null;
        }).filter(Boolean));
        firstGroup ||= Date.now();
      },
    },
    async pageReady(state, evaluate) {
      if (!checkPage(site, state)) return false;
      const now = Date.now();
      if (!groups.size) return state.html.includes('data-directory-episode=') || !!state.video;
      if (groups.size * limit >= count || now - firstGroup > 13000) return true;
      if (!state.html.includes('movie-episode-range-tab')) return now - firstGroup > 2000;
      if (requested && !groups.has(requested)) return now - requestedAt > 3200;
      const offset = groups.size * limit;
      if (groups.has(offset)) return true;
      const clicked = await evaluate('(()=>{const b=Array.from(document.querySelectorAll("button.movie-episode-range-tab")).find(b=>Number.parseInt(b.textContent,10)===' + (offset + 1) + ');if(!b)return false;b.click();return true})()');
      if (clicked) { requested = offset; requestedAt = now; }
      return !clicked && now - firstGroup > 2000;
    },
  });
  const $ = loadMarkup(result.text);
  let episodes = Array.from(groups.keys()).sort((a, b) => a - b).flatMap(n => groups.get(n)).slice(0, 2000);
  if (groups.size < 2) {
    const directory = $('[data-directory-episode]').map((_, el) => $(el).attr('title') || $(el).text().trim()).get();
    if (directory.length >= episodes.length) episodes = directory.map((name, n) => ({ id: id + ':' + n, name }));
  }
  if (!episodes.length && $('video').length) episodes = [{ id: id + ':0', name: '正片' }];
  if (!episodes.length) throw new Error('懂片帝没有返回可用的选集，请刷新影片');
  const item = metadata || cache.cards.get(id);
  title ||= $('.movie-player-content-summary-title').first().text().trim() || item?.vod_name;
  if (!title) throw new Error('懂片帝暂未返回影片详情');
  const suffix = count > episodes.length ? ' · 已加载 ' + episodes.length + ' / ' + count + ' 集，可刷新重试' :
    total > episodes.length ? ' · 当前 ' + episodes.length + ' / ' + total + ' 集' : '';
  return { ...item, vod_id: id, vod_name: title, lines: [{ name: '懂片帝 · 自动选线' + suffix, episodes }] };
}

async function switchLine(evaluate, tried) {
  const next = await evaluate('(()=>{' +
    'if(!document.querySelector(".quick-line-directory")){document.querySelector("button[aria-label=切换播放线路]")?.click();return null}' +
    'const seen=' + JSON.stringify([...tried]) + ',buttons=Array.from(document.querySelectorAll(".quick-line-directory button.react-player-line-option"));' +
    'const title=b=>b.querySelector(".react-player-line-title")?.textContent.trim();' +
    'const active=buttons.find(b=>b.getAttribute("aria-pressed")==="true");' +
    'const b=buttons.find(x=>!x.disabled&&x.getAttribute("aria-pressed")==="false"&&x.getAttribute("aria-busy")!=="true"&&title(x)&&!seen.includes(title(x))&&!/专享|会员|付费|登录|VIP|海外/i.test(x.textContent));' +
    'if(!b)return null;b.click();return [active?title(active):"",title(b)]})()');
  if (!Array.isArray(next)) return false;
  next.forEach(name => tried.add(name));
  return true;
}

async function resolve(site, episode, signal) {
  const [id, index, extra] = String(episode.id).split(':');
  if (!idPattern.test(id) || !/^\d{1,4}$/.test(index) || extra != null) throw new Error('懂片帝选集编号无效');
  const address = webUrl('/player/' + id, cacheFor(site).origin);
  const tried = new Set();
  let clicked = false, previous = '', selectedAt = 0, changing = 0, failures = 0, groupAt = 0;
  const unavailable = () => new Error('懂片帝当前播放线路不可用，请稍后重试或更换片源');
  const result = await site.browser.run(address, {
    media: true, signal, timeout: 32000,
    async pageReady(state, evaluate) {
      if (!checkPage(site, state)) return false;
      if (new URL(state.url).pathname !== '/player/' + id) return false;
      if (changing) {
        if (Date.now() - changing > 3500) throw unavailable();
        const time = Date.now();
        if (await switchLine(evaluate, tried)) { changing = 0; selectedAt = time; }
        return false;
      }
      if (episode.name === '正片' && index === '0') return true;
      if (!state.html.includes('data-directory-episode=')) return false;
      const time = Date.now();
      const status = await evaluate('(()=>{const buttons=Array.from(document.querySelectorAll("button[data-directory-episode]")),label=b=>b.title||b.textContent.trim(),name=' + JSON.stringify(episode.name) + ',n=' + (Number(index) + 1) + ';' +
        'const b=buttons.find(x=>label(x)===name);' +
        'if(!b){const tab=Array.from(document.querySelectorAll("button.movie-episode-range-tab")).find(x=>{const [lo,hi]=x.textContent.trim().split("-").map(Number);return n>=lo&&n<=hi});' +
        'if(!tab)return "missing";if(tab.getAttribute("aria-selected")!=="true")tab.click();return "group"}' +
        'if(b.classList.contains("movie-button-primary"))return "selected";if(' + !clicked + ')b.click();return "switching"})()');
      if (status === 'group') groupAt ||= time;
      if (status === 'missing' || (status === 'group' && time - groupAt > 6000)) throw new Error('懂片帝选集已更新，请刷新后重新选择');
      if (status === 'switching' && !clicked) { clicked = true; previous = state.video; selectedAt = time; }
      return status === 'selected';
    },
    acceptMedia(state, candidate) {
      if (candidate.started < selectedAt || !state.video || state.video === previous) return false;
      return state.video === candidate.url || (/^blob:/.test(state.video) && /mpegurl|m3u8/i.test(candidate.mime + candidate.url));
    },
    async confirmMedia(result, state) {
      try {
        await require('../playback').sniffType(result.url, result.header, signal);
        return true;
      } catch (error) {
        signal?.throwIfAborted();
        if (++failures > 2) throw unavailable();
        previous = state.video;
        changing = Date.now();
        return false;
      }
    },
  });
  return { ...result, inheritHeaders: false };
}

module.exports = publicSite('PianDi', 'piandi', home, { list, detail, resolve });
