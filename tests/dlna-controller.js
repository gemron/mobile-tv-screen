const assert = require('assert/strict');
const dgram = require('dgram');
const http = require('http');
const EventEmitter = require('events');
const express = require('express');
const DlnaService = require('../src/protocols/dlna');
const { discover, command, metadata } = require('../src/protocols/dlna-controller');
const castState = require('../src/services/castState');

const nic = { address: '192.168.82.5', netmask: '255.255.254.0', uuid: 'LOCAL' };
const ip = '192.168.83.12';
const base = `http://${ip}:8000`;
const renderer = 'urn:schemas-upnp-org:device:MediaRenderer:1';
const transport = 'urn:schemas-upnp-org:service:AVTransport:1';

// SSDP is simulated, and every HTTP request (including invalid targets) goes to loopback.
class SearchSocket extends EventEmitter {
  bind(port, address, ready) {
    this.bound = { port, address };
    queueMicrotask(ready);
  }
  setMulticastInterface(address) { this.iface = address; }
  setMulticastTTL(ttl) { this.ttl = ttl; }
  close() { this.closed = true; }
  send(message, port, address, callback) {
    this.sent ??= [];
    this.sent.push({ message: message.toString(), port, address });
    callback();
    const reply = (url, from = ip, uuid = 'test') => {
      const packet = `HTTP/1.1 200 OK\r\nLocation: ${url}\r\nUSN: uuid:${uuid}::${renderer}\r\n\r\n`;
      this.emit('message', Buffer.from(packet), { address: from });
    };
    reply(`${base}/upnp/device.xml`);
    reply(`${base}/embedded`);
    reply(`${base}/redirect`);
    reply(`${base}/wait`);
    reply(`${base}/local`, ip, 'local');
    reply(`http://${nic.address}/self`, nic.address);
    reply('http://192.168.84.1/outside', '192.168.84.1');
    reply('http://192.168.83.255/broadcast', '192.168.83.255');
    reply('http://127.0.0.1/loopback');
    reply('http://example.invalid/dns');
    reply(`http://user:pass@${ip}/credentials`);
    reply(`http://${ip}/foreign`, '192.168.83.22');
  }
}

function createRenderer() {
  const app = express();
  const identity = { deviceName: '客厅 & 电视', uuid: 'living-room' };
  const receiver = new DlnaService({ getIdentity: () => identity });
  const requests = [];
  app.use((req, res, next) => {
    const entry = { path: req.path, action: req.headers.soapaction };
    req.on('data', data => { entry.body = (entry.body || '') + data; });
    requests.push(entry);
    next();
  });
  app.use('/upnp', receiver.createRouter());
  app.get('/embedded', (req, res) => {
    const device = (uuid, url) => `<device><deviceType>${renderer}</deviceType><UDN>uuid:${uuid}</UDN>
      <friendlyName>盒子</friendlyName><serviceList><service><serviceType>${transport}</serviceType>
      <controlURL>${url}</controlURL></service></serviceList></device>`;
    res.send(`<root><URLBase>${base}/dlna/</URLBase><device><deviceList>
      ${device('box', 'control')}${device('BOX', 'other')}${device('LOCAL', 'ignore')}
      ${device('foreign', '//192.168.83.10/control')}
    </deviceList></device></root>`);
  });
  app.all('/redirect', (req, res) => res.redirect('/unexpected'));
  app.all('/wait', (req, res) => { res.write('<partial>'); });
  app.post('/large', (req, res) => res.end('x'.repeat(300 * 1024)));
  app.post('/bad', (req, res) => res.end('<error>'));
  app.post('/fault', (req, res) => {
    res.status(500).send('<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>714</errorCode>' +
      '<errorDescription>Illegal MIME-type</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>');
  });
  return { server: http.createServer(app), requests };
}

