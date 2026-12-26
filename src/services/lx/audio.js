'use strict';

const { open, collect, bounded } = require('./http');

const invalid = message => Object.assign(new Error(message), { status: 502 });
const bitRates = [[0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160], [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]];
function id3Offset(bytes) {
  if (bytes.length < 10 || bytes.toString('ascii', 0, 3) !== 'ID3') return 0;
  let length = 0;
  for (const byte of bytes.subarray(6, 10)) {
    if (byte > 127) return 0;
    length = length * 128 + byte;
  }
  return length + 10 + (bytes[5] & 16 ? 10 : 0);
}

// Read fast-start MP4 metadata without loading the complete moov atom. Pipes
// with partial data often cannot be probed by FFmpeg until that atom is complete.
function mp4Info(bytes) {
  const result = { format: 'M4A', mimeType: 'audio/mp4' };
  const mdat = bytes.indexOf('mdat');
  if (mdat >= 0) bytes = bytes.subarray(0, mdat);
  if (bytes.includes('vide') || bytes.includes('enca')) return null;
  const movie = bytes.indexOf('mvhd');
  if (movie >= 0 && movie + 36 <= bytes.length) {
    const extended = bytes[movie + 4] === 1;
    const scale = bytes.readUInt32BE(movie + (extended ? 24 : 16));
    const duration = (extended ? Number(bytes.readBigUInt64BE(movie + 28)) : bytes.readUInt32BE(movie + 20)) / scale;
    if (duration > 0 && duration <= 86400) result.duration = duration;
  }
  const audio = bytes.indexOf('mp4a');
  if (audio >= 0 && audio + 32 <= bytes.length) {
    const channels = bytes.readUInt16BE(audio + 20), rate = bytes.readUInt16BE(audio + 28);
    if (channels > 0 && channels <= 8) result.channels = channels;
    if (rate >= 8000) result.sampleRate = rate;
    const esds = bytes.indexOf('esds', audio + 32);
    if (esds >= 0) {
      // DecoderConfigDescriptor, with a 1 to 4 byte variable-length size.
      const end = Math.min(bytes.length - 13, esds + 36);
      for (let i = esds + 8; i < end; i++) {
        if (bytes[i] !== 4) continue;
        let p = i + 1;
        while (p < i + 4 && bytes[p] & 128) p++;
        if (++p > bytes.length - 13 || bytes[p] !== 0x40 || (bytes[p + 1] >> 2) !== 5) continue;
        result.codec = 'aac';
        const rate = bytes.readUInt32BE(p + 9);
        if (rate >= 8000 && rate <= 2000000) result.bitrate = rate;
        break;
      }
    }
  }
  return result;
}

// A file extension and an API's quality label don't establish the actual codec.
// Read only the beginning of the file or the first audio frame after a large tag.
function inspect(bytes) {
  const offset = id3Offset(bytes);
  if (offset) bytes = bytes.subarray(offset);
  if (bytes.length < 32) return null;
  const header = bytes.subarray(0, 64).toString('latin1');
  if (header.startsWith('fLaC') && (bytes[4] & 127) === 0 && bytes.readUIntBE(5, 3) === 34) {
    const info = bytes.readBigUInt64BE(18);
    const sampleRate = Number(info >> 44n);
    const channels = Number(info >> 41n & 7n) + 1;
    const bitDepth = Number(info >> 36n & 31n) + 1;
    const samples = Number(info & 0xfffffffffn);
    if (!sampleRate || bitDepth < 4) return null;
    return { format: 'FLAC', codec: 'flac', mimeType: 'audio/flac', sampleRate, channels, bitDepth,
      ...(samples && { duration: samples / sampleRate }) };
  }
  if (header.startsWith('OggS')) {
    if (header.includes('OpusHead')) return { format: 'OPUS', codec: 'opus', sampleRate: 48000, mimeType: 'audio/ogg' };
    const vorbis = header.indexOf('\x01vorbis');
    if (vorbis < 0 || vorbis + 24 > bytes.length) return null;
    const bitrate = bytes.readInt32LE(vorbis + 20);
    return { format: 'OGG', codec: 'vorbis', mimeType: 'audio/ogg', sampleRate: bytes.readUInt32LE(vorbis + 12),
      channels: bytes[vorbis + 11], ...(bitrate > 0 && { bitrate }) };
  }
  if (header.startsWith('RIFF') && header.slice(8, 12) === 'WAVE' && header.slice(12, 16) === 'fmt ' && bytes.length >= 36) {
    return { format: 'WAV', mimeType: 'audio/wav', sampleRate: bytes.readUInt32LE(24), channels: bytes.readUInt16LE(22),
      bitDepth: bytes.readUInt16LE(34), bitrate: bytes.readUInt32LE(28) * 8 };
  }
  if (/^ftyp(?:M4A |isom|mp42|mp41|M4B )/.test(header.slice(4))) return mp4Info(bytes);
  if (bytes[0] !== 255 || (bytes[1] & 224) !== 224) return null;
  if ((bytes[1] & 246) === 240) return { format: 'AAC', codec: 'aac', mimeType: 'audio/aac' };
  const version = (bytes[1] >> 3) & 3;
  if (version === 1 || (bytes[1] & 6) !== 2) return null;
  const bitrate = bitRates[version === 3 ? 1 : 0][bytes[2] >> 4] * 1000;
  const sampleRate = [44100, 48000, 32000][bytes[2] >> 2 & 3] / (version === 3 ? 1 : version === 2 ? 2 : 4);
  if (!sampleRate || !bitrate) return null;
  return { format: 'MP3', codec: 'mp3', mimeType: 'audio/mpeg', sampleRate, bitrate, channels: bytes[3] >> 6 === 3 ? 1 : 2 };
}

