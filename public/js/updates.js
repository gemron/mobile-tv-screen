(() => {
  'use strict';
  const bridge = window.mobileTVUpdates;
  const $ = id => document.getElementById(id);
  const section = $('desktopUpdates');
  if (!bridge || !section) return;

  const action = $('btnUpdateAction');
  const version = $('updateVersion');
  const status = $('updateStatus');
  const progress = $('updateProgress');
  const notes = $('btnUpdateNotes');
  const recheck = $('btnUpdateRecheck');

  function render(state) {
    const { phase, kind, currentVersion, latestVersion, size, error, downloadSource } = state;
    const portable = kind === 'portable';
    const busy = ['checking', 'downloading', 'extracting', 'applying'].includes(phase);
    const source = downloadSource === 'mirror' ? '国内 npm 镜像' : downloadSource === 'github' ? 'GitHub' : '';
    const display = {
      unsupported: ['check', '检查更新', '应用内更新适用于桌面发行版。'],
      idle: ['check', '检查更新', ''],
      checking: ['check', '检查中…', '正在连接 GitHub。'],
      current: ['check', '检查更新', '已是最新正式版。'],
      available: ['download', '下载更新', '发现新版 v' + latestVersion + '，约 ' + Math.ceil(size / 1024 ** 2) + ' MB。'],
      downloading: ['download', '下载中…', '正在' + (source ? '通过 ' + source + ' ' : '') + '下载 v' + latestVersion + '。'],
      extracting: ['download', '解压中…', '校验已通过，正在准备新版。'],
      ready: ['apply', portable ? '启动新版' : '安装更新', 'v' + latestVersion + ' 已下载并通过校验。'],
      applying: ['apply', '准备更新…', '正在验证并等待确认。'],
    };
    const [operation, label, detail] = display[phase];
    section.hidden = false;
    version.textContent = '当前版本 v' + currentVersion;
    action.dataset.operation = operation;
    action.textContent = label;
    action.hidden = phase === 'unsupported';
    action.disabled = busy;
    const message = error || detail;
    if (status.textContent !== message) status.textContent = message;
    status.hidden = !message;
    progress.hidden = phase !== 'downloading';
    if (phase === 'downloading') progress.value = state.progress;
    notes.hidden = !latestVersion || busy;
    recheck.hidden = !latestVersion || !error || busy;
  }

  async function request(operation) {
    try {
      const state = await bridge.request(operation);
      if (state) render(state);
    } catch {
      status.textContent = '暂时无法打开软件更新，请重试。';
      status.hidden = false;
      action.disabled = false;
    }
  }

  bridge.onChange(render);
  $('btnSettings').addEventListener('click', () => request('status'));
  if ($('settingsDialog')?.open) request('status');
  action.addEventListener('click', () => {
    action.disabled = true;
    request(action.dataset.operation);
  });
  notes.addEventListener('click', () => request('notes'));
  recheck.addEventListener('click', () => request('check'));
})();
