/**
 * TextOverlay.js
 * Wires the sidebar's "+ Add text" button. The clip's font/color/outline/
 * alignment editing lives in Timeline.js's properties panel (same place
 * video clip properties are edited) — this module only handles creation.
 */
import { qs } from '../utils/dom.js';
import { projectModel } from '../core/ProjectModel.js';
import { stateStore } from '../core/StateStore.js';

const addTextBtn = qs('#btn-text-add');

addTextBtn?.addEventListener('click', () => {
  const frontTrack = projectModel.tracks[0];
  if (!frontTrack) return;

  const clip = projectModel.addTextClip(frontTrack.id, {
    timelineStart: stateStore.get('playheadTime'),
    text: 'Text',
  });
  if (clip) stateStore.set({ selectedClipId: clip.id });
});