function matches(info, quality) {
  if (quality === 'flac24bit') return info.codec === 'flac' && info.bitDepth >= 24;
  if (quality === 'flac') return info.codec === 'flac';
  if (quality === '320k') return info.codec === 'flac' || info.bitrate >= 320000;
  if (quality === '128k') return info.codec === 'flac' || info.bitrate >= 128000;
  return true;
}

async function probe(link, track, signal, transport = open) {
  if (typeof link !== 'string' || !/^https?:\/\//i.test(link)) throw invalid('音源未返回音频链接');
  const timer = bounded(signal, track.platform === 'qs' ? 9000 : 5000);
  const prefix = async (start, range) => {
    const headers = range ? { range: 'bytes=' + start + '-' + (start + 8191) } : {};
    const { response, url } = await transport(link, { headers }, timer, true);
    if (range && !start && [400, 403, 416].includes(response.statusCode)) {
      response.destroy();
      return prefix(0, false);
    }
    if (![200, 206].includes(response.statusCode) || (start && response.statusCode !== 206)) {
      response.destroy();
      throw invalid('音源返回 HTTP ' + response.statusCode);
    }
    const contentRange = /^bytes (\d+)-\d+\/(\d+|\*)$/i.exec(response.headers['content-range']);
    if (response.statusCode === 206 && (!contentRange || +contentRange[1] !== start)) {
      response.destroy();
      throw invalid('音频分段响应无效');
    }
    const size = response.statusCode === 200 ? Number(response.headers['content-length']) : Number(contentRange[2]);
    return { bytes: await collect(response, 8192, true), size, url };
  };
  let result = await prefix(0, true);
  const offset = id3Offset(result.bytes);
  if (offset && offset + 32 > result.bytes.length && offset < 16 * 1024 * 1024) result = await prefix(offset, true);
  const info = inspect(result.bytes);
  if (!info) throw invalid('返回的内容无法识别为音频');
  const { size } = result;
  const cbr = info.codec === 'mp3' && !/Xing|VBRI/.test(result.bytes.subarray(0, 512).toString('latin1'));
  const duration = info.duration || (cbr && size > 0 ? (size - offset) * 8 / info.bitrate : 0);
  if (track.duration > 65 && duration > 0 && duration < 45 && duration < track.duration * 0.6)
    throw invalid('音源只返回了试听片段');
  if (duration && track.duration && Math.abs(duration - track.duration) > Math.max(16, track.duration * 0.12))
    throw invalid('音源返回的录音时长不匹配');
  return { url: result.url, info };
}

async function stream(music, item, req, res) {
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  const timer = setTimeout(() => controller.abort(), 13000);
  let response;
  try {
    const transport = music.online.transport || open;
    const result = await transport(item.url, { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers: { range: req.headers.range } }, controller.signal, true);
    clearTimeout(timer);
    response = result.response;
    if (item !== music.active) throw invalid('歌曲已切换');
    if (![200, 206, 416].includes(response.statusCode) || /(?:text\/html|application\/json)/i.test(response.headers['content-type'])) throw invalid('音源不可用');
    res.status(response.statusCode);
    res.type(item.info.mimeType);
    for (const header of ['content-length', 'content-range', 'accept-ranges', 'content-encoding']) {
      if (response.headers[header]) res.set(header, response.headers[header]);
    }
    if (req.method === 'GET' && (response.statusCode === 200 || /^bytes 0-/.test(response.headers['content-range'])))
      music.observe(item, response);
    response.once('error', () => res.destroy());
    res.once('close', () => response.destroy());
    response.pipe(res);
  } catch {
    response?.destroy();
    if (!res.destroyed && !res.headersSent) res.sendStatus(502);
  } finally { clearTimeout(timer); }
}

module.exports = { inspect, matches, probe, stream };
