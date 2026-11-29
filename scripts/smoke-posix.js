'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { targets, releaseTarget } = require('../desktop/release-target');
const { version } = require('../package.json');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(check, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(250);
  }
  throw new Error('Timed out waiting for the packaged launcher');
}

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function main() {
  const target = releaseTarget();
  assert.ok(target && target !== 'win-x64', 'Requires native macOS or Linux');
  const layout = targets[target];
  const name = 'MobileTV-' + version + '-' + target;
  const archive = path.resolve(__dirname, '../dist', name + '.tar.gz');
  const checksum = fs.readFileSync(archive + '.sha256', 'utf8').split('  ')[0];
  assert.equal(await hashFile(archive), checksum, 'Archive SHA-256');
  // Chromium's Linux SUID helper launches the zygote through a wrapper path without spaces.
  const prefix = process.platform === 'linux' ? 'mobiletv-posix-check-' : 'MobileTV posix check ';
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const release = path.join(scratch, name);
  let child;
  try {
    execFileSync('/usr/bin/tar', ['-xzf', archive, '-C', scratch]);
    const info = JSON.parse(fs.readFileSync(path.join(release, 'build-info.json'), 'utf8'));
    assert.equal(info.version, version);
    assert.equal(info.platform, process.platform);
    assert.equal(info.arch, process.arch);
    for (const [relative, digest] of Object.entries(info.sha256)) {
      assert.equal(await hashFile(path.join(release, relative)), digest, relative);
    }
    const runtime = path.join(release, layout.runtime);
    assert.equal(execFileSync(runtime, ['-p', 'process.platform+"-"+process.arch'], { encoding: 'utf8' }).trim(), process.platform + '-' + process.arch);
    if (process.platform === 'darwin') {
      execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', path.join(release, 'MobileTV.app')]);
    } else if (process.argv.includes('--ci-sandbox')) {
      const sandbox = path.join(release, 'chrome-sandbox');
      execFileSync('sudo', ['-n', 'chown', 'root:root', sandbox]);
      execFileSync('sudo', ['-n', 'chmod', '4755', sandbox]);
    }
    console.log('PASS: archive, native Node, app integrity and sandbox preparation for ' + target);

    const probe = net.createServer();
    const port = await new Promise((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const free = probe.address().port;
        probe.close(() => resolve(free));
      });
    });
    const executable = path.join(release, layout.executable);
    const data = path.join(scratch, 'isolated user data');
    const env = { ...process.env, MOBILETV_DATA_DIR: data, DISABLE_DLNA: '1', DISABLE_AIRPLAY: '1', DISABLE_TVBOX: '1' };
    const args = ['--self-test', '--port', String(port)];
    child = spawn(executable, args, { env, cwd: scratch, stdio: 'inherit' });
    let spawnError;
    child.on('error', error => { spawnError = error; });
    const local = 'http://127.0.0.1:' + port;
    const status = await until(async () => {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('Desktop exited with ' + (child.exitCode ?? child.signalCode));
      const response = await fetch(local + '/api/status').catch(() => null);
      return response?.ok && await response.json();
    });
    assert.equal(status.version, version);
    assert.equal(status.port, port);
    const casTest = await fetch(local + '/api/cast/test', { method: 'POST', signal: AbortSignal.timeout(15000) });
    assert.equal(casTest.status, 200, await casTest.text());
    await until(async () => {
      const response = await fetch(local + '/api/status');
      return (await response.json()).state.protocols.websocket.tvClients > 0;
    });
    console.log('PASS: native desktop window, receiver IPC, WebSocket and FFmpeg test video for ' + target);
    execFileSync(executable, [...args, '--quit'], { env, cwd: scratch, timeout: 15000 });
    await until(() => child.exitCode !== null, 15000);
    assert.equal(child.exitCode, 0);
    assert.equal(await fetch(local + '/api/status').then(() => true, () => false), false, 'Owned receiver shut down');
  } finally {
    if (child?.exitCode === null) {
      child.kill();
      await until(() => child.exitCode !== null || child.signalCode !== null, 10000).catch(() => {});
    }
    const logFolder = path.join(scratch, 'isolated user data', 'logs');
    if (child?.exitCode !== 0 && fs.existsSync(logFolder)) {
      for (const file of fs.readdirSync(logFolder)) console.error(fs.readFileSync(path.join(logFolder, file), 'utf8').slice(-8000));
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
