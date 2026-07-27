/**
 * crashHandler.js
 * Catches failures that would otherwise silently kill the app or leave the
 * user staring at a blank/frozen window, and logs them via logger.js so
 * they're diagnosable after the fact instead of just disappearing.
 */
const { app, dialog } = require('electron');
const { log } = require('./logger');

function installCrashHandlers() {
  process.on('uncaughtException', (err) => {
    log.error('Uncaught exception in main process:', err);
  });

  process.on('unhandledRejection', (reason) => {
    log.error('Unhandled promise rejection in main process:', reason);
  });

  // The renderer's own process (separate from main) crashing or being
  // killed by the OS — e.g. an out-of-memory kill during a heavy export.
  app.on('render-process-gone', (_event, webContents, details) => {
    log.error(`Renderer process gone: reason=${details.reason} exitCode=${details.exitCode}`);
    if (details.reason !== 'clean-exit') {
      dialog.showErrorBox(
        'ReelForge crashed',
        `The editor's display process stopped unexpectedly (${details.reason}). Any unsaved changes since your last save may be lost. Check the log file for details.`
      );
    }
  });

  // GPU/utility helper process crashes (rarer, but same idea).
  app.on('child-process-gone', (_event, details) => {
    log.error(`Child process gone: type=${details.type} reason=${details.reason}`);
  });
}

module.exports = { installCrashHandlers };
