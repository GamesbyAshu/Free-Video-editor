/**
 * Timeline.js
 * Owns the stack of video layers (tracks), renders the ruler, coordinates
 * the playhead and zoom, drives the preview (playhead → front-most active
 * clip → <video> element), global transport controls, and the clip
 * properties panel.
 */
import { qs, qsa, createEl, escapeHtml, collapsibleSection, toggleSectionCollapsed, bindScrubInput } from '../utils/dom.js';
import { eventBus } from '../core/EventBus.js';
import { stateStore } from '../core/StateStore.js';
import { projectModel } from '../core/ProjectModel.js';
import { Track } from './Track.js';
import { clipEnd, clipDuration, getAnimatedTransform, FONT_OPTIONS } from './Clip.js';
import { EASING_OPTIONS } from '../effects/EasingFunctions.js';
import { computeFadeVolume } from '../audio/AudioClip.js';
import { applyChromaKey, hexToRgb } from '../effects/ChromaKey.js';
import { hexToRgba } from '../utils/color.js';

const MIN_ZOOM_PX = 10;
const MAX_ZOOM_PX = 160;
const MIN_DURATION_S = 60;
const RESYNC_THRESHOLD_S = 0.2;
const MAX_CHROMA_DIM = 1280; // cap the chroma-key canvas's processing resolution so the per-pixel pass stays real-time

// Reuses the existing track-type color tokens as a cycling per-layer palette.
const LAYER_COLORS = ['var(--track-video)', 'var(--track-image)', 'var(--track-text)', 'var(--track-audio)'];

export class Timeline {
  constructor() {
    this.rulerEl = qs('#timeline-ruler');
    this.tracksEl = qs('#timeline-tracks');
    this.headersEl = qs('#timeline-track-headers');
    this.playheadEl = qs('#playhead');
    this.previewCanvas = qs('#preview-canvas');
    this.propertiesPanel = qs('#properties');

    // Editing-only aid for the "Pivot Point" property — lives entirely in
    // this DOM preview, never touches the export renderer (FFmpegEngine.js
    // composites frames on its own offscreen canvas from project data, not
    // from this element tree), so it can never end up in an exported video.
    this.pivotIndicatorEl = createEl('div', { className: 'pivot-indicator' });
    this.pivotIndicatorEl.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M12 2v6M12 16v6M2 12h6M16 12h6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="2"/></svg>';
    this.pivotIndicatorEl.style.display = 'none';
    this.previewCanvas.appendChild(this.pivotIndicatorEl);

    this.playBtnHeader = qs('#btn-play');
    this.playBtnPreview = qs('.preview-controls .icon-btn--lg');
    this.timecodeDisplay = qs('#timecode');
    this.volumeSlider = qs('.volume-control input[type="range"]');
    this.jumpStartBtn = qs('.preview-controls [title="Jump to start"]');
    this.jumpEndBtn = qs('.preview-controls [title="Jump to end"]');

    this.addTrackBtn = qs('.timeline__toolbar [title="Add track"]');
    this.splitBtn = qs('.timeline__toolbar [title="Split (X)"]');
    this.headerSplitBtn = qs('.toolbar__section--transport [title="Split at playhead (X)"]');
    this.duplicateBtn = qs('.timeline__toolbar [title="Duplicate (Ctrl+D)"]');
    this.deleteBtn = qs('.timeline__toolbar [title="Delete (Del)"]');
    this.zoomSlider = qs('.zoom-slider');
    this.zoomOutBtn = qs('.timeline__toolbar-group--zoom [title="Zoom out"]');
    this.zoomInBtn = qs('.timeline__toolbar-group--zoom [title="Zoom in"]');

    this._activeLayers = new Map(); // trackId -> { clip, wrapperEl, videoEl }
    this._playbackRafId = null;
    this._lastTickTimestamp = 0;
    this._trackEntries = new Map(); // trackId -> { track, headerEl, laneEl, controller }

    // Unsaved Transform/Opacity edits while the "Animation" keyframe editor
    // is open on a clip — previewed live in the canvas (see
    // _previewDraftTransform) but not written to clip.keyframes until
    // "Save Keyframe" is clicked. Abandoned (not applied) the moment the
    // playhead moves or the selection changes, since a draft only makes
    // sense at the exact moment it was made for.
    this._keyframeDraft = null;

    // In-memory clipboard for Ctrl+C/Ctrl+V — a deep-cloned snapshot of a
    // clip's properties (see ProjectModel.insertClipCopy), independent of
    // the original clip's continued existence.
    this._clipboardClip = null;

    this._bindToolbar();
    this._bindTransport();
    this._bindRulerScrub();
    this._bindKeyboard();

    stateStore.subscribe('playheadTime', (t) => this._onPlayheadChanged(t));
    stateStore.subscribe('selectedClipId', (id) => this._onSelectionChanged(id));
    stateStore.subscribe('isPlaying', () => this._updatePlayButtonUI());
    stateStore.subscribe('zoomPxPerSec', () => this._trackEntries.forEach((entry) => entry.controller.render()));

    eventBus.on('track:added', () => this._renderTracks());
    eventBus.on('track:removed', () => this._renderTracks());
    eventBus.on('project:loaded', () => this._renderTracks());
    // Catches updates made outside the properties panel (e.g. the Effects
    // panel's one-click presets), which otherwise wouldn't repaint the live
    // preview until the playhead next moved.
    eventBus.on('clip:updated', (clip) => this._refreshLayerIfActive(clip));

    // Delegated so it survives the properties panel's innerHTML being
    // replaced wholesale on every re-render (by Timeline.js or by
    // videoImporter.js's raw-media preview) — bound once to the panel
    // itself rather than to any section inside it.
    this.propertiesPanel.addEventListener('click', (e) => {
      const header = e.target.closest('.prop-section__header');
      if (!header) return;
      if (e.target.closest('button, input, select, label')) return; // let controls inside the header (Reset, enable checkbox) work normally
      const section = header.closest('.prop-section');
      if (!section) return;
      const collapsed = toggleSectionCollapsed(section.dataset.sectionTitle);
      section.classList.toggle('is-collapsed', collapsed);
    });

    // Closes the "+ Add Property" dropdown on an outside click — a single
    // document-level listener added once here, rather than per-render.
    document.addEventListener('click', (e) => {
      const menu = qs('#prop-add-menu');
      if (!menu || menu.style.display === 'none') return;
      if (e.target.closest('.prop-add')) return;
      menu.style.display = 'none';
    });

    this._renderTracks();
    this._onSelectionChanged(null);
  }

  // ---- Track / ruler / duration ----------------------------------------------

  /** Rebuilds the header+lane DOM to match `projectModel.tracks` (order = stacking order). */
  _renderTracks() {
    const currentIds = new Set(projectModel.tracks.map((t) => t.id));

    for (const [id, entry] of [...this._trackEntries]) {
      if (!currentIds.has(id)) {
        entry.headerEl.remove();
        entry.laneEl.remove();
        this._trackEntries.delete(id);
      }
    }

    projectModel.tracks.forEach((track) => {
      let entry = this._trackEntries.get(track.id);
      if (!entry) {
        entry = this._createTrackEntry(track);
        this._trackEntries.set(track.id, entry);
      }
      this.headersEl.appendChild(entry.headerEl); // re-appending an attached node moves it — this is how reordering happens
      this.tracksEl.appendChild(entry.laneEl);
    });

    this.tracksEl.appendChild(this.playheadEl); // keep the playhead as the last (topmost) child

    const removable = projectModel.tracks.length > 1;
    this._trackEntries.forEach((entry) => {
      entry.removeBtn.disabled = !removable;
    });

    this._onTrackChanged();
  }

  _createTrackEntry(track) {
    const color = LAYER_COLORS[(track.layerNumber - 1) % LAYER_COLORS.length];

    const headerEl = createEl('div', { className: 'track-header' });
    const swatch = createEl('span', { className: 'track-header__swatch' });
    swatch.style.background = color;
    const label = createEl('span', { className: 'track-header__label', text: `Layer ${track.layerNumber}` });
    const removeBtn = createEl('button', { className: 'track-header__remove', attrs: { title: 'Remove layer', type: 'button' } });
    removeBtn.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
    removeBtn.addEventListener('click', () => projectModel.removeTrack(track.id));
    headerEl.append(swatch, label, removeBtn);

    const laneEl = createEl('div', { className: 'track track--video' });
    laneEl.dataset.trackId = track.id;
    laneEl.style.setProperty('--layer-color', color);

    const controller = new Track({
      laneEl,
      track,
      getPxPerSec: () => stateStore.get('zoomPxPerSec'),
      onChange: () => this._onTrackChanged(),
      getAllLanes: () => [...this._trackEntries.values()].map((e) => ({ trackId: e.track.id, laneEl: e.laneEl })),
    });

    return { track, headerEl, laneEl, removeBtn, controller };
  }

  _onTrackChanged() {
    this._recomputeDurationAndRuler();
    this._syncPreviewToPlayhead(stateStore.get('playheadTime'));
  }

  _getContentDuration() {
    return projectModel.getTotalDuration();
  }

  _recomputeDurationAndRuler() {
    const pxPerSec = stateStore.get('zoomPxPerSec');
    const duration = Math.max(MIN_DURATION_S, this._getContentDuration() + 5);
    const widthPx = duration * pxPerSec;

    this.tracksEl.style.width = `${widthPx}px`;
    qsa('.track', this.tracksEl).forEach((t) => {
      t.style.width = `${widthPx}px`;
    });
    this.rulerEl.style.width = `${widthPx}px`;

    this._renderRulerTicks(duration, pxPerSec);
    this._updatePlayheadPosition(stateStore.get('playheadTime'));
  }

  _renderRulerTicks(duration, pxPerSec) {
    this.rulerEl.innerHTML = '';

    let interval = 1;
    if (pxPerSec < 15) interval = 10;
    else if (pxPerSec < 30) interval = 5;
    else if (pxPerSec < 60) interval = 2;

    for (let t = 0; t <= duration; t += interval) {
      const tick = createEl('div', { className: 'ruler-tick' });
      tick.style.left = `${t * pxPerSec}px`;
      tick.appendChild(createEl('span', { className: 'ruler-tick__label', text: this._formatShortTime(t) }));
      this.rulerEl.appendChild(tick);
    }
  }

