'use strict';

const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const files = require('node:fs/promises');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');
const { downloadFromNpm } = require('./npm-download');
const { targets, assetKind } = require('./release-target');

const repo = 'gemron/mobile-tv-screen';
const releasePage = 'https://github.com/' + repo + '/releases';
const latestRelease = 'https://api.github.com/repos/' + repo + '/releases/latest';
const assetHosts = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const digestPattern = /^[a-f0-9]{64}$/i;
const maxMetadata = 1024 * 1024;
const maxPackage = 2 * 1024 ** 3;
const run = promisify(execFile);

class UpdateError extends Error {}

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

async function request(fetch, address, signal, asset = false) {
  for (let redirects = 0; redirects <= 4; redirects++) {
    const url = new URL(address);
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        (asset ? !assetHosts.has(url.hostname) : url.href !== latestRelease)) {
      throw new UpdateError('更新地址校验失败，请重新检查。');
    }
    const response = await fetch(url.href, {
      redirect: asset ? 'manual' : 'error', signal, credentials: 'omit',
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
      throw new UpdateError('GitHub 暂时限制了更新请求，请稍后重试。');
    }
    throw new UpdateError('GitHub 更新请求失败（HTTP ' + response.status + '）。');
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

async function checkRelease(fetch, currentVersion, kind, target) {
  const signal = AbortSignal.timeout(20000);
  const response = await request(fetch, latestRelease, signal);
  const release = JSON.parse(await readSmall(response, maxMetadata));
  const tag = release?.tag_name;
  const version = typeof tag === 'string' ? tag.replace(/^v/, '') : '';
  if (release?.draft || release?.prerelease || !versionPattern.test(version) || !versionPattern.test(currentVersion)) {
    throw new UpdateError('GitHub 返回的正式版本信息无效。');
  }
  if (!newer(version, currentVersion)) return null;
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const wanted = kind === 'installed' ? 'setup' : 'portable';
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
  if (asset.digest) {
    onProgress(0, 'mirror');
    let verified = false;
    try {
      await downloadFromNpm({
        fetch, version: selected.version, kind: kind === 'installed' ? 'setup' : 'portable', target,
        size: asset.size, digest: asset.digest, destination: partial,
        onProgress: progress => onProgress(progress, 'mirror'),
      });
      verified = true;
    } catch {
      await files.rm(partial, { force: true });
    }
    if (verified) {
      await files.rename(partial, output);
      return { output, digest: asset.digest };
    }
  }
  onProgress(0, 'github');
  const signal = AbortSignal.timeout(30 * 60 * 1000);
  const manifest = await readSmall(await request(fetch, sums.url, AbortSignal.timeout(20000), true), sums.size);
  const manifestDigest = createHash('sha256').update(manifest).digest('hex');
  if (manifest.length !== sums.size || (sums.digest && sums.digest !== manifestDigest)) {
    throw new UpdateError('校验清单完整性验证失败，请重新检查。');
  }
  const entries = manifest.toString('utf8').split(/\r?\n/).map(line => /^([a-f0-9]{64}) [ *](.+)$/i.exec(line));
  const matches = entries.filter(entry => entry?.[2] === asset.name);
  const expected = matches[0]?.[1].toLowerCase();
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
        change({ phase: 'checking', latestVersion: null, size: null, error: null });
        selected = executable = undefined;
        await discard();
        selected = await checkRelease(fetch, currentVersion, kind, target);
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
        check: '无法检查更新，请确认网络可连接 GitHub 后重试。',
        download: '无法完成下载或解压，请检查 GitHub 连接和可用磁盘空间。',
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
  return { status, perform, getNotesUrl: () => selected?.notesUrl };
}

module.exports = { createUpdater, isInstalled };
