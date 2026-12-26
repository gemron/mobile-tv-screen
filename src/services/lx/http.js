'use strict';

// All LX traffic, including redirects, probes and the final audio stream, uses
// this transport. It has no access to browser sessions or the film proxy.
const http = require('node:http');
const https = require('node:https');
const { lookup } = require('node:dns/promises');
const { isIP, BlockList } = require('node:net');
const { createGunzip, createInflate, createBrotliDecompress } = require('node:zlib');

const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';
const denied = new BlockList();
for (const group of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
  '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24',
  '203.0.113.0/24', '224.0.0.0/3', '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20']) {
  const [address, size] = group.split('/');
  denied.addSubnet(address, Number(size), isIP(address) === 6 ? 'ipv6' : 'ipv4');
}
const blocked = () => Object.assign(new Error('音源请求仅支持公网 HTTP(S) 地址'), { status: 400 });
const unreachable = () => Object.assign(new Error('音乐服务连接失败，请稍后重试'), { status: 502 });
const cache = new Map();

function publicAddress(ip) {
  const family = isIP(ip);
  if (family === 4) return !denied.check(ip, 'ipv4');
  return family === 6 && /^[23][0-9a-f]{3}:/i.test(ip) && !denied.check(ip, 'ipv6');
}

function address(value, media = false) {
  if (typeof value !== 'string' || value.length > 8192 || /[\0-\x1f\\]/.test(value)) throw blocked();
  const parsed = URL.parse(value);
  if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password ||
      (parsed.port && parsed.port !== '8928' && !(media && parsed.port === '46000'))) throw blocked();
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isIP(hostname) ? !publicAddress(hostname) :
      (!hostname.includes('.') || /(?:^|\.)(?:localhost|local|home|lan|internal|invalid|test|onion|arpa)\.?$/i.test(hostname))) throw blocked();
  parsed.hash = '';
  return parsed;
}

