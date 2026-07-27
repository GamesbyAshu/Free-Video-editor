// videoImporter.js
// Handles importing video AND image (jpg/png/gif/etc) files into the shared
// project media pool, rendering the Media panel grid, and a lightweight
// raw-source preview (native controls for video, a plain <img> for images)
// for scrubbing/previewing before it's placed on the timeline. Once a clip
// exists on the timeline, playback/transport/properties are owned by
// Timeline.js instead.

import { qs, qsa, escapeHtml } from './utils/dom.js';
import { eventBus } from './core/EventBus.js';
import { projectModel } from './core/ProjectModel.js';

// Images have no inherent duration, so a freshly-imported image is treated
// as a fixed-length source of this many seconds — the same number that ends
// up as the clip's initial on-timeline duration (see Track.js's drop handler).
const DEFAULT_IMAGE_DURATION_S = 5;

const importBtn = qs('#btn-media-import');
const mediaEmptyState = qs('.panel-view[data-panel-view="media"] .empty-state');
const mediaList = qs('#media-list');
const previewCanvas = qs('#preview-canvas');
const propertiesPanel = qs('#properties');

let activeMediaId = null;

/** Reads duration/width/height from a video file without playing it. */
function probeVideoMetadata(url) {
  return new Promise((resolve, reject) => {
    const probe = document.createElement('video');
    probe.preload = 'metadata';
    probe.muted = true;
    probe.src = url;
    probe.addEventListener('loadedmetadata', () => {
      resolve({ duration: probe.duration, width: probe.videoWidth, height: probe.videoHeight });
    }, { once: true });
    probe.addEventListener('error', () => reject(new Error('Could not read video metadata')), { once: true });
  });
}

/** Reads natural width/height from an image file. */
function probeImageMetadata(url) {
  return new Promise((resolve, reject) => {
    const probe = new Image();
    probe.src = url;
    probe.addEventListener('load', () => {
      resolve({ duration: DEFAULT_IMAGE_DURATION_S, width: probe.naturalWidth, height: probe.naturalHeight });
    }, { once: true });
    probe.addEventListener('error', () => reject(new Error('Could not read image metadata')), { once: true });
  });
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return '--:--';
  const mins = Math.floor(seconds / 60).toString().padStart(2, '0');
  const secs = Math.floor(seconds % 60).toString().padStart(2, '0');
  return `${mins}:${secs}`;
}

/**
 * Imports a list of video/image File objects into the media pool and
 * refreshes the panel. Shared by the "+ Import" button's native file picker
 * and by desktop/dragDropImport.js (OS-level drag-and-drop onto the window)
 * so both entry points stay in lockstep with exactly one implementation.
 */
export async function importVideoImageFiles(files) {
  let lastMedia = null;

  for (const file of files) {
    const isImage = file.type.startsWith('image/');
    const url = URL.createObjectURL(file);
    // Real on-disk path, needed at save time to copy this file into the
    // project's media folder (see core/ProjectStore.js / SaveManager.js).
    const sourcePath = window.api?.getPathForFile ? window.api.getPathForFile(file) : null;
    try {
      const { duration, width, height } = isImage ? await probeImageMetadata(url) : await probeVideoMetadata(url);
      lastMedia = projectModel.addMedia({ name: file.name, file, url, duration, width, height, kind: isImage ? 'image' : 'video', sourcePath });
    } catch {
      URL.revokeObjectURL(url);
    }
  }

  renderMediaList();
  if (lastMedia) selectMedia(lastMedia);
  return lastMedia;
}

importBtn.addEventListener('click', () => {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'video/*,image/*';
  input.multiple = true;

  input.onchange = (e) => importVideoImageFiles(Array.from(e.target.files));

  input.click();
});

// A restored project (SaveManager.js) replaces the whole media pool at
// once, bypassing the file-input handler above, so re-render here too.
eventBus.on('project:loaded', () => {
  activeMediaId = null;
  renderMediaList();
});

function videoMedia() {
  return projectModel.mediaPool.filter((m) => m.kind !== 'audio');
}

function renderMediaList() {
  const items = videoMedia();

  if (items.length === 0) {
    mediaEmptyState.style.display = 'flex';
    mediaList.style.display = 'none';
    return;
  }

  mediaEmptyState.style.display = 'none';
  mediaList.style.display = 'grid';
  mediaList.innerHTML = '';

  items.forEach((media) => {
    const item = document.createElement('div');
    item.className = 'media-item';
    item.draggable = true;
    if (media.id === activeMediaId) item.classList.add('is-selected');

    const thumbnail = media.kind === 'image'
      ? `<img src="${escapeHtml(media.url)}" alt="" />`
      : `<video src="${escapeHtml(media.url)}" preload="metadata" muted></video>`;

    item.innerHTML = `
      <div class="media-item__thumbnail">
        ${thumbnail}
      </div>
      <div class="media-item__title" title="${escapeHtml(media.name)}">${escapeHtml(media.name)}</div>
    `;

    item.addEventListener('click', (e) => {
      e.stopPropagation();
      selectMedia(media);
    });

    item.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', media.id);
      e.dataTransfer.effectAllowed = 'copy';
    });

    mediaList.appendChild(item);
  });
}

function selectMedia(media) {
  activeMediaId = media.id;
  qsa('.media-item', mediaList).forEach((item, index) => {
    const m = videoMedia()[index];
    item.classList.toggle('is-selected', m && m.id === media.id);
  });
  previewRawMedia(media);
}

/** Simple, read-only preview of a source file (native controls) — used for
 * scrubbing footage before it's dropped onto the timeline. Once on the
 * timeline, Timeline.js owns the preview canvas via the playhead instead. */
function previewRawMedia(media) {
  previewCanvas.innerHTML = '';

  if (media.kind === 'image') {
    const imgEl = document.createElement('img');
    imgEl.src = media.url;
    imgEl.style.width = '100%';
    imgEl.style.height = '100%';
    imgEl.style.objectFit = 'contain';
    previewCanvas.appendChild(imgEl);
  } else {
    const videoEl = document.createElement('video');
    videoEl.src = media.url;
    videoEl.controls = true;
    videoEl.style.width = '100%';
    videoEl.style.height = '100%';
    videoEl.style.objectFit = 'contain';
    previewCanvas.appendChild(videoEl);
  }

  const durationRow = media.kind === 'image' ? '' : `
      <div class="prop-row">
        <span class="prop-label">Duration</span>
        <input type="text" class="prop-input" value="${formatDuration(media.duration)}" readonly style="cursor: default;" />
      </div>`;

  const hint = media.kind === 'image'
    ? 'Drag this image onto a layer to start editing (crop, green screen, scale, move, animation).'
    : 'Drag this clip onto the video track to start editing (speed, crop, mute, trim).';

  propertiesPanel.innerHTML = `
    <div class="panel-header">
      <h2>Properties</h2>
    </div>
    <div class="prop-section">
      <h3>File Info</h3>
      <div class="prop-row">
        <span class="prop-label">Name</span>
        <input type="text" class="prop-input" value="${escapeHtml(media.name)}" readonly style="cursor: default;" />
      </div>${durationRow}
    </div>
    <div class="prop-section">
      <span style="font-size: 11.5px; color: var(--text-tertiary); line-height: 1.5;">
        ${hint}
      </span>
    </div>
  `;
}
