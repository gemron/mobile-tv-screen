const assert = require('node:assert/strict');
const http = require('node:http');
const catalog = require('../src/content/catalog');
const sports = require('../src/content/adapters/xixi-sports');
const { firstWorking, probeOrder } = require('../src/content/adapters/sports-selection');
const { jianpianHosts } = require('../src/content/adapters/legacy-api');
const { websiteResource } = require('../src/content/website-resource');

const movie = { nodeId: 962, newsId: 71, newsType: 4, title: '节目', isDrm: 0,
  vodList: [{ episode: '1', vodId: 21, fee: 0 }, { episode: '2', vodId: 22, fee: 1 }] };
const series = { series_id: '7777777777777777777', series_name: '短剧', episode_cnt: 20,
  accessible_episode_cnt: 2, vid_list: ['v-first', 'v-second', 'v-locked'] };
const dp = 'av_demo_catalog_123';
const han = '<a href="/hxq/1.html">最新韩剧</a><div class="module-item"><a href="/hanxiaoquan/8.html" title="测试剧"><img data-src="/poster.jpg"></a></div>';
const serve = (req, res) => {
  const url = new URL(req.url, 'http://fixture.test');
  const send = data => res.end(JSON.stringify(data));
  const ssr = data => res.end('<script>window._ROUTER_DATA = ' + JSON.stringify({ loaderData: { page: data } }) + ';</script>');
  switch (url.pathname) {
    case '/':
      return res.end(han + han + '<article><a class="weekly-poster-link" href="/anime/102" aria-label="查看 本周更新"></a></article>');
    case '/hxq/1-2.html':
      return res.end(han + '<a href="/hxq/1-24.html">尾页</a>');
    case '/search.php':
      return res.end('<title>请稍候</title>正在验证浏览器');
    case '/reset':
      return req.socket.destroy();
    case '/xml':
      return res.end('<rss><class><ty id="1">电影片</ty><ty id="2">动作片</ty></class>' +
        '<list page="1"><video><id>10</id><name>片名</name><dl>' +
        '<dd flag="网页"><![CDATA[播放$https://page.test/login]]></dd>' +
        '<dd flag="直连"><![CDATA[播放$https://cdn.test/media.m3u8?v=1]]></dd>' +
        '</dl></video></list></rss>');
    case '/list/1-2.html':
      return res.end('<ul class="v_list"><li><a href="/movie/18.html" title="节目"><img data-original="/18.jpg"></a></li></ul>' +
        '<div class="page"><a href="/list/1-3.html">下一页</a></div>');
    case '/new.html':
      return res.end('<ul class="text_list"><li><a href="/movie/18.html" title="更新">更新</a></li></ul>');
    case '/movie/18.html':
      return res.end('<h1>节目</h1><ul class="play_list"><li><a href="/play/18-1-1.html">第一集</a></li></ul>');
    case '/play/18-1-1.html':
      return res.end('<iframe src="/player?url=https%3A%2F%2Fcdn.test%2Fmain.m3u8"></iframe>');
    case '/index.php/vod/search.html':
      return res.end('<div class="module-search-item"><a href="/vod/play/44" title="立即播放"></a>' +
        '<a href="/vod/detail/44" title="片名"></a></div><div class="module-search-item">' +
        '<div class="video-info-aux"><span class="tag-link">115专享</span></div><a href="/vod/detail/55" title="其他"></a></div>');
    case '/vod/detail/44':
      return res.end('<h1>节目</h1><a href="https://pan.quark.cn/s/demo">夸克</a><a href="https://drive.uc.cn/s/demo">UC</a>');
    case '/index':
      return send({ data: { longData: { rows: [
        { cat_id: 2, en_id: 'series01', titleTxt: url.searchParams.get('kw') },
        { cat_id: 2, en_id: 'series01', titleTxt: url.searchParams.get('kw') },
        { cat_id: 2, en_id: 'invalid:other', titleTxt: '无效编号' },
      ] } } });
    case '/v1/detail': {
      if (url.searchParams.get('cat') === '3') return send({ data: { title: '综艺', playlink_sites: ['imgo'],
        defaultepisode: [2, 1].map(number => ({ period: '第' + number + '期', name: '节目', url: 'https://www.mgtv.com/' + number })) } });
      const row = n => ({ playlink_num: n, url: 'http://v.qq.com/' + n, is_vip: Number(n > 1) });
      if (url.searchParams.get('site') === 'qq' && url.searchParams.get('end') === '3') {
        return send({ data: { allepidetail: { qq: [1, 2, 3].map(row) } } });
      }
      if (url.searchParams.has('site')) return res.writeHead(503).end();
      return send({ data: { title: '正常节目', allupinfo: { qq: '3', youku: '2' }, allepidetail: { qq: [row(1), row(3)] },
        playlinksdetail: { youku: { default_url: 'https://v.youku.com/episode' } } } });
    }
    case '/hanxiaoquan/8.html':
      return res.end('<h1>测试剧</h1><div class="video-info-content">一句@广告@话</div>' +
        '<ul class="nav-tabs"><a href="#s2">高清</a><a href="#s1">备用</a></ul>' +
        '<div class="tab-pane" id="s1"><a href="/play/8-1-0.html">第1集</a><a href="https://example.invalid/play/8-2-1.html">广告</a></div>' +
        '<div class="tab-pane" id="s2"><a href="/play/8-2-0.html">第1集</a></div>');
    case '/play/8-1-0.html':
      return res.end('<script>var next="https://cdn.test/next.m3u8";var now="https://cdn.test/current.m3u8";</script>');
    case '/rmp-user-suggest/1000101/hzhs/searchServlet':
      return send({ code: 200, data: url.searchParams.has('keyword') ? [movie] :
        [{ ...movie, newsId: 70, title: '付费节目', vodList: [{ fee: 1 }] }, movie] });
    case '/bvradio_app/hzhs/newsServlet': {
      const id = Number(url.searchParams.get('newsId'));
      return send({ code: 200, data: { ...movie, newsId: id, isDrm: id === 72 ? 1 : 0, ...(id === 70 ? { vodList: [{ fee: 1 }] } : {}) } });
    }
    case '/category/ai-drama':
      return ssr({ recommendList: [series, series], pagination: { pageNum: 2, totalPages: 8, total: 177 } });
    case '/player/7777777777777777777':
      return ssr({ seriesDetail: series });
    case '/watch/102':
      return res.end('<h1><span>本周更新</span></h1><a class="watch-episode" href="/watch/102" aria-label="播放第1话"></a>' +
        '<a class="watch-episode" href="/watch/103?episode=3">广告</a><a class="watch-episode" href="/watch/102?episode=4">第2话</a>');
    case '/api/v1/matches/window':
      return send({ items: [{ id: 11, league: '联赛', sport: '足球', home: { name: '主队' }, away: { name: '客队' }, status: 'live', startsAt: '2026-12-13T02:00:00Z' }] });
    case '/api/v1/matches/11/page':
      return send({ match: { id: 11, home: '主队', away: '客队', status: 'live' }, signals: [{ name: '高清', url: 'https://cdn.test/live.m3u8' }] });
    case '/api/v1/matches/12/page':
      return send({ match: { id: 12, status: 'upcoming', startsAt: '2030-01-01T00:00:00Z' } });
    case '/api/v1/replays':
      return send({ items: [1, 2].map(i => ({ matchId: 13, title: i + '号线', home: '甲', away: '乙', url: 'https://cdn.test/replay' + i + '.mp4' })) });
    default:
      return res.writeHead(404).end();
  }
};

