/**
 * export.js
 * IPC surface for exporting the rendered project. Native Save/folder
 * dialogs and temp-file handling live here; the actual FFmpeg work is
 * services/exportService.js. Export is fire-and-forget from the renderer's
 * perspective: `export:start` returns a jobId immediately, and progress/
 * completion arrive later as `export:progress` / `export:done` /
 * `export:error` events — a single invoke/response can't stream progress.
 */
const { ipcMain, BrowserWindow, dialog, shell } = require('electron');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const exportService = require('../services/exportService');
const { log } = require('./logger');

const FORMAT_EXTENSIONS = { mp4: 'mp4', mov: 'mov', avi: 'avi', webm: 'webm', gif: 'gif' };

async function cleanupTemp(tempPath) {
  if (!tempPath) return;
  await fs.unlink(tempPath).catch(() => {});
}

function registerExportIpc() {
  ipcMain.handle('export:choose-output', async (event, { format, defaultName }) => {
    const win = BrowserWindow.fromWebContents(event.sender);

    if (format === 'image-sequence') {
      const { canceled, filePaths } = await dialog.showOpenDialog(win, {
        title: 'Choose a Folder for the Image Sequence',
        properties: ['openDirectory', 'createDirectory'],
      });
      return canceled ? null : filePaths[0];
    }

    const ext = FORMAT_EXTENSIONS[format] || format;
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Export Video',
      defaultPath: `${defaultName}.${ext}`,
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    });
    return canceled ? null : filePath;
  });

  // The renderer's canvas+MediaRecorder capture produces a Blob; it arrives
  // here as a plain ArrayBuffer (structured-clonable, unlike Blob across
  // every Electron version) and is written to a temp file that ffmpeg can
  // actually open as `-i`.
  ipcMain.handle('export:save-intermediate', async (_event, arrayBuffer) => {
    const tempPath = path.join(os.tmpdir(), `reelforge-export-${crypto.randomUUID()}.webm`);
    await fs.writeFile(tempPath, Buffer.from(arrayBuffer));
    return tempPath;
  });

  // If the user cancels the output-location dialog after the intermediate
  // file was already written, there's no export job to clean it up.
  ipcMain.handle('export:discard-intermediate', (_event, tempPath) => cleanupTemp(tempPath));

  ipcMain.handle('export:start', (event, params) => {
    const jobId = crypto.randomUUID();
    const win = BrowserWindow.fromWebContents(event.sender);

    exportService.runExport({ jobId, ...params }, (frac, elapsed, total) => {
      if (!win.isDestroyed()) win.webContents.send('export:progress', { jobId, frac, elapsed, total });
    })
      .then(() => {
        if (!win.isDestroyed()) win.webContents.send('export:done', { jobId, outputPath: params.outputPath });
        cleanupTemp(params.tempInputPath);
      })
      .catch((err) => {
        if (err.message !== 'cancelled') log.error(`Export ${jobId} failed:`, err);
        if (!win.isDestroyed()) win.webContents.send('export:error', { jobId, message: err.message });
        cleanupTemp(params.tempInputPath);
      });

    return jobId;
  });

  ipcMain.on('export:cancel', (_event, jobId) => {
    exportService.cancelExport(jobId);
  });

  ipcMain.on('export:show-in-folder', (_event, targetPath) => {
    shell.showItemInFolder(targetPath);
  });
}

module.exports = { registerExportIpc };