  _formatShortTime(seconds) {
    const mins = Math.floor(seconds / 60).toString().padStart(2, '0');
    const secs = Math.floor(seconds % 60).toString().padStart(2, '0');
    return `${mins}:${secs}`;
  }

  _formatTimecode(seconds) {
    const hrs = Math.floor(seconds / 3600).toString().padStart(2, '0');
    const mins = Math.floor((seconds % 3600) / 60).toString().padStart(2, '0');
    const secs = Math.floor(seconds % 60).toString().padStart(2, '0');
    const frames = Math.floor((seconds % 1) * 30).toString().padStart(2, '0');
    return `${hrs}:${mins}:${secs}:${frames}`;
  }

  // ---- Playhead / scrubbing ------------------------------------------------

  _bindRulerScrub() {
    const seekFromClientX = (clientX) => {
      const rect = this.rulerEl.getBoundingClientRect();
      const pxPerSec = stateStore.get('zoomPxPerSec');
      const time = Math.max(0, (clientX - rect.left) / pxPerSec);
      if (stateStore.get('isPlaying')) this._stopPlayback();
      stateStore.set({ playheadTime: time });
    };

    const startScrub = (e) => {
      seekFromClientX(e.clientX);
      const onMove = (ev) => seekFromClientX(ev.clientX);
      const onUp = () => window.removeEventListener('pointermove', onMove);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp, { once: true });
    };

    this.rulerEl.addEventListener('pointerdown', startScrub);

