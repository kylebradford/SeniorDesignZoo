const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const path = require('path');
const { spawn } = require('child_process');

let backendProcess = null;

function startBackend() {
  const serverPath = path.join(__dirname, 'backend', 'server.py');
  backendProcess = spawn('python', [serverPath], {
    cwd: __dirname,
    env: { ...process.env, MOTION_APP_PORT: '8765' },
    stdio: 'pipe',
    windowsHide: true
  });

  backendProcess.stdout.on('data', (data) => {
    console.log(`[backend] ${data.toString().trim()}`);
  });

  backendProcess.stderr.on('data', (data) => {
    console.error(`[backend] ${data.toString().trim()}`);
  });

  backendProcess.on('exit', (code) => {
    if (code !== 0 && code !== null) {
      console.error(`Backend exited with code ${code}`);
    }
    backendProcess = null;
  });
}

function createWindow() {
  const mainWindow = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 980,
    minHeight: 680,
    title: 'Motion Frequency Analyzer',
    backgroundColor: '#f7f7f2',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(() => {
  startBackend();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  if (backendProcess) {
    backendProcess.kill();
    backendProcess = null;
  }
});

ipcMain.handle('pick-video-files', async () => {
  const result = await dialog.showOpenDialog({
    title: 'Choose video files',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Video files', extensions: ['mp4', 'mov', 'avi', 'mkv', 'wmv', 'm4v', 'webm'] },
      { name: 'All files', extensions: ['*'] }
    ]
  });
  return result.canceled ? [] : result.filePaths;
});

ipcMain.handle('pick-video-folder', async () => {
  const result = await dialog.showOpenDialog({
    title: 'Choose a folder containing videos',
    properties: ['openDirectory']
  });
  return result.canceled ? null : result.filePaths[0];
});
