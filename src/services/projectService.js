/**
 * projectService.js
 * App-level project orchestration: the Recent Projects list, the
 * auto-restore-last-project pointer, and the save/load flows that combine
 * fileService's raw disk operations with that bookkeeping. This is the
 * module src/main/project.js's IPC handlers delegate to.
 */
const { app } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const fileService = require('./fileService');
const { log } = require('../main/logger');

const STORE_PATH = path.join(app.getPath('userData'), 'project-store.json');
const MAX_RECENTS = 10;
const FORMAT_VERSION = 1;

async function readStore() {
  try {
    const raw = await fs.readFile(STORE_PATH, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return { recents: [], lastProjectPath: null };
  }
}

async function writeStore(store) {
  await fs.writeFile(STORE_PATH, JSON.stringify(store, null, 2), 'utf-8');
}

async function touchRecent(filePath, name) {
  const store = await readStore();
  const withoutThis = store.recents.filter((r) => r.path !== filePath);
  withoutThis.unshift({ path: filePath, name: name || 'Untitled Project', lastOpened: Date.now() });
  store.recents = withoutThis.slice(0, MAX_RECENTS);
  store.lastProjectPath = filePath;
  await writeStore(store);
}

/** Recent projects, pruned of any entry whose file no longer exists on disk
 * so the flyout never shows a dead link. */
async function getRecents() {
  const store = await readStore();
  const existing = [];
  for (const r of store.recents) {
    try {
      await fs.access(r.path);
      existing.push(r);
    } catch {
      // File moved/deleted since it was last opened — drop it silently.
    }
  }
  if (existing.length !== store.recents.length) {
    store.recents = existing;
    await writeStore(store);
  }
  return existing;
}

/** The last project path, for auto-restore on launch — null if there isn't
 * one yet, or the file it pointed to is gone. */
async function getAutoRestorePath() {
  const store = await readStore();
  if (!store.lastProjectPath) return null;
  try {
    await fs.access(store.lastProjectPath);
    return store.lastProjectPath;
  } catch {
    return null;
  }
}

/**
 * Persists a serialized project to `filePath`. Any mediaIndex entry carrying
 * a `sourcePath` (freshly imported, not yet copied in) gets copied into the
 * project's media folder; entries that already have a `fileName` (from a
 * previous save) are left alone. Returns the resolved mediaIndex (each entry
 * now has a `fileName`, no `sourcePath`) so the renderer can update its
 * in-memory media pool to match what's now on disk.
 */
async function saveProject(filePath, { name, aspectRatioId, tracks, mediaIndex }) {
  const resolvedMediaIndex = [];
  for (const media of mediaIndex) {
    let fileName = media.fileName;
    if (!fileName && media.sourcePath) {
      fileName = await fileService.copyMediaIntoProject(filePath, media.sourcePath, media.id);
    }
    const { sourcePath, ...rest } = media;
    resolvedMediaIndex.push({ ...rest, fileName: fileName || null });
  }

  const data = {
    formatVersion: FORMAT_VERSION,
    name,
    aspectRatioId,
    tracks,
    mediaIndex: resolvedMediaIndex,
    updatedAt: Date.now(),
  };

  await fileService.writeProjectFile(filePath, data);
  await fileService.pruneUnusedMedia(filePath, resolvedMediaIndex.map((m) => m.fileName).filter(Boolean));
  await touchRecent(filePath, name);

  log.info(`Project saved: ${filePath} (${resolvedMediaIndex.length} media item(s))`);
  return resolvedMediaIndex;
}

/** Loads a `.project` file, resolving each media entry's `fileName` to an
 * absolute path on disk (the renderer turns that into a file:// URL — see
 * ProjectStore.js). */
async function loadProject(filePath) {
  const data = await fileService.readProjectFile(filePath);
  const mediaIndex = (data.mediaIndex || []).map((m) => ({
    ...m,
    absolutePath: m.fileName ? fileService.resolveMediaPath(filePath, m.fileName) : null,
  }));
  await touchRecent(filePath, data.name);

  log.info(`Project loaded: ${filePath} (${mediaIndex.length} media item(s))`);
  return { ...data, mediaIndex };
}

module.exports = { getRecents, getAutoRestorePath, saveProject, loadProject };
