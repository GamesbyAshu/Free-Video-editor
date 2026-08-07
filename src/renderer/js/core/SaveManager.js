/**
 * SaveManager.js
 * Wires the toolbar's New/Open/Save/Save As/Recent Projects controls and the
 * "Saved" status indicator to the desktop `.project` file system
 * (ProjectStore.js): auto-restores the last-opened project on boot, then
 * autosaves (debounced) on every model change once the project has a file
 * path, plus immediate manual Save/Save As.
 *
 * A project with no path yet (a brand-new, never-saved project) can't
 * autosave — there's nowhere on disk to write to — so autosave is a no-op
 * until the first explicit Save, which behaves like Save As. This mirrors
 * how any file-based desktop app (VSCode, Photoshop, Premiere) handles an
 * untitled document.
 */
import { qs, qsa, escapeHtml } from '../utils/dom.js';
import { eventBus } from './EventBus.js';
import { stateStore } from './StateStore.js';
import { projectModel } from './ProjectModel.js';
import { chooseOpenPath, chooseSaveAsPath, getRecents, getAutoRestorePath, saveProjectToPath, loadProjectFromPath } from './ProjectStore.js';

const AUTOSAVE_DELAY_MS = 1200;
const DISCARD_CONFIRM_MSG = "Open a different project? Any unsaved changes to the current one will be lost.";

const saveBtn = qs('#btn-save');
const saveAsBtn = qs('#btn-save-as');
const openBtn = qs('#btn-open-project');
const newProjectBtn = qs('#btn-new-project');
const recentBtn = qs('#btn-recent-projects');
const recentFlyout = qs('#recent-projects-flyout');
const saveStatusEl = qs('#save-status');
const projectNameInput = qs('.project-name');

const ICONS = {
  saved: '<svg viewBox="0 0 24 24" width="14" height="14"><path d="m5 13 4 4L19 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  pending: '<svg viewBox="0 0 24 24" width="14" height="14"><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
  saving: '<svg class="save-status__spinner" viewBox="0 0 24 24" width="14" height="14"><path d="M12 3a9 9 0 1 0 9 9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
};
const LABELS = { saved: 'Saved', pending: 'Unsaved changes', saving: 'Saving…' };

// The current project's file path — null until the first Save/Save As (or
// until one is restored/opened). Deliberately module-local, like the
// autosave timer below: this is pure UI/session state, not editing data.
let currentProjectPath = null;
let autosaveTimer = null;
let saveInFlight = null;
let dirtyDuringSave = false;

/** Updates the current project path and mirrors it to stateStore, where
 * desktop/titlebar.js picks it up to show the save location in the title bar. */
function setCurrentProjectPath(path) {
  currentProjectPath = path;
  stateStore.set({ currentProjectPath: path });
}

function setStatus(state) {
  if (!saveStatusEl) return;
  saveStatusEl.classList.toggle('save-status--pending', state === 'pending');
  saveStatusEl.classList.toggle('save-status--saving', state === 'saving');
  saveStatusEl.innerHTML = `${ICONS[state]} ${LABELS[state]}`;
}

function currentProjectName() {
  return (projectNameInput?.value || '').trim() || 'Untitled Project';
}

/** Writes the current in-memory project to `currentProjectPath`. No-ops
 * (leaving the "Unsaved changes" indicator up) if there isn't one yet. */
async function saveNow() {
  if (!currentProjectPath) {
    setStatus('pending');
    return;
  }
  if (saveInFlight) {
    dirtyDuringSave = true;
    return;
  }

  setStatus('saving');
  const { tracks, mediaIndex } = projectModel.serialize();

  saveInFlight = saveProjectToPath(currentProjectPath, {
    name: currentProjectName(),
    aspectRatioId: stateStore.get('aspectRatioId'),
    tracks,
    mediaIndex,
  })
    .then((resolvedMediaIndex) => {
      // Media that was just copied into the project's media folder now has
      // a fileName — record it so the next save doesn't re-copy it.
      resolvedMediaIndex.forEach((entry) => {
        const media = projectModel.getMedia(entry.id);
        if (media) media.fileName = entry.fileName;
      });
      setStatus('saved');
    })
    .catch((err) => {
      console.error('Save failed:', err);
      window.api?.log?.('error', 'Project save failed:', err.message);
      setStatus('pending');
    })
    .finally(() => {
      saveInFlight = null;
      if (dirtyDuringSave) {
        dirtyDuringSave = false;
        scheduleAutosave();
      }
    });

  await saveInFlight;
}

function scheduleAutosave() {
  setStatus('pending');
  if (autosaveTimer) clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(saveNow, AUTOSAVE_DELAY_MS);
}

['clip:added', 'clip:updated', 'clip:removed', 'track:added', 'track:removed'].forEach((evt) => {
  eventBus.on(evt, scheduleAutosave);
});
stateStore.subscribe('aspectRatioId', scheduleAutosave);
projectNameInput?.addEventListener('input', scheduleAutosave);
eventBus.on('media:added', scheduleAutosave);

