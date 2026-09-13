/**
 * FFmpegEngine.js
 * Render + encode engine for Export.
 *
 * Deliberately NOT ffmpeg.wasm, despite the filename this scaffold left
 * behind: this project has no build step (plain `<script type="module">`,
 * no bundler), so ffmpeg.wasm would mean pulling a ~30MB core from a CDN
 * at export time and — for the threaded build — serving the app with
 * COOP/COEP headers a plain static file server doesn't send. Instead,
 * every active timeline layer (video/text/audio) is composited onto an
 * offscreen canvas frame-by-frame and encoded live with the browser's own
 * MediaRecorder, via `canvas.captureStream()` for video and a Web Audio
 * `MediaStreamAudioDestinationNode` for the mixed audio. No dependency,
 * works fully offline. The tradeoff: since the underlying <video>/<audio>
 * elements have to actually play to decode, a render takes about as long
 * as the project's own duration (real time, not faster).
 */
import { projectModel } from '../core/ProjectModel.js';
import { clipEnd, clipDuration, getAnimatedTransform } from '../timeline/Clip.js';
import { computeFadeVolume } from '../audio/AudioClip.js';
import { applyChromaKey, hexToRgb } from '../effects/ChromaKey.js';
import { hexToRgba } from '../utils/color.js';

const MAX_CHROMA_DIM = 1280; // same real-time-safety cap the live preview uses (Timeline.js)
const RESYNC_THRESHOLD_S = 0.3;

