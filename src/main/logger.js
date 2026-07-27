/**
 * logger.js
 * Central logging for the whole app (main process + forwarded renderer
 * messages), backed by electron-log. Writes to a rotating file under the
 * OS user-data folder (e.g. %APPDATA%/ReelForge/logs/main.log on Windows)
 * as well as the console during development.
 */
const { app, ipcMain } = require('electron');
const log = require('electron-log');

log.transports.file.level = 'info';
log.transports.file.maxSize = 5 * 1024 * 1024; // 5MB, then electron-log rotates to .old.log
// A packaged build has no attached terminal for this to be useful, and
// writing to a closed/absent stdout can throw (EPIPE) from inside Node's
// stream internals — outside any try/catch, so it surfaces as a *new*
// uncaughtException and can recurse through crashHandler.js's own logging.
// The file transport (above) is what matters for a shipped app regardless.
log.transports.console.level = app.isPackaged ? false : 'debug';

/** Lets the sandboxed renderer route console-style messages through the
 * same file log (it has no filesystem access of its own). Wired to the
 * `api.log()` bridge exposed in preload.js. */
function registerRendererLogging() {
  ipcMain.on('log:message', (_event, level, args) => {
    const fn = typeof log[level] === 'function' ? log[level] : log.info;
    fn('[renderer]', ...args);
  });
}

module.exports = { log, registerRendererLogging };
