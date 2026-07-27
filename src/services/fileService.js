/**
 * fileService.js
 * Low-level file system + native dialog operations for `.project` files and
 * the media copied alongside them. No app-level state (recents, last-opened
 * path) lives here — that's projectService.js's job. This module only knows
 * how to talk to disk and to the OS's native dialogs.
 *
 * A project's media lives in a sibling folder next to its `.project` file:
 *   MyVideo.project
 *   MyVideo.project_media/
 *     media_1_ab12cd_clip.mp4
 *     media_2_ef34gh_song.mp3
 * This keeps the whole project self-contained and movable as one unit (copy
 * both, or zip the parent folder) without needing a heavier project-folder
 * format for what's still fundamentally a single JSON document.
 */
const { dialog } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');

const PROJECT_FILTERS = [{ name: 'ReelForge Project', extensions: ['project'] }];

async function chooseOpenProjectPath(parentWindow) {
  const { canceled, filePaths } = await dialog.showOpenDialog(parentWindow, {
    title: 'Open Project',
    filters: PROJECT_FILTERS,
    properties: ['openFile'],
  });
  return canceled ? null : filePaths[0];
}

async function chooseSaveProjectPath(parentWindow, defaultName = 'Untitled Project') {
  const { canceled, filePath } = await dialog.showSaveDialog(parentWindow, {
    title: 'Save Project As',
    defaultPath: `${defaultName}.project`,
    filters: PROJECT_FILTERS,
  });
  return canceled ? null : filePath;
}

function mediaDirFor(projectFilePath) {
  const dir = path.dirname(projectFilePath);
  const base = path.basename(projectFilePath, path.extname(projectFilePath));
  return path.join(dir, `${base}.project_media`);
}

async function readProjectFile(filePath) {
  const raw = await fs.readFile(filePath, 'utf-8');
  return JSON.parse(raw);
}

async function writeProjectFile(filePath, data) {
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf-8');
}

/**
 * Copies a source media file into the project's media folder (creating it
 * if needed) and returns the stored file's name (relative to that folder —
 * `.project` files store this rather than an absolute path, so the project
 * keeps working if the whole folder is moved or copied elsewhere).
 * Skips the actual copy if a same-named file of the same size is already
 * there, so re-saving an already-imported clip is a cheap no-op.
 */
async function copyMediaIntoProject(projectFilePath, sourcePath, mediaId) {
  const dir = mediaDirFor(projectFilePath);
  await fs.mkdir(dir, { recursive: true });

  const ext = path.extname(sourcePath);
  const safeBase = path.basename(sourcePath, ext).replace(/[^a-z0-9_-]/gi, '_');
  const fileName = `${mediaId}_${safeBase}${ext}`;
  const destPath = path.join(dir, fileName);

  const srcStat = await fs.stat(sourcePath);
  const destStat = await fs.stat(destPath).catch(() => null);
  if (!destStat || destStat.size !== srcStat.size) {
    await fs.copyFile(sourcePath, destPath);
  }

  return fileName;
}

function resolveMediaPath(projectFilePath, fileName) {
  return path.join(mediaDirFor(projectFilePath), fileName);
}

/** Deletes media files in the project's media folder that aren't referenced
 * by the just-saved project anymore (e.g. removed from the media pool). */
async function pruneUnusedMedia(projectFilePath, keepFileNames) {
  const dir = mediaDirFor(projectFilePath);
  let entries;
  try {
    entries = await fs.readdir(dir);
  } catch {
    return; // media folder doesn't exist yet — nothing to prune
  }
  const keep = new Set(keepFileNames);
  await Promise.all(
    entries.filter((f) => !keep.has(f)).map((f) => fs.unlink(path.join(dir, f)).catch(() => {}))
  );
}

module.exports = {
  chooseOpenProjectPath,
  chooseSaveProjectPath,
  mediaDirFor,
  readProjectFile,
  writeProjectFile,
  copyMediaIntoProject,
  resolveMediaPath,
  pruneUnusedMedia,
};
