'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const files = require('node:fs/promises');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { packageName, partBytes, partVersion, npm } = require('../desktop/npm-download');
const { version, author, repository, homepage, bugs, license, dependencies } = require('../package.json');

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const output = path.join(dist, 'npm', version);
const packLimit = 64 * 1024 ** 2;
const metadata = { name: packageName, author, repository, homepage, bugs, license, os: ['win32'], cpu: ['x64'] };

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

async function packArtifact(work, kind, file, digest, input, published) {
  const expectedName = kind === 'setup' ? 'MobileTV-' + version + '-Setup-x64.exe' : 'MobileTV-' + version + '-win-x64-';
  const name = path.basename(file);
  if (path.dirname(file) !== input || (kind === 'setup' ? name !== expectedName :
    !name.startsWith(expectedName) || !/^\d{8}-\d{6}\.zip$/.test(name.slice(expectedName.length)))) {
    throw new Error('Unexpected release asset path: ' + file);
  }
  const { size } = await files.stat(file);
  if (!size || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid asset metadata: ' + name);
  const hash = createHash('sha256');
  const stage = path.join(work, kind);
  await files.mkdir(stage);
  for (let start = 0, part = 1; start < size; start += partBytes, part++) {
    const end = Math.min(size, start + partBytes) - 1;
    await pipeline(
      fs.createReadStream(file, { start, end }),
      new Transform({ transform(chunk, _encoding, done) { hash.update(chunk); done(null, chunk); } }),
      fs.createWriteStream(path.join(stage, 'payload.bin')),
    );
    const archive = await pack(stage, {
      ...metadata, version: partVersion(version, kind, part),
      description: 'MobileTV Windows x64 ' + kind + ' download component',
      files: ['payload.bin', 'THIRD_PARTY_NOTICES.md'], publishConfig: { registry: npm, tag: 'windows-x64' },
    }, '# MobileTV Windows x64\n\nThis package is a download component of the MobileTV Windows release.\n');
    published.push(archive);
  }
  if (hash.digest('hex') !== digest) throw new Error('Release SHA-256 mismatch: ' + name);
  return { name, size, sha256: digest };
}

async function releaseFiles(args) {
  if (args.length === 0) {
    const release = JSON.parse(await files.readFile(path.join(dist, 'latest-release.json'), 'utf8'));
    if (release.version !== version || !release.installer) throw new Error('Build the current Windows ZIP and installer before packing for npm.');
    return { ...release, input: dist };
  }
  // Pack existing GitHub Release files from the same build, so the desktop can verify their published hashes.
  if (args.length !== 2 || args[0] !== '--release-dir') throw new Error('Usage: npm run build:npm -- [--release-dir <GitHub release asset directory>]');
  const input = path.resolve(args[1]);
  const rows = (await files.readFile(path.join(input, 'SHA256SUMS.txt'), 'utf8')).split(/\r?\n/)
    .map(line => /^([a-f0-9]{64})  ([^/\\]+)$/.exec(line)).filter(Boolean);
  const installer = rows.filter(row => row[2] === 'MobileTV-' + version + '-Setup-x64.exe');
  const zip = rows.filter(row => row[2].startsWith('MobileTV-' + version + '-win-x64-') && row[2].endsWith('.zip'));
  if (installer.length !== 1 || zip.length !== 1) throw new Error('The checksum list must contain one installer and one portable ZIP for ' + version);
  return {
    input, installer: path.join(input, installer[0][2]), installerSha256: installer[0][1],
    zip: path.join(input, zip[0][2]), zipSha256: zip[0][1],
  };
}

async function main() {
  if (!process.env.npm_execpath) throw new Error('Run via npm run build:npm');
  const release = await releaseFiles(process.argv.slice(2));
  await files.mkdir(output, { recursive: true });
  await files.mkdir(path.join(root, 'build'), { recursive: true });
  const work = await files.mkdtemp(path.join(root, 'build', 'npm-'));
  try {
    const parts = [];
    const setup = await packArtifact(work, 'setup', release.installer, release.installerSha256, release.input, parts);
    const portable = await packArtifact(work, 'portable', release.zip, release.zipSha256, release.input, parts);
    const stage = path.join(work, 'cli');
    await files.mkdir(stage);
    await files.copyFile(path.join(__dirname, 'npm-mobiletv.js'), path.join(stage, 'cli.js'));
    await files.copyFile(path.join(root, 'desktop', 'npm-download.js'), path.join(stage, 'npm-download.js'));
    const command = 'npm exec --yes --registry=https://registry.npmmirror.com --package=mobile-tv-screen@latest -- mobiletv';
    const cli = await pack(stage, {
      ...metadata, version, description: 'Download verified Windows x64 releases of MobileTV',
      bin: { mobiletv: 'cli.js' }, engines: { node: '>=24' }, files: ['cli.js', 'npm-download.js', 'THIRD_PARTY_NOTICES.md'],
      dependencies: { 'tar-stream': dependencies['tar-stream'] }, publishConfig: { registry: npm },
      mobileTVAssets: { setup, portable },
    }, '# MobileTV Windows x64\n\n\`\`\`powershell\n' + command + '\n' + command + ' --portable\n\`\`\`\n\n' +
      '从国内 npm 镜像下载 Windows 安装包或便携 ZIP，并校验 SHA-256。\n');
    await files.writeFile(path.join(output, 'publish-order.json'), JSON.stringify({ parts, cli }, null, 2) + '\n');
  } finally {
    await files.rm(work, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
