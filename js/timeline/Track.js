/**
 * Track.js
 * Renders one track's clips into its lane element, and handles the
 * per-track interactions: dropping new clips from the media panel,
 * dragging clips to move them, dragging their edges to trim, and
 * selecting them.
 */
import { createEl } from '../utils/dom.js';
import { eventBus } from '../core/EventBus.js';
import { stateStore } from '../core/StateStore.js';
import { projectModel } from '../core/ProjectModel.js';
import { clipDuration, clipEnd } from './Clip.js';
import { drawWaveform } from '../audio/AudioClip.js';

export class Track {
  /**
   * @param {Object} opts
   * @param {HTMLElement} opts.laneEl        The `.track` element this track renders into.
   * @param {Object} opts.track              The track model ({ id, type, clips }).
   * @param {() => number} opts.getPxPerSec  Returns the current timeline zoom.
   * @param {() => void} [opts.onChange]     Called after any render (new duration, clip changes, etc).
   * @param {() => Array<{trackId: string, laneEl: HTMLElement}>} [opts.getAllLanes]
   *        Returns every current layer's lane element, used to hit-test cross-layer drag-and-drop.
   */
  constructor({ laneEl, track, getPxPerSec, onChange, getAllLanes }) {
    this.laneEl = laneEl;
    this.track = track;
    this.getPxPerSec = getPxPerSec;
    this.onChange = onChange;
    this.getAllLanes = getAllLanes;
    this._clipEls = new Map();

    this._bindDropTarget();

    eventBus.on('clip:added', (clip) => { if (clip.trackId === this.track.id) this.render(); });
    eventBus.on('clip:updated', (clip) => { if (clip.trackId === this.track.id) this.render(); });
    eventBus.on('clip:removed', (clip) => { if (clip.trackId === this.track.id) this.render(); });
    stateStore.subscribe('selectedClipId', () => this._updateSelectionStyles());

    this.render();
  }

  render() {
    const pxPerSec = this.getPxPerSec();
    this.laneEl.innerHTML = '';
    this._clipEls.clear();

    for (const clip of this.track.clips) {
      const el = this._createClipEl(clip, pxPerSec);
      this.laneEl.appendChild(el);
      this._clipEls.set(clip.id, el);
    }

    this._updateSelectionStyles();
    this.onChange?.();
  }

  // ---- Clip element construction ---------------------------------------

  _createClipEl(clip, pxPerSec) {
    const isText = clip.type === 'text';
    const isAudio = clip.type === 'audio';
    const duration = clipDuration(clip);
    const widthPx = Math.max(duration * pxPerSec, 6);

    const className = isText ? 'clip-block clip-block--text' : isAudio ? 'clip-block clip-block--audio' : 'clip-block';
    const el = createEl('div', { className });
    el.style.left = `${clip.timelineStart * pxPerSec}px`;
    el.style.width = `${widthPx}px`;
    el.dataset.clipId = clip.id;

    const media = isText ? null : projectModel.getMedia(clip.mediaId);

    if (isAudio && media?.peaks?.length) {
      const canvas = document.createElement('canvas');
      canvas.className = 'clip-block__waveform';
      canvas.width = Math.max(1, Math.round(widthPx));
      canvas.height = 28;
      el.appendChild(canvas);
      drawWaveform(canvas, media.peaks, clip.trimIn / media.duration, clip.trimOut / media.duration);
    }

    const labelText = isText ? (clip.text || 'Text') : (media?.name || 'Clip');
    const label = createEl('span', { className: 'clip-block__label', text: labelText });
    el.appendChild(label);

    const leftHandle = createEl('div', { className: 'clip-block__handle clip-block__handle--left' });
    const rightHandle = createEl('div', { className: 'clip-block__handle clip-block__handle--right' });
    el.appendChild(leftHandle);
    el.appendChild(rightHandle);

    el.addEventListener('pointerdown', (e) => this._onClipPointerDown(e, clip, el));
    leftHandle.addEventListener('pointerdown', (e) => this._onHandlePointerDown(e, clip, el, 'in'));
    rightHandle.addEventListener('pointerdown', (e) => this._onHandlePointerDown(e, clip, el, 'out'));

    return el;
  }

  _updateSelectionStyles() {
    const selectedId = stateStore.get('selectedClipId');
    for (const [clipId, el] of this._clipEls) {
      el.classList.toggle('is-selected', clipId === selectedId);
    }
  }

  // ---- Move (drag clip body) ----------------------------------------------

