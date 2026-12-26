const { websiteResource } = require('../website-resource');
const { loadMarkup, webUrl } = require('../format');
const { publicSite } = require('./public-site');

const home = 'https://gugu.fan/';
const classes = [{ type_id: 'anime', type_name: '番剧索引' }, { type_id: 'schedule', type_name: '新番时刻表' }];
const source = publicSite('Gugu', 'gugu', home, { list, detail, resolve });

function describe(raw, base) {
  if (raw.api !== 'csp_AppGet' || !/^https?:\/\/(?:www\.)?(?:gugu3\.com|gugu\.fan)\/?$/i.test(raw.ext?.url || '')) return null;
  // The former AppGet endpoint now publishes a migration notice. Keep app tokens on their original host.
  return source.describe({ api: 'csp_Gugu' }, base);
}

async function page(site, path, signal) {
  const response = await websiteResource(site, path, { signal, timeout: 7000 });
  return loadMarkup(response.text);
}

async function list(site, { id = '', keyword = '', page: current = 1 } = {}, signal) {
  if (id && !classes.some(c => c.type_id === id)) throw new Error('咕咕番分类无效');
  current = Math.min(10000, Math.max(1, Number.parseInt(current, 10) || 1));
  const url = new URL(keyword ? '/search' : '/' + id, site.api);
  if (keyword) url.searchParams.set('q', String(keyword).slice(0, 120));
  if (current > 1) url.searchParams.set('page', current);
  const $ = await page(site, url.href, signal), items = new Map();
  $('a.weekly-poster-link,a.home-rank-row,a.catalog-poster,a.schedule-poster').each((_, el) => {
    const link = $(el), key = /^\/anime\/(\d{1,15})$/.exec(link.attr('href'))?.[1];
    const title = (link.attr('aria-label') || link.find('.home-rank-title').text() || link.find('img').attr('alt') || '')
      .replace(/^查看\s+/, '').replace(/封面$/, '').trim();
    if (!key || !title || items.has(key)) return;
    const style = link.find('.card-art').attr('style') || '';
    const picture = link.find('img').attr('src') || /url\(["']?(https?:\/\/[^)"']+)/i.exec(style)?.[1];
    const remarks = link.closest('article,li').find('.card-bottom,.search-result-meta,.catalog-update,.home-rank-meta').first().text().trim();
    items.set(key, { vod_id: key, vod_name: title, vod_pic: picture, vod_remarks: remarks });
  });
  let pagecount = current;
  $('a[href*="page="]').each((_, el) => {
    const n = /[?&]page=(\d{1,5})(?:&|$)/.exec(el.attribs.href)?.[1];
    if (n) pagecount = Math.max(pagecount, Number(n));
  });
  if (!items.size && !keyword && current === 1) throw new Error('咕咕番目录暂未加载，请稍后刷新');
  return { class: classes, list: [...items.values()], page: current, pagecount, notice: '咕咕番已迁移至新站，部分内容需在站点浏览器登录后播放。' };
}

async function detail(site, id, signal) {
  if (!/^\d{1,15}$/.test(id)) throw new Error('咕咕番影片编号无效');
  const path = '/watch/' + id;
  const $ = await page(site, path, signal), episodes = [];
  $('a.watch-episode[href]').each((_, el) => {
    const link = $(el), target = link.attr('href');
    if (target !== path && !(target.startsWith(path + '?') && /^\?episode=\d{1,18}$/.test(target.slice(path.length)))) return;
    episodes.push({ id: target, name: (link.attr('aria-label') || link.text()).replace(/^播放/, '').trim() });
  });
  if (!episodes.length) throw new Error('咕咕番暂未发布本片选集');
  return { vod_id: id, vod_name: $('h1 > span').first().text().trim() || $('h1').first().text().trim(),
    vod_content: $('meta[name="description"]').attr('content')?.replace(/^.*?剧情简介：/, ''),
    vod_pic: $('meta[property="og:image"]').attr('content') || $('video[poster]').attr('poster'),
    lines: [{ name: '咕咕番', episodes }] };
}

async function resolve(site, episode, signal) {
  if (!/^\/watch\/\d{1,15}(?:\?episode=\d{1,18})?$/.test(episode.id)) throw new Error('咕咕番选集编号无效');
  if (!site.browser?.run) throw new Error('咕咕番需要站点浏览器，请安装 Edge 或 Chrome');
  const url = webUrl(episode.id, site.api);
  const result = await site.browser.run(url, {
    signal, media: true, timeout: 22000,
    async pageReady(state, evaluate) {
      if (await evaluate('/请登录后继续播放|登录后开启这段故事|登录播放/.test(document.body.innerText)')) {
        throw Object.assign(new Error('咕咕番要求先登录，请打开验证页面，登录后重试'), {
          status: 428, code: 'SOURCE_VERIFY_REQUIRED', verifyUrl: url,
        });
      }
      return new URL(state.url).origin === new URL(url).origin && state.html.includes('<video');
    },
    acceptMedia(state, candidate) {
      return state.video === candidate.url || (/^blob:/.test(state.video) && /mpegurl|m3u8/i.test(candidate.mime + candidate.url));
    },
  });
  return { ...result, inheritHeaders: false };
}

module.exports = { describe, list, detail, resolve };
