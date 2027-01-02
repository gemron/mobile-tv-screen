(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const els = {
    headerDeviceName: $('headerDeviceName'),
    receiverName: $('receiverName'),
    dotDlna: $('dotDlna'),
    lblDlna: $('lblDlna'),
    dotAirplay: $('dotAirplay'),
    lblAirplay: $('lblAirplay'),
    dotTvbox: $('dotTvbox'),
    lblTvbox: $('lblTvbox'),
    dotWs: $('dotWs'),
    lblWs: $('lblWs'),
    ipSelect: $('ipSelect'),
    deviceNameInput: $('deviceNameInput'),
    btnSaveName: $('btnSaveName'),
    qrImg: $('qrImg'),
    mobileUrlText: $('mobileUrlText'),
    clientCountChip: $('clientCountChip'),
    guideIpAndroid: $('guideIpAndroid'),
    guideNameAndroid: $('guideNameAndroid'),
    guideNameApple: $('guideNameApple'),
    quickUrlInput: $('quickUrlInput'),
    btnQuickCast: $('btnQuickCast'),
    btnTestDlna: $('btnTestDlna'),
    btnTestAirplay: $('btnTestAirplay'),
    btnMiracast: $('btnMiracast'),
    historyList: $('historyList'),
    historyCountChip: $('historyCountChip'),
    btnStandbyFullscreen: $('btnStandbyFullscreen'),

    playerStage: $('playerStage'),
    mediaViewport: $('mediaViewport'),
    tvVideo: $('tvVideo'),
    tvMirrorVideo: $('tvMirrorVideo'),
    tvImage: $('tvImage'),
    audioStage: $('audioStage'),
    audioTitle: $('audioTitle'),
    audioArtist: $('audioArtist'),
    bufferingPill: $('bufferingPill'),
    startupTitle: $('startupTitle'),
    startupHint: $('startupHint'),
    retryStream: $('btnRetryStream'),

    hudTitle: $('hudTitle'),
    hudSubtitle: $('hudSubtitle'),
    metricPerf: $('metricPerf'),
    metricBuffer: $('metricBuffer'),
    hlsTransfer: $('hlsTransfer'),
    hlsSpeed: $('hlsSpeed'),
    hlsAhead: $('hlsAhead'),
    metricRemux: $('metricRemux'),
    metricProto: $('metricProto'),
    videoResolution: $('videoResolution'),
    btnStopCast: $('btnStopCast'),
    btnHudLogs: $('btnHudLogs'),
    seekRow: $('seekRow'),
    lblCurrentTime: $('lblCurrentTime'),
    lblDuration: $('lblDuration'),
    seekSlider: $('seekSlider'),
    seekPreview: $('seekPreview'),
    seekTime: $('seekTime'),
    seekFrame: $('seekFrame'),
    seekTrack: $('seekTrack'),
    seekBuffered: $('seekBuffered'),
    seekPlayed: $('seekPlayed'),
    btnRewind15: $('btnRewind15'),
    btnPlayPause: $('btnPlayPause'),
    btnForward15: $('btnForward15'),
    btnMute: $('btnMute'),
    volumeSlider: $('volumeSlider'),
    selectRate: $('selectRate'),
    selectStreamMode: $('selectStreamMode'),
    btnRotate: $('btnRotate'),
    btnFitMode: $('btnFitMode'),
    btnSnapshot: $('btnSnapshot'),
    btnPip: $('btnPip'),
    btnResyncVideo: $('btnResyncVideo'),
    btnFullscreen: $('btnFullscreen'),

    logDrawer: $('logDrawer'),
    logBody: $('logBody'),
    btnOpenLogs: $('btnOpenLogs'),
    btnCloseLogs: $('btnCloseLogs'),
  };

  let ws = null;
  let currentState = null;
  let activeSessionId = -1;
  let activeUrl = '';
  let activeStreamMode = 'auto';
  let requestedStreamMode = 'auto';
  let activeAudioTrack = null, activeBurnSubtitle = null;
  let remuxRequestId = '', remuxRequestSerial = 0, preparedRanges = [];
  let remuxPlayer = null, nativeRemuxOnly = false;
  let transcodeBase = 0;
  let streamDuration = 0;
  let hlsRecoveryTimer = null;
  let hlsFailure = null;
  let originalBufferTimer = null;
  let originalBufferReady = false;
  let hlsPlayer = null;
  let hlsBuffer = null;
  let mpegtsPlayer = null;
  let peerConn = null;
  let pendingStartPos = 0;
  let pendingStartUnit = 'auto';
  let fallbackStage = 0; // 0: initial, 1: proxy fallback, 2: transcode fallback
  let isUserSeeking = false;
  let previewTimer = null;
  let previewKey = '';
  let hudTimer = null;
  let viewportClickTimer = null;
  const viewportClickDelay = (window.mobileTVDoubleClickMs || 500) + 50;
  let ignoreNextViewportClick = false;
  let lastTelemetrySentMs = 0;
  let lastFrameCount = 0;
  let lastDroppedCount = 0;
  let lastFrameTs = performance.now();
  let autoplayMutedFallback = null, streamEpoch = 0;
  let videoClockRequest = null;
  let lastClockSample = -Infinity;
  let lateVideoSamples = 0;
  let lastVideoResync = -Infinity;
  let automaticVideoResyncs = 0;
  let videoWasResynced = false;
  let streamModeBeforeAudioSync = null;
  let audioClockProbe = null;
  const mpvApi = window.mobileTVMpv?.available ? window.mobileTVMpv : null;
  let desktopPip = false;
  let mpvActive = false, mpvFailedSession = -1, mpvLoadSerial = 0, mpvSeekPending = null;
  const LIVE_STALL_MS = 12000, LIVE_RETRIES = 2;
  let mpvState = { time: 0, duration: 0, paused: true, buffering: false, width: 0, height: 0, cacheDuration: 0, cacheRanges: [], fps: 0, dropped: 0, tracks: [], ended: false, codec: '' };
  window.MobileTVPlayerState = () => currentState;
  window.MobileTVActiveStreamMode = () => activeStreamMode;
  window.MobileTVMpvActive = () => mpvActive;
  window.MobileTVMpvPlaying = () => Boolean(mpvActive && !mpvState.paused && !mpvState.buffering && !mpvState.ended && currentState?.status === 'PLAYING');

  function isMatroskaMedia(rawUrl, mime = currentState?.metadata?.mimeType || '') {
    if (/matroska/i.test(mime || '')) return true;
    if (!rawUrl) return false;
    try {
      let current = new URL(rawUrl, location.href);
      for (let depth = 0; depth < 4 && current.origin === location.origin && ['/api/proxy', '/api/transcode'].includes(current.pathname); depth++) {
        const inner = current.searchParams.get('url');
        if (!inner) break;
        current = new URL(inner, location.href);
      }
      if (/\.mkv$/i.test(current.pathname)) return true;
    } catch {}
    let decoded = String(rawUrl);
    try { decoded = decodeURIComponent(decoded); } catch {}
    return /\.mkv(?:$|[?#&])/i.test(decoded);
  }

  function playbackPosition() {
    if (currentState?.output) return Number(currentState.position) || 0;
    if (mpvActive) return Math.max(0, Number(mpvState.time) || 0);
    const mediaOffset = remuxPlayer?.offset || 0;
    return Math.max(0, (Number(els.tvVideo.currentTime) || 0) - mediaOffset) + transcodeBase;
  }
  window.MobileTVPlaybackPosition=playbackPosition;
  window.MobileTVPlaybackDuration=playbackDuration;
  window.MobileTVPlaybackControl=postControl;
  window.MobileTVPlayerDisplay=payload=>postControl({action:'display',...payload});

  function playbackDuration() {
    if (currentState?.output) return Number(currentState.duration) || 0;
    if (mpvActive) return Number(mpvState.duration) > 0 ? Number(mpvState.duration) : streamDuration || Number(currentState?.duration) || 0;
    const duration = Number(els.tvVideo.duration);
    // A growing fMP4 duration is the data received so far, not the movie length.
    if (activeStreamMode === 'transcode') return streamDuration;
    return Number.isFinite(duration) && duration > 0 ? duration : Number(currentState?.duration) || 0;
  }

  function seekPlayback(position) {
    resetVideoClock();
    const target = Math.max(0, Number(position) || 0);
    // A second keyboard step can arrive before the video fires timeupdate.
    if (!isUserSeeking) {
      els.seekSlider.value = target;
      els.lblCurrentTime.textContent = formatSec(target);
    }
    if (mpvActive && mpvApi) {
      if (mpvState.interruption) {
        cancelEpisodeRecovery();
        els.retryStream.hidden = true;
        els.bufferingPill.classList.remove('show', 'loading');
      }
      const duration = playbackDuration();
      const clamped = duration > 0 ? Math.min(target, Math.max(0, duration - 0.05)) : target;
      mpvState.eofCacheEnd = null;
      const wasEnded = mpvState.ended;
      mpvState.time = clamped;
      mpvState.ended = false;
      mpvSeekPending = { target: clamped, until: performance.now() + 900 };
      if (!isUserSeeking) {
        els.seekSlider.value = clamped;
        els.lblCurrentTime.textContent = formatSec(clamped);
      }
      mpvApi.command('seek', clamped, 'absolute+exact');
      if (wasEnded && currentState?.status === 'PLAYING') mpvApi.setProperty('pause', false);
      updateSeekBuffer();
      window.MobileTVSkips?.onSeeking?.();
      window.MobileTVDanmaku?.onSeeking?.();
      window.MobileTVSubtitles?.sync?.();
      return;
    }
    const video = els.tvVideo;
    if (activeStreamMode === 'transcode') {
      const relative = target - transcodeBase;
      const elementTarget = relative + (remuxPlayer?.offset || 0);
      const containsTarget = ranges => {
        for (let i = 0; i < ranges.length; i++) {
          if (elementTarget >= ranges.start(i) && elementTarget < ranges.end(i)) return true;
        }
        return false;
      };
      if (!containsTarget(video.buffered) || (video.seekable && !containsTarget(video.seekable))) {
        if (remuxPlayer?.seekPrepared(relative, preparedRanges, transcodeBase)) return;
        pendingStartPos = 0;
        attachVideoOrAudioStream(activeUrl, 'transcode', target);
        return;
      }
      video.currentTime = elementTarget;
    } else video.currentTime = target;
  }

  function resetVideoClock() {
    if (videoClockRequest !== null) els.tvVideo.cancelVideoFrameCallback?.(videoClockRequest);
    videoClockRequest = null;
    lastClockSample = -Infinity;
    lateVideoSamples = 0;
  }

  function canResyncVideo(video) {
    return Boolean(!mpvActive && activeUrl && currentState?.mediaType === 'video' && !currentState.metadata?.isLive &&
      !video.seeking && !video.ended && video.videoWidth && video.readyState >= 2 &&
      Number.isFinite(video.currentTime) && playbackDuration() > 0);
  }

  function startAudioSync() {
    const position = playbackPosition();
    streamDuration = playbackDuration();
    streamModeBeforeAudioSync = activeStreamMode;
    activeStreamMode = 'transcode';
    els.selectStreamMode.value = 'transcode';
    pendingStartPos = 0;
    fallbackStage = 2;
    attachVideoOrAudioStream(activeUrl, 'transcode', position);
    window.MobileTVUI?.toast?.('正在用兼容封装同步音画');
  }

  function resyncVideo(manual = false) {
    if (mpvActive && mpvApi && activeUrl && currentState?.mediaType === 'video' && !currentState.metadata?.isLive) {
      seekPlayback(playbackPosition());
      window.MobileTVUI?.toast?.('正在重新同步音画');
      return true;
    }
    if (!canResyncVideo(els.tvVideo)) return false;
    const useCompatibleClock = (manual || videoWasResynced) && requestedStreamMode === 'auto' && !hlsPlayer && !mpegtsPlayer;
    if (streamModeBeforeAudioSync === null && activeBurnSubtitle === null && !isServerRemux(activeUrl) &&
        (useCompatibleClock || activeStreamMode === 'transcode')) {
      startAudioSync();
    } else {
      // A small backward seek flushes the decoder while retaining the current source.
      seekPlayback(Math.max(0, playbackPosition() - 0.15));
      window.MobileTVUI?.toast?.('正在重新同步音画');
    }
    videoWasResynced = true;
    lastVideoResync = performance.now();
    return true;
  }

  function canSampleVideoClock(video) {
    return canResyncVideo(video) && currentState.status === 'PLAYING' && !video.paused &&
      !document.hidden && !isUserSeeking && video.readyState >= 3 &&
      !hlsPlayer && !mpegtsPlayer && activeStreamMode !== 'transcode';
  }

  function checkAudioClock(video) {
    if (requestedStreamMode !== 'auto' || !canSampleVideoClock(video) || activeAudioTrack !== null || activeBurnSubtitle !== null) return;
    if (audioClockProbe) {
      if (audioClockProbe.needsSync) {
        audioClockProbe.needsSync = false;
        startAudioSync();
      }
      return;
    }
    const mime = currentState.metadata?.mimeType || '';
    let source;
    try { source = new URL(activeUrl, location.href); } catch { return; }
    const file = source.pathname === '/api/proxy' ? source.searchParams.get('url') : source.pathname;
    if (!/^(video\/mp4|video\/quicktime)\b/i.test(mime) && !/\.(mp4|m4v|mov)(?:[?#]|$)/i.test(file || '')) return;
    const controller = new AbortController();
    const probe = audioClockProbe = { controller, needsSync: false };
    fetch('/api/media/audio-clock?sessionId=' + encodeURIComponent(activeSessionId), { signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(result => { probe.needsSync = result?.needsSync === true; })
      .catch(() => {});
  }

  function sampleVideoClock(video) {
    if (!canSampleVideoClock(video)) { resetVideoClock(); return; }
    if (videoClockRequest !== null || typeof video.requestVideoFrameCallback !== 'function' || automaticVideoResyncs >= 2) return;
    const request = video.requestVideoFrameCallback((now, frame) => {
      if (videoClockRequest !== request) return;
      videoClockRequest = null;
      if (!canSampleVideoClock(video) || !Number.isFinite(frame.mediaTime) ||
          now - frame.expectedDisplayTime > 200 || video.currentTime - frame.mediaTime < 0.45) {
        resetVideoClock();
        return;
      }
      // Require consecutive samples so normal frame cadence and isolated stalls
      // cannot trigger a seek. Limit automatic corrections within each source.
      if (now - lastClockSample > 2000) lateVideoSamples = 0;
      lastClockSample = now;
      lateVideoSamples++;
      if (lateVideoSamples < 3 || now - lastVideoResync < 10000 || video.currentTime < 1) return;
      // Only resynchronize automatically when the target is already available.
      const target = video.currentTime - 0.15;
      const buffered = video.buffered;
      for (let i = 0; i < buffered.length; i++) {
        if (target < buffered.start(i) || target >= buffered.end(i)) continue;
        if (resyncVideo()) automaticVideoResyncs++;
        break;
      }
    });
    videoClockRequest = request;
  }

  function clearMutedFallback() {
    if (!autoplayMutedFallback) return;
    autoplayMutedFallback.abort();
    autoplayMutedFallback = null;
    els.tvVideo.muted = Boolean(currentState?.muted);
  }

  async function safePlay(video) {
    const epoch = streamEpoch;
    try {
      await video.play();
    } catch (err) {
      if (epoch !== streamEpoch) return;
      if (!video.muted && (err?.name === 'NotAllowedError' || String(err).includes('NotAllowedError'))) {
        if (currentState?.protocol === 'Music') {
          window.MobileTVMusic?.blocked(activeSessionId);
          postControl({ action: 'pause' });
          return;
        }
        const fallback = autoplayMutedFallback = new AbortController();
        video.muted = true;
        // Keep showing connection progress until the muted attempt actually plays.
        const restoreAudio = () => {
          if (autoplayMutedFallback !== fallback) return;
          clearMutedFallback();
          if (!startup && els.retryStream.hidden) els.bufferingPill.classList.remove('show');
        };
        document.addEventListener('pointerdown', restoreAudio, { once: true, signal: fallback.signal });
        document.addEventListener('keydown', restoreAudio, { once: true, signal: fallback.signal });
        await video.play().catch(() => {});
      }
    }
  }

  function startNativePlayback(video) {
    if (activeStreamMode === 'transcode' && currentState?.mediaType === 'video' && isMatroskaMedia(activeUrl) && video.readyState >= 1 && !video.videoWidth) {
      reportVideoDecoderFailure(video);
      return;
    }
    let original = false;
    try {
      const proxy = new URL(activeUrl, location.href);
      const source = proxy.origin === location.origin && proxy.pathname === '/api/proxy' && proxy.searchParams.has('headerContext') ? new URL(proxy.searchParams.get('url')) : null;
      original = source?.protocol === 'https:' && !source.port && /^dl-pc-[a-z0-9-]+\.drive\.quark\.cn$/i.test(source.hostname);
    } catch { /* Ordinary media starts immediately. */ }
    if (!original || originalBufferReady || hlsPlayer || mpegtsPlayer) { safePlay(video); return; }
    if (originalBufferTimer !== null) return;
    let bufferingSince = null;
    const check = () => {
      originalBufferTimer = null;
      if (currentState?.status !== 'PLAYING') return;
      let ahead = 0;
      for (let i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= video.currentTime + 0.25 && video.buffered.end(i) > video.currentTime) ahead = video.buffered.end(i) - video.currentTime;
      }
      if ((ahead > 0 || video.readyState >= 1) && bufferingSince === null) bufferingSince = performance.now();
      const duration = playbackDuration();
      // Fragmented MP4 preloading is often capped to one short fragment while
      // paused; use a smaller attainable reserve rather than waiting 12 seconds.
      const reserve = activeStreamMode === 'transcode' ? 2 : 10;
      const target = Math.min(reserve, duration > 0 ? Math.max(0, duration - playbackPosition()) : reserve);
      // Build a short reserve for a variable-rate original, but never wait
      // indefinitely when Chromium limits preloading while paused. Some MKV
      // streams expose a decoded frame without any buffered time ranges.
      const frameWithoutRanges = video.readyState >= 2 && video.videoWidth > 0 && video.buffered.length === 0;
      if (frameWithoutRanges || (ahead > 0 && ahead >= target - 0.15) || (bufferingSince !== null && performance.now() - bufferingSince >= 12000)) {
        originalBufferReady = true; safePlay(video); return;
      }
      const message = ahead > 0 ? `正在缓冲 · ${Math.floor(ahead)} / ${Math.ceil(target)} 秒` : '正在读取原文件…';
      if (els.bufferingPill.textContent !== message) els.bufferingPill.textContent = message;
      els.bufferingPill.classList.add('show');
      originalBufferTimer = setTimeout(check, 200);
    };
    check();
  }

  function reportVideoDecoderFailure(video) {
    video.pause();
    endStartup();
    els.bufferingPill.classList.remove('loading');
    els.bufferingPill.textContent = '当前浏览器无法解码这路视频，请检查硬件加速或切换播放线路';
    els.bufferingPill.classList.add('show');
    if (currentState?.status === 'PLAYING') postControl({ action: 'pause' });
  }

  function formatSec(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) {
      return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
    }
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function isSameOriginStreamUrl(url) {
    if (!url) return true;
    if (url.startsWith('blob:') || url.startsWith('data:')) return true;
    try {
      return new URL(url, location.href).origin === location.origin;
    } catch {
      return false;
    }
  }

  function resolvePlaybackUrl(rawUrl, mode, start = 0) {
    if (!rawUrl || rawUrl.startsWith('webrtc://')) return rawUrl;
    if(isServerRemux(rawUrl))return rawUrl;
    let upstreamUrl = rawUrl;
    try {
      const input = new URL(rawUrl, location.href);
      if (mode === 'proxy' && input.origin === location.origin && input.pathname === '/api/proxy') return rawUrl;
      if (mode === 'transcode' && start > 0 && input.origin === location.origin && input.pathname === '/api/proxy') {
        input.searchParams.set('seekRead', '1');
      }
      upstreamUrl = input.href;
    } catch {}
    if (mode === 'transcode') {
      return `/api/transcode?url=${encodeURIComponent(upstreamUrl)}`;
    }
    if (mode === 'proxy') {
      return `/api/proxy?url=${encodeURIComponent(upstreamUrl)}`;
    }
    if (mode === 'direct') {
      return rawUrl;
    }
    // Phones often serve LAN media without CORS headers. Proxy every other origin,
    // including private IPs, so HLS playlists, keys and segments can all be loaded.
    return isSameOriginStreamUrl(rawUrl) ? rawUrl : `/api/proxy?url=${encodeURIComponent(upstreamUrl)}`;
  }

  function isServerRemux(url){try{const value=new URL(url,location.href);return value.origin===location.origin&&value.pathname==='/api/transcode';}catch{return false;}}

  function mediaDomain(address) {
    if (!address) return '';
    try {
      let url = new URL(address, location.href);
      // The transcode endpoint can wrap an already proxied playlist.
      while (url.origin === location.origin && /^\/api\/(?:proxy|transcode)$/.test(url.pathname)) {
        const inner = url.searchParams.get('url');
        if (!inner) return '';
        url = new URL(inner, location.href);
      }
      return /^https?:$/.test(url.protocol) && url.origin !== location.origin ? url.hostname : '';
    } catch { return ''; }
  }

  function mediaHeader(data, name) {
    const request = data.networkDetails;
    const url = request?.responseURL || data.response?.url || data.context?.url || data.url || data.frag?.url;
    return isSameOriginStreamUrl(url) ? request?.getResponseHeader?.(name) || request?.headers?.get?.(name) : null;
  }

  function mediaRedirects(data) {
    const value = mediaHeader(data, 'X-Media-Redirects');
    if (!value) return [];
    try {
      const hops = JSON.parse(value);
      return Array.isArray(hops) ? hops.filter(hop => hop?.from && hop.to && hop.status).slice(0, 8) : [];
    } catch { return []; }
  }

  function hlsError(data, rawUrl, playlistRedirects) {
    const request = data.networkDetails;
    const url = request?.responseURL || data.response?.url || data.context?.url || data.url || data.frag?.url;
    const header = name => mediaHeader(data, name);
    const code = Number(data.response?.code || request?.status || 0);
    const domain = header('X-Media-Host') || mediaDomain(url) || mediaDomain(rawUrl);
    const invalid = header('X-Media-Segment-Error');
    const kind = /^frag/.test(data.details) ? '视频分片' : /^key/.test(data.details) ? '密钥' : '播放列表';
    let message = kind + (/timeout/i.test(data.details) ? '加载超时' : '加载失败');
    if (invalid === 'invalid-playlist') message = '播放列表已失效或格式错误';
    if (invalid === 'invalid-segment') message = '视频分片格式错误';
    if (code >= 400) message += ' · HTTP ' + code;
    let reason;
    try { reason = decodeURIComponent(header('X-Media-Reason') || ''); } catch {}
    reason ||= ({ 401: '源站要求身份验证', 403: '源站拒绝了请求', 404: '源站未找到该资源',
      410: '资源已失效', 429: '请求过于频繁', 503: '源站暂时不可用' })[code];
    if (reason) message += '\n' + reason;
    return { message, domain, redirects: [...playlistRedirects, ...mediaRedirects(data)] };
  }

  function clearViewportClick() {
    if (viewportClickTimer !== null) {
      clearTimeout(viewportClickTimer);
      viewportClickTimer = null;
    }
  }

  function syncMpvTransform() {
    if (!mpvActive || !mpvApi) return;
    const rot = currentState?.rotation || 0;
    const fit = currentState?.fitMode || 'contain';
    mpvApi.setProperty('video-rotate', rot);
    mpvApi.setProperty('panscan', fit === 'cover' ? 1 : 0);
    mpvApi.setProperty('keepaspect', fit !== 'fill');
  }

  function syncMpvTracks() {
    if (!mpvActive || !mpvApi) return;
    const audios = mpvState.tracks.filter(t => t.type === 'audio');
    const subs = mpvState.tracks.filter(t => t.type === 'sub');
    if (currentState?.audioTrack != null && audios[currentState.audioTrack]) {
      mpvApi.setProperty('aid', audios[currentState.audioTrack].id);
    } else if (currentState?.audioTrack == null) {
      mpvApi.setProperty('aid', 'auto');
    }
    if (currentState?.burnSubtitle != null && subs[currentState.burnSubtitle]) {
      mpvApi.setProperty('sid', subs[currentState.burnSubtitle].id);
    } else if (currentState?.burnSubtitle === null) {
      mpvApi.setProperty('sid', 'no');
    }
  }

  async function checkLiveStream() {
    const live = mpvState.live;
    if (!live || !activeUrl || live.sessionId !== activeSessionId) return;
    const now = performance.now();
    if (now - live.lastActivity < LIVE_STALL_MS) {
      // Only poll after a real playback timestamp jump. A large cache-end
      // alone can refer to a future segment that hasn't played yet.
      const probe = live.probe;
      if (!probe || probe.pending || now > probe.until) return;
      if (mpvState.buffering || now - live.lastFrame > 1500) {
        probe.bad = 0;
        return;
      }
      probe.pending = true;
      const sample = await mpvApi.command('get_property', 'avsync').catch(() => null);
      probe.pending = false;
      if (mpvState.live !== live || live.probe !== probe || currentState?.status !== 'PLAYING' ||
          currentState.output || mpvState.buffering || performance.now() > probe.until) return;
      probe.bad = Number.isFinite(sample?.data) && Math.abs(sample.data) >= 1 ? probe.bad + 1 : 0;
      if (probe.bad < 3) return;
    }
    if (live.attempt >= LIVE_RETRIES) {
      stopMpv();
      showStreamFailure({ message: '直播连接中断，请重新加载或切换线路。', domain: mediaDomain(activeUrl) });
      return;
    }
    // Reopen the same source at its live edge, never seek to the old PTS.
    attachVideoOrAudioStream(activeUrl, activeStreamMode, 0, live.attempt + 1);
  }

  // A signed VOD URL can expire while mpv is still playing buffered frames.
  // EOF then describes the end of the bytes received, not the end of the episode.
  function interruptedEpisodePosition() {
    if (currentState?.protocol !== 'Library' || currentState.metadata?.isLive || !mpvState.loaded ||
        !window.MobileTVRecoverEpisode || mpvState.live || mpvSeekPending || isUserSeeking) return null;
    const duration = playbackDuration();
    const position = mpvState.time;
    if (!Number.isFinite(duration) || duration <= 0 || position <= 0) return null;
    // Some demuxers snap time-pos to the advertised duration on a short read.
    const end = mpvState.eofCacheEnd;
    const actual = end > 0 && position >= duration - 1 ? Math.min(end, position) : position;
    return duration - actual > 5 ? actual : null;
  }

  function cancelEpisodeRecovery() {
    mpvState.interruption?.controller?.abort();
    mpvState.interruption = null;
  }

  async function recoverEpisode(position, manual = false) {
    if (mpvState.interruption?.controller) return;
    endStartup();
    const sessionId = activeSessionId, controller = new AbortController();
    const interruption = mpvState.interruption = { sessionId, position, controller };
    mpvState.time = position;
    mpvState.ended = false;
    mpvState.buffering = true;
    els.seekSlider.value = position;
    els.lblCurrentTime.textContent = formatSec(position);
    els.retryStream.hidden = true;
    els.bufferingPill.textContent = '播放中断，正在从 ' + formatSec(position) + ' 附近恢复…';
    els.bufferingPill.classList.add('show', 'loading');
    sendTelemetry(true);
    try {
      if (!manual && currentState.status === 'PAUSED') throw new Error('播放已暂停');
      await window.MobileTVRecoverEpisode(sessionId, position, manual, controller.signal);
    } catch (error) {
      if (controller.signal.aborted || mpvState.interruption !== interruption || activeSessionId !== sessionId) return;
      interruption.controller = null;
      mpvState.buffering = false;
      sendTelemetry(true);
      showStreamFailure({ message: '播放在 ' + formatSec(position) + ' 中断，已保留进度。请重新加载或手动换线。', domain: error.domain || mediaDomain(activeUrl) });
    }
  }

  function stopMpv() {
    // The replacement state may arrive over WebSocket before the recovery HTTP reply.
    if (mpvState.interruption?.sessionId === currentState?.sessionId || !currentState?.url) cancelEpisodeRecovery();
    mpvLoadSerial++;
    mpvSeekPending = null;
    const rootCls = document.documentElement?.classList;
    if (!mpvActive && !rootCls?.contains?.('mpv-active') && !rootCls?.contains?.('mpv-surface-ready')) return;
    mpvActive = false;
    rootCls?.remove?.('mpv-active', 'mpv-surface-ready');
    mpvState = { time: 0, duration: 0, paused: true, buffering: false, width: 0, height: 0, cacheDuration: 0, cacheRanges: [], fps: 0, dropped: 0, tracks: [], ended: false, codec: '' };
    window.MobileTVSubtitles?.sync?.();
    mpvApi?.stop?.();
  }

  if (mpvApi) {
    mpvApi.onEvent(msg => {
      if (msg.event === 'mpv-surface-ready') {
        document.documentElement?.classList?.toggle?.('mpv-surface-ready', Boolean(msg.ready && mpvActive && !currentState?.output));
        mpvState.surfaceReady = Boolean(msg.ready);
        nativeFrameReady();
        return;
      }
      if (!mpvActive || currentState?.output) return;
      if (mpvState.interruption) return;
      if (msg.event === 'property-change') {
        const { name, data } = msg;
        if (name === 'time-pos' && Number.isFinite(data)) {
          const pos = Math.max(0, data);
          const live = mpvState.live;
          if (live && pos !== mpvState.time) {
            const now = performance.now();
            if (live.hasFrame && Math.abs(pos - mpvState.time) > 5) {
              live.probe = { until: now + 12000, bad: 0, pending: false };
              live.stableSince = now;
            }
            live.hasFrame = true;
            // Count wall-clock playback, not the stream's discontinuous PTS.
            if (now - live.lastFrame > 2500 || mpvState.buffering) live.stableSince = now;
            live.lastFrame = live.lastActivity = now;
            if (now - live.stableSince >= 30000) live.attempt = 0;
          }
          if (mpvSeekPending) {
            if (Math.abs(pos - mpvSeekPending.target) <= 1.5 || performance.now() >= mpvSeekPending.until) {
              mpvSeekPending = null;
            } else {
              return;
            }
          }
          mpvState.time = pos;
          if (!isUserSeeking) {
            els.seekSlider.value = mpvState.time;
            els.lblCurrentTime.textContent = formatSec(mpvState.time);
          }
          updateSeekBuffer();
          window.MobileTVSkips?.onTimeUpdate?.();
          window.MobileTVSubtitles?.sync?.();
          sendTelemetry(false);
        } else if (name === 'duration' && Number.isFinite(data) && data > 0) {
          mpvState.duration = data;
          if (!streamDuration) streamDuration = data;
          els.seekSlider.max = playbackDuration();
          els.lblDuration.textContent = formatSec(playbackDuration());
          if (pendingStartUnit !== 'seconds' && pendingStartPos > 0 && pendingStartPos <= 1 && !currentState?.metadata?.isLive) {
            const target = data * pendingStartPos;
            pendingStartPos = 0;
            seekPlayback(target);
          }
          updateSeekBuffer();
        } else if (name === 'pause') {
          mpvState.paused = Boolean(data);
          sendTelemetry(true);
        } else if (name === 'paused-for-cache') {
          if (data && mpvState.live && !mpvState.buffering) {
            mpvState.live.lastActivity = performance.now();
          }
          mpvState.buffering = Boolean(data);
          if (mpvState.buffering) {
            els.bufferingPill.textContent = '正在缓冲…';
            els.bufferingPill.classList.add('show', 'loading');
          } else nativeFrameReady();
        } else if (name === 'width' && Number(data) > 0) {
          mpvState.width = Number(data);
          updateVideoResolution();
        } else if (name === 'height' && Number(data) > 0) {
          mpvState.height = Number(data);
          updateVideoResolution();
        } else if (name === 'track-list' && Array.isArray(data)) {
          mpvState.tracks = data;
          if (startup && mpvState.started) nativeFrameReady();
          window.MobileTVTracks?.setMpvTracks?.(data);
          syncMpvTracks();
        } else if (name === 'demuxer-cache-duration' && Number.isFinite(data)) {
          mpvState.cacheDuration = Math.max(0, data);
          updateSeekBuffer();
        } else if (name === 'demuxer-cache-state' && data && typeof data === 'object') {
          const live = mpvState.live;
          if (live) {
            // A slow segment can still be arriving while playback is stalled.
            if (data['total-bytes'] > live.bytes || data['cache-end'] > live.end) {
              live.lastActivity = performance.now();
            }
            if (Number.isFinite(data['total-bytes'])) live.bytes = data['total-bytes'];
            if (Number.isFinite(data['cache-end'])) live.end = data['cache-end'];
          }
          const ranges = Array.isArray(data['seekable-ranges'])
            ? data['seekable-ranges'].filter(r => Number.isFinite(r?.start) && Number.isFinite(r?.end) && r.end > r.start).map(r => [Math.max(0, r.start), r.end])
            : [];
          mpvState.eofCacheEnd = data.eof && Number.isFinite(data['cache-end']) ? data['cache-end'] : null;
          mpvState.cacheRanges = ranges;
          if (Number.isFinite(data['cache-duration'])) mpvState.cacheDuration = Math.max(0, data['cache-duration']);
          updateSeekBuffer();
        } else if (name === 'estimated-vf-fps' && Number.isFinite(data)) {
          mpvState.fps = Math.max(0, Math.round(data));
        } else if (name === 'frame-drop-count' && Number.isFinite(data)) {
          mpvState.dropped = Math.max(0, data);
        } else if (name === 'video-codec' && typeof data === 'string') {
          mpvState.codec = data;
        } else if (name === 'eof-reached') {
          if (mpvState.live && data === true) {
            // A closed live connection is not a completed episode.
            mpvState.buffering = true;
            els.bufferingPill.textContent = '直播中断，等待恢复…';
            els.bufferingPill.classList.add('show', 'loading');
            return;
          }
          if (data === true) {
            // Old EOF notifications may still be queued while mpv replaces a file.
            if (currentState?.protocol === 'Library' && !mpvState.loaded) return;
            const interrupted = interruptedEpisodePosition();
            if (interrupted !== null) {
              recoverEpisode(interrupted);
              return;
            }
          }
          mpvState.ended = data === true;
          if (mpvState.ended) {
            sendTelemetry(true);
            window.dispatchEvent(new Event('mobiletv-media-ended'));
            if (!['BilibiliCast', 'Music'].includes(currentState?.protocol)) postControl({ action: 'pause' });
          }
        }
      } else if (msg.event === 'playback-restart' || msg.event === 'file-loaded') {
        mpvState.loaded = true;
        if (startup) els.bufferingPill.textContent = '正在准备画面…';
        if (msg.event === 'playback-restart') {
          mpvState.started = true;
          mpvSeekPending = null;
          mpvState.buffering = false;
          nativeFrameReady();
        }
        if (pendingStartUnit === 'seconds' || pendingStartPos > 1) pendingStartPos = 0;
        if (!startup) els.retryStream.hidden = true;
        window.MobileTVSkips?.onTimeUpdate?.();
        window.MobileTVSubtitles?.sync?.();
        sendTelemetry(true);
      } else if ((msg.event === 'end-file' && msg.reason === 'error') || msg.event === 'mpv-exit' || msg.event === 'mpv-surface-error') {
        console.warn('[mpv] fallback after event:', msg.event, msg.reason || '', msg.file_error || '');
        const resumeAt = mpvState.time;
        if (resumeAt > 0) {
          pendingStartPos = resumeAt;
          pendingStartUnit = 'seconds';
        }
        mpvFailedSession = activeSessionId;
        stopMpv();
        attachVideoOrAudioStream(activeUrl, activeStreamMode, resumeAt);
        window.MobileTVUI?.toast?.(msg.event === 'mpv-surface-error'
          ? '视频窗口未就绪，已切换到浏览器播放'
          : 'MPV 解码失败，已回退浏览器播放');
      }
    });
  }

  // Metadata can arrive seconds before a video frame. Keep one indication through
  // connection, demuxing and the first displayable frame, scoped to this load.
  let startup = null;
  function beginStartup() {
    if (currentState?.protocol !== 'Library' || currentState.mediaType !== 'video' || currentState.output) return;
    const load = startup = { started: performance.now() };
    els.playerStage.classList.add('is-starting');
    els.startupTitle.textContent = currentState.metadata?.title || '准备播放';
    els.startupTitle.hidden = false;
    els.startupHint.hidden = true;
    const tick = () => {
      if (load !== startup) return;
      const elapsed = Math.floor((performance.now() - load.started) / 1000);
      if (elapsed >= 2) {
        els.startupHint.hidden = false;
        els.startupHint.textContent = '已等待 ' + elapsed + ' 秒' + (elapsed >= 8 ? ' · 可以重新加载或返回列表' : '');
      }
      if (elapsed >= 8) els.retryStream.hidden = false;
      load.timer = setTimeout(tick, 1000);
    };
    tick();
  }
  function endStartup() {
    if (!startup) return;
    clearTimeout(startup.timer);
    startup = null;
    els.playerStage.classList.remove('is-starting');
    els.startupTitle.hidden = els.startupHint.hidden = els.retryStream.hidden = true;
    els.startupTitle.textContent = els.startupHint.textContent = '';
    wakeHud();
  }
  function nativeFrameReady() {
    if (!mpvActive || mpvState.buffering || mpvState.interruption || (startup && !mpvState.started)) return;
    if (!mpvState.surfaceReady) {
      if (mpvState.started && mpvState.tracks.some(track => track.type === 'audio') && !mpvState.tracks.some(track => track.type === 'video')) {
        endStartup();
        els.bufferingPill.classList.remove('loading');
        els.bufferingPill.textContent = '当前片源只有音频';
      }
      return;
    }
    endStartup();
    els.bufferingPill.classList.remove('show', 'loading');
  }

  function destroyMediaEngines() {
    streamEpoch++;
    clearMutedFallback();
    endStartup();
    resetVideoClock();
    isUserSeeking = false;
    stopMpv();
    els.retryStream.hidden = true;
    els.bufferingPill.classList.remove('loading');
    clearViewportClick();
    clearPreview();
    remuxPlayer?.destroy();
    remuxPlayer = null;
    preparedRanges=[];remuxRequestId='';
    els.seekBuffered.style.background = 'none'; els.seekPlayed.style.width = '0%';
    if (els.metricRemux) els.metricRemux.hidden = true;
    if (originalBufferTimer !== null) clearTimeout(originalBufferTimer);
    originalBufferTimer = null;
    originalBufferReady = false;
    lastFrameCount = lastDroppedCount = 0;
    lastFrameTs = performance.now();
    if (hlsRecoveryTimer) clearTimeout(hlsRecoveryTimer);
    hlsRecoveryTimer = null;
    hlsBuffer?.destroy();
    hlsBuffer = null;
    els.hlsTransfer.hidden = true;
    if (hlsPlayer) {
      try {
        hlsPlayer.destroy();
      } catch {}
      hlsPlayer = null;
    }
    if (mpegtsPlayer) {
      try {
        mpegtsPlayer.pause();
        mpegtsPlayer.unload();
        mpegtsPlayer.detachMediaElement();
        mpegtsPlayer.destroy();
      } catch {}
      mpegtsPlayer = null;
    }
    els.tvVideo.removeAttribute('src');
    els.tvVideo.load();
  }

  function closePeerConnection() {
    if (peerConn) {
      try {
        peerConn.close();
      } catch {}
      peerConn = null;
    }
    els.tvMirrorVideo.srcObject = null;
  }

  function applyMediaTransform() {
    const rot = currentState?.rotation || 0;
    const fit = currentState?.fitMode || 'contain';
    const target =
      currentState?.mediaType === 'image'
        ? els.tvImage
        : currentState?.mediaType === 'mirror'
        ? els.tvMirrorVideo
        : els.tvVideo;

    target.style.objectFit = fit;

    let scale = 1;
    if (rot === 90 || rot === 270) {
      const vw = els.mediaViewport.clientWidth || window.innerWidth;
      const vh = els.mediaViewport.clientHeight || window.innerHeight;
      if (vw > 0 && vh > 0) {
        scale = Math.min(vw / vh, vh / vw);
      }
    }
    target.style.transform = `translateZ(0) rotate(${rot}deg) scale(${scale})`;
    syncMpvTransform();

    els.btnRotate.textContent = `旋转 ${rot}°`;
    const fitLabel = fit === 'cover' ? '填充' : fit === 'fill' ? '拉伸' : '适应';
    els.btnFitMode.textContent = `比例: ${fitLabel}`;
  }

  function showStageMediaType(type) {
    els.tvVideo.style.display = type === 'video' ? 'block' : 'none';
    els.tvMirrorVideo.style.display = type === 'mirror' ? 'block' : 'none';
    els.tvImage.style.display = type === 'image' ? 'block' : 'none';
    els.audioStage.style.display = type === 'audio' ? 'flex' : 'none';

    const showSeek = (type === 'video' || type === 'audio') && !currentState?.metadata?.isLive;
    els.seekRow.style.display = showSeek ? 'flex' : 'none';
    if (els.btnResyncVideo) els.btnResyncVideo.hidden = type !== 'video' || !showSeek;
  }

  function updateVideoResolution() {
    const type = currentState?.mediaType;
    if (mpvActive) {
      els.videoResolution.textContent = mpvState.width && mpvState.height
        ? `${mpvState.width} × ${mpvState.height} · MPV` : '正在连接 MPV';
      return;
    }
    const target = type === 'mirror' ? els.tvMirrorVideo : els.tvVideo;
    els.videoResolution.textContent = type === 'image' ? '图片内容' : type === 'audio' ? '音频内容'
      : target.videoWidth && target.videoHeight ? `${target.videoWidth} × ${target.videoHeight}` : '等待视频数据';
  }

  function attachVideoOrAudioStream(rawUrl, mode, resumePosition = 0, liveAttempt = 0) {
    destroyMediaEngines();
    beginStartup();
    const live = currentState?.metadata?.isLive;
    if (live) pendingStartPos = resumePosition = 0;
    if (pendingStartPos > 1 || pendingStartUnit === 'seconds') resumePosition ||= pendingStartPos;
    els.seekSlider.max = streamDuration || 100;
    els.seekSlider.value = resumePosition;
    els.lblCurrentTime.textContent = formatSec(resumePosition);
    els.lblDuration.textContent = streamDuration ? formatSec(streamDuration) : '--:--';
    els.metricPerf.textContent = '正在获取播放状态';
    els.metricPerf.title = '';
    if (mode !== 'transcode') hlsFailure = null;
    if (mpvApi && currentState?.mediaType === 'video' && !isServerRemux(rawUrl) && mode !== 'transcode' && mpvFailedSession !== activeSessionId) {
      const source = new URL(resolvePlaybackUrl(rawUrl, mode === 'direct' ? 'direct' : 'proxy', resumePosition), location.href);
      if (live && source.origin === location.origin && source.pathname === '/api/proxy') {
        source.searchParams.set('liveSession', activeSessionId);
      }
      const mpvUrl = source.href;
      mpvActive = true;
      mpvSeekPending = null;
      mpvState = { time: Math.max(0, resumePosition), duration: streamDuration, paused: currentState?.status === 'PAUSED', buffering: true, width: 0, height: 0, cacheDuration: 0, cacheRanges: [], fps: 0, dropped: 0, tracks: [], ended: false, codec: '' };
      if (live) {
        const now = performance.now();
        mpvState.live = { sessionId: activeSessionId, attempt: liveAttempt, lastActivity: now,
          stableSince: now, lastFrame: now, bytes: 0, end: 0 };
      }
      transcodeBase = 0;
      window.MobileTVSubtitles?.setTimeline(0);
      document.documentElement?.classList?.remove?.('mpv-surface-ready');
      document.documentElement?.classList?.add?.('mpv-active');
      els.bufferingPill.textContent = liveAttempt ? `正在重连直播（${liveAttempt}/${LIVE_RETRIES}）…` : startup ? '正在连接片源…' : '正在加载视频…';
      els.bufferingPill.classList.add('show', 'loading');
      updateVideoResolution();
      mpvApi.setProperty('volume', Math.max(0, Math.min(100, Number(currentState?.volume ?? 80))));
      mpvApi.setProperty('mute', Boolean(currentState?.muted));
      mpvApi.setProperty('speed', currentState?.playbackRate || 1);
      syncMpvTransform();
      const loadSerial = ++mpvLoadSerial;
      mpvApi.load(mpvUrl, { isLive: live === true, start: resumePosition > 0 ? resumePosition : 0, pause: currentState?.status === 'PAUSED',
        detail: window.MobileTVPlaybackControls?.getDetail?.() === true })
        .catch(() => ({ error: 'unavailable' }))
        .then(res => {
          if (loadSerial !== mpvLoadSerial || !mpvActive) return;
          if (res?.error && res.error !== 'success') {
            console.warn('[mpv] load failed, falling back:', res.error);
            mpvFailedSession = activeSessionId;
            stopMpv();
            attachVideoOrAudioStream(rawUrl, mode, resumePosition);
          }
        });
      return;
    }
    if(isServerRemux(rawUrl)){mode='transcode';activeStreamMode='transcode';}
    transcodeBase = mode === 'transcode' ? Math.max(0, resumePosition) : 0;
    window.MobileTVSubtitles?.setTimeline(transcodeBase);
    let resolvedUrl = resolvePlaybackUrl(rawUrl, mode, transcodeBase);
    if (mode === 'transcode') {
      remuxRequestId = (window.crypto?.randomUUID?.() || 'mt_' + Date.now().toString(36)) + '_' + (++remuxRequestSerial);
      const value = new URL(resolvedUrl, location.href);
      value.searchParams.set('requestId', remuxRequestId);
      if (streamModeBeforeAudioSync !== null) value.searchParams.set('syncAudio', '1');
      resolvedUrl = value.pathname + value.search;
    }
    if(mode==='transcode'&&(currentState?.audioTrack!=null||currentState?.burnSubtitle!=null)){const value=new URL(resolvedUrl,location.href);if(currentState.audioTrack!=null)value.searchParams.set('audioTrack',currentState.audioTrack);if(currentState.burnSubtitle!=null)value.searchParams.set('burnSubtitle',currentState.burnSubtitle);resolvedUrl=value.pathname+value.search;}
    if (transcodeBase > 0) {const value=new URL(resolvedUrl,location.href);value.searchParams.set('start',String(transcodeBase));resolvedUrl=value.pathname+value.search;}
    const cleanPath = rawUrl.split('?')[0].toLowerCase();
    const video = els.tvVideo;

    els.bufferingPill.textContent = startup ? '正在连接片源…' : '正在加载内容…';
    els.bufferingPill.classList.add('show', 'loading');

    const mime = currentState?.metadata?.mimeType || '';
    const isHls = /mpegurl/i.test(mime) || cleanPath.endsWith('.m3u8') || cleanPath.endsWith('.m3u');
    const isFlv = /x-flv/i.test(mime) || cleanPath.endsWith('.flv');
    const isTs = /mp2t|mpegts/i.test(mime) || cleanPath.endsWith('.ts');

    if (mode !== 'transcode' && isHls && window.Hls && window.Hls.isSupported()) {
      // Select the right first segment immediately. AirPlay fractions still
      // need loadedmetadata, and live streams must keep their moving edge.
      const seconds = pendingStartUnit === 'seconds' || pendingStartPos > 1;
      const startPosition = !currentState?.metadata?.isLive && seconds && Number.isFinite(pendingStartPos) && pendingStartPos > 0
        ? pendingStartPos : -1;
      hlsBuffer = window.MobileTVHlsBuffer?.create(window.Hls);
      hlsPlayer = new window.Hls({
        ...hlsBuffer?.config,
        enableWorker: true,
        startPosition,
        startFragPrefetch: true, // Overlap the selected stream's first download with media attachment.
        lowLatencyMode: false,
        backBufferLength: 30,
        maxBufferLength: 60,
        maxMaxBufferLength: 90,
        maxBufferSize: 64 * 1024 * 1024,
        fragLoadPolicy: { default: {
          maxTimeToFirstByteMs: 15000,
          maxLoadTimeMs: 60000,
          timeoutRetry: { maxNumRetry: 3, retryDelayMs: 500, maxRetryDelayMs: 4000, backoff: 'exponential' },
          errorRetry: { maxNumRetry: 4, retryDelayMs: 500, maxRetryDelayMs: 4000, backoff: 'exponential' },
        } },
        manifestLoadPolicy: { default: {
          maxTimeToFirstByteMs: 15000,
          maxLoadTimeMs: 20000,
          timeoutRetry: { maxNumRetry: 2, retryDelayMs: 500, maxRetryDelayMs: 2000 },
          errorRetry: { maxNumRetry: 2, retryDelayMs: 500, maxRetryDelayMs: 2000 },
        } },
      });
      const engine = hlsPlayer;
      const recoveryPosition = () => playbackPosition() || (pendingStartPos > 0 && startPosition > 0 ? startPosition : 0);
      let retriedManifest = false, networkRecoveries = 0, mediaRecoveries = 0, warnedBadFrags = false;
      const badFrags = new Set();
      // Keep the current manifest and rendition routes for later segment failures.
      let manifestRedirects = [], levelRedirects = [];
      const failureFor = data => hlsError(data, rawUrl, [...manifestRedirects, ...levelRedirects]);
      hlsPlayer.on(window.Hls.Events.MANIFEST_LOADED, (_, data) => {
        if (hlsPlayer === engine) manifestRedirects = mediaRedirects(data);
      });
      hlsPlayer.on(window.Hls.Events.MANIFEST_PARSED, () => {
        if (hlsPlayer !== engine) return;
        if (currentState?.status === 'PLAYING') {
          safePlay(video);
        }
      });
      hlsPlayer.on(window.Hls.Events.LEVEL_LOADED, (_, data) => {
        if (hlsPlayer !== engine) return;
        levelRedirects = mediaRedirects(data);
        // A live playlist has a moving window; do not impose a VOD-sized delay.
        const live = Boolean(data?.details?.live);
        engine.config.maxBufferLength = live ? 20 : 60;
        engine.config.maxMaxBufferLength = live ? 30 : 90;
        engine.config.backBufferLength = live ? 15 : 30;
        if (hlsBuffer) {
          hlsBuffer.setLevel(engine, data.details);
          els.hlsTransfer.hidden = live || currentState?.mediaType !== 'video';
          if (!els.hlsTransfer.hidden) updateHlsTransfer();
        }
      });
      if (hlsBuffer) hlsPlayer.on(window.Hls.Events.FRAG_LOADED, (_, data) => {
        if (hlsPlayer === engine) hlsBuffer.loaded(data.frag, data.frag.stats?.loaded || data.payload?.byteLength);
      });
      hlsPlayer.on(window.Hls.Events.ERROR, (_, data) => {
        if (hlsPlayer !== engine) return;
        if (data?.details === 'fragLoadError' || data?.details === 'fragParsingError') {
          const code = Number(data?.response?.code || 0);
          if (data.details === 'fragParsingError' || [403, 404, 410, 502].includes(code)) {
            badFrags.add(data?.frag?.url || String(data?.frag?.sn ?? badFrags.size));
            if (badFrags.size >= 2 && !warnedBadFrags) {
              warnedBadFrags = true;
              window.MobileTVUI?.toast?.('当前线路存在残缺或失效切片，播放可能跳帧，建议切换其他线路');
            }
          }
        }
        if (!data?.fatal) return;
        hlsBuffer?.cancelAhead();
        const manifestError = data.details === 'manifestLoadError' || data.details === 'manifestLoadTimeOut';
        if (hlsRecoveryTimer !== null && (manifestError || data.type === window.Hls.ErrorTypes?.NETWORK_ERROR)) return;
        if (manifestError) {
          const code = Number(data.response?.code || 0);
          const invalid = data.networkDetails?.getResponseHeader?.('X-Media-Segment-Error') === 'invalid-playlist'
            || (code >= 400 && code < 500 && ![408, 429].includes(code));
          if (invalid || retriedManifest) {
            showStreamFailure(failureFor(data));
            return;
          }
          retriedManifest = true;
        }
        if (manifestError || (data.type === window.Hls.ErrorTypes?.NETWORK_ERROR && networkRecoveries++ < 1)) {
          els.bufferingPill.textContent = '网络波动，正在重试…';
          els.bufferingPill.classList.add('show', 'loading');
          hlsRecoveryTimer = setTimeout(() => {
            hlsRecoveryTimer = null;
            if (hlsPlayer !== engine) return;
            // startLoad only works once the top-level manifest was parsed.
            if (manifestError) engine.loadSource(resolvedUrl);
            else engine.startLoad(recoveryPosition() || -1);
          }, 1500);
          return;
        }
        if (data.type === window.Hls.ErrorTypes?.MEDIA_ERROR && video.error && mediaRecoveries++ < 1) {
          engine.recoverMediaError();
          return;
        }
        if (data.type === window.Hls.ErrorTypes?.NETWORK_ERROR) hlsFailure = failureFor(data);
        handlePlaybackFailure(rawUrl, recoveryPosition());
      });
      engine.loadSource(resolvedUrl);
      engine.attachMedia(video);
      return;
    }

    if (mode !== 'transcode' && (isFlv || isTs) && window.mpegts && window.mpegts.isSupported()) {
      mpegtsPlayer = window.mpegts.createPlayer(
        {
          type: isFlv ? 'flv' : 'mpegts',
          url: resolvedUrl,
          isLive: Boolean(currentState?.metadata?.isLive),
        },
        {
          enableWorker: true,
          enableStashBuffer: true,
          stashInitialSize: 384 * 1024,
          lazyLoad: true,
          lazyLoadMaxDuration: 90,
          lazyLoadRecoverDuration: 30,
          autoCleanupSourceBuffer: true,
          autoCleanupMaxBackwardDuration: 60,
          autoCleanupMinBackwardDuration: 30,
        }
      );
      mpegtsPlayer.attachMediaElement(video);
      const engine = mpegtsPlayer;
      mpegtsPlayer.load();
      if (currentState?.status === 'PLAYING') {
        safePlay(video);
      }
      mpegtsPlayer.on(window.mpegts.Events.ERROR, () => {
        if (mpegtsPlayer === engine) handlePlaybackFailure(rawUrl);
      });
      return;
    }

    if (mode === 'transcode' && currentState?.mediaType === 'video' && !currentState?.metadata?.isLive
        && !nativeRemuxOnly && window.MobileTVRemuxPlayer) {
      remuxPlayer = window.MobileTVRemuxPlayer.open(video, resolvedUrl, streamDuration - transcodeBase, retryNativeRemux);
    } else video.src = resolvedUrl;
    video.load();
    if (currentState?.status === 'PLAYING') {
      startNativePlayback(video);
    }
  }

  function handlePlaybackFailure(rawUrl, resumePosition = playbackPosition()) {
    if (!currentState || currentState.status === 'IDLE' || currentState.mediaType === 'mirror') return;

    if (currentState.protocol === 'Music') {
      window.MobileTVMusic?.failure(activeSessionId);
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'music-failed', data: { sessionId: activeSessionId, position: resumePosition } }));
      return;
    }
    const position = Math.max(0, Number(resumePosition) || 0);
    streamDuration = playbackDuration();
    pendingStartPos = position;
    pendingStartUnit = 'seconds';
    if (streamModeBeforeAudioSync !== null) {
      activeStreamMode = streamModeBeforeAudioSync;
      streamModeBeforeAudioSync = null;
      fallbackStage = activeStreamMode === 'transcode' ? 2 : activeStreamMode === 'proxy' ? 1 : 0;
      els.selectStreamMode.value = activeStreamMode;
      attachVideoOrAudioStream(rawUrl, activeStreamMode, position);
      window.MobileTVUI?.toast?.('校准封装加载失败，已恢复原播放方式');
      return;
    }
    if (fallbackStage === 0 && !isSameOriginStreamUrl(rawUrl) && activeStreamMode === 'direct') {
      fallbackStage = 1;
      activeStreamMode = 'proxy';
      els.selectStreamMode.value = 'proxy';
      attachVideoOrAudioStream(rawUrl, 'proxy', position);
      return;
    }
    if (fallbackStage < 2 && activeStreamMode !== 'transcode') {
      fallbackStage = 2;
      activeStreamMode = 'transcode';
      els.selectStreamMode.value = 'transcode';
      attachVideoOrAudioStream(rawUrl, 'transcode', position);
      return;
    }
    showStreamFailure(hlsFailure || { message: '媒体加载失败，可在播放设置中切换连接方式。', domain: mediaDomain(rawUrl) });
  }

  function showStreamFailure({ message, domain, redirects = [] }) {
    clearMutedFallback();
    endStartup();
    els.hlsTransfer.hidden = true;
    if (originalBufferTimer !== null) clearTimeout(originalBufferTimer);
    originalBufferTimer = null;
    els.bufferingPill.textContent = message;
    if (window.MobileTVUI?.errorActions) {
      const sourceRedirects = currentState?.metadata?.redirects || [];
      els.bufferingPill.append(window.MobileTVUI.errorActions(message, { domain, redirects: [...sourceRedirects, ...redirects] }));
    }
    els.bufferingPill.classList.remove('loading');
    els.bufferingPill.classList.add('show');
    els.retryStream.hidden = false;
    wakeHud();
  }

  els.retryStream.addEventListener('click', () => {
    if (!activeUrl || els.retryStream.hidden) return;
    if (mpvActive && mpvState.interruption) {
      recoverEpisode(mpvState.interruption.position, true);
      return;
    }
    mpvFailedSession = -1;
    wakeHud();
    if (currentState?.metadata?.isLive) pendingStartPos = 0;
    else if (!pendingStartPos) {
      pendingStartPos = playbackPosition();
      pendingStartUnit = 'seconds';
    }
    fallbackStage = 0;
    activeStreamMode = requestedStreamMode;
    els.selectStreamMode.value = activeStreamMode;
    attachVideoOrAudioStream(activeUrl, activeStreamMode, pendingStartUnit === 'seconds' ? pendingStartPos : 0);
    els.playerStage.focus({ preventScroll: true });
  });

  function retryNativeRemux() {
    nativeRemuxOnly = true;
    attachVideoOrAudioStream(activeUrl, 'transcode', playbackPosition());
  }

  function updateOutputTime({ position, duration }) {
    currentState.position = position;
    currentState.duration = duration;
    els.seekRow.style.display = duration > 0 && !currentState.metadata?.isLive ? 'flex' : 'none';
    if (isUserSeeking || !(duration > 0)) return;
    els.seekSlider.max = duration;
    els.seekSlider.value = position;
    els.lblCurrentTime.textContent = formatSec(position);
    els.lblDuration.textContent = formatSec(duration);
    els.seekPlayed.style.width = Math.min(100, position / duration * 100) + '%';
  }

  function applyState(snap) {
    const prev = currentState;
    currentState = snap;
    els.seekSlider.step = snap.output ? '1' : '0.5';
    window.MobileTVOutput?.update(snap, applyState);
    window.MobileTVSkips?.setState(snap);
    window.MobileTVDanmaku?.update(snap);
    updateProtocolBadges(snap.protocols);

    const isActive = snap.status && snap.status !== 'IDLE' && snap.status !== 'STOPPED';
    window.MobileTVSubtitles?.setState(snap);
    window.MobileTVTracks?.setState(snap);
    const music = snap.protocol === 'Music';
    window.MobileTVLibraryView?.setPlaybackActive(Boolean(isActive && !music));
    document.body.classList.toggle('casting-active', Boolean(isActive && !music));
    window.MobileTVMusic?.update(snap);
    window.MobileTVUI?.updateTitle?.({ media: isActive ? snap.metadata?.title || '正在播放' : '' });
    els.playerStage.classList.toggle('is-live', Boolean(isActive && snap.metadata?.isLive));

    if (desktopPip && (!isActive || snap.output || snap.mediaType !== 'video')) setDesktopPip(false);
    if (!isActive) {
      $('playerOptions').open = false;
      $('playerRate').open = false;
      els.metricBuffer.hidden = true;
      destroyMediaEngines();
      closePeerConnection();
      activeSessionId = -1;
      activeUrl = '';
      els.bufferingPill.classList.remove('show');
      return;
    }

    els.hudTitle.textContent = snap.metadata?.title || '正在投屏';
    els.hudTitle.title = els.hudTitle.textContent;
    const localPlayback = ['Library', 'Live'].includes(snap.protocol);
    const protocolName = ({ BilibiliCast: 'B站投屏', Library: '影视片库', Live: '直播' })[snap.protocol] || snap.protocol;
    els.hudSubtitle.textContent = localPlayback ? protocolName : `${protocolName || '投屏'} · ${snap.clientName || snap.clientIp || '局域网设备'}`;
    els.metricProto.textContent = protocolName || 'CAST';
    if (els.btnStopCast.firstChild?.nodeType === 3) els.btnStopCast.firstChild.nodeValue = localPlayback ? '返回列表' : '结束投屏';
    labelControl(els.btnPlayPause, snap.status === 'PLAYING' ? '暂停' : '播放', 'K / 空格');
    els.selectStreamMode.value = activeStreamMode;
    els.selectRate.value = String(snap.playbackRate || 1);
    window.MobileTVPlaybackControls?.setRate(snap.playbackRate||1);
    els.volumeSlider.value = String(snap.volume ?? 80);
    labelControl(els.btnMute, snap.muted ? '取消静音' : '静音', 'M');
    els.btnPip.hidden = Boolean(snap.output || snap.mediaType !== 'video' ||
      (!mpvApi?.togglePip && !document.pictureInPictureEnabled));

    if (snap.output) {
      if (!prev?.output || prev.sessionId !== snap.sessionId) {
        audioClockProbe?.controller.abort();
        audioClockProbe = null;
        activeSessionId = -1;
        activeUrl = '';
        pendingStartPos = 0;
        isUserSeeking = false;
        destroyMediaEngines();
        closePeerConnection();
        els.metricBuffer.hidden = true;
        els.bufferingPill.classList.remove('show');
      }
      updateOutputTime(snap);
      wakeHud();
      return;
    }
    els.tvVideo.volume = Math.max(0, Math.min(1, (snap.volume ?? 80) / 100));
    els.tvVideo.muted = autoplayMutedFallback ? true : Boolean(snap.muted);
    els.tvVideo.playbackRate = snap.playbackRate || 1;
    if (mpvActive && mpvApi) {
      mpvApi.setProperty('volume', Math.max(0, Math.min(100, Number(snap.volume ?? 80))));
      mpvApi.setProperty('mute', Boolean(snap.muted));
      mpvApi.setProperty('speed', snap.playbackRate || 1);
    }

    const mediaChanged = snap.sessionId !== activeSessionId || snap.url !== activeUrl;
    if (mediaChanged) {
      mpvFailedSession = -1;
      els.metricBuffer.hidden = true;
      audioClockProbe?.controller.abort();
      audioClockProbe = null;
      lastVideoResync = -Infinity;
      automaticVideoResyncs = 0;
    }
    if(!mediaChanged&&Number(snap.metadata?.duration)>0){streamDuration=Number(snap.metadata.duration);els.seekSlider.max=streamDuration;els.lblDuration.textContent=formatSec(streamDuration);}
    const trackChangedOnly = mpvActive && !mediaChanged && (snap.streamMode || 'auto') === requestedStreamMode
      && ((snap.audioTrack ?? null) !== activeAudioTrack || (snap.burnSubtitle ?? null) !== activeBurnSubtitle);
    if (trackChangedOnly) {
      activeAudioTrack = snap.audioTrack ?? null;
      activeBurnSubtitle = snap.burnSubtitle ?? null;
      syncMpvTracks();
    }
    const sessionChanged = mediaChanged || (snap.streamMode || 'auto') !== requestedStreamMode || (!trackChangedOnly && ((snap.audioTrack??null)!==activeAudioTrack || (snap.burnSubtitle??null)!==activeBurnSubtitle));
    if (sessionChanged) {
      for (const id of ['qrDialog', 'castGuide']) if ($(id).open) $(id).close();
      nativeRemuxOnly = false;
      streamModeBeforeAudioSync = null;
      videoWasResynced = false;
      const returning = prev?.output && prev.sessionId === snap.sessionId;
      const joiningPlayback = !snap.metadata?.isLive && (returning ||
        (!prev && Number(snap.position) > 1 && Number(snap.duration) > 0));
      const queuedPosition = pendingStartPos > 0 ? pendingStartUnit !== 'seconds' && pendingStartPos <= 1 && playbackDuration() > 1 ? pendingStartPos * playbackDuration() : pendingStartPos : playbackPosition();
      const position = mediaChanged ? joiningPlayback ? Number(snap.position) : Number(snap.startPosition) || 0 : queuedPosition;
      streamDuration = mediaChanged ? Number(snap.metadata?.duration) || Number(snap.duration) || 0 : playbackDuration();
      activeSessionId = snap.sessionId;
      activeUrl = snap.url;
      hlsFailure = null;
      activeStreamMode = snap.streamMode || 'auto';
      requestedStreamMode = activeStreamMode;
      activeAudioTrack=snap.audioTrack??null;activeBurnSubtitle=snap.burnSubtitle??null;
      if (activeStreamMode === 'transcode' && snap.mediaType === 'video' && !snap.metadata?.isLive &&
          activeBurnSubtitle === null && !isServerRemux(snap.url)) streamModeBeforeAudioSync = 'transcode';
      els.selectStreamMode.value = activeStreamMode;
      pendingStartPos = position;
      pendingStartUnit = mediaChanged && !joiningPlayback ? snap.startPositionUnit || 'auto' : 'seconds';
      fallbackStage = 0;
      if (!music && !document.querySelector?.('dialog[open]') && !els.logDrawer.classList.contains('open')) {
        els.playerStage.focus({ preventScroll: true });
      }

      showStageMediaType(snap.mediaType);
      updateVideoResolution();

      if (snap.mediaType === 'image') {
        destroyMediaEngines();
        els.bufferingPill.classList.remove('show');
        els.tvImage.src = resolvePlaybackUrl(snap.url, activeStreamMode);
      } else if (snap.mediaType === 'mirror') {
        destroyMediaEngines();
        els.bufferingPill.classList.remove('show');
      } else {
        els.audioTitle.textContent = snap.metadata?.title || '音频投屏';
        els.audioArtist.textContent = snap.metadata?.artist || snap.clientName || '';
        attachVideoOrAudioStream(snap.url, activeStreamMode, pendingStartUnit === 'seconds' ? position : 0);
      }
    } else if (prev && prev.status !== snap.status) {
      if (snap.mediaType === 'video' || snap.mediaType === 'audio') {
        if (mpvActive && mpvApi) {
          if (mpvState.live) {
            mpvState.live.lastActivity = mpvState.live.stableSince = performance.now();
            mpvState.live.probe = null;
          }
          if (mpvState.interruption) {
            const interrupted = mpvState.interruption;
            if (snap.status === 'PLAYING') {
              recoverEpisode(interrupted.position, true);
              return;
            }
            if (snap.status === 'PAUSED' && interrupted.controller) {
              interrupted.controller.abort();
              interrupted.controller = null;
              mpvState.buffering = false;
              showStreamFailure({ message: '恢复已暂停，点击重新加载可继续播放。' });
            }
          }
          if (snap.status === 'PLAYING' && mpvState.ended) {
            mpvState.ended = false;
            mpvState.time = 0;
            mpvSeekPending = { target: 0, until: performance.now() + 900 };
            mpvApi.command('seek', 0, 'absolute+exact');
          }
          mpvApi.setProperty('pause', snap.status !== 'PLAYING');
        } else if (snap.status === 'PLAYING') {
          startNativePlayback(els.tvVideo);
        } else if (snap.status === 'PAUSED') {
          resetVideoClock();
          els.tvVideo.pause();
          showPausedFrame();
        }
      }
    }

    applyMediaTransform();
    wakeHud();
  }

  function updateProtocolBadges(protos) {
    if (!protos) return;
    if (protos.dlna) {
      els.dotDlna.className = `dot ${protos.dlna.active ? (protos.dlna.ssdpBound ? 'online' : 'warn') : ''}`;
      els.lblDlna.textContent = protos.dlna.active
        ? `DLNA ${protos.dlna.ssdpBound ? '就绪' : '发现受限'}`
        : 'DLNA 离线';
    }
    if (protos.airplay) {
      els.dotAirplay.className = `dot ${protos.airplay.active ? 'online' : ''}`;
      els.lblAirplay.textContent = protos.airplay.active
        ? 'AirPlay 就绪'
        : 'AirPlay 离线';
    }
    if (protos.websocket) {
      const mobileCount = protos.websocket.mobileClients || 0;
      els.clientCountChip.classList.toggle('connected', mobileCount > 0);
      els.clientCountChip.textContent = mobileCount ? `${mobileCount} 台手机已连接` : '等待手机连接';
    }
    if (protos.tvbox) {
      els.dotTvbox.className = `dot ${protos.tvbox.active ? 'online' : protos.tvbox.lastError ? 'warn' : ''}`;
      els.lblTvbox.textContent = protos.tvbox.active ? '影视 就绪' : '影视 离线';
    }
  }

  const networkHint = $('networkHint');
  const defaultNetworkHint = networkHint.textContent;
  function updateDeviceUi(info) {
    if (!info) return;
    const { identity, primaryIp, interfaces, mobileUrl, qrDataUrl, history } = info;
    if (identity) {
      els.headerDeviceName.textContent = identity.deviceName;
      els.receiverName.textContent = identity.deviceName;
      const input = els.deviceNameInput;
      if (!$('settingsDialog').open || input.value === input.defaultValue) input.value = identity.deviceName;
      input.defaultValue = identity.deviceName;
      els.guideNameAndroid.textContent = identity.deviceName;
      els.guideNameApple.textContent = identity.deviceName;
    }
    if (primaryIp) {
      els.guideIpAndroid.textContent = primaryIp;
    }
    if (Array.isArray(interfaces)) {
      els.ipSelect.innerHTML = '';
      for (const iface of interfaces) {
        const opt = document.createElement('option');
        opt.value = iface.address;
        opt.textContent = `${iface.address} (${iface.name})`;
        if (iface.address === primaryIp) opt.defaultSelected = opt.selected = true;
        els.ipSelect.appendChild(opt);
      }
      els.ipSelect.disabled = !interfaces.length;
      if (!interfaces.length) els.ipSelect.add(new Option('未找到局域网地址', ''));
      networkHint.textContent = interfaces.length ? defaultNetworkHint : '连接网络后，请重新打开设置。';
      networkHint.classList.toggle('error', !interfaces.length);
    }
    if (mobileUrl) els.mobileUrlText.textContent = els.mobileUrlText.title = mobileUrl;
    if (typeof qrDataUrl === 'string') {
      $('expandQr').disabled = !qrDataUrl;
      if (qrDataUrl) {
        els.qrImg.src = $('largeQr').src = qrDataUrl;
      } else {
        if ($('qrDialog').open) $('qrDialog').close();
        els.qrImg.removeAttribute('src');
        $('qrPlaceholder').textContent = '二维码不可用，请复制下方地址';
      }
    }
    if (Array.isArray(history)) renderHistory(history);
  }

  function renderHistory(items) {
    els.historyCountChip.textContent = `${items.length} 条记录`;
    $('historyEmpty').hidden = items.length > 0;
    els.historyList.innerHTML = '';
    for (const item of items) {
      const div = document.createElement('button');
      div.type = 'button';
      div.className = 'history-item';
      div.title = `重新播放：${item.title || item.url}`;
      div.innerHTML = `
        <span class="history-symbol"><svg class="icon"><use href="/icons.svg#play" /></svg></span>
        <div style="min-width:0; flex:1;">
          <div class="history-title">${escapeHtml(item.title || item.url)}</div>
          <div class="history-meta">${escapeHtml(item.protocol || '投屏')} · ${new Date(item.timestamp).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</div>
        </div>
        <span class="chip">重新播放</span>
      `;
      div.addEventListener('click', () => {
        postControl({ action: 'cast', url: item.url, title: item.title, mediaType: item.mediaType });
      });
      els.historyList.appendChild(div);
    }
  }

  function prependLog(entry, append = false) {
    if (!entry) return;
    const div = document.createElement('div');
    div.className = 'log-entry';
    div.innerHTML = `
      <div class="log-meta">[${escapeHtml(entry.time)}] ${escapeHtml(entry.protocol)}</div>
      <div>${escapeHtml(entry.message)}</div>
    `;
    if (append) {
      els.logBody.appendChild(div);
    } else {
      els.logBody.prepend(div);
    }
    while (els.logBody.children.length > 100) {
      els.logBody.removeChild(els.logBody.lastElementChild);
    }
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  let statusRequest = 0;
  async function refreshStatus() {
    const request = ++statusRequest;
    const atRequest = currentState;
    try {
      const res = await fetch('/api/status');
      const data = await res.json();
      if (request !== statusRequest) return;
      // The HTTP response also carries the QR code and network interfaces.
      // Keep those, but never let a delayed IDLE snapshot unload newer WS media.
      updateDeviceUi(data);
      if (currentState !== atRequest) return;
      if (data.state && !currentState) applyState(data.state);
      if (Array.isArray(data.logs)) {
        els.logBody.innerHTML = '';
        data.logs.forEach((l) => prependLog(l, true));
      }
    } catch {}
  }

  async function postControl(payload) {
    payload = { ...payload, sessionId: currentState?.sessionId };
    if (ws && ws.readyState === WebSocket.OPEN && payload.action !== 'cast') {
      ws.send(JSON.stringify({ type: 'control', data: payload }));
      return;
    }
    try {
      const response = await fetch('/api/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) window.MobileTVUI?.toast('操作未成功，请检查连接后重试');
    } catch { window.MobileTVUI?.toast('连接已断开，正在尝试重新连接'); }
  }

  function sendTelemetry(force = false) {
    if (!ws || ws.readyState !== WebSocket.OPEN || !currentState || currentState.output) return;
    const now = performance.now();
    if (!force && now - lastTelemetrySentMs < 500) return;
    lastTelemetrySentMs = now;

    const v = els.tvVideo;
    const interrupted = mpvState.interruption && !mpvState.interruption.controller;
    ws.send(
      JSON.stringify({
        type: 'player-telemetry',
        data: {
          sessionId: activeSessionId,
          position: playbackPosition(),
          duration: playbackDuration(),
          bufferAhead: playableAhead(),
          buffering: mpvActive ? mpvState.buffering : v.seeking || (!v.paused && v.readyState < 3),
          videoWidth: mpvActive ? mpvState.width || 0 : v.readyState >= 1 ? v.videoWidth || 0 : 0,
          videoHeight: mpvActive ? mpvState.height || 0 : v.readyState >= 1 ? v.videoHeight || 0 : 0,
          // Loading metadata can report paused before autoplay completes.
          // A periodic time-pos message can arrive after a pause request.
          // Only promote an initial loading state from the native player.
          status: mpvActive ? (mpvState.ended || interrupted ? 'PAUSED' : !mpvState.paused && currentState.status === 'LOADING' ? 'PLAYING' : undefined)
            : v.ended ? 'PAUSED' : v.paused ? undefined : 'PLAYING',
          ended: mpvActive ? Boolean(mpvState.ended) : Boolean(v.ended),
        },
      })
    );
  }

  function connectWs() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}/ws?role=tv`);

    ws.onopen = () => {
      els.dotWs.className = 'dot online';
      els.lblWs.textContent = '接收端在线';
    };

    ws.onclose = () => {
      els.dotWs.className = 'dot warn';
      els.lblWs.textContent = '正在重新连接';
      setTimeout(connectWs, 1500);
    };

    ws.onmessage = async (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }

      window.MobileTVMusic?.message(msg);
      if (msg.type === 'init') {
        updateDeviceUi(msg.data);
        if (msg.data?.state) applyState(msg.data.state);
        if (Array.isArray(msg.data?.logs)) {
          els.logBody.innerHTML = '';
          msg.data.logs.forEach((l) => prependLog(l, true));
        }
      } else if (msg.type === 'state') {
        applyState(msg.data);
        if (msg.data?.status === 'IDLE') refreshStatus();
      } else if (msg.type === 'output-notice') {
        window.MobileTVUI?.toast(msg.data.message);
      } else if (msg.type === 'output-ended' && currentState?.output && currentState.sessionId === msg.data.sessionId) {
        window.dispatchEvent(new Event('mobiletv-output-ended'));
      } else if (msg.type === 'progress' && currentState?.output && msg.data?.sessionId === currentState.sessionId) {
        updateOutputTime(msg.data);
      } else if (msg.type === 'progress' && msg.data?.sessionId === activeSessionId && els.metricBuffer) {
        const buffer = msg.data.originalBuffer;
        els.metricBuffer.hidden = !buffer?.active;
        if (buffer?.active) {
          const text = `原文件缓存 · ${buffer.profile}${buffer.highBitrate?' 高码率':''} · ${(buffer.bytes / 1048576).toFixed(0)} / ${(buffer.maxBytes / 1048576).toFixed(0)} MB`;
          if (els.metricBuffer.textContent !== text) els.metricBuffer.textContent = text;
          const continuous = Number(buffer.contiguousAheadBytes) || 0;
          els.metricBuffer.title = `前方连续缓存 ${(continuous / 1048576).toFixed(1)} MB，已播放历史缓存 ${((buffer.historyBytes||0)/1048576).toFixed(1)} MB` + (buffer.estimatedAheadSeconds > 0 ? `，前方按平均码率约 ${Math.floor(buffer.estimatedAheadSeconds)} 秒` : '') + (buffer.targetSeconds ? `；目标约 ${buffer.targetSeconds} 秒，受容量上限约束` : '；正在识别视频分辨率');
        }
        const remux = msg.data.remuxBuffer;
        const stream=remux?.buffers?.find(item=>item.requestId===remuxRequestId);
        if(stream&&Math.abs(Number(stream.start)-transcodeBase)<.01)preparedRanges=(stream.ranges||[]).filter(r=>Array.isArray(r)&&r.length===2&&Number.isFinite(r[0])&&Number.isFinite(r[1])&&r[1]>r[0]).map(([a,b])=>[a+transcodeBase,b+transcodeBase]);
        // A finished producer leaves the server stats before the browser
        // finishes appending its response. These ranges belong to this reader.
        else if (!remuxPlayer) preparedRanges=[];
        updateSeekBuffer();
        if (els.metricRemux) {
          els.metricRemux.hidden = !stream || activeStreamMode!=='transcode';
          if (stream && activeStreamMode==='transcode') {
            els.metricRemux.textContent = `封装后缓存 · ${((Number(stream.bytes)||0) / 1048576).toFixed(1)} / ${((Number(stream.maxBytes)||0) / 1048576).toFixed(0)} MB`;
            els.metricRemux.title = '已经完成兼容封装、等待播放器读取的数据；与原文件缓存及浏览器可播放秒数分别统计。';
          }
        }
      } else if (msg.type === 'command' && msg.data?.type === 'seek' && !currentState?.output) {
        if (Number.isFinite(msg.data.position)) {
          seekPlayback(msg.data.position);
        }
      } else if(msg.type==='command'&&msg.data?.type==='danmaku'){
        if(msg.data.sessionId===activeSessionId)window.MobileTVDanmaku?.push(msg.data);
      } else if(msg.type==='command'&&msg.data?.type==='notice'){
        if(msg.data.sessionId===activeSessionId)window.MobileTVUI?.toast(msg.data.message);
      } else if (msg.type === 'protocols') {
        updateProtocolBadges(msg.data);
      } else if (msg.type === 'deviceInfo') {
        updateDeviceUi(msg.data);
      } else if (msg.type === 'log') {
        prependLog(msg.data, false);
      } else if (msg.type === 'webrtc-offer') {
        await handleWebRtcOffer(msg);
      } else if (msg.type === 'webrtc-ice' && peerConn && msg.candidate) {
        try {
          await peerConn.addIceCandidate(msg.candidate);
        } catch {}
      } else if (msg.type === 'webrtc-stop') {
        closePeerConnection();
      }
    };
  }

  async function handleWebRtcOffer(msg) {
    closePeerConnection();
    peerConn = new RTCPeerConnection({ iceServers: [] });
    peerConn.ontrack = (e) => {
      if (e.streams && e.streams[0]) {
        els.tvMirrorVideo.srcObject = e.streams[0];
        els.tvMirrorVideo.play().catch(() => {});
      }
    };
    peerConn.onicecandidate = (e) => {
      if (e.candidate && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'webrtc-ice', candidate: e.candidate }));
      }
    };
    await peerConn.setRemoteDescription(msg.offer);
    const answer = await peerConn.createAnswer();
    await peerConn.setLocalDescription(answer);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'webrtc-answer', answer }));
    }
  }

  function wakeHud() {
    els.playerStage.classList.remove('hud-hidden');
    if (hudTimer) clearTimeout(hudTimer);
    if (currentState && !currentState.output && currentState.status === 'PLAYING') {
      hudTimer = setTimeout(() => {
        if (!startup && !isUserSeeking && els.seekPreview.hidden && els.retryStream.hidden) els.playerStage.classList.add('hud-hidden');
      }, 3000);
    }
  }

  function toggleFullscreen() {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  }

  // Video element events
  els.tvVideo.addEventListener('loadedmetadata', () => {
    if (mpvActive || currentState?.output) return;
    updateSeekBuffer();
    // MKV may expose metadata and decoded frames while its audio clock remains
    // stalled or its multi-track AC-3/EAC-3/DTS/TrueHD audio is silently dropped.
    // Keep its known duration, then remux to MP4 with video copy and stereo AAC.
    if (currentState?.mediaType === 'video' && isMatroskaMedia(activeUrl) && activeStreamMode !== 'transcode') {
      const duration = playbackDuration();
      const position = pendingStartPos > 0
        ? pendingStartUnit !== 'seconds' && pendingStartPos <= 1 && duration > 1
          ? pendingStartPos * duration : pendingStartPos
        : playbackPosition();
      handlePlaybackFailure(activeUrl, position);
      return;
    }
    updateVideoResolution();
    if (originalBufferTimer === null && (startup || !autoplayMutedFallback)) {
      if (startup) els.bufferingPill.textContent = '正在准备画面…';
      else els.bufferingPill.classList.remove('show');
    }
    const dur = playbackDuration();
    if (pendingStartPos > 0 && Number.isFinite(dur) && dur > 0) {
      const position = pendingStartUnit !== 'seconds' && pendingStartPos <= 1 && dur > 1
        ? pendingStartPos * dur : pendingStartPos;
      if (activeStreamMode !== 'transcode' && !(hlsPlayer && currentState?.metadata?.isLive)) seekPlayback(position);
      pendingStartPos = 0;
    }
    if (Number.isFinite(dur) && dur > 0) {
      els.seekSlider.max = dur;
      els.lblDuration.textContent = formatSec(dur);
    }
    if (currentState?.mediaType === 'video' && isMatroskaMedia(activeUrl) && !els.tvVideo.videoWidth && activeStreamMode === 'transcode') {
      reportVideoDecoderFailure(els.tvVideo);
      return;
    }
    sendTelemetry(true);
  });

  els.tvVideo.addEventListener('waiting', () => {
    if (mpvActive || currentState?.output) return;
    resetVideoClock();
    if (startup && (els.tvVideo.readyState < 1 || originalBufferTimer !== null)) return;
    if ((startup || !autoplayMutedFallback) && els.retryStream.hidden) {
      els.bufferingPill.textContent = '正在缓冲…';
      els.bufferingPill.classList.add('show', 'loading');
    }
  });

  function showPausedFrame() {
    if (startup && !mpvActive && currentState?.status === 'PAUSED' && !els.tvVideo.seeking && els.tvVideo.readyState >= 2) {
      endStartup();
      els.bufferingPill.classList.remove('show', 'loading');
    }
  }
  els.tvVideo.addEventListener('loadeddata', showPausedFrame);
  els.tvVideo.addEventListener('seeked', showPausedFrame);

  els.tvVideo.addEventListener('canplay', () => {
    if (!currentState?.output) checkAudioClock(els.tvVideo);
  });

  els.tvVideo.addEventListener('playing', () => {
    if (mpvActive || currentState?.output) return;
    endStartup();
    hlsFailure = null;
    els.retryStream.hidden = true;
    els.bufferingPill.classList.remove('loading');
    if (autoplayMutedFallback) {
      els.bufferingPill.textContent = '已自动静音起播，点击画面任意位置恢复声音';
      els.bufferingPill.classList.add('show');
    } else els.bufferingPill.classList.remove('show');
    sendTelemetry(true);
  });

  els.tvVideo.addEventListener('resize', updateVideoResolution);
  els.tvMirrorVideo.addEventListener('resize', updateVideoResolution);

  els.tvVideo.addEventListener('timeupdate', () => {
    if (mpvActive || currentState?.output) return;
    if (!isUserSeeking && Number.isFinite(els.tvVideo.currentTime)) {
      els.seekSlider.value = playbackPosition();
      els.lblCurrentTime.textContent = formatSec(playbackPosition());
    }
    sendTelemetry(false);
    updateSeekBuffer();
  });

  function updateSeekBuffer() {
    if (currentState?.output) return;
    const duration = playbackDuration(), video = els.tvVideo;
    if (!(Number.isFinite(duration) && duration > 0) || !activeUrl || currentState?.metadata?.isLive) { els.seekBuffered.style.background = 'none'; els.seekPlayed.style.width = '0%'; return; }
    const percent = value => Number(Math.min(100, Math.max(0, value / duration * 100)).toFixed(4));
    const gradients = []; let ahead = 0;
    if (mpvActive) {
      const pos = playbackPosition();
      const ranges = mpvState.cacheRanges.length
        ? mpvState.cacheRanges
        : mpvState.cacheDuration > 0 ? [[pos, Math.min(duration, pos + mpvState.cacheDuration)]] : [];
      let behind = 0;
      for (const [start, end] of ranges) {
        const s = Math.max(0, start), e = Math.min(duration, end);
        if (s <= pos + 0.5 && e >= pos) {
          ahead = Math.max(ahead, e - pos);
          behind = Math.max(behind, pos - s);
        }
        const left = percent(s), right = percent(e);
        if (right > left) gradients.push(`linear-gradient(to right, transparent ${left}%, #b7d4ee99 ${left}%, #b7d4ee99 ${right}%, transparent ${right}%)`);
      }
      if (!ahead && mpvState.cacheDuration > 0) ahead = mpvState.cacheDuration;
      const background = gradients.join(',') || 'none';
      if (els.seekBuffered.style.background !== background) els.seekBuffered.style.background = background;
      els.seekPlayed.style.width = percent(pos) + '%';
      els.seekTrack.title = `MPV 内存已缓存前方 ${ahead.toFixed(1)} 秒${behind > 0.5 ? ` / 后方 ${behind.toFixed(1)} 秒` : ''} · 浅灰蓝为已缓存区间，红色为已播放`;
      return;
    }
    // Each TimeRange is independent: seeking can leave several buffered islands.
    const mediaOffset = remuxPlayer?.offset || 0;
    const localTime = Math.max(0, video.currentTime - mediaOffset);
    for (let i = 0; i < Math.min(video.buffered?.length || 0, 128); i++) {
      const start = Math.max(0, video.buffered.start(i) - mediaOffset), end = Math.max(0, video.buffered.end(i) - mediaOffset);
      if (start <= localTime + .1 && end >= localTime) ahead = Math.max(ahead, end - localTime);
      const left = percent(start + transcodeBase), right = percent(end + transcodeBase);
      if (right > left) gradients.push(`linear-gradient(to right, transparent ${left}%, #b7d4ee99 ${left}%, #b7d4ee99 ${right}%, transparent ${right}%)`);
    }
    for(const [start,end]of preparedRanges){const left=percent(Math.max(start,playbackPosition())),right=percent(end);if(right>left)gradients.push(`linear-gradient(to right, transparent ${left}%, #539ee5a8 ${left}%, #539ee5a8 ${right}%, transparent ${right}%)`);}
    const background = gradients.join(',') || 'none'; if (els.seekBuffered.style.background !== background) els.seekBuffered.style.background = background;
    els.seekPlayed.style.width = percent(playbackPosition()) + '%';
    const local=playableAhead();
    els.seekTrack.title = `本机可连续播放约 ${Math.floor(local)} 秒（播放器内 ${ahead.toFixed(1)} 秒）· 浅灰蓝为播放器缓冲，蓝色为已完成预读，红色为已播放`;
  }
  function playableAhead() {
    if (mpvActive) return Math.max(0, Number(mpvState.cacheDuration) || 0);
    const position=playbackPosition(),video=els.tvVideo,mediaOffset=remuxPlayer?.offset||0,ranges=[...preparedRanges];
    for(let i=0;i<Math.min(video.buffered?.length||0,128);i++){const start=Math.max(0,video.buffered.start(i)-mediaOffset),end=Math.max(0,video.buffered.end(i)-mediaOffset);if(end>start)ranges.push([start+transcodeBase,end+transcodeBase]);}
    ranges.sort((a,b)=>a[0]-b[0]);let end=position;
    for(const [from,to]of ranges){if(to<=end)continue;if(from>end+.25)break;end=Math.max(end,to);}
    const duration=playbackDuration();if(duration>0)end=Math.min(end,duration);
    return Math.max(0,end-position);
  }
  for (const event of ['progress', 'durationchange', 'seeked', 'emptied']) els.tvVideo.addEventListener(event, updateSeekBuffer);
  els.tvVideo.addEventListener('seeking', () => {
    if (hlsBuffer && !playableAhead()) hlsBuffer.cancelAhead();
  });

  function updateHlsTransfer() {
    const speed = hlsBuffer.speed();
    els.hlsSpeed.textContent = speed >= 1e6 ? (speed / 1e6).toFixed(2) + ' MB/s' : Math.round(speed / 1000) + ' KB/s';
    const seconds = Math.floor(playableAhead() / (els.tvVideo.playbackRate || 1));
    els.hlsAhead.textContent = seconds >= 60 ? Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒' : seconds + ' 秒';
  }

  els.tvVideo.addEventListener('ended', () => {
    if (mpvActive || currentState?.output) return;
    resetVideoClock();
    if(activeStreamMode==='transcode'&&!streamDuration&&Number.isFinite(els.tvVideo.duration))streamDuration=Math.max(0,els.tvVideo.duration-(remuxPlayer?.offset||0))+transcodeBase;
    sendTelemetry(true);
    if (!['BilibiliCast', 'Music'].includes(currentState?.protocol)) postControl({ action: 'pause' });
  });

  els.tvVideo.addEventListener('error', () => {
    if (mpvActive || currentState?.output) return;
    if (remuxPlayer && els.tvVideo.error) { retryNativeRemux(); return; }
    if (activeUrl && !hlsPlayer && !mpegtsPlayer) handlePlaybackFailure(activeUrl);
  });

  // Periodic 1s FPS & buffer telemetry for smoothness verification
  setInterval(() => {
    if (hlsBuffer && !els.hlsTransfer.hidden) updateHlsTransfer();
    if (!currentState || currentState.output || currentState.status !== 'PLAYING' || currentState.mediaType !== 'video') return;
    if (mpvActive) {
      checkLiveStream();
      els.metricPerf.textContent = `${mpvState.fps ? mpvState.fps + ' FPS · ' : ''}丢帧 ${mpvState.dropped} · 缓存 ${playableAhead().toFixed(1)} 秒`;
      els.metricPerf.title = mpvState.codec;
      return;
    }
    const v = els.tvVideo;
    checkAudioClock(v);
    sampleVideoClock(v);
    const now = performance.now();
    const dt = Math.max(0.1, (now - lastFrameTs) / 1000);
    let fpsText = '--';
    let dropText = '';
    if (typeof v.getVideoPlaybackQuality === 'function') {
      const q = v.getVideoPlaybackQuality();
      const frames = Math.max(0, q.totalVideoFrames - lastFrameCount);
      const dropped = Math.max(0, q.droppedVideoFrames - lastDroppedCount);
      const fps = Math.round(Math.max(0, frames - dropped) / dt);
      lastFrameCount = q.totalVideoFrames;
      lastDroppedCount = q.droppedVideoFrames;
      fpsText = String(Math.max(0, fps));
      dropText = ` | 丢帧:${frames ? Math.round(dropped * 100 / frames) : 0}%`;
    }
    lastFrameTs = now;

    let bufAhead = 0;
    if (v.buffered && v.buffered.length > 0) {
      for (let i = 0; i < v.buffered.length; i++) {
        if (v.buffered.start(i) <= v.currentTime && v.buffered.end(i) >= v.currentTime) {
          bufAhead = v.buffered.end(i) - v.currentTime;
          break;
        }
      }
    }
    els.metricPerf.textContent = `FPS: ${fpsText}${dropText} | 本机可播: ${playableAhead().toFixed(1)}s`;
    els.metricPerf.title = `播放器内部 ${bufAhead.toFixed(1)} 秒；本机可播按完整媒体片段的音视频时间计算，不按缓存字节猜测秒数。`;
  }, 1000);

  // UI Event Listeners
  async function saveDeviceSetting(field, value) {
    const res = await fetch('/api/device/' + field, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [field]: value }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error('Device setting rejected');
    updateDeviceUi(await res.json());
  }

  const nameStatus = $('deviceNameStatus');
  $('btnSettings').addEventListener('click', () => {
    if (!els.btnSaveName.disabled) {
      nameStatus.hidden = true;
      els.deviceNameInput.removeAttribute('aria-invalid');
    }
    if (!els.ipSelect.value || networkHint.classList.contains('error')) refreshStatus();
  });
  els.deviceNameInput.addEventListener('input', () => {
    nameStatus.hidden = true;
    els.deviceNameInput.removeAttribute('aria-invalid');
  });
  $('deviceNameForm').addEventListener('submit', async event => {
    event.preventDefault();
    if (els.btnSaveName.disabled) return;
    const input = els.deviceNameInput;
    const name = input.value.trim();
    nameStatus.hidden = false;
    nameStatus.classList.toggle('error', !name);
    if (!name) {
      nameStatus.textContent = '请输入大屏名称。';
      input.setAttribute('aria-invalid', 'true');
      input.focus();
      return;
    }
    input.readOnly = els.btnSaveName.disabled = true;
    nameStatus.textContent = '正在保存…';
    try {
      await saveDeviceSetting('name', name);
      input.value = input.defaultValue;
      nameStatus.textContent = '大屏名称已保存。';
    } catch {
      nameStatus.textContent = '保存失败，请检查连接后重试。';
      nameStatus.classList.add('error');
    } finally {
      input.readOnly = els.btnSaveName.disabled = false;
    }
  });

  els.ipSelect.addEventListener('change', async () => {
    const select = els.ipSelect;
    select.disabled = true;
    networkHint.classList.remove('error');
    networkHint.textContent = '正在切换连接网络…';
    try {
      await saveDeviceSetting('ip', select.value);
    } catch {
      select.selectedIndex = Math.max(0, [...select.options].findIndex(option => option.defaultSelected));
      networkHint.textContent = '网络切换失败，请检查连接后重试。';
      networkHint.classList.add('error');
    } finally {
      select.disabled = !select.value;
    }
  });
  const quickCastHint = $('quickCastHint');
  const defaultQuickCastHint = quickCastHint.textContent;
  els.quickUrlInput.addEventListener('input', () => {
    $('clearQuickUrl').hidden = !els.quickUrlInput.value;
    quickCastHint.classList.remove('error');
    quickCastHint.textContent = defaultQuickCastHint;
    els.quickUrlInput.removeAttribute('aria-invalid');
  });
  els.btnQuickCast.addEventListener('click', async () => {
    const url = els.quickUrlInput.value.trim();
    let address;
    try { address = new URL(url); } catch {}
    if (!address || !['http:', 'https:'].includes(address.protocol)) {
      els.quickUrlInput.setAttribute('aria-invalid', 'true');
      quickCastHint.textContent = url ? '请输入有效的 HTTP 或 HTTPS 媒体链接。' : '请先粘贴媒体链接。';
      quickCastHint.classList.add('error');
      els.quickUrlInput.focus();
      return;
    }
    els.btnQuickCast.disabled = true;
    try {
      await postControl({ action: 'cast', url });
    } finally {
      els.btnQuickCast.disabled = false;
    }
  });

  const sampleButtons = [els.btnTestDlna, els.btnTestAirplay, $('playSample')];
  for (const button of sampleButtons) button.addEventListener('click', async () => {
    const mode = button === els.btnTestAirplay ? 'airplay-sim' : 'dlna-sim';
    for (const item of sampleButtons) item.disabled = true;
    const label = button.firstChild.textContent;
    button.firstChild.textContent = '准备示例中…';
    try {
      const response = await fetch('/api/cast/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      if (!response.ok) throw new Error();
    } catch {
      window.MobileTVUI?.toast('示例播放失败，请检查连接和本机 FFmpeg 后重试');
    } finally {
      button.firstChild.textContent = label;
      for (const item of sampleButtons) item.disabled = false;
    }
  });

  els.btnMiracast.addEventListener('click', async () => {
    const res = await fetch('/api/system/miracast', { method: 'POST' });
    if (!res.ok) alert('当前系统不支持一键打开无线投影设置，请在系统设置中开启“投影到此电脑”。');
  });

  els.btnStopCast.addEventListener('click', () => postControl({ action: 'stop' }));
  els.btnPlayPause.addEventListener('click', () => {
    postControl({ action: currentState?.status === 'PLAYING' ? 'pause' : 'play' });
  });
  els.btnRewind15.addEventListener('click', () => {
    postControl({ action: 'seek', position: Math.max(0, playbackPosition() - 15) });
  });
  els.btnForward15.addEventListener('click', () => {
    const duration = playbackDuration();
    const target = playbackPosition() + 15;
    postControl({ action: 'seek', position: duration > 0 ? Math.min(target, duration) : target });
  });

  function labelControl(button, label, key) {
    button.title = label + ' (' + key + ')';
    button.setAttribute?.('aria-label', label);
  }

  function clearPreview() {
    clearTimeout(previewTimer);
    previewKey = '';
    els.seekPreview.hidden = true;
    els.seekFrame.hidden = true;
    els.seekFrame.removeAttribute('src');
  }

  function showPreview(position, duration) {
    if (!(duration > 0 && Number.isFinite(duration)) || currentState?.metadata?.isLive) return;
    const ratio = Math.min(1, Math.max(0, position / duration));
    const session = currentState.sessionId;
    const key = session + ':' + position.toFixed(3);
    if (previewKey === key) return;
    clearPreview();
    previewKey = key;
    els.seekTime.textContent = formatSec(position);
    els.seekPreview.style.left = `clamp(var(--preview-half), ${ratio * 100}%, 100% - var(--preview-half))`;
    els.seekPreview.hidden = false;
    if (currentState.mediaType !== 'video' || currentState.output) return;
    // Cancelling the image request also stops its server-side decoder.
    previewTimer = setTimeout(() => {
      if (key !== previewKey || currentState?.sessionId !== session) return;
      if (currentState.status === 'PLAYING' && (els.bufferingPill.classList.contains('show') ||
          (mpvActive && mpvState.cacheDuration < 2 && playbackPosition() + 2 < duration))) return;
      const image = els.seekFrame;
      image.onload = () => {
        if (previewKey === key && image.naturalWidth) image.hidden = false;
      };
      image.src = `/api/media/preview?sessionId=${session}&position=${position.toFixed(3)}`;
    }, 170);
  }

  els.seekSlider.addEventListener('input', () => {
    isUserSeeking = true;
    wakeHud();
    els.lblCurrentTime.textContent = formatSec(els.seekSlider.value);
    showPreview(Number(els.seekSlider.value), playbackDuration());
    updateSeekBuffer();
  });
  els.seekSlider.addEventListener('change', () => {
    isUserSeeking = false;
    clearPreview();
    wakeHud();
    postControl({ action: 'seek', position: Number(els.seekSlider.value) });
  });
  els.seekSlider.addEventListener('pointermove', event => {
    const duration = playbackDuration();
    if (!Number.isFinite(duration) || duration <= 0 || event.pointerType === 'touch' || isUserSeeking) return;
    const { left, width } = els.seekSlider.getBoundingClientRect();
    if (!width) return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - left) / width));
    showPreview(duration * ratio, duration);
  });
  for (const type of ['pointerleave', 'pointercancel', 'blur']) {
    els.seekSlider.addEventListener(type, () => {
      clearPreview();
      wakeHud();
      if (type !== 'pointerleave' && isUserSeeking) {
        isUserSeeking = false;
        els.seekSlider.value = playbackPosition();
        els.lblCurrentTime.textContent = formatSec(playbackPosition());
        wakeHud();
      }
    });
  }

  els.volumeSlider.addEventListener('input', () => {
    postControl({ action: 'volume', volume: Number(els.volumeSlider.value) });
  });
  els.btnMute.addEventListener('click', () => {
    postControl({ action: 'mute', muted: !currentState?.muted });
  });
  els.selectRate.addEventListener('change', () => {
    postControl({ action: 'display', playbackRate: Number(els.selectRate.value) });
  });
  els.selectStreamMode.addEventListener('change', () => {
    postControl({ action: 'display', streamMode: els.selectStreamMode.value });
  });
  document.addEventListener('mobiletv-adfilter-change', () => {
    if (!currentState?.url || !['video','audio'].includes(currentState.mediaType) || ['IDLE','STOPPED'].includes(currentState.status)) return;
    if (activeStreamMode === 'transcode') { window.MobileTVUI?.toast('过滤规则已保存，切换到自动连接后生效'); return; }
    if (activeStreamMode === 'direct') { postControl({ action: 'display', streamMode: 'proxy' }); return; }
    pendingStartPos = playbackPosition(); pendingStartUnit = 'seconds'; fallbackStage = 0;
    attachVideoOrAudioStream(currentState.url, activeStreamMode, pendingStartPos);
  });
  els.btnRotate.addEventListener('click', () => {
    const next = ((currentState?.rotation || 0) + 90) % 360;
    postControl({ action: 'display', rotation: next });
  });
  els.btnFitMode.addEventListener('click', () => {
    const order = ['contain', 'cover', 'fill'];
    const cur = order.indexOf(currentState?.fitMode || 'contain');
    postControl({ action: 'display', fitMode: order[(cur + 1) % order.length] });
  });

  els.btnSnapshot.addEventListener('click', async () => {
    if (mpvActive && mpvApi?.screenshot) {
      const res = await mpvApi.screenshot();
      if (!res?.dataUrl) {
        window.MobileTVUI?.toast?.('截图失败，请等待画面渲染后重试');
        return;
      }
      const link = document.createElement('a');
      link.download = `MobileTvScreen-${Date.now()}.png`;
      link.href = res.dataUrl;
      link.click();
      window.MobileTVUI?.toast?.('已保存当前高清画面');
      return;
    }
    const target = currentState?.mediaType === 'mirror' ? els.tvMirrorVideo : els.tvVideo;
    if (!target.videoWidth) return;
    const canvas = document.createElement('canvas');
    canvas.width = target.videoWidth;
    canvas.height = target.videoHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(target, 0, 0);
    const link = document.createElement('a');
    link.download = `MobileTvScreen-${Date.now()}.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
  });

  async function setDesktopPip(enabled) {
    els.btnPip.disabled = true;
    try {
      if (enabled && document.fullscreenElement) await document.exitFullscreen?.().catch(() => {});
      const res = await mpvApi.togglePip(enabled);
      desktopPip = Boolean(res?.active);
      labelControl(els.btnPip, desktopPip ? '退出画中画' : '画中画', 'I');
      if (enabled && desktopPip && (!activeUrl || currentState?.output || currentState?.mediaType !== 'video')) {
        return setDesktopPip(false);
      }
      if (activeUrl && $('playerOptions').open) {
        $('playerOptions').open = false;
        els.playerStage.focus({ preventScroll: true });
        wakeHud();
      }
    } catch { window.MobileTVUI?.toast?.('画中画切换失败，请重试'); }
    finally { els.btnPip.disabled = false; }
  }

  els.tvVideo.addEventListener('enterpictureinpicture', () => labelControl(els.btnPip, '退出画中画', 'I'));
  els.tvVideo.addEventListener('leavepictureinpicture', () => labelControl(els.btnPip, '画中画', 'I'));
  els.btnPip.addEventListener('click', async () => {
    // A native mini-window outlives a change of playback engine.
    if ((mpvActive || desktopPip) && mpvApi?.togglePip) return setDesktopPip(!desktopPip);
    if (document.pictureInPictureElement) {
      document.exitPictureInPicture?.();
    } else {
      els.tvVideo.requestPictureInPicture?.().catch(() => window.MobileTVUI?.toast?.('当前无法使用画中画'));
    }
  });

  els.btnResyncVideo?.addEventListener('click', () => resyncVideo(true));

  els.btnFullscreen.addEventListener('click', toggleFullscreen);
  els.btnStandbyFullscreen.addEventListener('click', toggleFullscreen);
  document.addEventListener('fullscreenchange', () => {
    const active = Boolean(document.fullscreenElement);
    const label = active ? '退出全屏' : '全屏';
    for (const button of [els.btnFullscreen, els.btnStandbyFullscreen]) {
      button.querySelector('span').textContent = label;
      button.title = label + ' (F)';
      button.setAttribute('aria-label', label);
    }
    wakeHud();
  });

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(event.target?.tagName || '') || event.target?.isContentEditable) return;
    if (document.querySelector?.('dialog[open]') || els.logDrawer.classList.contains('open')) return;
    if (event.target?.closest?.('.live-channel-drawer')) return;
    const key = event.key.toLowerCase();
    if (key === 'f') {
      event.preventDefault();
      if (!event.repeat) toggleFullscreen();
      return;
    }
    if (!currentState || !['PLAYING', 'PAUSED', 'LOADING'].includes(currentState.status)) return;
    const output = currentState.output;
    if (!output && (key === 'arrowup' || key === 'arrowdown') && window.MobileTVLibraryPlayback?.()?.kind === 'live') return;
    if (output && (output.status !== 'connected' || ['s', 'c', 'i'].includes(key) ||
        (!output.volumeControl && ['m', 'arrowup', 'arrowdown'].includes(key)))) return;
    if (key === 'i' && !els.btnPip.hidden) {
      event.preventDefault();
      if (!event.repeat) els.btnPip.click();
    } else if (key === 's' || (key === 'c' && !currentState.metadata?.isLive && currentState.protocol !== 'Live')) {
      event.preventDefault();
      if (!event.repeat && currentState.mediaType === 'video') {
        if (key === 'c') window.MobileTVSubtitles?.toggle();
        else window.MobileTVSubtitles?.open();
      }
    } else if (key === ' ' || key === 'k') {
      // Space retains native activation for focused controls.
      if (key === ' ' && event.target?.closest?.('button, summary, a[href]')) return;
      event.preventDefault();
      if (!event.repeat && ['video', 'audio'].includes(currentState.mediaType)) {
        postControl({ action: currentState.status === 'PLAYING' ? 'pause' : 'play' });
      }
    } else if (['arrowleft', 'arrowright', 'j', 'l', 'home', 'end'].includes(key) || /^[0-9]$/.test(key)) {
      if ((output && !output.seekable) || currentState.metadata?.isLive || !['video', 'audio'].includes(currentState.mediaType)) return;
      const duration = playbackDuration();
      const delta = { arrowleft: -5, arrowright: 5, j: -10, l: 10 }[key];
      if (!delta && !(duration > 0 && Number.isFinite(duration))) return;
      event.preventDefault();
      const position = delta ? Math.max(0, playbackPosition() + delta)
        : key === 'home' ? 0 : key === 'end' ? duration : duration * Number(key) / 10;
      postControl({ action: 'seek', position: duration > 0 ? Math.min(position, duration) : position });
    } else if (key === 'arrowup' || key === 'arrowdown') {
      event.preventDefault();
      const volume = Math.max(0, Math.min(100, (Number(currentState.volume) || 0) + (key === 'arrowup' ? 5 : -5)));
      postControl({ action: 'volume', volume });
      window.MobileTVUI?.toast(`音量 ${volume}%`);
    } else if (key === 'm') {
      event.preventDefault();
      if (!event.repeat) postControl({ action: 'mute', muted: !currentState.muted });
    } else return;
    wakeHud();
  });

  els.playerStage.addEventListener('mousemove', wakeHud);
  els.playerStage.addEventListener('touchstart', wakeHud, { passive: true });
  els.playerStage.addEventListener('click', (event) => {
    if (event.detail > 0 && event.target.closest('#seekSlider, #btnRewind15, #btnForward15')) {
      els.playerStage.focus({ preventScroll: true });
    }
  });
  els.mediaViewport.addEventListener('pointerdown', (event) => {
    if (event.button && event.button !== 0) return;
    ignoreNextViewportClick = Boolean(
      autoplayMutedFallback
      || $('libraryChannelDrawer')?.hidden === false
      || $('playerOptions')?.open
      || $('playerRate')?.open
      || document.querySelector?.('dialog[open]')
      || els.logDrawer.classList.contains('open')
    );
  }, true);
  els.mediaViewport.addEventListener('mousedown', (event) => {
    // Chromium counts clicks on mouse-down. The second button can remain held
    // past the deadline before click and dblclick arrive on mouse-up.
    if (event.button === 0 && event.detail === 2 && viewportClickTimer !== null) clearTimeout(viewportClickTimer);
  });
  els.mediaViewport.addEventListener('click', (event) => {
    const dismissedOverlay = ignoreNextViewportClick;
    ignoreNextViewportClick = false;
    if (event.target?.closest?.('.playback-feedback')) { clearViewportClick(); return; }
    if (event.target !== els.bufferingPill) els.playerStage.focus({ preventScroll: true });
    if (dismissedOverlay || event.target === els.bufferingPill || event.target?.closest?.('button, a, input, select, summary')) {
      clearViewportClick();
      return;
    }
    if (!currentState || !['PLAYING', 'PAUSED', 'LOADING'].includes(currentState.status)) return;
    if (!['video', 'audio'].includes(currentState.mediaType)) return;
    if (event.detail > 1 || (currentState.output && currentState.output.status !== 'connected')) return;
    clearViewportClick();
    const sessionId = currentState.sessionId;
    viewportClickTimer = setTimeout(() => {
      viewportClickTimer = null;
      if (!currentState || currentState.sessionId !== sessionId || !['PLAYING', 'PAUSED', 'LOADING'].includes(currentState.status)) return;
      if (!currentState.output && window.MobileTVLibraryPlayback?.()?.kind === 'live') {
        $('libraryChannelToggle').click();
        return;
      }
      postControl({ action: currentState.status === 'PLAYING' ? 'pause' : 'play' });
      wakeHud();
    }, viewportClickDelay);
  });
  els.mediaViewport.addEventListener('dblclick', (event) => {
    const pendingClick = viewportClickTimer !== null;
    clearViewportClick();
    ignoreNextViewportClick = false;
    if (event.target === els.bufferingPill || event.target?.closest?.('.playback-feedback, button, a, input, select, summary')) return;
    if (!currentState || !['PLAYING', 'PAUSED', 'LOADING'].includes(currentState.status)) return;
    if (['video', 'audio'].includes(currentState.mediaType) && !pendingClick) return;
    toggleFullscreen();
    wakeHud();
  });
  window.addEventListener('resize', applyMediaTransform);

  // Initialize
  refreshStatus();
  connectWs();
})();
