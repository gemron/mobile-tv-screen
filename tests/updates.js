'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { gzipSync } = require('node:zlib');
const tar = require('tar-stream');
const { createUpdater, isInstalled } = require('../desktop/updates');
const { downloadFromNpm, partBytes, partVersion } = require('../desktop/npm-download');
const { releaseTarget, assetKind } = require('../desktop/release-target');

const version = '1.10.0';
const tag = 'v' + version;
const page = 'https://github.com/gemron/mobile-tv-screen/releases';
const latest = 'https://api.github.com/repos/gemron/mobile-tv-screen/releases/latest';
const cdn = 'https://release-assets.githubusercontent.com/test';
const installer = 'MobileTV-' + version + '-Setup-x64.exe';
const portable = 'MobileTV-' + version + '-win-x64-20261129-151233.zip';
const sha = content => createHash('sha256').update(content).digest('hex');

test('desktop and npm select the matching macOS and Linux CPU architecture', async () => {
  for (const [platform, arch, target] of [
    ['darwin', 'x64', 'mac-x64'], ['darwin', 'arm64', 'mac-arm64'],
    ['linux', 'x64', 'linux-x64'], ['linux', 'arm64', 'linux-arm64'],
  ]) {
    assert.equal(releaseTarget(platform, arch), target);
    const filename = 'MobileTV-' + version + '-' + target + '.tar.gz';
    assert.equal(assetKind(target, version, filename), 'portable');
    assert.equal(assetKind('win-x64', version, filename), undefined);
    assert.equal(partVersion(version, 'portable', 1, target), version + '-' + target + '-portable.1');
    const { fetch } = fixture({ name: filename });
    const updater = createUpdater({ currentVersion: '1.9.9', kind: 'portable', target, fetch });
    assert.equal((await updater.perform('check')).latestVersion, version);
    const windows = createUpdater({ currentVersion: '1.9.9', kind: 'portable', fetch });
    assert.match((await windows.perform('check')).error, /尚未就绪/);
  }
  assert.equal(releaseTarget('linux', 'ia32'), undefined);
});

function fixture({ name = installer, body = Buffer.from('installer fixture'), metadata = {}, redirect = cdn } = {}) {
  const sums = Buffer.from(sha(body) + '  ' + name + '\n');
  const asset = (name, value) => ({
    name, state: 'uploaded', size: value.length, digest: 'sha256:' + sha(value),
    browser_download_url: page + '/download/' + tag + '/' + name,
  });
  const binary = asset(name, body);
  const manifest = asset('SHA256SUMS.txt', sums);
  const release = { tag_name: tag, draft: false, prerelease: false, assets: [binary, manifest], ...metadata };
  const calls = [];
  let corrupt = false;
  const fetch = async url => {
    calls.push(url);
    if (url === latest) return Response.json(release);
    if (url === manifest.browser_download_url) return new Response(sums);
    if (url === binary.browser_download_url) return Response.redirect(redirect);
    if (url === cdn) return new Response(corrupt ? Buffer.alloc(body.length) : body);
    throw new Error('Unexpected URL ' + url);
  };
  return { fetch, release, binary, calls, corrupt: value => { corrupt = value; } };
}

async function testDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'MobileTV update test '));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('a limited or unreachable API falls back to the stable release and verifies the download', async t => {
  const directory = await testDirectory(t);
  const release = fixture();
  const calls = [];
  const fetch = async (url, options) => {
    calls.push([url, options.method]);
    if (url === latest) return new Response(null, { status: 403 });
    if (url === page + '/latest') {
      assert.equal(options.redirect, 'manual');
      return Response.redirect(page + '/tag/' + tag);
    }
    if (url === cdn && options.method === 'HEAD') return new Response(null, { headers: { 'Content-Length': release.binary.size } });
    return release.fetch(url);
  };
  const updater = createUpdater({ currentVersion: '1.9.9', kind: 'installed', directory, fetch });
  const state = await updater.perform('check');
  assert.equal(state.checkSource, 'page');
  assert.equal(state.latestVersion, version);
  assert.equal(state.size, release.binary.size);
  assert.equal(updater.getNotesUrl(), page + '/tag/' + tag);
  assert.ok(calls.some(([url, method]) => url === cdn && method === 'HEAD'));
  assert.equal((await updater.perform('download')).phase, 'ready');
  const current = createUpdater({ currentVersion: version, kind: 'installed', fetch: async (url, options) => {
    if (url === latest) throw new TypeError('Network disconnected');
    return fetch(url, options);
  } });
  assert.equal((await current.perform('check')).phase, 'current');
  assert.equal(calls.at(-1)[0], page + '/latest');
});

