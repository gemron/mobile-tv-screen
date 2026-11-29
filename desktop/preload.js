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
if (['win32', 'darwin', 'linux'].includes(process.platform)) {
  contextBridge.exposeInMainWorld('mobileTVUpdates', {
    request: action => ipcRenderer.invoke('mobiletv:updates', action),
    onChange: callback => {
      ipcRenderer.on('mobiletv:updates-state', (_event, state) => callback(state));
    },
  });
}
