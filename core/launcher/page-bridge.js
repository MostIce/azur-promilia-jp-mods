'use strict';
// The only calls the launcher page (mods-window.js) can make into the mods. Runs sandboxed next
// to the launcher's own preload script and exposes nothing else.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lukMods', {
  getStatus: () => ipcRenderer.invoke('lukmods:get-status'),
  applySettings: (changes) => ipcRenderer.invoke('lukmods:apply-settings', changes),
  checkUpdates: () => ipcRenderer.invoke('lukmods:check-updates'),
  applyUpdates: () => ipcRenderer.invoke('lukmods:apply-updates'),
  setAutoUpdate: (on) => ipcRenderer.invoke('lukmods:set-auto-update', on),
  setCloseLauncherAfterStart: (on) => ipcRenderer.invoke('lukmods:set-close-launcher-after-start', on),
  restart: () => ipcRenderer.invoke('lukmods:restart'),
  openFolder: () => ipcRenderer.invoke('lukmods:open-folder'),
  openLink: (name) => ipcRenderer.invoke('lukmods:open-link', name),
  revertAll: () => ipcRenderer.invoke('lukmods:revert-all'),
  // a function of a mod's `calls` export (its own setting UI, e.g. the Reskinner's lists and models)
  modCall: (modId, name, ...args) => ipcRenderer.invoke('lukmods:mod-call', modId, name, ...args),
  onStatus: (fn) => {
    ipcRenderer.on('lukmods:status', (_e, s) => fn(s));
  },
});