const FORMAT_CANDIDATES = [
  { id: 'mp4', label: 'MP4 (H.264)', mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', ext: 'mp4' },
  { id: 'webm-vp9', label: 'WebM (VP9)', mimeType: 'video/webm;codecs=vp9,opus', ext: 'webm' },
  { id: 'webm-vp8', label: 'WebM (VP8)', mimeType: 'video/webm;codecs=vp8,opus', ext: 'webm' },
];

/** Formats actually recordable in this browser, in preference order. */
export function getSupportedFormats() {
  if (!window.MediaRecorder) return [];
  return FORMAT_CANDIDATES.filter((f) => MediaRecorder.isTypeSupported(f.mimeType));
}

// ---- Pure drawing helpers (canvas equivalents of Timeline.js's DOM/CSS compositing) ----

function containFit(srcW, srcH, boxW, boxH) {
  if (!srcW || !srcH) return { dx: 0, dy: 0, dw: boxW, dh: boxH };
  const scale = Math.min(boxW / srcW, boxH / srcH);
  const dw = srcW * scale;
  const dh = srcH * scale;
  return { dx: (boxW - dw) / 2, dy: (boxH - dh) / 2, dw, dh };
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/** Splits on explicit newlines first, then wraps each paragraph to `maxWidth` — mirrors `white-space: pre-wrap`. */
function wrapTextLines(ctx, text, maxWidth) {
  const paragraphs = String(text ?? '').split('\n');
  const lines = [];
  for (const para of paragraphs) {
    if (para === '') {
      lines.push('');
      continue;
    }
    const words = para.split(' ');
    let current = '';
    for (const word of words) {
      const test = current ? `${current} ${word}` : word;
      if (current && ctx.measureText(test).width > maxWidth) {
        lines.push(current);
        current = word;
      } else {
        current = test;
      }
    }
    if (current) lines.push(current);
  }
  return lines.length ? lines : [''];
}

function drawChromaKeyedFrame(ctx, mediaEl, srcW, srcH, dx, dy, dw, dh, clip, bufferCache) {
  const scale = Math.min(1, MAX_CHROMA_DIM / Math.max(srcW, srcH));
  const bw = Math.max(1, Math.round(srcW * scale));
  const bh = Math.max(1, Math.round(srcH * scale));

  if (!bufferCache.canvas) {
    bufferCache.canvas = document.createElement('canvas');
    bufferCache.ctx = bufferCache.canvas.getContext('2d', { willReadFrequently: true });
  }
  if (bufferCache.canvas.width !== bw || bufferCache.canvas.height !== bh) {
    bufferCache.canvas.width = bw;
    bufferCache.canvas.height = bh;
  }

  const bctx = bufferCache.ctx;
  bctx.drawImage(mediaEl, 0, 0, bw, bh);
  const frame = bctx.getImageData(0, 0, bw, bh);
  applyChromaKey(frame, hexToRgb(clip.chromaKeyColor), clip.chromaKeySimilarity, clip.chromaKeySmoothness);
  bctx.putImageData(frame, 0, 0);
  ctx.drawImage(bufferCache.canvas, dx, dy, dw, dh);
}

/**
 * Draws one video/image clip's active frame — shared by drawVideoLayer and
 * drawImageLayer below, which just resolve `srcW`/`srcH` differently.
 * Composition order mirrors the CSS in properties.css: an outer wrapper
 * transform (translate% + scale, both relative to the full canvas), then
 * the crop (clip-path inset, in the *unrotated* canvas-sized box) and
 * finally the rotation. Both scale and rotation pivot around `clip.pivot`
 * (default 50%/50% — the frame's center, i.e. unchanged from before that
 * property existed) — exactly like `.preview-layer__video`'s
 * `transform-origin` on a 100%-sized element (see Timeline.js's
 * _applyLayerStyle, which computes the same pivotOrigin for the live preview).
 */
function drawMediaLayer(ctx, layer, transform, canvasW, canvasH, srcW, srcH) {
  const { clip, mediaEl } = layer;
  const { x, y, rotation, scale, opacity } = transform;
  if (opacity <= 0 || !mediaEl || !srcW || !srcH) return;

  ctx.save();
  ctx.globalAlpha = opacity;
  const pivot = clip.pivot || { x: 50, y: 50 };
  const px = (pivot.x / 100) * canvasW;
  const py = (pivot.y / 100) * canvasH;
  ctx.translate(px, py);
  ctx.translate((x / 100) * canvasW, (y / 100) * canvasH);
  ctx.scale(scale, scale);
  ctx.translate(-px, -py);

  ctx.translate(px, py);
  ctx.rotate((rotation * Math.PI) / 180);
  ctx.translate(-px, -py);

  const crop = clip.crop || { top: 0, right: 0, bottom: 0, left: 0 };
  const insetTop = (crop.top / 100) * canvasH;
  const insetRight = (crop.right / 100) * canvasW;
  const insetBottom = (crop.bottom / 100) * canvasH;
  const insetLeft = (crop.left / 100) * canvasW;
  ctx.beginPath();
  ctx.rect(insetLeft, insetTop, Math.max(0, canvasW - insetLeft - insetRight), Math.max(0, canvasH - insetTop - insetBottom));
  ctx.clip();

  const { dx, dy, dw, dh } = containFit(srcW, srcH, canvasW, canvasH);

  if (clip.chromaKeyEnabled) {
    drawChromaKeyedFrame(ctx, mediaEl, srcW, srcH, dx, dy, dw, dh, clip, layer.chromaBuffer);
  } else {
    ctx.drawImage(mediaEl, dx, dy, dw, dh);
  }

  ctx.restore();
}

function drawVideoLayer(ctx, layer, transform, canvasW, canvasH) {
  const { mediaEl } = layer;
  if (!mediaEl || mediaEl.readyState < 2) return;
  drawMediaLayer(ctx, layer, transform, canvasW, canvasH, mediaEl.videoWidth, mediaEl.videoHeight);
}

/** Images are static — no readyState to wait on, just `.complete`. */
function drawImageLayer(ctx, layer, transform, canvasW, canvasH) {
  const { mediaEl } = layer;
  if (!mediaEl || !mediaEl.complete) return;
  drawMediaLayer(ctx, layer, transform, canvasW, canvasH, mediaEl.naturalWidth, mediaEl.naturalHeight);
}

/**
 * Draws one text clip. Mirrors `.preview-text` (padding 4%, vertical
 * center, horizontal align) + `.preview-text__box` (its own rotation,
 * pivoting around the box's own center rather than the canvas center —
 * unlike the video layer, see drawVideoLayer).
 */
function drawTextLayer(ctx, clip, transform, canvasW, canvasH) {
  const { x, y, rotation, scale, opacity } = transform;
  if (opacity <= 0) return;

  ctx.save();
  ctx.globalAlpha = opacity;
  const cx = canvasW / 2;
  const cy = canvasH / 2;
  ctx.translate(cx, cy);
  ctx.translate((x / 100) * canvasW, (y / 100) * canvasH);
  ctx.scale(scale, scale);
  ctx.translate(-cx, -cy);

  const padX = 0.04 * canvasW;
  const padY = 0.04 * canvasH;
  const maxWidth = Math.max(1, canvasW - 2 * padX);
  const fontSizePx = (clip.fontSize / 100) * canvasH;
  const lineHeight = fontSizePx * 1.25;
  const fontStyle = clip.italic ? 'italic ' : '';
  const fontWeight = clip.bold ? '700' : '400';
  ctx.font = `${fontStyle}${fontWeight} ${fontSizePx}px ${clip.fontFamily}`;
  ctx.textBaseline = 'alphabetic';

  const lines = wrapTextLines(ctx, clip.text, maxWidth);
  const lineWidths = lines.map((l) => ctx.measureText(l).width);
  const textBlockWidth = Math.max(1, ...lineWidths);
  const textBlockHeight = lines.length * lineHeight;

  const contentHeight = canvasH - 2 * padY;
  const blockTop = padY + (contentHeight - textBlockHeight) / 2;

  let blockLeft;
  if (clip.align === 'left') blockLeft = padX;
  else if (clip.align === 'right') blockLeft = canvasW - padX - textBlockWidth;
  else blockLeft = cx - textBlockWidth / 2;

  const boxPadX = 0.45 * fontSizePx;
  const boxPadY = 0.15 * fontSizePx;
  const boxLeft = blockLeft - boxPadX;
  const boxTop = blockTop - boxPadY;
  const boxWidth = textBlockWidth + boxPadX * 2;
  const boxHeight = textBlockHeight + boxPadY * 2;
  const boxCx = boxLeft + boxWidth / 2;
  const boxCy = boxTop + boxHeight / 2;

  ctx.translate(boxCx, boxCy);
  ctx.rotate((rotation * Math.PI) / 180);
  ctx.translate(-boxCx, -boxCy);

  if (clip.bgEnabled) {
    ctx.fillStyle = hexToRgba(clip.bgColor, clip.bgOpacity);
    drawRoundedRect(ctx, boxLeft, boxTop, boxWidth, boxHeight, 0.15 * fontSizePx);
    ctx.fill();
  }

  ctx.textAlign = clip.align === 'left' ? 'left' : clip.align === 'right' ? 'right' : 'center';
  // The live preview's outline is a fixed 2px CSS text-shadow; scale it to
  // this canvas's resolution using the preview's typical ~960px width as baseline.
  const outlineOffset = 2 * (canvasW / 960);

  lines.forEach((line, i) => {
    if (!line) return;
    const lineY = blockTop + i * lineHeight + fontSizePx * 0.85;
    const lineX = clip.align === 'left' ? blockLeft : clip.align === 'right' ? blockLeft + textBlockWidth : blockLeft + textBlockWidth / 2;

    if (clip.outline) {
      ctx.fillStyle = '#000';
      [[-outlineOffset, -outlineOffset], [outlineOffset, -outlineOffset], [-outlineOffset, outlineOffset], [outlineOffset, outlineOffset]].forEach(([ox, oy]) => {
        ctx.fillText(line, lineX + ox, lineY + oy);
      });
    }
    ctx.fillStyle = clip.color;
    ctx.fillText(line, lineX, lineY);
  });

  ctx.restore();
}

/**
 * Renders the whole project in real time and encodes it with MediaRecorder.
 * One-shot: create, call `run()` once, discard.
 */
export class RecordingEngine {
  constructor({ width, height, fps = 30, mimeType, videoBitsPerSecond, masterVolume = 0.8 }) {
    this.width = width;
    this.height = height;
    this.fps = fps;
    this.mimeType = mimeType;
    this.videoBitsPerSecond = videoBitsPerSecond;
    this.masterVolume = masterVolume;

    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = height;
    this.ctx = this.canvas.getContext('2d');

    // Elements must be real, attached document nodes to decode reliably —
    // parked off-screen rather than `display:none` (which some browsers
    // throttle) so playback keeps pace with the render clock.
    this._container = document.createElement('div');
    this._container.style.cssText = 'position:fixed; left:-99999px; top:0; width:1px; height:1px; overflow:hidden;';
    document.body.appendChild(this._container);

    this._layers = new Map(); // trackId -> layer
    this._chunks = [];
    this._recorder = null;
    this._audioCtx = null;
    this._destination = null;
    this._rafId = null;
    this._cancelled = false;
    this._t = 0;
  }

  /** @returns {Promise<Blob>} Resolves with the encoded file, rejects on error or cancel. */
  run({ onProgress } = {}) {
    return new Promise((resolve, reject) => {
      const totalDuration = projectModel.getTotalDuration();
      if (totalDuration <= 0) {
        this._teardown();
        reject(new Error('Nothing to export — the timeline is empty.'));
        return;
      }
      this._totalDuration = totalDuration;
      this._onProgress = onProgress;

      const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
      this._audioCtx = new AudioContextCtor();
      this._destination = this._audioCtx.createMediaStreamDestination();

      // Keeps the audio destination's track "alive" even when nothing else
      // ever connects to it — an image-only timeline (no video/audio clip)
      // never creates a MediaElementAudioSourceNode at all (see
      // _createLayer below), and a mixed video+audio MediaStream whose
      // audio track receives zero audio-graph callbacks makes MediaRecorder
      // silently produce a 0-byte file instead of erroring, at least on
      // this Chromium build. A permanently-connected (but silent) source
      // avoids that regardless of what's on the timeline.
      const silence = this._audioCtx.createConstantSource();
      const silenceGain = this._audioCtx.createGain();
      silenceGain.gain.value = 0;
      silence.connect(silenceGain).connect(this._destination);
      silence.start();

      const videoStream = this.canvas.captureStream(this.fps);
      const mixedStream = new MediaStream([...videoStream.getVideoTracks(), ...this._destination.stream.getAudioTracks()]);

      try {
        this._recorder = new MediaRecorder(mixedStream, {
          mimeType: this.mimeType,
          videoBitsPerSecond: this.videoBitsPerSecond,
        });
      } catch (err) {
        this._teardown();
        reject(err);
        return;
      }

      this._recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) this._chunks.push(e.data);
      };
      this._recorder.onerror = (e) => {
        this._teardown();
        reject(e.error || new Error('Recording failed'));
      };
      this._recorder.onstop = () => {
        const blob = new Blob(this._chunks, { type: this.mimeType.split(';')[0] });
        this._teardown();
        if (this._cancelled) reject(new Error('cancelled'));
        else resolve(blob);
      };

      this._recorder.start(1000);
      this._t = 0;
      this._lastTs = performance.now();
      this._rafId = requestAnimationFrame((ts) => this._tick(ts));
    });
  }

  /** Aborts a run in progress; `run()`'s promise rejects with an Error('cancelled'). */
  cancel() {
    this._cancelled = true;
    if (this._rafId) cancelAnimationFrame(this._rafId);
    this._rafId = null;
    if (this._recorder && this._recorder.state !== 'inactive') this._recorder.stop();
    else this._teardown();
  }

  _tick(ts) {
    const deltaSeconds = Math.min(0.25, (ts - this._lastTs) / 1000);
    this._lastTs = ts;
    this._t += deltaSeconds;

    if (this._t >= this._totalDuration) {
      this._drawFrame(this._totalDuration);
      this._onProgress?.(1, this._totalDuration, this._totalDuration);
      this._rafId = null;
      if (this._recorder.state !== 'inactive') this._recorder.stop();
      return;
    }

    this._syncLayers(this._t);
    this._drawFrame(this._t);
    this._onProgress?.(this._t / this._totalDuration, this._t, this._totalDuration);

    this._rafId = requestAnimationFrame((next) => this._tick(next));
  }

  /** Creates/tears down per-track layers to match whichever clip is active at `t`, mirrors Timeline.js's `_syncPreviewToPlayhead`. */
  _syncLayers(t) {
    const activeByTrack = new Map();
    for (const track of projectModel.tracks) {
      const clip = track.clips.find((c) => t >= c.timelineStart && t < clipEnd(c));
      if (clip) activeByTrack.set(track.id, clip);
    }

    for (const [trackId, layer] of [...this._layers]) {
      if (activeByTrack.get(trackId)?.id !== layer.clip.id) {
        layer.mediaEl?.pause?.();
        layer.mediaEl?.remove();
        this._layers.delete(trackId);
      }
    }

    for (const track of projectModel.tracks) {
      const clip = activeByTrack.get(track.id);
      if (!clip) continue;

      let layer = this._layers.get(track.id);
      if (!layer) {
        layer = this._createLayer(clip, t);
        this._layers.set(track.id, layer);
      }
      if (layer.mediaEl && layer.type !== 'image') this._seekLayerIfNeeded(layer, clip, t);
      if (layer.gainNode) this._updateLayerGain(layer, clip, t);
    }
  }

  _createLayer(clip, t) {
    if (clip.type === 'text') return { clip, type: 'text' };

    const media = projectModel.getMedia(clip.mediaId);
    if (!media) return { clip, type: clip.type }; // dangling reference (media removed mid-project) — draws/plays nothing

    if (clip.type === 'image') {
      const el = document.createElement('img');
      el.src = media.url;
      this._container.appendChild(el);
      return { clip, type: 'image', mediaEl: el, chromaBuffer: {} };
    }

    const el = document.createElement(clip.type === 'audio' ? 'audio' : 'video');
    el.src = media.url;
    el.muted = false;
    el.volume = 1;
    el.playbackRate = clip.speed;
    el.preload = 'auto';
    this._container.appendChild(el);

    const layer = { clip, type: clip.type, mediaEl: el, chromaBuffer: {} };

    const source = this._audioCtx.createMediaElementSource(el);
    const gain = this._audioCtx.createGain();
    gain.gain.value = 0;
    source.connect(gain).connect(this._destination);
    layer.gainNode = gain;

    const startPlayback = () => {
      const desired = Math.max(0, clip.trimIn + (t - clip.timelineStart) * clip.speed);
      el.currentTime = desired;
      el.play().catch(() => {});
    };
    if (el.readyState >= 1) startPlayback();
    else el.addEventListener('loadedmetadata', startPlayback, { once: true });

    return layer;
  }

  _seekLayerIfNeeded(layer, clip, t) {
    const el = layer.mediaEl;
    if (!el || el.readyState < 1) return;
    const desired = Math.max(0, clip.trimIn + (t - clip.timelineStart) * clip.speed);
    if (Math.abs(el.currentTime - desired) > RESYNC_THRESHOLD_S) el.currentTime = desired;
    if (el.paused) el.play().catch(() => {});
  }

  _updateLayerGain(layer, clip, t) {
    if (clip.type === 'audio') {
      const duration = clipDuration(clip);
      const localTime = t - clip.timelineStart;
      layer.gainNode.gain.value = clip.muted ? 0 : this.masterVolume * computeFadeVolume(clip, localTime, duration);
    } else {
      // Unlike HTMLMediaElement.volume (clamped to [0,1] in the live
      // preview — see Timeline.js's _applyLayerStyle), a GainNode's gain
      // has no such ceiling, so clip.volume's full 0-200% range comes
      // through as real amplification here, not just attenuation.
      layer.gainNode.gain.value = clip.muted ? 0 : this.masterVolume * clip.volume;
    }
  }

  _drawFrame(t) {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);

    // Reverse track order so the front-most (index 0) layer paints last (on top) — matches Timeline.js.
    for (const track of [...projectModel.tracks].reverse()) {
      const layer = this._layers.get(track.id);
      if (!layer) continue;
      const transform = getAnimatedTransform(layer.clip, t);
      if (layer.type === 'text') drawTextLayer(ctx, layer.clip, transform, w, h);
      else if (layer.type === 'video') drawVideoLayer(ctx, layer, transform, w, h);
      else if (layer.type === 'image') drawImageLayer(ctx, layer, transform, w, h);
      // 'audio' layers have nothing to paint.
    }
  }

  _teardown() {
    if (this._rafId) cancelAnimationFrame(this._rafId);
    this._rafId = null;
    for (const layer of this._layers.values()) {
      layer.mediaEl?.pause?.();
      layer.mediaEl?.remove();
    }
    this._layers.clear();
    this._container.remove();
    if (this._audioCtx) this._audioCtx.close().catch(() => {});
  }
}
