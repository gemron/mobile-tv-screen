const crypto = require('crypto');
const dgram = require('dgram');
const http = require('http');
const { isIPv4 } = require('net');
const { getLanInterfaces, formatDlnaTime } = require('../utils/network');

const SSDP_HOST = '239.255.255.250';
const TARGETS = ['urn:schemas-upnp-org:device:MediaRenderer:1', 'urn:schemas-upnp-org:service:AVTransport:1'];
const TRANSPORT = /^urn:schemas-upnp-org:service:AVTransport:[1-9]\d*$/;
const RENDERING = /^urn:schemas-upnp-org:service:RenderingControl:[1-9]\d*$/;
const MAX_XML_BYTES = 256 * 1024;
let parser;

function escapeXml(value) {
  return String(value ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function metadata(title, url, mime, duration, isLive = false) {
  const itemClass = isLive ? 'object.item.videoItem.videoBroadcast' : 'object.item.videoItem';
  const time = Number.isFinite(Number(duration)) && duration > 0 ? ` duration="${formatDlnaTime(duration)}"` : '';
  return '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
    `<item id="0" parentID="-1" restricted="1"><dc:title>${escapeXml(title || 'MobileTV')}</dc:title>` +
    '<upnp:class>' + itemClass + '</upnp:class>' +
    `<res protocolInfo="http-get:*:${escapeXml(mime || 'video/mp4')}:*"${time}>${escapeXml(url)}</res></item></DIDL-Lite>`;
}

// Never let a LOCATION, URLBase or controlURL direct us to a different host or a DNS name.
function deviceUrl(value, ip, base) {
  if (typeof value !== 'string' || !value || value.length > 2048 || !isIPv4(ip)) return null;
  const url = URL.parse(value, base);
  if (!url || url.protocol !== 'http:' || url.hostname !== ip || url.username || url.password || url.hash) return null;
  return url.href;
}

// Use one absolute deadline, including the response body. Native http never follows redirects.
async function requestXml(url, signal, timeoutMs, soap) {
  const timer = AbortSignal.timeout(timeoutMs);
  const deadline = signal ? AbortSignal.any([signal, timer]) : timer;
  const options = { signal: deadline, agent: false };
  if (soap) {
    options.method = 'POST';
    options.headers = {
      'Content-Type': 'text/xml; charset="utf-8"',
      'Content-Length': Buffer.byteLength(soap.body),
      SOAPAction: `"${soap.action}"`,
    };
  }
  let status, xml;
  try {
    const response = await new Promise((resolve, reject) => {
      const req = http.request(url, options, resolve);
      req.on('error', reject);
      req.end(soap?.body);
    });
    status = response.statusCode;
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > MAX_XML_BYTES) throw new RangeError();
      chunks.push(chunk);
    }
    xml = Buffer.concat(chunks).toString('utf8');
  } catch (error) {
    signal?.throwIfAborted();
    if (timer.aborted) throw new Error('投屏设备响应超时，请检查设备连接');
    if (error instanceof RangeError) throw new Error('投屏设备返回的数据过大');
    throw new Error('无法连接投屏设备，请检查网络或重新搜索');
  }
  const ok = status >= 200 && status < 300;
  let document;
  try {
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error();
    parser ||= new (require('fast-xml-parser').XMLParser)({ removeNSPrefix: true, parseTagValue: false });
    document = parser.parse(xml, true);
  } catch {
    if (ok) throw new Error('投屏设备返回的数据格式无效');
  }
  const fault = document?.Envelope?.Body?.Fault;
  if (fault) {
    const detail = fault.detail?.UPnPError;
    const code = detail?.errorCode;
    const message = detail?.errorDescription || fault.faultstring || '操作失败';
    throw new Error(`投屏设备拒绝操作${code ? `（${code}）` : ''}：${String(message).slice(0, 100)}`);
  }
  if (!ok) throw new Error(`投屏设备请求失败（HTTP ${status}）`);
  return document;
}

function normalizeUuid(value) {
  return String(value || '').split('::')[0].trim().replace(/^uuid:/i, '').toLowerCase();
}

function describe(root, ip, location, ownUuid) {
  const base = root?.URLBase ? deviceUrl(root.URLBase, ip, location) : location;
  if (!base || !root?.device) return [];
  const devices = [];
  const pending = [].concat(root.device);
  for (const item of pending) {
    if (item.deviceList?.device) pending.push(...[].concat(item.deviceList.device));
    if (!/^urn:schemas-upnp-org:device:MediaRenderer:\d+$/.test(item.deviceType)) continue;
    const uuid = normalizeUuid(item.UDN);
    if (uuid && uuid === ownUuid) continue;
    const services = [].concat(item.serviceList?.service || []);
    const service = pattern => {
      for (const { serviceType: type, controlURL } of services) {
        if (typeof type !== 'string' || !pattern.test(type)) continue;
        const url = deviceUrl(controlURL, ip, base);
        if (url) return { type, url };
      }
      return null;
    };
    const transport = service(TRANSPORT);
    if (!transport) continue;
    const id = crypto.createHash('sha256').update(uuid || transport.url).digest('hex');
    const name = String(item.friendlyName || '').replace(/\s+/g, ' ').trim().slice(0, 80) || `DLNA (${ip})`;
    devices.push({ id, name, ip, transport, rendering: service(RENDERING) });
  }
  return devices;
}

function ipv4Number(ip) {
  return ip.split('.').reduce((n, octet) => (n << 8) | Number(octet), 0);
}

