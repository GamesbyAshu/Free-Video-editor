/**
 * crashReporter.js
 * The renderer runs sandboxed with no filesystem access, so uncaught
 * errors here would otherwise only ever show up in devtools (invisible in
 * a packaged build). Forwards them to the main process's log file via the
 * window.api.log bridge (see src/preload/preload.js, src/main/logger.js).
 */
window.addEventListener('error', (event) => {
  window.api?.log?.('error', `Uncaught error: ${event.message}`, `at ${event.filename}:${event.lineno}:${event.colno}`);
});

window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason;
  const detail = reason?.stack || reason?.message || String(reason);
  window.api?.log?.('error', 'Unhandled promise rejection:', detail);
});
