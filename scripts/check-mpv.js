'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

function checkMpv(binary, media, count, parent) {
  const loader = path.join(path.dirname(binary), 'vulkan-1.dll');
  assert.ok(fs.existsSync(loader), 'Missing private mpv Vulkan loader');
  const dest = fs.mkdtempSync(path.join(parent, 'mpv-frames-'));
  const env = { ...process.env, PATH: path.join(process.env.WINDIR, 'System32') };
  try {
    execFileSync(binary, ['--no-config', '--no-audio', '--hwdec=no', '--vo=image',
      '--vo-image-format=png', '--frames=' + count, media],
    { env, cwd: dest, windowsHide: true, timeout: 25000, encoding: 'utf8' });
  } catch (error) {
    console.error('mpv status', error.status, '0x' + (error.status >>> 0).toString(16), error.signal, error.stdout, error.stderr);
    throw error;
  }
  const images = fs.readdirSync(dest).filter(name => name.endsWith('.png'));
  assert.equal(images.length, count);
  for (const name of images) {
    const file = path.join(dest, name);
    const png = fs.readFileSync(file);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.ok(png.readUInt32BE(16) > 0 && png.readUInt32BE(20) > 0);
    fs.unlinkSync(file);
  }
  fs.rmdirSync(dest);
}

if (require.main === module) {
  const binary = path.resolve(process.argv[2]);
  const electronDist = path.dirname(require('electron'));
  fs.copyFileSync(path.join(electronDist, 'vulkan-1.dll'), path.join(path.dirname(binary), 'vulkan-1.dll'));
  checkMpv(binary, path.resolve(__dirname, '../desktop/icon.png'), 1, os.tmpdir());
  console.log('PASS: mpv starts and decodes with only system tools on PATH');
}
module.exports = { checkMpv };
