// AudioImporter.js
// Handles importing MP3/WAV/OGG files into the shared project media pool,
// rendering the Audio panel's list, and a lightweight raw-source preview
// (native controls) for scrubbing a track before it's placed on the
// timeline. Once a clip exists on the timeline, playback/transport/
// properties are owned by Timeline.js instead — mirrors videoImporter.js.

import { qs, qsa, escapeHtml } from '../utils/dom.js';
import { eventBus } from '../core/EventBus.js';
import { projectModel } from '../core/ProjectModel.js';

const WAVEFORM_BUCKETS = 800;

const importBtn = qs('#btn-audio-import');
const audioEmptyState = qs('.panel-view[data-panel-view="audio"] .empty-state');
const audioList = qs('#audio-list');
const previewCanvas = qs('#preview-canvas');
const propertiesPanel = qs('#properties');

let activeMediaId = null;

/** Decodes an audio file fully so we get both an accurate duration and per-bucket peak amplitudes for the waveform. */
async function decodeAudio(file) {
  const arrayBuffer = await file.arrayBuffer();
  const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
  const audioCtx = new AudioContextCtor();
  try {
    const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);
    const channelData = audioBuffer.getChannelData(0); // first channel is enough for a waveform preview
    const samplesPerBucket = Math.max(1, Math.floor(channelData.length / WAVEFORM_BUCKETS));
    const peaks = new Array(WAVEFORM_BUCKETS).fill(0);

    for (let i = 0; i < WAVEFORM_BUCKETS; i++) {
      const start = i * samplesPerBucket;
      const end = Math.min(channelData.length, start + samplesPerBucket);
      let max = 0;
      for (let j = start; j < end; j++) {
        const v = Math.abs(channelData[j]);
        if (v > max) max = v;
      }
      peaks[i] = max;
    }

    return { duration: audioBuffer.duration, peaks };
  } finally {
    audioCtx.close();
  }
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return '--:--';
  const mins = Math.floor(seconds / 60).toString().padStart(2, '0');
  const secs = Math.floor(seconds % 60).toString().padStart(2, '0');
  return `${mins}:${secs}`;
}

/**
 * Imports a list of audio File objects into the media pool and refreshes
 * the panel. Shared by the "+ Import" button's native file picker and by
 * desktop/dragDropImport.js (OS-level drag-and-drop onto the window) so
 * both entry points stay in lockstep with exactly one implementation.
 */
export async function importAudioFiles(files) {
  let lastMedia = null;

  for (const file of files) {
    const url = URL.createObjectURL(file);
    // Real on-disk path, needed at save time to copy this file into the
    // project's media folder (see core/ProjectStore.js / SaveManager.js).
    const sourcePath = window.api?.getPathForFile ? window.api.getPathForFile(file) : null;
    try {
      const { duration, peaks } = await decodeAudio(file);
      lastMedia = projectModel.addMedia({ name: file.name, file, url, duration, kind: 'audio', peaks, sourcePath });
    } catch {
      URL.revokeObjectURL(url);
    }
  }

  renderAudioList();
  if (lastMedia) selectAudio(lastMedia);
  return lastMedia;
}

importBtn?.addEventListener('click', () => {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'audio/*';
  input.multiple = true;

  input.onchange = (e) => importAudioFiles(Array.from(e.target.files));

  input.click();
});

// A restored project (SaveManager.js) replaces the whole media pool at
// once, bypassing the file-input handler above, so re-render here too.
eventBus.on('project:loaded', () => {
  activeMediaId = null;
  renderAudioList();
});

function audioMedia() {
  return projectModel.mediaPool.filter((m) => m.kind === 'audio');
}

function renderAudioList() {
  const items = audioMedia();

  if (items.length === 0) {
    audioEmptyState.style.display = 'flex';
    audioList.style.display = 'none';
    return;
  }

  audioEmptyState.style.display = 'none';
  audioList.style.display = 'grid';
  audioList.innerHTML = '';

  items.forEach((media) => {
    const item = document.createElement('div');
    item.className = 'media-item';
    item.draggable = true;
    if (media.id === activeMediaId) item.classList.add('is-selected');

    item.innerHTML = `
      <div class="media-item__thumbnail">
        <svg viewBox="0 0 24 24" width="28" height="28"><path d="M4 10v4h3l5 4V6L7 10H4Z" fill="currentColor" opacity="0.85"/><path d="M16 9a4 4 0 0 1 0 6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
      </div>
      <div class="media-item__title" title="${escapeHtml(media.name)}">${escapeHtml(media.name)}</div>
    `;

    item.addEventListener('click', (e) => {
      e.stopPropagation();
      selectAudio(media);
    });

    item.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', media.id);
      e.dataTransfer.effectAllowed = 'copy';
    });

    audioList.appendChild(item);
  });
}

function selectAudio(media) {
  activeMediaId = media.id;
  qsa('.media-item', audioList).forEach((item, index) => {
    const m = audioMedia()[index];
    item.classList.toggle('is-selected', m && m.id === media.id);
  });
  previewRawAudio(media);
}

/** Simple, read-only preview of a source file (native controls) — used for
 * scrubbing a track before it's dropped onto the timeline. Once on the
 * timeline, Timeline.js owns the preview canvas via the playhead instead. */
function previewRawAudio(media) {
  previewCanvas.innerHTML = `
    <div class="preview-canvas__placeholder">
      <svg viewBox="0 0 24 24" width="40" height="40"><path d="M4 10v4h3l5 4V6L7 10H4Z" fill="currentColor" opacity="0.85"/><path d="M16 9a4 4 0 0 1 0 6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
      <p>${escapeHtml(media.name)}</p>
    </div>
  `;

  const audioEl = document.createElement('audio');
  audioEl.src = media.url;
  audioEl.controls = true;
  audioEl.style.position = 'absolute';
  audioEl.style.bottom = '16px';
  audioEl.style.left = '50%';
  audioEl.style.transform = 'translateX(-50%)';
  audioEl.style.width = '85%';
  previewCanvas.appendChild(audioEl);

  propertiesPanel.innerHTML = `
    <div class="panel-header">
      <h2>Properties</h2>
    </div>
    <div class="prop-section">
      <h3>File Info</h3>
      <div class="prop-row">
        <span class="prop-label">Name</span>
        <input type="text" class="prop-input" value="${escapeHtml(media.name)}" readonly style="cursor: default;" />
      </div>
      <div class="prop-row">
        <span class="prop-label">Duration</span>
        <input type="text" class="prop-input" value="${formatDuration(media.duration)}" readonly style="cursor: default;" />
      </div>
    </div>
    <div class="prop-section">
      <span style="font-size: 11.5px; color: var(--text-tertiary); line-height: 1.5;">
        Drag this clip onto a layer to start editing (volume, mute, fade in/out, trim).
      </span>
    </div>
  `;
}
