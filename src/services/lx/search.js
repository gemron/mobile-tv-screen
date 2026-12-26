'use strict';

const { createHash } = require('node:crypto');
const { extract } = require('../../content/literals');
const { data, bounded } = require('./http');
const { platforms } = require('./runtime');

const size = 20;
const clean = text => typeof text === 'string' ? text.replace(/<[^>]{0,256}>/g, '').replace(/&(?:nbsp|#160);/gi, ' ')
  .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim().slice(0, 160) : '';
const names = items => Array.isArray(items) ? items.map(i => clean(i?.name)).filter(Boolean).join(' / ') : '';
const code = value => (typeof value === 'string' || typeof value === 'number') && /^[\w-]{1,100}$/.test(value) ? value : '';
const minutes = seconds => [Math.floor(seconds / 60), Math.floor(seconds % 60)].map(x => String(x).padStart(2, '0')).join(':');
const seconds = time => typeof time === 'string' && /^\d+:\d\d$/.test(time) ?
  time.split(':').reduce((n, v) => n * 60 + Number(v), 0) : Number(time);
const allowedCovers = /(?:^|\.)(?:music\.126\.net|gtimg\.cn|kugou\.com|kuwo\.cn|migu\.cn)$/i;

function cover(value) {
  const url = typeof value === 'string' && value.length < 1000 && URL.parse(value);
  if (!url || !/^https?:$/.test(url.protocol) || url.port || url.username || url.password || !allowedCovers.test(url.hostname)) return '';
  url.protocol = 'https:';
  return url.href;
}

function track(source, id, name, artist, album, time, audio, fields = {}, picture) {
  const songmid = code(id), title = clean(name);
  if (!songmid || !title) return null;
  const duration = Math.max(0, Math.min(86400, Math.round(seconds(time)) || 0));
  const singer = clean(artist), albumName = clean(album);
  const types = Object.entries(audio).filter(([, value]) => value).map(([type, value]) => ({
    type, ...(typeof value === 'string' && /^[a-f0-9]{32}$/i.test(value) ? { hash: value } : {}),
  }));
  const info = {
    source, songmid, id: songmid, songId: songmid, name: title, singer, albumName, album: albumName,
    interval: minutes(duration), duration, ...fields,
    types, _types: Object.fromEntries(types.map(item => [item.type, item])),
    meta: { ...fields, songmid, [source]: { id: songmid, ...fields } },
  };
  return {
    id: 'lx-' + createHash('sha256').update(source + ':' + songmid + ':' + (fields.hash || '')).digest('hex').slice(0, 22),
    title, artist: singer, album: albumName, duration, platform: source, provider: platforms[source],
    cover: cover(picture), qualities: types.map(item => item.type), lxInfo: info,
  };
}

function parse(source, body, page) {
  let rows, total, map;
  switch (source) {
    case 'wy':
      rows = body.result?.songs;
      total = body.result?.songCount;
      map = r => track(source, r.id, r.name, names(r.ar || r.artists), r.al?.name || r.album?.name, (r.dt || r.duration) / 1000,
        { '128k': true, '320k': r.h?.br >= 320000, flac: !!r.sq, flac24bit: !!r.hr },
        { albumId: code(r.al?.id || r.album?.id) }, r.al?.picUrl || r.album?.picUrl);
      break;
    case 'tx':
      rows = body.data?.song?.list;
      total = body.data?.song?.totalnum;
      map = r => track(source, r.songmid, r.songname, names(r.singer), r.albumname, r.interval,
        { '128k': +r.size128 > 0, '320k': +r.size320 > 0, flac: +r.sizeflac > 0 },
        { songId: code(r.songid), mid: code(r.songmid), albumId: code(r.albumid), albumMid: code(r.albummid),
          strMediaMid: code(r.strMediaMid || r.media_mid) },
        code(r.albummid) && 'https://y.gtimg.cn/music/photo_new/T002R300x300M000' + r.albummid + '.jpg');
      break;
    case 'kg':
      rows = body.data?.info;
      total = body.data?.total;
      map = r => track(source, r.audio_id || r.hash, r.songname, r.singername, r.album_name, r.duration,
        { '128k': code(r.hash), '320k': code(r['320hash']), flac: code(r.sqhash), flac24bit: code(r.resHash) },
        { hash: code(r.hash), albumId: code(r.album_id), albumAudioId: code(r.album_audio_id) }, r.album_img?.replace?.('{size}', '240'));
      break;
    case 'kw':
      rows = body.abslist;
      total = body.TOTAL;
      map = r => {
        const rid = String(r.MUSICRID || '').replace(/^MUSIC_/, '');
        return track(source, rid, r.SONGNAME || r.NAME, r.ARTIST, r.ALBUM, r.DURATION,
          { '128k': true, '320k': /MP3H/.test(r.FORMATS), flac: /FLAC/.test(r.FORMATS), flac24bit: /HIR|24BIT/.test(r.FORMATS) },
          { rid: code(rid), albumId: code(r.ALBUMID) });
      };
      break;
    case 'mg':
      rows = Array.isArray(body) ? body : body.data?.list;
      map = r => {
        const formats = Array.isArray(r.audioFormats) ? r.audioFormats.map(f => f.formatType) : [];
        return track(source, r.songId, r.songName, names(r.singerList), r.album, r.duration,
          { '128k': true, '320k': formats.includes('HQ'), flac: formats.includes('SQ'), flac24bit: formats.includes('ZQ24') },
          { copyrightId: code(r.copyrightId), albumId: code(r.albumId), contentId: code(r.contentId) }, r.img3);
      };
      break;
    case 'qs':
      rows = Array.isArray(body) ? body : body.list;
      total = rows?.length;
      map = r => track(source, r.id || r.songmid, r.name, r.singer, r.albumName, r.interval, {}, { musicId: code(r.id) });
      break;
  }
  if (!Array.isArray(rows)) {
    if (+total === 0) return { tracks: [], more: false };
    throw new Error('音乐平台暂时没有返回有效结果');
  }
  const tracks = new Map();
  for (const row of rows.slice(0, size)) {
    if (!row || typeof row !== 'object') continue;
    const song = map(row);
    if (song) tracks.set(song.id, song);
  }
  return { tracks: Array.from(tracks.values()), more: page < 30 && tracks.size > 0 &&
    (total == null ? rows.length >= size : Number(total) > page * size) };
}

async function fetchSongs(source, keyword, page, signal, catalogue, read = data) {
  if (source === 'qs') {
    // The Qishui search adapter is part of the signed-off FeiChangDao snapshot.
    if (page > 1) return { tracks: [], more: false };
    return parse(source, await catalogue.run('feichangdao', { action: 'search', source, info: { keyword, page, limit: size } }, signal), page);
  }
  const encoded = encodeURIComponent(keyword);
  let url, options = {};
  switch (source) {
    case 'wy':
      url = 'https://music.163.com/api/cloudsearch/pc';
      options = { method: 'POST', form: { s: keyword, offset: (page - 1) * size, limit: size, type: 1, total: true } };
      break;
    case 'tx': url = 'https://c.y.qq.com/soso/fcgi-bin/client_search_cp?format=json&n=' + size + '&p=' + page + '&w=' + encoded; break;
    case 'kg': url = 'https://mobileservice.kugou.com/api/v3/search/song?format=json&showtype=10&pagesize=' + size + '&page=' + page + '&keyword=' + encoded; break;
    case 'kw': url = 'https://search.kuwo.cn/r.s?ft=music&itemset=web_2013&client=kt&cluster=0&rformat=json&encoding=utf8&ver=mbox&rn=' +
      size + '&pn=' + (page - 1) + '&all=' + encoded; break;
    case 'mg':
      url = 'https://app.u.nf.migu.cn/pc/resource/song/item/search/v1.0?pageSize=' + size + '&pageNo=' + page + '&text=' + encoded;
      options.headers = { referer: 'https://music.migu.cn/', origin: 'https://music.migu.cn' };
      break;
    default: throw new Error('音乐平台无效');
  }
  options.headers ||= { referer: new URL(url).origin + '/' };
  const result = await read(url, options, bounded(signal, 6000));
  if (result.statusCode !== 200) throw new Error('音乐平台返回 HTTP ' + result.statusCode);
  const text = result.bytes.toString('utf8').trim();
  // Kuwo returns a single-quoted data literal. Never execute it as code.
  return parse(source, source === 'kw' ? extract(text, /^/) : JSON.parse(text), page);
}

module.exports = { parse, fetchSongs, size };
