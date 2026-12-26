const { websiteResource } = require('../website-resource');
const { webUrl } = require('../format');
const { schedule, sortEvents } = require('../schedule');
const { checkHls, checkFlv } = require('./platforms');
const { firstWorking, probeOrder } = require('./sports-selection');

const home = 'https://www.xixizb.com/';
const classes = [['live', '今日赛程'], ['football', '足球'], ['basketball', '篮球'], ['replay_all', '赛事回放']]
  .map(([type_id, type_name]) => ({ type_id, type_name }));
const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
const team = value => typeof value === 'string' ? value : value?.name || '';
const title = row => [team(row.home), team(row.away)].filter(Boolean).join(' VS ') || row.title;
async function request(site, path, signal) {
  const headers = { ...site.headers, referer: site.api, origin: new URL(site.api).origin };
  const { text } = await websiteResource(site, webUrl('/api/v1/' + path, site.api), { headers, signal, timeout: 4800, rawDocument: true });
  const data = JSON.parse(text);
  if (!data || data.error || data.success === false) throw new Error('多多体育暂未返回赛事信息');
  return data.data || data;
}

function entry(row, replay) {
  const matchId = replay ? row.matchId : row.id;
  if (!/^\d+$/.test(matchId) || !title(row)) return null;
  const event = schedule({ startAt: row.startsAt, status: replay ? 'finished' : row.status, league: row.league,
    teams: [row.home, row.away].map(t => ({ name: team(t), logo: t?.logoPath })) });
  return { vod_id: (replay ? 'replay:' : 'match:') + matchId, vod_name: title(row),
    vod_pic: row.thumbnailPath || row.home?.logoPath || row.leagueLogoPath,
    vod_remarks: [row.league, event.day, event.time, replay ? '回放' : event.statusLabel].filter(Boolean).join(' · '),
    ...(replay ? {} : { schedule: event }) };
}

async function list(site, { id = '', page = 1, keyword = '' } = {}, signal) {
  page = Math.min(10000, Math.max(1, Number.parseInt(page, 10) || 1));
  let replay = id.startsWith('replay'), notice = '', data;
  if (!replay) {
    const today = date.format(Date.now());
    const params = new URLSearchParams({ from: today + 'T00:00:00', to: today + 'T23:59:59' });
    try {
      data = await request(site, 'matches/window?' + params, signal);
      if (!Array.isArray(data.items)) throw new Error('多多体育的赛程格式已变化');
    } catch (error) {
      signal?.throwIfAborted();
      if (id || keyword || error.status === 428 || error.status === 403) throw error;
      notice = '今日赛程暂时无法加载，先展示最近回放。可点“今日赛程”重试。';
      replay = true;
    }
  }
  if (replay) data = await request(site, 'replays?page=' + page + '&pageSize=20', signal);
  if (!Array.isArray(data.items)) throw new Error('多多体育没有返回赛事列表');
  const items = new Map(), filter = { football: '足球', basketball: '篮球' }[id];
  for (const row of data.items) {
    if (!row || filter && row.sport !== filter) continue;
    const item = entry(row, replay);
    if (!item || keyword && !(item.vod_name + ' ' + row.league).toLowerCase().includes(keyword.toLowerCase())) continue;
    items.set(item.vod_id, item);
  }
  const list = [...items.values()];
  return { class: classes, list: replay ? list : sortEvents(list), notice, page,
    pagecount: replay ? Math.max(page, Math.ceil((Number(data.total) || 0) / (Number(data.pageSize) || 20))) : 1 };
}

async function detail(site, id, signal) {
  const match = /^(match|replay):(\d{1,16})$/.exec(id);
  if (!match) throw new Error('多多体育赛事编号无效');
  const matchId = match[2];
  let live = false, row, links;
  if (match[1] === 'match') {
    const data = await request(site, 'matches/' + matchId + '/page', signal);
    row = data.match;
    if (!row) throw new Error('赛程已发生变化，请刷新');
    const event = schedule({ status: row.status, startAt: row.startsAt });
    if (event.status === 'upcoming') throw new Error('比赛将于 ' + event.day + ' ' + event.time + ' 开始，请开赛后再试');
    if (['cancelled', 'postponed'].includes(event.status)) throw new Error('比赛' + event.statusLabel);
    live = event.status !== 'finished';
    if (live) links = data.signals;
  }
  if (!live) {
    const data = await request(site, 'replays?matchId=' + matchId, signal);
    links = data.items?.filter(item => String(item.matchId) === matchId && item.published !== false);
    row ||= links?.[0];
  }
  const lines = [];
  for (const item of Array.isArray(links) ? links : []) {
    if (!/^https?:\/\//i.test(item?.url)) continue;
    const name = item.name || item.title || '线路 ' + (lines.length + 1);
    lines.push({ name, episodes: [{ id: item.url, name: live ? '观看直播' : '观看回放', isLive: live }] });
  }
  if (!row || !lines.length) throw new Error(live ? '当前比赛暂无可用直播线路' : '比赛回放尚未发布');
  const candidates = probeOrder(lines.map(line => line.episodes[0]).filter(ep => /\.(?:m3u8?|flv)(?:[?#]|$)/i.test(ep.id)));
  if (candidates.length > 1) {
    lines.unshift({ name: '自动选线', episodes: [{ id: 'xixi:auto', name: live ? '观看直播' : '观看回放', isLive: live, candidates }] });
  }
  return { ...entry(row, match[1] === 'replay'), vod_id: id, lines };
}

function resolve(site, episode, signal) {
  const header = { 'user-agent': site.headers['user-agent'], origin: new URL(site.api).origin, referer: site.api };
  if (episode.id === 'xixi:auto' && Array.isArray(episode.candidates)) {
    return firstWorking(episode.candidates, async (choice, request) => {
      const check = /\.flv(?:[?#]|$)/i.test(choice.id) ? checkFlv : checkHls;
      return { ...resolve(site, choice), url: await check(choice.id, header, request) };
    }, signal);
  }
  return { url: webUrl(episode.id, site.api), parse: 0, isLive: episode.isLive === true, inheritHeaders: false, header };
}
module.exports = { home, list, detail, resolve };
