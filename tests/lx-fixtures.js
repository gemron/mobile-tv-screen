'use strict';

const { Readable } = require('node:stream');
const { parse } = require('../src/services/lx/search');
const { platforms } = require('../src/services/lx/runtime');

const fake = 'https://audio.example.net/sample?signature=private';
const data = {
  wy: { result: { songCount: 22, songs: [
    { id: 21, name: '月光', ar: [{ name: '钢琴家' }], al: { id: 42, name: '夏夜', picUrl: 'http://localhost/private' }, dt: 30000, sq: {}, hr: {} },
    { id: 22, name: '星空', artists: [{ name: '海岸乐队' }], duration: 30000, album: { id: 43 }, sq: {} },
  ] } },
  tx: { data: { song: { list: [{ songid: 33, songmid: 'm_33', songname: '海风', singer: [{ name: '乐队' }], sizeflac: 1234, interval: 30 }] } } },
  kg: { data: { info: [{ audio_id: 51, hash: 'b'.repeat(32), sqhash: 'c'.repeat(32), songname: '清风', singername: '丹青', duration: 30 }] } },
  kw: { abslist: [{ MUSICRID: 'MUSIC_61', SONGNAME: '远方', ARTIST: '乐团', DURATION: 30, FORMATS: 'MP3H|FLAC' }] },
  mg: [{ songId: '71', songName: '山谷', copyrightId: 'cp_7', singerList: [{ name: '晴空' }], duration: '00:30' }],
  qs: [{ id: '7923456789123456789', name: '回声', singer: '合唱团', interval: '00:30' }],
};

function flac(depth = 24, duration = 30) {
  const buf = Buffer.alloc(100);
  buf.write('fLaC');
  buf.writeUIntBE(34, 5, 3);
  buf.writeBigUInt64BE((96000n << 44n) | (1n << 41n) | (BigInt(depth - 1) << 36n) | BigInt(duration * 96000), 18);
  return buf;
}

function fixture(music, buffer = flac()) {
  const calls = { runs: [], loads: [], reads: [], queries: [], failures: new Set(), stalled: new Set() };
  const sleep = signal => new Promise((_, reject) => {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  music.online.fetch = async (platform, keyword, page, signal) => {
    calls.queries.push({ platform, keyword, page });
    if (keyword === '等待') return sleep(signal);
    if (keyword === '分批' && platform === 'mg') await calls.slow;
    if (keyword === '无结果') return { tracks: [], more: false };
    if (keyword === '断线' || (keyword === '部分失败' && platform === 'tx')) throw Error('offline');
    const result = parse(platform, data[platform], page);
    if (page === 2) result.tracks.reverse();
    return result;
  };
  music.online.catalogue.check = async link => {
    calls.loads.push(link);
    return { wy: { qualities: link.key === 'grass' ? ['128k'] : ['128k', '320k', 'flac', 'flac24bit'] } };
  };
  music.online.catalogue.run = async (key, event, signal) => {
    calls.runs.push({ key, event });
    if (calls.stalled.has(key)) return sleep(signal);
    if (calls.failures.has(key)) throw Object.assign(new Error('音源未能解析这首歌'), { status: 502 });
    return fake;
  };
  music.online.transport = async (url, options, signal, media) => {
    if (url !== fake || !media) throw Error('test expected a restricted media request');
    signal.throwIfAborted();
    const range = /^bytes=(\d+)-(\d*)$/.exec(options.headers.range);
    const start = range ? Number(range[1]) : 0;
    const end = Math.min(buffer.length - 1, Number(range?.[2] || buffer.length - 1));
    calls.reads.push({ start, end });
    const response = Readable.from(options.method === 'HEAD' ? [] : [buffer.subarray(start, end + 1)]);
    response.statusCode = range ? 206 : 200;
    if (calls.failNextStream && options.headers.range !== 'bytes=0-8191') {
      calls.failNextStream = false;
      response.statusCode = 503;
    }
    response.headers = {
      'accept-ranges': 'bytes', 'content-length': String(end - start + 1), 'content-type': 'audio/flac',
      'set-cookie': ['private=1'], ...(range && { 'content-range': 'bytes ' + start + '-' + end + '/' + buffer.length }),
    };
    return { url, response };
  };
  return calls;
}

module.exports = { platforms, data, flac, fixture };
