'use strict';

const { app, BrowserWindow, Menu, Tray, nativeImage, dialog, shell, ipcMain } = require('electron');
const { execFileSync, fork, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { releaseTarget } = require('./release-target');

function doubleClickInterval() {
  if (process.platform === 'win32') {
    try {
      const reg = path.join(process.env.SystemRoot, 'System32', 'reg.exe');
      const result = execFileSync(reg, ['query', 'HKCU\\Control Panel\\Mouse', '/v', 'DoubleClickSpeed'], { encoding: 'utf8', windowsHide: true, timeout: 1000 });
      const ms = Number(result.match(/DoubleClickSpeed\s+REG_SZ\s+(\d+)/i)?.[1]);
      if (ms > 0 && ms <= 5000) return ms;
    } catch { /* Use the default if the preference is unavailable. */ }
  }
  return 500;
}

const args = process.argv.slice(1);
const port = Number(args.includes('--port') ? args[args.indexOf('--port') + 1] : process.env.PORT || 8080);
if (!Number.isInteger(port) || port < 1 || port > 65535) app.exit(2);
else launch();

function launch() {
  const origin = 'http://127.0.0.1:' + port;
  const data = path.resolve(process.env.MOBILETV_DATA_DIR || path.join(process.env.LOCALAPPDATA || app.getPath('appData'), 'MobileTV', 'data'));
  const useWindowControls = process.platform === 'win32';
  const target = releaseTarget();
  const install = useWindowControls ? path.dirname(process.execPath) : process.resourcesPath;
  const root = app.isPackaged ? path.join(install, 'app') : path.join(__dirname, '..');
  const logs = path.join(data, 'logs');
  app.setName('MobileTV');
  app.setPath('userData', path.join(data, 'electron', String(port)));
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  const quit = args.includes('--quit');
  let show = !args.includes('--no-window');
  if (!app.requestSingleInstanceLock({ quit, show })) { app.exit(0); return; }
  if (quit) { app.exit(1); return; }

  let win, tray, receiver, ready = false, closing = false;
  let updater, nextExecutable;
  const icon = nativeImage.createFromPath(path.join(root, 'desktop', 'icon.png'));

  function isWindowRequest(event) {
    return win && event.sender === win.webContents && event.senderFrame &&
      event.senderFrame === win.webContents.mainFrame && event.senderFrame.url.split('#')[0] === origin + '/';
  }

  if (useWindowControls) {
    ipcMain.on('mobiletv:window-controls-theme', (event, dark) => {
      if (typeof dark !== 'boolean' || !isWindowRequest(event)) return;
      win.setTitleBarOverlay({ symbolColor: dark ? '#edf6ff' : '#0c213c' });
    });
  }
  if (target) {
    ipcMain.handle('mobiletv:updates', (event, action) => {
      if (closing || !isWindowRequest(event) || !['status', 'check', 'download', 'apply', 'notes'].includes(action)) return;
      if (!updater) {
        const { createUpdater, isInstalled } = require('./updates');
        updater = createUpdater({
          currentVersion: app.getVersion(),
          kind: app.isPackaged ? (useWindowControls && isInstalled(install) ? 'installed' : 'portable') : null,
          target,
          directory: path.join(data, 'updates'),
          onChange: state => {
            if (win && !win.webContents.isDestroyed()) win.webContents.send('mobiletv:updates-state', state);
          },
        });
      }
      if (action === 'status') return updater.status();
      if (action === 'notes') {
        const url = updater.getNotesUrl();
        if (url) return shell.openExternal(url);
        return;
      }
      return updater.perform(action, applyUpdate);
    });
    app.on('quit', () => {
      if (!nextExecutable) return;
      app.releaseSingleInstanceLock();
      try {
        const next = spawn(nextExecutable, ['--port', String(port)], {
          cwd: path.dirname(nextExecutable), env: { ...process.env, MOBILETV_DATA_DIR: data },
          detached: true, stdio: 'ignore', windowsHide: true,
        });
        next.on('error', () => {});
        if (!next.pid) throw new Error('新版启动失败');
        next.unref();
      } catch {
        shell.showItemInFolder(nextExecutable);
        dialog.showErrorBox('新版启动失败', '请在已打开的文件夹中运行 MobileTV。');
      }
    });
  }

  async function applyUpdate(executable, version) {
    if (!win) return false;
    const portable = updater.status().kind === 'portable';
    const message = portable ? '启动 MobileTV v' + version + '？' : '安装 MobileTV v' + version + '？';
    const detail = portable
      ? '当前播放和投屏会结束。新版沿用现有设置，并保存在\n' + path.dirname(executable)
      : '当前播放和投屏会结束。请按安装向导完成升级，现有设置会保留。';
    const { response } = await dialog.showMessageBox(win, {
      type: 'question', title: 'MobileTV 软件更新', message, detail,
      buttons: ['取消', portable ? '启动新版' : '打开安装程序'], defaultId: 0, cancelId: 0, noLink: true,
    });
    if (response !== 1 || closing) return false;
    if (portable) nextExecutable = executable;
    else if (await shell.openPath(executable)) throw new Error('安装程序启动失败');
    app.quit();
    return true;
  }

  function openWindow() {
    show = true;
    if (!ready || closing) return;
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show(); win.focus();
      return;
    }
    win = new BrowserWindow({
      title: 'MobileTV', icon, width: 1280, height: 820, show: false,
      ...(useWindowControls ? {
        titleBarStyle: 'hidden',
        titleBarOverlay: { color: '#00000000', symbolColor: '#0c213c', height: 52 },
      } : {}),
      webPreferences: {
        sandbox: true, contextIsolation: true, nodeIntegration: false,
        preload: path.join(root, 'desktop', 'preload.js'),
        additionalArguments: ['--mobiletv-double-click-ms=' + doubleClickInterval()],
      },
    });
    const window = win;
    window.removeMenu();
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const restrictNavigation = (event, destination) => {
      if (destination.split('#')[0] !== origin + '/') event.preventDefault();
    };
    window.webContents.on('will-navigate', restrictNavigation);
    window.webContents.on('will-redirect', restrictNavigation);
    window.webContents.session.setPermissionRequestHandler((contents, permission, callback) => {
      callback(contents === win?.webContents && contents.getURL().split('#')[0] === origin + '/' &&
        ['fullscreen', 'clipboard-sanitized-write'].includes(permission));
    });
    window.once('ready-to-show', () => window.show());
    window.on('closed', () => { win = null; });
    window.loadURL(origin + '/').catch(error => { if (!closing && !window.isDestroyed()) fail(error); });
  }

  function fail(error) {
    if (closing) return;
    console.error(error);
    if (!args.includes('--self-test')) dialog.showErrorBox('MobileTV 启动失败', error.message);
    app.quit();
  }

  async function start() {
    fs.mkdirSync(logs, { recursive: true });
    const status = await fetch(origin + '/api/status', { redirect: 'error', signal: AbortSignal.timeout(1500) })
      .then(response => response.ok ? response.json() : null).catch(() => null);
    if (closing) return;
    if (!(status?.identity?.deviceName && status?.tvUrl && status?.state)) {
      const fd = fs.openSync(path.join(logs, 'receiver-' + Date.now() + '.log'), 'a');
      const runtime = useWindowControls ? 'node.exe' : 'node';
      const mediaPaths = useWindowControls && app.isPackaged ? [path.join(install, 'tools')] : [];
      // A Finder launch does not normally inherit a Homebrew shell's PATH.
      if (process.platform === 'darwin') mediaPaths.push(
        process.arch === 'arm64' ? '/opt/homebrew/bin' : '/usr/local/bin',
        process.arch === 'arm64' ? '/usr/local/bin' : '/opt/homebrew/bin',
      );
      try {
        receiver = fork(path.join(root, 'desktop', 'receiver.js'), [], {
          execPath: app.isPackaged ? path.join(install, 'runtime', runtime) : process.env.npm_node_execpath || 'node',
          cwd: root, execArgv: [], windowsHide: true, stdio: ['ignore', fd, fd, 'ipc'],
          env: { ...process.env, PORT: String(port), MOBILETV_DATA_DIR: data,
            PATH: [...mediaPaths, process.env.PATH].filter(Boolean).join(path.delimiter) },
        });
      } finally { fs.closeSync(fd); }
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('接收服务启动超时。运行日志位于 ' + logs)), 30000);
        receiver.once('message', message => { clearTimeout(timer); if (message === 'ready') resolve(); else reject(new Error('接收服务未就绪')); });
        receiver.once('error', error => { clearTimeout(timer); reject(error); });
        receiver.once('exit', () => {
          receiver = null;
          clearTimeout(timer);
          if (closing) { app.quit(); return; }
          const error = new Error('接收服务已退出。请查看 ' + logs);
          if (ready) fail(error); else reject(error);
        });
      });
    }
    if (closing) return;
    tray = new Tray(icon.resize({ width: 24, height: 24 }));
    tray.setToolTip('MobileTV · 接收服务已就绪');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开接收界面', click: openWindow },
      { label: '查看运行日志', click: () => shell.openPath(logs) },
      { type: 'separator' }, { label: '退出 MobileTV', click: () => app.quit() },
    ]));
    tray.on('double-click', openWindow);
    ready = true;
    if (show) openWindow();
  }

  app.on('second-instance', (_event, _argv, _cwd, request) => {
    if (request.quit) app.quit();
    else if (request.show) openWindow();
  });
  if (process.platform === 'darwin') app.on('activate', openWindow);
  app.on('window-all-closed', () => { /* The tray keeps receiving casts. */ });
  app.on('before-quit', event => {
    closing = true;
    if (receiver) {
      event.preventDefault();
      if (receiver.connected) receiver.disconnect();
    }
  });
  app.whenReady().then(start).catch(fail);
}
