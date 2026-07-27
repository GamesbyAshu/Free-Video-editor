/**
 * main.js
 * Electron main-process entry point. Owns app lifecycle: single-instance
 * lock, splash screen, main window creation, and default-menu removal.
 *
 * IPC-backed services (project file I/O, media import, FFmpeg export,
 * recent files, etc.) are added in later phases as separate modules under
 * /src/services and wired up here — this file intentionally stays a thin
 * bootstrapper.
 */
const { app, BrowserWindow } = require('electron');
const { createMainWindow, createSplashWindow } = require('./window');
const { installCrashHandlers } = require('./crashHandler');
const { registerWindowControls, watchWindowState } = require('./windowControls');
const { log, registerRendererLogging } = require('./logger');
const { disableDefaultMenu } = require('./menu');
const { registerProjectIpc } = require('./project');
const { registerExportIpc } = require('./export');

// Only one instance of the editor at a time — a second launch (e.g. via a
// "open with" file association added in a later phase) focuses the existing
// window instead of opening a conflicting second copy of the same project DB.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  let mainWindow = null;

  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
    installCrashHandlers();
    registerWindowControls();
    registerRendererLogging();
    registerProjectIpc();
    registerExportIpc();
    log.info(`ReelForge starting — version ${app.getVersion()}, electron ${process.versions.electron}`);

    // No default menu (File/Edit/View/...) — this app's toolbar is the UI.
    disableDefaultMenu();

    const splash = createSplashWindow();

    mainWindow = createMainWindow();
    watchWindowState(mainWindow);
    mainWindow.once('ready-to-show', () => {
      splash.close();
      mainWindow.show();
    });

    app.on('activate', () => {
      // macOS convention: clicking the dock icon with no windows open
      // should recreate one. Harmless no-op on Windows/Linux.
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createMainWindow();
        watchWindowState(mainWindow);
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
