const assert = require('assert/strict');
const http = require('http');
const catalog = require('../src/content/catalog');
const { pathFor } = require('../src/content/adapters/xs-web');
const { subscriptionResource } = require('../src/content/subscription-resource');

async function checkMirrors() {
  const calls = [];
  const options = { headers: { cookie: 'private', authorization: 'private', 'x-private': 'private' }, limit: 100000 };
  const live = 'https://gh.927223.xyz/https://raw.githubusercontent.com/demo/tv/refs/heads/main/tv.m3u';
  const config = 'https://git.yylx.win/raw.githubusercontent.com/demo/box/master/data/list.json';
  const fetchResource = async (address, request) => {
    calls.push([address, request]);
    if (!address.startsWith('https://api.github.com/')) throw new Error('offline');
    return { text: '#EXTM3U', url: address };
  };
  const response = await subscriptionResource(live, options, fetchResource);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0][1].headers, options.headers);
  assert.equal(calls[1][1].headers, undefined);
  assert.equal(calls[1][1].limit, options.limit);
  assert.equal(calls[2][0], 'https://api.github.com/repos/demo/tv/contents/tv.m3u?ref=main');
  assert.deepEqual(calls[2][1].headers, { accept: 'application/vnd.github.raw+json' });
  assert.equal(response.url, 'https://raw.githubusercontent.com/demo/tv/refs/heads/main/tv.m3u');
  const raw = await subscriptionResource(config, options, async url => {
    if (url === config) throw new Error('timeout');
    return { url };
  });
  assert.equal(raw.url, 'https://raw.githubusercontent.com/demo/box/master/data/list.json');
  for (const url of [config + '?token=private', config.replace('git.yylx.win', 'example.test'), config.replace('/data/', '/../')]) {
    calls.length = 0;
    await assert.rejects(subscriptionResource(url, options, fetchResource), /offline/);
    assert.equal(calls.length, 1);
  }
  const controller = new AbortController();
  let count = 0;
  await assert.rejects(subscriptionResource(config, { signal: controller.signal }, async () => {
    count++;
    controller.abort();
    throw new Error('cancelled');
  }), /cancelled/);
  assert.equal(count, 1);
}

async function run() {
  await checkMirrors();
  const shuang = { plugin: 'ShuangXing' };
  assert.equal(pathFor(shuang, '/ju/', 1, ''), '/ju/');
  assert.equal(pathFor(shuang, '/ju/', 2, ''), '/ju_2/');
  assert.equal(pathFor(shuang, '', 2, 'a&b'), '/search/?keyword=a%26b&page=2');
  assert.equal(pathFor({ plugin: '4KZhinan' }, '/books/top250', 1, ''), '/books/top250/');
  assert.equal(pathFor({ plugin: 'MeijuMi' }, '/usa/', 2, ''), '/usa/page/2/');
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, base);
    requests.push(url.pathname);
    const send = value => res.end(JSON.stringify(value));
    const song = id => '<li class="djuu-list-item" data-bs-id="' + id + '"><span>舞曲 ' + id + '</span></li>';
    if (url.pathname === '/') return res.end(
      '<div class="fs-6" onclick="djuuSwitch.djlist(\'/djlist/115_0_1_1.html\')">舞曲</div>' +
      '<div class="fs-6" onclick="djuuSwitch.djlist(\'https://example.test/other\')">无效地址</div>' +
      Array.from({ length: 25 }, (_, i) => song(i + 1)).join('') + song(1));
    if (url.pathname.startsWith('/djlist/') || url.pathname === '/search') {
      const page = url.searchParams.get('page') || /_(\d+)\.html/.exec(url.pathname)?.[1] || '1';
      return res.end(song(100 + Number(page)) + '<script>loadPage["search"] = {}</script>' + (page === '2' ? '没有更多' : ''));
    }
    if (url.pathname === '/play/music') return send({ data: { url: '/track.m4a?temporary=1' } });
    if (url.pathname === '/api/video/duanju') return send({
      code: 200,
      data: Array.from({ length: 511 }, (_, i) => ({ name: '片名' + i, url: 'https://example.org/' + i })),
    });
    if (url.pathname === '/x/web-interface/search/type') return send({ code: 0, data: { result: [{ bvid: 'BV1', title: '歌曲' }] } });
    if (url.pathname === '/list') {
      const value = { list: [{ title: '节目', url: base + '/watch/1', end: true }], page_total: 1 };
      return res.end('cb(' + JSON.stringify(value).replaceAll('/', '\\/') + ')');
    }
    if (url.pathname === '/watch/1') return send({
      video_streams: [{ stream_url: base + '/original.mp4', stream_vbt: '原画', duration: '01:00' }],
      audio_streams: [{ stream_url: base + '/other.m4a', stream_vbt: '音频', duration: '01:00' }],
    });
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const site = (plugin, ext = { siteUrl: base }) => catalog.describeSite({ key: plugin, type: 3, api: 'csp_' + plugin, ext }, base, 0);
  try {
    const dj = site('Djuu');
    const home = await catalog.home(dj);
    assert.equal(home.list.length, 25);
    assert.equal(home.pageCount, 1);
    assert.deepEqual(home.classes, [{ id: '/djlist/115_0_1_1.html', name: '舞曲' }]);
    for (const options of [{ id: home.classes[0].id }, { keyword: 'DJ & 歌曲' }]) {
      const first = await catalog.category(dj, { ...options, page: 1 });
      const second = await catalog.category(dj, { ...options, page: 2 });
      assert.equal(first.list[0].id, 'djuu:101');
      assert.equal(second.list[0].id, 'djuu:102');
      assert.equal(first.pageCount, 2);
      assert.equal(second.pageCount, 2);
    }
    const detail = await catalog.detail(dj, home.list[0].id);
    const resolved = await catalog.resolve(dj, detail.lines[0], detail.lines[0].episodes[0], [], '');
    assert.equal(resolved.mimeType, 'audio/mp4');
    assert.equal(resolved.url, base + '/track.m4a?temporary=1');
    const radio = await catalog.resolve(site('QingtingFM'), { name: '电台' }, { id: '12' }, [], '');
    assert.equal(radio.mimeType, 'audio/mpeg');
    assert.equal(radio.isLive, true);
    const last = await catalog.category(site('GuiGui'), { keyword: '片名', page: 11 });
    assert.equal(last.total, 511);
    assert.equal(last.pageCount, 11);
    assert.equal(last.list[0].title, '片名500');
    const bili = site('Bili', { apiUrl: base, json: base + '/unavailable', cookie: base + '/cookie.txt' });
    assert.ok(!bili.headers.cookie);
    const results = await catalog.category(bili, { keyword: '歌曲' });
    assert.equal(results.list[0].title, '歌曲');
    assert.ok(!requests.includes('/unavailable'));
    const rule = site('XBPQ', {
      分类: '本期$1', 分类url: base + '/list', 数组: '"title"&&"end"', 标题: ':"&&"', 链接: '/watch/&&"', 链接前缀: base + '/watch/',
      播放数组: 'video_streams&&audio_streams', 播放列表: 'stream&&duration', 播放标题: 'stream_vbt":"&&"', 播放链接: 'url":"&&"',
    });
    const shows = await catalog.home(rule);
    assert.equal(shows.list[0].id, base + '/watch/1');
    const show = await catalog.detail(rule, shows.list[0].id);
    assert.equal(show.title, '节目');
    assert.deepEqual(show.lines[0].episodes, [{ name: '原画', id: base + '/original.mp4' }]);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  console.log('XS subscription, radio, DJ, search and XBPQ checks passed');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
