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
    const source = { mirror: 'npm 镜像', npm: 'npm 官方仓库', github: 'GitHub' }[downloadSource];
    const display = {
      unsupported: ['check', '检查更新', '应用内更新适用于桌面发行版。'],
      idle: ['check', '检查更新', ''],
      checking: ['check', '检查中', state.checkSource === 'page' ? '正在通过正式发布页检查更新…' : '正在获取最新版本…'],
      current: ['check', '检查更新', '已是最新正式版。'],
      available: ['download', '下载更新', '发现新版 v' + latestVersion + '，约 ' + Math.ceil(size / 1024 ** 2) + ' MB。'],
      downloading: ['download', (state.progress || 0) + '%', '正在下载 v' + latestVersion + (source ? ' · ' + source : '')],
      extracting: ['download', '解压中…', '校验已通过，正在准备新版。'],
      ready: ['apply', portable ? '启动新版' : '安装更新', 'v' + latestVersion + ' 已下载并通过校验。'],
      applying: ['apply', '准备更新…', '正在验证并等待确认。'],
    };
    const [operation, label, detail] = display[phase];
    section.hidden = false;
    section.dataset.tone = error ? 'error' : busy ? 'busy' : latestVersion ? 'available' : 'normal';
    version.textContent = '当前版本 v' + currentVersion;
    action.dataset.operation = operation;
    action.textContent = error ? { check: '重新检查', download: '重新下载', apply: '重试更新' }[operation] : label;
    action.classList.toggle('btn-primary', Boolean(latestVersion) && !busy);
    action.hidden = phase === 'unsupported';
    action.disabled = busy;
    const message = error || detail;
    if (status.textContent !== message) status.textContent = message;
    status.hidden = !message;
    progress.hidden = phase !== 'downloading';
    if (phase === 'downloading') progress.value = state.progress;
    notes.hidden = (!latestVersion && !error) || busy;
    notes.textContent = error ? '前往发布页下载' : '查看发布说明';
    recheck.hidden = !latestVersion || !error || busy;
  }

  async function request(operation) {
    try {
      const state = await bridge.request(operation);
      if (state) render(state);
    } catch {
      section.hidden = false;
      section.dataset.tone = 'error';
      progress.hidden = true;
      status.textContent = '暂时无法打开软件更新，请重试。';
      status.hidden = false;
      if (!action.dataset.operation) {
        action.dataset.operation = 'status';
        action.textContent = '重试';
      }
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
