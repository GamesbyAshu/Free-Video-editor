/**
 * ProjectStore.js
 * Renderer-side gateway to the desktop project file system, backed by
 * window.api.project.* (see src/preload/preload.js, src/main/project.js,
 * src/services/{fileService,projectService}.js). No file bytes ever cross
 * the renderer/main boundary here beyond the small `.project` JSON document
 * itself — imported media is copied on disk main-process-side, identified
 * only by id/path strings.
 */

/** Opens the native "Open Project" dialog. Resolves to a chosen path, or
 * null if the user cancelled. */
export function chooseOpenPath() {
  return window.api.project.openDialog();
}

/** Opens the native "Save Project As" dialog, pre-filled with `defaultName`.
 * Resolves to a chosen path, or null if the user cancelled. */
export function chooseSaveAsPath(defaultName) {
  return window.api.project.saveDialog(defaultName);
}

/** Recent Projects list — `{ path, name, lastOpened }[]`, most recent first,
 * already pruned of files that no longer exist on disk. */
export function getRecents() {
  return window.api.project.getRecents();
}

/** The last-saved/opened project's path, for auto-restore on launch — or
 * null if there isn't one (first run, or that file is gone). */
export function getAutoRestorePath() {
  return window.api.project.getAutoRestorePath();
}

/**
 * Saves the current project to `filePath`. `mediaIndex` entries carrying a
 * `sourcePath` get copied into the project's media folder by the main
 * process; the returned array reflects what's now actually on disk (each
 * entry has a `fileName`, no `sourcePath`) — the caller uses this to update
 * its in-memory media pool so future saves don't re-copy the same file.
 */
export function saveProjectToPath(filePath, { name, aspectRatioId, tracks, mediaIndex }) {
  return window.api.project.save(filePath, { name, aspectRatioId, tracks, mediaIndex });
}

/**
 * Converts a native filesystem path to a `file://` URL usable as a
 * <video>/<img>/<audio> `src`. Hand-rolled because the sandboxed renderer
 * has no access to Node's `url.pathToFileURL` — mirrors its behavior for
 * the paths this app actually produces (Windows and POSIX absolute paths).
 */
function toFileUrl(absolutePath) {
  const normalized = absolutePath.replace(/\\/g, '/');
  const withLeadingSlash = normalized.startsWith('/') ? normalized : `/${normalized}`;
  // encodeURI leaves `#`/`?` alone (they're reserved delimiters), but a
  // literal `#` or `?` in a filename would otherwise be misread as a URL
  // fragment/query — escape those two explicitly on top of it.
  return `file://${encodeURI(withLeadingSlash).replace(/#/g, '%23').replace(/\?/g, '%3F')}`;
}

/**
 * Loads a `.project` file and reshapes it into ProjectModel.loadState()'s
 * expected `{ tracks, mediaPool }` input, deriving a playable `url` for
 * each media item from its resolved absolute path.
 */
export async function loadProjectFromPath(filePath) {
  const data = await window.api.project.load(filePath);

  const mediaPool = (data.mediaIndex || []).map((m) => ({
    id: m.id,
    name: m.name,
    kind: m.kind,
    duration: m.duration,
    width: m.width,
    height: m.height,
    peaks: m.peaks,
    fileName: m.fileName || null,
    sourcePath: null, // original import source is irrelevant once restored from disk
    file: null, // no live File/Blob across an app restart — playback uses `url` below
    url: m.absolutePath ? toFileUrl(m.absolutePath) : null,
  }));

  return {
    name: data.name,
    aspectRatioId: data.aspectRatioId,
    tracks: data.tracks,
    mediaPool,
  };
}