    // Clicking empty track space also scrubs (and deselects any clip).
    this.tracksEl.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.clip-block')) return;
      stateStore.set({ selectedClipId: null });
      startScrub(e);
    });
  }

  _updatePlayheadPosition(time) {
    const pxPerSec = stateStore.get('zoomPxPerSec');
    this.playheadEl.style.setProperty('--playhead-x', `${time * pxPerSec}px`);
  }

  _onPlayheadChanged(time) {
    this._keyframeDraft = null; // an unsaved keyframe edit only makes sense at the moment it was made for
    this._updatePlayheadPosition(time);
    this._updateTimecodeDisplay(time);
    this._syncPreviewToPlayhead(time);
  }

  _updateTimecodeDisplay(time) {
    const total = this._getContentDuration();
    this.timecodeDisplay.innerHTML = `${this._formatTimecode(time)} <span class="timecode__sep">/</span> ${this._formatTimecode(total)}`;
  }

  // ---- Preview engine (composites every active layer, front-most on top) ----

  _syncPreviewToPlayhead(time) {
    const activeByTrack = new Map();
    for (const track of projectModel.tracks) {
      const clip = track.clips.find((c) => time >= c.timelineStart && time < clipEnd(c));
      if (clip) activeByTrack.set(track.id, clip);
    }

    // Drop layers whose clip no longer covers this time (ended, moved, deleted, ...).
    for (const [trackId, layer] of [...this._activeLayers]) {
      if (activeByTrack.get(trackId)?.id !== layer.clip.id) {
        layer.videoEl?.pause();
        layer.wrapperEl.remove();
        this._activeLayers.delete(trackId);
      }
    }

    if (activeByTrack.size === 0) {
      this._showPlaceholder();
      this._setTransportEnabled(false);
      return;
    }

    if (this.previewCanvas.querySelector('.preview-canvas__placeholder')) {
      this.previewCanvas.innerHTML = '';
      this.previewCanvas.appendChild(this.pivotIndicatorEl);
    }

    // Reverse track order so the front-most (index 0) layer paints last (on top).
    [...projectModel.tracks].reverse().forEach((track) => {
      const clip = activeByTrack.get(track.id);
      if (!clip) return;

      let layer = this._activeLayers.get(track.id);
      if (!layer) {
        if (clip.type === 'text') {
          layer = this._createTextLayer(clip);
        } else {
          const media = projectModel.getMedia(clip.mediaId);
          if (!media) return;
          if (clip.type === 'audio') layer = this._createAudioLayer(clip, media, time);
          else if (clip.type === 'image') layer = this._createImageLayer(clip, media);
          else layer = this._createVideoLayer(clip, media, time);
        }
        this._activeLayers.set(track.id, layer);
      } else {
        this._applyLayerStyle(layer, clip);
        this._seekLayerIfNeeded(layer, clip, time);
      }
      this.previewCanvas.appendChild(layer.wrapperEl); // re-append moves it, fixing stacking order
    });

    this._setTransportEnabled(true);
  }

  _showPlaceholder() {
    this._activeLayers.forEach((layer) => layer.videoEl?.pause());
    this._activeLayers.clear();
    this.previewCanvas.innerHTML = `
      <div class="preview-canvas__placeholder">
        <svg viewBox="0 0 24 24" width="40" height="40"><path d="M8 5.5v13l11-6.5-11-6.5Z" fill="currentColor" opacity="0.35"/></svg>
        <p>Nothing at the playhead</p>
        <span>Drag a clip onto a video layer, or move the playhead over one.</span>
      </div>
    `;
    this.previewCanvas.appendChild(this.pivotIndicatorEl);
  }

  _createVideoLayer(clip, media, time) {
    const wrapperEl = createEl('div', { className: 'preview-layer' });
    const videoEl = document.createElement('video');
    videoEl.className = 'preview-layer__video';
    videoEl.src = media.url;
    videoEl.volume = this.volumeSlider ? this.volumeSlider.value / 100 : 0.8;
    wrapperEl.appendChild(videoEl);

    // Chroma key needs a per-pixel pass, so keyed clips render into this
    // canvas (drawn from the video each frame) instead of showing the
    // <video> element directly. Both stay in the DOM and share identical
    // sizing/crop/rotation styling — _applyLayerStyle just toggles which
    // one is visible, so switching the toggle never changes layout.
    const canvasEl = document.createElement('canvas');
    canvasEl.className = 'preview-layer__video';
    canvasEl.style.display = 'none';
    wrapperEl.appendChild(canvasEl);

    const layer = { clip, wrapperEl, videoEl, canvasEl, canvasCtx: canvasEl.getContext('2d', { willReadFrequently: true }) };

    // Applied immediately (crop/rotation/pivot/chroma-toggle are plain CSS —
    // they don't need the video to be loaded) so the very first visible
    // frame is already styled, instead of flashing the raw, unstyled clip
    // until 'loadedmetadata' fires moments later.
    this._applyLayerStyle(layer, clip);

    videoEl.addEventListener('loadedmetadata', () => {
      this._applyLayerStyle(layer, clip);
      this._seekLayerIfNeeded(layer, clip, time, true);
      if (stateStore.get('isPlaying')) videoEl.play();
    });

    // Catches the paused/scrubbing case: _applyLayerStyle draws whatever
    // frame is currently decoded *before* a seek's new frame has arrived
    // (seeking is async), so redraw once more when the browser confirms
    // the new frame is actually ready.
    videoEl.addEventListener('seeked', () => this._drawChromaFrame(layer));

    return layer;
  }

  /** Draws the video's current frame into its chroma-key canvas and keys out `clip.chromaKeyColor`. No-op if chroma key is off or no frame is decoded yet. */
  _drawChromaFrame(layer) {
    const { videoEl, canvasEl, canvasCtx, clip } = layer;
    if (!clip.chromaKeyEnabled || videoEl.readyState < videoEl.HAVE_CURRENT_DATA) return;

    const vw = videoEl.videoWidth;
    const vh = videoEl.videoHeight;
    if (!vw || !vh) return;

    const scale = Math.min(1, MAX_CHROMA_DIM / Math.max(vw, vh));
    const w = Math.max(1, Math.round(vw * scale));
    const h = Math.max(1, Math.round(vh * scale));
    if (canvasEl.width !== w || canvasEl.height !== h) {
      canvasEl.width = w;
      canvasEl.height = h;
    }

    canvasCtx.drawImage(videoEl, 0, 0, w, h);
    const frame = canvasCtx.getImageData(0, 0, w, h);
    applyChromaKey(frame, hexToRgb(clip.chromaKeyColor), clip.chromaKeySimilarity, clip.chromaKeySmoothness);
    canvasCtx.putImageData(frame, 0, 0);
  }

  /** Images are static, so unlike _createVideoLayer there's no playback to
   * wire up — just load once and draw the chroma-key canvas once it's ready. */
  _createImageLayer(clip, media) {
    const wrapperEl = createEl('div', { className: 'preview-layer' });
    const imgEl = document.createElement('img');
    imgEl.className = 'preview-layer__video';
    imgEl.src = media.url;
    wrapperEl.appendChild(imgEl);

    const canvasEl = document.createElement('canvas');
    canvasEl.className = 'preview-layer__video';
    canvasEl.style.display = 'none';
    wrapperEl.appendChild(canvasEl);

    const layer = { clip, wrapperEl, imgEl, canvasEl, canvasCtx: canvasEl.getContext('2d', { willReadFrequently: true }) };

    // Same reasoning as _createVideoLayer: apply immediately so the crop/
    // rotation/pivot/chroma-toggle are already in place before the image
    // has even decoded, rather than flashing the raw image first.
    this._applyLayerStyle(layer, clip);

    imgEl.addEventListener('load', () => {
      this._applyLayerStyle(layer, clip);
    });

    return layer;
  }

  /** Draws the image into its chroma-key canvas and keys out `clip.chromaKeyColor`. No-op if chroma key is off or the image hasn't decoded yet. */
  _drawChromaImageFrame(layer) {
    const { imgEl, canvasEl, canvasCtx, clip } = layer;
    if (!clip.chromaKeyEnabled || !imgEl.complete || !imgEl.naturalWidth) return;

    const iw = imgEl.naturalWidth;
    const ih = imgEl.naturalHeight;
    const scale = Math.min(1, MAX_CHROMA_DIM / Math.max(iw, ih));
    const w = Math.max(1, Math.round(iw * scale));
    const h = Math.max(1, Math.round(ih * scale));
    if (canvasEl.width !== w || canvasEl.height !== h) {
      canvasEl.width = w;
      canvasEl.height = h;
    }

    canvasCtx.drawImage(imgEl, 0, 0, w, h);
    const frame = canvasCtx.getImageData(0, 0, w, h);
    applyChromaKey(frame, hexToRgb(clip.chromaKeyColor), clip.chromaKeySimilarity, clip.chromaKeySmoothness);
    canvasCtx.putImageData(frame, 0, 0);
  }

  /** Audio has nothing to paint, so its layer is a hidden wrapper around an
   * <audio> element — kept in `layer.videoEl` so the shared play/pause/seek
   * transport code (which only knows about `videoEl`) works for it too. */
  _createAudioLayer(clip, media, time) {
    const wrapperEl = createEl('div', { className: 'preview-layer preview-layer--audio' });
    wrapperEl.style.display = 'none';
    const audioEl = document.createElement('audio');
    audioEl.src = media.url;
    wrapperEl.appendChild(audioEl);

    const layer = { clip, wrapperEl, videoEl: audioEl };

    audioEl.addEventListener('loadedmetadata', () => {
      this._applyLayerStyle(layer, clip);
      this._seekLayerIfNeeded(layer, clip, time, true);
      if (stateStore.get('isPlaying')) audioEl.play();
    });

    return layer;
  }

  _createTextLayer(clip) {
    const wrapperEl = createEl('div', { className: 'preview-layer preview-layer--text' });
    const textEl = createEl('div', { className: 'preview-text' });
    const textBoxEl = createEl('span', { className: 'preview-text__box' });
    textEl.appendChild(textBoxEl);
    wrapperEl.appendChild(textEl);

    const layer = { clip, wrapperEl, textEl, textBoxEl };
    this._applyLayerStyle(layer, clip);
    return layer;
  }

  /** Interpolates position/rotation/scale/opacity at the current playhead. */
  _getAnimatedTransform(clip) {
    return getAnimatedTransform(clip, stateStore.get('playheadTime'));
  }

  /**
   * @param {Object} [transformOverride]  Bypasses the real interpolated
   *        transform with an explicit one — used only to preview an
   *        unsaved keyframe draft (see _previewDraftTransform) without
   *        writing anything to the clip.
   */
  _applyLayerStyle(layer, clip, transformOverride) {
    const { x, y, rotation, scale, opacity } = transformOverride || this._getAnimatedTransform(clip);
    layer.wrapperEl.style.transform = `translate(${x}%, ${y}%) scale(${scale})`;
    layer.wrapperEl.style.opacity = opacity;

    // Video/image rotate and scale around a custom pivot (default: frame
    // center, i.e. unchanged from before this existed) rather than always
    // the frame's own center — see the "Pivot Point" property. Both the
    // wrapper (translate+scale) and the rotating inner element need the
    // *same* transform-origin for rotation and scale to pivot from the
    // same absolute point, since both boxes are identically frame-sized.
    let pivotOrigin = '';
    if (clip.type === 'video' || clip.type === 'image') {
      const pivot = clip.pivot || { x: 50, y: 50 };
      pivotOrigin = `${pivot.x}% ${pivot.y}%`;
    }
    layer.wrapperEl.style.transformOrigin = pivotOrigin;

    if (clip.type === 'text') {
      layer.textBoxEl.textContent = clip.text;
      layer.textBoxEl.style.transform = `rotate(${rotation}deg)`;
      layer.textBoxEl.style.background = clip.bgEnabled ? hexToRgba(clip.bgColor, clip.bgOpacity) : 'transparent';
      layer.textBoxEl.style.textShadow = clip.outline
        ? '-2px -2px 0 #000, 2px -2px 0 #000, -2px 2px 0 #000, 2px 2px 0 #000'
        : 'none';

      layer.textEl.style.fontSize = `${clip.fontSize}cqh`;
      layer.textEl.style.fontFamily = clip.fontFamily;
      layer.textEl.style.color = clip.color;
      layer.textEl.style.fontWeight = clip.bold ? '700' : '400';
      layer.textEl.style.fontStyle = clip.italic ? 'italic' : 'normal';
      layer.textEl.style.textAlign = clip.align;
      layer.textEl.style.justifyContent = { left: 'flex-start', center: 'center', right: 'flex-end' }[clip.align] || 'center';
      return;
    }

    if (clip.type === 'image') {
      const { top, right, bottom, left } = clip.crop;
      const transform = `rotate(${rotation}deg)`;
      const clipPath = `inset(${top}% ${right}% ${bottom}% ${left}%)`;
      layer.imgEl.style.transform = transform;
      layer.imgEl.style.transformOrigin = pivotOrigin;
      layer.imgEl.style.clipPath = clipPath;
      layer.canvasEl.style.transform = transform;
      layer.canvasEl.style.transformOrigin = pivotOrigin;
      layer.canvasEl.style.clipPath = clipPath;

      layer.imgEl.style.display = clip.chromaKeyEnabled ? 'none' : '';
      layer.canvasEl.style.display = clip.chromaKeyEnabled ? '' : 'none';
      if (clip.chromaKeyEnabled) this._drawChromaImageFrame(layer);
      return;
    }

    const masterVolume = this.volumeSlider ? this.volumeSlider.value / 100 : 0.8;

    if (clip.type === 'audio') {
      const duration = clipDuration(clip);
      const localTime = stateStore.get('playheadTime') - clip.timelineStart;
      layer.videoEl.muted = clip.muted;
      layer.videoEl.volume = clip.muted ? 0 : masterVolume * computeFadeVolume(clip, localTime, duration);
      return;
    }

    layer.videoEl.muted = clip.muted;
    // clip.volume can go up to 200% (2.0) but HTMLMediaElement.volume must
    // stay within [0,1] or the browser throws a RangeError on assignment —
    // clamp, same as computeFadeVolume already does for audio clips.
    layer.videoEl.volume = clip.muted ? 0 : Math.max(0, Math.min(1, masterVolume * clip.volume));
    layer.videoEl.playbackRate = clip.speed;
    layer.videoEl.defaultPlaybackRate = clip.speed;

    const { top, right, bottom, left } = clip.crop;
    const transform = `rotate(${rotation}deg)`;
    const clipPath = `inset(${top}% ${right}% ${bottom}% ${left}%)`;
    layer.videoEl.style.transform = transform;
    layer.videoEl.style.transformOrigin = pivotOrigin;
    layer.videoEl.style.clipPath = clipPath;
    layer.canvasEl.style.transform = transform;
    layer.canvasEl.style.transformOrigin = pivotOrigin;
    layer.canvasEl.style.clipPath = clipPath;

    layer.videoEl.style.display = clip.chromaKeyEnabled ? 'none' : '';
    layer.canvasEl.style.display = clip.chromaKeyEnabled ? '' : 'none';
    if (clip.chromaKeyEnabled) this._drawChromaFrame(layer);
  }

  _seekLayerIfNeeded(layer, clip, time, forceOverride = false) {
    if (clip.type === 'text' || clip.type === 'image') return; // nothing to seek — no playback position
    const v = layer.videoEl;
    const desiredLocal = Math.max(0, clip.trimIn + (time - clip.timelineStart) * clip.speed);
    const force = forceOverride || !stateStore.get('isPlaying');
    if (force || Math.abs(v.currentTime - desiredLocal) > RESYNC_THRESHOLD_S) {
      v.currentTime = desiredLocal;
    }
  }

  /** Reapplies style/seek for a clip's layer, if that clip is currently the active one on its track. */
  _refreshLayerIfActive(clip) {
    const layer = this._activeLayers.get(clip.trackId);
    if (layer && layer.clip.id === clip.id) {
      this._applyLayerStyle(layer, clip);
      this._seekLayerIfNeeded(layer, clip, stateStore.get('playheadTime'));
    }
  }

  /** The value Transform/Opacity fields show while editing a keyframe: the in-progress draft if there is one, else whatever's actually interpolated at the playhead right now. */
  _getDraftOrInterpolated(clip) {
    return this._keyframeDraft || this._getAnimatedTransform(clip);
  }

  /** Live-previews an unsaved keyframe draft in the canvas, if this clip is the one currently on-screen. Never touches clip data — see _saveKeyframeAtPlayhead for that. */
  _previewDraftTransform(clip) {
    const layer = this._activeLayers.get(clip.trackId);
    if (layer && layer.clip.id === clip.id && this._keyframeDraft) {
      this._applyLayerStyle(layer, clip, this._keyframeDraft);
    }
  }

  /** Merges a partial change into the draft (seeded from the current interpolated value the first time) and live-previews it. */
  _updateKeyframeDraft(clip, patch) {
    this._keyframeDraft = { ...this._getDraftOrInterpolated(clip), ...patch };
    this._previewDraftTransform(clip);
  }

  /**
   * Inserts (or, if one already exists within a fraction of a second,
   * updates) a keyframe at `localTime` (seconds since the clip's own
   * start), using the current draft/interpolated x/y/rotation/scale/opacity
   * and the given easing. Clears the draft afterward — it's now real data.
   */
  _saveKeyframeAt(clip, localTime, easing) {
    const clampedTime = Math.max(0, Math.min(clipDuration(clip), localTime));
    const values = this._getDraftOrInterpolated(clip);
    const existing = (clip.keyframes || []).slice();
    const idx = existing.findIndex((k) => Math.abs(k.time - clampedTime) < 0.03);
    const newKeyframe = { time: clampedTime, x: values.x, y: values.y, rotation: values.rotation, scale: values.scale, opacity: values.opacity, easing };
    if (idx >= 0) existing[idx] = newKeyframe;
    else existing.push(newKeyframe);
    existing.sort((a, b) => a.time - b.time);

    this._keyframeDraft = null;
    const updated = projectModel.updateClipProps(clip.id, { keyframes: existing });
    this._refreshLayerIfActive(updated);
    this._renderClipProperties(updated);
  }

  /** Saves at the current playhead's position within the clip — see _saveKeyframeAt. */
  _saveKeyframeAtPlayhead(clip, easing) {
    this._saveKeyframeAt(clip, stateStore.get('playheadTime') - clip.timelineStart, easing);
  }

  /** The Animation section's Easing dropdown, if that property is currently added — else 'linear'. */
  _currentEasingSelection() {
    return qs('#prop-easing')?.value || 'linear';
  }

  /** A start (0s) + end (clip duration) keyframe pair, both holding the clip's current static pose — so a freshly-animated (or Clear All'd) clip always has its two bookends, no motion until the user changes one. */
  _seedAnimationKeyframes(clip) {
    const pose = { x: clip.startPosition.x, y: clip.startPosition.y, rotation: clip.startRotation, scale: clip.startScale, opacity: clip.startOpacity };
    return [
      { time: 0, ...pose, easing: 'linear' },
      { time: clipDuration(clip), ...pose, easing: 'linear' },
    ];
  }

  /** Removes one keyframe (matched by its exact time) and re-renders. */
  _deleteKeyframe(clip, time) {
    const keyframes = (clip.keyframes || []).filter((k) => k.time !== time);
    this._keyframeDraft = null;
    const updated = projectModel.updateClipProps(clip.id, { keyframes });
    this._refreshLayerIfActive(updated);
    this._renderClipProperties(updated);
  }

  _formatKeyframeTime(seconds) {
    return `${seconds.toFixed(2)}s`;
  }

  _setTransportEnabled(enabled) {
    qsa('.preview-controls button, .preview-controls input').forEach((ctrl) => {
      ctrl.disabled = !enabled;
    });
    this.playBtnHeader.disabled = !enabled;
  }

  // ---- Transport (play/pause, jump, volume) --------------------------------

  _bindTransport() {
    const toggle = () => this._togglePlayPause();
    this.playBtnHeader.addEventListener('click', toggle);
    this.playBtnPreview.addEventListener('click', toggle);

    this.jumpStartBtn?.addEventListener('click', () => {
      if (stateStore.get('isPlaying')) this._stopPlayback();
      stateStore.set({ playheadTime: 0 });
    });
    this.jumpEndBtn?.addEventListener('click', () => {
      const end = Math.max(0, this._getContentDuration() - 0.05);
      if (stateStore.get('isPlaying')) this._stopPlayback();
      stateStore.set({ playheadTime: end });
    });
    this.volumeSlider?.addEventListener('input', () => {
      // Re-derive volume per layer (rather than setting it directly) so audio
      // clips' mute/fade envelope stays correct on top of the new master level.
      this._activeLayers.forEach((layer) => this._applyLayerStyle(layer, layer.clip));
    });

    this._setTransportEnabled(false);
  }

  _togglePlayPause() {
    if (stateStore.get('isPlaying')) {
      this._stopPlayback();
      return;
    }

    const totalDuration = this._getContentDuration();
    if (totalDuration <= 0) return; // nothing on the timeline at all

    let time = stateStore.get('playheadTime');
    if (time >= totalDuration) {
      time = 0;
      stateStore.set({ playheadTime: time });
    }

    stateStore.set({ isPlaying: true });
    this._activeLayers.forEach((layer) => layer.videoEl?.play());
    this._lastTickTimestamp = performance.now();
    this._playbackRafId = requestAnimationFrame((now) => this._playbackTick(now));
  }

  _stopPlayback() {
    stateStore.set({ isPlaying: false });
    if (this._playbackRafId) cancelAnimationFrame(this._playbackRafId);
    this._playbackRafId = null;
    this._activeLayers.forEach((layer) => layer.videoEl?.pause());
  }

  _playbackTick(now) {
    if (!stateStore.get('isPlaying')) return;

    const deltaSeconds = (now - this._lastTickTimestamp) / 1000;
    this._lastTickTimestamp = now;

    const totalDuration = this._getContentDuration();
    const nextTime = stateStore.get('playheadTime') + deltaSeconds;

    if (nextTime >= totalDuration) {
      stateStore.set({ playheadTime: totalDuration });
      this._stopPlayback();
      return;
    }

    stateStore.set({ playheadTime: nextTime });
    this._playbackRafId = requestAnimationFrame((t) => this._playbackTick(t));
  }

  _updatePlayButtonUI() {
    const isPlaying = stateStore.get('isPlaying');
    const playIconHTML = '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M8 5.5v13l11-6.5-11-6.5Z" fill="currentColor"/></svg>';
    const pauseIconHTML = '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z" fill="currentColor"/></svg>';
    const icon = isPlaying ? pauseIconHTML : playIconHTML;
    this.playBtnHeader.innerHTML = icon;
    this.playBtnPreview.innerHTML = icon;
  }

  // ---- Toolbar (split / delete / zoom) --------------------------------------

  _bindToolbar() {
    this.addTrackBtn?.addEventListener('click', () => projectModel.addTrack());

    this.splitBtn?.addEventListener('click', () => this._splitSelectedAtPlayhead());
    this.headerSplitBtn?.addEventListener('click', () => this._splitSelectedAtPlayhead());

    this.duplicateBtn?.addEventListener('click', () => this._duplicateSelected());
    this.deleteBtn?.addEventListener('click', () => this._deleteSelected());

    this.zoomSlider?.addEventListener('input', (e) => {
      const px = MIN_ZOOM_PX + (e.target.value / 100) * (MAX_ZOOM_PX - MIN_ZOOM_PX);
      stateStore.set({ zoomPxPerSec: px });
    });
    this.zoomInBtn?.addEventListener('click', () => this._stepZoom(10));
    this.zoomOutBtn?.addEventListener('click', () => this._stepZoom(-10));
  }

  _stepZoom(deltaPct) {
    if (!this.zoomSlider) return;
    const next = Math.min(100, Math.max(0, Number(this.zoomSlider.value) + deltaPct));
    this.zoomSlider.value = String(next);
    const px = MIN_ZOOM_PX + (next / 100) * (MAX_ZOOM_PX - MIN_ZOOM_PX);
    stateStore.set({ zoomPxPerSec: px });
  }

  /** X / toolbar Split — cuts the selected clip in two at the current
   * playhead position (no-ops if the playhead isn't over the clip's
   * interior — see ProjectModel.splitClip) and selects the second half,
   * matching the existing toolbar Split button's behavior. */
  _splitSelectedAtPlayhead() {
    const id = stateStore.get('selectedClipId');
    if (!id) return;
    const result = projectModel.splitClip(id, stateStore.get('playheadTime'));
    if (result) stateStore.set({ selectedClipId: result[1].id });
  }

  _deleteSelected() {
    const id = stateStore.get('selectedClipId');
    if (!id) return;
    // Removing the clip fires 'clip:removed' -> _onTrackChanged -> _syncPreviewToPlayhead,
    // which already diffs out any layer whose clip disappeared.
    projectModel.removeClip(id);
    stateStore.set({ selectedClipId: null });
  }

  /** Ctrl+D / toolbar Duplicate — clones the selected clip onto the same
   * track, placed right after it ends (clamped away from overlap like any
   * other clip placement), and selects the new copy. */
  _duplicateSelected() {
    const id = stateStore.get('selectedClipId');
    const clip = id ? projectModel.getClip(id) : null;
    if (!clip) return;
    const newClip = projectModel.insertClipCopy(clip, clip.trackId, clipEnd(clip));
    if (newClip) stateStore.set({ selectedClipId: newClip.id });
  }

  /** Ctrl+C — snapshots the selected clip's full properties into an
   * in-memory clipboard. Independent of the source clip afterwards (editing
   * or deleting it doesn't change what a later paste produces). */
  _copySelected() {
    const id = stateStore.get('selectedClipId');
    const clip = id ? projectModel.getClip(id) : null;
    if (!clip) return;
    this._clipboardClip = structuredClone(clip);
  }

  /** Ctrl+V — pastes the clipboard clip onto the track it was copied from,
   * at the current playhead position (clamped away from overlap). No-ops
   * if nothing's been copied, or if that track no longer exists. */
  _pasteClipboard() {
    if (!this._clipboardClip) return;
    const newClip = projectModel.insertClipCopy(this._clipboardClip, this._clipboardClip.trackId, stateStore.get('playheadTime'));
    if (newClip) stateStore.set({ selectedClipId: newClip.id });
  }

  _bindKeyboard() {
    window.addEventListener('keydown', (e) => {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();

      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        this._deleteSelected();
      } else if (e.code === 'Space') {
        e.preventDefault();
        this._togglePlayPause();
      } else if (!mod && key === 'x') {
        e.preventDefault();
        this._splitSelectedAtPlayhead();
      } else if (mod && key === 'd') {
        e.preventDefault();
        this._duplicateSelected();
      } else if (mod && key === 'c') {
        e.preventDefault();
        this._copySelected();
      } else if (mod && key === 'v') {
        e.preventDefault();
        this._pasteClipboard();
      }
    });
  }

  // ---- Selection / properties panel -----------------------------------------

  _onSelectionChanged(clipId) {
    if (this.splitBtn) this.splitBtn.disabled = !clipId;
    if (this.headerSplitBtn) this.headerSplitBtn.disabled = !clipId;
    if (this.duplicateBtn) this.duplicateBtn.disabled = !clipId;
    if (this.deleteBtn) this.deleteBtn.disabled = !clipId;

    this._keyframeDraft = null; // a draft belongs to whichever clip was selected when it was made
    const clip = clipId ? projectModel.getClip(clipId) : null;
    this._updatePivotIndicator(clip);
    if (!clip) {
      this._renderEmptyProperties();
      return;
    }
    this._renderClipProperties(clip);
  }

  /** Positions (or hides) the Pivot Point editing aid over the preview canvas. */
  _updatePivotIndicator(clip) {
    const show = clip && (clip.type === 'video' || clip.type === 'image') && (clip.enabledProperties || []).includes('pivot');
    if (!show) {
      this.pivotIndicatorEl.style.display = 'none';
      return;
    }
    const pivot = clip.pivot || { x: 50, y: 50 };
    this.pivotIndicatorEl.style.left = `${pivot.x}%`;
    this.pivotIndicatorEl.style.top = `${pivot.y}%`;
    this.pivotIndicatorEl.style.display = '';
  }

  _renderEmptyProperties() {
    this.propertiesPanel.innerHTML = `
      <div class="panel-header"><h2>Properties</h2></div>
      <div class="empty-state">
        <div class="empty-state__icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="32" height="32"><path d="M4 6h16M4 12h10M4 18h13" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
        </div>
        <p>Nothing selected</p>
        <span>Select a clip on the timeline to edit its properties.</span>
      </div>
    `;
  }

  /**
   * Properties are organized Unity-Inspector-style: a fixed, non-removable
   * base section (what the clip fundamentally is — its source file, or its
   * text content), plus a catalog of optional property "components" the
   * clip can opt into via the "+ Add Property" control at the bottom and
   * drop again via the × on that section's header. Adding a new property
   * type in the future just means adding one more descriptor to the
   * relevant _*Catalog() array below — no other wiring changes needed.
   */
  _renderClipProperties(clip) {
    const base = this._basePropertyFor(clip);
    const hasTransform = clip.type !== 'audio'; // audio has nothing on-screen to move/rotate/scale
    const catalog = this._propertyCatalogFor(clip);
    const enabled = clip.enabledProperties || [];
    const enabledDescs = catalog.filter((d) => enabled.includes(d.id));
    const availableDescs = catalog.filter((d) => !enabled.includes(d.id));

    const sectionsHtml = enabledDescs.map((d) => {
      const removeBtn = `<button class="prop-section__remove" data-remove-prop="${d.id}" title="Remove property" type="button">&times;</button>`;
      const extra = (d.headerExtraHtml ? d.headerExtraHtml(clip) : '') + removeBtn;
      return collapsibleSection(d.title, d.bodyHtml(clip), extra);
    }).join('');

    const transformHtml = hasTransform
      ? collapsibleSection('Transform', this._transformBodyHtml(clip), `<button class="preset-btn" id="btn-position-reset" style="margin-top: 0; padding: 2px 6px;">Reset</button>`)
      : '';

    this.propertiesPanel.innerHTML = `
      <div class="panel-header"><h2>Properties</h2></div>
      ${collapsibleSection(base.title, base.bodyHtml(clip))}
      ${transformHtml}
      ${sectionsHtml}
      ${this._addPropertyHtml(availableDescs)}
    `;

    base.wire(clip);
    if (hasTransform) this._wireTransformControls(clip);
    enabledDescs.forEach((d) => d.wire(clip));
    this._wireAddPropertyControls(clip, catalog);
    this._updatePivotIndicator(clip);
  }

  /**
   * Always-visible, non-removable Position/Rotation/Scale — like Unity's
   * Transform component. Unity-style scrub-to-drag / click-to-type number
   * fields (see bindScrubInput) rather than sliders.
   *
   * Without the "Animation" property added, this is the clip's one static
   * pose (clip.startPosition/startRotation/startScale). With Animation
   * added, it instead shows/edits whatever's interpolated *at the current
   * playhead* — tweak it, then hit "Save Keyframe" in the Animation
   * section below to lock that moment in (see _wireTransformControls).
   */
  _transformBodyHtml(clip) {
    const hasAnimation = (clip.enabledProperties || []).includes('animation');
    const values = hasAnimation ? this._getDraftOrInterpolated(clip) : { x: clip.startPosition.x, y: clip.startPosition.y, rotation: clip.startRotation, scale: clip.startScale };
    const hint = hasAnimation
      ? `<p style="font-size: 11px; color: var(--text-tertiary); margin: -4px 0 12px; line-height: 1.5;">Showing the pose at the current playhead. Adjust it, then use "Save Keyframe" in Animation below to lock it in — moving the playhead without saving discards the change.</p>`
      : '';
    return `
      ${hint}
      <div class="prop-row">
        <span class="prop-label">Position X</span>
        <div class="prop-field" style="justify-content: flex-start;">
          <input type="text" inputmode="decimal" class="scrub-input" id="prop-transform-pos-x" value="${values.x}" />
          <span class="scrub-input__suffix">%</span>
        </div>
      </div>
      <div class="prop-row">
        <span class="prop-label">Position Y</span>
        <div class="prop-field" style="justify-content: flex-start;">
          <input type="text" inputmode="decimal" class="scrub-input" id="prop-transform-pos-y" value="${values.y}" />
          <span class="scrub-input__suffix">%</span>
        </div>
      </div>
      <div class="prop-row">
        <span class="prop-label">Rotation</span>
        <div class="prop-field" style="justify-content: flex-start;">
          <input type="text" inputmode="decimal" class="scrub-input" id="prop-transform-rotation" value="${values.rotation}" />
          <span class="scrub-input__suffix">°</span>
        </div>
      </div>
      <div class="prop-row">
        <span class="prop-label">Scale</span>
        <div class="prop-field" style="justify-content: flex-start;">
          <input type="text" inputmode="decimal" class="scrub-input" id="prop-transform-scale" value="${Math.round(values.scale * 100)}" />
          <span class="scrub-input__suffix">%</span>
        </div>
      </div>
      ${hasAnimation ? `
      <div class="prop-row" style="margin-top: 4px;">
        <span class="prop-label"></span>
        <div class="prop-field" style="justify-content: flex-start; gap: 8px;">
          <button class="preset-btn" id="btn-save-start" style="margin-top: 0;" type="button">Save as Start</button>
          <button class="preset-btn" id="btn-save-end" style="margin-top: 0;" type="button">Save as End</button>
        </div>
      </div>
      ` : ''}
    `;
  }

  /**
   * Wires the Transform fields. Without "Animation" added, End is kept
   * locked to Start so there's no invisible motion hiding behind a
   * collapsed/removed Animation section, and edits commit straight to the
   * clip. With Animation added, edits go into the unsaved keyframe draft
   * instead (live-previewed, not persisted) — see _updateKeyframeDraft and
   * the Animation section's "Save Keyframe" button.
   */
  _wireTransformControls(clip) {
    const hasAnimation = (clip.enabledProperties || []).includes('animation');

    const commitStart = (patch) => {
      const full = { ...patch };
      if (patch.startPosition) full.endPosition = { ...patch.startPosition };
      if (patch.startRotation !== undefined) full.endRotation = patch.startRotation;
      if (patch.startScale !== undefined) full.endScale = patch.startScale;
      this._commitClipPatch(clip, full);
    };

    if (hasAnimation) {
      bindScrubInput(qs('#prop-transform-pos-x'), { step: 0.5, onChange: (value) => this._updateKeyframeDraft(clip, { x: value }) });
      bindScrubInput(qs('#prop-transform-pos-y'), { step: 0.5, onChange: (value) => this._updateKeyframeDraft(clip, { y: value }) });
      bindScrubInput(qs('#prop-transform-rotation'), { step: 0.5, onChange: (value) => this._updateKeyframeDraft(clip, { rotation: value }) });
      bindScrubInput(qs('#prop-transform-scale'), { step: 0.5, min: 0, onChange: (value) => this._updateKeyframeDraft(clip, { scale: value / 100 }) });

      qs('#btn-position-reset').addEventListener('click', () => {
        qs('#prop-transform-pos-x').value = '0';
        qs('#prop-transform-pos-y').value = '0';
        qs('#prop-transform-rotation').value = '0';
        qs('#prop-transform-scale').value = '100';
        this._updateKeyframeDraft(clip, { x: 0, y: 0, rotation: 0, scale: 1 });
      });

      // Quick shortcuts for the clip's two guaranteed bookend keyframes —
      // saves whatever Transform/Opacity currently show directly to 0s or
      // to the clip's end, without having to scrub the playhead there first.
      qs('#btn-save-start').addEventListener('click', () => {
        this._saveKeyframeAt(clip, 0, this._currentEasingSelection());
      });
      qs('#btn-save-end').addEventListener('click', () => {
        this._saveKeyframeAt(clip, clipDuration(clip), this._currentEasingSelection());
      });
      return;
    }

    bindScrubInput(qs('#prop-transform-pos-x'), {
      step: 0.5,
      onChange: (value) => commitStart({ startPosition: { ...clip.startPosition, x: value } }),
    });
    bindScrubInput(qs('#prop-transform-pos-y'), {
      step: 0.5,
      onChange: (value) => commitStart({ startPosition: { ...clip.startPosition, y: value } }),
    });
    bindScrubInput(qs('#prop-transform-rotation'), {
      step: 0.5,
      onChange: (value) => commitStart({ startRotation: value }),
    });
    bindScrubInput(qs('#prop-transform-scale'), {
      step: 0.5,
      min: 0,
      onChange: (value) => commitStart({ startScale: value / 100 }),
    });

    qs('#btn-position-reset').addEventListener('click', () => {
      qs('#prop-transform-pos-x').value = '0';
      qs('#prop-transform-pos-y').value = '0';
      qs('#prop-transform-rotation').value = '0';
      qs('#prop-transform-scale').value = '100';
      commitStart({ startPosition: { x: 0, y: 0 }, startRotation: 0, startScale: 1 });
    });
  }

  /** The always-present, non-removable section — what the clip fundamentally is. */
  _basePropertyFor(clip) {
    if (clip.type === 'text') {
      return {
        title: 'Text',
        bodyHtml: (c) => `<textarea id="prop-text" class="prop-input" rows="3" style="width: 100%; resize: vertical;">${escapeHtml(c.text)}</textarea>`,
        wire: (c) => {
          qs('#prop-text').addEventListener('input', (e) => this._commitClipPatch(c, { text: e.target.value }));
        },
      };
    }
    return {
      title: 'File Info',
      bodyHtml: (c) => {
        const media = projectModel.getMedia(c.mediaId);
        return `
          <div class="prop-row">
            <span class="prop-label">Name</span>
            <input type="text" class="prop-input" value="${escapeHtml(media ? media.name : '')}" readonly style="cursor: default;" />
          </div>
        `;
      },
      wire: () => {},
    };
  }

  /** The catalog of optional property "components" available for a clip's type. */
  _propertyCatalogFor(clip) {
    if (clip.type === 'video') return this._videoCatalog();
    if (clip.type === 'image') return this._imageCatalog();
    if (clip.type === 'text') return this._textCatalog();
    if (clip.type === 'audio') return this._audioCatalog();
    return [];
  }

  _videoCatalog() {
    return [
      {
        id: 'speed',
        title: 'Speed Controls',
        bodyHtml: (clip) => `
          <div class="prop-row">
            <span class="prop-label">Speed</span>
            <div class="prop-field">
              <input type="range" id="prop-speed" min="0.25" max="4" step="0.05" value="${clip.speed}" />
              <span class="prop-val" id="speed-val">${clip.speed.toFixed(2)}x</span>
            </div>
          </div>
          <div class="preset-btns">
            <button class="preset-btn" data-speed="0.5">0.5x</button>
            <button class="preset-btn" data-speed="1.0">1.0x</button>
            <button class="preset-btn" data-speed="1.5">1.5x</button>
            <button class="preset-btn" data-speed="2.0">2.0x</button>
          </div>
        `,
        wire: (clip) => this._wireSpeedControls(clip),
        reset: () => ({ speed: 1 }),
      },
      {
        // Kept as id: 'mute' (not renamed to 'volume') so a project saved
        // before this section grew a Level slider — which only ever stored
        // 'mute' in enabledProperties — still shows the same section here,
        // just richer, with no migration needed.
        id: 'mute',
        title: 'Volume',
        bodyHtml: (clip) => `
          <div class="prop-row">
            <span class="prop-label">Level</span>
            <div class="prop-field">
              <input type="range" id="prop-volume" min="0" max="200" step="1" value="${Math.round(clip.volume * 100)}" />
              <span class="prop-val" id="volume-val">${Math.round(clip.volume * 100)}%</span>
            </div>
          </div>
          <div class="prop-row">
            <span class="prop-label">Mute</span>
            <div class="prop-field" style="justify-content: flex-start;">
              <input type="checkbox" id="prop-mute" ${clip.muted ? 'checked' : ''} style="cursor: pointer; width: 16px; height: 16px;" />
            </div>
          </div>
        `,
        wire: (clip) => this._wireVolumeControls(clip),
        reset: () => ({ volume: 1, muted: false }),
      },
      this._cropCatalogEntry(),
      this._chromaCatalogEntry(),
      this._pivotCatalogEntry(),
      this._animationCatalogEntry(),
    ];
  }

  _imageCatalog() {
    return [this._cropCatalogEntry(), this._chromaCatalogEntry(), this._pivotCatalogEntry(), this._animationCatalogEntry()];
  }

  _textCatalog() {
    return [
      {
        id: 'style',
        title: 'Style',
        bodyHtml: (clip) => `
          <div class="prop-row">
            <span class="prop-label">Font</span>
            <div class="prop-field">
              <select id="prop-font" class="prop-input" style="cursor: pointer;">
                ${FONT_OPTIONS.map((f) => `<option value="${escapeHtml(f.value)}" ${f.value === clip.fontFamily ? 'selected' : ''}>${escapeHtml(f.label)}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="prop-row">
            <span class="prop-label">Size</span>
            <div class="prop-field">
              <input type="range" id="prop-fontsize" min="2" max="20" step="0.5" value="${clip.fontSize}" />
              <span class="prop-val" id="fontsize-val">${clip.fontSize}%</span>
            </div>
          </div>
          <div class="prop-row">
            <span class="prop-label">Color</span>
            <div class="prop-field" style="justify-content: flex-start;">
              <input type="color" id="prop-color" value="${clip.color}" style="width: 36px; height: 26px; padding: 0; border: none; background: none; cursor: pointer;" />
            </div>
          </div>
          <div class="prop-row">
            <span class="prop-label">Style</span>
            <div class="prop-field" style="justify-content: flex-start; gap: 16px;">
              <label style="display: flex; align-items: center; gap: 6px; font-size: 11.5px; color: var(--text-secondary); cursor: pointer;">
                <input type="checkbox" id="prop-bold" ${clip.bold ? 'checked' : ''} style="cursor: pointer; width: 16px; height: 16px;" /> Bold
              </label>
              <label style="display: flex; align-items: center; gap: 6px; font-size: 11.5px; color: var(--text-secondary); cursor: pointer;">
                <input type="checkbox" id="prop-italic" ${clip.italic ? 'checked' : ''} style="cursor: pointer; width: 16px; height: 16px;" /> Italic
              </label>
            </div>
          </div>
          <div class="prop-row">
            <span class="prop-label">Outline</span>
            <div class="prop-field" style="justify-content: flex-start;">
              <input type="checkbox" id="prop-outline" ${clip.outline ? 'checked' : ''} style="cursor: pointer; width: 16px; height: 16px;" />
            </div>
          </div>
          <div class="prop-row">
            <span class="prop-label">Align</span>
            <div class="preset-btns" style="margin-top: 0;">
              <button class="preset-btn" data-align="left">Left</button>
              <button class="preset-btn" data-align="center">Center</button>
              <button class="preset-btn" data-align="right">Right</button>
            </div>
          </div>
        `,
        wire: (clip) => this._wireStyleControls(clip),
        reset: () => ({ fontSize: 8, fontFamily: FONT_OPTIONS[0].value, color: '#ffffff', bold: true, italic: false, align: 'center', outline: true }),
      },
      {
        id: 'background',
        title: 'Background Fill',
        bodyHtml: (clip) => `
          <div class="prop-row">
            <span class="prop-label">Enable</span>
            <div class="prop-field" style="justify-content: flex-start;">
              <input type="checkbox" id="prop-bg-enabled" ${clip.bgEnabled ? 'checked' : ''} style="cursor: pointer; width: 16px; height: 16px;" />
            </div>
          </div>
          <div class="prop-row">
            <span class="prop-label">Color</span>
            <div class="prop-field" style="justify-content: flex-start;">
              <input type="color" id="prop-bg-color" value="${clip.bgColor}" style="width: 36px; height: 26px; padding: 0; border: none; background: none; cursor: pointer;" />
            </div>
          </div>
          <div class="prop-row">
            <span class="prop-label">Opacity</span>
            <div class="prop-field">
              <input type="range" id="prop-bg-opacity" min="0" max="100" step="1" value="${clip.bgOpacity}" />
              <span class="prop-val" id="bg-opacity-val">${clip.bgOpacity}%</span>
            </div>
          </div>
        `,
        wire: (clip) => this._wireBackgroundControls(clip),
        reset: () => ({ bgEnabled: false, bgColor: '#000000', bgOpacity: 60 }),
      },
      this._animationCatalogEntry(),
    ];
  }

  _audioCatalog() {
    return [
      {
        id: 'volume',
        title: 'Volume',
        bodyHtml: (clip) => `
          <div class="prop-row">
            <span class="prop-label">Level</span>
            <div class="prop-field">
              <input type="range" id="prop-volume" min="0" max="200" step="1" value="${Math.round(clip.volume * 100)}" />
              <span class="prop-val" id="volume-val">${Math.round(clip.volume * 100)}%</span>
            </div>
          </div>
          <div class="prop-row">
            <span class="prop-label">Mute</span>
            <div class="prop-field" style="justify-content: flex-start;">
              <input type="checkbox" id="prop-mute" ${clip.muted ? 'checked' : ''} style="cursor: pointer; width: 16px; height: 16px;" />
            </div>
          </div>
        `,
        wire: (clip) => this._wireVolumeControls(clip),
        reset: () => ({ volume: 1, muted: false }),
      },
      {
        id: 'fade',
        title: 'Fade',
        bodyHtml: (clip) => {
          const duration = clipDuration(clip);
          const maxFade = Math.max(0.1, duration / 2);
          const fadeIn = Math.min(clip.fadeInDuration, maxFade);
          const fadeOut = Math.min(clip.fadeOutDuration, maxFade);
          return `
            <div class="prop-row">
              <span class="prop-label">Fade In</span>
              <div class="prop-field">
                <input type="range" id="prop-fade-in" min="0" max="${maxFade}" step="0.05" value="${fadeIn}" />
                <span class="prop-val" id="fade-in-val">${fadeIn.toFixed(2)}s</span>
              </div>
            </div>
            <div class="prop-row">
              <span class="prop-label">Fade Out</span>
              <div class="prop-field">
                <input type="range" id="prop-fade-out" min="0" max="${maxFade}" step="0.05" value="${fadeOut}" />
                <span class="prop-val" id="fade-out-val">${fadeOut.toFixed(2)}s</span>
              </div>
            </div>
          `;
        },
        wire: (clip) => this._wireFadeControls(clip),
        reset: () => ({ fadeInDuration: 0, fadeOutDuration: 0 }),
      },
    ];
  }

  /** Shared "Crop Settings" catalog entry — used by both video and image clips. */
  _cropCatalogEntry() {
    return {
      id: 'crop',
      title: 'Crop Settings (%)',
      headerExtraHtml: () => `<button class="preset-btn" id="btn-crop-reset" style="margin-top: 0; padding: 2px 6px;">Reset</button>`,
      bodyHtml: (clip) => `
        ${['top', 'right', 'bottom', 'left'].map((side) => `
          <div class="prop-row">
            <span class="prop-label">${side[0].toUpperCase()}${side.slice(1)}</span>
            <div class="prop-field">
              <input type="range" id="crop-${side}" min="0" max="100" step="1" value="${clip.crop[side]}" />
              <span class="prop-val" id="crop-${side}-val">${clip.crop[side]}%</span>
            </div>
          </div>
        `).join('')}
      `,
      wire: (clip) => this._wireCropControls(clip),
      reset: () => ({ crop: { top: 0, right: 0, bottom: 0, left: 0 } }),
    };
  }

  /** Shared "Green Screen" catalog entry — used by both video and image clips. */
  _chromaCatalogEntry() {
    return {
      id: 'chroma',
      title: 'Green Screen',
      headerExtraHtml: (clip) => `<input type="checkbox" id="prop-chroma-enabled" ${clip.chromaKeyEnabled ? 'checked' : ''} style="cursor: pointer; width: 16px; height: 16px;" />`,
      bodyHtml: (clip) => `
        <div id="chroma-controls" style="${clip.chromaKeyEnabled ? '' : 'display: none;'}">
          <div class="prop-row">
            <span class="prop-label">Key Color</span>
            <div class="prop-field" style="justify-content: flex-start; gap: 8px;">
              <input type="color" id="prop-chroma-color" value="${clip.chromaKeyColor}" style="width: 36px; height: 26px; padding: 0; border: none; background: none; cursor: pointer;" />
              <button class="preset-btn" id="btn-chroma-green" style="margin-top: 0;">Green</button>
              <button class="preset-btn" id="btn-chroma-blue" style="margin-top: 0;">Blue</button>
            </div>
          </div>
          <div class="prop-row">
            <span class="prop-label">Similarity</span>
            <div class="prop-field">
              <input type="range" id="prop-chroma-similarity" min="0" max="100" step="1" value="${clip.chromaKeySimilarity}" />
              <span class="prop-val" id="chroma-similarity-val">${clip.chromaKeySimilarity}%</span>
            </div>
          </div>
          <div class="prop-row">
            <span class="prop-label">Smoothness</span>
            <div class="prop-field">
              <input type="range" id="prop-chroma-smoothness" min="0" max="100" step="1" value="${clip.chromaKeySmoothness}" />
              <span class="prop-val" id="chroma-smoothness-val">${clip.chromaKeySmoothness}%</span>
            </div>
          </div>
        </div>
      `,
      wire: (clip) => this._wireChromaControls(clip),
      reset: () => ({ chromaKeyEnabled: false, chromaKeyColor: '#00ff00', chromaKeySimilarity: 35, chromaKeySmoothness: 8 }),
    };
  }

  /**
   * Shared "Pivot Point" catalog entry — used by video and image clips. By
   * default rotation and scale pivot around the frame's center (50%, 50%);
   * this moves that anchor anywhere in the frame — e.g. to line up with a
   * corner you've cropped in to, so the visible region spins/zooms in
   * place instead of swinging around the full (mostly cropped-away) frame.
   * 0%/0% is the frame's top-left corner, 100%/100% its bottom-right;
   * values outside 0-100 pivot from a point outside the frame entirely.
   */
  _pivotCatalogEntry() {
    return {
      id: 'pivot',
      title: 'Pivot Point',
      headerExtraHtml: () => `<button class="preset-btn" id="btn-pivot-reset" style="margin-top: 0; padding: 2px 6px;">Center</button>`,
      bodyHtml: (clip) => {
        const pivot = clip.pivot || { x: 50, y: 50 };
        return `
        <p style="font-size: 11px; color: var(--text-tertiary); margin: -4px 0 12px; line-height: 1.5;">
          Where rotation and scale pivot from. Default is the frame's center — move it to a corner (e.g. 0/0 or 100/100) to spin or zoom around that corner instead.
        </p>
        <div class="prop-row">
          <span class="prop-label">Pivot X</span>
          <div class="prop-field" style="justify-content: flex-start;">
            <input type="text" inputmode="decimal" class="scrub-input" id="prop-pivot-x" value="${pivot.x}" />
            <span class="scrub-input__suffix">%</span>
          </div>
        </div>
        <div class="prop-row">
          <span class="prop-label">Pivot Y</span>
          <div class="prop-field" style="justify-content: flex-start;">
            <input type="text" inputmode="decimal" class="scrub-input" id="prop-pivot-y" value="${pivot.y}" />
            <span class="scrub-input__suffix">%</span>
          </div>
        </div>
      `;
      },
      wire: (clip) => this._wirePivotControls(clip),
      reset: () => ({ pivot: { x: 50, y: 50 } }),
    };
  }

  _wirePivotControls(clip) {
    const commit = (patch) => {
      this._commitClipPatch(clip, patch);
      this._updatePivotIndicator(clip);
    };

    bindScrubInput(qs('#prop-pivot-x'), {
      step: 0.5,
      onChange: (value) => commit({ pivot: { ...(clip.pivot || { x: 50, y: 50 }), x: value } }),
    });
    bindScrubInput(qs('#prop-pivot-y'), {
      step: 0.5,
      onChange: (value) => commit({ pivot: { ...(clip.pivot || { x: 50, y: 50 }), y: value } }),
    });

    qs('#btn-pivot-reset').addEventListener('click', () => {
      qs('#prop-pivot-x').value = '50';
      qs('#prop-pivot-y').value = '50';
      commit({ pivot: { x: 50, y: 50 } });
    });
  }

  /**
   * Shared "Animation" catalog entry — used by video, image and text
   * clips. A real multi-keyframe editor: move the playhead anywhere within
   * the clip, adjust Position/Rotation/Scale (in the always-visible
   * Transform section above) and Opacity (below), then click "Save
   * Keyframe" to lock that exact pose in at that moment. Do this as many
   * times as you like — start, middle, end, anywhere — and the clip
   * animates smoothly between whatever keyframes you've saved.
   */
  _animationCatalogEntry() {
    return {
      id: 'animation',
      title: 'Animation',
      headerExtraHtml: () => `<button class="preset-btn" id="btn-transform-reset" style="margin-top: 0; padding: 2px 6px;">Clear All</button>`,
      bodyHtml: (clip) => {
        const values = this._getDraftOrInterpolated(clip);
        const localPlayhead = stateStore.get('playheadTime') - clip.timelineStart;
        const keyframes = [...(clip.keyframes || [])].sort((a, b) => a.time - b.time);
        // The start and end keyframes are the clip's guaranteed bookends —
        // always present, not individually deletable (only "Clear All"
        // removes them, and immediately re-seeds fresh ones).
        const minTime = keyframes.length ? keyframes[0].time : 0;
        const maxTime = keyframes.length ? keyframes[keyframes.length - 1].time : 0;

        const listHtml = keyframes.length
          ? keyframes.map((kf) => {
            const isCurrent = Math.abs(kf.time - localPlayhead) < 0.05;
            const isBoundary = kf.time === minTime || kf.time === maxTime;
            const deleteBtn = isBoundary
              ? ''
              : `<button class="prop-section__remove" data-delete-kf="${kf.time}" title="Delete keyframe" type="button">&times;</button>`;
            return `
              <div class="keyframe-row${isCurrent ? ' is-current' : ''}">
                <span class="keyframe-row__time">${this._formatKeyframeTime(kf.time)}${isBoundary ? ' <span class="keyframe-row__badge">fixed</span>' : ''}</span>
                <div class="keyframe-row__actions">
                  <button class="preset-btn" data-jump-kf="${kf.time}" style="margin-top: 0;" type="button">Go</button>
                  ${deleteBtn}
                </div>
              </div>
            `;
          }).join('')
          : `<p style="font-size: 11.5px; color: var(--text-tertiary); margin: 0;">No keyframes yet — move the playhead, adjust Position/Rotation/Scale/Opacity, then Save Keyframe.</p>`;

        return `
          <p style="font-size: 11px; color: var(--text-tertiary); margin: -4px 0 12px; line-height: 1.5;">
            Move the playhead, adjust Transform above and Opacity below, then Save Keyframe to lock that moment in. Moving the playhead without saving discards the change.
          </p>
          <div class="prop-row">
            <span class="prop-label">Opacity</span>
            <div class="prop-field" style="justify-content: flex-start;">
              <input type="text" inputmode="decimal" class="scrub-input" id="prop-anim-opacity" value="${Math.round(values.opacity * 100)}" />
              <span class="scrub-input__suffix">%</span>
            </div>
          </div>
          <div class="prop-row">
            <span class="prop-label">Easing In</span>
            <div class="prop-field">
              <select id="prop-easing" class="prop-input" style="cursor: pointer;">
                ${EASING_OPTIONS.map((o) => `<option value="${o.value}" ${o.value === clip.easing ? 'selected' : ''}>${o.label}</option>`).join('')}
              </select>
            </div>
          </div>
          <div style="display: flex; justify-content: space-between; align-items: center; margin: 16px 0 8px;">
            <h4 style="font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.5px; color: var(--text-tertiary); margin: 0;">Keyframes</h4>
            <button class="preset-btn" id="btn-save-keyframe" style="margin-top: 0; padding: 2px 6px;" type="button">+ Save Keyframe</button>
          </div>
          <div id="keyframe-list">${listHtml}</div>
        `;
      },
      wire: (clip) => this._wireAnimationControls(clip),
      // Leaves Transform's startPosition/startRotation/startScale untouched — only
      // clears the keyframes/legacy end-state this property owns.
      reset: (clip) => ({
        keyframes: [],
        easing: 'linear',
        startOpacity: 1, endOpacity: 1,
        endPosition: { ...clip.startPosition }, endRotation: clip.startRotation, endScale: clip.startScale,
      }),
    };
  }

  /** The "+ Add Property" control + its dropdown of not-yet-added properties. */
  _addPropertyHtml(availableDescs) {
    const items = availableDescs.length
      ? availableDescs.map((d) => `<button class="prop-add__item" type="button" data-add-prop="${d.id}">+ ${d.title}</button>`).join('')
      : `<p class="prop-add__empty">All properties added.</p>`;
    return `
      <div class="prop-add">
        <button class="btn btn--ghost prop-add__toggle" id="btn-add-property" type="button">+ Add Property</button>
        <div class="prop-add__menu" id="prop-add-menu" style="display: none;">${items}</div>
      </div>
    `;
  }

  _wireAddPropertyControls(clip, catalog) {
    const toggleBtn = qs('#btn-add-property');
    const menu = qs('#prop-add-menu');
    toggleBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      menu.style.display = menu.style.display === 'none' ? '' : 'none';
    });

    qsa('.prop-add__item', menu).forEach((item) => {
      item.addEventListener('click', () => {
        const propId = item.dataset.addProp;
        const enabledProperties = [...(clip.enabledProperties || []), propId];
        const patch = { enabledProperties };
        // Every animated clip always has a start (0s) and end (clip duration)
        // keyframe as its bookends — seed them here so the user never has to
        // manually create either; they just add more keyframes in between.
        if (propId === 'animation' && !(clip.keyframes && clip.keyframes.length)) {
          patch.keyframes = this._seedAnimationKeyframes(clip);
        }
        const updated = projectModel.updateClipProps(clip.id, patch);
        this._renderClipProperties(updated);
      });
    });

    qsa('[data-remove-prop]', this.propertiesPanel).forEach((removeBtn) => {
      removeBtn.addEventListener('click', () => {
        const id = removeBtn.dataset.removeProp;
        const desc = catalog.find((d) => d.id === id);
        const enabledProperties = (clip.enabledProperties || []).filter((p) => p !== id);
        const patch = { enabledProperties, ...(desc?.reset ? desc.reset(clip) : {}) };
        const updated = projectModel.updateClipProps(clip.id, patch);
        this._refreshLayerIfActive(updated);
        this._renderClipProperties(updated);
      });
    });
  }

  /** Mutates `clip` in place, persists the patch, and refreshes the live preview if this clip is on-screen. Shared by every property's wiring below. */
  _commitClipPatch(clip, patch) {
    Object.assign(clip, patch);
    projectModel.updateClipProps(clip.id, patch);
    this._refreshLayerIfActive(clip);
  }

  _wireSpeedControls(clip) {
    const speedSlider = qs('#prop-speed');
    const speedVal = qs('#speed-val');
    const presetBtns = qsa('.preset-btn[data-speed]');

    const updateSpeed = (rawSpeed) => {
      const track = projectModel.getTrack(clip.trackId);
      const later = track.clips.filter((c) => c.id !== clip.id && c.timelineStart >= clip.timelineStart);
      const maxDuration = later.length ? Math.min(...later.map((c) => c.timelineStart)) - clip.timelineStart : Infinity;

      let speed = parseFloat(rawSpeed);
      const rawDuration = (clip.trimOut - clip.trimIn) / speed;
      if (Number.isFinite(maxDuration) && rawDuration > maxDuration && maxDuration > 0) {
        speed = (clip.trimOut - clip.trimIn) / maxDuration;
      }

      this._commitClipPatch(clip, { speed });
      speedSlider.value = speed;
      speedVal.textContent = speed.toFixed(2) + 'x';
      presetBtns.forEach((btn) => {
        btn.classList.toggle('is-active', Math.abs(parseFloat(btn.dataset.speed) - speed) < 0.01);
      });
    };

    speedSlider.addEventListener('input', (e) => updateSpeed(e.target.value));
    presetBtns.forEach((btn) => {
      btn.addEventListener('click', () => updateSpeed(btn.dataset.speed));
      btn.classList.toggle('is-active', Math.abs(parseFloat(btn.dataset.speed) - clip.speed) < 0.01);
    });
  }

  _wireCropControls(clip) {
    const cropSliders = { top: qs('#crop-top'), right: qs('#crop-right'), bottom: qs('#crop-bottom'), left: qs('#crop-left') };
    const cropVals = { top: qs('#crop-top-val'), right: qs('#crop-right-val'), bottom: qs('#crop-bottom-val'), left: qs('#crop-left-val') };

    const applyCrop = () => this._commitClipPatch(clip, { crop: { ...clip.crop } });

    Object.keys(cropSliders).forEach((side) => {
      cropSliders[side].addEventListener('input', (e) => {
        const val = parseInt(e.target.value, 10);
        const opposite = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' }[side];
        if (val + clip.crop[opposite] >= 100) {
          cropSliders[side].value = Math.max(0, 100 - clip.crop[opposite] - 1);
          return;
        }
        clip.crop[side] = val;
        cropVals[side].textContent = val + '%';
        applyCrop();
      });
    });

    qs('#btn-crop-reset').addEventListener('click', () => {
      Object.keys(cropSliders).forEach((side) => {
        clip.crop[side] = 0;
        cropSliders[side].value = 0;
        cropVals[side].textContent = '0%';
      });
      applyCrop();
    });
  }

  _wireChromaControls(clip) {
    const chromaControls = qs('#chroma-controls');
    qs('#prop-chroma-enabled').addEventListener('change', (e) => {
      chromaControls.style.display = e.target.checked ? '' : 'none';
      this._commitClipPatch(clip, { chromaKeyEnabled: e.target.checked });
    });

    const chromaColorInput = qs('#prop-chroma-color');
    chromaColorInput.addEventListener('input', (e) => this._commitClipPatch(clip, { chromaKeyColor: e.target.value }));
    qs('#btn-chroma-green').addEventListener('click', () => {
      chromaColorInput.value = '#00ff00';
      this._commitClipPatch(clip, { chromaKeyColor: '#00ff00' });
    });
    qs('#btn-chroma-blue').addEventListener('click', () => {
      chromaColorInput.value = '#0047ab';
      this._commitClipPatch(clip, { chromaKeyColor: '#0047ab' });
    });

    const chromaSimilaritySlider = qs('#prop-chroma-similarity');
    const chromaSimilarityVal = qs('#chroma-similarity-val');
    chromaSimilaritySlider.addEventListener('input', (e) => {
      const val = parseInt(e.target.value, 10);
      chromaSimilarityVal.textContent = val + '%';
      this._commitClipPatch(clip, { chromaKeySimilarity: val });
    });

    const chromaSmoothnessSlider = qs('#prop-chroma-smoothness');
    const chromaSmoothnessVal = qs('#chroma-smoothness-val');
    chromaSmoothnessSlider.addEventListener('input', (e) => {
      const val = parseInt(e.target.value, 10);
      chromaSmoothnessVal.textContent = val + '%';
      this._commitClipPatch(clip, { chromaKeySmoothness: val });
    });
  }

  _wireStyleControls(clip) {
    qs('#prop-font').addEventListener('change', (e) => this._commitClipPatch(clip, { fontFamily: e.target.value }));

    const fontSizeSlider = qs('#prop-fontsize');
    const fontSizeVal = qs('#fontsize-val');
    fontSizeSlider.addEventListener('input', (e) => {
      const fontSize = parseFloat(e.target.value);
      fontSizeVal.textContent = fontSize + '%';
      this._commitClipPatch(clip, { fontSize });
    });

    qs('#prop-color').addEventListener('input', (e) => this._commitClipPatch(clip, { color: e.target.value }));
    qs('#prop-bold').addEventListener('change', (e) => this._commitClipPatch(clip, { bold: e.target.checked }));
    qs('#prop-italic').addEventListener('change', (e) => this._commitClipPatch(clip, { italic: e.target.checked }));
    qs('#prop-outline').addEventListener('change', (e) => this._commitClipPatch(clip, { outline: e.target.checked }));

    const alignBtns = qsa('.preset-btn[data-align]');
    alignBtns.forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.align === clip.align);
      btn.addEventListener('click', () => {
        this._commitClipPatch(clip, { align: btn.dataset.align });
        alignBtns.forEach((b) => b.classList.toggle('is-active', b === btn));
      });
    });
  }

  _wireBackgroundControls(clip) {
    qs('#prop-bg-enabled').addEventListener('change', (e) => this._commitClipPatch(clip, { bgEnabled: e.target.checked }));
    qs('#prop-bg-color').addEventListener('input', (e) => this._commitClipPatch(clip, { bgColor: e.target.value }));
    const bgOpacitySlider = qs('#prop-bg-opacity');
    const bgOpacityVal = qs('#bg-opacity-val');
    bgOpacitySlider.addEventListener('input', (e) => {
      const bgOpacity = parseInt(e.target.value, 10);
      bgOpacityVal.textContent = bgOpacity + '%';
      this._commitClipPatch(clip, { bgOpacity });
    });
  }

  _wireVolumeControls(clip) {
    const volumeSlider = qs('#prop-volume');
    const volumeVal = qs('#volume-val');
    volumeSlider.addEventListener('input', (e) => {
      const pct = parseInt(e.target.value, 10);
      volumeVal.textContent = pct + '%';
      this._commitClipPatch(clip, { volume: pct / 100 });
    });

    qs('#prop-mute').addEventListener('change', (e) => this._commitClipPatch(clip, { muted: e.target.checked }));
  }

  _wireFadeControls(clip) {
    const fadeInSlider = qs('#prop-fade-in');
    const fadeInVal = qs('#fade-in-val');
    fadeInSlider.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      fadeInVal.textContent = val.toFixed(2) + 's';
      this._commitClipPatch(clip, { fadeInDuration: val });
    });

    const fadeOutSlider = qs('#prop-fade-out');
    const fadeOutVal = qs('#fade-out-val');
    fadeOutSlider.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      fadeOutVal.textContent = val.toFixed(2) + 's';
      this._commitClipPatch(clip, { fadeOutDuration: val });
    });
  }

  /** Wires the keyframe-based Animation controls used by video, image and text clips. */
  _wireAnimationControls(clip) {
    bindScrubInput(qs('#prop-anim-opacity'), {
      step: 0.5,
      min: 0,
      max: 100,
      onChange: (value) => this._updateKeyframeDraft(clip, { opacity: value / 100 }),
    });

    qs('#btn-save-keyframe').addEventListener('click', () => {
      const easing = qs('#prop-easing').value;
      this._saveKeyframeAtPlayhead(clip, easing);
    });

    qsa('[data-jump-kf]', this.propertiesPanel).forEach((btn) => {
      btn.addEventListener('click', () => {
        const localTime = parseFloat(btn.dataset.jumpKf);
        stateStore.set({ playheadTime: clip.timelineStart + localTime });
        // stateStore.set() dispatches synchronously, so by now the playhead
        // (and this clip's Transform/Opacity display) already reflects the
        // new time — re-render to pick that up and refresh the "current" highlight.
        const fresh = projectModel.getClip(clip.id);
        if (fresh) this._renderClipProperties(fresh);
      });
    });

    qsa('[data-delete-kf]', this.propertiesPanel).forEach((btn) => {
      btn.addEventListener('click', () => {
        this._deleteKeyframe(clip, parseFloat(btn.dataset.deleteKf));
      });
    });

    qs('#btn-transform-reset').addEventListener('click', () => {
      this._keyframeDraft = null;
      // Re-seeds start/end (rather than leaving keyframes empty) so the
      // clip always has its two bookend keyframes while Animation stays added.
      const updated = projectModel.updateClipProps(clip.id, {
        keyframes: this._seedAnimationKeyframes(clip),
        easing: 'linear',
        startOpacity: 1, endOpacity: 1,
        endPosition: { ...clip.startPosition }, endRotation: clip.startRotation, endScale: clip.startScale,
      });
      this._refreshLayerIfActive(updated);
      this._renderClipProperties(updated);
    });
  }
}
