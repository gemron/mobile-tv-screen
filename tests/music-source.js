const assert = require('assert/strict');
const http = require('http');
const { gzipSync } = require('zlib');
const { execFileSync } = require('child_process');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { readMusicSource, probeTrack, audioMime } = require('../src/services/music-source');

async function testProbe() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'MobileTV music '));
  const file = path.join(folder, '原音 24bit.flac');
  const fake = path.join(folder, 'fake.mp3');
  const sample = path.join(folder, 'sample.flac');
  try {
    const missing = await probeTrack(file);
    assert.equal(missing.title, '原音 24bit');
    assert.equal(missing.bitrate, 0);
    assert.equal(missing.mimeType, 'audio/flac');
    await assert.rejects(probeTrack(file, { signal: AbortSignal.abort() }), { name: 'AbortError' });
    execFileSync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1:sample_rate=96000',
      '-ac', '2', '-c:a', 'flac', '-sample_fmt', 's32',
      '-metadata', 'title=无损原音', '-metadata', 'artist=张三', '-metadata', 'album=测试专辑', file,
    ], { windowsHide: true });
    const track = await probeTrack(file);
    assert.deepEqual(track, {
      title: '无损原音', artist: '张三', album: '测试专辑', duration: 1,
      sampleRate: 96000, channels: 2, bitDepth: 24, bitrate: fs.statSync(file).size * 8,
      codec: 'flac', format: 'FLAC', mimeType: 'audio/flac',
    });
    assert.equal((await probeTrack(file, { name: '错误后缀.mp3' })).format, 'FLAC');
    fs.copyFileSync(file, sample);
    fs.writeFileSync(fake, 'ffconcat version 1.0\nfile sample.flac\n');
    const blocked = await probeTrack(fake, { name: '未标记曲目.mp3' });
    assert.equal(blocked.title, '未标记曲目');
    assert.equal(blocked.sampleRate, 0);
    assert.equal(blocked.codec, '');
  } finally {
    fs.rmSync(fake, { force: true });
    fs.rmSync(sample, { force: true });
    fs.rmSync(file, { force: true });
    fs.rmdirSync(folder);
  }
}

