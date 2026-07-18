/**
 * Timeline.js
 * Owns the stack of video layers (tracks), renders the ruler, coordinates
 * the playhead and zoom, drives the preview (playhead → front-most active
 * clip → <video> element), global transport controls, and the clip
 * properties panel.
 */
import { qs, qsa, createEl, escapeHtml } from '../utils/dom.js';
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

    this.playBtnHeader = qs('#btn-play');
    this.playBtnPreview = qs('.preview-controls .icon-btn--lg');
    this.timecodeDisplay = qs('#timecode');
    this.volumeSlider = qs('.volume-control input[type="range"]');
    this.jumpStartBtn = qs('.preview-controls [title="Jump to start"]');
    this.jumpEndBtn = qs('.preview-controls [title="Jump to end"]');

    this.addTrackBtn = qs('.timeline__toolbar [title="Add track"]');
    this.splitBtn = qs('.timeline__toolbar [title="Split"]');
    this.headerSplitBtn = qs('.toolbar__section--transport [title="Split at playhead"]');
    this.deleteBtn = qs('.timeline__toolbar [title="Delete"]');
    this.zoomSlider = qs('.zoom-slider');
    this.zoomOutBtn = qs('.timeline__toolbar-group--zoom [title="Zoom out"]');
    this.zoomInBtn = qs('.timeline__toolbar-group--zoom [title="Zoom in"]');

    this._activeLayers = new Map(); // trackId -> { clip, wrapperEl, videoEl }
    this._playbackRafId = null;
    this._lastTickTimestamp = 0;
    this._trackEntries = new Map(); // trackId -> { track, headerEl, laneEl, controller }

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

  /** Interpolates position/rotation/scale/opacity between a clip's start and end keyframes, through its easing curve, at the current playhead. */
  _getAnimatedTransform(clip) {
    return getAnimatedTransform(clip, stateStore.get('playheadTime'));
  }

  _applyLayerStyle(layer, clip) {
    const { x, y, rotation, scale, opacity } = this._getAnimatedTransform(clip);
    layer.wrapperEl.style.transform = `translate(${x}%, ${y}%) scale(${scale})`;
    layer.wrapperEl.style.opacity = opacity;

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
      layer.imgEl.style.clipPath = clipPath;
      layer.canvasEl.style.transform = transform;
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
    layer.videoEl.volume = clip.muted ? 0 : masterVolume;
    layer.videoEl.playbackRate = clip.speed;
    layer.videoEl.defaultPlaybackRate = clip.speed;

    const { top, right, bottom, left } = clip.crop;
    const transform = `rotate(${rotation}deg)`;
    const clipPath = `inset(${top}% ${right}% ${bottom}% ${left}%)`;
    layer.videoEl.style.transform = transform;
    layer.videoEl.style.clipPath = clipPath;
    layer.canvasEl.style.transform = transform;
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

    const doSplit = () => {
      const id = stateStore.get('selectedClipId');
      if (!id) return;
      const result = projectModel.splitClip(id, stateStore.get('playheadTime'));
      if (result) stateStore.set({ selectedClipId: result[1].id });
    };
    this.splitBtn?.addEventListener('click', doSplit);
    this.headerSplitBtn?.addEventListener('click', doSplit);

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

  _deleteSelected() {
    const id = stateStore.get('selectedClipId');
    if (!id) return;
    // Removing the clip fires 'clip:removed' -> _onTrackChanged -> _syncPreviewToPlayhead,
    // which already diffs out any layer whose clip disappeared.
    projectModel.removeClip(id);
    stateStore.set({ selectedClipId: null });
  }

  _bindKeyboard() {
    window.addEventListener('keydown', (e) => {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        this._deleteSelected();
      } else if (e.code === 'Space') {
        e.preventDefault();
        this._togglePlayPause();
      }
    });
  }

  // ---- Selection / properties panel -----------------------------------------

  _onSelectionChanged(clipId) {
    if (this.splitBtn) this.splitBtn.disabled = !clipId;
    if (this.headerSplitBtn) this.headerSplitBtn.disabled = !clipId;
    if (this.deleteBtn) this.deleteBtn.disabled = !clipId;

    const clip = clipId ? projectModel.getClip(clipId) : null;
    if (!clip) {
      this._renderEmptyProperties();
      return;
    }
    this._renderClipProperties(clip);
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

  _renderTextProperties(clip) {
    this.propertiesPanel.innerHTML = `
      <div class="panel-header"><h2>Properties</h2></div>
      <div class="prop-section">
        <h3>Text</h3>
        <textarea id="prop-text" class="prop-input" rows="3" style="width: 100%; resize: vertical;">${escapeHtml(clip.text)}</textarea>
      </div>

      <div class="prop-section">
        <h3>Style</h3>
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
      </div>

      <div class="prop-section">
        <h3>Background Fill</h3>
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
      </div>

      ${this._animationSectionHtml(clip)}
    `;

    this._wireTextPropertyControls(clip);
  }

  _wireTextPropertyControls(clip) {
    const commit = (patch) => {
      Object.assign(clip, patch);
      projectModel.updateClipProps(clip.id, patch);
      this._refreshLayerIfActive(clip);
    };

    qs('#prop-text').addEventListener('input', (e) => commit({ text: e.target.value }));
    qs('#prop-font').addEventListener('change', (e) => commit({ fontFamily: e.target.value }));

    const fontSizeSlider = qs('#prop-fontsize');
    const fontSizeVal = qs('#fontsize-val');
    fontSizeSlider.addEventListener('input', (e) => {
      const fontSize = parseFloat(e.target.value);
      fontSizeVal.textContent = fontSize + '%';
      commit({ fontSize });
    });

    qs('#prop-color').addEventListener('input', (e) => commit({ color: e.target.value }));
    qs('#prop-bold').addEventListener('change', (e) => commit({ bold: e.target.checked }));
    qs('#prop-italic').addEventListener('change', (e) => commit({ italic: e.target.checked }));
    qs('#prop-outline').addEventListener('change', (e) => commit({ outline: e.target.checked }));

    qs('#prop-bg-enabled').addEventListener('change', (e) => commit({ bgEnabled: e.target.checked }));
    qs('#prop-bg-color').addEventListener('input', (e) => commit({ bgColor: e.target.value }));
    const bgOpacitySlider = qs('#prop-bg-opacity');
    const bgOpacityVal = qs('#bg-opacity-val');
    bgOpacitySlider.addEventListener('input', (e) => {
      const bgOpacity = parseInt(e.target.value, 10);
      bgOpacityVal.textContent = bgOpacity + '%';
      commit({ bgOpacity });
    });

    const alignBtns = qsa('.preset-btn[data-align]');
    alignBtns.forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.align === clip.align);
      btn.addEventListener('click', () => {
        commit({ align: btn.dataset.align });
        alignBtns.forEach((b) => b.classList.toggle('is-active', b === btn));
      });
    });

    this._wireAnimationControls(clip);
  }

  _renderClipProperties(clip) {
    if (clip.type === 'text') {
      this._renderTextProperties(clip);
      return;
    }
    if (clip.type === 'audio') {
      this._renderAudioProperties(clip);
      return;
    }
    if (clip.type === 'image') {
      this._renderImageProperties(clip);
      return;
    }

    const media = projectModel.getMedia(clip.mediaId);

    this.propertiesPanel.innerHTML = `
      <div class="panel-header"><h2>Properties</h2></div>
      <div class="prop-section">
        <h3>File Info</h3>
        <div class="prop-row">
          <span class="prop-label">Name</span>
          <input type="text" class="prop-input" value="${escapeHtml(media ? media.name : '')}" readonly style="cursor: default;" />
        </div>
      </div>

      <div class="prop-section">
        <h3>Speed Controls</h3>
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
      </div>

      <div class="prop-section">
        <h3>Audio Controls</h3>
        <div class="prop-row">
          <span class="prop-label">Mute Audio</span>
          <div class="prop-field" style="justify-content: flex-start;">
            <input type="checkbox" id="prop-mute" ${clip.muted ? 'checked' : ''} style="cursor: pointer; width: 16px; height: 16px;" />
          </div>
        </div>
      </div>

      ${this._cropChromaSectionHtml(clip)}

      ${this._animationSectionHtml(clip)}
    `;

    this._wireClipPropertyControls(clip);
  }

  _renderImageProperties(clip) {
    const media = projectModel.getMedia(clip.mediaId);

    this.propertiesPanel.innerHTML = `
      <div class="panel-header"><h2>Properties</h2></div>
      <div class="prop-section">
        <h3>File Info</h3>
        <div class="prop-row">
          <span class="prop-label">Name</span>
          <input type="text" class="prop-input" value="${escapeHtml(media ? media.name : '')}" readonly style="cursor: default;" />
        </div>
      </div>

      ${this._cropChromaSectionHtml(clip)}

      ${this._animationSectionHtml(clip)}
    `;

    this._wireCropChromaControls(clip);
    this._wireAnimationControls(clip);
  }

  /** Shared "Crop Settings" + "Green Screen" markup used by both the video and image properties panels. */
  _cropChromaSectionHtml(clip) {
    return `
      <div class="prop-section">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px;">
          <h3>Crop Settings (%)</h3>
          <button class="preset-btn" id="btn-crop-reset" style="margin-top: 0; padding: 2px 6px;">Reset</button>
        </div>
        ${['top', 'right', 'bottom', 'left'].map((side) => `
          <div class="prop-row">
            <span class="prop-label">${side[0].toUpperCase()}${side.slice(1)}</span>
            <div class="prop-field">
              <input type="range" id="crop-${side}" min="0" max="100" step="1" value="${clip.crop[side]}" />
              <span class="prop-val" id="crop-${side}-val">${clip.crop[side]}%</span>
            </div>
          </div>
        `).join('')}
      </div>

      <div class="prop-section">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px;">
          <h3>Green Screen</h3>
          <input type="checkbox" id="prop-chroma-enabled" ${clip.chromaKeyEnabled ? 'checked' : ''} style="cursor: pointer; width: 16px; height: 16px;" />
        </div>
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
      </div>
    `;
  }

  _renderAudioProperties(clip) {
    const media = projectModel.getMedia(clip.mediaId);
    const duration = clipDuration(clip);
    const maxFade = Math.max(0.1, duration / 2);
    const fadeIn = Math.min(clip.fadeInDuration, maxFade);
    const fadeOut = Math.min(clip.fadeOutDuration, maxFade);

    this.propertiesPanel.innerHTML = `
      <div class="panel-header"><h2>Properties</h2></div>
      <div class="prop-section">
        <h3>File Info</h3>
        <div class="prop-row">
          <span class="prop-label">Name</span>
          <input type="text" class="prop-input" value="${escapeHtml(media ? media.name : '')}" readonly style="cursor: default;" />
        </div>
      </div>

      <div class="prop-section">
        <h3>Volume</h3>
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
      </div>

      <div class="prop-section">
        <h3>Fade</h3>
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
      </div>
    `;

    this._wireAudioPropertyControls(clip);
  }

  _wireAudioPropertyControls(clip) {
    const commit = (patch) => {
      Object.assign(clip, patch);
      projectModel.updateClipProps(clip.id, patch);
      this._refreshLayerIfActive(clip);
    };

    const volumeSlider = qs('#prop-volume');
    const volumeVal = qs('#volume-val');
    volumeSlider.addEventListener('input', (e) => {
      const pct = parseInt(e.target.value, 10);
      volumeVal.textContent = pct + '%';
      commit({ volume: pct / 100 });
    });

    qs('#prop-mute').addEventListener('change', (e) => commit({ muted: e.target.checked }));

    const fadeInSlider = qs('#prop-fade-in');
    const fadeInVal = qs('#fade-in-val');
    fadeInSlider.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      fadeInVal.textContent = val.toFixed(2) + 's';
      commit({ fadeInDuration: val });
    });

    const fadeOutSlider = qs('#prop-fade-out');
    const fadeOutVal = qs('#fade-out-val');
    fadeOutSlider.addEventListener('input', (e) => {
      const val = parseFloat(e.target.value);
      fadeOutVal.textContent = val.toFixed(2) + 's';
      commit({ fadeOutDuration: val });
    });
  }

  /** Shared "Animation (Start -> End)" markup used by both the video and text properties panels. */
  _animationSectionHtml(clip) {
    return `
      <div class="prop-section">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px;">
          <h3>Animation (Start → End)</h3>
          <button class="preset-btn" id="btn-transform-reset" style="margin-top: 0; padding: 2px 6px;">Reset</button>
        </div>
        <p style="font-size: 11px; color: var(--text-tertiary); margin: -4px 0 12px; line-height: 1.5;">
          Position, rotation, scale and opacity animate from Start to End across the clip's duration. Leave both the same for no motion.
        </p>
        <div class="prop-row">
          <span class="prop-label">Easing</span>
          <div class="prop-field">
            <select id="prop-easing" class="prop-input" style="cursor: pointer;">
              ${EASING_OPTIONS.map((o) => `<option value="${o.value}" ${o.value === clip.easing ? 'selected' : ''}>${o.label}</option>`).join('')}
            </select>
          </div>
        </div>
        <h4 style="font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.5px; color: var(--text-tertiary); margin: 16px 0 8px;">Start</h4>
        <div class="prop-row">
          <span class="prop-label">Position X</span>
          <div class="prop-field">
            <input type="range" id="prop-start-pos-x" min="-50" max="50" step="1" value="${clip.startPosition.x}" />
            <span class="prop-val" id="start-pos-x-val">${clip.startPosition.x}%</span>
          </div>
        </div>
        <div class="prop-row">
          <span class="prop-label">Position Y</span>
          <div class="prop-field">
            <input type="range" id="prop-start-pos-y" min="-50" max="50" step="1" value="${clip.startPosition.y}" />
            <span class="prop-val" id="start-pos-y-val">${clip.startPosition.y}%</span>
          </div>
        </div>
        <div class="prop-row">
          <span class="prop-label">Rotation</span>
          <div class="prop-field">
            <input type="range" id="prop-start-rotation" min="-45" max="45" step="1" value="${clip.startRotation}" />
            <span class="prop-val" id="start-rotation-val">${clip.startRotation}°</span>
          </div>
        </div>
        <div class="prop-row">
          <span class="prop-label">Scale</span>
          <div class="prop-field">
            <input type="range" id="prop-start-scale" min="0" max="200" step="1" value="${Math.round(clip.startScale * 100)}" />
            <span class="prop-val" id="start-scale-val">${Math.round(clip.startScale * 100)}%</span>
          </div>
        </div>
        <div class="prop-row">
          <span class="prop-label">Opacity</span>
          <div class="prop-field">
            <input type="range" id="prop-start-opacity" min="0" max="100" step="1" value="${Math.round(clip.startOpacity * 100)}" />
            <span class="prop-val" id="start-opacity-val">${Math.round(clip.startOpacity * 100)}%</span>
          </div>
        </div>
        <h4 style="font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.5px; color: var(--text-tertiary); margin: 16px 0 8px;">End</h4>
        <div class="prop-row">
          <span class="prop-label">Position X</span>
          <div class="prop-field">
            <input type="range" id="prop-end-pos-x" min="-50" max="50" step="1" value="${clip.endPosition.x}" />
            <span class="prop-val" id="end-pos-x-val">${clip.endPosition.x}%</span>
          </div>
        </div>
        <div class="prop-row">
          <span class="prop-label">Position Y</span>
          <div class="prop-field">
            <input type="range" id="prop-end-pos-y" min="-50" max="50" step="1" value="${clip.endPosition.y}" />
            <span class="prop-val" id="end-pos-y-val">${clip.endPosition.y}%</span>
          </div>
        </div>
        <div class="prop-row">
          <span class="prop-label">Rotation</span>
          <div class="prop-field">
            <input type="range" id="prop-end-rotation" min="-45" max="45" step="1" value="${clip.endRotation}" />
            <span class="prop-val" id="end-rotation-val">${clip.endRotation}°</span>
          </div>
        </div>
        <div class="prop-row">
          <span class="prop-label">Scale</span>
          <div class="prop-field">
            <input type="range" id="prop-end-scale" min="0" max="200" step="1" value="${Math.round(clip.endScale * 100)}" />
            <span class="prop-val" id="end-scale-val">${Math.round(clip.endScale * 100)}%</span>
          </div>
        </div>
        <div class="prop-row">
          <span class="prop-label">Opacity</span>
          <div class="prop-field">
            <input type="range" id="prop-end-opacity" min="0" max="100" step="1" value="${Math.round(clip.endOpacity * 100)}" />
            <span class="prop-val" id="end-opacity-val">${Math.round(clip.endOpacity * 100)}%</span>
          </div>
        </div>
      </div>
    `;
  }

  _wireClipPropertyControls(clip) {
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

      projectModel.updateClipProps(clip.id, { speed });
      clip.speed = speed;
      speedSlider.value = speed;
      speedVal.textContent = speed.toFixed(2) + 'x';
      presetBtns.forEach((btn) => {
        btn.classList.toggle('is-active', Math.abs(parseFloat(btn.dataset.speed) - speed) < 0.01);
      });
      this._refreshLayerIfActive(clip);
    };

    speedSlider.addEventListener('input', (e) => updateSpeed(e.target.value));
    presetBtns.forEach((btn) => {
      btn.addEventListener('click', () => updateSpeed(btn.dataset.speed));
      btn.classList.toggle('is-active', Math.abs(parseFloat(btn.dataset.speed) - clip.speed) < 0.01);
    });

    const muteCheck = qs('#prop-mute');
    muteCheck.addEventListener('change', (e) => {
      clip.muted = e.target.checked;
      projectModel.updateClipProps(clip.id, { muted: clip.muted });
      this._refreshLayerIfActive(clip);
    });

    this._wireCropChromaControls(clip);

    // ---- Animation (start/end position, rotation, scale, opacity + easing) ----
    this._wireAnimationControls(clip);
  }

  /** Wires the shared "Crop Settings" + "Green Screen" controls used by both the video and image properties panels. */
  _wireCropChromaControls(clip) {
    const cropSliders = { top: qs('#crop-top'), right: qs('#crop-right'), bottom: qs('#crop-bottom'), left: qs('#crop-left') };
    const cropVals = { top: qs('#crop-top-val'), right: qs('#crop-right-val'), bottom: qs('#crop-bottom-val'), left: qs('#crop-left-val') };

    const applyCrop = () => {
      projectModel.updateClipProps(clip.id, { crop: { ...clip.crop } });
      this._refreshLayerIfActive(clip);
    };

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

    const resetCropBtn = qs('#btn-crop-reset');
    resetCropBtn.addEventListener('click', () => {
      Object.keys(cropSliders).forEach((side) => {
        clip.crop[side] = 0;
        cropSliders[side].value = 0;
        cropVals[side].textContent = '0%';
      });
      applyCrop();
    });

    // ---- Green screen (chroma key) ----
    const chromaCommit = (patch) => {
      Object.assign(clip, patch);
      projectModel.updateClipProps(clip.id, patch);
      this._refreshLayerIfActive(clip);
    };

    const chromaControls = qs('#chroma-controls');
    qs('#prop-chroma-enabled').addEventListener('change', (e) => {
      chromaControls.style.display = e.target.checked ? '' : 'none';
      chromaCommit({ chromaKeyEnabled: e.target.checked });
    });

    const chromaColorInput = qs('#prop-chroma-color');
    chromaColorInput.addEventListener('input', (e) => chromaCommit({ chromaKeyColor: e.target.value }));
    qs('#btn-chroma-green').addEventListener('click', () => {
      chromaColorInput.value = '#00ff00';
      chromaCommit({ chromaKeyColor: '#00ff00' });
    });
    qs('#btn-chroma-blue').addEventListener('click', () => {
      chromaColorInput.value = '#0047ab';
      chromaCommit({ chromaKeyColor: '#0047ab' });
    });

    const chromaSimilaritySlider = qs('#prop-chroma-similarity');
    const chromaSimilarityVal = qs('#chroma-similarity-val');
    chromaSimilaritySlider.addEventListener('input', (e) => {
      const val = parseInt(e.target.value, 10);
      chromaSimilarityVal.textContent = val + '%';
      chromaCommit({ chromaKeySimilarity: val });
    });

    const chromaSmoothnessSlider = qs('#prop-chroma-smoothness');
    const chromaSmoothnessVal = qs('#chroma-smoothness-val');
    chromaSmoothnessSlider.addEventListener('input', (e) => {
      const val = parseInt(e.target.value, 10);
      chromaSmoothnessVal.textContent = val + '%';
      chromaCommit({ chromaKeySmoothness: val });
    });
  }

  /** Wires the shared Animation (Start/End) controls used by both the video and text properties panels. */
  _wireAnimationControls(clip) {
    const commit = (patch) => {
      Object.assign(clip, patch);
      projectModel.updateClipProps(clip.id, patch);
      this._refreshLayerIfActive(clip);
    };

    qs('#prop-easing').addEventListener('change', (e) => commit({ easing: e.target.value }));

    const startPosXSlider = qs('#prop-start-pos-x');
    const startPosXVal = qs('#start-pos-x-val');
    const startPosYSlider = qs('#prop-start-pos-y');
    const startPosYVal = qs('#start-pos-y-val');
    const startRotationSlider = qs('#prop-start-rotation');
    const startRotationVal = qs('#start-rotation-val');
    const startScaleSlider = qs('#prop-start-scale');
    const startScaleVal = qs('#start-scale-val');
    const startOpacitySlider = qs('#prop-start-opacity');
    const startOpacityVal = qs('#start-opacity-val');
    const endPosXSlider = qs('#prop-end-pos-x');
    const endPosXVal = qs('#end-pos-x-val');
    const endPosYSlider = qs('#prop-end-pos-y');
    const endPosYVal = qs('#end-pos-y-val');
    const endRotationSlider = qs('#prop-end-rotation');
    const endRotationVal = qs('#end-rotation-val');
    const endScaleSlider = qs('#prop-end-scale');
    const endScaleVal = qs('#end-scale-val');
    const endOpacitySlider = qs('#prop-end-opacity');
    const endOpacityVal = qs('#end-opacity-val');

    startPosXSlider.addEventListener('input', (e) => {
      const x = parseInt(e.target.value, 10);
      startPosXVal.textContent = x + '%';
      commit({ startPosition: { ...clip.startPosition, x } });
    });
    startPosYSlider.addEventListener('input', (e) => {
      const y = parseInt(e.target.value, 10);
      startPosYVal.textContent = y + '%';
      commit({ startPosition: { ...clip.startPosition, y } });
    });
    startRotationSlider.addEventListener('input', (e) => {
      const startRotation = parseInt(e.target.value, 10);
      startRotationVal.textContent = startRotation + '°';
      commit({ startRotation });
    });
    startScaleSlider.addEventListener('input', (e) => {
      const startScale = parseInt(e.target.value, 10) / 100;
      startScaleVal.textContent = Math.round(startScale * 100) + '%';
      commit({ startScale });
    });
    startOpacitySlider.addEventListener('input', (e) => {
      const startOpacity = parseInt(e.target.value, 10) / 100;
      startOpacityVal.textContent = Math.round(startOpacity * 100) + '%';
      commit({ startOpacity });
    });
    endPosXSlider.addEventListener('input', (e) => {
      const x = parseInt(e.target.value, 10);
      endPosXVal.textContent = x + '%';
      commit({ endPosition: { ...clip.endPosition, x } });
    });
    endPosYSlider.addEventListener('input', (e) => {
      const y = parseInt(e.target.value, 10);
      endPosYVal.textContent = y + '%';
      commit({ endPosition: { ...clip.endPosition, y } });
    });
    endRotationSlider.addEventListener('input', (e) => {
      const endRotation = parseInt(e.target.value, 10);
      endRotationVal.textContent = endRotation + '°';
      commit({ endRotation });
    });
    endScaleSlider.addEventListener('input', (e) => {
      const endScale = parseInt(e.target.value, 10) / 100;
      endScaleVal.textContent = Math.round(endScale * 100) + '%';
      commit({ endScale });
    });
    endOpacitySlider.addEventListener('input', (e) => {
      const endOpacity = parseInt(e.target.value, 10) / 100;
      endOpacityVal.textContent = Math.round(endOpacity * 100) + '%';
      commit({ endOpacity });
    });

    qs('#btn-transform-reset').addEventListener('click', () => {
      qs('#prop-easing').value = 'linear';
      startPosXSlider.value = 0; startPosXVal.textContent = '0%';
      startPosYSlider.value = 0; startPosYVal.textContent = '0%';
      startRotationSlider.value = 0; startRotationVal.textContent = '0°';
      startScaleSlider.value = 100; startScaleVal.textContent = '100%';
      startOpacitySlider.value = 100; startOpacityVal.textContent = '100%';
      endPosXSlider.value = 0; endPosXVal.textContent = '0%';
      endPosYSlider.value = 0; endPosYVal.textContent = '0%';
      endRotationSlider.value = 0; endRotationVal.textContent = '0°';
      endScaleSlider.value = 100; endScaleVal.textContent = '100%';
      endOpacitySlider.value = 100; endOpacityVal.textContent = '100%';
      commit({
        easing: 'linear',
        startPosition: { x: 0, y: 0 }, endPosition: { x: 0, y: 0 },
        startRotation: 0, endRotation: 0,
        startScale: 1, endScale: 1,
        startOpacity: 1, endOpacity: 1,
      });
    });
  }
}
