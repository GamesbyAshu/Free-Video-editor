/**
 * dragDropImport.js
 * OS-level drag-and-drop: dropping video/image/audio files from Windows
 * Explorer anywhere onto the app window imports them into the media pool,
 * the same as clicking the sidebar's "+ Import" buttons — reuses those
 * exact same functions rather than a second import implementation.
 *
 * Electron's default behavior for a dropped file that nothing handles is to
 * navigate the whole window to it (as if visiting a file:// URL), replacing
 * the app — so `dragover`/`drop` must be preventDefault()'d everywhere,
 * not just over designated targets.
 *
 * Internal drags (dragging a media panel item onto a timeline track,
 * handled entirely by Track.js) carry no real `File` objects — only a
 * `text/plain` mediaId — so `isFileDrag()` below leaves those untouched.
 */
import { qs } from '../utils/dom.js';
import { importVideoImageFiles } from '../videoImporter.js';
import { importAudioFiles } from '../audio/AudioImporter.js';

const AUDIO_EXTENSION_RE = /\.(mp3|wav|ogg|m4a|aac|flac)$/i;

// dragenter/dragleave fire once per element boundary crossed as the pointer
// moves over child elements, not just at the window's edge — a depth
// counter is the standard way to know when the pointer has *actually* left
// the window rather than just moved between two children inside it.
let dragDepth = 0;

function isFileDrag(e) {
  return Array.from(e.dataTransfer?.types || []).includes('Files');
}

function setOverlayVisible(visible) {
  qs('#drop-overlay')?.classList.toggle('is-active', visible);
}

function activateSidebarTab(panelName) {
  qs(`.rail-tab[data-panel="${panelName}"]`)?.click();
}

function initDragDropImport() {
  window.addEventListener('dragenter', (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragDepth++;
    setOverlayVisible(true);
  });

  window.addEventListener('dragover', (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });

  window.addEventListener('dragleave', (e) => {
    if (!isFileDrag(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) setOverlayVisible(false);
  });

  window.addEventListener('drop', async (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragDepth = 0;
    setOverlayVisible(false);

    const files = Array.from(e.dataTransfer.files || []);
    if (!files.length) return;

    const audioFiles = files.filter((f) => f.type.startsWith('audio/') || AUDIO_EXTENSION_RE.test(f.name));
    const videoImageFiles = files.filter((f) => !audioFiles.includes(f));

    if (videoImageFiles.length) {
      await importVideoImageFiles(videoImageFiles);
      if (!audioFiles.length) activateSidebarTab('media');
    }
    if (audioFiles.length) {
      await importAudioFiles(audioFiles);
      if (!videoImageFiles.length) activateSidebarTab('audio');
    }
  });
}

initDragDropImport();