async function run(base) {
  const site = name => catalog.describeSite({ type: 3, api: 'csp_' + name + 'Guard', ext: { siteUrl: base } });
  const play = (s, video, i = 0) => catalog.resolve(s, video.lines[0], video.lines[0].episodes[i], [], '', AbortSignal.timeout(2000));
  for (const name of ['Hanquan', 'Huashu', 'AiDj', 'PianDi']) {
    assert.equal(site(name).supported, true);
    assert.equal(catalog.describeSite({ type: 3, api: 'csp_' + name }).adapter, site(name).adapter);
    assert.equal(catalog.describeSite({ type: 3, api: 'csp_' + name + 'ExtraGuard' }).supported, false);
  }
  const h = site('Hanquan');
  h.headers.cookie = 'fixture=private';
  const index = await catalog.home(h);
  assert.equal(index.list.length, 1);
  assert.equal(index.classes[0].name, '最新韩剧');
  assert.equal(index.list[0].picture, base + '/poster.jpg');
  assert.equal((await catalog.category(h, { id: '1', page: 2 })).pageCount, 24);
  await assert.rejects(catalog.category(h, { keyword: '查找' }), e => e.status === 428 && e.verifyUrl.startsWith(base + '/search.php?'));
  await assert.rejects(catalog.detail(h, '//example.invalid/hanxiaoquan/8.html'), /无效/);
  const film = await catalog.detail(h, index.list[0].id);
  assert.equal(film.description, '一句话');
  assert.deepEqual(film.lines.map(x => [x.name, x.episodes.length]), [['备用', 1], ['高清', 1]]);
  const stream = await play(h, film);
  assert.equal(stream.url, 'https://cdn.test/current.m3u8');
  assert.equal(stream.headers.cookie, undefined);

  const w = site('Huashu');
  assert.equal((await catalog.home(w)).list[0].id, '962:71');
  assert.equal((await catalog.category(w, { keyword: '节目' })).list.length, 1);
  const program = await catalog.detail(w, '962:71');
  assert.equal(program.lines[0].episodes.length, 1);
  await assert.rejects(catalog.detail(w, '962:70'), /会员/);
  await assert.rejects(catalog.detail(w, '962:72'), /版权/);
  w.browser = { run: async (url, opt) => {
    assert.equal(opt.media, true);
    assert.equal(url, base + '/teleplay-detail/962/71/21');
    return { url: 'https://cdn.test/tv.m3u8', parse: 0 };
  } };
  assert.equal((await play(w, program)).mimeType, 'application/vnd.apple.mpegurl');

  const hg = site('AiDj');
  const results = await catalog.category(hg, { id: 'ai-drama', page: 2 });
  assert.deepEqual([results.list.length, results.list[0].id, results.pageCount, results.total], [1, series.series_id, 8, 177]);
  const drama = await catalog.detail(hg, series.series_id);
  assert.equal(drama.lines[0].episodes.length, 2);
  hg.browser = { run: async (url, opt) => {
    if (!opt.media) return { text: '<article><a href="/detail?series_id=42"><img alt="结果" src="/cover.jpg"></a><a href="/detail?series_id=42">结果</a></article>' };
    assert.ok(url.endsWith('/v-second'));
    const state = { url, title: '短剧 第2集', video: 'https://cdn.test/two.mp4' };
    assert.equal(opt.acceptMedia(state, { url: 'https://cdn.test/one.mp4' }), false);
    assert.equal(opt.acceptMedia(state, { url: state.video }), true);
    assert.throws(() => opt.acceptMedia({ ...state, title: '短剧 第1集' }, { url: state.video }), /未开放/);
    return { url: state.video, type: 'video/mp4', parse: 0 };
  } };
  assert.equal((await play(hg, drama, 1)).url, 'https://cdn.test/two.mp4');
  assert.equal((await catalog.category(hg, { keyword: '结果' })).list.length, 1);

  const piandi = site('PianDi');
  let visits = 0;
  piandi.browser = { run: async (url, options) => {
    visits++;
    const text = '<a href="/player/' + dp + '" class="home-feed-card-link"><h3 class="home-feed-card-title">节目</h3></a><a href="https://example.invalid/">广告</a>';
    if (options.media) {
      const state = { url, html: '<button data-directory-episode="2">第2集</button>', video: 'https://cdn.test/second.mp4' };
      assert.equal(await options.pageReady(state, async () => 'selected'), true);
      assert.equal(options.acceptMedia(state, { started: Date.now(), url: state.video }), true);
      return { url: state.video, type: 'video/mp4', parse: 0 };
    }
    const watch = options.catalogResponse;
    assert.equal(watch.matches(new URL('https://malicious.test/v1/browse/catalog')), false);
    assert.equal(watch.matches(new URL('/v1/users/me', base)), false);
    if (url.includes('/player/')) {
      const endpoint = new URL('/v1/catalog/' + dp + '/episodes', base);
      assert.equal(watch.matches(endpoint), true);
      watch.receive(endpoint, { title: '节目', episodes: [{ title: '第1集' }, { title: '第2集' }] });
      return { url, text: '<h1>节目</h1>' };
    }
    const endpoint = new URL('/v1/browse/catalog?window=day&kind=movie', base);
    assert.equal(watch.matches(endpoint), true);
    watch.receive(endpoint, { cards: [{ id: dp, title: '节目' }], pagination: { total: 40, page: 1, limit: 20 } });
    return { text, url };
  } };
  assert.equal((await catalog.home(piandi)).list.length, 1);
  assert.equal((await catalog.category(piandi, { id: 'movie' })).pageCount, 2);
  assert.equal((await catalog.category(piandi, { keyword: '节目' })).list.length, 1);
  assert.equal(visits, 1, '搜索不提交到消耗站内额度的会话');
  await catalog.category(piandi, { id: 'movie' });
  assert.equal(visits, 2, '刷新已显示过的分类时重新读取榜单');
  const detail = await catalog.detail(piandi, dp);
  assert.equal(detail.lines[0].episodes.length, 2);
  assert.equal((await play(piandi, detail, 1)).mimeType, 'video/mp4');
  await assert.rejects(catalog.detail(piandi, '/invalid'), /无效/);

  const gg = catalog.describeSite({ type: 3, api: 'csp_AppGet', ext: { url: 'https://www.gugu3.com/' }, header: { cookie: 'private' } });
  assert.equal(gg.api, 'https://gugu.fan/');
  assert.equal(gg.headers.cookie, undefined);
  gg.api = base;
  assert.equal((await catalog.home(gg)).list.length, 1);
  const anime = await catalog.detail(gg, '102');
  assert.equal(anime.lines[0].episodes.length, 2);
  gg.browser = { run: async (url, options) => options.pageReady({ url }, async () => true) };
  await assert.rejects(play(gg, anime, 1), e => e.status === 428 && e.verifyUrl === base + '/watch/102?episode=4');

  const x = site('Doubao');
  const events = await sports.list(x, {});
  assert.equal(events.list[0].schedule.status, 'live');
  const match = await sports.detail(x, events.list[0].vod_id);
  assert.equal(sports.resolve(x, match.lines[0].episodes[0]).isLive, true);
  const replays = await sports.list(x, { id: 'replay_all' });
  assert.equal(replays.list.length, 1);
  const replay = await sports.detail(x, replays.list[0].vod_id);
  assert.equal(replay.lines.length, 2);
  assert.equal(sports.resolve(x, replay.lines[0].episodes[0]).isLive, false);
  await assert.rejects(sports.detail(x, 'match:12'), /开赛后/);
  let discarded = false;
  const best = await firstWorking(['offline', 'slow', 'ok'], async (line, signal) => {
    if (line === 'offline') throw new Error('HTTP 404');
    if (line === 'slow') return new Promise((_, reject) => {
      signal.addEventListener('abort', () => { discarded = true; reject(signal.reason); }, { once: true });
    });
    return { url: 'https://cdn.test/' + line };
  });
  assert.equal(best.url, 'https://cdn.test/ok');
  assert.ok(discarded, 'Stop probing a slow signal as soon as one works');
  const wrapped = ['a/1', 'a/2', 'a/1', 'b/3'].map((path, n) => ({
    id: 'https://player.test/watch?url=' + encodeURIComponent('https://' + path + '.m3u8'), n,
  }));
  assert.deepEqual(probeOrder(wrapped).map(x => x.n), [0, 3, 1]);
  await assert.rejects(firstWorking(['blocked'], async () => {
    throw Object.assign(new Error('登录'), { status: 428 });
  }), error => error.status === 428);

  assert.deepEqual(jianpianHosts({ Answer: [
    { type: 16, data: '"abc.test,fan123.abc.test,https://wrong.test/,fake.test:a"' },
    { type: 4, data: 'invalid.test' },
  ] }), ['http://fan123.abc.test/']);
  let rendered = 0;
  const transport = { api: base, headers: { cookie: 'private' }, browser: { async run(url, opts) {
    assert.equal(opts.headers, undefined);
    rendered++;
    return { url, text: '<h1>浏览器</h1>' };
  } } };
  assert.match((await websiteResource(transport, '/reset')).text, /浏览器/);
  assert.match((await websiteResource(transport, '/')).text, /浏览器/);
  await assert.rejects(websiteResource(transport, '/', { signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(rendered, 2);
  await assert.rejects(websiteResource({ ...transport }, '/missing'), /404/);
  assert.equal(rendered, 2, 'Do not retry an explicit HTTP 404 with a browser');

  const xml = catalog.describeSite({ type: 0, api: 'http://cj.lziapi.com/api.php/provide/vod/at/xml/' });
  assert.ok(xml.browserXml);
  assert.equal(new URL(xml.api).protocol, 'https:');
  xml.api = base + '/xml';
  assert.equal((await catalog.home(xml)).classes[0].name, '动作片');
  assert.equal((await catalog.detail(xml, '10')).lines[0].name, '直连');
  xml.endpointOverride = true;
  assert.equal((await catalog.detail(xml, '10')).lines[0].name, '网页');

  const sao = catalog.describeSite({ type: 3, api: 'csp_SaoHuo', ext: { siteUrl: base } });
  const second = await catalog.category(sao, { id: '/list/1.html', page: 2 });
  assert.equal(second.pageCount, 3);
  assert.equal(second.list[0].picture, base + '/18.jpg');
  assert.equal((await catalog.category(sao, { id: '/new.html' })).list[0].title, '更新');
  sao.headers.cookie = 'site=private';
  const media = await play(sao, await catalog.detail(sao, second.list[0].id));
  assert.equal(media.url, 'https://cdn.test/main.m3u8');
  assert.equal(media.headers.cookie, undefined);
  await assert.rejects(catalog.category(sao, { id: '//other.test' }), /分类无效/);

  const index360 = catalog.describeSite({ type: 3, api: 'csp_SP360', ext: { siteUrl: base } });
  const hits360 = await catalog.category(index360, { keyword: '正常节目' });
  assert.deepEqual(hits360.list.map(x => [x.id, x.title]), [['2:series01', '正常节目']]);
  const series360 = await catalog.detail(index360, hits360.list[0].id);
  assert.deepEqual(series360.lines.map(x => x.episodes.length), [3, 1]);
  assert.equal(series360.lines[0].episodes[1].id, 'https://v.qq.com/2');
  assert.equal(series360.lines[0].episodes[1].officialPage, true);
  assert.match(series360.lines[0].episodes[1].name, /会员/);
  assert.match(series360.lines[1].name, /已加载 1 \/ 2/);
  const variety = await catalog.detail(index360, '3:show01');
  assert.equal(variety.lines.length, 1);
  assert.equal(variety.lines[0].episodes.length, 2);
  assert.match(variety.lines[0].episodes[0].name, /第2期/);
  await assert.rejects(catalog.detail(index360, '2:bad:other'), /编号无效/);

  for (const [name, host] of [['KkSs', 'pan.quark.cn'], ['UuSs', 'drive.uc.cn']]) {
    const source = site(name);
    source.cloud = { detail: async link => {
      assert.equal(new URL(link).host, host);
      return { lines: [{ name: host, episodes: [{ name: '一', id: 'cloud:1' }] }] };
    } };
    const list = await catalog.category(source, { keyword: '片名' });
    assert.deepEqual(list.list.map(x => x.id), [base + '/vod/detail/44']);
    const detail = await catalog.detail(source, list.list[0].id);
    assert.deepEqual(detail.lines.map(line => line.name), [host]);
    source.cloud.detail = async () => { throw new Error('HTTP 404'); };
    const expired = await catalog.detail(source, list.list[0].id);
    assert.match(expired.lines[0].notice, /分享已失效/);
  }

  const old = 'http://caiji.dyttzyapi.com/api.php/provide/vod/from/dyttm3u8/at/m3u8/';
  assert.equal(new URL(catalog.describeSite({ api: old }).api).host, 'api.dyttcj.com');
  assert.equal(catalog.describeSite({ api: old + '?key=private' }).api, old + '?key=private');
  assert.equal(catalog.describeSite({ api: old, header: { cookie: 'private' } }).api, old);
  console.log('PASS: FTY website ports, granted episodes, media selection, live/replay and XS migrations');
}

const server = http.createServer(serve);
server.listen(0, '127.0.0.1', async () => {
  try { await run('http://127.0.0.1:' + server.address().port); }
  catch (error) { console.error(error); process.exitCode = 1; }
  finally { server.closeAllConnections(); server.close(); }
});
