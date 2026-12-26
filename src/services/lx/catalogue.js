'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { data, bounded, request } = require('./http');
const { runScript } = require('./runtime');
const catalogue = require('./catalogue.json');

const entries = new Map(catalogue.map(entry => [entry.key, entry]));
const mirrors = new Set(['gh-proxy.org', 'gh.llkk.cc', 'github.moeyy.xyz', 'ghproxy.cn',
  'gh.api.99988866.xyz', 'ghp.ci', 'ghproxy.net']);
const repo = 'pdone/lx-music-source';
const original = 'https://raw.githubusercontent.com/' + repo + '/main/';
const invalid = () => Object.assign(new Error('只支持 pdone/lx-music-source 目录中的音源，请粘贴原始或加速链接'), { status: 400 });

function parseLink(value) {
  if (typeof value !== 'string' || !value) return null;
  const link = URL.parse(value.trim());
  if (!link) return null;
  const mirror = mirrors.has(link.hostname);
  const inner = link.pathname.slice(1);
  const target = mirror ? URL.parse(inner.startsWith('https://') ? inner : 'https://' + inner) : link;
  const scriptLike = /\.m?js(?:\/)?$/i.test(link.pathname) || link.pathname.includes('/' + repo + '/');
  if (!scriptLike && !(link.hostname === 'github.com' && link.pathname === '/' + repo)) return null;
  if (!target || [link, target].some(url => url.protocol !== 'https:' || url.port || url.username || url.password)) throw invalid();
  if (target.hostname === 'github.com' && /^\/pdone\/lx-music-source\/?(?:tree\/main\/?)?$/.test(target.pathname)) return { key: 'auto' };
  const pathMatch = target.hostname === 'raw.githubusercontent.com' ?
    /^\/pdone\/lx-music-source\/(?:refs\/heads\/)?main\/([a-z]+)\/latest\.js$/.exec(target.pathname) :
    target.hostname === 'github.com' ?
      /^\/pdone\/lx-music-source\/(?:blob|raw)\/(?:refs\/heads\/)?main\/([a-z]+)\/latest\.js$/.exec(target.pathname) : null;
  if (!pathMatch || !entries.has(pathMatch[1])) throw invalid();
  // Rebuild all download URLs, never forwarding credentials, query strings or arbitrary hosts.
  return { key: pathMatch[1], mirror: mirror ? link.hostname : undefined };
}

function verified(bytes, entry) {
  return bytes?.length > 0 && bytes.length <= 1024 * 1024 &&
    createHash('sha256').update(bytes).digest('hex') === entry.sha256;
}

class Catalogue {
  constructor(directory, transport = data) {
    this.directory = directory;
    this.transport = transport;
    this.cached = new Map();
  }

  async download(entry, signal, mirror) {
    const raw = original + entry.key + '/latest.js';
    const accelerated = host => 'https://' + host + '/' + (host === 'gh-proxy.org' ? raw.slice(8) : raw);
    const urls = [...new Set([
      ...(mirrors.has(mirror) ? [accelerated(mirror)] : []),
      raw, accelerated('gh-proxy.org'),
      'https://api.github.com/repos/' + repo + '/git/blobs/' + entry.blob,
    ])];
    let changed = false;
    for (const url of urls) {
      signal.throwIfAborted();
      try {
        const response = await this.transport(url, { timeout: 4500 }, signal, 1536 * 1024);
        if (response.statusCode !== 200) continue;
        let bytes = response.bytes;
        if (url.startsWith('https://api.github.com/')) {
          const blob = JSON.parse(bytes);
          if (blob.sha !== entry.blob || blob.encoding !== 'base64' || typeof blob.content !== 'string') continue;
          bytes = Buffer.from(blob.content, 'base64');
        }
        if (verified(bytes, entry)) return bytes;
        changed = true;
      } catch { signal.throwIfAborted(); }
    }
    throw Object.assign(new Error(changed ? '脚本版本与目录不符，已停止加载，请更新 MobileTV 或切换音源' :
      '暂时无法获取音源，请检查网络或改用加速链接'), { status: 502 });
  }

  async script(key, signal, mirror) {
    const entry = entries.get(key);
    if (!entry) throw invalid();
    signal.throwIfAborted();
    if (this.cached.has(key)) return this.cached.get(key);
    const target = path.join(this.directory, entry.sha256 + '.txt');
    let bytes;
    try {
      const stat = await fs.lstat(target);
      if (stat.isFile() && stat.size <= 1024 * 1024) bytes = await fs.readFile(target);
    } catch {}
    if (!verified(bytes, entry)) {
      bytes = await this.download(entry, signal, mirror);
      signal.throwIfAborted();
      const temp = target + '.' + randomUUID() + '.tmp';
      // A read-only profile can still play from the verified in-memory copy.
      try {
        await fs.mkdir(this.directory, { recursive: true });
        await fs.writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
        await fs.rename(temp, target);
      } catch { await fs.unlink(temp).catch(() => {}); }
    }
    signal.throwIfAborted();
    const script = bytes.toString('utf8');
    this.cached.set(key, script);
    return script;
  }

  async run(key, event, signal, mirror) {
    const script = await this.script(key, signal, mirror);
    return runScript(script, event, { request, signal, timeout: event ? 9800 : 6000 });
  }

  async check(link, signal) {
    if (link.key === 'auto') return {};
    return this.run(link.key, null, bounded(signal, 19000), link.mirror);
  }
}

module.exports = { Catalogue, catalogue, entries, parseLink, verified };
