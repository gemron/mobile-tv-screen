const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { setTimeout: delay } = require('timers/promises');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'MobileTV DLNA output '));
process.env.MOBILETV_DATA_DIR = directory;
const { createAppServer } = require('../src/server');
const state = require('../src/services/castState');
const ip = '127.0.0.1';
const devices = [
  { id: 'tv', name: '客厅电视', ip, transport: {}, rendering: {} },
  { id: 'projector', name: '投影仪', ip, transport: {}, rendering: null },
];

async function until(check, reason) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() >= deadline) assert.fail(reason);
    await delay(15);
  }
}

function renderer() {
  return {
    calls: [], uri: '', position: '00:00:00', duration: '00:02:00', volume: 32, muted: true,
    count(action) { return this.calls.filter(call => call.action === action).length; },
    last(action) { return this.calls.findLast(call => call.action === action); },
    async discover() {
      if (this.offline) throw new Error('模拟搜索失败');
      return devices;
    },
    async command(device, action, args, signal) {
      signal.throwIfAborted();
      this.calls.push({ id: device.id, action, args });
      if (action === this.fail) throw new Error('模拟设备拒绝操作');
      if (action === this.wait) await delay(10000, undefined, { signal });
      switch (action) {
        case 'SetAVTransportURI': this.uri = args.CurrentURI; this.position = '00:00:00'; break;
        case 'Play': this.status = 'PLAYING'; break;
        case 'Pause': this.status = 'PAUSED_PLAYBACK'; break;
        case 'Stop': this.status = 'STOPPED'; break;
        case 'Seek': this.position = args.Target; break;
        case 'SetVolume': this.volume = args.DesiredVolume; break;
        case 'SetMute': this.muted = args.DesiredMute; break;
        case 'GetVolume': return { CurrentVolume: String(this.volume) };
        case 'GetMute': return { CurrentMute: this.muted ? '1' : '0' };
        case 'GetTransportInfo': return { CurrentTransportState: this.status };
        case 'GetPositionInfo': return { TrackURI: this.uri, RelTime: this.position, TrackDuration: this.duration };
      }
      return {};
    },
  };
}

