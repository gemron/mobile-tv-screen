'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const files = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const pkg = require('../package.json');
const lock = require('../package-lock.json');
const { targets, releaseTarget } = require('../desktop/release-target');
const { stage } = require('./package-dependencies');

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function macIcon(work) {
  const set = path.join(work, 'MobileTV.iconset');
  fs.mkdirSync(set);
  const original = path.join(root, 'desktop', 'icon.png');
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const dimension = String(size * scale);
      const name = 'icon_' + size + 'x' + size + (scale === 1 ? '' : '@2x') + '.png';
      execFileSync('/usr/bin/sips', ['-z', dimension, dimension, original, '--out', path.join(set, name)]);
    }
  }
  const output = path.join(work, 'MobileTV.icns');
  execFileSync('/usr/bin/iconutil', ['-c', 'icns', set, '-o', output]);
  return output;
}

async function nodeLicense() {
  const local = path.resolve(path.dirname(process.execPath), '../LICENSE');
  if (fs.existsSync(local)) return files.readFile(local);
  const response = await fetch('https://raw.githubusercontent.com/nodejs/node/' + process.version + '/LICENSE', {
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error('Could not fetch the matching Node.js license.');
  return response.text();
}

async function main() {
  const target = releaseTarget();
  if (!target || target === 'win-x64') throw new Error('Build requires native macOS or Linux on x64 or ARM64.');
  const layout = targets[target];
  if (process.env.MOBILETV_BUILD_TARGET && process.env.MOBILETV_BUILD_TARGET !== target) {
    throw new Error('Build runner architecture does not match ' + process.env.MOBILETV_BUILD_TARGET);
  }
  const name = 'MobileTV-' + pkg.version + '-' + target;
  const release = path.join(dist, name);
  const archive = release + '.tar.gz';
  if (fs.existsSync(release) || fs.existsSync(archive)) throw new Error('Build output already exists: ' + release);

  const work = await files.mkdtemp(path.join(os.tmpdir(), 'mobiletv-posix-'));
  try {
    const app = path.join(work, 'app');
    const node = path.join(work, 'runtime');
    await files.mkdir(app);
    await files.mkdir(node);
    for (const directory of ['src', 'public', 'desktop']) {
      await files.cp(path.join(root, directory), path.join(app, directory), { recursive: true });
    }
    await files.writeFile(path.join(app, 'package.json'), JSON.stringify({
      name: pkg.name, productName: 'MobileTV', description: pkg.description, version: pkg.version, main: pkg.main,
    }));
    const dependencyInfo = stage(root, app, lock.packages);
    await files.copyFile(process.execPath, path.join(node, 'node'));
    await files.chmod(path.join(node, 'node'), 0o755);
    await files.writeFile(path.join(node, 'LICENSE'), await nodeLicense());

    const { packager } = await import('@electron/packager');
    const [output] = await packager({
      dir: app, out: work, name: 'MobileTV', executableName: 'MobileTV',
      platform: layout.platform, arch: layout.arch, electronVersion: require('electron/package.json').version,
      prune: false, asar: false, extraResource: [node],
      ...(layout.platform === 'darwin' ? {
        appBundleId: 'io.github.gemron.mobiletv',
        icon: macIcon(work),
        usageDescription: { NSLocalNetworkUsageDescription: 'MobileTV 在本地网络中接收手机投屏。' },
        extendInfo: { NSBonjourServices: ['_airplay._tcp', '_raop._tcp'] },
        osxSign: { identity: '-', identityValidation: false, preAutoEntitlements: false, continueOnError: false, optionsForFile: () => ({ hardenedRuntime: false }) },
      } : {}),
    });
    await files.mkdir(dist, { recursive: true });
    await files.cp(output, release, { recursive: true, verbatimSymlinks: true });
    for (const file of ['LICENSE', 'README.md', 'CHANGELOG.md', 'THIRD_PARTY_NOTICES.md']) {
      await files.copyFile(path.join(root, file), path.join(release, file));
    }
    const sha = {};
    for (const file of [layout.executable, layout.runtime]) sha[file] = await sha256(path.join(release, file));
    await files.writeFile(path.join(release, 'build-info.json'), JSON.stringify({
      name: 'MobileTV', version: pkg.version, platform: layout.platform, arch: layout.arch,
      node: process.version, dependencies: dependencyInfo.dependencies.length, sha256: sha,
    }, null, 2) + '\n');
    execFileSync('/usr/bin/tar', ['-czf', archive, '-C', dist, name], { env: { ...process.env, COPYFILE_DISABLE: '1' }, timeout: 300000 });
    const digest = await sha256(archive);
    await files.writeFile(archive + '.sha256', digest + '  ' + path.basename(archive) + '\n');
    console.log(JSON.stringify({ target, archive, sha256: digest }, null, 2));
  } finally {
    await files.rm(work, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