/** Prompts "Save Project As", and on success saves to the chosen path and
 * makes it the project's path going forward. */
async function saveAs() {
  const chosenPath = await chooseSaveAsPath(currentProjectName());
  if (!chosenPath) return; // user cancelled the dialog
  setCurrentProjectPath(chosenPath);
  if (autosaveTimer) clearTimeout(autosaveTimer);
  await saveNow();
  await refreshRecents();
}

saveBtn?.addEventListener('click', () => {
  if (autosaveTimer) clearTimeout(autosaveTimer);
  if (currentProjectPath) saveNow();
  else saveAs();
});

saveAsBtn?.addEventListener('click', () => saveAs());

/** Loads the project at `filePath` into the editor, replacing whatever's
 * currently open. `silent` suppresses the failure alert (used for the
 * boot-time auto-restore, where a missing/corrupt file should just fall
 * back to a blank project rather than interrupt startup). */
async function openProjectAtPath(filePath, { silent = false } = {}) {
  try {
    setStatus('saving');
    const result = await loadProjectFromPath(filePath);

    projectModel.mediaPool.forEach((media) => {
      if (media.url?.startsWith('blob:')) URL.revokeObjectURL(media.url);
    });
    projectModel.loadState({ tracks: result.tracks, mediaPool: result.mediaPool });
    stateStore.set({ selectedClipId: null, playheadTime: 0, isPlaying: false, aspectRatioId: result.aspectRatioId || '16:9' });
    if (projectNameInput) projectNameInput.value = result.name || 'Untitled Project';

    setCurrentProjectPath(filePath);
    setStatus('saved');
    await refreshRecents();
  } catch (err) {
    console.error('Failed to open project:', err);
    window.api?.log?.('error', `Failed to open project ${filePath}:`, err.message);
    setStatus(currentProjectPath ? 'saved' : 'pending');
    if (!silent) window.alert(`Couldn't open that project file:\n${err.message}`);
  }
}

openBtn?.addEventListener('click', async () => {
  const ok = window.confirm(DISCARD_CONFIRM_MSG);
  if (!ok) return;
  const chosenPath = await chooseOpenPath();
  if (!chosenPath) return;
  if (autosaveTimer) clearTimeout(autosaveTimer);
  await openProjectAtPath(chosenPath);
});

newProjectBtn?.addEventListener('click', () => {
  const ok = window.confirm("Start a new project? This clears the current timeline and media — this can't be undone.");
  if (!ok) return;

  projectModel.mediaPool.forEach((media) => { if (media.url?.startsWith('blob:')) URL.revokeObjectURL(media.url); });
  projectModel.reset();
  stateStore.set({ selectedClipId: null, playheadTime: 0, isPlaying: false, aspectRatioId: '16:9' });
  if (projectNameInput) projectNameInput.value = 'Untitled Project';

  setCurrentProjectPath(null); // a fresh project has no file yet — next Save behaves like Save As
  if (autosaveTimer) clearTimeout(autosaveTimer);
  setStatus('pending');
});

// ---- Recent Projects flyout ----------------------------------------------

async function refreshRecents() {
  if (!recentFlyout) return;
  const recents = await getRecents();

  if (!recents.length) {
    recentFlyout.innerHTML = '<div class="recent-projects__empty">No recent projects</div>';
    return;
  }

  recentFlyout.innerHTML = recents.map((r) => `
    <button type="button" class="recent-projects__item" data-path="${escapeHtml(r.path)}">
      <span class="recent-projects__name">${escapeHtml(r.name || 'Untitled Project')}</span>
      <span class="recent-projects__path" title="${escapeHtml(r.path)}">${escapeHtml(r.path)}</span>
    </button>
  `).join('');

  qsa('.recent-projects__item', recentFlyout).forEach((btn) => {
    btn.addEventListener('click', async () => {
      recentFlyout.hidden = true;
      const ok = window.confirm(DISCARD_CONFIRM_MSG);
      if (!ok) return;
      if (autosaveTimer) clearTimeout(autosaveTimer);
      await openProjectAtPath(btn.dataset.path);
    });
  });
}

recentBtn?.addEventListener('click', async (e) => {
  e.stopPropagation();
  if (!recentFlyout) return;
  const willOpen = recentFlyout.hidden;
  recentFlyout.hidden = !willOpen;
  if (willOpen) await refreshRecents();
});

document.addEventListener('click', (e) => {
  if (!recentFlyout || recentFlyout.hidden) return;
  if (!recentFlyout.contains(e.target) && e.target !== recentBtn) recentFlyout.hidden = true;
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && recentFlyout && !recentFlyout.hidden) recentFlyout.hidden = true;
});

// ---- Boot: restore the last project, if any -----------------------------

(async () => {
  try {
    const autoRestorePath = window.api?.isElectron ? await getAutoRestorePath() : null;
    if (!autoRestorePath) {
      setStatus('saved');
      return;
    }
    await openProjectAtPath(autoRestorePath, { silent: true });
  } catch (err) {
    console.error('Failed to restore last project:', err);
    setStatus('saved');
  }
})();
