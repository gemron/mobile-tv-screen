'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const prefix = '--mobiletv-double-click-ms=';
const interval = Number(process.argv.find(arg => arg.startsWith(prefix))?.slice(prefix.length));
contextBridge.exposeInMainWorld('mobileTVDoubleClickMs', interval);
if (process.platform === 'win32') {
  contextBridge.exposeInMainWorld('mobileTVSetWindowControlsDark', dark => {
    if (typeof dark === 'boolean') ipcRenderer.send('mobiletv:window-controls-theme', dark);
  });
}
if (process.argv.includes('--mobiletv-window-controls=1')) {
  contextBridge.exposeInMainWorld('mobileTVWindowControls', {
    minimize: () => ipcRenderer.send('mobiletv:window-control', 'minimize'),
    toggleMaximize: () => ipcRenderer.send('mobiletv:window-control', 'maximize'),
    close: () => ipcRenderer.send('mobiletv:window-control', 'close'),
    onMaximized: callback => {
      ipcRenderer.on('mobiletv:window-maximized', (_event, maximized) => callback(Boolean(maximized)));
    },
  });
}
if (['win32', 'darwin', 'linux'].includes(process.platform)) {
  contextBridge.exposeInMainWorld('mobileTVChooseMusic', mode => ipcRenderer.invoke('mobiletv:choose-music', mode));
  contextBridge.exposeInMainWorld('mobileTVUpdates', {
    request: action => ipcRenderer.invoke('mobiletv:updates', action),
    onChange: callback => {
      ipcRenderer.on('mobiletv:updates-state', (_event, state) => callback(state));
    },
  });
}
if (process.argv.includes('--mobiletv-mpv=1')) {
  contextBridge.exposeInMainWorld('mobileTVMpv', {
    available: true,
    load: (url, options) => ipcRenderer.invoke('mobiletv:mpv-load', url, options),
    setDetail: enabled => ipcRenderer.invoke('mobiletv:mpv-detail', enabled),
    command: (...args) => ipcRenderer.invoke('mobiletv:mpv-command', args),
    setProperty: (name, value) => ipcRenderer.invoke('mobiletv:mpv-command', ['set_property', name, value]),
    setActive: visible => ipcRenderer.invoke('mobiletv:mpv-active', Boolean(visible)),
    screenshot: () => ipcRenderer.invoke('mobiletv:mpv-screenshot'),
    togglePip: desired => ipcRenderer.invoke('mobiletv:window-pip', desired),
    stop: () => ipcRenderer.invoke('mobiletv:mpv-command', ['stop']),
    onEvent: callback => {
      ipcRenderer.on('mobiletv:mpv-event', (_event, data) => callback(data));
    },
  });
}
