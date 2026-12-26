const { resource } = require('../http');
const { loadMarkup, webUrl } = require('../format');
const { scriptObject } = require('../html-sites');
const { publicSite } = require('./public-site');

const clean = value => String(value || '').replace(/@[^@\n]{1,64}@/g, '').replace(/\s+/g, ' ').trim();
const detailPath = /^\/hanxiaoquan\/\d+\.html$/;
const episodePath = /^\/play\/\d+-\d+-\d+\.html$/;
function localPath(href, base, pattern) {
  try {
    const url = new URL(href, base);
    if (url.origin === new URL(base).origin && pattern.test(url.pathname)) return url.pathname;
  } catch {}
  return '';
}
function picture(root) {
  const img = root.find('img').first();
  return img.attr('data-src') || img.attr('data-original') || img.attr('src');
}

function parseList(text, base, page) {
  const $ = loadMarkup(text);
  const categories = new Map(), items = new Map();
  let pagecount = page;
  $('a[href]').each((_, el) => {
    const link = $(el), path = link.attr('href');
    const m = /^\/hxq\/(\d+)(?:-(\d+))?\.html$/.exec(path);
    if (m && !m[2] && !categories.has(m[1]) && clean(link.text())) {
      categories.set(m[1], { type_id: m[1], type_name: clean(link.text()) });
    }
    const next = m?.[2] || /[?&]page=(\d+)/.exec(path)?.[1];
    if (next) pagecount = Math.max(pagecount, Number(next));
  });
  $('.module-item,.module-card-item,.module-search-item,.search-list li').each((_, el) => {
    const card = $(el), link = card.find('a[href*="/hanxiaoquan/"]').first();
    const id = localPath(link.attr('href'), base, detailPath);
    const name = clean(link.attr('title') || card.find('.video-name a,.module-item-title,h3').first().text() || card.find('img').attr('alt'));
    if (!id || !name || items.has(id)) return;
    items.set(id, { vod_id: id, vod_name: name, vod_pic: picture(card),
      vod_remarks: clean(card.find('.module-item-text,.module-item-note,.module-item-caption').first().text()),
      vod_actor: card.find('.video-tag a').map((_, a) => clean($(a).text())).get().join(' / ') });
  });
  return { class: [...categories.values()], list: [...items.values()], page, pagecount };
}

async function list(site, { id = '', keyword = '', page = 1 } = {}, signal) {
  if (id && !/^\d{1,5}$/.test(id)) throw new Error('韩迷分类编号无效');
  page = Math.min(10000, Math.max(1, Number.parseInt(page, 10) || 1));
  const url = new URL(id ? '/hxq/' + id + (page > 1 ? '-' + page : '') + '.html' : '/', site.api);
  if (keyword) {
    url.pathname = '/search.php';
    url.searchParams.set('searchword', String(keyword).slice(0, 150));
    if (page > 1) url.searchParams.set('page', page);
  }
  let response;
  if (keyword && site.browser?.readOpenedPage) response = await site.browser.readOpenedPage(url.href, signal);
  response ||= await resource(url.href, { headers: site.headers, signal });
  if (/正在验证浏览器|请启用 JavaScript 后重新搜索/.test(response.text.slice(0, 1500))) {
    throw Object.assign(new Error('韩迷搜索需要先在浏览器中完成验证。首页和分类仍可浏览。'),
      { status: 428, code: 'SOURCE_VERIFY_REQUIRED', verifyUrl: url.href });
  }
  const result = parseList(response.text, site.api, page);
  if (!keyword && page === 1 && !result.list.length) throw new Error('韩迷没有返回影片列表，请稍后刷新');
  return result;
}

async function detail(site, id, signal) {
  if (!detailPath.test(id)) throw new Error('韩迷影片编号无效');
  const { text } = await resource(webUrl(id, site.api), { headers: site.headers, signal });
  const $ = loadMarkup(text), lines = [], labels = new Map(), fields = {};
  $('.nav-tabs a[href^="#"]').each((_, a) => labels.set($(a).attr('href').slice(1), clean($(a).text())));
  $('.tab-pane').each((_, el) => {
    const pane = $(el), episodes = [];
    pane.find('a[href]').each((_, a) => {
      const link = $(a), id = localPath(link.attr('href'), site.api, episodePath);
      if (id) episodes.push({ id, name: clean(link.text() || link.attr('title')) || '第' + (episodes.length + 1) + '集' });
    });
    if (episodes.length) lines.push({ name: labels.get(el.attribs.id) || '线路 ' + (lines.length + 1), episodes });
  });
  if (!lines.length) throw new Error('韩迷暂未提供可用选集');
  $('.video-info-items').each((_, el) => {
    const key = clean($(el).find('.video-info-itemtitle').text()).replace(/[：:]/g, '');
    const value = $(el).find('.video-info-item');
    fields[key] = value.find('a').map((_, a) => clean($(a).text())).get().join(' / ') || clean(value.text());
  });
  return { vod_id: id, vod_name: clean($('h1').first().text()), vod_pic: picture($('.module-info-poster,.video-cover,.module-item-pic').first()) || picture($('body')),
    vod_actor: fields['主演'], vod_director: fields['导演'], vod_year: fields['上映']?.match(/\d{4}/)?.[0],
    vod_content: clean($('.video-info-content,.module-info-content').first().text()), lines };
}

async function resolve(site, episode, signal) {
  if (!episodePath.test(episode.id)) throw new Error('韩迷选集编号无效');
  const address = webUrl(episode.id, site.api);
  const { text } = await resource(address, { headers: site.headers, signal });
  // Only the current URL is playable. The next episode may be prefetched on the same page.
  const now = /\b(?:var\s+)?now\s*=\s*["']([^"'\r\n]{1,8192})["']/.exec(text)?.[1];
  const url = now?.replace(/\\\//g, '/') || scriptObject(text, /player_aaaa\s*=/)?.url;
  if (url && /\.(?:m3u8|mp4|flv)(?:[?#]|$)/i.test(url)) {
    return { url: webUrl(url, address), parse: 0, inheritHeaders: false, header: { referer: address, 'user-agent': site.headers['user-agent'] } };
  }
  if (site.browser?.run) return site.browser.run(address, { media: true, signal });
  throw new Error('韩迷未返回当前集的媒体地址，请切换播放线路');
}

module.exports = publicSite('Hanquan', 'hanquan', 'https://www.jennyhow.com/', { list, detail, resolve });