test('release fallback rejects untrusted redirects, ambiguous files and invalid sizes, and can retry', async () => {
  const notes = page + '/tag/' + tag;
  let redirect = 'https://example.com/tag/' + tag;
  let count = 1;
  const fetch = async url => {
    if (url === latest) return new Response(null, { status: 429 });
    if (url === page + '/latest') return Response.redirect(redirect);
    if (url.endsWith('/SHA256SUMS.txt')) return new Response((sha('x') + '  ' + portable + '\n').repeat(count));
    if (url.endsWith('/' + portable)) return new Response(null, { headers: { 'Content-Length': '0' } });
    throw new Error('Unexpected request ' + url);
  };
  const updater = createUpdater({ currentVersion: '1.9.9', kind: 'portable', fetch });
  for (const invalid of [redirect, notes + '-beta.1', notes + '?extra']) {
    redirect = invalid;
    assert.match((await updater.perform('check')).error, /地址校验/);
    assert.equal(updater.getNotesUrl(), page + '/latest');
  }
  redirect = notes;
  count = 2;
  assert.match((await updater.perform('check')).error, /校验信息/);
  count = 1;
  assert.match((await updater.perform('check')).error, /文件大小/);
  redirect = page + '/tag/v1.9.9';
  assert.equal((await updater.perform('check')).phase, 'current');
  assert.equal(updater.status().error, null);
});

test('stable checks compare numeric versions and reject missing or unexpected assets', async () => {
  const { fetch, release, binary, calls } = fixture();
  const create = currentVersion => createUpdater({ currentVersion, kind: 'installed', fetch });
  assert.equal(create('1.9.9').status().phase, 'idle');
  assert.deepEqual(calls, []);
  assert.equal((await create('1.9.9').perform('check')).latestVersion, version);
  assert.equal((await create(version).perform('check')).phase, 'current');
  assert.equal((await create('2.0.0').perform('check')).phase, 'current');
  const portableUpdater = createUpdater({ currentVersion: '1.9.9', kind: 'portable', fetch });
  assert.match((await portableUpdater.perform('check')).error, /尚未就绪/);
  release.prerelease = true;
  assert.match((await create('1.9.9').perform('check')).error, /正式版本信息无效/);
  release.prerelease = false;
  binary.browser_download_url = 'https://example.com/' + installer;
  assert.match((await create('1.9.9').perform('check')).error, /尚未就绪/);
});

test('installed downloads are deduplicated, verified, retried and rechecked before launch', async t => {
  const directory = await testDirectory(t);
  const release = fixture();
  const states = [];
  const updater = createUpdater({
    currentVersion: '1.9.9', kind: 'installed', directory, fetch: release.fetch, onChange: state => states.push(state),
  });
  release.corrupt(true);
  assert.equal((await updater.perform('check')).phase, 'available');
  const download = updater.perform('download');
  assert.equal((await updater.perform('download')).phase, 'downloading');
  assert.match((await download).error, /SHA-256 校验失败/);
  assert.deepEqual(await fs.readdir(directory), []);
  release.corrupt(false);
  assert.equal((await updater.perform('download')).phase, 'ready');
  assert.ok(states.some(state => state.phase === 'downloading' && state.progress === 100));
  assert.equal(updater.getNotesUrl(), page + '/tag/' + tag);
  let executable;
  assert.equal((await updater.perform('apply', async (file, latestVersion) => {
    assert.equal(path.basename(file), installer);
    assert.equal(latestVersion, version);
    executable = file;
    return false;
  })).phase, 'ready');
  assert.ok(executable);
  await fs.appendFile(executable, 'changed');
  assert.match((await updater.perform('apply', () => assert.fail('Changed installer was offered for launch'))).error, /发生变化/);
  assert.deepEqual(await fs.readdir(directory), []);
  assert.equal(release.calls.filter(url => url === cdn).length, 2);
});

test('downloads reject redirects outside GitHub and mismatched manifest digests', async t => {
  const directory = await testDirectory(t);
  const rejected = 'https://example.com/update';
  const release = fixture({ redirect: rejected });
  const updater = createUpdater({ currentVersion: '1.9.9', kind: 'installed', directory, fetch: release.fetch });
  await updater.perform('check');
  assert.match((await updater.perform('download')).error, /地址校验失败/);
  assert.ok(!release.calls.includes(rejected));
  release.binary.digest = 'sha256:' + '0'.repeat(64);
  await updater.perform('check');
  assert.match((await updater.perform('download')).error, /校验值缺失或不一致/);
  assert.deepEqual(await fs.readdir(directory), []);
});

async function npmPart(body) {
  const pack = tar.pack();
  const chunks = [];
  pack.on('data', chunk => chunks.push(chunk));
  await new Promise((resolve, reject) => {
    pack.once('error', reject);
    pack.once('end', resolve);
    pack.entry({ name: 'package/payload.bin' }, body, () => pack.finalize());
  });
  return gzipSync(Buffer.concat(chunks));
}

