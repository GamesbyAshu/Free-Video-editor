/**
 * Templates.js
 * Templates panel: aspect-ratio presets (frame the preview for YouTube vs.
 * Shorts/Reels/TikTok vs. Instagram) and one-click caption style presets
 * for common short-form patterns (meme captions, subtitles, title cards,
 * hooks, name tags).
 *
 * Aspect ratio only drives the live preview frame — there's no export
 * pipeline yet (see export/ExportManager.js) for it to feed into beyond
 * that. Caption presets are just a full clip-property patch applied via
 * the same ProjectModel.addTextClip/updateClipProps every other text
 * control already uses — see ImageAnimations.js for the same pattern
 * applied to the Effects panel.
 */
import { qs } from '../utils/dom.js';
import { stateStore } from '../core/StateStore.js';
import { projectModel } from '../core/ProjectModel.js';
import { FONT_OPTIONS } from '../timeline/Clip.js';

const previewCanvas = qs('#preview-canvas');
const previewWrap = qs('.preview-area__canvas-wrap');
const aspectGrid = qs('#aspect-ratio-grid');
const captionGrid = qs('#caption-style-grid');

const MAX_CANVAS_WIDTH = 960;

function fontFamily(label) {
  return FONT_OPTIONS.find((f) => f.label === label)?.value;
}

// ---- Aspect ratio presets ---------------------------------------------------

const ASPECT_RATIOS = [
  { id: '16:9', w: 16, h: 9, label: 'YouTube' },
  { id: '9:16', w: 9, h: 16, label: 'Shorts / Reels / TikTok' },
  { id: '1:1', w: 1, h: 1, label: 'Instagram Square' },
  { id: '4:5', w: 4, h: 5, label: 'Instagram Portrait' },
];

function renderAspectGrid() {
  aspectGrid.innerHTML = '';
  ASPECT_RATIOS.forEach((preset) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'effect-btn aspect-btn';
    btn.innerHTML = `<span class="aspect-btn__ratio">${preset.id}</span><span class="aspect-btn__label">${preset.label}</span>`;
    btn.addEventListener('click', () => stateStore.set({ aspectRatioId: preset.id }));
    aspectGrid.appendChild(btn);
  });
}

/**
 * Sizes the preview canvas in actual pixels to fit `previewWrap` while
 * honoring the selected aspect ratio. Deliberately not left to CSS alone
 * (`aspect-ratio` + flex auto-sizing + `container-type: size`) — that
 * combination doesn't reliably resolve a non-zero box across browsers,
 * especially for portrait ratios where width needs to be derived from a
 * height that itself depends on the available space.
 */
function fitPreviewCanvas() {
  const wrapStyle = getComputedStyle(previewWrap);
  const availW = previewWrap.clientWidth - parseFloat(wrapStyle.paddingLeft) - parseFloat(wrapStyle.paddingRight);
  const availH = previewWrap.clientHeight - parseFloat(wrapStyle.paddingTop) - parseFloat(wrapStyle.paddingBottom);
  if (availW <= 0 || availH <= 0) return;

  const { w: ratioW, h: ratioH } = ASPECT_RATIOS.find((p) => p.id === stateStore.get('aspectRatioId')) || ASPECT_RATIOS[0];

  let width = Math.min(availW, MAX_CANVAS_WIDTH);
  let height = (width * ratioH) / ratioW;
  if (height > availH) {
    height = availH;
    width = (height * ratioW) / ratioH;
  }

  previewCanvas.style.width = `${Math.floor(width)}px`;
  previewCanvas.style.height = `${Math.floor(height)}px`;
  previewCanvas.style.aspectRatio = `${ratioW} / ${ratioH}`;
}

function syncAspectActive(activeId) {
  const preset = ASPECT_RATIOS.find((p) => p.id === activeId) || ASPECT_RATIOS[0];
  [...aspectGrid.children].forEach((btn, i) => {
    btn.classList.toggle('is-active', ASPECT_RATIOS[i].id === preset.id);
  });
  fitPreviewCanvas();
}