async function discover({ address, netmask, uuid, signal }) {
  signal?.throwIfAborted();
  if (!isIPv4(address) || !isIPv4(netmask) || address.startsWith('127.')) throw new Error('请选择可用的局域网网卡');
  const mask = ipv4Number(netmask);
  if (!mask || (~mask & (~mask + 1))) throw new Error('无效的局域网掩码');
  const network = ipv4Number(address) & mask;
  const ownIps = new Set([address, ...getLanInterfaces().map(iface => iface.address)]);
  const ownUuid = normalizeUuid(uuid);
  const socket = dgram.createSocket('udp4');
  const controller = new AbortController();
  const locations = new Set();
  const devices = new Map();
  const queue = [];
  let active = 0;

  // Slow or invalid descriptions should not hold up other TVs or extend the scan window.
  function pump() {
    while (!controller.signal.aborted && active < 4 && queue.length) {
      const { ip, location } = queue.shift();
      active++;
      requestXml(location, controller.signal, 1200).then(({ root }) => {
        for (const device of describe(root, ip, location, ownUuid)) {
          if (!devices.has(device.id) && devices.size < 48) devices.set(device.id, device);
        }
      }).catch(() => {}).finally(() => {
        active--;
        pump();
      });
    }
  }

  socket.on('message', (packet, { address: ip }) => {
    if (packet.length > 8192 || locations.size >= 48 || ownIps.has(ip) || !isIPv4(ip)) return;
    const remote = ipv4Number(ip);
    if ((remote & mask) !== network || remote === network || remote === (network | ~mask)) return;
    if (/^(?:0|127|169\.254)\./.test(ip) || Number(ip.split('.')[0]) >= 224) return;
    const text = packet.toString('utf8');
    if (!/^HTTP\/1\.[01] 200\b/i.test(text)) return;
    const usn = normalizeUuid(/^USN:[ \t]*([^\r\n]+)/im.exec(text)?.[1]);
    if (ownUuid && usn === ownUuid) return;
    const location = deviceUrl(/^LOCATION:[ \t]*([^\r\n]+)/im.exec(text)?.[1].trim(), ip);
    if (!location || locations.has(location)) return;
    locations.add(location);
    queue.push({ ip, location });
    pump();
  });

  return new Promise((resolve, reject) => {
    let retry;
    const timer = setTimeout(() => finish(), 2100);
    function finish(error) {
      if (controller.signal.aborted) return;
      clearTimeout(timer);
      clearTimeout(retry);
      signal?.removeEventListener('abort', cancel);
      controller.abort();
      try { socket.close(); } catch {} // May still be unbound on network errors.
      if (error) reject(error);
      else resolve([...devices.values()]);
    }
    const cancel = () => finish(signal.reason);
    const fail = () => finish(new Error('搜索投屏设备失败，请检查所选网卡和局域网连接'));
    function search() {
      if (controller.signal.aborted) return;
      try {
        for (const target of TARGETS) {
          const message = `M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP_HOST}:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: ${target}\r\n\r\n`;
          socket.send(message, 1900, SSDP_HOST, error => { if (error) fail(); });
        }
      } catch { fail(); }
    }
    signal?.addEventListener('abort', cancel, { once: true });
    socket.on('error', fail);
    socket.bind(0, address, () => {
      if (controller.signal.aborted) return;
      try {
        socket.setMulticastInterface(address);
        socket.setMulticastTTL(1);
        retry = setTimeout(search, 350);
        search();
      } catch { fail(); }
    });
  });
}

async function command(device, action, args = {}, signal) {
  signal?.throwIfAborted();
  const volume = ['GetVolume', 'SetVolume', 'GetMute', 'SetMute'].includes(action);
  const service = volume ? device.rendering : device.transport;
  if (!service && volume) throw new Error('此设备不支持远程调节音量');
  const url = deviceUrl(service?.url, device.ip);
  if (!url || !(volume ? RENDERING : TRANSPORT).test(service.type)) throw new Error('投屏设备控制地址无效');
  const params = { InstanceID: 0 };
  if (volume) params.Channel = 'Master';
  switch (action) {
    case 'SetAVTransportURI':
      params.CurrentURI = args.CurrentURI;
      params.CurrentURIMetaData = args.CurrentURIMetaData || '';
      break;
    case 'Play':
      params.Speed = 1;
      break;
    case 'Seek':
      params.Unit = args.Unit || 'REL_TIME';
      params.Target = args.Target;
      break;
    case 'SetVolume':
      params.DesiredVolume = args.DesiredVolume;
      break;
    case 'SetMute':
      params.DesiredMute = [true, 1, '1', 'true'].includes(args.DesiredMute) ? 1 : 0;
      break;
    case 'Pause': case 'Stop': case 'GetPositionInfo': case 'GetTransportInfo': case 'GetVolume': case 'GetMute':
      break;
    default:
      throw new Error('不支持的投屏操作');
  }
  const fields = Object.entries(params).map(([key, value]) => `<${key}>${escapeXml(value)}</${key}>`).join('');
  const body = '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    `<s:Body><u:${action} xmlns:u="${service.type}">${fields}</u:${action}></s:Body></s:Envelope>`;
  const result = await requestXml(url, signal, 3500, { action: `${service.type}#${action}`, body });
  const response = result.Envelope?.Body?.[`${action}Response`];
  if (response == null) throw new Error('投屏设备未确认操作');
  return response || {};
}

module.exports = { discover, command, metadata };
