(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const trigger = $('btnOutput');
  const stage = $('outputStage');
  const back = $('btnReturnLocal');
  const backLabel = stage ? '切回本机' : '切回电脑';
  const volume = $(stage ? 'volumeSlider' : 'volBar');
  const seek = $(stage ? 'seekSlider' : 'seekBar');
  const rewind = $(stage ? 'btnRewind15' : 'btnRewind');
  const forward = $(stage ? 'btnForward15' : 'btnForward');
  let snapshot, applySnapshot, scan, pending;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    const use = document.createElementNS(ns, 'use');
    use.setAttribute('href', '/icons.svg#' + name);
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    svg.append(use);
    return svg;
  }

  const dialog = element('dialog', 'app-dialog output-dialog');
  dialog.id = 'outputDialog';
  const heading = element('div', 'dialog-heading');
  const title = element('h2', '', '投到设备');
  title.id = 'outputDialogTitle';
  dialog.setAttribute('aria-labelledby', title.id);
  const close = element('button', 'icon-btn');
  close.id = 'btnCloseOutput';
  close.setAttribute('aria-label', '关闭投屏设备列表');
  close.append(icon('close'));
  heading.append(title, close);
  const hint = element('p', 'output-hint', '请在同一局域网内的电视、盒子或另一台 MobileTV 上开启 DLNA 接收。');
  const toolbar = element('div', 'output-toolbar');
  const message = element('p');
  message.id = 'outputMessage';
  message.setAttribute('role', 'status');
  const refresh = element('button', 'text-button');
  refresh.id = 'btnRefreshOutputs';
  refresh.append(icon('refresh'), '重新搜索');
  toolbar.append(message, refresh);
  const devices = element('div', 'output-devices');
  devices.id = 'outputDevices';
  const target = element('div', 'output-target');
  const targetName = element('strong');
  target.append(icon('cast'), targetName);
  const disconnect = element('button', 'btn');
  disconnect.id = 'btnDisconnectOutput';
  const error = element('p', 'output-error');
  error.setAttribute('role', 'alert');
  dialog.append(heading, hint, target, toolbar, error, devices, disconnect);
  document.body.append(dialog);

  async function request(action, data, controller = new AbortController()) {
    const timer = setTimeout(() => controller.abort(), data ? 30000 : 12000);
    try {
      const response = await fetch('/api/output/' + action, {
        signal: controller.signal,
        cache: 'no-store',
        ...(data && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '操作失败，请重试');
      return result;
    } catch (err) {
      if (controller.signal.aborted) throw new Error('请求超时，请重试');
      if (err instanceof TypeError || err instanceof SyntaxError) throw new Error('无法连接 MobileTV，请检查网络后重试');
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  function deviceButton(device) {
    const button = element('button', 'output-device');
    const info = element('span');
    const detail = device.volumeControl === false ? device.ip + ' · 在设备上调节音量' : device.ip;
    info.append(element('strong', '', device.name), element('small', '', detail));
    button.append(icon('screen'), info, icon('chevron'));
    button.addEventListener('click', () => transfer(device));
    return button;
  }

  function stopScan() {
    scan?.abort();
    scan = null;
    refresh.setAttribute('aria-disabled', 'false');
  }

  async function discover() {
    if (scan || snapshot.output || pending) return;
    const controller = new AbortController();
    scan = controller;
    refresh.setAttribute('aria-disabled', 'true');
    error.textContent = '';
    message.textContent = '正在搜索附近的设备…';
    devices.replaceChildren();
    try {
      const result = await request('devices', null, controller);
      if (scan !== controller) return;
      devices.replaceChildren(...result.devices.map(deviceButton));
      message.textContent = result.devices.length ? '可用设备（' + result.devices.length + '）' : '未找到可用设备';
    } catch (err) {
      if (scan !== controller) return;
      message.textContent = '搜索失败';
      error.textContent = err.message;
    } finally {
      if (scan === controller) stopScan();
    }
  }

  function statusText(output) {
    if (output.status === 'connecting') return '正在连接';
    if (output.status === 'returning') return '正在' + backLabel;
    return snapshot.status === 'PAUSED' ? '已暂停' : snapshot.status === 'LOADING' ? '正在加载' : '正在播放';
  }

  function render() {
    const output = snapshot.output;
    const returning = output?.status === 'returning' || pending?.action === 'disconnect';
    const targetDevice = output || pending?.device;
    const cancel = targetDevice?.status === 'connecting';
    back.hidden = !output;
    back.disabled = returning;
    back.querySelector('span').textContent = returning ? '正在' + backLabel : cancel ? '取消连接' : backLabel;
    if (!dialog.open) return;
    hint.hidden = devices.hidden = refresh.hidden = Boolean(targetDevice);
    target.hidden = disconnect.hidden = !targetDevice;
    if (targetDevice) {
      stopScan();
      targetName.textContent = targetDevice.name;
      message.textContent = returning ? '正在' + backLabel : statusText(targetDevice);
      disconnect.disabled = returning;
      disconnect.textContent = back.querySelector('span').textContent;
    } else if (devices.childElementCount) {
      message.textContent = '可用设备（' + devices.childElementCount + '）';
    }
  }

  async function transfer(device) {
    if (device && (snapshot.output || pending)) return;
    const action = device ? 'connect' : 'disconnect';
    const command = { action, device: device ? { ...device, status: 'connecting' } : snapshot.output || pending?.device };
    pending = command;
    error.textContent = '';
    render();
    if (dialog.open) (device ? disconnect : close).focus({ preventScroll: true });
    try {
      const result = await request(action, { sessionId: snapshot.sessionId, id: device?.id });
      // A WebSocket update, cancellation or new video may already have superseded this command.
      if (pending !== command) return;
      pending = null;
      if (result.state?.sessionId === snapshot.sessionId) applySnapshot(result.state);
      if (dialog.open) dialog.close();
    } catch (err) {
      if (pending !== command) return;
      pending = null;
      if (dialog.open) {
        error.textContent = err.message;
        message.textContent = '操作失败';
        render();
        (snapshot.output ? disconnect : refresh).focus({ preventScroll: true });
      } else {
        window.MobileTVUI.toast(err.message);
        render();
      }
    }
  }

  function update(snap, applyState = update) {
    const video = snap.mediaType === 'video' && ['PLAYING', 'PAUSED', 'LOADING'].includes(snap.status);
    const output = video ? snap.output : null;
    const changed = snapshot?.sessionId !== snap.sessionId;
    const completed = pending?.action === 'connect' ? output?.status === 'connected' : !output && snapshot?.output;
    if (output?.status !== snapshot?.output?.status) error.textContent = '';
    if (stage && output && !snapshot?.output) {
      $('playerOptions').open = $('playerRate').open = false;
      if ($('subtitleDialog').open) $('subtitleDialog').close();
    }
    if (!video || changed || completed) {
      pending = null;
      if (dialog.open) dialog.close();
    }
    snapshot = video ? snap : { ...snap, output: null };
    applySnapshot = applyState;
    trigger.hidden = !video;
    document.body.classList.toggle('remote-output', Boolean(output));
    trigger.querySelector('span').textContent = output ? '投屏设备' : '投到设备';
    trigger.title = output ? '投屏设备 · ' + output.name : '投到设备';
    trigger.setAttribute('aria-label', trigger.title);
    if (stage) {
      stage.hidden = !output;
      if (output) {
        $('outputStatus').textContent = statusText(output);
        $('outputName').textContent = output.name;
        $('outputTitle').textContent = snap.metadata?.title || '当前视频';
        $('outputVolumeHint').hidden = output.volumeControl !== false;
      }
    }
    const busy = Boolean(output && output.status !== 'connected');
    $('btnPlayPause').disabled = busy;
    $('btnMute').disabled = volume.disabled = busy || output?.volumeControl === false;
    seek.disabled = rewind.disabled = forward.disabled = busy || output?.seekable === false;
    render();
  }

  trigger.addEventListener('click', () => {
    stopScan();
    error.textContent = '';
    devices.replaceChildren();
    dialog.showModal();
    render();
    discover();
  });
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { if (!dialog.open) stopScan(); });
  refresh.addEventListener('click', discover);
  disconnect.addEventListener('click', () => transfer());
  back.addEventListener('click', () => transfer());
  window.MobileTVOutput = { update };
})();