async function verify() {
  const tv = renderer();
  const app = await createAppServer({
    port: 0, dataDir: directory, enableDlna: false, enableAirplay: false, enableTvbox: false, enableBilibiliCast: false,
    outputController: tv, outputNetwork: () => ({ address: ip, netmask: '255.0.0.0' }),
  });
  const base = 'http://' + ip + ':' + app.port;
  const url = base + '/uploads/output.mp4';
  const snap = () => state.getSnapshot();
  async function request(route, data, expected = 200) {
    const response = await fetch(base + '/api/' + route, {
      ...(data && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
      signal: AbortSignal.timeout(7000),
    });
    const result = await response.json();
    assert.equal(response.status, expected, route + ' ' + (result.error || response.status));
    if (expected >= 400) assert.ok(result.error);
    return result;
  }
  const control = (action, args) => request('control', { action, sessionId: snap().sessionId, ...args });
  const connect = (expected = 200, args) => request('output/connect', { id: 'tv', sessionId: snap().sessionId, ...args }, expected);
  const disconnect = (expected = 200, sessionId = snap().sessionId) => request('output/disconnect', { sessionId }, expected);
  const loadEpisode = (title, patch) => state.setMedia({
    url, protocol: 'Library', metadata: { title, duration: 120 }, mediaType: 'video', ...patch,
  });
  try {
    fs.writeFileSync(path.join(directory, 'uploads', 'output.mp4'), 'fixture bytes');
    tv.offline = true;
    await request('output/devices', null, 502);
    tv.offline = false;
    const found = await request('output/devices');
    assert.deepEqual(found.devices, devices.map(({ id, name, ip, rendering }) => ({ id, name, ip, volumeControl: !!rendering })));
    await connect(409);
    await control('cast', { url, title: '视频 A' });
    await control('pause');
    await control('seek', { position: 19 });
    await control('display', { playbackRate: 1.5 });
    await connect(409, { id: 'unknown' });
    await connect(409, { sessionId: snap().sessionId - 1 });
    assert.equal(tv.calls.length, 0);

    tv.wait = 'SetAVTransportURI';
    const pending = connect(409);
    await until(() => tv.count('SetAVTransportURI') > 0, 'device must receive the stream URL');
    assert.equal(snap().output.status, 'connecting');
    const abandoned = tv.last('SetAVTransportURI').args.CurrentURI;
    await disconnect();
    await pending;
    tv.wait = '';
    assert.equal(tv.count('Play'), 0);
    assert.equal((await fetch(abandoned)).status, 404);
    assert.equal(snap().output, null);
    tv.fail = 'Play';
    await connect(502);
    assert.equal(snap().output, null);
    assert.equal(snap().status, 'PAUSED');
    assert.equal(snap().position, 19);
    assert.equal(tv.count('Stop'), 1);
    tv.fail = '';

    const local = snap();
    const { state: connected } = await connect();
    assert.deepEqual(connected.output, { status: 'connected', id: 'tv', name: devices[0].name, volumeControl: true, seekable: true });
    assert.equal(connected.playbackRate, 1);
    assert.equal(connected.volume, 32);
    assert.equal(connected.muted, true);
    assert.equal(tv.position, '00:00:19');
    assert.equal(tv.status, 'PAUSED_PLAYBACK');
    assert.match(tv.last('SetAVTransportURI').args.CurrentURIMetaData, /视频 A/);
    const clip = await fetch(tv.uri, { headers: { Range: 'bytes=0-6' } });
    assert.equal(clip.status, 206);
    assert.equal(await clip.text(), 'fixture');
    await connect(409);
    await disconnect(409, connected.sessionId - 1);
    assert.equal(snap().output.status, 'connected');
    await control('play');
    await control('seek', { position: 40 });
    await control('volume', { volume: 52 });
    await control('mute', { muted: false });
    assert.equal(tv.status, 'PLAYING');
    assert.equal(tv.position, '00:00:40');
    assert.equal(tv.volume, 52);
    assert.equal(tv.muted, false);

    const pauses = tv.count('Pause');
    tv.status = 'PAUSED_PLAYBACK';
    tv.position = '00:01:10';
    await until(() => snap().status === 'PAUSED' && snap().position === 70, 'TV progress should reach the remote');
    assert.equal(snap().duration, 120);
    assert.equal(tv.count('Pause'), pauses, 'remote feedback must not trigger a second pause');
    const { state: returned } = await disconnect();
    assert.equal(returned.output, null);
    assert.equal(returned.position, 70);
    assert.equal(returned.volume, local.volume);
    assert.equal(returned.muted, local.muted);
    assert.equal(returned.playbackRate, local.playbackRate);
    assert.equal((await fetch(tv.uri)).status, 404);

    const first = loadEpisode('第 1 集', { autoPlay: false, startPosition: 20, streamMode: 'transcode' });
    const seeks = tv.count('Seek');
    await connect();
    assert.equal(snap().output.seekable, false);
    tv.position = '00:00:14';
    tv.duration = '00:01:40';
    await until(() => snap().position === 34, 'transcoded progress must include the start offset');
    assert.equal(snap().duration, 120);
    assert.equal(tv.count('Seek'), seeks);
    const oldUri = tv.uri;
    const next = loadEpisode('第 2 集');
    assert.equal(next.output.status, 'connecting');
    await until(() => snap().output?.status === 'connected', 'next episode must stay on the TV');
    assert.notEqual(tv.uri, oldUri);
    assert.equal((await fetch(oldUri)).status, 404);
    await disconnect(409, first.sessionId);
    assert.equal(snap().output.id, 'tv');
    await control('cast', { url, title: '手机推送' });
    assert.equal(snap().output, null);
    assert.equal(tv.status, 'STOPPED');

    const channel = title => state.setMedia({ url, protocol: 'Live', metadata: { title, isLive: true } });
    channel('频道一');
    await connect(200, { id: 'projector' });
    assert.equal(snap().output.volumeControl, false);
    assert.equal(snap().output.seekable, false);
    await control('seek', { position: 80 });
    assert.equal(tv.count('Seek'), seeks);
    channel('频道二');
    await until(() => snap().output?.status === 'connected', 'channel changes must keep the selected device');
    assert.equal(tv.last('SetAVTransportURI').id, 'projector');
    await control('stop');
    assert.equal(snap().output, null);
    assert.equal(snap().status, 'IDLE');
    assert.equal(tv.status, 'STOPPED');

    loadEpisode('设备被其他内容接管');
    await connect();
    const stops = tv.count('Stop');
    tv.uri = base + '/other.mp4';
    await until(() => !snap().output, 'external takeover must release the TV');
    assert.equal(snap().status, 'PAUSED');
    assert.equal(tv.count('Stop'), stops, 'do not stop another sender’s playback');

    loadEpisode('仅支持顺序播放', { startPosition: 10 });
    tv.fail = 'Seek';
    await connect();
    assert.equal(snap().output.seekable, false);
    assert.equal(tv.status, 'PLAYING');
    tv.fail = 'GetTransportInfo';
    const polls = tv.count('GetTransportInfo');
    await until(() => !snap().output, 'repeated transport failures must release the device');
    assert.ok(tv.count('GetTransportInfo') - polls >= 3, 'one transient failure should not drop playback');
    assert.equal(snap().status, 'PAUSED');
    assert.equal((await fetch(tv.uri)).status, 404);
    console.log('PASS: DLNA handoff, cancellation, failure recovery, controls, telemetry, session changes and local return');
  } finally {
    await app.close();
  }
}

verify().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  const target = fs.realpathSync(directory);
  assert.equal(path.dirname(target), fs.realpathSync(os.tmpdir()));
  assert.ok(path.basename(target).startsWith('MobileTV DLNA output '));
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
