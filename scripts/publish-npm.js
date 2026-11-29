'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { name, version } = require('../package.json');

const registry = 'https://registry.npmjs.org';
const folder = path.resolve(__dirname, '../dist/npm', version);
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function publishOrder() {
  const { parts, cli } = JSON.parse(fs.readFileSync(path.join(folder, 'publish-order.json'), 'utf8'));
  const prefix = name + '-' + version + '-win-x64-';
  if (!stable.test(version) || !Array.isArray(parts) || cli !== name + '-' + version + '.tgz') {
    throw new Error('The npm publish plan does not match the package version.');
  }
  const counts = { setup: 0, portable: 0 };
  for (const file of parts) {
    const part = typeof file === 'string' && file.startsWith(prefix) && /^(setup|portable)\.([1-9]\d*)\.tgz$/.exec(file.slice(prefix.length));
    if (!part || Number(part[2]) !== counts[part[1]] + 1) throw new Error('Invalid part in the npm publish plan: ' + file);
    counts[part[1]]++;
  }
  if (!counts.setup || !counts.portable) throw new Error('The npm publish plan must contain setup and portable parts.');
  return [...parts, cli].map(file => {
    const archive = path.join(folder, file);
    if (!fs.statSync(archive, { throwIfNoEntry: false })?.isFile()) throw new Error('Missing npm tarball: ' + file);
    return { file: archive, version: file.slice(name.length + 1, -4), tag: file === cli ? 'latest' : 'windows-x64' };
  });
}

async function registryVersion(spec) {
  const response = await fetch(registry + '/' + encodeURIComponent(name) + '/' + encodeURIComponent(spec), {
    signal: AbortSignal.timeout(20000), redirect: 'error',
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('npm registry lookup failed for ' + spec + ' (HTTP ' + response.status + ').');
  return response.json();
}

function isNewer(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

async function verifyExisting(archive) {
  const existing = await registryVersion(archive.version);
  if (!existing) return false;
  const hash = createHash('sha512');
  for await (const chunk of fs.createReadStream(archive.file)) hash.update(chunk);
  if (existing.dist?.integrity !== 'sha512-' + hash.digest('base64')) {
    throw new Error('npm already has different bytes for ' + name + '@' + archive.version + '. Use the original build artifacts or release a new version.');
  }
  return true;
}

function validateTarball(archive) {
  const result = execFileSync(process.execPath, [process.env.npm_execpath, 'pack', archive.file, '--dry-run', '--json', '--ignore-scripts'], {
    encoding: 'utf8', timeout: 120000,
  });
  const [metadata] = JSON.parse(result);
  if (metadata.name !== name || metadata.version !== archive.version) throw new Error('Unexpected npm tarball metadata for ' + archive.file);
  console.log('Validated ' + name + '@' + archive.version);
}

function publish(archive) {
  execFileSync(process.execPath, [
    process.env.npm_execpath, 'publish', archive.file,
    '--ignore-scripts', '--access=public', '--registry=' + registry, '--tag=' + archive.tag,
  ], {
    stdio: 'inherit', timeout: 120000,
  });
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.length === 1 && args[0] === '--dry-run';
  if (args.length && !dryRun) throw new Error('Usage: npm run publish:npm -- [--dry-run]');
  if (!process.env.npm_execpath) throw new Error('Run via npm run publish:npm.');
  const archives = publishOrder();
  if (dryRun) {
    for (const archive of archives) validateTarball(archive);
    return;
  }
  const expectedRef = 'refs/tags/v' + version;
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_REF !== expectedRef || !process.env.ACTIONS_ID_TOKEN_REQUEST_URL) {
    throw new Error('Publishing requires the matching GitHub Actions release tag and npm Trusted Publishing.');
  }
  const latest = (await registryVersion('latest'))?.version;
  if (stable.test(latest || '') && isNewer(latest, version)) {
    throw new Error('npm latest is already ' + latest + '. Refusing to publish an older stable release.');
  }
  // Check every existing version before writing to the registry so reruns can resume from the same artifacts.
  const exists = await Promise.all(archives.map(verifyExisting));
  if (exists.at(-1) && latest !== version) throw new Error('The CLI is already published with a different npm dist-tag.');
  for (const [index, archive] of archives.entries()) {
    if (exists[index]) console.log('Already published with matching integrity: ' + archive.version);
    else publish(archive);
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
