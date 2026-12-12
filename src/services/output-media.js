const { randomBytes, createHash } = require('crypto');
const { isIP } = require('net');
const { hostname } = require('os');
const { getLanInterfaces } = require('../utils/network');

const PREFIX = '/api/output/media/';
const PROXY = '/api/proxy';
const TRANSCODE = '/api/transcode';
const MIMES = {
  mp4: 'video/mp4', m4v: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm',
  mov: 'video/quicktime', avi: 'video/x-msvideo', flv: 'video/x-flv', ts: 'video/mp2t',
  mpg: 'video/mpeg', mpeg: 'video/mpeg', m2ts: 'video/mp2t', wmv: 'video/x-ms-wmv',
  m3u8: 'application/vnd.apple.mpegurl',
};

function invalidMedia() {
  throw Object.assign(new Error('当前内容无法投屏，请选择可播放的视频'), { status: 400 });
}

function parseUrl(raw, base) {
  let url;
  try { url = new URL(raw, base); } catch { invalidMedia(); }
  if (url.username || url.password || !/^(https?|rtsp|rtmp|udp):$/.test(url.protocol)) invalidMedia();
  return url;
}

function isLocal(url, session) {
  let host = url.hostname.replace(/\.$/, '');
  const mapped = /^\[::ffff:([a-f\d]+):([a-f\d]+)\]$/.exec(host);
  if (mapped) {
    const upper = parseInt(mapped[1], 16), lower = parseInt(mapped[2], 16);
    host = [upper >> 8, upper & 255, lower >> 8, lower & 255].join('.');
  }
  return url.protocol === 'http:' && Number(url.port || 80) === session.port &&
    (session.local.has(host) || /^127\./.test(host) || host.endsWith('.localhost'));
}

function localFile(path) {
  return path === '/api/sample-video.mp4' || /^\/uploads\/[\w-]+\.[\w-]+$/.test(path) ||
    /^\/api\/library\/torrent\/[\w-]+\/\d+\/stream\.\w+$/.test(path);
}

function sourceUrl(raw, session) {
  const source = parseUrl(raw);
  if (isLocal(source, session) && !localFile(source.pathname)) invalidMedia();
  return source;
}

function resolveVideo(snap, session) {
  if (!snap?.url || (snap.mediaType && snap.mediaType !== 'video')) invalidMedia();
  const base = 'http://127.0.0.1:' + session.port;
  const input = parseUrl(snap.url, base);
  const local = isLocal(input, session);
  const wrapped = local && [PROXY, TRANSCODE].includes(input.pathname);
  if (local && !wrapped && !localFile(input.pathname)) invalidMedia();
  const source = wrapped ? sourceUrl(input.searchParams.get('url'), session) : input;
  const remote = /^https?:$/.test(source.protocol);
  const live = !!snap.metadata?.isLive;
  const transcode = !remote || (wrapped && input.pathname === TRANSCODE) ||
    snap.streamMode === 'transcode' || snap.audioTrack != null || snap.burnSubtitle != null;
  const mime = String(snap.metadata?.mimeType || '').split(';')[0].trim().toLowerCase();
  const hls = (wrapped && input.searchParams.get('hls') === '1') || /mpegurl/.test(mime) ||
    /\.m3u8?$/i.test(source.pathname) || /[?&](?:type|format)=m3u8(?:&|$)/i.test(source.search);
  const suffix = source.pathname.split('.').pop().toLowerCase();
  const ext = transcode ? 'mp4' : hls ? 'm3u8' : Object.keys(MIMES).find(key => MIMES[key] === mime) ||
    (Object.hasOwn(MIMES, suffix) ? suffix : 'mp4');
  let route = input.pathname;
  let offset = 0;
  if (wrapped || !local || transcode) {
    const params = new URLSearchParams({ url: source.href });
    if (wrapped) {
      for (const key of ['headerContext', 'referer', 'reencode', 'audioTrack', 'burnSubtitle', 'syncAudio']) {
        const value = input.searchParams.get(key);
        if (value && !/[\r\n]/.test(value)) params.set(key, value);
      }
      if (input.searchParams.has('audioUrl')) {
        const audio = sourceUrl(input.searchParams.get('audioUrl'), session);
        if (!/^https?:$/.test(audio.protocol)) invalidMedia();
        params.set('audioUrl', audio.href);
      }
    }
    if (transcode) {
      for (const key of ['audioTrack', 'burnSubtitle']) {
        if (Number.isInteger(snap[key])) params.set(key, snap[key]);
      }
      if (!live) offset = Math.max(0, Math.min(604800, Number(snap.position) || 0));
      if (offset) params.set('start', offset);
    } else if (hls) params.set('hls', '1');
    route = (transcode ? TRANSCODE : PROXY) + '?' + params;
  }
  return { route, ext, mime: MIMES[ext], seekable: !live && !transcode, offset };
}

