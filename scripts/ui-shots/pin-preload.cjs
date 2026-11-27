// Fixture stand-in for pin-preload: serves the pin state main stores for ui-shots.
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('pin', {
  state: () => ipcRenderer.invoke('ui-shots:pin'),
  onState: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('ui-shots:pin-changed', listener);
    return () => ipcRenderer.removeListener('ui-shots:pin-changed', listener);
  },
  action: action => ipcRenderer.invoke('ui-shots:pin-action', action),
  source: () => ipcRenderer.invoke('ui-shots:pin-source'),
  text: (...args) => ipcRenderer.invoke('ui-shots:pin-update', 'text', ...args),
  fastText: async () => ({ error: null }),
  translateText: async () => ({ error: null }),
  askPreset: async () => ({ error: null }),
  noteText: async () => ({ error: null }),
  setOpacity: value => ipcRenderer.invoke('ui-shots:pin-update', 'opacity', value),
  setZoom: value => ipcRenderer.invoke('ui-shots:pin-update', 'zoom', value),
  setGroup: value => ipcRenderer.invoke('ui-shots:pin-update', 'group', value),
  setBorder: value => ipcRenderer.invoke('ui-shots:pin-update', 'border', value),
  updateText: value => ipcRenderer.invoke('ui-shots:pin-update', 'updateText', value),
  startDrag: () => ipcRenderer.send('ui-shots:pin-drag', 'start'),
  drag: () => ipcRenderer.send('ui-shots:pin-drag', 'move'),
  endDrag: () => ipcRenderer.send('ui-shots:pin-drag', 'end')
});
contextBridge.exposeInMainWorld('pinWorkspace', {
  pinWorkspace: () => ipcRenderer.invoke('shell:pin-workspace'),
  savePinWorkspace: settings => ipcRenderer.invoke('shell:pin-workspace-save', settings),
  createPin: input => ipcRenderer.invoke('shell:pin-create', input),
  pinClipboard: () => ipcRenderer.invoke('shell:pin-clipboard'),
  reopenClosedPin: () => ipcRenderer.invoke('shell:pin-reopen'),
  arrangePins: (mode, groupId) => ipcRenderer.invoke('shell:pins-arrange', mode, groupId),
  actPin: (id, action, groupId) => ipcRenderer.invoke('shell:pin-act', id, action, groupId),
  onChanged: callback => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('pin-workspace:changed', listener);
    return () => ipcRenderer.removeListener('pin-workspace:changed', listener);
  },
  setToolbarHeight: height => ipcRenderer.send('ui-shots:toolbar-height', height),
  dropFiles: (files, text, groupId) =>
    ipcRenderer.invoke('ui-shots:pin-drop', files.map(file => ({ name: file.name, type: file.type, size: file.size })), text, groupId)
});
contextBridge.exposeInMainWorld('screenshot', {
  ready: () => {},
  loadError: () => {},
  onSuspend: () => () => {},
  invalidateOCR: () => {},
  recognize: async request => ({ id: request.id, revision: request.revision, lines: [] }),
  analyze: async () => ({ result: null, error: '当前预览未配置图像服务' }),
  visionLanguage: async () => '简体中文',
  previewFormula: async () => ({ svg: '', error: null }),
  openURL: async () => ({ error: null }),
  exportTable: async () => ({ path: null, error: null }),
  pinFormula: async () => ({ error: null }),
  action: action => ipcRenderer.invoke('ui-shots:pin-action', action),
  saveAnnotationMemory: async () => {},
  export: async () => ({ error: null }),
  copyText: async () => {},
  sendText: async () => ({ error: null }),
  translateText: async () => ({ error: null }),
  askPreset: async () => ({ error: null }),
  noteText: async () => ({ error: null })
});
