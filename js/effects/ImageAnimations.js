/**
 * ImageAnimations.js
 * One-click animation presets for the Effects panel. Despite the
 * filename (left over from the original scaffold), these apply to any
 * selected clip — video or text — since position/rotation/scale/opacity
 * animation is a shared clip capability (see Timeline.js's
 * _getAnimatedTransform). Each preset is just a full patch of those
 * fields, applied via the same ProjectModel.updateClipProps every other
 * properties-panel control already uses.
 *
 * Presets that would need oscillating motion (shake, wiggle) or a 3D
 * flip aren't included — the animation engine only sweeps once from a
 * start state to an end state, it doesn't loop or flip planes.
 */
import { qs } from '../utils/dom.js';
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

const emptyStateEl = qs('#effects-empty-state');
const gridEl = qs('#effects-grid');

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

function syncVisibility(clipId) {
  const clip = clipId ? projectModel.getClip(clipId) : null;
  const show = Boolean(clip);
  emptyStateEl.style.display = show ? 'none' : 'flex';
  gridEl.style.display = show ? 'grid' : 'none';
}

renderGrid();
syncVisibility(stateStore.get('selectedClipId'));
stateStore.subscribe('selectedClipId', syncVisibility);
