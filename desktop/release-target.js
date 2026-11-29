'use strict';

const mac = {
  platform: 'darwin', executable: 'MobileTV.app/Contents/MacOS/MobileTV',
  runtime: 'MobileTV.app/Contents/Resources/runtime/node', app: 'MobileTV.app/Contents/Resources/app',
};
const linux = { platform: 'linux', executable: 'MobileTV', runtime: 'resources/runtime/node', app: 'resources/app' };
const targets = {
  'win-x64': { platform: 'win32', arch: 'x64', executable: 'MobileTV.exe', runtime: 'runtime/node.exe', app: 'app' },
  'mac-x64': { ...mac, arch: 'x64' },
  'mac-arm64': { ...mac, arch: 'arm64' },
  'linux-x64': { ...linux, arch: 'x64' },
  'linux-arm64': { ...linux, arch: 'arm64' },
};

function releaseTarget(platform = process.platform, arch = process.arch) {
  return Object.keys(targets).find(target => targets[target].platform === platform && targets[target].arch === arch);
}

function assetKind(target, version, name) {
  if (typeof name !== 'string' || !targets[target]) return;
  if (target === 'win-x64') {
    if (name === 'MobileTV-' + version + '-Setup-x64.exe') return 'setup';
    const prefix = 'MobileTV-' + version + '-win-x64-';
    if (name.startsWith(prefix) && /^\d{8}-\d{6}\.zip$/.test(name.slice(prefix.length))) return 'portable';
  } else if (name === 'MobileTV-' + version + '-' + target + '.tar.gz') {
    return 'portable';
  }
}

module.exports = { targets, releaseTarget, assetKind };
