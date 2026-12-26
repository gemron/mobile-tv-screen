const { resource } = require('../http');
const { webUrl } = require('../format');
const { publicSite } = require('./public-site');

const home = 'https://www.wasu.cn/';
const categories = new Map([['961', '电影'], ['962', '电视剧'], ['963', '少儿'], ['965', '栏目'], ['966', '新闻']]);
const types = { 3: 'movie', 4: 'teleplay', 5: 'column', 6: 'column' };
const siteId = '1000101';
const pageSize = 30;
const validNumber = value => /^\d{1,18}$/.test(value);
const free = vod => Number(vod.fee) === 0 && vod.fee != null;
const available = item => Number(item.isDrm || 0) === 0 && (item.vodList?.some(free) || (!item.vodList?.length && Number(item.packageType) === -1));

async function request(site, kind, params, signal) {
  // The web catalogue is public. A custom source always stays on its configured origin.
  const search = kind === 'search';
  const base = new URL(site.api).origin === new URL(home).origin
    ? search ? 'https://ups.5g.wasu.tv' : 'https://mcspapp.5g.wasu.tv' : site.api;
  const url = new URL(search ? '/rmp-user-suggest/1000101/hzhs/searchServlet' : '/bvradio_app/hzhs/newsServlet', base);
  url.search = new URLSearchParams({ ...params, siteId });
  const headers = { 'user-agent': site.headers['user-agent'], referer: site.api };
  const { text } = await resource(url.href, { headers, signal, limit: 6 * 1024 * 1024 });
  const result = JSON.parse(text);
  if (Number(result.code) !== 200 || !result.data) throw new Error('华数暂未返回节目数据，请稍后重试');
  return result.data;
}

function video(item) {
  const labels = [item.episodeDesc || item.subTitle, !available(item) && '会员内容'].filter(Boolean);
  return { vod_id: item.nodeId + ':' + item.newsId, vod_name: item.title, vod_pic: item.pPic || item.hPic,
    vod_actor: item.actor, vod_director: item.director, vod_year: item.yearTag, vod_area: item.countryTag,
    type_name: item.nodeName || item.newsTypeStr, vod_content: item.newsAbstract || item.content,
    vod_remarks: labels.join(' · ') };
}

async function list(site, { id = '', keyword = '', page = 1 } = {}, signal) {
  if (id && !categories.has(String(id))) throw new Error('华数分类编号无效');
  page = Math.min(10000, Math.max(1, Number.parseInt(page, 10) || 1));
  const params = keyword
    ? { functionName: 'getNewsSearched', searchNewsType: '3,4,5', keyword: String(keyword).slice(0, 150) }
    : { functionName: 'getNewsSearchedByCondition', nodeId: id || '961', nodeTag: '', yearTag: '', countryTag: '', orderType: '0' };
  const items = await request(site, 'search', { ...params, pageSize, page }, signal);
  if (!Array.isArray(items)) throw new Error('华数节目列表格式已变化');
  const valid = items.filter(x => x && validNumber(x.nodeId) && validNumber(x.newsId) && x.title && types[x.newsType]);
  if (!keyword) valid.sort((a, b) => Number(available(b)) - Number(available(a)));
  return { class: Array.from(categories, ([type_id, type_name]) => ({ type_id, type_name })),
    list: valid.map(video), page, pagecount: page + (items.length >= pageSize ? 1 : 0),
    notice: '华数 TV · 仅提供网页免费开放的选集' };
}

async function detail(site, id, signal) {
  const match = /^(\d{1,18}):(\d{1,18})$/.exec(id);
  if (!match) throw new Error('华数节目编号无效');
  const [, nodeId, newsId] = match;
  const item = await request(site, 'detail', { functionName: 'getCurrentNews', newsId, nodeId, platform: 'web' }, signal);
  const type = types[item.newsType];
  if (!type || String(item.newsId) !== newsId || String(item.nodeId) !== nodeId) throw new Error('华数节目已变更，请刷新片单');
  if (Number(item.isDrm || 0) !== 0) throw new Error('该节目受版权保护，请使用华数官方播放器观看');
  const vods = Array.isArray(item.vodList) ? item.vodList : [];
  const episodes = [];
  for (const vod of vods) {
    if (!free(vod) || !validNumber(vod.vodId)) continue;
    const path = '/' + type + '-detail/' + nodeId + '/' + newsId + (type === 'movie' ? '' : '/' + vod.vodId);
    episodes.push({ id: path, name: type === 'teleplay' && validNumber(vod.episode) ? '第' + vod.episode + '集' : vod.title || item.title });
    if (type === 'movie') break;
  }
  if (!episodes.length) throw new Error(vods.length ? '华数未开放免费选集，请前往官方页面查看会员权限' : '华数暂未提供可播放的节目');
  const note = episodes.length < vods.length ? '免费 ' + episodes.length + ' / ' + vods.length + ' 集' : '';
  return { ...video(item), lines: [{ name: '华数 TV' + (note ? ' · ' + note : ''), episodes }] };
}

async function resolve(site, episode, signal) {
  if (!/^\/(?:movie-detail\/\d+\/\d+|(?:teleplay|column)-detail\/\d+\/\d+\/\d+)$/.test(episode.id)) throw new Error('华数选集编号无效');
  if (!site.browser?.run) throw new Error('华数播放需要站点浏览器，请安装 Edge 或 Chrome');
  // Keep playlist grants and session checks inside the official web player.
  const result = await site.browser.run(webUrl(episode.id, site.api), { media: true, signal, timeout: 18000 });
  return { ...result, inheritHeaders: false };
}

module.exports = publicSite('Huashu', 'wasu', home, { list, detail, resolve });
