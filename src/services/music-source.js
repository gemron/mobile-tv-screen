const path = require('path');
const { createGunzip, createBrotliDecompress, createInflate } = require('zlib');
const { webUrl } = require('../content/format');
const { openUpstreamStream, resolveUpstreamHeaders } = require('./proxy');
const { childOutput } = require('./mediaTracks');

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_TRACKS = 1000;
const HLS = 'application/vnd.apple.mpegurl';
const types = {
  mp3: 'audio/mpeg', flac: 'audio/flac', wav: 'audio/wav', aac: 'audio/aac',
  m4a: 'audio/mp4', alac: 'audio/mp4', ogg: 'audio/ogg', oga: 'audio/ogg',
  opus: 'audio/ogg', webm: 'audio/webm', weba: 'audio/webm', wma: 'audio/x-ms-wma',
  aif: 'audio/aiff', aiff: 'audio/aiff', ape: 'audio/x-ape', mka: 'audio/x-matroska',
};
const aliases = {
  'audio/x-flac': 'flac', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/mp3': 'mp3',
  'audio/aacp': 'aac', 'audio/x-m4a': 'm4a', 'audio/opus': 'opus', 'application/ogg': 'ogg',
};
const error = (message, status = 400) => Object.assign(new Error(message), { status });
const number = value => ['number', 'string'].includes(typeof value) && Number.isFinite(+value) && +value > 0 ? +value : 0;
const label = value => typeof value === 'string' ? value.trim().slice(0, 256) : '';

function suffix(name) {
  // A desktop folder or song title may contain a literal #.
  const value = String(name);
  const file = /^https?:\/\//i.test(value) ? value.split(/[?#]/, 1)[0] : value.split('?', 1)[0];
  return /\.([a-z0-9]+)$/i.exec(file)?.[1].toLowerCase() || '';
}

function audioMime(name) {
  const ext = suffix(name);
  return Object.hasOwn(types, ext) ? types[ext] : '';
}

function filename(url) {
  const parsed = new URL(url);
  const name = parsed.pathname.split('/').pop() || parsed.hostname;
  try { return decodeURIComponent(name); } catch { return name; }
}

function audioFormat(name, mime = '') {
  const ext = suffix(name);
  if (ext === 'm3u8' || mime === HLS) return { format: 'HLS', mimeType: HLS };
  const known = Object.hasOwn(aliases, mime) ? aliases[mime] : Object.keys(types).find(key => types[key] === mime);
  const key = Object.hasOwn(types, ext) && (!known || types[known] === types[ext]) ? ext : known;
  return { format: key?.toUpperCase() || '', mimeType: types[key] || '' };
}

function decode(bytes, contentType) {
  const charset = /charset\s*=\s*["']?([^;\s"']+)/i.exec(contentType)?.[1];
  if (charset) {
    try { return new TextDecoder(charset).decode(bytes); } catch {}
  }
  if (bytes[0] === 255 && bytes[1] === 254) return bytes.toString('utf16le');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return new TextDecoder('gb18030').decode(bytes); }
}

