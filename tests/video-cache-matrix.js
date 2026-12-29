'use strict';

// Desktop integration check: FFmpeg on PATH, MOBILETV_MPV_BIN pointing to mpv
// and the project's Go sidecar in build/tools. Uses loopback only.
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { setTimeout: delay } = require('node:timers/promises');
const castState = require('../src/services/castState');
const { createProxyRouter } = require('../src/services/proxy');

const samples = [
  ['mp4', 'libx264', 426, 240],
  ['3gp', 'mpeg4', 352, 288],
  ['3g2', 'mpeg4', 352, 288],
  ['rm', 'rv20', 352, 288],
  ['avi', 'mpeg4', 640, 360],
  ['asf', 'wmv2', 640, 480],
  ['ogv', 'libtheora', 640, 480],
  ['wmv', 'wmv2', 854, 480],
  ['mpg', 'mpeg2video', 720, 576],
  ['mpeg', 'mpeg2video', 720, 576],
  ['vob', 'mpeg2video', 720, 576],
  ['f4v', 'libx264', 960, 540],
  ['flv', 'libx264', 1280, 720],
  ['mov', 'libx264', 720, 1280],
  ['webm', 'libvpx-vp9', 1280, 720],
  ['webm', 'libvpx', 640, 360],
  ['mp4', 'libaom-av1', 1280, 720],
  ['ts', 'libx264', 1920, 1080],
  ['m2ts', 'libx264', 1920, 1080],
  ['mts', 'libx264', 1280, 720],
  ['m4v', 'libx264', 1920, 1080],
  ['mkv', 'libx265', 2560, 1440],
  ['mp4', 'libx264', 3840, 2160],
  ['mkv', 'libx265', 3840, 2160],
  ['mp4', 'libx265', 3840, 2160, 60, 'yuv420p10le'],
  ['mp4', 'libx264', 7680, 4320],
];

function generate(file, codec, width, height, fps, pixels) {
  const fast = ['libx264', 'libx265'].includes(codec) ? ['-preset', 'ultrafast'] : [];
  if (codec === 'libx265') fast.push('-x265-params', 'pools=2:frame-threads=1:log-level=error');
  if (codec.startsWith('libvpx')) fast.push('-deadline', 'realtime', '-cpu-used', '8');
  if (codec === 'libaom-av1') fast.push('-cpu-used', '8', '-usage', 'realtime');
  if (file.endsWith('.mts')) fast.push('-f', 'mpegts');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
    `testsrc2=size=${width}x${height}:rate=${fps}`, '-frames:v', '8', '-c:v', codec, '-threads', '2',
    ...fast, '-pix_fmt', pixels, file], { windowsHide: true, timeout: 45000 });
}

async function decode(url, width, height) {
  const child = spawn(process.env.MOBILETV_MPV_BIN || 'mpv', [
    '--no-config', '--no-ytdl', '--vo=null', '--ao=null', '--hwdec=no', '--vd-lavc-threads=2',
    '--frames=3', '--untimed', '--term-playing-msg=decoded-${width}x${height}', url,
  ], { windowsHide: true, timeout: 20000 });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk; });
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  assert.equal(code, 0, log);
  assert.ok(log.includes(`decoded-${width}x${height}`), log);
}

async function run() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mobiletv-cache-matrix-'));
  const origin = express();
  let offline = false, requests = 0;
  origin.use((req, res, next) => {
    requests++;
    if (offline) return res.status(503).end();
    next();
  });
  origin.use(express.static(dir, { maxAge: 60000 }));
  const upstream = http.createServer(origin);
  const router = createProxyRouter({ dataDir: dir });
  const app = express();
  app.use('/api', router);
  const proxy = http.createServer(app);
  try {
    await new Promise(resolve => upstream.listen(0, '127.0.0.2', resolve));
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    assert.ok(await router.goSidecar.start());
    for (const [ext, codec, width, height, fps = 25, pixels = 'yuv420p'] of samples) {
      const name = `${width}-${height}-${fps}-${codec}.${ext}`;
      const file = path.join(dir, name);
      generate(file, codec, width, height, fps, pixels);
      const address = `http://127.0.0.2:${upstream.address().port}/${name}`;
      const url = `http://127.0.0.1:${proxy.address().port}/api/proxy?url=${encodeURIComponent(address)}`;
      const snapshot = castState.setMedia({ url: address, mediaType: 'video', protocol: 'Library', metadata: { duration: 8 / fps } });
      router.originalCache.setMedia(snapshot.url, 'PLAYING');
      router.originalCache.setPlaybackInfo({ width, height, duration: 8 / fps }, snapshot.url);
      await delay(50);
      offline = false;
      const first = await fetch(url, { headers: { Range: 'bytes=0-' }, signal: AbortSignal.timeout(15000) });
      assert.equal(first.headers.get('x-media-proxy'), 'go-sidecar', name);
      assert.deepEqual(Buffer.from(await first.arrayBuffer()), fs.readFileSync(file));
      offline = true;
      const before = requests;
      const replay = await fetch(url, { headers: { Range: 'bytes=0-' }, signal: AbortSignal.timeout(15000) });
      assert.deepEqual(Buffer.from(await replay.arrayBuffer()), fs.readFileSync(file));
      await decode(url, width, height);
      if ((ext === 'mp4' && height === 240) || (ext === 'mkv' && height === 2160)) {
        const media = new URL('/api/media/', url);
        const query = '?sessionId=' + snapshot.sessionId;
        const beforeHits = router.cacheCenter.stats().reuse.rangeHits;
        const frame = await fetch(new URL('preview' + query + '&position=0.04', media));
        assert.equal(frame.status, 200, name + ': offline preview');
        assert.equal(Buffer.from(await frame.arrayBuffer()).readUInt16BE(), 0xffd8);
        const tracks = await fetch(new URL('tracks' + query, media));
        assert.equal(tracks.status, 200, name + ': offline track probe');
        assert.equal((await tracks.json()).video.width, width);
        if (ext === 'mp4') {
          const clock = await fetch(new URL('audio-clock' + query, media));
          assert.equal(clock.status, 200);
          assert.equal((await clock.json()).needsSync, false);
        }
        assert.ok(router.cacheCenter.stats().reuse.rangeHits >= beforeHits + 2);
      }
      if (ext === 'mp4' && height === 240) {
        for (const reencode of [0, 1]) {
          const transcode = new URL('/api/transcode', url);
          transcode.searchParams.set('url', address);
          transcode.searchParams.set('reencode', String(reencode));
          const res = await fetch(transcode, { signal: AbortSignal.timeout(15000) });
          assert.equal(res.status, 200);
          const output = Buffer.from(await res.arrayBuffer());
          execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-frames:v', '3', '-f', 'null', '-'],
            { input: output, windowsHide: true, timeout: 15000 });
        }
      }
      assert.equal(requests, before, name + ': replay touched the origin');
      console.log('PASS', name, 'offline replay and decode');
    }
  } finally {
    castState.stop();
    router.originalCache.close();
    proxy.closeAllConnections();
    upstream.closeAllConnections();
    proxy.close();
    upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
