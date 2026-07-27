/**
 * preload.js
 * The ONLY bridge between the sandboxed renderer (your existing editor UI)
 * and the privileged main process. Runs in an isolated context
 * (contextIsolation: true) with access to a limited set of Node/Electron
 * APIs, and exposes a small, explicit surface to the page via
 * `contextBridge` — the renderer never gets `require`, `process`, or any
 * other raw Node/Electron object.
 *
 * Each namespace below (window, log, ...) is added incrementally as a
 * phase needs it — project/file/export/media namespaces arrive in later
 * phases. Every renderer -> main call is a specific, named IPC channel;
 * there is no generic "run this for me" passthrough.
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  isElectron: true,
  versions: {
    node: process.versions.node,
    chrome: process.versions.chrome,
    electron: process.versions.electron,
  },
  platform: process.platform,

  // ---- Custom title bar / window chrome (frame:false has no native
  // minimize/maximize/close buttons, so the renderer's own title bar and
  // F11 shortcut drive these) ----
  window: {
    minimize: () => ipcRenderer.send('window:minimize'),
    toggleMaximize: () => ipcRenderer.send('window:toggle-maximize'),
    close: () => ipcRenderer.send('window:close'),
    toggleFullscreen: () => ipcRenderer.send('window:toggle-fullscreen'),
    isMaximized: () => ipcRenderer.invoke('window:is-maximized'),
    /** Fires with `{ isMaximized, isFullScreen }` whenever the window's
     * state changes (including OS-driven changes like Aero Snap that don't
     * go through the buttons above). Returns an unsubscribe function. */
    onStateChange: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on('window:state-changed', listener);
      return () => ipcRenderer.removeListener('window:state-changed', listener);
    },
  },

  // ---- Logging: the sandboxed renderer has no filesystem access, so
  // uncaught errors/rejections are forwarded here to land in the same log
  // file as main-process errors (see src/main/logger.js). ----
  log: (level, ...args) => ipcRenderer.send('log:message', level, args),

  // ---- Project file I/O: native Open/Save As dialogs, reading/writing
  // .project files, and the Recent Projects / auto-restore bookkeeping.
  // See src/main/project.js + src/services/{fileService,projectService}.js. ----
  project: {
    openDialog: () => ipcRenderer.invoke('project:open-dialog'),
    saveDialog: (defaultName) => ipcRenderer.invoke('project:save-dialog', defaultName),
    save: (filePath, data) => ipcRenderer.invoke('project:save', filePath, data),
    load: (filePath) => ipcRenderer.invoke('project:load', filePath),
    getRecents: () => ipcRenderer.invoke('project:get-recents'),
    getAutoRestorePath: () => ipcRenderer.invoke('project:get-auto-restore-path'),
  },

  /**
   * Resolves a renderer-side `File` object (from an <input type=file> pick
   * or a drag-and-drop) to its real absolute path on disk. `File`/`Blob`
   * objects are one of the few types contextBridge can pass through as-is,
   * so the object itself crosses the bridge — no serialization needed.
   * This is the documented, non-deprecated replacement for reading `.path`
   * directly off a File object.
   */
  getPathForFile: (file) => webUtils.getPathForFile(file),

  // ---- Export: bundled FFmpeg transcodes the renderer's recorded
  // intermediate file into the user's chosen format. Fire-and-forget —
  // `start()` returns a jobId immediately; progress/completion arrive via
  // the on*() event subscriptions below. See src/main/export.js +
  // src/services/exportService.js. ----
  export: {
    chooseOutputPath: (format, defaultName) => ipcRenderer.invoke('export:choose-output', { format, defaultName }),
    saveIntermediate: (arrayBuffer) => ipcRenderer.invoke('export:save-intermediate', arrayBuffer),
    discardIntermediate: (tempPath) => ipcRenderer.invoke('export:discard-intermediate', tempPath),
    start: (params) => ipcRenderer.invoke('export:start', params),
    cancel: (jobId) => ipcRenderer.send('export:cancel', jobId),
    showInFolder: (targetPath) => ipcRenderer.send('export:show-in-folder', targetPath),
    onProgress: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on('export:progress', listener);
      return () => ipcRenderer.removeListener('export:progress', listener);
    },
    onDone: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on('export:done', listener);
      return () => ipcRenderer.removeListener('export:done', listener);
    },
    onError: (callback) => {
      const listener = (_event, data) => callback(data);
      ipcRenderer.on('export:error', listener);
      return () => ipcRenderer.removeListener('export:error', listener);
    },
  },
});
