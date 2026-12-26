'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { crc32 } = require('node:zlib');
const { compatibleAudio } = require('../src/services/music-compat');
const { probeTrack } = require('../src/services/music-source');

const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args], { windowsHide: true, timeout: 10000 });
const pcm = file => ffmpeg('-i', file, '-map', '0:a:0', '-c:a', 'pcm_s32le', '-f', 's32le', 'pipe:1');
const generate = (file, ...args) => ffmpeg('-f', 'lavfi', '-i',
  'aevalsrc=0.27*sin(2*PI*997*t)|0.31*sin(2*PI*331*t):s=96000:d=0.8', ...args, file);

// FFmpeg decodes APE but has no APE encoder. Build a single 3.97 stereo
// silence frame, with its PCM CRC, so this test never needs an external file.
function silentApe() {
  const data = Buffer.alloc(52);
  data.write('MAC ');
  data.writeUInt16LE(3970, 4);
  data.writeUInt16LE(2000, 6);
  data.writeUInt16LE(32, 8); // no embedded WAV header
  data.writeUInt16LE(2, 10);
  data.writeUInt32LE(96000, 12);
  data.writeUInt32LE(1, 24);
  data.writeUInt32LE(4096, 28);
  data.writeUInt32LE(36, 32); // seek table, one frame
  data.writeUInt32LE((crc32(Buffer.alloc(4096 * 4)) >>> 1) + 0x80000000, 36);
  data.writeUInt32LE(3, 40); // both channels silent
  return data;
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'MobileTV audio compatibility '));
  const dir = path.join(root, 'cache');
  const local = path.join(root, '测试 24bit.m4a');
  const upload = path.join(root, 'extensionless-copy');
  const aiff = path.join(root, '测试.aif');
  const ape = path.join(root, '测试.ape');
  try {
    generate(local, '-c:a', 'alac', '-sample_fmt', 's32p');
    fs.copyFileSync(local, upload);
    generate(aiff, '-c:a', 'pcm_s16be');
    fs.writeFileSync(ape, silentApe());
    for (const file of [local, upload, aiff, ape]) {
      const original = fs.readFileSync(file);
      const info = await probeTrack(file, { name: file === upload ? '浏览器上传.m4a' : file });
      const bits = file === aiff || file === ape ? 16 : 24;
      assert.equal(info.bitDepth, bits);
      const out = await compatibleAudio(file, info, { dir });
      assert.ok(path.isAbsolute(out.file) && out.file.endsWith('.flac'));
      const checked = await probeTrack(out.file);
      assert.deepEqual([checked.codec, checked.sampleRate, checked.bitDepth, checked.channels], ['flac', 96000, bits, 2]);
      assert.deepEqual(pcm(out.file), pcm(file), 'decoded PCM samples must match exactly');
      assert.deepEqual(fs.readFileSync(file), original);
      assert.equal(await compatibleAudio(out.file, checked, { dir }), null);
      await out.cleanup();
      await out.cleanup();
      assert.deepEqual(fs.readdirSync(dir), []);
    }
    assert.equal(await compatibleAudio(local, { format: 'M4A', codec: 'aac' }, { dir }), null);
    const info = await probeTrack(local);
    await assert.rejects(compatibleAudio(local, info, { dir, signal: AbortSignal.abort() }), { name: 'AbortError' });
    const controller = new AbortController();
    const watcher = fs.watch(dir, () => controller.abort());
    try {
      await assert.rejects(compatibleAudio(local, info, { dir, signal: controller.signal }), { name: 'AbortError' });
    } finally {
      watcher.close();
    }
    assert.deepEqual(fs.readdirSync(dir), []);
    const spoof = path.join(root, 'playlist.ape');
    fs.writeFileSync(spoof, 'ffconcat version 1.0\nfile extensionless-copy\n');
    await assert.rejects(compatibleAudio(spoof, { format: 'APE' }, { dir }), /无法生成|仅支持/);
    await assert.rejects(compatibleAudio('https://example.invalid/a.m4a', info, { dir }), /本机/);
    const video = path.join(root, 'video.mov');
    ffmpeg('-f', 'lavfi', '-i', 'color=red:s=32x32:d=0.2', '-i', local, '-c:v', 'mjpeg', '-c:a', 'copy', video);
    await assert.rejects(compatibleAudio(video, info, { dir }), /仅支持单条音轨/);
    assert.deepEqual(fs.readdirSync(dir), []);
    console.log('PASS: bit-exact local and uploaded 24-bit 96 kHz ALAC, integer AIFF, APE, cancellation, cleanup and container checks');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