// Inspect a prefix even when the response claims to be audio. Some services return
// an HTML login page or a JSON error at a signed .mp3 URL with status 200.
function detectAudio(bytes, name, mime) {
  const head = bytes.subarray(0, 128).toString('latin1');
  if (head.startsWith('fLaC')) return 'flac';
  if (head.startsWith('OggS')) return head.includes('OpusHead') ? 'opus' : 'ogg';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WAVE') return 'wav';
  if (head.slice(4, 11) === 'ftypM4A') return 'm4a';
  if (bytes[0] === 255 && (bytes[1] & 0xe0) === 0xe0 && bytes[1] !== 254) {
    return (bytes[1] & 0xf6) === 0xf0 ? 'aac' : 'mp3';
  }
  if (head.startsWith('ID3')) return mime === 'audio/aac' ? 'aac' : 'mp3';
  if (/^[<[#{]/.test(bytes.subarray(0, 128).toString().trimStart()) || /^(?:text\/|application\/json)/.test(mime)) return '';
  const { format } = audioFormat(name, mime);
  if (format === 'HLS' || (!mime.startsWith('audio/') && mime !== 'application/ogg' && !/[\x00-\x08\x80-\xff]/.test(head))) return '';
  return format.toLowerCase();
}

// Never buffer an entire audio file to import its URL. If a server ignores
// Range, destroy the stream as soon as the first audio bytes identify it.
async function inspect(address, signal, range) {
  const headers = resolveUpstreamHeaders(address);
  if (range) headers.Range = 'bytes=0-4095';
  const { upRes, finalUrl } = await openUpstreamStream(address, headers, 5, signal);
  const { statusCode, headers: response } = upRes;
  let stream = upRes;
  try {
    if (range && [400, 403, 416].includes(statusCode)) return inspect(address, signal, false);
    if (statusCode < 200 || statusCode >= 300) throw error('音乐源返回 HTTP ' + statusCode, 502);
    const url = webUrl(finalUrl);
    const name = filename(url);
    const contentType = response['content-type'] || '';
    const mime = contentType.split(';')[0].trim().toLowerCase();
    if (mime === 'text/html') throw error('地址返回网页，请改用音频直链或歌单地址');
    const extent = /^bytes 0-(\d+)\/(\d+|\*)$/i.exec(response['content-range']);
    const partial = statusCode === 206 && (!extent || extent[2] === '*' || +extent[1] + 1 < +extent[2]);
    const encodings = { gzip: createGunzip, br: createBrotliDecompress, deflate: createInflate };
    const unzip = Object.hasOwn(encodings, response['content-encoding']) && encodings[response['content-encoding']];
    if (unzip) {
      if (range && partial) return inspect(address, signal, false);
      stream = upRes.pipe(unzip());
      upRes.once('error', reason => stream.destroy(reason));
    }
    const chunks = [];
    let size = 0, checked = false;
    for await (const chunk of stream) {
      size += chunk.length;
      chunks.push(chunk);
      if (!checked && (size >= 64 || (size >= 3 && (response['icy-name'] || mime.startsWith('audio/'))))) {
        checked = true;
        const key = detectAudio(Buffer.concat(chunks, Math.min(size, 128)), name, mime);
        if (key) return { url, name, key, response };
        if (range && partial) return inspect(address, signal, false);
      }
      if (size > MAX_BYTES) throw error('音乐歌单超过 2 MiB 限制', 413);
    }
    if (!size) throw error('音乐源返回空内容');
    const bytes = Buffer.concat(chunks);
    if (!checked) {
      const key = detectAudio(bytes, name, mime);
      if (key) return { url, name, key, response };
    }
    if (partial) {
      if (range) return inspect(address, signal, false);
      throw error('未能获取完整歌单，请重试', 502);
    }
    return { url, name, text: decode(bytes, contentType).trim() };
  } finally {
    if (stream !== upRes) stream.destroy();
    upRes.destroy();
  }
}

function parseM3u(text, add) {
  let name = '', info = {};
  for (const line of text.split(/\r\n?|\n/).map(item => item.trim())) {
    if (!line) continue;
    if (/^#PLAYLIST:/i.test(line)) name = label(line.slice(10));
    else if (/^#EXTINF:/i.test(line)) {
      const duration = parseFloat(line.slice(8));
      const title = line.slice(line.indexOf(',') + 1);
      info = { ...info, title: title === line ? '' : title, duration };
    } else if (/^#EXTART:/i.test(line)) info.artist = line.slice(8);
    else if (/^#EXTALB:/i.test(line)) info.album = line.slice(8);
    else if (!line.startsWith('#')) {
      // -1 is also used for files of unknown duration, which should advance
      // automatically after playback. Treat only stream entries as live.
      add(line, { ...info, isLive: info.duration < 0 && !audioMime(line) });
      info = {};
    }
  }
  return name;
}

function parsePls(text, add) {
  const files = new Map();
  for (const line of text.split(/\r\n?|\n/)) {
    const match = /^\s*(file|title|length)(\d+)\s*=\s*(.*)$/i.exec(line);
    if (!match) continue;
    const index = +match[2];
    if (!files.has(index)) files.set(index, {});
    files.get(index)[match[1].toLowerCase()] = match[3].trim();
    if (files.size > MAX_TRACKS) throw error('音乐源最多支持 1000 首', 413);
  }
  for (const [, item] of [...files].sort(([a], [b]) => a - b)) {
    add(item.file, { title: item.title, duration: item.length, isLive: +item.length < 0 });
  }
}

function parseJson(text, add) {
  let root;
  try { root = JSON.parse(text); } catch { throw error('JSON 歌单格式错误'); }
  if (root?.success === false || root?.error || number(root?.code) >= 400) throw error('音乐源未返回有效歌单');
  const list = root?.playlist ?? root?.data?.playlist ?? root?.data ?? root;
  const items = [list, list?.tracks, list?.songs, list?.items, list?.list, list?.music].find(Array.isArray) || [list];
  const display = item => label(item?.name || item);
  for (const item of items) {
    if (typeof item === 'string') { add(item); continue; }
    if (!item || typeof item !== 'object') continue;
    const artist = item.artist ?? item.artists ?? item.singer ?? item.author ?? item.ar;
    add(item.url || item.src || item.file || item.playUrl || item.play_url || item.musicUrl || item.audio?.url || item.audio, {
      title: item.title || item.name || item.songName,
      artist: Array.isArray(artist) ? artist.map(display).filter(Boolean).join(' / ') : display(artist),
      album: display(item.album || item.al),
      duration: number(item.duration) || number(item.duration_ms ?? item.dt) / 1000,
      isLive: item.isLive === true || item.live === true,
      mimeType: label(item.mimeType || item.type).toLowerCase(),
    });
  }
  return label(list?.name || list?.title || root?.name || root?.title);
}

async function readMusicSource(address, { signal } = {}) {
  signal?.throwIfAborted();
  let source;
  try { source = webUrl(address); } catch { throw error('请输入 HTTP 或 HTTPS 音乐源地址'); }
  const timeout = AbortSignal.timeout(15000);
  const bounded = signal ? AbortSignal.any([timeout, signal]) : timeout;
  let result;
  try {
    result = await inspect(source, bounded, !/^(?:m3u8?|pls|json)$/.test(suffix(source)));
  } catch (reason) {
    signal?.throwIfAborted();
    if (timeout.aborted) throw error('音乐源连接超时，请重试', 504);
    throw reason;
  }
  const { url, name, key, response, text } = result;
  const tracks = [];
  function add(raw, info = {}) {
    if (typeof raw !== 'string' || !raw.trim() || raw.length > 8192 || /^[<#]/.test(raw.trim()) || /[\0\r\n]/.test(raw)) return;
    let link;
    try { link = webUrl(raw, url); } catch { return; }
    if (tracks.length >= MAX_TRACKS) throw error('音乐源最多支持 1000 首', 413);
    const file = filename(link);
    tracks.push({
      title: label(info.title) || label(file.replace(/\.[a-z0-9]+$/i, '')),
      artist: label(info.artist), album: label(info.album), url: link,
      duration: number(info.duration), isLive: !!info.isLive,
      ...audioFormat(info.detectedName || file, info.mimeType),
    });
  }

  let title;
  if (key) {
    title = label(response['icy-name']);
    add(source, {
      title: title || name.replace(/\.[a-z0-9]+$/i, ''),
      detectedName: '.' + key,
      mimeType: types[key],
      isLive: !!(title || response['icy-br'] || (!response['content-length'] && !response['content-range'] && !audioMime(name))),
    });
  } else if (text.startsWith('<')) {
    throw error('地址返回网页，请改用音频直链或歌单地址');
  } else if (/^\[playlist\]/i.test(text)) {
    parsePls(text, add);
  } else if (/^[\[{]/.test(text)) {
    title = parseJson(text, add);
  } else if (/^#EXT-X-/im.test(text)) {
    // HLS segment URLs and bitrate variants belong to one playable stream.
    const isLive = !/^#EXT-X-(?:ENDLIST|PLAYLIST-TYPE:VOD|STREAM-INF)/im.test(text);
    let duration = 0;
    if (!isLive) for (const match of text.matchAll(/^#EXTINF:([\d.]+)/gim)) duration += number(match[1]);
    add(source, { title: name.replace(/\.m3u8?$/i, ''), mimeType: HLS, duration, isLive });
  } else if (/^#EXTM3U/i.test(text) || /^https?:\/\//i.test(text) || audioMime(text.split(/\r?\n/, 1)[0])) {
    title = parseM3u(text, add);
  }
  if (!tracks.length) throw error('没有找到可播放的音频，请检查音频直链或歌单格式');
  return { name: title || (tracks.length === 1 ? tracks[0].title : label(name.replace(/\.(m3u8?|pls|json)$/i, ''))), tracks };
}

async function probeTrack(filePath, { signal, name = filePath, input } = {}) {
  signal?.throwIfAborted();
  const track = {
    title: label(path.parse(name).name), artist: '', album: '', duration: 0,
    ...audioFormat(name), sampleRate: 0, bitDepth: 0, bitrate: 0, channels: 0, codec: '',
  };
  try {
    const timeout = AbortSignal.timeout(5000);
    const output = await childOutput('ffprobe', [
      // Restrict both protocols and demuxers. A renamed playlist or concat
      // script must never cause ffprobe to open other local files.
      '-v', 'error', '-protocol_whitelist', input ? 'pipe' : 'file',
      '-format_whitelist', 'aac,aiff,ape,asf,flac,matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,mp3,ogg,wav',
      '-select_streams', 'a:0',
      '-show_entries', 'stream=codec_name,sample_rate,bits_per_sample,bits_per_raw_sample,channels,bit_rate,duration:stream_tags=title,artist,album:format=format_name,duration,bit_rate:format_tags=title,artist,album',
      '-of', 'json', '-i', input ? 'pipe:0' : path.resolve(filePath),
    ], { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, input });
    const { streams, format } = JSON.parse(output);
    const audio = streams?.[0];
    if (!audio) return track;
    const tags = { ...audio.tags, ...format?.tags };
    for (const [key, value] of Object.entries(tags)) {
      if (/^(title|artist|album)$/i.test(key) && label(value)) track[key.toLowerCase()] = label(value);
    }
    track.codec = label(audio.codec_name);
    // Prefer the actual file over its extension, especially for lossless labels.
    const container = format?.format_name;
    const detected = track.codec === 'alac' ? 'alac' : container === 'ogg' && track.codec === 'opus' ? 'opus' :
      container?.startsWith('mov,') ? 'm4a' : container;
    if (Object.hasOwn(types, detected)) {
      track.format = detected.toUpperCase();
      track.mimeType = types[detected];
    }
    track.duration = number(audio.duration) || number(format?.duration);
    track.sampleRate = number(audio.sample_rate);
    track.bitDepth = number(audio.bits_per_raw_sample) || number(audio.bits_per_sample);
    track.bitrate = number(audio.bit_rate) || number(format?.bit_rate);
    track.channels = number(audio.channels);
  } catch {
    // A missing optional binary, damaged tags or an old FFmpeg build should not
    // prevent the browser from trying the original file.
    signal?.throwIfAborted();
  }
  return track;
}

// Inspect only the beginning of the response already streaming to the player.
// Never fetch a second copy, block playback on ffprobe or infer a duration from a prefix.
function observeAudio(stream, { signal, onInfo }) {
  const chunks = [];
  let size = 0;
  const limit = 48 * 1024;
  const finish = () => {
    stream.off('data', collect);
    stream.off('end', finish);
    stream.off('close', finish);
    if (!size || signal.aborted) return;
    probeTrack('', { signal, input: Buffer.concat(chunks, size) }).then(info => {
      if (!signal.aborted && info.codec && info.sampleRate) {
        const { codec, sampleRate, channels, bitDepth, format, bitrate } = info;
        onInfo({ codec, sampleRate, channels, bitDepth, format, bitrate });
      }
    }).catch(() => {});
  };
  const collect = chunk => {
    const part = chunk.subarray(0, limit - size);
    chunks.push(part);
    size += part.length;
    if (size >= limit) finish();
  };
  stream.on('data', collect);
  stream.once('end', finish);
  stream.once('close', finish);
}

module.exports = { readMusicSource, probeTrack, audioMime, observeAudio };