// The proxy already resolves playlist URIs, headers, keys and variants. Replace only
// its generated links, keeping signed URLs and headerContext off the renderer.
function hidePlaylistLinks(body, session) {
  return body.replace(/\/api\/proxy\?url=[^"\s]+/g, route => {
    const params = new URL(route, session.origin).searchParams;
    const source = sourceUrl(params.get('url'), session);
    if (!/^https?:$/.test(source.protocol)) invalidMedia();
    const ext = params.get('hls') === '1' ? 'm3u8' : /\.(\w{1,6})$/.exec(source.pathname)?.[1] || 'bin';
    const key = session.prefix + createHash('sha256').update(route).digest('hex').slice(0, 32) + '.' + ext;
    // Live playlists rotate indefinitely. Refresh existing entries in insertion order.
    const links = session.links;
    if (links.has(key)) links.delete(key);
    else session.size += route.length;
    links.set(key, route);
    while (links.size > 32768 || session.size > 16 * 1024 * 1024) {
      const oldest = links.keys().next().value;
      session.size -= links.get(oldest).length;
      links.delete(oldest);
    }
    return session.origin + key;
  });
}

class OutputMedia {
  constructor() {
    this.handle = this.handle.bind(this);
    this.session = null;
  }

  open(snap, { address, port, ip }) {
    if (isIP(address) !== 4 || isIP(ip) !== 4 || !Number.isInteger(port) || port < 1 || port > 65535) invalidMedia();
    const session = {
      ip, port, origin: 'http://' + address + ':' + port,
      local: new Set([address, hostname().toLowerCase(), 'localhost', '0.0.0.0', '[::1]', '[::]',
        ...getLanInterfaces().map(item => item.address)]),
      prefix: PREFIX + randomBytes(24).toString('hex') + '/',
      links: new Map(), size: 0, responses: new Set(),
    };
    const { route, ext, mime, seekable, offset } = resolveVideo(snap, session);
    session.path = session.prefix + 'video.' + ext;
    session.route = route;
    session.mime = mime;
    this.close();
    this.session = session;
    return { url: session.origin + session.path, mime, seekable, offset };
  }

  close() {
    const session = this.session;
    this.session = null;
    if (!session) return;
    for (const res of session.responses) if (!res.writableFinished) res.destroy();
    session.links.clear();
  }

  handle(req, res, next) {
    if (!req.url.startsWith(PREFIX)) return next();
    const session = this.session;
    const ip = String(req.socket.remoteAddress).replace(/^::ffff:/i, '');
    if (!session || session.ip !== ip) return res.status(404).end();
    const main = req.url === session.path;
    const route = main ? session.route : session.links.get(req.url);
    if (!route) return res.status(404).end();
    if (!['GET', 'HEAD'].includes(req.method)) return res.status(405).set('Allow', 'GET, HEAD').end();

    // Express 4 parsed the public query before this middleware. Replace both
    // values so no device-supplied parameters can reach the internal handler.
    req.url = route;
    req.query = Object.fromEntries(new URL(route, session.origin).searchParams);
    res.set('Cache-Control', 'no-store');
    if (main && localFile(route)) res.set('Content-Type', session.mime);
    const transcode = route.startsWith(TRANSCODE + '?');
    if (transcode || req.query.hls === '1') {
      delete req.headers.range;
      delete req.headers['if-range'];
      res.set('Accept-Ranges', 'none');
      if (req.method === 'HEAD') return res.type(transcode ? MIMES.mp4 : MIMES.m3u8).end();
    }
    session.responses.add(res);
    res.once('close', () => session.responses.delete(res));
    if (route.startsWith(PROXY + '?')) {
      const send = res.send;
      res.send = function (body) {
        if (typeof body === 'string' && /^\uFEFF?\s*#EXTM3U\b/.test(body)) {
          try { body = hidePlaylistLinks(body, session); }
          catch { return res.status(502).end(); }
        }
        return send.call(this, body);
      };
      const writeHead = res.writeHead;
      res.writeHead = function (...args) {
        const headers = args.at(-1);
        if (headers?.['Content-Type']) {
          headers['Cache-Control'] = 'no-store';
          if (main && /^application\/octet-stream/i.test(headers['Content-Type'])) headers['Content-Type'] = session.mime;
          // The existing proxy fetches GET upstream even on a HEAD probe.
          if (req.method === 'HEAD') process.nextTick(() => { if (!res.writableEnded) res.end(); });
        }
        return writeHead.apply(this, args);
      };
    }
    next();
  }
}

module.exports = { OutputMedia };
