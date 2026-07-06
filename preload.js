const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('motionApp', {
  pickVideoFiles: () => ipcRenderer.invoke('pick-video-files'),
  pickVideoFolder: () => ipcRenderer.invoke('pick-video-folder')
});
