const assert = require('assert/strict');
const http = require('http');
const express = require('express');
const { OutputMedia } = require('../src/services/output-media');
const { createProxyRouter } = require('../src/services/proxy');
const mediaHeaders = require('../src/services/mediaHeaders');

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
}

async function verify() {
  const media = new OutputMedia();
  const requests = [];
  const upstream = http.createServer((req, res) => {
    requests.push({ url: req.url, ...req.headers });
    if (req.url === '/master?secret=1') {
      return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000\nplaylist?secret=2\n');
    }
    if (req.url === '/playlist?secret=2') {
      return res.end('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXTINF:5,\nclip.ts?secret=3\n');
    }
    if (req.url === '/unsafe.m3u8') return res.end('#EXTM3U\n' + base + '/api/status\n');
    if (req.url === '/key') return res.end('key bytes');
    if (req.url === '/clip.ts?secret=3') return res.end('clip bytes');
    if (req.url === '/stream.mp4') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      return res.write('streaming');
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    if (req.headers.range === 'bytes=2-4') {
      res.writeHead(206, { 'Content-Range': 'bytes 2-4/10', 'Content-Length': '3' });
      return res.end('234');
    }
    res.setHeader('Content-Length', '10');
    res.end('0123456789');
  });
  const source = await listen(upstream);
  const app = express();
  const proxy = createProxyRouter();
  let transcode;
  app.use(media.handle);
  app.get('/api/status', (req, res) => res.send('normal route'));
  app.get(['/uploads/video.mp4', '/api/sample-video.mp4', '/api/library/torrent/abc/1/stream.mkv'],
    (req, res) => res.end(req.url));
  app.get('/api/transcode', (req, res) => { transcode = req.query; res.end('mp4'); });
  app.use('/api', proxy);
  const receiver = http.createServer(app);
  const base = await listen(receiver);
  const options = { ip: '127.0.0.1', address: '127.0.0.1', port: receiver.address().port };
  const open = (url, patch = {}) => media.open({ url, mediaType: 'video', ...patch }, options);
  try {
    assert.equal(await (await fetch(base + '/api/status')).text(), 'normal route');
    for (const url of ['/api/status', base + '/api/status', '/api/proxy?url=' + base + '/api/status',
      'http://[::ffff:127.0.0.1]:' + options.port + '/api/status',
      '/uploads/../api/status', '/api/transcode?url=file:///test.mp4', 'webrtc://mirror', 'blob:test']) {
      assert.throws(() => open(url), /无法投屏/);
    }
    const wrongIp = media.open({ url: '/api/sample-video.mp4' }, { ...options, ip: '127.0.0.2' });
    assert.equal((await fetch(wrongIp.url, { headers: { 'X-Forwarded-For': '127.0.0.2' } })).status, 404);
    for (const path of ['/uploads/video.mp4', '/api/sample-video.mp4', '/api/library/torrent/abc/1/stream.mkv']) {
      const item = open(base + path);
      assert.equal(item.mime, path.endsWith('.mkv') ? 'video/x-matroska' : 'video/mp4');
      assert.equal(await (await fetch(item.url)).text(), path);
      assert.equal((await fetch(item.url + '?url=/api/status')).status, 404);
      assert.equal((await fetch(item.url, { method: 'POST' })).status, 405);
    }
    assert.equal(requests.length, 0);
    const expired = open('/api/proxy?url=' + source + '/movie.mp4&headerContext=expired');
    const failure = await fetch(expired.url);
    assert.equal(failure.status, 410);
    assert.match(failure.headers.get('content-type'), /application\/json/);

    const movie = open(source + '/movie.mp4?secret=token', { position: 15 });
    assert.equal(movie.seekable, true);
    assert.equal(movie.offset, 0);
    assert.match(movie.url, /\/api\/output\/media\/[a-f0-9]{48}\/video\.mp4$/);
    const probe = await fetch(movie.url, { method: 'HEAD' });
    assert.equal(probe.headers.get('content-length'), '10');
    assert.equal(probe.headers.get('content-type'), 'video/mp4');
    const partial = await fetch(movie.url, { headers: { Range: 'bytes=2-4', 'If-Range': '"v1"' } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), 'bytes 2-4/10');
    assert.equal(await partial.text(), '234');
    assert.equal(requests.at(-1)['if-range'], '"v1"');
    assert.equal(requests.at(-1).url, '/movie.mp4?secret=token');

    const playlist = mediaHeaders.mediaUrl(source + '/master?secret=1', { Cookie: 'id=private' }, '', 'application/vnd.apple.mpegurl');
    const live = open(playlist, { metadata: { isLive: true } });
    assert.equal(live.seekable, false);
    assert.match(live.url, /video\.m3u8$/);
    assert.equal((await fetch(movie.url)).status, 404);
    const master = await (await fetch(live.url, { headers: { Range: 'bytes=0-' } })).text();
    assert.equal(requests.at(-1).range, undefined);
    const variant = master.trim().split('\n').at(-1);
    assert.match(variant, /\.m3u8$/);
    const body = await (await fetch(variant)).text();
    assert.doesNotMatch(master + body, /secret|headerContext|private|\/api\/proxy/);
    const key = /URI="([^"]+)"/.exec(body)[1];
    const segment = body.trim().split('\n').at(-1);
    assert.equal(await (await fetch(key)).text(), 'key bytes');
    assert.equal(await (await fetch(segment)).text(), 'clip bytes');
    assert.ok(requests.slice(-4).every(req => req.cookie === 'id=private'));
    media.close();
    for (const url of [live.url, variant, key, segment]) assert.equal((await fetch(url)).status, 404);
    assert.equal((await fetch(open(source + '/unsafe.m3u8').url)).status, 502);

    const remux = open(mediaHeaders.mediaUrl(source + '/video', { Cookie: 'id=private' }, source + '/audio'), { position: 14.5 });
    assert.equal(remux.offset, 14.5);
    assert.equal(remux.seekable, false);
    assert.equal((await fetch(remux.url, { method: 'HEAD' })).status, 200);
    assert.equal(transcode, undefined, 'HEAD must not launch FFmpeg');
    assert.equal(await (await fetch(remux.url)).text(), 'mp4');
    assert.equal(transcode.url, source + '/video');
    assert.equal(transcode.audioUrl, source + '/audio');
    assert.equal(transcode.start, '14.5');
    assert.equal(mediaHeaders.get(transcode.headerContext, transcode.url).cookie, 'id=private');
    const tracks = open('/uploads/video.mp4', { audioTrack: 0, burnSubtitle: 2 });
    assert.equal(await (await fetch(tracks.url)).text(), 'mp4');
    assert.deepEqual(transcode, { url: base + '/uploads/video.mp4', audioTrack: '0', burnSubtitle: '2' });
    const stream = open(source + '/stream.mp4');
    const head = await fetch(stream.url, { method: 'HEAD', signal: AbortSignal.timeout(2000) });
    assert.equal(head.status, 200, 'HEAD must finish before an unbounded media stream ends');
    const active = await fetch(stream.url);
    media.close();
    await assert.rejects(active.text());
    console.log('PASS: DLNA media mapping, isolation, ranges, HLS credentials, remux options and revocation');
  } finally {
    media.close();
    proxy.originalCache.close();
    await proxy.adFilter.close();
    receiver.closeAllConnections();
    upstream.closeAllConnections();
    await Promise.all([new Promise(resolve => receiver.close(resolve)), new Promise(resolve => upstream.close(resolve))]);
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; });
