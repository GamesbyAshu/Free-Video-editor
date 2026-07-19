/**
 * preload.js
 * The ONLY bridge between the sandboxed renderer (your existing editor UI)
 * and the privileged main process. Runs in an isolated context
 * (contextIsolation: true) with access to a limited set of Node/Electron
 * APIs, and exposes a small, explicit surface to the page via
 * `contextBridge` — the renderer never gets `require`, `process`, or any
 * other raw Node/Electron object.
 *
 * Phase 1 exposes only read-only environment info so the renderer can
 * detect it's running inside Electron (vs. a plain browser tab) without
 * changing any existing behavior. File/project/export/media APIs are added
 * here incrementally in later phases, each as its own namespaced object —
 * never as a generic "run this for me" passthrough.
 */
const { contextBridge } = require('electron');

// `process` here is the preload script's own Node process object (a Node/
// Electron global available in this privileged context) — NOT exposed to
// the renderer directly, only these three read-only version strings are.
contextBridge.exposeInMainWorld('api', {
  isElectron: true,
  versions: {
    node: process.versions.node,
    chrome: process.versions.chrome,
    electron: process.versions.electron,
  },
  platform: process.platform,
});
