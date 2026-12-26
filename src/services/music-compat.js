'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { childOutput } = require('./mediaTracks');

const MAX_BYTES = 1024 * 1024 * 1024;
const fail = (message, status = 415) => Object.assign(new Error(message), { status });

function container(info) {
  const codec = String(info?.codec || '').toLowerCase();
  const format = String(info?.format || '').toLowerCase();
  if (codec === 'alac' || format === 'alac') return 'mov';
  if (codec === 'ape' || format === 'ape') return 'ape';
  if (format === 'aiff' || format === 'aif') return 'aiff';
  return null;
}

// Force the demuxer even for extensionless uploads. A renamed playlist must
// never open a second file or a network stream. MOV external tracks stay off.
function input(file, kind) {
  return [
    '-v', 'error', '-max_alloc', '67108864', '-protocol_whitelist', 'file',
    '-probesize', '4194304', '-analyzeduration', '3000000', '-threads', '1', '-f', kind,
    ...(kind === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
    '-i', file,
  ];
}

async function inspect(file, kind, signal) {
  const result = await childOutput('ffprobe', [
    '-show_entries', 'stream=codec_type,codec_name,sample_rate,channels,bits_per_sample,bits_per_raw_sample,duration_ts,time_base:stream_disposition=attached_pic',
    '-of', 'json', ...input(file, kind),
  ], { signal, maxBytes: 32768 });
  const tracks = JSON.parse(result).streams?.filter(s => !(s.codec_type === 'video' && s.disposition?.attached_pic));
  const audio = tracks?.[0];
  const expected = { mov: /^alac$/, ape: /^ape$/, aiff: /^pcm_[su]\d+(?:be|le)?$/, flac: /^flac$/ };
  if (tracks?.length !== 1 || audio.codec_type !== 'audio' || !expected[kind].test(audio.codec_name))
    throw fail('仅支持单条音轨的 ALAC、APE 或整数 PCM AIFF 音乐文件');
  const rate = Number(audio.sample_rate), channels = Number(audio.channels);
  const bits = Number(audio.bits_per_raw_sample) || Number(audio.bits_per_sample);
  const [num, den] = String(audio.time_base).split('/').map(Number);
  const samples = Math.round(Number(audio.duration_ts) * num * rate / den);
  if (![16, 24, 32].includes(bits) || !Number.isSafeInteger(samples) || samples < 1 ||
      !(rate > 0 && rate <= 655350 && channels >= 1 && channels <= 8))
    throw fail('无法保证保留这首歌曲的原始位深、采样率或声道，请改用原生支持的无损格式');
  if (samples * channels * (bits / 8) > MAX_BYTES) throw fail('音频展开后超过 1 GiB，无法生成兼容副本', 413);
  return { rate, channels, bits, samples };
}

async function compatibleAudio(file, info, { signal, dir } = {}) {
  signal?.throwIfAborted();
  const kind = container(info);
  if (!kind) return null;
  if (!path.isAbsolute(file) || /^[\\/]{2}/.test(file)) throw fail('请选择本机音频文件');
  const deadline = AbortSignal.timeout(75000);
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let cleanup;
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || !stat.size) throw fail('音频文件为空或不可用');
    if (stat.size > MAX_BYTES) throw fail('音频文件超过 1 GiB，无法生成兼容副本', 413);
    const original = await inspect(file, kind, bounded);
    const parent = path.resolve(dir);
    await fs.mkdir(parent, { recursive: true });
    const folder = await fs.mkdtemp(path.join(parent, 'flac-'));
    cleanup = () => fs.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    const output = path.join(folder, 'audio.flac');
    await childOutput('ffmpeg', [
      '-nostdin', '-n', '-xerror', '-filter_threads', '1', '-err_detect', 'crccheck+explode', ...input(file, kind),
      '-map', '0:a:0', '-vn', '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
      '-c:a', 'flac', '-compression_level', '1', '-threads', '1',
      '-sample_fmt', original.bits === 16 ? 's16' : 's32', '-bits_per_raw_sample', String(original.bits),
      ...(original.bits === 32 ? ['-strict', 'experimental'] : []),
      '-fs', String(MAX_BYTES), '-f', 'flac', output,
    ], { signal: bounded });
    // FFmpeg may exit successfully after reaching -fs or choosing a lower
    // precision. Check the finished stream before handing it to the player.
    const converted = await inspect(output, 'flac', bounded);
    bounded.throwIfAborted();
    if (Object.keys(original).some(key => original[key] !== converted[key]))
      throw fail('无损副本的音频参数或长度与原文件不一致，已停止播放');
    return { file: output, cleanup };
  } catch (error) {
    await cleanup?.().catch(() => {});
    signal?.throwIfAborted();
    if (deadline.aborted) throw fail('生成无损兼容副本超时，请稍后重试', 504);
    if (error.status === 503) throw fail('缺少 FFmpeg 或 FFprobe，请检查程序安装目录', 503);
    if ([413, 415].includes(error.status)) throw error;
    throw fail('无法生成无损兼容副本，请检查音频文件、写入权限和可用空间');
  }
}

module.exports = { compatibleAudio };