  _onClipPointerDown(e, clip, el) {
    if (e.target.classList.contains('clip-block__handle')) return;
    e.stopPropagation();
    stateStore.set({ selectedClipId: clip.id });

    const pxPerSec = this.getPxPerSec();
    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const startTimelineStart = clip.timelineStart;
    const duration = clipDuration(clip);

    const others = this.track.clips.filter((c) => c.id !== clip.id);
    const prevEnd = Math.max(0, ...others.filter((c) => clipEnd(c) <= startTimelineStart + 1e-6).map(clipEnd), 0);
    const nextStarts = others.filter((c) => c.timelineStart >= startTimelineStart + duration - 1e-6).map((c) => c.timelineStart);
    const nextStart = nextStarts.length ? Math.min(...nextStarts) : Infinity;

    const lanes = this.getAllLanes ? this.getAllLanes() : [{ trackId: this.track.id, laneEl: this.laneEl }];

    let pendingStart = startTimelineStart;
    let targetTrackId = this.track.id;

    el.classList.add('is-dragging');

    const onMove = (ev) => {
      const deltaSeconds = (ev.clientX - startClientX) / pxPerSec;
      let newStart = startTimelineStart + deltaSeconds;
      if (targetTrackId === this.track.id) {
        newStart = Math.max(0, Math.max(prevEnd, Math.min(newStart, nextStart - duration)));
      } else {
        newStart = Math.max(0, newStart); // authoritative collision-avoidance happens on drop, against the actual target lane
      }
      pendingStart = newStart;
      el.style.left = `${newStart * pxPerSec}px`;

      // Vertical: purely visual "lift" following the pointer...
      el.style.transform = `translateY(${ev.clientY - startClientY}px)`;

      // ...and independently, hit-test which lane the pointer is actually over.
      const hovered = lanes.find(({ laneEl }) => {
        const rect = laneEl.getBoundingClientRect();
        return ev.clientY >= rect.top && ev.clientY < rect.bottom;
      });
      targetTrackId = hovered ? hovered.trackId : this.track.id;

      lanes.forEach(({ laneEl, trackId }) => {
        laneEl.classList.toggle('is-drag-over', trackId === targetTrackId && trackId !== this.track.id);
      });
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      el.classList.remove('is-dragging');
      el.style.transform = '';
      lanes.forEach(({ laneEl }) => laneEl.classList.remove('is-drag-over'));
      projectModel.moveClipToTrack(clip.id, targetTrackId, pendingStart);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp, { once: true });
  }

  // ---- Trim (drag left/right edge) -----------------------------------------

  _onHandlePointerDown(e, clip, el, edge) {
    e.stopPropagation();
    e.preventDefault();
    stateStore.set({ selectedClipId: clip.id });

    const pxPerSec = this.getPxPerSec();
    const startClientX = e.clientX;
    const startTimelineStart = clip.timelineStart;
    const startDuration = clipDuration(clip);
    const others = this.track.clips.filter((c) => c.id !== clip.id);

    const prevEnd = Math.max(0, ...others.filter((c) => clipEnd(c) <= startTimelineStart + 1e-6).map(clipEnd), 0);
    const nextStarts = others.filter((c) => c.timelineStart >= startTimelineStart + startDuration - 1e-6).map((c) => c.timelineStart);
    const nextStart = nextStarts.length ? Math.min(...nextStarts) : Infinity;

    let pendingEdgeTime = edge === 'in' ? startTimelineStart : startTimelineStart + startDuration;

    const onMove = (ev) => {
      const deltaSeconds = (ev.clientX - startClientX) / pxPerSec;
      if (edge === 'in') {
        const maxStart = startTimelineStart + startDuration - 0.05;
        const newStart = Math.max(prevEnd, Math.min(startTimelineStart + deltaSeconds, maxStart));
        pendingEdgeTime = newStart;
        el.style.left = `${newStart * pxPerSec}px`;
        el.style.width = `${Math.max((startTimelineStart + startDuration - newStart) * pxPerSec, 6)}px`;
      } else {
        const minEnd = startTimelineStart + 0.05;
        const maxEnd = Number.isFinite(nextStart) ? nextStart : Infinity;
        const newEnd = Math.min(Math.max(startTimelineStart + startDuration + deltaSeconds, minEnd), maxEnd);
        pendingEdgeTime = newEnd;
        el.style.width = `${Math.max((newEnd - startTimelineStart) * pxPerSec, 6)}px`;
      }
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      projectModel.trimClip(clip.id, edge, pendingEdgeTime);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp, { once: true });
  }

  // ---- Drop target (add new clip from media panel) --------------------------

  _bindDropTarget() {
    this.laneEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      this.laneEl.classList.add('is-drag-over');
    });
    this.laneEl.addEventListener('dragleave', () => {
      this.laneEl.classList.remove('is-drag-over');
    });
    this.laneEl.addEventListener('drop', (e) => {
      e.preventDefault();
      this.laneEl.classList.remove('is-drag-over');

      const mediaId = e.dataTransfer.getData('text/plain');
      const media = projectModel.getMedia(mediaId);
      if (!media) return;

      const pxPerSec = this.getPxPerSec();
      const rect = this.laneEl.getBoundingClientRect();
      const dropTime = Math.max(0, (e.clientX - rect.left) / pxPerSec);

      const clip = projectModel.addClip(this.track.id, {
        mediaId: media.id,
        timelineStart: dropTime,
        trimIn: 0,
        trimOut: media.duration,
        type: media.kind === 'audio' ? 'audio' : media.kind === 'image' ? 'image' : 'video',
      });
      if (clip) stateStore.set({ selectedClipId: clip.id });
    });
  }
}
