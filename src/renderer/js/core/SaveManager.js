/**
 * SaveManager.js
 * Wires the toolbar's Save button, project-name field and "Saved" status
 * indicator to IndexedDB persistence (ProjectStore.js): restores the last
 * project on boot, then autosaves (debounced) on every model change, plus
 * an immediate manual save from the Save button.
 */
import { qs } from '../utils/dom.js';
import { eventBus } from './EventBus.js';
import { stateStore } from './StateStore.js';
import { projectModel } from './ProjectModel.js';
import { saveMediaBlob, saveMeta, loadProject } from './ProjectStore.js';

const AUTOSAVE_DELAY_MS = 1200;

const saveBtn = qs('#btn-save');
const newProjectBtn = qs('#btn-new-project');
const saveStatusEl = qs('#save-status');
const projectNameInput = qs('.project-name');

const ICONS = {
  saved: '<svg viewBox="0 0 24 24" width="14" height="14"><path d="m5 13 4 4L19 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  pending: '<svg viewBox="0 0 24 24" width="14" height="14"><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
  saving: '<svg class="save-status__spinner" viewBox="0 0 24 24" width="14" height="14"><path d="M12 3a9 9 0 1 0 9 9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
};
const LABELS = { saved: 'Saved', pending: 'Unsaved changes', saving: 'Saving…' };

let autosaveTimer = null;
let saveInFlight = null;
let dirtyDuringSave = false;

function setStatus(state) {
  if (!saveStatusEl) return;
  saveStatusEl.classList.toggle('save-status--pending', state === 'pending');
  saveStatusEl.classList.toggle('save-status--saving', state === 'saving');
  saveStatusEl.innerHTML = `${ICONS[state]} ${LABELS[state]}`;
}

async function saveNow() {
  if (saveInFlight) {
    dirtyDuringSave = true;
    return;
  }
  setStatus('saving');
  const { tracks, mediaIndex } = projectModel.serialize();

  saveInFlight = saveMeta({
    name: (projectNameInput?.value || '').trim() || 'Untitled Project',
    aspectRatioId: stateStore.get('aspectRatioId'),
    tracks,
    mediaIndex,
  })
    .then(() => setStatus('saved'))
    .catch((err) => {
      console.error('Autosave failed:', err);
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

eventBus.on('media:added', (media) => {
  saveMediaBlob(media).catch((err) => console.error('Failed to persist media:', err));
  scheduleAutosave();
});

saveBtn?.addEventListener('click', () => {
  if (autosaveTimer) clearTimeout(autosaveTimer);
  saveNow();
});

newProjectBtn?.addEventListener('click', () => {
  const ok = window.confirm("Start a new project? This clears the current timeline and media — this can't be undone.");
  if (!ok) return;

  projectModel.mediaPool.forEach((media) => { if (media.url) URL.revokeObjectURL(media.url); });
  projectModel.reset();
  stateStore.set({ selectedClipId: null, playheadTime: 0, isPlaying: false, aspectRatioId: '16:9' });
  if (projectNameInput) projectNameInput.value = 'Untitled Project';

  if (autosaveTimer) clearTimeout(autosaveTimer);
  saveNow();
});

// ---- Boot: restore the last project, if any -----------------------------

(async () => {
  try {
    const saved = await loadProject();
    if (!saved) {
      setStatus('saved');
      return;
    }

    projectModel.loadState({ tracks: saved.tracks, mediaPool: saved.mediaPool });
    stateStore.set({ aspectRatioId: saved.aspectRatioId || '16:9' });
    if (projectNameInput && saved.name) projectNameInput.value = saved.name;
    setStatus('saved');
  } catch (err) {
    console.error('Failed to restore saved project:', err);
    setStatus('saved');
  }
})();