test('npm mirror verifies all bytes across versioned parts and validates redirect hosts', async t => {
  const directory = await testDirectory(t);
  const first = Buffer.alloc(partBytes, 21);
  const last = Buffer.from('last part');
  const body = Buffer.concat([first, last]);
  const archives = await Promise.all([npmPart(first), npmPart(last)]);
  const destination = path.join(directory, 'assembled');
  const urls = [];
  await downloadFromNpm({
    version, kind: 'setup', size: body.length, digest: sha(body), destination,
    fetch: async url => {
      urls.push(url);
      const part = url.endsWith(partVersion(version, 'setup', 1) + '.tgz') ? 0 : 1;
      if (url.startsWith('https://registry.npmmirror.com/')) return Response.redirect('https://cdn.npmmirror.com/' + url.split('/').at(-1));
      return new Response(archives[part]);
    },
  });
  assert.equal(urls.length, 4);
  assert.deepEqual(await fs.readFile(destination), body);
  await assert.rejects(downloadFromNpm({
    version, kind: 'setup', size: last.length, digest: sha(last), destination: path.join(directory, 'rejected'),
    fetch: async () => Response.redirect('https://example.com/asset'),
  }), /地址校验失败/);
});

test('desktop uses a matching mirror asset and retries GitHub after a mirror mismatch', async t => {
  const directory = await testDirectory(t);
  const body = Buffer.from('installer fixture');
  let mirrored = await npmPart(body);
  const release = fixture({ body });
  const create = folder => createUpdater({
    currentVersion: '1.9.9', kind: 'installed', directory: folder,
    fetch: url => url.startsWith('https://registry.npmmirror.com/') ? Promise.resolve(new Response(mirrored)) : release.fetch(url),
  });
  const direct = create(path.join(directory, 'mirror'));
  await direct.perform('check');
  assert.equal((await direct.perform('download')).phase, 'ready');
  assert.equal(direct.status().downloadSource, 'mirror');
  assert.ok(!release.calls.includes(cdn));

  const registry = createUpdater({
    currentVersion: '1.9.9', kind: 'installed', directory: path.join(directory, 'npm'),
    fetch: async url => {
      if (url.startsWith('https://registry.npmmirror.com/')) return new Response(null, { status: 404 });
      if (url.startsWith('https://registry.npmjs.org/')) return new Response(mirrored);
      return release.fetch(url);
    },
  });
  await registry.perform('check');
  assert.equal((await registry.perform('download')).phase, 'ready');
  assert.equal(registry.status().downloadSource, 'npm');
  assert.ok(!release.calls.includes(cdn));

  mirrored = await npmPart(Buffer.alloc(body.length, 9));
  const fallback = create(path.join(directory, 'github'));
  await fallback.perform('check');
  assert.equal((await fallback.perform('download')).phase, 'ready');
  assert.equal(fallback.status().downloadSource, 'github');
  assert.ok(release.calls.includes(cdn));
});

test('portable ZIP is extracted to a separate version folder and ready for launch', { skip: process.platform !== 'win32' }, async t => {
  const directory = await testDirectory(t);
  const old = path.join(directory, 'old version');
  const oldExecutable = path.join(old, 'MobileTV.exe');
  await fs.mkdir(old);
  await fs.writeFile(oldExecutable, 'original version');
  assert.equal(isInstalled(old), false);
  await fs.writeFile(path.join(old, 'unins000.exe'), '');
  await fs.writeFile(path.join(old, 'unins000.dat'), '');
  assert.equal(isInstalled(old), true);

  const root = path.join(directory, path.basename(portable, '.zip'));
  const executable = Buffer.from('portable fixture');
  await fs.mkdir(path.join(root, 'runtime'), { recursive: true });
  await fs.mkdir(path.join(root, 'app', 'desktop'), { recursive: true });
  await Promise.all([
    fs.writeFile(path.join(root, 'build-info.json'), JSON.stringify({ version, platform: 'win32', arch: 'x64', sha256: { 'MobileTV.exe': sha(executable) } })),
    fs.writeFile(path.join(root, 'MobileTV.exe'), executable),
    fs.writeFile(path.join(root, 'runtime', 'node.exe'), ''),
    fs.writeFile(path.join(root, 'app', 'desktop', 'main.js'), ''),
  ]);
  const zip = path.join(directory, portable);
  const command = "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
    '[System.IO.Compression.ZipFile]::CreateFromDirectory($env:MOBILETV_TEST_ROOT, $env:MOBILETV_TEST_ZIP, [System.IO.Compression.CompressionLevel]::Optimal, $true)';
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], {
    env: { ...process.env, MOBILETV_TEST_ROOT: root, MOBILETV_TEST_ZIP: zip }, windowsHide: true,
  });
  const { fetch } = fixture({ name: portable, body: await fs.readFile(zip) });
  const updater = createUpdater({ currentVersion: '1.9.9', kind: 'portable', directory: path.join(directory, 'updates'), fetch });
  assert.equal((await updater.perform('check')).phase, 'available');
  const staged = await updater.perform('download');
  assert.equal(staged.phase, 'ready', staged.error);
  let launched = false;
  assert.equal((await updater.perform('apply', async file => {
    assert.equal(path.basename(path.dirname(file)), path.basename(portable, '.zip'));
    assert.deepEqual(await fs.readFile(file), executable);
    assert.equal(await fs.readFile(oldExecutable, 'utf8'), 'original version');
    launched = true;
    return true;
  })).phase, 'applying');
  assert.ok(launched);
});