async function verifyController() {
  const { server, requests } = createRenderer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const createSocket = dgram.createSocket;
  const request = http.request;
  let socket;
  dgram.createSocket = () => (socket = new SearchSocket());
  http.request = (url, options, callback) =>
    request(`http://127.0.0.1:${server.address().port}${new URL(url).pathname}`, options, callback);
  try {
    const devices = await discover(nic);
    assert.deepEqual(socket.bound, { port: 0, address: nic.address });
    assert.equal(socket.iface, nic.address);
    assert.equal(socket.ttl, 1);
    assert(socket.closed);
    assert(socket.sent.every(packet => packet.port === 1900 && packet.address === '239.255.255.250'));
    assert(socket.sent.some(packet => packet.message.startsWith('M-SEARCH') && packet.message.includes(renderer)));
    assert(socket.sent.some(packet => packet.message.includes(transport)));
    assert.deepEqual(requests.map(entry => entry.path).sort(), ['/embedded', '/redirect', '/upnp/device.xml', '/wait']);
    assert.equal(devices.length, 2);
    const tv = devices.find(device => device.name === '客厅 & 电视');
    const box = devices.find(device => device.name === '盒子');
    assert.equal(tv.ip, ip);
    assert.notEqual(tv.id, box.id);
    assert.equal(box.transport.url, `${base}/dlna/control`);
    assert.equal(box.rendering, null);
    await assert.rejects(command(box, 'GetVolume'), /音量/);

    // Exercise the existing MobileTV receiver via its normal UPnP descriptions and routes.
    const url = 'http://192.168.82.5:8800/media?id=15&token=A%2BB';
    const title = '影片 <4K> & "测试"';
    const didl = metadata(title, url, 'video/mp4', 3930);
    assert.match(didl, /duration="01:05:30"/);
    assert.match(metadata('<新片>', url), /&lt;新片&gt;/);
    assert.doesNotMatch(metadata(title, url, 'application/vnd.apple.mpegurl', 0), /duration=/);
    assert.deepEqual(await command(tv, 'SetAVTransportURI', { CurrentURI: url, CurrentURIMetaData: didl }), {});
    const snapshot = castState.getSnapshot();
    assert.equal(snapshot.url, url);
    assert.equal(snapshot.metadata.title, title);
    assert.equal(snapshot.metadata.mimeType, 'video/mp4');
    assert.equal(snapshot.duration, 3930);
    assert.equal(requests.at(-1).action, `"${transport}#SetAVTransportURI"`);
    assert.match(requests.at(-1).body, /&amp;amp;/);
    // Some phones pre-escape the entire DIDL document before SOAP encoding.
    const encoded = didl.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    await command(tv, 'SetAVTransportURI', { CurrentURI: url, CurrentURIMetaData: encoded });
    assert.equal(castState.getSnapshot().metadata.title, title);
    assert.equal(castState.getSnapshot().duration, 3930);
    await command(tv, 'Play');
    assert.match(requests.at(-1).body, /<InstanceID>0<\/InstanceID><Speed>1<\/Speed>/);
    assert.equal((await command(tv, 'GetTransportInfo')).CurrentTransportState, 'PLAYING');
    await command(tv, 'Pause');
    assert.equal((await command(tv, 'GetTransportInfo')).CurrentTransportState, 'PAUSED_PLAYBACK');
    await command(tv, 'Seek', { Target: '00:03:20' });
    assert.match(requests.at(-1).body, /<Unit>REL_TIME<\/Unit>/);
    const position = await command(tv, 'GetPositionInfo');
    assert.equal(position.RelTime, '00:03:20');
    assert.equal(position.TrackURI, url);
    await command(tv, 'SetVolume', { DesiredVolume: 17 });
    assert.match(requests.at(-1).body, /<Channel>Master<\/Channel>/);
    assert.equal((await command(tv, 'GetVolume')).CurrentVolume, '17');
    await command(tv, 'SetMute', { DesiredMute: true });
    assert.equal(castState.getSnapshot().muted, true);
    assert.equal((await command(tv, 'GetMute')).CurrentMute, '1');
    await command(tv, 'Stop');
    assert.equal((await command(tv, 'GetTransportInfo')).CurrentTransportState, 'STOPPED');

    const withControl = url => ({ ...tv, transport: { type: transport, url } });
    const count = requests.length;
    await assert.rejects(command(tv, 'Injected'), /不支持/);
    await assert.rejects(command(withControl('http://127.0.0.1/control'), 'Play'), /地址/);
    assert.equal(requests.length, count);
    await assert.rejects(command(withControl(`${base}/redirect`), 'Play'), /HTTP 302/);
    await assert.rejects(command(withControl(`${base}/fault`), 'Play'), /拒绝操作.*714/);
    await assert.rejects(command(withControl(`${base}/bad`), 'Play'), /格式无效/);
    await assert.rejects(command(withControl(`${base}/large`), 'Play'), /过大/);
    const abort = new AbortController();
    const scan = discover({ ...nic, signal: abort.signal });
    const stalled = command(withControl(`${base}/wait`), 'Play', {}, abort.signal);
    abort.abort();
    await Promise.all([scan, stalled].map(promise => assert.rejects(promise, { name: 'AbortError' })));
    assert(socket.closed);
    await assert.rejects(command(withControl(`${base}/wait`), 'Play'), /超时/);
    console.log('DLNA 发送端发现、播放控制、错误及取消验证通过');
  } finally {
    dgram.createSocket = createSocket;
    http.request = request;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

verifyController().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
