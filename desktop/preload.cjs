const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('desktop', Object.freeze({ selectDirectory: () => ipcRenderer.invoke('select-directory'), info: () => ipcRenderer.invoke('desktop-info'), openExternal: url => ipcRenderer.invoke('open-link', url), exportConversation: id => ipcRenderer.invoke('export-conversation', id) }));
