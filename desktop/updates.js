'use strict';

const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const files = require('node:fs/promises');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');
const { downloadFromNpm, mirror, npm } = require('./npm-download');
const { targets, assetKind } = require('./release-target');

const repo = 'gemron/mobile-tv-screen';
const releasePage = 'https://github.com/' + repo + '/releases';
const latestPage = releasePage + '/latest';
const latestRelease = 'https://api.github.com/repos/' + repo + '/releases/latest';
const assetHosts = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const digestPattern = /^[a-f0-9]{64}$/i;
const maxMetadata = 1024 * 1024;
const maxPackage = 2 * 1024 ** 3;
const run = promisify(execFile);

class UpdateError extends Error {}
class RequestError extends UpdateError {}

function isInstalled(directory) {
  const entries = new Set(fs.readdirSync(directory).map(entry => entry.toLowerCase()));
  return [...entries].some(entry => /^unins\d+\.exe$/.test(entry) && entries.has(entry.replace('.exe', '.dat')));
}

function newer(candidate, current) {
  const next = candidate.split('.').map(Number);
  const now = current.split('.').map(Number);
  for (let i = 0; i < next.length; i++) {
    if (next[i] !== now[i]) return next[i] > now[i];
  }
  return false;
}

async function request(fetch, address, signal, asset = false, method = 'GET') {
  for (let redirects = 0; redirects <= 4; redirects++) {
    const url = new URL(address);
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        (asset ? !assetHosts.has(url.hostname) : url.href !== latestRelease)) {
      throw new UpdateError('更新地址校验失败，请重新检查。');
    }
    const response = await fetch(url.href, {
      method, redirect: asset ? 'manual' : 'error', signal, credentials: 'omit',
      headers: { Accept: asset ? '*/*' : 'application/vnd.github+json', 'User-Agent': 'MobileTV-Updater' },
    });
    if (response.ok) return response;
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (asset && response.status >= 300 && response.status < 400 && location) {
      address = new URL(location, url).href;
      continue;
    }
    if (response.status === 403 || response.status === 429) {
      throw new RequestError('GitHub 暂时限制了更新请求，请稍后重试。');
    }
    throw new RequestError('GitHub 更新请求失败（HTTP ' + response.status + '）。');
  }
  throw new UpdateError('更新下载地址重定向次数过多。');
}

async function readSmall(response, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) throw new UpdateError('发布信息的大小超出限制。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function releaseAsset(assets, tag, name, limit) {
  const asset = assets.find(item => item?.name === name);
  const url = releasePage + '/download/' + tag + '/' + name;
  if (asset?.state !== 'uploaded' || asset.browser_download_url !== url ||
      !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > limit) {
    throw new UpdateError('这个版本的更新文件尚未就绪，请稍后重新检查。');
  }
  const digest = asset.digest == null ? null : /^sha256:([a-f0-9]{64})$/i.exec(asset.digest)?.[1]?.toLowerCase();
  if (digest === undefined) throw new UpdateError('GitHub 返回了无效的 SHA-256 校验值。');
  return { name, url, size: asset.size, digest };
}

function manifestEntries(manifest) {
  const entries = [];
  for (const line of manifest.toString('utf8').split(/\r?\n/)) {
    const match = /^([a-f0-9]{64}) [ *](.+)$/i.exec(line);
    if (match) entries.push({ digest: match[1].toLowerCase(), name: match[2] });
  }
  return entries;
}

// The public release redirect and its checksum file remain available when the API quota is exhausted.
async function checkReleasePage(fetch, currentVersion, wanted, target) {
  const signal = AbortSignal.timeout(15000);
  const response = await fetch(latestPage, { redirect: 'manual', signal, credentials: 'omit' });
  await response.body?.cancel();
  const location = response.headers.get('location');
  if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
    throw new RequestError('暂时无法获取版本信息，请稍后重试或前往发布页。');
  }
  const notesUrl = new URL(location, latestPage).href;
  const tag = notesUrl.split('/').at(-1);
  const version = tag.replace(/^v/, '');
  if (notesUrl !== releasePage + '/tag/' + tag || !versionPattern.test(version)) {
    throw new UpdateError('正式版地址校验失败，请重新检查。');
  }
  if (!newer(version, currentVersion)) return null;
  const base = releasePage + '/download/' + tag + '/';
  const url = base + 'SHA256SUMS.txt';
  const manifest = await readSmall(await request(fetch, url, signal, true), maxMetadata);
  const matches = manifestEntries(manifest).filter(item => assetKind(target, version, item.name) === wanted);
  if (matches.length !== 1) throw new UpdateError('更新文件的校验信息缺失或重复，请稍后重新检查。');
  const { digest, name } = matches[0];
  const head = await request(fetch, base + name, signal, true, 'HEAD');
  const size = Number(head.headers.get('content-length'));
  if (!Number.isSafeInteger(size) || size < 1 || size > maxPackage) {
    throw new UpdateError('无法确认更新文件大小，请稍后重新检查。');
  }
  return {
    version, notesUrl,
    asset: { name, url: base + name, size, digest },
    sums: { url, size: manifest.length, digest: createHash('sha256').update(manifest).digest('hex') },
  };
}

