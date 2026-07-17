const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

let backendProcess = null;
let cleanupBeforeQuitComplete = false;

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

function requestBackendCleanup() {
  return new Promise((resolve) => {
    const request = http.request(
      {
        hostname: '127.0.0.1',
        port: 8765,
        path: '/session-data',
        method: 'DELETE',
        timeout: 1000
      },
      (response) => {
        response.resume();
        response.on('end', resolve);
      }
    );

    request.on('timeout', () => {
      request.destroy();
      resolve();
    });
    request.on('error', resolve);
    request.end();
  });
}

function removeDataDirectory() {
  const dataPath = path.join(__dirname, 'data');
  try {
    fs.rmSync(dataPath, { recursive: true, force: true });
  } catch (error) {
    console.error(`Unable to remove app data directory: ${error.message}`);
  }
}

function stopBackend() {
  return new Promise((resolve) => {
    if (!backendProcess) {
      resolve();
      return;
    }

    const processToStop = backendProcess;
    backendProcess = null;
    const fallback = setTimeout(resolve, 1200);
    processToStop.once('exit', () => {
      clearTimeout(fallback);
      resolve();
    });
    processToStop.kill();
  });
}

async function cleanupAndQuit() {
  await requestBackendCleanup();
  await stopBackend();
  removeDataDirectory();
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

app.on('before-quit', (event) => {
  if (cleanupBeforeQuitComplete) {
    return;
  }

  event.preventDefault();
  cleanupBeforeQuitComplete = true;
  cleanupAndQuit().finally(() => app.quit());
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