async function resolvePublic(host, signal) {
  const ip = host.replace(/^\[|\]$/g, '');
  if (isIP(ip)) {
    if (!publicAddress(ip)) throw blocked();
    return { address: ip, family: isIP(ip) };
  }
  const saved = cache.get(host);
  if (saved?.expires > Date.now()) return saved.target;
  signal.throwIfAborted();
  let cancel;
  const aborted = new Promise((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  let answers;
  try { answers = await Promise.race([lookup(host, { all: true }), aborted]); }
  finally { signal.removeEventListener('abort', cancel); }
  if (!answers.length || answers.some(item => !publicAddress(item.address))) throw blocked();
  const target = answers.find(item => item.family === 4) || answers[0];
  if (cache.size >= 256) cache.delete(cache.keys().next().value);
  cache.set(host, { target, expires: Date.now() + 45000 });
  return target;
}

function cleanHeaders(input) {
  const result = { 'user-agent': ua, 'accept-encoding': 'identity' };
  if (!input || typeof input !== 'object') return result;
  for (const [key, value] of Object.entries(input).slice(0, 40)) {
    const name = key.toLowerCase();
    if (!/^(?:accept|accept-language|user-agent|referer|origin|range|content-type|channel|version|x-(?:api-key|request-key|request-id|requested-with|card-key|client|sig))$/.test(name)) continue;
    if (typeof value !== 'string' || value.length > 2048 || /[^\x20-\x7e]/.test(value)) continue;
    if (name === 'range' && !/^bytes=\d*-\d*$/i.test(value)) continue;
    result[name] = value;
  }
  return result;
}

function makeBody(options, headers) {
  const { body, form } = options;
  let text;
  if (form && typeof form === 'object') {
    text = new URLSearchParams(form).toString();
    headers['content-type'] ||= 'application/x-www-form-urlencoded';
  } else if (body && typeof body === 'object') {
    text = JSON.stringify(body);
    headers['content-type'] ||= 'application/json';
  } else text = typeof body === 'string' ? body : '';
  if (Buffer.byteLength(text) > 96 * 1024) throw blocked();
  headers['content-length'] = String(Buffer.byteLength(text));
  return text;
}

const redirects = new Set([301, 302, 303, 307, 308]);
async function open(addressText, options = {}, signal, media = false) {
  // Qishui can redirect to a public CDN on 46000. Only our media reader may
  // follow it. Never take this flag from a script's request options.
  let url = address(addressText, media);
  let method = String(options.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD', 'POST'].includes(method) || (media && method === 'POST')) throw blocked();
  let headers = cleanHeaders(options.headers);
  let body = method === 'POST' ? makeBody(options, headers) : undefined;
  for (let hop = 0; hop <= 4; hop++) {
    signal.throwIfAborted();
    const ip = await resolvePublic(url.hostname, signal);
    signal.throwIfAborted();
    const transport = url.protocol === 'https:' ? https : http;
    const response = await new Promise((resolve, reject) => {
      // Connect to the vetted address without repeating DNS during the request.
      const req = transport.request(url, {
        method, headers, signal, agent: false, autoSelectFamily: false, family: ip.family,
        lookup: (_host, _options, cb) => cb(null, ip.address, ip.family),
      }, res => {
        // Audio playback may be paused while the browser has enough buffered.
        // Limit time to the first response, not user-controlled playback.
        req.setTimeout(0);
        res.on('error', () => {});
        resolve(res);
      });
      req.on('error', reject);
      req.setTimeout(12000, () => req.destroy(unreachable()));
      req.end(body);
    });
    if (!redirects.has(response.statusCode) || !response.headers.location) return { response, url: url.href };
    response.destroy();
    const next = address(new URL(response.headers.location, url).href, media);
    if (method === 'POST' && ![307, 308].includes(response.statusCode)) {
      method = 'GET';
      body = undefined;
      delete headers['content-length'];
      delete headers['content-type'];
    }
    if (next.origin !== url.origin) {
      if (body !== undefined) throw blocked();
      headers = cleanHeaders({ range: headers.range });
    }
    url = next;
  }
  throw unreachable();
}

async function collect(response, limit, prefix = false) {
  const unpack = { gzip: createGunzip, deflate: createInflate, br: createBrotliDecompress };
  const encoding = response.headers['content-encoding'];
  let stream = response;
  try {
    if (Object.hasOwn(unpack, encoding)) {
      stream = response.pipe(unpack[encoding]());
      response.once('error', error => stream.destroy(error));
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of stream) {
      if (size + chunk.length > limit && !prefix) throw new Error('音乐服务返回的数据过大');
      const part = chunk.subarray(0, limit - size);
      chunks.push(part);
      size += part.length;
      if (prefix && size >= limit) break;
    }
    return Buffer.concat(chunks, size);
  } finally {
    if (stream !== response) stream.destroy();
    response.destroy();
  }
}

function bounded(signal, ms) {
  const deadline = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

async function data(url, options = {}, signal, limit = 1024 * 1024) {
  const timeout = Math.min(10000, Math.max(500, Math.round(+options.timeout || 8500)));
  const { response, url: final } = await open(url, options, bounded(signal, timeout));
  const { statusCode, headers } = response;
  const audio = /^(?:audio\/|video\/|application\/octet-stream)/i.test(headers['content-type']);
  const bytes = await collect(response, audio ? Math.min(2048, limit) : limit, audio);
  return { statusCode, headers, bytes, url: final };
}

async function request(url, options, signal) {
  const result = await data(url, options || {}, signal);
  const headers = {};
  for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'date', 'location', 'last-modified']) {
    if (typeof result.headers[key] === 'string') headers[key] = result.headers[key];
  }
  let body = result.bytes.toString('utf8').replace(/^\ufeff/, '');
  if (/json/i.test(headers['content-type'])) {
    try { body = JSON.parse(body); } catch {}
  }
  return { statusCode: result.statusCode, headers, body, url: result.url };
}

module.exports = { publicAddress, address, cleanHeaders, open, collect, bounded, data, request };