renderAspectGrid();
syncAspectActive(stateStore.get('aspectRatioId'));
stateStore.subscribe('aspectRatioId', syncAspectActive);

// Re-fit whenever the wrap's own box changes size — window resize, or
// dragging the sidebar/properties/timeline resizers (PanelResizer.js),
// all of which change how much room the preview actually has.
new ResizeObserver(fitPreviewCanvas).observe(previewWrap);

// ---- Caption style presets ---------------------------------------------------

const CAPTION_DEFAULTS = {
  fontSize: 8,
  fontFamily: FONT_OPTIONS[0].value,
  color: '#ffffff',
  bold: true,
  italic: false,
  align: 'center',
  outline: true,
  bgEnabled: false,
  bgColor: '#000000',
  bgOpacity: 60,
  startPosition: { x: 0, y: 0 },
  endPosition: { x: 0, y: 0 },
  startRotation: 0,
  endRotation: 0,
  startScale: 1,
  endScale: 1,
  startOpacity: 1,
  endOpacity: 1,
  easing: 'linear',
};

function caption(id, label, overrides) {
  return { id, label, patch: { ...CAPTION_DEFAULTS, ...overrides } };
}

const CAPTION_PRESETS = [
  caption('meme-caption', 'Meme Caption', {
    text: 'CAPTION TEXT',
    fontFamily: fontFamily('Impact (Meme)'),
    fontSize: 11,
    startPosition: { x: 0, y: 35 },
    endPosition: { x: 0, y: 35 },
  }),
  caption('clean-subtitle', 'Clean Subtitle', {
    text: 'Your subtitle here',
    fontFamily: fontFamily('Inter (Body)'),
    fontSize: 5.5,
    bold: false,
    outline: false,
    bgEnabled: true,
    bgOpacity: 65,
    startPosition: { x: 0, y: 42 },
    endPosition: { x: 0, y: 42 },
  }),
  caption('title-card', 'Title Card', {
    text: 'Video Title',
    fontSize: 12,
    outline: false,
    startScale: 0.7,
    startOpacity: 0,
    easing: 'easeOut',
  }),
  caption('reel-hook', 'Reel Hook', {
    text: 'WAIT FOR IT',
    fontFamily: fontFamily('Impact (Meme)'),
    fontSize: 10,
    outline: false,
    bgEnabled: true,
    bgColor: '#ff2f6d',
    bgOpacity: 100,
    startPosition: { x: 0, y: -32 },
    endPosition: { x: 0, y: -32 },
    startScale: 0.5,
    startRotation: -8,
    easing: 'bounce',
  }),
  caption('name-tag', 'Name Tag', {
    text: 'Your Name',
    fontFamily: fontFamily('Inter (Body)'),
    fontSize: 5,
    align: 'left', // horizontal placement comes from align, not position.x — position.x translates the whole full-bleed layer, so combining both would double-shift it
    outline: false,
    bgEnabled: true,
    bgColor: '#111318',
    bgOpacity: 80,
    startPosition: { x: 0, y: 40 },
    endPosition: { x: 0, y: 40 },
  }),
];

function renderCaptionGrid() {
  captionGrid.innerHTML = '';
  CAPTION_PRESETS.forEach((preset) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'effect-btn';
    btn.textContent = preset.label;
    btn.addEventListener('click', () => applyCaptionPreset(preset));
    captionGrid.appendChild(btn);
  });
}

function applyCaptionPreset(preset) {
  const frontTrack = projectModel.tracks[0];
  if (!frontTrack) return;

  const clip = projectModel.addTextClip(frontTrack.id, {
    timelineStart: stateStore.get('playheadTime'),
    text: preset.patch.text,
  });
  if (!clip) return;

  projectModel.updateClipProps(clip.id, preset.patch);
  stateStore.set({ selectedClipId: clip.id });
}

renderCaptionGrid();
