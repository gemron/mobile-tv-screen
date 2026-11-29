'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const files = require('node:fs/promises');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { packageName, partBytes, partVersion, npm } = require('../desktop/npm-download');
const { targets, assetKind } = require('../desktop/release-target');
const { version, author, repository, homepage, bugs, license, dependencies } = require('../package.json');

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const output = path.join(dist, 'npm', version);
const packLimit = 64 * 1024 ** 2;
const metadata = { name: packageName, author, repository, homepage, bugs, license };

async function pack(stage, manifest, readme) {
  await files.writeFile(path.join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  await files.copyFile(path.join(root, 'LICENSE'), path.join(stage, 'LICENSE'));
  await files.copyFile(path.join(root, 'THIRD_PARTY_NOTICES.md'), path.join(stage, 'THIRD_PARTY_NOTICES.md'));
  await files.writeFile(path.join(stage, 'README.md'), readme);
  const result = execFileSync(process.execPath, [process.env.npm_execpath, 'pack', stage, '--pack-destination', output, '--ignore-scripts', '--json'], {
    encoding: 'utf8', windowsHide: true, timeout: 120000,
  });
  const [archive] = JSON.parse(result);
  if (archive.size > packLimit) throw new Error('npm package exceeds artifact size budget: ' + archive.filename);
  console.log(archive.filename + ' (' + (archive.size / 1024 ** 2).toFixed(1) + ' MiB)');
  return archive.filename;
}

async function packArtifact(work, { target, kind, file, digest }, input, published) {
  const name = path.basename(file);
  if (path.dirname(file) !== input || assetKind(target, version, name) !== kind) {
    throw new Error('Unexpected release asset path: ' + file);
  }
  const { size } = await files.stat(file);
  if (!size || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid asset metadata: ' + name);
  const hash = createHash('sha256');
  const stage = path.join(work, target + '-' + kind);
  const { platform, arch } = targets[target];
  await files.mkdir(stage);
  for (let start = 0, part = 1; start < size; start += partBytes, part++) {
    const end = Math.min(size, start + partBytes) - 1;
    await pipeline(
      fs.createReadStream(file, { start, end }),
      new Transform({ transform(chunk, _encoding, done) { hash.update(chunk); done(null, chunk); } }),
      fs.createWriteStream(path.join(stage, 'payload.bin')),
    );
    const archive = await pack(stage, {
      ...metadata, version: partVersion(version, kind, part, target), os: [platform], cpu: [arch],
      description: 'MobileTV ' + target + ' ' + kind + ' download component',
      files: ['payload.bin', 'THIRD_PARTY_NOTICES.md'], publishConfig: { registry: npm, tag: target === 'win-x64' ? 'windows-x64' : target },
    }, '# MobileTV ' + target + '\n\nThis package is a download component of the MobileTV release.\n');
    published.push(archive);
  }
  if (hash.digest('hex') !== digest) throw new Error('Release SHA-256 mismatch: ' + name);
  return { name, size, sha256: digest };
}

async function releaseFiles(args) {
  if (args.length === 0) {
    const release = JSON.parse(await files.readFile(path.join(dist, 'latest-release.json'), 'utf8'));
    if (release.version !== version || !release.installer) throw new Error('Build the current Windows ZIP and installer before packing for npm.');
    return { input: dist, entries: [
      { target: 'win-x64', kind: 'setup', file: release.installer, digest: release.installerSha256 },
      { target: 'win-x64', kind: 'portable', file: release.zip, digest: release.zipSha256 },
    ] };
  }
  // Pack existing GitHub Release files from the same build, so the desktop can verify their published hashes.
  if (args[0] !== '--release-dir' || !args[1] || (args.length !== 2 && !(args.length === 3 && args[2] === '--all-targets'))) {
    throw new Error('Usage: npm run build:npm -- [--release-dir <artifact directory> [--all-targets]]');
  }
  const input = path.resolve(args[1]);
  const rows = (await files.readFile(path.join(input, 'SHA256SUMS.txt'), 'utf8')).split(/\r?\n/)
    .map(line => /^([a-f0-9]{64})  ([^/\\]+)$/.exec(line)).filter(Boolean);
  const entries = [];
  for (const target of Object.keys(targets)) {
    const kinds = target === 'win-x64' ? ['setup', 'portable'] : ['portable'];
    for (const kind of kinds) {
      const matches = rows.filter(row => assetKind(target, version, row[2]) === kind);
      if (!matches.length && target !== 'win-x64' && !args.includes('--all-targets')) continue;
      if (matches.length !== 1) throw new Error('Expected exactly one ' + kind + ' artifact for ' + target);
      const [, digest, filename] = matches[0];
      entries.push({ target, kind, file: path.join(input, filename), digest });
    }
  }
  return { input, entries };
}

async function main() {
  if (!process.env.npm_execpath) throw new Error('Run via npm run build:npm');
  const release = await releaseFiles(process.argv.slice(2));
  await files.mkdir(output, { recursive: true });
  await files.mkdir(path.join(root, 'build'), { recursive: true });
  const work = await files.mkdtemp(path.join(root, 'build', 'npm-'));
  try {
    const parts = [];
    const assets = {};
    for (const entry of release.entries) {
      (assets[entry.target] ??= {})[entry.kind] = await packArtifact(work, entry, release.input, parts);
    }
    const stage = path.join(work, 'cli');
    await files.mkdir(stage);
    await files.copyFile(path.join(__dirname, 'npm-mobiletv.js'), path.join(stage, 'cli.js'));
    await files.copyFile(path.join(root, 'desktop', 'npm-download.js'), path.join(stage, 'npm-download.js'));
    await files.copyFile(path.join(root, 'desktop', 'release-target.js'), path.join(stage, 'release-target.js'));
    const command = 'npm exec --yes --registry=https://registry.npmmirror.com --package=mobile-tv-screen@latest -- mobiletv';
    const available = Object.keys(assets).map(target => targets[target]);
    const cli = await pack(stage, {
      ...metadata, version, description: 'Download verified desktop releases of MobileTV',
      os: [...new Set(available.map(target => target.platform))], cpu: [...new Set(available.map(target => target.arch))],
      bin: { mobiletv: 'cli.js' }, engines: { node: '>=24' }, files: ['cli.js', 'npm-download.js', 'release-target.js', 'THIRD_PARTY_NOTICES.md'],
      dependencies: { 'tar-stream': dependencies['tar-stream'] }, publishConfig: { registry: npm },
      mobileTVAssets: assets,
    }, '# MobileTV Windows x64\n\n\`\`\`powershell\n' + command + '\n' + command + ' --portable\n\`\`\`\n\n' +
      '从国内 npm 镜像下载对应系统和架构的发行包，并校验 SHA-256。\n');
    await files.writeFile(path.join(output, 'publish-order.json'), JSON.stringify({ parts, cli }, null, 2) + '\n');
  } finally {
    await files.rm(work, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
