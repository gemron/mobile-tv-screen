const assert = require('node:assert/strict');
const http = require('node:http');
const catalog = require('../src/content/catalog');
const { postResource } = require('../src/content/http');

const card = title => '<div id="post_container"><div class="post_hover"><a class="zoom" href="/movie" title="' + title + '"></a></div></div>';
const title = '<h1>站点名称</h1><div class="article_container"><h1>影片标题</h1></div>';
const loading = '<title>加载中</title><script>location.replace("/")</script><noscript>请开启 JavaScript</noscript>';

async function main() {
  let base, searches = 0, extraRequests = 0;
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    switch (req.url) {
      case '/dianshiju/guoju/':
        return res.end('<form id="searchform" action="/e/search/so.php"></form>' + card('影片') +
          '<div class="pagination"><a href="/dianshiju/guoju/index_190.html">尾页</a></div>');
      case '/e/search/so.php':
        searches++;
        assert.equal(req.method, 'POST');
        return res.writeHead(302, { location: 'result/?searchid=123' }).end();
      case '/e/search/result/?searchid=123':
        assert.equal(req.method, 'GET');
        assert.equal(req.headers['content-type'], undefined);
        return res.end(card('&lt;font&gt;三体&lt;/font&gt;') +
          '<div class="pagination"><a href="/e/search/result/index.php?page=1&amp;searchid=123">2</a></div>');
      case '/e/search/result/index.php?page=1&searchid=123':
        return res.end(card('续集'));
      case '/out':
        return res.writeHead(303, { location: base.replace('127.0.0.1', 'localhost') + '/other' }).end();
      case '/movie':
        return res.end(title + '<div id="post_content"><a href="https://pan.quark.cn/s/fixture">夸克</a>' +
          '<a href="https://pan.baidu.com/s/fixture">百度</a><a href="https://example.invalid/s/fixture">其他</a></div>');
      case '/magnet':
        return res.end(title + '<div id="post_content"><table><tr><td><a href="magnet:?xt=fixture">合集</a></td></tr></table>' +
          '<a href="https://pan.quark.cn/s/unused">夸克</a></div>');
      case '/v3/home/vod_details':
        return res.end(JSON.stringify({ data: { vod_play_list: [
          { name: '中转', parse_urls: base + '/parse?url=', urls: [{ name: '一', url: 'token' }] },
          { name: '失效', urls: [{ name: '一', url: '' }] },
          { name: '直连', urls: [{ name: '一', url: base + '/direct.m3u8?quality=1' }] },
          { name: '备用', urls: [{ name: '一', url: base + '/fallback.mp4' }] },
        ] } }));
      case '/parse?url=token':
        return res.end(JSON.stringify({ data: { url: base + '/relay.m3u8' } }));
      case '/singer':
        return res.end('<div class="play_list"><h1>演唱者</h1><ul><li><a href="/song.FLAC?id=1">歌曲</a></li></ul></div>');
      case '/challenge':
        return res.end('<title>人机验证</title>');
      case '/catalog/page/1/':
        return res.end('<form class="w-search-form" action="/updated-search"><input name="q"></form>' +
          '<div class="mi_ne_kd"><ul><li><a href="/film"><img alt="影片"></a></li></ul></div>');
      case '/updated-search?q=movie':
        return res.end('<div class="mi_ne_kd"><ul><li><h3><a href="/film">影片</a></h3></li></ul></div>');
      case '/search?q=movie&page=1':
        return res.end('<main><div class="grid"><div class="group"><a href="/play/id">' +
          '<img data-src="/cover"><p>这是一段简介</p><h3>影片</h3></a></div></div></main>');
      case '/index.php?m=vod-search&wd=movie':
        return res.end('<section class="searchMain"><ul class="ulPicTxt"><li><a href="/vod-detail-id-1.html"><img data-src="/cover"></a>' +
          '<span class="sTit">影片</span><p>立即播放</p></li></ul></section>');
      case '/index.php?m=vod-search&wd=empty':
        return res.end('缺少文件：vod_search.html');
      case '/':
        return res.end(loading);
      default:
        extraRequests++;
        return res.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
  const site = plugin => catalog.describeSite({ api: 'csp_' + plugin + 'Guard', type: 3, ext: { siteUrl: base } }, base, 0);
  const resolve = (source, line) => catalog.resolve(source, line, line.episodes[0], [], '');
  try {
    const six = site('New6v');
    assert.equal((await catalog.home(six)).pageCount, 190);
    const first = await catalog.category(six, { keyword: '三体' });
    assert.equal(first.list[0].title, '三体');
    assert.equal(first.pageCount, 2);
    const second = await catalog.category(six, { keyword: '三体', page: 2 });
    assert.equal(second.list[0].title, '续集');
    assert.equal(searches, 1);
    await assert.rejects(postResource(base + '/out', {}, { sameOriginRedirect: true }), /其他站点/);
    await assert.rejects(postResource(base + '/e/search/so.php', {}));
    const shares = [];
    six.cloud = {
      async detail(link) {
        shares.push(new URL(link).hostname);
        if (link.includes('baidu')) throw Object.assign(new Error('需要登录'), { status: 428 });
        return { lines: [{ name: '夸克', episodes: [{ name: '第1集', id: 'cloud:fixture' }] }] };
      },
      async resolve(id) {
        assert.equal(id, 'cloud:fixture');
        return { url: base + '/episode.mp4', parse: 0 };
      },
    };
    const detail = await catalog.detail(six, first.list[0].id);
    assert.equal(detail.title, '影片标题');
    assert.equal(detail.lines[1].notice, '需要登录');
    assert.equal((await resolve(six, detail.lines[0])).url, base + '/episode.mp4');
    const magnet = await catalog.detail(six, base + '/magnet');
    assert.equal(magnet.lines[0].episodes[0].id, 'magnet:?xt=fixture');
    assert.deepEqual(shares, ['pan.quark.cn', 'pan.baidu.com']);

    const app = site('AppTT');
    const { lines } = await catalog.detail(app, 'movie');
    assert.deepEqual(lines.map(line => line.name), ['直连', '备用', '中转']);
    assert.equal((await resolve(app, lines[0])).url, base + '/direct.m3u8?quality=1');
    assert.equal((await resolve(app, lines[2])).url, base + '/relay.m3u8');

    const fy = site('Fy');
    await assert.rejects(catalog.home(fy), error => error.status === 428 && error.verifyUrl === base + '/');
    fy.browser = { run: async url => ({ url, text: '<a class="public-list-exp" href="/movie" title="影片"></a>' }) };
    assert.equal((await catalog.home(fy)).list[0].title, '影片');
    const music = site('Music');
    const artist = await catalog.detail(music, base + '/singer');
    const song = await resolve(music, artist.lines[0]);
    assert.equal(song.mimeType, 'audio/flac');
    assert.equal(song.url, base + '/song.FLAC?id=1');
    await assert.rejects(catalog.detail(music, base + '/challenge'), error => error.status === 428);
    const cz = site('NewCz'), bt = site('Bttwoo'), nm = site('Nmyswv');
    await catalog.category(cz, { id: 'catalog' });
    for (const [source, id] of [[cz, '/film'], [bt, '/play/id'], [nm, '/vod-detail-id-1.html']]) {
      const { list } = await catalog.category(source, { keyword: 'movie' });
      assert.equal(list.length, 1);
      assert.equal(list[0].id, id);
      assert.equal(list[0].title, '影片');
    }
    assert.match((await catalog.category(nm, { keyword: 'empty' })).notice, /关键词/);
    assert.equal(extraRequests, 0);
    console.log('PASS: 6V pagination and cloud-only detail, AppTT lines, Fy loading, music MIME and verification, CZ/BT/NM search');
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