async function checkRelease(fetch, currentVersion, kind, target, onFallback) {
  if (!versionPattern.test(currentVersion)) throw new UpdateError('当前版本号无效。');
  const wanted = kind === 'installed' ? 'setup' : 'portable';
  let release;
  try {
    const response = await request(fetch, latestRelease, AbortSignal.timeout(8000));
    release = JSON.parse(await readSmall(response, maxMetadata));
  } catch (error) {
    if (error instanceof UpdateError && !(error instanceof RequestError)) throw error;
    onFallback();
    return checkReleasePage(fetch, currentVersion, wanted, target);
  }
  const tag = release?.tag_name;
  const version = typeof tag === 'string' ? tag.replace(/^v/, '') : '';
  if (release?.draft || release?.prerelease || !versionPattern.test(version)) {
    throw new UpdateError('GitHub 返回的正式版本信息无效。');
  }
  if (!newer(version, currentVersion)) return null;
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const name = assets.map(asset => asset?.name).filter(name => assetKind(target, version, name) === wanted).sort().at(-1);
  return {
    version, notesUrl: releasePage + '/tag/' + tag,
    asset: releaseAsset(assets, tag, name, maxPackage),
    sums: releaseAsset(assets, tag, 'SHA256SUMS.txt', maxMetadata),
  };
}

async function download(fetch, selected, kind, target, folder, onProgress) {
  const { asset, sums } = selected;
  const output = path.join(folder, asset.name);
  const partial = output + '.part';
  const registries = asset.digest ? [['mirror', mirror], ['npm', npm]] : [];
  for (const [source, registry] of registries) {
    onProgress(0, source);
    try {
      await downloadFromNpm({
        fetch, registry, version: selected.version, kind: kind === 'installed' ? 'setup' : 'portable', target,
        size: asset.size, digest: asset.digest, destination: partial,
        onProgress: progress => onProgress(progress, source),
      });
    } catch {
      await files.rm(partial, { force: true });
      continue;
    }
    await files.rename(partial, output);
    return { output, digest: asset.digest };
  }
  onProgress(0, 'github');
  const signal = AbortSignal.timeout(30 * 60 * 1000);
  const manifest = await readSmall(await request(fetch, sums.url, AbortSignal.timeout(20000), true), sums.size);
  const manifestDigest = createHash('sha256').update(manifest).digest('hex');
  if (manifest.length !== sums.size || (sums.digest && sums.digest !== manifestDigest)) {
    throw new UpdateError('校验清单完整性验证失败，请重新检查。');
  }
  const matches = manifestEntries(manifest).filter(entry => entry.name === asset.name);
  const expected = matches[0]?.digest;
  if (matches.length !== 1 || (asset.digest && asset.digest !== expected)) {
    throw new UpdateError('更新包的 SHA-256 校验值缺失或不一致，请重新检查。');
  }
  const response = await request(fetch, asset.url, signal, true);
  const hash = createHash('sha256');
  let received = 0;
  let progress = 0;
  const meter = new Transform({
    transform(chunk, _encoding, done) {
      received += chunk.length;
      if (received > asset.size) return done(new UpdateError('更新包大小与发布信息不一致。'));
      hash.update(chunk);
      const percent = Math.floor(received * 100 / asset.size);
      if (percent > progress) onProgress(progress = percent, 'github');
      done(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body), meter, fs.createWriteStream(partial, { flags: 'wx' }), { signal });
  if (received !== asset.size || hash.digest('hex') !== expected) {
    throw new UpdateError('更新包 SHA-256 校验失败，请重新下载。');
  }
  await files.rename(partial, output);
  return { output, digest: expected };
}

async function extractPortable(archive, folder, version, target) {
  if (target === 'win-x64') {
    const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const command = "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
      '[System.IO.Compression.ZipFile]::ExtractToDirectory($env:MOBILETV_UPDATE_ZIP, $env:MOBILETV_UPDATE_FOLDER)';
    await run(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], {
      env: { ...process.env, MOBILETV_UPDATE_ZIP: archive, MOBILETV_UPDATE_FOLDER: folder },
      windowsHide: true, timeout: 180000,
    });
  } else {
    await run('/usr/bin/tar', ['-xzf', archive, '-C', folder], { timeout: 180000 });
  }
  const root = path.join(folder, path.basename(archive, target === 'win-x64' ? '.zip' : '.tar.gz'));
  const layout = targets[target];
  const info = JSON.parse(await files.readFile(path.join(root, 'build-info.json'), 'utf8'));
  const digest = info?.sha256?.[layout.executable];
  if (info?.version !== version || info.platform !== layout.platform || info.arch !== layout.arch ||
      typeof digest !== 'string' || !digestPattern.test(digest)) {
    throw new UpdateError('便携包内容与发布版本不匹配。');
  }
  await files.access(path.join(root, layout.runtime));
  await files.access(path.join(root, layout.app, 'desktop', 'main.js'));
  await files.unlink(archive);
  return { output: path.join(root, layout.executable), digest: digest.toLowerCase() };
}

async function verifyExecutable({ output, digest }) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(output)) hash.update(chunk);
  if (hash.digest('hex') !== digest) throw new UpdateError('更新文件已发生变化，请重新下载。');
}

