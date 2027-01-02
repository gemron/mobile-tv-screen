const http = require('http');
const path = require('path');
const fs = require('fs');
const { execFile, spawn } = require('child_process');
const express = require('express');
const cors = require('cors');
const { WebSocketServer, WebSocket } = require('ws');

const castState = require('./services/castState');
const { OutputService } = require('./services/output');
const { createProxyRouter } = require('./services/proxy');
const DlnaService = require('./protocols/dlna');
const AirPlayService = require('./protocols/airplay');
const TvBoxService = require('./protocols/tvbox');
const { BilibiliCastService } = require('./protocols/bilibiliCast');
const { createLibraryRouter } = require('./content/router');
const {
  getLanInterfaces,
  getPrimaryLanIp,
  loadDeviceIdentity,
  saveDeviceName,
} = require('./utils/network');

const { ROOT_DIR, DATA_DIR } = require('./utils/paths');
const APP_VERSION = require('../package.json').version;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');

if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

let acceptMediaUpload;
function receiveMediaUpload(req, res, next) {
  if (!acceptMediaUpload) {
    const multer = require('multer');
    const storage = multer.diskStorage({
      destination: (_, __, cb) => cb(null, UPLOAD_DIR),
      filename: (_, file, cb) => {
        const ext = path.extname(file.originalname || '') || '.bin';
        const safeName = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`;
        cb(null, safeName);
      },
    });
    acceptMediaUpload = multer({ storage, limits: { fileSize: 2 * 1024 * 1024 * 1024 } }).single('file');
  }
  return acceptMediaUpload(req, res, next);
}

function cleanupOldUploads(maxFiles = 12) {
  try {
    const entries = fs
      .readdirSync(UPLOAD_DIR)
      .map((name) => {
        const full = path.join(UPLOAD_DIR, name);
        const stat = fs.statSync(full);
        return { full, mtimeMs: stat.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (let i = maxFiles; i < entries.length; i++) {
      fs.unlinkSync(entries[i].full);
    }
  } catch {
    // Ignore cleanup errors
  }
}

/**
 * Lazily generate a crisp 10-second 60fps local H.264 MP4 sample using FFmpeg for offline cast testing.
 * @returns {Promise<string|null>}
 */
async function ensureSampleVideo() {
  const samplePath = path.join(DATA_DIR, 'sample-test.mp4');
  if (fs.existsSync(samplePath)) {
    const size = fs.statSync(samplePath).size;
    if (size > 10000 && size <= 5 * 1024 * 1024) {
      return samplePath;
    }
  }

  return new Promise((resolve) => {
    const ff = spawn(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=1280x720:rate=60:duration=10',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=10',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '28',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '96k',
        '-movflags',
        '+faststart',
        samplePath,
      ],
      { stdio: 'ignore', windowsHide: true }
    );
    ff.on('error', () => resolve(null));
    ff.on('exit', (code) => resolve(code === 0 ? samplePath : null));
  });
}

function launchDesktopWindow(url) {
  if (process.platform !== 'win32') return;
  const edgeCandidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ];
  const exe = edgeCandidates.find((p) => fs.existsSync(p));
  if (exe) {
    const child = spawn(exe, [`--app=${url}`, '--window-size=1280,800', '--autoplay-policy=no-user-gesture-required'], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return;
  }
  execFile('cmd', ['/c', 'start', '', url], { windowsHide: true }, () => {});
}

async function createAppServer(options = {}) {
  const port = Number(options.port ?? process.env.PORT ?? 8080);
  const airplayPort = Number(options.airplayPort ?? process.env.AIRPLAY_PORT ?? 7000);
  const enableDlna = options.enableDlna ?? process.env.DISABLE_DLNA !== '1';
  const enableAirplay = options.enableAirplay ?? process.env.DISABLE_AIRPLAY !== '1';
  const enableTvbox = options.enableTvbox ?? process.env.DISABLE_TVBOX !== '1';

  let identity = { ...loadDeviceIdentity(), ...options.identity };
  let preferredIp = getPrimaryLanIp();

  const getIdentity = () => identity;
  const getPreferredIp = () => preferredIp;

  const app = express();
  app.disable('x-powered-by');
  app.use(cors());

  let bilibiliService;
  const dlnaService = new DlnaService({ port, getIdentity, getPreferredIp,extraTargets:()=>bilibiliService?.discoveryTargets()||[] });
  const airplayService = new AirPlayService({
    mainPort: port,
    airplayPort,
    getIdentity,
    getPreferredIp,
  });
  const tvboxService = new TvBoxService({
    port: Number(options.tvboxPort ?? process.env.TVBOX_PORT ?? 9978),
    getIdentity,
    getPreferredIp,
    senderTimeout: options.tvboxSenderTimeout,
  });

  const output = new OutputService({
    controller: options.outputController,
    broadcast: broadcastWs,
    network: () => ({
      ...(options.outputNetwork ? options.outputNetwork() :
        getLanInterfaces().find(item => item.address === getPrimaryLanIp(preferredIp))),
      uuid: identity.uuid, port: actualPort,
    }),
  });
  app.use((req, res, next) => output.media.handle(req, res, next));

  // Static UI & Local Vendor Assets (zero external CDN dependency)
  app.use(express.static(PUBLIC_DIR, { maxAge: 0 }));
  app.use('/vendor/hls', express.static(path.join(ROOT_DIR, 'node_modules/hls.js/dist'), { maxAge: '7d' }));
  app.use('/vendor/mpegts', express.static(path.join(ROOT_DIR, 'node_modules/mpegts.js/dist'), { maxAge: '7d' }));
  app.use('/uploads', express.static(UPLOAD_DIR, { acceptRanges: true }));

  // Mount protocol routers
  app.use('/upnp', dlnaService.createRouter());
  app.use('/', airplayService.createRouter());
  if (enableTvbox) app.use('/', tvboxService.createRouter());
  const proxyRouter = createProxyRouter({dataDir:options.dataDir || DATA_DIR});
  const { Music } = require('./services/music');
  const { musicRouter, stream } = require('./services/music-router');
  app.get('/api/music/stream/:token', (req, res, next) => stream(music, req, res, next));
  app.use('/api', proxyRouter);

  // JSON parser scoped to API routes (after AirPlay raw parsers)
  // Full subscription documents may contain private URLs and request headers.
  app.use(['/api/library/sources/export', '/api/library/sources/restore'], (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.socket.remoteAddress !== req.socket.localAddress ||
        (req.headers.origin && URL.parse(req.headers.origin)?.host !== req.headers.host)) {
      return res.status(403).json({ error: '请在运行 MobileTV 的电脑上导入或导出备份。' });
    }
    next();
  }, express.json({ limit: '17mb' }));
  app.use('/api', express.json({ limit: '2mb' }));
  const subtitles = new (require('./services/subtitles').Subtitles)({ dataDir: options.dataDir || DATA_DIR, ...(options.subtitlesRequest ? { request: options.subtitlesRequest } : {}), ...(options.subtitlesApiBase ? { apiBase: options.subtitlesApiBase } : {}) });
  app.use('/api/subtitles', require('./services/subtitleRouter').createSubtitleRouter(subtitles));
  const libraryRouter = createLibraryRouter({ dataDir: options.dataDir || DATA_DIR, adFilter: proxyRouter.adFilter, subtitles });
  app.use('/api/library', libraryRouter);
  const music = new Music(options.dataDir || DATA_DIR, libraryRouter.library, broadcastWs);
  app.use('/api/music', musicRouter(music));
  const biliConfigFile=path.join(options.dataDir||DATA_DIR,'bilibili-cast.json');let savedBili={};try{savedBili=JSON.parse(fs.readFileSync(biliConfigFile,'utf8'));}catch{}
  let enableBilibili=options.enableBilibiliCast??(process.env.ENABLE_BILIBILI_CAST==='1'||savedBili.enabled===true);
  const bilibiliResolver=options.bilibiliResolveMedia||require('./content/bilibili-cast').createBilibiliResolver({getSite:()=>{const site=libraryRouter.library.sites.find(site=>site.adapter==='bili')||{},cookie=libraryRouter.library.accounts.get('bili').cookie;return {...site,headers:{...site.headers,...(cookie?{cookie}:{})}};}});
  bilibiliService=new BilibiliCastService({port:Number(options.bilibiliPort??process.env.BILIBILI_CAST_PORT??9958),mainPort:port,getIdentity,getPreferredIp,dlnaRouter:dlnaService.createRouter(),resolveMedia:bilibiliResolver,getAccount:()=>({signedIn:libraryRouter.library.accounts.get('bili').valid===true})});
  app.get('/api/bilibili-cast',(req,res)=>res.json({...castState.protocols.bilibili,enabled:enableBilibili,capabilities:{discovery:true,playbackControl:true,danmaku:true,accountTransfer:false,qualitySwitch:true,autoNext:true}}));
  app.get('/api/bilibili-cast/danmaku',async(req,res)=>{
    const state=castState.getSnapshot(),cid=state.metadata?.bilibili?.cid;
    if(state.protocol!=='BilibiliCast'||!state.url||Number(req.query.sessionId)!==state.sessionId||!cid){res.status(409).json({error:'弹幕播放会话已切换'});return;}
    if(!bilibiliResolver.danmaku){res.status(501).json({error:'此媒体解析器不提供弹幕'});return;}
    try{const items=await bilibiliResolver.danmaku(cid,AbortSignal.timeout(10000));if(castState.getSnapshot().sessionId!==state.sessionId){res.status(409).json({error:'弹幕播放会话已切换'});return;}res.json({sessionId:state.sessionId,cid,items});}catch{res.status(502).json({error:'暂时无法读取弹幕'});}
  });
  app.post('/api/bilibili-cast',async(req,res)=>{
    try{if(typeof req.body?.enabled!=='boolean')return res.status(400).json({error:'enabled 必须为布尔值'});
      if(req.body.enabled)await bilibiliService.start();else{dlnaService._sendSsdpAliveOrBye('ssdp:byebye',bilibiliService.discoveryTargets());await bilibiliService.stop();}
      enableBilibili=req.body.enabled;fs.mkdirSync(path.dirname(biliConfigFile),{recursive:true});fs.writeFileSync(biliConfigFile,JSON.stringify({enabled:enableBilibili}));if(enableDlna)dlnaService._sendSsdpAliveOrBye('ssdp:alive');res.json({...castState.protocols.bilibili,enabled:enableBilibili});
    }catch(error){res.status(503).json({error:'B站实验接收服务未能启动：'+error.message});}
  });

  async function buildStatusPayload() {
    const primaryIp = getPrimaryLanIp(preferredIp);
    const interfaces = getLanInterfaces();
    const mobileUrl = `http://${primaryIp}:${actualPort}/mobile.html`;
    let qrDataUrl = '';
    try {
      qrDataUrl = await require('qrcode').toDataURL(mobileUrl, {
        margin: 1,
        width: 240,
        color: { dark: '#0f172a', light: '#ffffff' },
      });
    } catch {
      qrDataUrl = '';
    }

    return {
      version: APP_VERSION,
      identity,
      primaryIp,
      interfaces,
      port: actualPort,
      tvUrl: `http://${primaryIp}:${actualPort}/`,
      mobileUrl,
      qrDataUrl,
      state: castState.getSnapshot(),
      logs: castState.getLogs(),
      history: castState.getHistory(),
      mediaCache: proxyRouter.mediaCache.stats(),
      playbackTasks: proxyRouter.cacheCenter.stats(),
      originalCache: proxyRouter.originalCache.stats(),
      remuxBuffer: proxyRouter.remuxBufferStats(),
    };
  }

  app.get('/api/status', async (req, res) => {
    res.json(await buildStatusPayload());
  });

  app.post('/api/device/name', async (req, res) => {
    const name = String(req.body?.name || '').trim();
    if (!name) {
      res.status(400).json({ error: '设备名称不能为空' });
      return;
    }
    identity = saveDeviceName(name);
    castState.addLog('System', `投屏设备名称修改为: ${identity.deviceName}`);
    if (enableAirplay) airplayService.restartBonjour();
    if (enableDlna) dlnaService._sendSsdpAliveOrBye('ssdp:alive');
    const payload = await buildStatusPayload();
    broadcastWs({ type: 'deviceInfo', data: payload });
    res.json(payload);
  });

  app.post('/api/device/ip', async (req, res) => {
    const ip = String(req.body?.ip || '').trim();
    const ifaces = getLanInterfaces();
    if (!ifaces.some((i) => i.address === ip)) {
      res.status(400).json({ error: '无效的网卡 IP 地址' });
      return;
    }
    preferredIp = ip;
    if (enableDlna) dlnaService._sendSsdpAliveOrBye('ssdp:alive');
    const payload = await buildStatusPayload();
    broadcastWs({ type: 'deviceInfo', data: payload });
    res.json(payload);
  });

  function outputRoute(handler) {
    return async (req, res) => {
      res.set('Cache-Control', 'no-store');
      if (req.headers.origin && URL.parse(req.headers.origin)?.host !== req.headers.host) {
        return res.status(403).json({ error: '请从 MobileTV 页面选择投屏设备' });
      }
      try {
        res.json(await handler(req.body || {}));
      } catch (error) {
        res.status(error.status || 502).json({ error: error.message || '投屏失败，请重新搜索' });
      }
    };
  }
  app.get('/api/output/devices', outputRoute(async () => ({ devices: await output.discover() })));
  app.post('/api/output/connect', outputRoute(async data => ({ state: await output.connect(data) })));
  app.post('/api/output/disconnect', outputRoute(async data => ({ state: await output.disconnect(data) })));

  app.post('/api/control', (req, res) => {
    const { action, url, title, mediaType, position, volume, muted, rotation, fitMode, streamMode, playbackRate, audioTrack, burnSubtitle } =
      req.body || {};
    if (req.body?.sessionId != null && Number(req.body.sessionId) !== castState.getSnapshot().sessionId && action !== 'cast') {
      res.status(409).json({ error: '播放会话已经切换' }); return;
    }

    switch (action) {
      case 'cast':
        if (!url) {
          res.status(400).json({ error: '缺少投屏媒体地址' });
          return;
        }
        castState.setMedia({
          url: String(url).trim(),
          protocol: 'WebCast',
          mediaType: mediaType || '',
          metadata: {
            title: title || '',
            mimeType: /\.mkv(?:[?#]|$)/i.test(String(url).trim()) ? 'video/x-matroska' : '',
          },
          clientIp: (req.ip || '').replace('::ffff:', ''),
          clientName: 'Web 投屏推送',
          autoPlay: true,
          streamMode: streamMode || 'auto',
        });
        break;
      case 'play':
        castState.play('Control');
        break;
      case 'toggle':
        if (castState.getSnapshot().status === 'PLAYING') castState.pause('Control');
        else castState.play('Control');
        break;
      case 'pause':
        castState.pause('Control');
        break;
      case 'stop':
        castState.stop('Control');
        break;
      case 'seek':
        castState.seek(position, 'Control');
        break;
      case 'volume':
        castState.setVolume(volume, 'Control');
        break;
      case 'mute':
        castState.setMute(muted, 'Control');
        break;
      case 'display':
        castState.setDisplayOptions({ rotation, fitMode, streamMode, playbackRate, audioTrack, burnSubtitle });
        break;
      default:
        res.status(400).json({ error: `未知控制指令: ${action}` });
        return;
    }

    res.json({ ok: true, state: castState.getSnapshot() });
  });

  // Built-in local sample media endpoint (works 100% offline for instant testing)
  app.get('/api/sample-video.mp4', async (req, res) => {
    const filePath = await ensureSampleVideo();
    if (!filePath) {
      res.status(503).json({ error: 'Sample generator unavailable' });
      return;
    }
    res.sendFile(filePath);
  });

  app.post('/api/cast/test', async (req, res) => {
    const mode = req.body?.mode || 'dlna-sim';
    const primaryIp = getPrimaryLanIp(preferredIp);
    const sampleUrl = `http://${primaryIp}:${actualPort}/api/sample-video.mp4`;
    const protocol = mode === 'airplay-sim' ? 'AirPlay' : 'DLNA';

    if (!await ensureSampleVideo()) return res.status(503).json({ error: '无法生成示例视频，请检查本机 FFmpeg。' });
    const snap = castState.setMedia({
      url: sampleUrl,
      protocol,
      mediaType: 'video',
      metadata: {
        title: `${protocol} 60FPS 本地流畅度测试流`,
        artist: 'MobileTvScreen Built-in Diagnostics',
      },
      clientIp: primaryIp,
      clientName: `${protocol} 自检模拟器`,
      autoPlay: true,
      streamMode: 'auto',
    });

    res.json({ ok: true, state: snap });
  });

  // Mobile local photo / video / audio upload & immediate cast
  app.post('/api/upload', receiveMediaUpload, (req, res) => {
    if (!req.file) {
      res.status(400).json({ error: '未接收到文件' });
      return;
    }

    cleanupOldUploads();
    const primaryIp = getPrimaryLanIp(preferredIp);
    const mediaUrl = `http://${primaryIp}:${actualPort}/uploads/${encodeURIComponent(req.file.filename)}`;
    const originalName = req.file.originalname || req.file.filename;
    const clientIp = (req.ip || '').replace('::ffff:', '');

    const uploadedMime = (!req.file.mimetype || req.file.mimetype === 'application/octet-stream') && /\.mkv$/i.test(originalName)
      ? 'video/x-matroska'
      : req.file.mimetype || '';
    const snap = castState.setMedia({
      url: mediaUrl,
      protocol: 'WebCast',
      metadata: {
        title: originalName,
        mimeType: uploadedMime,
      },
      clientIp,
      clientName: `手机本地文件 (${clientIp})`,
      autoPlay: true,
      streamMode: 'direct',
    });

    res.json({ ok: true, url: mediaUrl, state: snap });
  });

  app.post('/api/system/miracast', (req, res) => {
    if (process.platform !== 'win32') {
      res.status(400).json({ error: '仅 Windows 支持一键唤起系统无线投屏' });
      return;
    }
    execFile('explorer.exe', ['ms-settings:projections'], { windowsHide: true }, (err) => {
      if (err) {
        res.status(500).json({ error: err.message });
        return;
      }
      castState.addLog('System', '已唤起 Windows 系统无线投影 (Miracast) 设置面板');
      res.json({ ok: true });
    });
  });

  const server = http.createServer(app);
  if (enableTvbox) tvboxService.observeServer(server);
  const wss = new WebSocketServer({ noServer: true, path: '/ws' });
  server.on('upgrade', (req, socket, head) => {
    if (enableAirplay && airplayService.handleUpgrade(req, socket)) return;
    if (req.url.split('?')[0] === '/ws') {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    } else {
      socket.destroy();
    }
  });
  const clients = new Map(); // ws -> { role: 'tv'|'mobile' }

  function updateClientCounts() {
    let tvClients = 0;
    let mobileClients = 0;
    for (const meta of clients.values()) {
      if (meta.role === 'mobile') mobileClients++;
      else tvClients++;
    }
    castState.setProtocolStatus('websocket', {
      clients: clients.size,
      tvClients,
      mobileClients,
    });
  }

  function broadcastWs(payload, filterRole = null) {
    const raw = JSON.stringify(payload);
    for (const [ws, meta] of clients.entries()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (filterRole && meta.role !== filterRole) continue;
      ws.send(raw);
    }
  }

  // Forward CastStateService events to WebSocket clients
  const onStateChange = (snap) => {
    subtitles.reset(['IDLE', 'STOPPED'].includes(snap.status) ? null : snap.sessionId);
    proxyRouter.cacheCenter.setMedia(snap);
    proxyRouter.mediaTracks.setState(snap);
    proxyRouter.stopStaleSubtitleBurns(snap);
    broadcastWs({ type: 'state', data: snap });
  };
  const onProgress = (prog) => {
    const buffer = proxyRouter.originalCache.stats();
    broadcastWs({ type: 'progress', data: { ...prog, originalBuffer: buffer.active ? { active: true, profile: buffer.profile, highBitrate: buffer.highBitrate, bytes: buffer.bytes, maxBytes: buffer.maxBytes, aheadBytes: buffer.aheadBytes, targetSeconds: buffer.targetSeconds, contiguousAheadBytes: buffer.contiguousAheadBytes, historyBytes: buffer.historyBytes, estimatedAheadSeconds: buffer.estimatedAheadSeconds } : { active: false }, remuxBuffer: proxyRouter.remuxBufferStats() } });
  };
  const onCommand = (cmd) => {
    if (cmd.type === 'seek') proxyRouter.cacheCenter.scheduler.seek();
    broadcastWs({ type: 'command', data: cmd }, 'tv');
  };
  const onLog = (entry) => broadcastWs({ type: 'log', data: entry });
  const onProtoStatus = (protos) => broadcastWs({ type: 'protocols', data: protos });

  castState.on('stateChange', onStateChange);
  castState.on('progress', onProgress);
  castState.on('command', onCommand);
  castState.on('log', onLog);
  castState.on('protocolStatus', onProtoStatus);

  wss.on('connection', (ws, req) => {
    const urlObj = new URL(req.url, `http://127.0.0.1:${port}`);
    const role = urlObj.searchParams.get('role') === 'mobile' ? 'mobile' : 'tv';
    clients.set(ws, { role });
    updateClientCounts();

    ws.send(
      JSON.stringify({
        type: 'init',
        data: {
          identity,
          primaryIp: getPrimaryLanIp(preferredIp),
          port,
          state: castState.getSnapshot(),
          logs: castState.getLogs(),
          history: castState.getHistory(),
        },
      })
    );

    ws.on('message', (rawMsg) => {
      let msg;
      try {
        msg = JSON.parse(rawMsg.toString('utf8'));
      } catch {
        return;
      }

      if (msg.type === 'register' && (msg.role === 'tv' || msg.role === 'mobile')) {
        clients.set(ws, { role: msg.role });
        updateClientCounts();
        return;
      }

      if (msg.type === 'music-failed' && clients.get(ws)?.role === 'tv') {
        music.playbackFailed(msg.data?.sessionId, msg.data?.position);
        return;
      }
      if (msg.type === 'player-telemetry') {
        const data = msg.data || {}, snapshot = castState.getSnapshot();
        if (snapshot.output) return;
        if (clients.get(ws)?.role === 'tv' && data.sessionId === snapshot.sessionId && snapshot.url && snapshot.mediaType === 'video') {
          proxyRouter.cacheCenter.scheduler.telemetry(data, snapshot.status === 'PAUSED');
          proxyRouter.cacheCenter.setPlaybackInfo({ width: data.videoWidth, height: data.videoHeight, duration: Number.isFinite(data.duration) && data.duration > 0 ? data.duration : snapshot.duration }, snapshot.url);
        }
        castState.syncFromPlayer(data);
        return;
      }

      if (msg.type === 'control') {
        const d = msg.data || {};
        if (d.sessionId != null && Number(d.sessionId) !== castState.getSnapshot().sessionId) return;
        if (d.action === 'play') castState.play('Web');
        else if (d.action === 'pause') castState.pause('Web');
        else if (d.action === 'stop') castState.stop('Web');
        else if (d.action === 'seek') castState.seek(d.position, 'Web');
        else if (d.action === 'volume') castState.setVolume(d.volume, 'Web');
        else if (d.action === 'mute') castState.setMute(d.muted, 'Web');
        else if (d.action === 'display') castState.setDisplayOptions(d);
        return;
      }

      // WebRTC real-time screen/camera mirroring signaling relay
      if (['webrtc-offer', 'webrtc-answer', 'webrtc-ice', 'webrtc-stop'].includes(msg.type)) {
        if (msg.type === 'webrtc-offer') {
          castState.setMedia({
            url: 'webrtc://mirror',
            protocol: 'WebRTC',
            mediaType: 'mirror',
            metadata: { title: msg.title || '手机实时屏幕/相机镜像' },
            clientName: 'WebRTC 实时镜像',
            autoPlay: true,
            streamMode: 'direct',
          });
          broadcastWs(msg, 'tv');
        } else if (msg.type === 'webrtc-stop') {
          castState.stop('WebRTC');
          broadcastWs(msg, 'tv');
        } else if (msg.type === 'webrtc-answer') {
          broadcastWs(msg, 'mobile');
        } else {
          // Relay ICE candidates to the opposite role
          const senderRole = clients.get(ws)?.role || 'mobile';
          broadcastWs(msg, senderRole === 'mobile' ? 'tv' : 'mobile');
        }
      }
    });

    ws.on('close', () => {
      clients.delete(ws);
      updateClientCounts();
    });
  });

  await new Promise((resolve) => {
    server.listen(port, '0.0.0.0', resolve);
  });

  const actualPort = server.address().port;
  dlnaService.port = actualPort;
  airplayService.mainPort = actualPort;
  tvboxService.mainPort = actualPort;
  bilibiliService.mainPort = actualPort;

  if(enableBilibili)await bilibiliService.start().catch(error=>castState.addLog('BilibiliCast','实验服务启动失败',{error:error.code||error.message}));
  if (enableDlna) await dlnaService.start();
  if (enableAirplay) await airplayService.start();
  if (enableTvbox) await tvboxService.start();

  castState.addLog('System', `大屏服务已就绪: http://${getPrimaryLanIp(preferredIp)}:${actualPort}/`);

  return {
    app,
    server,
    wss,
    port: actualPort,
    dlnaService,
    airplayService,
    tvboxService,
    bilibiliService,
    music,
    async close() {
      await music.close();
      await output.close();
      proxyRouter.closeRemuxBuffers();
      await libraryRouter.library.close();
      await proxyRouter.adFilter.close();
      proxyRouter.cacheCenter.close();
      proxyRouter.mediaTracks.close();
      castState.off('stateChange', onStateChange);
      castState.off('progress', onProgress);
      castState.off('command', onCommand);
      castState.off('log', onLog);
      castState.off('protocolStatus', onProtoStatus);
      await dlnaService.stop();
      await airplayService.stop();
      await tvboxService.stop();
      await bilibiliService.stop();
      for (const ws of clients.keys()) {
        try {
          ws.terminate();
        } catch {}
      }
      clients.clear();
      wss.close();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

if (require.main === module) {
  createAppServer()
    .then(({ port }) => {
      const localUrl = `http://127.0.0.1:${port}/`;
      console.log(`MobileTvScreen running at ${localUrl}`);
      console.log(`LAN URL: http://${getPrimaryLanIp()}:${port}/`);
      if (process.env.NO_OPEN !== '1') {
        launchDesktopWindow(localUrl);
      }
    })
    .catch((err) => {
      console.error('Failed to start MobileTvScreen:', err);
      process.exit(1);
    });
}

module.exports = { createAppServer, ensureSampleVideo };
