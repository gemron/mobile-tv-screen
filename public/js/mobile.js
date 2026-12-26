(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  let ws = null;
  let state = null;
  let seeking = false;
  let mirrorStream = null;
  let pc = null;

  const seekBar = $('seekBar');
  const volBar = $('volBar');
  const fitModes = { contain: '适应', cover: '填充', fill: '拉伸' };
  let adjustingVolume = false;
  let reconnectTimer;
  let upload;

  function formatSec(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const parts = [Math.floor(s / 60) % 60, s % 60];
    if (s >= 3600) parts.unshift(Math.floor(s / 3600));
    return parts.map(n => String(n).padStart(2, '0')).join(':');
  }

  function updateUi(snap) {
    if (!snap) return;
    const changed = state?.sessionId !== snap.sessionId || state?.output?.id !== snap.output?.id || snap.status === 'IDLE';
    if (changed || snap.output?.seekable === false) seeking = false;
    if (changed || snap.output?.volumeControl === false) adjustingVolume = false;
    state = snap;
    window.MobileTVMusic?.update(snap);
    window.MobileTVOutput?.update(snap, updateUi);
    const idle = !snap.status || snap.status === 'IDLE' || snap.status === 'STOPPED';
    const isImage = snap.mediaType === 'image';
    const isMirror = snap.mediaType === 'mirror';
    if (!$('btnStopMirror').hidden && (idle || !isMirror)) stopMirror(false);
    const playing = snap.status === 'PLAYING';
    const protocol = { Music: '音乐', Library: '影视片库', Live: '直播', BilibiliCast: 'B站投屏', WebCast: '网页投屏', WebRTC: '镜像' };
    $('nowTitle').textContent = idle ? '等待投屏' : snap.metadata?.title || '投屏播放中';
    $('nowCaption').textContent = idle ? '手机遥控' : isMirror ? '正在共享' : isImage ? '正在展示' :
      snap.output?.status === 'connecting' ? '正在连接' : snap.output?.status === 'returning' ? '正在切回电脑' :
      playing ? '正在播放' : snap.status === 'LOADING' ? '正在加载' : '已暂停';
    const source = protocol[snap.protocol] || snap.protocol || '投屏';
    $('nowMeta').textContent = idle ? '播放后，在这里控制进度和音量' : snap.output ? source + ' · ' + snap.output.name : source;
    $('quickCast').hidden = !idle;
    $('playback').hidden = idle || isImage || isMirror;
    $('remoteActions').hidden = idle;
    $('volumeSection').hidden = !idle && isImage;
    $('btnRotate').hidden = $('btnFit').hidden = Boolean(snap.output) || (!idle && snap.mediaType === 'audio');
    $('volumeSection').querySelector('label').textContent = snap.output?.volumeControl === false ? '请在接收设备上调节音量' : snap.output ? '设备音量' : '大屏音量';
    $('btnPlayPause').classList.toggle('playing', playing);
    $('btnPlayPause').setAttribute('aria-label', playing ? '暂停' : '播放');
    $('fitLabel').textContent = fitModes[snap.fitMode] || '适应';
    $('btnFit').setAttribute('aria-label', '画面比例，当前' + $('fitLabel').textContent);

    if (!adjustingVolume) {
      volBar.value = snap.volume ?? 80;
      updateVolume();
    }
    $('btnMute').setAttribute('aria-pressed', String(Boolean(snap.muted)));
    $('btnMute').title = snap.muted ? '取消静音' : '静音';
    updateProgress(snap.position || 0, snap.duration || 0);
  }

  function fillSlider(input) {
    input.style.setProperty('--fraction', (input.value / input.max * 100) + '%');
  }

  function updateVolume() {
    $('volLabel').textContent = volBar.value + '%';
    fillSlider(volBar);
  }

  function previewTime() {
    $('timeLabel').textContent = formatSec(seekBar.value);
    $('durationLabel').textContent = formatSec(seekBar.max);
    seekBar.setAttribute('aria-valuetext', $('timeLabel').textContent + ' / ' + $('durationLabel').textContent);
    fillSlider(seekBar);
  }

  function updateProgress(pos, dur) {
    if (seeking) return;
    const canSeek = dur > 0 && !state?.metadata?.isLive && state?.protocol !== 'Live';
    $('timeline').hidden = $('btnForward').hidden = $('btnRewind').hidden = !canSeek;
    if (!canSeek) return;
    seekBar.max = dur;
    seekBar.value = Math.floor(pos);
    previewTime();
  }

  async function postControl(data) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch('/api/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error('Control rejected');
      const result = await res.json();
      // During reconnection the HTTP response supplies the missing state event.
      if (ws?.readyState !== WebSocket.OPEN) updateUi(result.state);
    } finally {
      clearTimeout(timer);
    }
  }

  function sendControl(data) {
    data.sessionId = state?.sessionId;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'control', data }));
    } else {
      postControl(data).catch(() => window.MobileTVUI.toast('遥控未送达，请检查大屏连接'));
    }
  }

  function connectionStatus(connected, tvClients) {
    const missing = connected && tvClients === 0;
    $('wsBadge').dataset.state = connected && !missing ? 'connected' : 'connecting';
    $('wsBadge').textContent = missing ? '等待大屏就绪' : connected ? '已连接大屏' : '正在重新连接';
    $('connectionNotice').hidden = connected && !missing;
    $('btnReconnect').hidden = connected;
    $('connectionHint').textContent = missing ? '请在电脑上打开 MobileTV 播放窗口。' : '请确认手机和电脑连接同一 Wi-Fi。';
  }

  function connectWs() {
    clearTimeout(reconnectTimer);
    if (ws && ws.readyState <= WebSocket.OPEN) return;
    $('btnReconnect').disabled = true;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}/ws?role=mobile`);
    ws.onclose = () => {
      $('btnReconnect').disabled = false;
      connectionStatus(false);
      reconnectTimer = setTimeout(connectWs, 1500);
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
        if (msg.data?.identity?.deviceName) $('tvName').textContent = msg.data.identity.deviceName;
        connectionStatus(true, msg.data?.state?.protocols?.websocket?.tvClients);
        updateUi(msg.data?.state);
      } else if (msg.type === 'protocols') {
        connectionStatus(true, msg.data?.websocket?.tvClients);
      } else if (msg.type === 'state') {
        updateUi(msg.data);
      } else if (msg.type === 'output-notice' && msg.data?.message) {
        window.MobileTVUI.toast(msg.data.message);
      } else if (msg.type === 'progress' && msg.data?.sessionId === state?.sessionId) {
        updateProgress(msg.data.position || 0, msg.data.duration || 0);
      } else if (msg.type === 'deviceInfo' && msg.data?.identity?.deviceName) {
        $('tvName').textContent = msg.data.identity.deviceName;
      } else if (msg.type === 'webrtc-answer' && pc && msg.answer) {
        try { await pc.setRemoteDescription(msg.answer); } catch {
          stopMirror();
          $('mirrorHint').textContent = '无法连接大屏，请重新共享。';
        }
      } else if (msg.type === 'webrtc-ice' && pc && msg.candidate) {
        try { await pc.addIceCandidate(msg.candidate); } catch {}
      }
    };
  }
  $('btnReconnect').addEventListener('click', connectWs);

  // Tab switching
  const tabs = [...document.querySelectorAll('.tab-btn')];
  function selectTab(button, focus = false) {
    tabs.forEach((tab) => {
      const selected = tab === button;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      const panel = $(`tab-${tab.dataset.tab}`);
      panel.hidden = !selected;
    });
    if (button.dataset.tab === 'music') window.MobileTVMusic?.open();
    if (focus) button.focus();
  }
  tabs.forEach((button, index) => {
    button.addEventListener('click', () => selectTab(button));
    button.addEventListener('keydown', (event) => {
      let next;
      if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
      else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = tabs.length - 1;
      else return;
      event.preventDefault();
      selectTab(tabs[next], true);
    });
  });
  selectTab(tabs[0]);

  $('quickUrl').addEventListener('click', () => {
    selectTab($('nav-url'));
    $('castUrlInput').focus();
  });
  $('quickFile').addEventListener('click', () => {
    selectTab($('nav-local'));
    $('localFileInput').focus();
    $('localFileInput').click();
  });
  $('mirrorFallback').addEventListener('click', () => selectTab($('nav-local'), true));

  // Remote controls
  $('btnPlayPause').addEventListener('click', () => {
    sendControl({ action: state?.status === 'PLAYING' ? 'pause' : 'play' });
  });
  $('btnRewind').addEventListener('click', () => {
    sendControl({ action: 'seek', position: Math.max(0, Number(seekBar.value) - 15) });
  });
  $('btnForward').addEventListener('click', () => {
    sendControl({ action: 'seek', position: Math.min(Number(seekBar.max), Number(seekBar.value) + 15) });
  });
  seekBar.addEventListener('input', () => {
    seeking = true;
    previewTime();
  });
  seekBar.addEventListener('change', () => {
    if (!seeking) return;
    seeking = false;
    sendControl({ action: 'seek', position: Number(seekBar.value) });
  });
  seekBar.addEventListener('pointercancel', () => { seeking = false; });
  volBar.addEventListener('pointerdown', () => { adjustingVolume = true; });
  for (const event of ['pointerup', 'pointercancel', 'blur']) {
    volBar.addEventListener(event, () => { adjustingVolume = false; });
  }
  volBar.addEventListener('input', () => {
    updateVolume();
    sendControl({ action: 'volume', volume: Number(volBar.value) });
  });
  $('btnMute').addEventListener('click', () => sendControl({ action: 'mute', muted: !state?.muted }));
  $('btnRotate').addEventListener('click', () => {
    sendControl({ action: 'display', rotation: ((state?.rotation || 0) + 90) % 360 });
  });
  $('btnFit').addEventListener('click', () => {
    const modes = Object.keys(fitModes);
    const index = modes.indexOf(state?.fitMode || 'contain');
    sendControl({ action: 'display', fitMode: modes[(index + 1) % modes.length] });
  });
  $('btnStop').addEventListener('click', () => {
    if (mirrorStream && ws?.readyState === WebSocket.OPEN) stopMirror();
    else {
      if (mirrorStream) stopMirror(false);
      sendControl({ action: 'stop' });
    }
  });

  // URL cast
  const urlInput = $('castUrlInput');
  const urlError = $('urlError');
  urlInput.addEventListener('input', () => {
    urlInput.removeAttribute('aria-invalid');
    urlError.hidden = true;
  });
  $('linkForm').addEventListener('submit', async event => {
    event.preventDefault();
    const button = $('btnCastUrl');
    if (button.disabled) return;
    const url = urlInput.value.trim();
    let address;
    try { address = new URL(url); } catch {}
    if (!address || !/^https?:\/\//i.test(url)) {
      urlError.textContent = url ? '请填写完整的 HTTP 或 HTTPS 链接。' : '请先粘贴媒体链接。';
      urlError.hidden = false;
      urlInput.setAttribute('aria-invalid', 'true');
      urlInput.focus();
      return;
    }
    urlError.hidden = true;
    setSending(true);
    button.querySelector('span').textContent = '正在推送…';
    try {
      await postControl({ action: 'cast', url, title: $('castTitleInput').value.trim(), streamMode: $('castModeSelect').value });
      if (!$('tab-url').hidden) selectTab($('nav-remote'), true);
    } catch {
      urlError.textContent = '大屏未响应，请检查连接后重试。';
      urlError.hidden = false;
    } finally {
      setSending(false);
      button.querySelector('span').textContent = '开始投屏';
    }
  });

  // Keep the selected file available for a retry after cancellation or a network failure.
  const fileInput = $('localFileInput');
  const hint = $('uploadHint');
  const bar = $('uploadProgressBar');
  const uploadButton = $('btnUploadCast');
  const cancel = $('btnCancelUpload');
  const initialHint = hint.textContent;
  let validFile = false;

  function setSending(active) {
    $('btnCastUrl').disabled = active;
    uploadButton.disabled = active || !validFile;
    fileInput.disabled = active;
    setMirrorBusy(active || !!mirrorStream);
  }

  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    const error = file?.size >= 2 * 1024 ** 3 ? '文件过大，请选择小于 2 GB 的文件。'
      : file?.size === 0 ? '文件为空，请重新选择。' : '';
    $('fileName').textContent = file?.name || '选择手机文件';
    const size = file && (file.size < 1024 ** 2 ? Math.ceil(file.size / 1024) + ' KB' : (file.size / 1024 ** 2).toFixed(2) + ' MB');
    $('fileSize').textContent = file ? size + ' · 点按重新选择' : '单个文件小于 2 GB';
    hint.textContent = error || initialHint;
    hint.classList.toggle('error', !!error);
    validFile = !!file && !error;
    uploadButton.disabled = !validFile;
  });

  cancel.addEventListener('click', () => upload?.abort());
  uploadButton.addEventListener('click', () => {
    const file = fileInput.files?.[0];
    if (!file || upload) return;
    const formData = new FormData();
    formData.append('file', file);
    const xhr = upload = new XMLHttpRequest();
    xhr.open('POST', '/api/upload');
    setSending(true);
    uploadButton.hidden = true;
    bar.hidden = cancel.hidden = cancel.disabled = false;
    bar.value = 0;
    hint.classList.remove('error');
    hint.textContent = '正在传送到大屏…';
    // Limit stalls rather than total upload time for large local videos.
    let stallTimer;
    const watchProgress = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        xhr.abort();
        hint.classList.add('error');
        hint.textContent = '传输超时，请检查连接后重新上传。';
      }, 30000);
    };
    watchProgress();
    xhr.upload.onprogress = e => {
      watchProgress();
      if (!e.lengthComputable) return;
      bar.value = Math.floor(e.loaded / e.total * 100);
      cancel.disabled = bar.value === 100;
      hint.textContent = cancel.disabled ? '上传完成，等待大屏响应…' : '已上传 ' + bar.value + '%';
    };
    xhr.onload = () => {
      if (xhr.status < 200 || xhr.status >= 300) {
        hint.classList.add('error');
        hint.textContent = '上传失败，请重新上传。';
        return;
      }
      if (ws?.readyState !== WebSocket.OPEN) updateUi(JSON.parse(xhr.responseText).state);
      hint.textContent = '文件已推送到大屏。';
      if (!$('tab-local').hidden) selectTab($('nav-remote'), true);
    };
    xhr.onerror = () => {
      hint.classList.add('error');
      hint.textContent = '连接中断，请检查 Wi-Fi 后重新上传。';
    };
    xhr.onabort = () => { hint.textContent = '已取消上传。'; };
    xhr.onloadend = () => {
      clearTimeout(stallTimer);
      upload = null;
      bar.hidden = cancel.hidden = true;
      uploadButton.hidden = false;
      setSending(false);
    };
    xhr.send(formData);
  });

  // WebRTC mirroring
  const screen = $('btnMirrorScreen');
  const camera = $('btnMirrorCamera');
  const mirrorHint = $('mirrorHint');
  const canShareScreen = Boolean(navigator.mediaDevices?.getDisplayMedia && window.RTCPeerConnection);
  const canShareCamera = Boolean(navigator.mediaDevices?.getUserMedia && window.RTCPeerConnection);
  function setMirrorBusy(busy) {
    screen.disabled = busy || !canShareScreen;
    camera.disabled = busy || !canShareCamera;
  }
  async function startMirror(type) {
    if (ws?.readyState !== WebSocket.OPEN || !$('connectionNotice').hidden) {
      mirrorHint.textContent = '请先在电脑上打开 MobileTV，等待大屏连接。';
      return;
    }
    setSending(true);
    mirrorHint.textContent = '等待浏览器授权…';
    try {
      mirrorStream = type === 'screen'
        ? await navigator.mediaDevices.getDisplayMedia({
            video: { frameRate: { ideal: 60, max: 60 } },
            audio: true,
          })
        : await navigator.mediaDevices.getUserMedia({
            video: { facingMode: 'environment', frameRate: { ideal: 30 } },
            audio: true,
          });
      pc = new RTCPeerConnection({ iceServers: [] });
      mirrorStream.getTracks().forEach(track => {
        pc.addTrack(track, mirrorStream);
        track.onended = () => stopMirror();
      });
      pc.onicecandidate = e => {
        if (e.candidate && ws?.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'webrtc-ice', candidate: e.candidate }));
        }
      };
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (ws?.readyState !== WebSocket.OPEN) throw new Error('Disconnected');
      ws.send(JSON.stringify({
        type: 'webrtc-offer',
        offer,
        title: type === 'screen' ? '手机屏幕实时共享' : '手机摄像头实时投屏',
      }));
      $('btnStopMirror').hidden = false;
      mirrorHint.textContent = '已发起共享，可随时停止。';
    } catch (err) {
      stopMirror(false);
      mirrorHint.textContent = err.name === 'NotAllowedError' ? '未获得共享权限，请允许访问后重试。' : '无法启动共享，请检查设备和连接后重试。';
    } finally {
      setSending(false);
    }
  }

  function stopMirror(notify = true) {
    mirrorStream?.getTracks().forEach(t => t.stop());
    mirrorStream = null;
    pc?.close();
    pc = null;
    if (notify && !$('btnStopMirror').hidden && ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'webrtc-stop' }));
    }
    $('btnStopMirror').hidden = true;
    mirrorHint.textContent = '共享已停止。';
    setMirrorBusy($('btnCastUrl').disabled);
  }
  screen.addEventListener('click', () => startMirror('screen'));
  camera.addEventListener('click', () => startMirror('camera'));
  $('btnStopMirror').addEventListener('click', () => stopMirror());
  setMirrorBusy(false);
  if (!canShareScreen || !canShareCamera) {
    const unavailable = !canShareScreen && !canShareCamera ? '镜像' : canShareScreen ? '相机共享' : '屏幕共享';
    mirrorHint.textContent = '当前环境不支持' + unavailable + '，需要安全连接和支持该功能的浏览器。';
    $('mirrorFallback').hidden = false;
  }

  connectWs();
})();
