const { resource } = require('../http');
const { loadMarkup, webUrl } = require('../format');
const { scriptObject } = require('../html-sites');
const { publicSite } = require('./public-site');

const categories = new Map([['ai-drama', 'AI 剧'], ['real-drama', '真人剧'], ['comic-drama', '漫剧']]);
const validId = id => /^\d{1,24}$/.test(id);
const videoId = /^[a-zA-Z0-9_-]{1,160}$/;

async function pageData(site, path, signal) {
  const { text } = await resource(webUrl(path, site.api), { headers: site.headers, signal, limit: 5 * 1024 * 1024 });
  const router = scriptObject(text, /_ROUTER_DATA\s*=/);
  if (!router?.loaderData) throw new Error('红果网页暂未返回短剧数据，请稍后刷新');
  return Object.values(router.loaderData).find(x => x?.homeSections || x?.seriesDetail || x?.recommendList) || {};
}

function video(item) {
  return { vod_id: String(item.series_id), vod_name: item.series_name || item.series_title, vod_pic: item.series_cover,
    vod_content: item.series_intro, vod_remarks: item.episode_right_text || (item.episode_cnt ? '全' + item.episode_cnt + '集' : ''),
    vod_actor: item.celebrities?.map(c => c?.nickname || c?.name).filter(Boolean).join(' / '),
    type_name: item.tags?.filter(x => typeof x === 'string').slice(0, 4).join(' · ') };
}

async function search(site, keyword, signal) {
  if (!site.browser?.run) throw new Error('红果搜索需要站点浏览器，请安装 Edge 或 Chrome');
  const term = String(keyword).trim().slice(0, 120);
  if (!term || /^\.+$/.test(term)) return { list: [] };
  // Search is rendered after page load. Only collect links to series, excluding actor and app links.
  const address = webUrl('/search/' + encodeURIComponent(term), site.api);
  const result = await site.browser.run(address, { signal, timeout: 16000 });
  const $ = loadMarkup(result.text), list = new Map();
  $('article a[href*="series_id"]').each((_, el) => {
    const a = $(el), card = a.closest('article'), img = card.find('img').first();
    const id = /[?&]series_id=(\d{1,24})(?:&|$)/.exec(a.attr('href'))?.[1];
    const title = img.attr('alt') || a.text().trim();
    if (!id || !title || list.has(id)) return;
    list.set(id, { vod_id: id, vod_name: title, vod_pic: img.attr('src') || img.attr('data-src'),
      vod_remarks: card.find('p').first().text(), vod_content: card.find('p').eq(1).text() });
  });
  if (!list.size && !/暂无|未搜到|没有找到|无相关|未找到/.test($('main').text())) throw new Error('红果搜索结果未能加载，请稍后重试');
  return { list: [...list.values()] };
}

async function list(site, { id = '', keyword = '', page = 1 } = {}, signal) {
  if (keyword) return search(site, keyword, signal);
  if (id && !categories.has(id)) throw new Error('红果短剧分类无效');
  page = Math.min(10000, Math.max(1, Number.parseInt(page, 10) || 1));
  const data = await pageData(site, id ? '/category/' + id + '?page=' + page : '/', signal);
  const cards = id ? data.recommendList : data.homeSections?.flatMap(section => section.video_list || []);
  if (!Array.isArray(cards) || (!cards.length && page === 1)) throw new Error('红果短剧片单暂不可用，请稍后刷新');
  const items = new Map();
  for (const item of cards) {
    if (validId(item?.series_id) && (item.series_name || item.series_title)) items.set(item.series_id, video(item));
  }
  const pagination = data.pagination;
  return { class: Array.from(categories, ([type_id, type_name]) => ({ type_id, type_name })),
    list: [...items.values()], page: pagination?.pageNum || page, pagecount: pagination?.totalPages || page,
    total: pagination?.total || items.size, notice: '红果短剧 · 选集和画质以网页版实际开放范围为准' };
}

async function detail(site, id, signal) {
  if (!validId(id)) throw new Error('红果短剧编号无效');
  // The player publishes the currently accessible subset. A detail page can have a shorter teaser list.
  const data = await pageData(site, '/player/' + id, signal);
  const item = data.seriesDetail;
  if (!item || String(item.series_id) !== String(id)) throw new Error('红果未找到这部短剧，请刷新片库');
  const videos = Array.isArray(item.vid_list) ? item.vid_list : [];
  const count = Math.min(videos.length, Math.max(0, Number(item.accessible_episode_cnt ?? videos.length) || 0), 2000);
  const episodes = [];
  for (let n = 0; n < count; n++) {
    const vid = videos[n];
    if (typeof vid === 'string' && videoId.test(vid)) episodes.push({ name: '第' + (n + 1) + '集', id: String(id) + '/' + vid });
  }
  if (!episodes.length) throw new Error('这部短剧暂未在红果网页开放播放，请前往官方客户端查看');
  const total = Number(item.episode_cnt) || episodes.length;
  const label = episodes.length < total ? ' · 网页开放 ' + episodes.length + ' / ' + total + ' 集' : '';
  return { ...video(item), lines: [{ name: '红果短剧' + label, episodes }] };
}

async function resolve(site, episode, signal) {
  if (!/^\d{1,24}\/[a-zA-Z0-9_-]{1,160}$/.test(episode.id)) throw new Error('红果选集编号无效');
  if (!site.browser?.run) throw new Error('红果播放需要站点浏览器，请安装 Edge 或 Chrome');
  const address = webUrl('/player/' + episode.id, site.api);
  const result = await site.browser.run(address, {
    media: true, signal, timeout: 20000,
    acceptMedia(state, candidate) {
      // Ignore preloads for adjacent episodes and redirects to the default episode.
      if (!state?.video || candidate.url !== state.video) return false;
      if (new URL(state.url).pathname !== new URL(address).pathname ||
        (/第\s*\d+\s*集/.test(state.title) && !state.title.replace(/\s/g, '').includes(episode.name))) {
        throw new Error('红果网页当前未开放所选集数，请刷新选集后重试');
      }
      return true;
    },
  });
  return { ...result, inheritHeaders: false };
}

module.exports = publicSite('AiDj', 'hongguo', 'https://hongguoduanju.com/', { list, detail, resolve });
