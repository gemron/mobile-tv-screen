'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createGunzip } = require('node:zlib');
const tar = require('tar-stream');
const { targets } = require('./release-target');

const packageName = 'mobile-tv-screen';
const partBytes = 48 * 1024 ** 2;
const mirror = 'https://registry.npmmirror.com';
const npm = 'https://registry.npmjs.org';
const allowedHosts = {
  [mirror]: new Set(['registry.npmmirror.com', 'cdn.npmmirror.com']),
  [npm]: new Set(['registry.npmjs.org']),
};

function partVersion(version, kind, number, target = 'win-x64') {
  return version + '-' + target + '-' + kind + '.' + number;
}

function limitBytes(limit) {
  let size = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      size += chunk.length;
      if (size > limit) return done(new Error('npm 更新分片超出大小限制'));
      done(null, chunk);
    },
  });
}

async function requestPart(fetch, registry, version, signal) {
  const headersTimeout = new AbortController();
  const timer = setTimeout(() => headersTimeout.abort(), 12000);
  try {
    let url = new URL(registry + '/' + packageName + '/-/' + packageName + '-' + version + '.tgz');
    for (let redirect = 0; redirect < 4; redirect++) {
      if (url.protocol !== 'https:' || url.username || url.password || url.port || !allowedHosts[registry]?.has(url.hostname)) {
        throw new Error('npm 下载地址校验失败');
      }
      const response = await fetch(url.href, {
        redirect: 'manual', signal: AbortSignal.any([signal, headersTimeout.signal]), credentials: 'omit',
      });
      if (response.ok && response.body) return response.body;
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (response.status < 300 || response.status >= 400 || !location) throw new Error('npm 下载失败（HTTP ' + response.status + '）');
      url = new URL(location, url);
    }
    throw new Error('npm 下载重定向次数过多');
  } finally {
    clearTimeout(timer);
  }
}

async function writePart(body, destination, first, size, count, signal) {
  const extract = tar.extract();
  let found = false;
  let write;
  extract.on('entry', (header, stream, next) => {
    if (header.name !== 'package/payload.bin') {
      stream.on('end', next);
      stream.resume();
      return;
    }
    if (found || header.type !== 'file' || header.size !== size) {
      next(new Error('npm 分片大小或格式不符'));
      return;
    }
    found = true;
    const measure = new Transform({
      transform(chunk, _encoding, done) {
        count(chunk);
        done(null, chunk);
      },
    });
    write = pipeline(stream, measure, fs.createWriteStream(destination, { flags: first ? 'wx' : 'a' }), { signal });
    write.then(() => next(), next);
  });
  const limit = size + 256 * 1024;
  try {
    await pipeline(Readable.fromWeb(body), limitBytes(limit), createGunzip(), limitBytes(limit), extract, { signal });
  } finally {
    await write?.catch(() => {});
  }
  if (!found) throw new Error('npm 包缺少下载分片');
}

async function downloadFromNpm({ fetch = globalThis.fetch, registry = mirror, version, kind, target = 'win-x64', size, digest, destination, onProgress = () => {} }) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) || !Object.hasOwn(targets, target) ||
      (kind !== 'portable' && (target !== 'win-x64' || kind !== 'setup')) ||
      !Number.isSafeInteger(size) || size < 1 || size > 2 * 1024 ** 3 || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new Error('npm 下载清单无效');
  }
  const signal = AbortSignal.timeout(30 * 60 * 1000);
  const hash = createHash('sha256');
  let received = 0;
  let progress = 0;
  const count = chunk => {
    received += chunk.length;
    hash.update(chunk);
    const percent = Math.floor(received * 100 / size);
    if (percent > progress) onProgress(progress = percent);
  };
  const parts = Math.ceil(size / partBytes);
  for (let part = 1; part <= parts; part++) {
    const expected = Math.min(partBytes, size - received);
    const body = await requestPart(fetch, registry, partVersion(version, kind, part, target), signal);
    await writePart(body, destination, part === 1, expected, count, signal);
  }
  if (received !== size || hash.digest('hex') !== digest) throw new Error('npm 下载的文件未通过 SHA-256 校验');
}

module.exports = { packageName, partBytes, partVersion, mirror, npm, downloadFromNpm };