function createUpdater({ currentVersion, kind, target = 'win-x64', directory, fetch = globalThis.fetch, onChange = () => {} }) {
  const state = { currentVersion, kind, phase: kind ? 'idle' : 'unsupported' };
  let selected, executable, workFolder, pending;
  const status = () => ({ ...state });
  function change(fields) {
    Object.assign(state, fields);
    onChange(status());
  }
  async function discard() {
    if (!workFolder) return;
    const old = workFolder;
    workFolder = undefined;
    // Only remove a dedicated folder this updater created for an unapplied download.
    await files.rm(old, { recursive: true, force: true }).catch(() => {});
  }
  async function perform(action, apply) {
    if (pending || !kind) return status();
    pending = true;
    try {
      if (action === 'check') {
        change({ phase: 'checking', checkSource: 'api', latestVersion: null, size: null, error: null });
        selected = executable = undefined;
        await discard();
        selected = await checkRelease(fetch, currentVersion, kind, target, () => change({ checkSource: 'page' }));
        change(selected ? { phase: 'available', latestVersion: selected.version, size: selected.asset.size } : { phase: 'current' });
      } else if (action === 'download' && selected && !executable) {
        change({ phase: 'downloading', progress: 0, downloadSource: null, error: null });
        await files.mkdir(directory, { recursive: true });
        workFolder = await files.mkdtemp(path.join(directory, 'v' + selected.version + '-'));
        const verified = await download(fetch, selected, kind, target, workFolder, (progress, downloadSource) => change({ progress, downloadSource }));
        if (kind === 'portable') {
          change({ phase: 'extracting' });
          executable = await extractPortable(verified.output, workFolder, selected.version, target);
        } else {
          executable = verified;
        }
        change({ phase: 'ready' });
      } else if (action === 'apply' && executable) {
        change({ phase: 'applying', error: null });
        try {
          await verifyExecutable(executable);
        } catch {
          executable = undefined;
          await discard();
          throw new UpdateError('更新文件已丢失或发生变化，请重新下载。');
        }
        if (await apply(executable.output, selected.version)) {
          workFolder = undefined;
        } else {
          change({ phase: 'ready' });
        }
      }
    } catch (error) {
      if (!executable) await discard();
      const fallback = {
        check: '暂时无法获取版本信息，请检查网络后重试。',
        download: '下载或解压失败，请检查网络和可用磁盘空间。',
        apply: '无法启动更新，请稍后重试。',
      };
      change({
        phase: executable ? 'ready' : selected ? 'available' : 'idle',
        error: error instanceof UpdateError ? error.message : fallback[action],
      });
    } finally {
      pending = false;
    }
    return status();
  }
  return { status, perform, getNotesUrl: () => selected?.notesUrl || latestPage };
}

module.exports = { createUpdater, isInstalled };