async function testSources() {
  let range, closed;
  const stopped = new Promise(resolve => { closed = resolve; });
  const server = http.createServer((req, res) => {
    switch (req.url) {
      case '/signed':
        return res.writeHead(302, { location: '/folder/list.m3u?token=123' }).end();
      case '/folder/list.m3u?token=123':
        return res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync(
          '\ufeff#EXTM3U\r\n#PLAYLIST:中文歌单\r\n#EXTINF:183.5,新歌\r\n#EXTART:歌手\r\n#EXTALB:专辑\r\n../音乐/新歌.flac?t=1\r\n#EXTINF:-1,电台\nradio.m3u8\nfile:///private.wav\njavascript:alert(1)',
        ));
      case '/gbk.m3u':
        return res.end(Buffer.concat([Buffer.from('#EXTM3U\n#EXTINF:0,'), Buffer.from('d6d0cec4', 'hex'), Buffer.from('\n./song.mp3')]));
      case '/utf16.m3u8':
        return res.end(Buffer.from('\ufeff#EXTM3U\n#EXTINF:-1,歌名\n./song.flac\n', 'utf16le'));
      case '/plain.m3u':
        return res.end('First song.opus\nSecond song.ogg');
      case '/playlist.pls':
        return res.end('[playlist]\nTitle2=Song\nFile2=other.ogg\nLength2=222\nFile1=radio\nLength1=-1\nTitle1=Radio\nNumberOfEntries=2');
      case '/music.json':
        return res.end(JSON.stringify({ data: { name: '推荐', songs: [
          { name: '歌', artists: [{ name: '甲' }, '乙'], album: { name: '唱片' }, src: 'song.m4a?url=.mp3', dt: 240000 },
          '/sound.opus', { audio: { url: '/second.wav' } }, { url: 'https://user:pass@bad.test/test.mp3' },
        ] } }));
      case '/hls':
        return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:5.5,\n1.aac\n#EXTINF:4,\n2.aac\n#EXT-X-ENDLIST');
      case '/live.m3u8':
        return res.end('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:52\n#EXTINF:5.5,\n52.ts');
      case '/master.m3u8':
        return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=128000\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=320000\nhigh.m3u8');
      case '/flac':
        range = req.headers.range;
        res.once('close', closed);
        res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': 'bytes 0-4095/90000000' });
        return res.write(Buffer.concat([Buffer.from('fLaC'), Buffer.alloc(128)]));
      case '/opus':
        return res.writeHead(200, { 'content-type': 'audio/ogg' }).end('OggS' + '\0'.repeat(24) + 'OpusHead');
      case '/radio':
        if (req.headers.range) return res.writeHead(416).end();
        return res.writeHead(200, { 'content-type': 'audio/mpeg', 'icy-name': 'FM 99.1' }).write(Buffer.alloc(128, 42));
      case '/partial':
        if (req.headers.range) return res.writeHead(206, { 'content-range': 'bytes 0-4/18' }).end('#EXTM');
        return res.end('#EXTM3U\nsong.mp3\n');
      case '/bad.mp3':
        return res.writeHead(200, { 'content-type': 'audio/mpeg' }).end('<!doctype html><html>login here</html>');
      case '/bad.json':
        return res.end('{"tracks": [ process.exit(1) ]}');
      case '/login.json':
        return res.end('{"code":403,"url":"/login"}');
      case '/empty':
        return res.end('');
      case '/big.m3u':
        return res.end('#EXTM3U\n#' + 'x'.repeat(2 * 1024 * 1024));
      case '/many.m3u':
        return res.end('#EXTM3U\n' + 'song.mp3\n'.repeat(1001));
      case '/wait':
        return res.write('#EXTM3U');
      default:
        return res.writeHead(404).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const read = name => readMusicSource(base + '/' + name);
  try {
    const playlist = await read('signed');
    assert.equal(playlist.name, '中文歌单');
    assert.deepEqual(playlist.tracks, [
      { title: '新歌', artist: '歌手', album: '专辑', duration: 183.5, isLive: false, format: 'FLAC', mimeType: 'audio/flac', url: base + encodeURI('/音乐/新歌.flac?t=1') },
      { title: '电台', artist: '', album: '', duration: 0, isLive: true, format: 'HLS', mimeType: 'application/vnd.apple.mpegurl', url: base + '/folder/radio.m3u8' },
    ]);
    assert.equal((await read('gbk.m3u')).tracks[0].title, '中文');
    assert.equal((await read('utf16.m3u8')).tracks[0].isLive, false);
    assert.equal((await read('plain.m3u')).tracks[0].url, base + '/First%20song.opus');
    const pls = await read('playlist.pls');
    assert.deepEqual(pls.tracks.map(item => [item.title, item.duration, item.isLive]), [['Radio', 0, true], ['Song', 222, false]]);
    const json = await read('music.json');
    assert.equal(json.name, '推荐');
    assert.deepEqual(json.tracks.map(item => item.format), ['M4A', 'OPUS', 'WAV']);
    assert.deepEqual(json.tracks[0], { title: '歌', artist: '甲 / 乙', album: '唱片', duration: 240, isLive: false, format: 'M4A', mimeType: 'audio/mp4', url: base + '/song.m4a?url=.mp3' });
    for (const [source, isLive, duration] of [['hls', false, 9.5], ['live.m3u8', true, 0], ['master.m3u8', false, 0]]) {
      const { tracks } = await read(source);
      assert.equal(tracks.length, 1);
      assert.equal(tracks[0].url, base + '/' + source);
      assert.equal(tracks[0].format, 'HLS');
      assert.equal(tracks[0].isLive, isLive);
      assert.equal(tracks[0].duration, duration);
    }
    assert.equal((await read('flac')).tracks[0].format, 'FLAC');
    assert.equal(range, 'bytes=0-4095');
    await stopped;
    assert.equal((await read('opus')).tracks[0].format, 'OPUS');
    const radio = await read('radio');
    assert.equal(radio.name, 'FM 99.1');
    assert.equal(radio.tracks[0].isLive, true);
    assert.equal(radio.tracks[0].mimeType, 'audio/mpeg');
    assert.equal((await read('partial')).tracks[0].url, base + '/song.mp3');
    await assert.rejects(read('bad.mp3'), /网页/);
    await assert.rejects(read('bad.json'), /JSON/);
    await assert.rejects(read('login.json'), /歌单/);
    await assert.rejects(read('empty'), /空内容/);
    await assert.rejects(read('missing'), /404/);
    await assert.rejects(read('big.m3u'), { status: 413 });
    await assert.rejects(read('many.m3u'), { status: 413 });
    await assert.rejects(readMusicSource('file:///private'), /HTTP/);
    const cancel = new AbortController();
    const pending = readMusicSource(base + '/wait', { signal: cancel.signal });
    setTimeout(() => cancel.abort(), 50);
    await assert.rejects(pending, { name: 'AbortError' });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

(async () => {
  for (const ext of ['flac', 'wav', 'mp3', 'aac', 'm4a', 'ogg', 'opus', 'webm', 'alac']) {
    assert.match(audioMime('file.' + ext.toUpperCase() + '?v=123'), /^audio\//);
  }
  for (const ext of ['html', 'mp4', 'json', 'constructor']) assert.equal(audioMime('file.' + ext), '');
  assert.equal(audioMime('本地目录 #1/歌曲 #2.flac'), 'audio/flac');
  assert.equal(audioMime('https://example.test/music.ogg#song.mp3'), 'audio/ogg');
  await testSources();
  await testProbe();
  console.log('PASS: original audio metadata, bounded stream probes, M3U, PLS, JSON, HLS and cancellation');
})().catch(reason => { console.error(reason); process.exitCode = 1; });
