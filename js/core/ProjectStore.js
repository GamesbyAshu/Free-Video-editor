/**
 * ProjectStore.js
 * IndexedDB-backed persistence for the current project.
 *
 * Split into two object stores so autosave stays cheap:
 *  - `meta`  — one record (tracks/clips/aspect ratio/name). Small, JSON-ish,
 *              safe to overwrite on every autosave tick.
 *  - `media` — the actual imported File/Blob per media id. Written once, at
 *              import time (see SaveManager's `media:added` listener),
 *              since re-writing a multi-hundred-MB video blob on every
 *              keystroke would be wasteful.
 *
 * Single-project app (no project browser UI), so `meta` always lives under
 * the fixed key `CURRENT_KEY`.
 */

const DB_NAME = 'reelforge-db';
const DB_VERSION = 1;
const META_STORE = 'meta';
const MEDIA_STORE = 'media';
const CURRENT_KEY = 'current';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE);
      if (!db.objectStoreNames.contains(MEDIA_STORE)) db.createObjectStore(MEDIA_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

/** Persists one media item's raw file. Called once, right after import. */
export async function saveMediaBlob(media) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(MEDIA_STORE, 'readwrite');
    t.objectStore(MEDIA_STORE).put(media.file, media.id);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

/**
 * Persists project structure (tracks/clips/aspect ratio/name) and the
 * media index (metadata only — blobs already live in MEDIA_STORE), then
 * prunes any media blobs no longer referenced by the current media pool
 * (e.g. media removed from the project since the last save).
 */
export async function saveMeta({ name, aspectRatioId, tracks, mediaIndex }) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction([META_STORE, MEDIA_STORE], 'readwrite');
    t.objectStore(META_STORE).put({ name, aspectRatioId, tracks, mediaIndex, updatedAt: Date.now() }, CURRENT_KEY);

    const keepIds = new Set(mediaIndex.map((m) => m.id));
    const mediaStore = t.objectStore(MEDIA_STORE);
    const cursorReq = mediaStore.openCursor();
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor) return;
      if (!keepIds.has(cursor.key)) cursor.delete();
      cursor.continue();
    };

    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

/**
 * Loads the saved project, if any, rebuilding object URLs for each media
 * blob. Returns `null` if nothing was ever saved. Media whose blob is
 * missing (e.g. storage was partially cleared) is silently dropped rather
 * than failing the whole load.
 */
export async function loadProject() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction([META_STORE, MEDIA_STORE], 'readonly');
    const metaReq = t.objectStore(META_STORE).get(CURRENT_KEY);

    const blobsById = new Map();
    const cursorReq = t.objectStore(MEDIA_STORE).openCursor();
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor) return;
      blobsById.set(cursor.key, cursor.value);
      cursor.continue();
    };

    t.oncomplete = () => {
      const meta = metaReq.result;
      if (!meta) {
        resolve(null);
        return;
      }
      const mediaPool = [];
      for (const ref of meta.mediaIndex) {
        const blob = blobsById.get(ref.id);
        if (!blob) continue;
        mediaPool.push({ ...ref, file: blob, url: URL.createObjectURL(blob) });
      }
      resolve({ name: meta.name, aspectRatioId: meta.aspectRatioId, tracks: meta.tracks, mediaPool });
    };
    t.onerror = () => reject(t.error);
  });
}
