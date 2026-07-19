/**
 * ImageAnimations.js
 * One-click animation presets for the Effects panel. Despite the
 * filename (left over from the original scaffold), these apply to any
 * selected clip — video, image or text — since position/rotation/scale/
 * opacity animation is a shared clip capability (see Timeline.js's
 * _getAnimatedTransform). Each "Entrance / Exit" preset is just a full
 * patch of those start/end fields, applied via the same
 * ProjectModel.updateClipProps every other properties-panel control
 * already uses.
 *
 * "Loop Effects" (giggle/blink/pulse/shake) are a second, independent
 * mechanism — a single `loopEffect` field that plays continuously for the
 * clip's whole duration (see Clip.js's LOOP_EFFECTS), rather than
 * sweeping once from a start state to an end state like the presets
 * below. The two can be combined freely.
 */
import { qs, qsa } from '../utils/dom.js';
import { projectModel } from '../core/ProjectModel.js';
import { stateStore } from '../core/StateStore.js';

const STATIC = {
  startPosition: { x: 0, y: 0 },
  endPosition: { x: 0, y: 0 },
  startRotation: 0,
  endRotation: 0,
  startScale: 1,
  endScale: 1,
  startOpacity: 1,
  endOpacity: 1,
  easing: 'linear',
  // A preset is a simple 2-point sweep — clears any custom keyframe
  // animation (see the "Animation" property's keyframe editor) so the two
  // systems don't end up silently fighting over the same clip.
  keyframes: [],
};

function preset(id, label, overrides) {
  return { id, label, patch: { ...STATIC, ...overrides } };
}

const PRESETS = [
  preset('fade-in', 'Fade In', { startOpacity: 0, endOpacity: 1, easing: 'easeOut' }),
  preset('fade-out', 'Fade Out', { startOpacity: 1, endOpacity: 0, easing: 'easeIn' }),
  preset('slide-left', 'Slide In Left', { startPosition: { x: -60, y: 0 }, easing: 'easeOut' }),
  preset('slide-right', 'Slide In Right', { startPosition: { x: 60, y: 0 }, easing: 'easeOut' }),
  preset('slide-top', 'Slide In Top', { startPosition: { x: 0, y: -60 }, easing: 'easeOut' }),
  preset('slide-bottom', 'Slide In Bottom', { startPosition: { x: 0, y: 60 }, easing: 'easeOut' }),
  preset('zoom-in', 'Zoom In (Pop)', { startScale: 0.3, easing: 'easeOut' }),
  preset('zoom-out', 'Zoom Out', { endScale: 0.3, easing: 'easeIn' }),
  preset('spin-in', 'Spin In', { startRotation: -180, startScale: 0.5, easing: 'easeOut' }),
  preset('bounce-in', 'Bounce In', { startScale: 0.3, easing: 'bounce' }),
  preset('elastic-pop', 'Elastic Pop', { startScale: 0, easing: 'elastic' }),
];

const LOOP_PRESETS = [
  { id: 'giggle', label: 'Giggle' },
  { id: 'blink', label: 'Blink' },
  { id: 'pulse', label: 'Pulse' },
  { id: 'shake', label: 'Shake' },
];

const emptyStateEl = qs('#effects-empty-state');
const panelsEl = qs('#effects-panels');
const gridEl = qs('#effects-grid');
const loopGridEl = qs('#loop-effects-grid');
const loopNoneBtn = qs('#btn-loop-effect-none');

function renderGrid() {
  gridEl.innerHTML = '';
  PRESETS.forEach((p) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'effect-btn';
    btn.textContent = p.label;
    btn.addEventListener('click', () => {
      const clipId = stateStore.get('selectedClipId');
      if (!clipId) return;
      projectModel.updateClipProps(clipId, p.patch);
      // Re-set to force the open properties panel to refresh with the new values.
      stateStore.set({ selectedClipId: clipId });
    });
    gridEl.appendChild(btn);
  });
}

function renderLoopGrid() {
  loopGridEl.innerHTML = '';
  LOOP_PRESETS.forEach((p) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'effect-btn';
    btn.textContent = p.label;
    btn.dataset.loopEffect = p.id;
    btn.addEventListener('click', () => setLoopEffect(p.id));
    loopGridEl.appendChild(btn);
  });
}

function setLoopEffect(loopEffect) {
  const clipId = stateStore.get('selectedClipId');
  if (!clipId) return;
  projectModel.updateClipProps(clipId, { loopEffect });
  syncLoopActive(clipId);
}

function syncLoopActive(clipId) {
  const clip = clipId ? projectModel.getClip(clipId) : null;
  const active = clip ? (clip.loopEffect || 'none') : 'none';
  qsa('.effect-btn[data-loop-effect]', loopGridEl).forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.loopEffect === active);
  });
  loopNoneBtn.classList.toggle('is-active', active === 'none');
}

loopNoneBtn.addEventListener('click', () => setLoopEffect('none'));

function syncVisibility(clipId) {
  const clip = clipId ? projectModel.getClip(clipId) : null;
  const show = Boolean(clip);
  emptyStateEl.style.display = show ? 'none' : 'flex';
  panelsEl.style.display = show ? '' : 'none';
  syncLoopActive(clipId);
}

renderGrid();
renderLoopGrid();
syncVisibility(stateStore.get('selectedClipId'));
stateStore.subscribe('selectedClipId', syncVisibility);
