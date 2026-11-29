#!/usr/bin/env node
'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { version, mobileTVAssets } = require('./package.json');
const { mirror, npm, downloadFromNpm } = require('./npm-download');
const { releaseTarget, assetKind } = require('./release-target');

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log('mobiletv [--portable]\n下载当前系统和架构的发行包。Windows 可用 --portable 下载便携 ZIP。');
    return;
  }
  if (args.some(arg => arg !== '--portable')) throw new Error('参数无效。请使用 mobiletv --help 查看用法。');
  const target = releaseTarget();
  const kind = target !== 'win-x64' || args.includes('--portable') ? 'portable' : 'setup';
  const asset = mobileTVAssets?.[target]?.[kind];
  if (!asset || assetKind(target, version, asset.name) !== kind) throw new Error('这个版本没有适用于当前系统和架构的发行包。');
  const { name, size, sha256: digest } = asset;
  const output = path.join(process.cwd(), name);
  const exists = await fs.stat(output).then(() => true, error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  });
  if (exists) throw new Error('当前目录已有 ' + name + '。');
  const folder = await fs.mkdtemp(path.join(process.cwd(), '.mobiletv-download-'));
  const partial = path.join(folder, 'download.part');
  const requested = process.env.npm_config_registry?.replace(/\/+$/, '');
  const registries = requested === npm ? [npm] : [mirror, npm];
  try {
    for (const registry of registries) {
      console.log((registry === mirror ? '国内 npm 镜像' : 'npm 官方仓库') + ' · 下载 ' + name);
      try {
        await downloadFromNpm({
          registry, version, kind, target, size, digest, destination: partial,
          onProgress: percent => { if (percent % 10 === 0) console.log(percent + '%'); },
        });
      } catch (error) {
        await fs.rm(partial, { force: true });
        if (registry === npm) throw error;
        continue;
      }
      await fs.copyFile(partial, output, constants.COPYFILE_EXCL);
      console.log('SHA-256 校验通过。已保存到 ' + output);
      return;
    }
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error('下载失败。' + error.message);
  process.exitCode = 1;
});
