/**
 * windowControls.js
 * IPC handlers backing the renderer's custom title bar (frame:false means
 * Windows draws no native minimize/maximize/close buttons — the renderer's
 * own title-bar buttons call these instead) and the fullscreen toggle used
 * by the F11 shortcut.
 *
 * Handlers resolve the target BrowserWindow from `event.sender` rather than
 * closing over a specific window instance, so this only needs to be
 * registered once for the whole app's lifetime even though the main window
 * can in principle be recreated (see main.js's `activate` handler).
 */
const { ipcMain, BrowserWindow } = require('electron');

function registerWindowControls() {
  ipcMain.on('window:minimize', (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });

  ipcMain.on('window:toggle-maximize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });

  ipcMain.on('window:close', (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close();
  });

  ipcMain.on('window:toggle-fullscreen', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) win.setFullScreen(!win.isFullScreen());
  });

  ipcMain.handle('window:is-maximized', (event) => {
    return BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false;
  });
}

/** Pushes maximize/fullscreen state changes to the renderer so the title
 * bar can swap its maximize/restore icon reactively (e.g. after a
 * double-click on the title bar, or Aero Snap — actions that don't go
 * through the IPC handlers above). */
function watchWindowState(win) {
  const sendState = () => {
    if (win.isDestroyed()) return;
    win.webContents.send('window:state-changed', {
      isMaximized: win.isMaximized(),
      isFullScreen: win.isFullScreen(),
    });
  };
  ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen'].forEach((evt) => win.on(evt, sendState));
}

module.exports = { registerWindowControls, watchWindowState };
