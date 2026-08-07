/**
 * ProjectModel.js
 * Data model describing a project: media pool, tracks and clips.
 *
 * Splits "media pool" facts (the imported source file) from "clip"
 * instances (an edited placement of that media on a track), so the same
 * source could in principle be placed more than once with different trims.
 */
import { eventBus } from './EventBus.js';
import { createClip, clipDuration, clipEnd, getAnimatedTransform } from '../timeline/Clip.js';

let nextMediaId = 1;
let nextTrackId = 1;
let nextLayerNumber = 1;
const MAX_RESOLVE_ITERATIONS = 200;

export class ProjectModel {
  constructor() {
    this.mediaPool = [];
    this.tracks = [this._createTrack()];
  }

  // ---- Media pool -----------------------------------------------------

  /**
   * `sourcePath` is the absolute on-disk path of a freshly imported file
   * (resolved via window.api.getPathForFile — see videoImporter.js /
   * AudioImporter.js), used at save time to copy it into the project's
   * media folder. `fileName` is that copy's name once it's been made (see
   * ProjectStore.js) — present on media restored from a saved project, or
   * on media re-saved after its first copy.
   */
  addMedia({ name, file, url, duration, width, height, kind = 'video', peaks = null, sourcePath = null, fileName = null }) {
    const media = {
      id: 'media_' + nextMediaId++ + '_' + Math.random().toString(36).slice(2, 8),
      name,
      file,
      url,
      duration,
      width,
      height,
      kind,
      peaks,
      sourcePath,
      fileName,
    };
    this.mediaPool.push(media);
    eventBus.emit('media:added', media);
    return media;
  }

  getMedia(mediaId) {
    return this.mediaPool.find((m) => m.id === mediaId) || null;
  }

  // ---- Tracks / clips ---------------------------------------------------

  getTrack(trackId) {
    return this.tracks.find((t) => t.id === trackId) || null;
  }

  /** End time of the latest clip on any track — 0 if the timeline is empty. */
  getTotalDuration() {
    const ends = this.tracks.flatMap((t) => t.clips.map(clipEnd));
    return ends.length ? Math.max(...ends) : 0;
  }

  getClip(clipId) {
    for (const track of this.tracks) {
      const clip = track.clips.find((c) => c.id === clipId);
      if (clip) return clip;
    }
    return null;
  }

  /**
   * Finds the clip covering `time` on the front-most layer that has one.
   * `this.tracks` order is both the visual top-to-bottom row order and the
   * compositing front-to-back order, so the first match wins.
   */
  getTopClipAt(time) {
    for (const track of this.tracks) {
      const clip = track.clips.find((c) => time >= c.timelineStart && time < clipEnd(c));
      if (clip) return clip;
    }
    return null;
  }

  /** Adds a new video layer, stacked on top (front) of existing layers. */
  addTrack() {
    const track = this._createTrack();
    this.tracks.unshift(track);
    eventBus.emit('track:added', track);
    return track;
  }

  /** Removes a layer, unless it's the only one left. */
  removeTrack(trackId) {
    if (this.tracks.length <= 1) return false;
    const track = this.getTrack(trackId);
    if (!track) return false;
    this.tracks = this.tracks.filter((t) => t.id !== trackId);
    eventBus.emit('track:removed', track);
    return true;
  }

  _createTrack() {
    return {
      id: 'track_' + nextTrackId++ + '_' + Math.random().toString(36).slice(2, 6),
      type: 'video',
      clips: [],
      layerNumber: nextLayerNumber++,
    };
  }

  /**
   * Adds a clip to a track at (or near) the desired start time, clamping
   * away from any overlap with existing clips on that track.
   */
  addClip(trackId, { mediaId, timelineStart, trimIn, trimOut, speed = 1, muted = false, crop = null, type = 'video', volume = 1, fadeInDuration = 0, fadeOutDuration = 0 }) {
    const track = this.getTrack(trackId);
    if (!track) return null;

    const clip = createClip({ mediaId, trackId, timelineStart: 0, trimIn, trimOut, speed, muted, crop, type, volume, fadeInDuration, fadeOutDuration });
    clip.timelineStart = this._resolveStart(track.clips, timelineStart, clipDuration(clip), null);

    track.clips.push(clip);
    eventBus.emit('clip:added', clip);
    return clip;
  }

  /** Adds a text overlay clip (3s default duration), clamped away from overlap like addClip. */
  addTextClip(trackId, { timelineStart, text = 'Text' }) {
    const track = this.getTrack(trackId);
    if (!track) return null;

    const clip = createClip({ trackId, timelineStart: 0, trimIn: 0, trimOut: 3, type: 'text', text });
    clip.timelineStart = this._resolveStart(track.clips, timelineStart, clipDuration(clip), null);

    track.clips.push(clip);
    eventBus.emit('clip:added', clip);
    return clip;
  }

  /**
   * Creates a new clip carrying a full copy of `sourceClip`'s properties
   * (crop, transform, keyframes, text styling, chroma key, etc. — everything
   * except id/trackId/timelineStart), placed on `trackId` clamped away from
   * overlap near `desiredStart`. Shared by Timeline.js's Duplicate (Ctrl+D)
   * and Copy/Paste (Ctrl+C / Ctrl+V). `sourceClip` is deep-cloned first so
   * the new clip never shares array/object fields (keyframes, crop, etc.)
   * with the original — editing one must never silently edit the other.
   */
  insertClipCopy(sourceClip, trackId, desiredStart) {
    const track = this.getTrack(trackId);
    if (!track) return null;

    const clip = createClip({ ...structuredClone(sourceClip), trackId, timelineStart: 0 });
    clip.timelineStart = this._resolveStart(track.clips, desiredStart, clipDuration(clip), null);

    track.clips.push(clip);
    eventBus.emit('clip:added', clip);
    return clip;
  }

  /** Moves an existing clip to a new start time, clamped against neighbors. */
  moveClip(clipId, desiredStart) {
    const { track, clip } = this._findClipAndTrack(clipId);
    if (!clip) return null;

    clip.timelineStart = this._resolveStart(track.clips, desiredStart, clipDuration(clip), clip.id);
    eventBus.emit('clip:updated', clip);
    return clip;
  }

  /** Moves a clip to a different layer, landing near `desiredStart` there (or just moveClip if the track is unchanged). */
  moveClipToTrack(clipId, newTrackId, desiredStart) {
    const { track: oldTrack, clip } = this._findClipAndTrack(clipId);
    if (!clip) return null;
    if (oldTrack.id === newTrackId) return this.moveClip(clipId, desiredStart);

    const newTrack = this.getTrack(newTrackId);
    if (!newTrack) return null;

    oldTrack.clips = oldTrack.clips.filter((c) => c.id !== clipId);
    eventBus.emit('clip:removed', clip); // clip.trackId still points at oldTrack here, so its Track instance drops it

    clip.trackId = newTrackId;
    clip.timelineStart = this._resolveStart(newTrack.clips, desiredStart, clipDuration(clip), null);
    newTrack.clips.push(clip);
    eventBus.emit('clip:added', clip); // clip.trackId now points at newTrack, so its Track instance picks it up

    return clip;
  }

  /**
   * Adjusts a clip's left or right trim edge.
   * @param {'in'|'out'} edge
   * @param {number} newTime  New timeline-space time for that edge.
   */
  trimClip(clipId, edge, newTime) {
    const { track, clip } = this._findClipAndTrack(clipId);
    if (!clip) return null;

    const media = this.getMedia(clip.mediaId);
    // Images have no real source footage to run out of, so their on-timeline
    // duration is only bounded by neighboring clips, not media.duration.
    const sourceDuration = clip.type === 'image' ? Infinity : (media ? media.duration : Infinity);
    const others = track.clips.filter((c) => c.id !== clip.id).sort((a, b) => a.timelineStart - b.timelineStart);

    if (edge === 'in') {
      const prev = [...others].reverse().find((c) => clipEnd(c) <= clip.timelineStart + 1e-6);
      const minStart = prev ? clipEnd(prev) : 0;
      const maxStart = clipEnd(clip) - 0.05; // keep at least a sliver of duration
      const neighborClampedStart = Math.min(Math.max(newTime, minStart), maxStart);

      // The neighbor clamp alone isn't enough — trimIn can't go below 0 (no
      // more source footage before the current in-point). Clamp trimIn by
      // source availability first, then derive timelineStart from *that*
      // actually-achievable delta, so the two never drift out of sync.
      const requestedDeltaSeconds = (neighborClampedStart - clip.timelineStart) * clip.speed;
      const newTrimIn = Math.min(Math.max(clip.trimIn + requestedDeltaSeconds, 0), clip.trimOut - 0.05);
      const actualDeltaSeconds = newTrimIn - clip.trimIn;

      clip.timelineStart = clip.timelineStart + actualDeltaSeconds / clip.speed;
      clip.trimIn = newTrimIn;
    } else {
      const next = others.find((c) => c.timelineStart >= clip.timelineStart - 1e-6);
      const maxEnd = next ? next.timelineStart : Infinity;
      const minEnd = clip.timelineStart + 0.05;
      const newEnd = Math.min(Math.max(newTime, minEnd), maxEnd);
      const newDurationSeconds = (newEnd - clip.timelineStart) * clip.speed;
      clip.trimOut = Math.min(clip.trimIn + newDurationSeconds, sourceDuration);
    }

    eventBus.emit('clip:updated', clip);
    return clip;
  }

  /** Splits a clip into two independent clips at `time` (timeline space). */
  splitClip(clipId, time) {
    const { track, clip } = this._findClipAndTrack(clipId);
    if (!clip) return null;
    if (time <= clip.timelineStart + 0.05 || time >= clipEnd(clip) - 0.05) return null;

    // Interpolate the start/end animation at the split point (using the
    // clip's original, pre-split duration and its actual easing curve, so
    // the value matches what was actually on screen there) so the motion
    // continues seamlessly across both halves instead of jumping or resetting.
    const splitTransform = getAnimatedTransform(clip, time);
    const splitPosition = { x: splitTransform.x, y: splitTransform.y };
    const splitRotation = splitTransform.rotation;
    const splitScale = splitTransform.scale;
    const splitOpacity = splitTransform.opacity;
    const originalEndPosition = { ...clip.endPosition };
    const originalEndRotation = clip.endRotation;
    const originalEndScale = clip.endScale;
    const originalEndOpacity = clip.endOpacity;

    const splitOffsetSeconds = (time - clip.timelineStart) * clip.speed;
    const originalTrimOut = clip.trimOut;
    const originalFadeOutDuration = clip.fadeOutDuration;

    // Keyframes (see the "Animation" property) are stored as seconds since
    // the clip's own start, so splitting means: the first half keeps
    // everything up to the cut, the second half keeps everything after it
    // re-based to its own new start (subtracting the cut's local time) —
    // and each half gets a keyframe pinned exactly at the cut, capturing
    // the split's interpolated transform, so playback doesn't jump.
    const localSplitTime = time - clip.timelineStart;
    const splitKeyframe = { time: 0, x: splitPosition.x, y: splitPosition.y, rotation: splitRotation, scale: splitScale, opacity: splitOpacity, easing: 'linear' };
    let firstHalfKeyframes = [];
    let secondHalfKeyframes = [];
    if (clip.keyframes && clip.keyframes.length > 0) {
      const sorted = [...clip.keyframes].sort((a, b) => a.time - b.time);
      const before = sorted.filter((k) => k.time <= localSplitTime + 1e-6);
      const after = sorted.filter((k) => k.time > localSplitTime + 1e-6);
      const hasExactBefore = before.some((k) => Math.abs(k.time - localSplitTime) < 1e-6);
      firstHalfKeyframes = hasExactBefore ? before : [...before, { ...splitKeyframe, time: localSplitTime }];

      const shiftedAfter = after.map((k) => ({ ...k, time: k.time - localSplitTime }));
      const hasExactAfterStart = shiftedAfter.some((k) => Math.abs(k.time) < 1e-6);
      secondHalfKeyframes = hasExactAfterStart ? shiftedAfter : [splitKeyframe, ...shiftedAfter];
    }

    clip.trimOut = clip.trimIn + splitOffsetSeconds;
    clip.endPosition = { ...splitPosition };
    clip.endRotation = splitRotation;
    clip.endScale = splitScale;
    clip.endOpacity = splitOpacity;
    clip.fadeOutDuration = 0; // the new cut edge isn't the original fade-out point anymore
    clip.keyframes = firstHalfKeyframes;

    const second = createClip({
      mediaId: clip.mediaId,
      trackId: track.id,
      timelineStart: time,
      trimIn: clip.trimIn + splitOffsetSeconds,
      trimOut: originalTrimOut,
      speed: clip.speed,
      muted: clip.muted,
      crop: { ...clip.crop },
      startPosition: splitPosition,
      endPosition: originalEndPosition,
      startRotation: splitRotation,
      endRotation: originalEndRotation,
      startScale: splitScale,
      endScale: originalEndScale,
      startOpacity: splitOpacity,
      endOpacity: originalEndOpacity,
      easing: clip.easing,
      keyframes: secondHalfKeyframes,
      loopEffect: clip.loopEffect,
      enabledProperties: [...(clip.enabledProperties || [])],
      pivot: { ...(clip.pivot || { x: 50, y: 50 }) },
      type: clip.type,
      text: clip.text,
      fontSize: clip.fontSize,
      fontFamily: clip.fontFamily,
      color: clip.color,
      bold: clip.bold,
      italic: clip.italic,
      align: clip.align,
      outline: clip.outline,
      bgEnabled: clip.bgEnabled,
      bgColor: clip.bgColor,
      bgOpacity: clip.bgOpacity,
      volume: clip.volume,
      fadeInDuration: 0, // the new cut edge isn't the original fade-in point anymore
      fadeOutDuration: originalFadeOutDuration,
      chromaKeyEnabled: clip.chromaKeyEnabled,
      chromaKeyColor: clip.chromaKeyColor,
      chromaKeySimilarity: clip.chromaKeySimilarity,
      chromaKeySmoothness: clip.chromaKeySmoothness,
    });
    track.clips.push(second);

    eventBus.emit('clip:updated', clip);
    eventBus.emit('clip:added', second);
    return [clip, second];
  }

  removeClip(clipId) {
    const { track, clip } = this._findClipAndTrack(clipId);
    if (!clip) return false;
    track.clips = track.clips.filter((c) => c.id !== clipId);
    eventBus.emit('clip:removed', clip);
    return true;
  }

  updateClipProps(clipId, patch) {
    const { clip } = this._findClipAndTrack(clipId);
    if (!clip) return null;
    Object.assign(clip, patch);
    eventBus.emit('clip:updated', clip);
    return clip;
  }

  // ---- internals ---------------------------------------------------------

  _findClipAndTrack(clipId) {
    for (const track of this.tracks) {
      const clip = track.clips.find((c) => c.id === clipId);
      if (clip) return { track, clip };
    }
    return { track: null, clip: null };
  }

  /** Greedily pushes `desiredStart` out of any overlap with existing clips. */
  _resolveStart(existingClips, desiredStart, duration, excludeClipId) {
    const others = existingClips.filter((c) => c.id !== excludeClipId).sort((a, b) => a.timelineStart - b.timelineStart);
    let start = Math.max(0, desiredStart);

    for (let i = 0; i < MAX_RESOLVE_ITERATIONS; i++) {
      const collision = others.find((c) => start < clipEnd(c) && start + duration > c.timelineStart);
      if (!collision) break;

      const beforeStart = Math.max(0, collision.timelineStart - duration);
      const afterStart = clipEnd(collision);
      const preferBefore = beforeStart >= 0 && Math.abs(beforeStart - desiredStart) <= Math.abs(afterStart - desiredStart);
      start = preferBefore ? beforeStart : afterStart;
    }

    return start;
  }

  // ---- Persistence (see core/ProjectStore.js) ----------------------------

  /**
   * Plain-data snapshot for saving: full track/clip state, plus a media
   * *index* (metadata only, no File/Blob/object-URL — those never leave the
   * renderer; see ProjectStore.js). `sourcePath` is only included for media
   * that hasn't been copied into the project's media folder yet (no
   * `fileName`) — that's the signal main-process projectService.js uses to
   * know what still needs copying on this save.
   */
  serialize() {
    return {
      tracks: this.tracks.map((track) => ({
        id: track.id,
        type: track.type,
        layerNumber: track.layerNumber,
        clips: track.clips.map((clip) => ({ ...clip })),
      })),
      mediaIndex: this.mediaPool.map((media) => ({
        id: media.id,
        name: media.name,
        kind: media.kind,
        duration: media.duration,
        width: media.width,
        height: media.height,
        peaks: media.peaks,
        fileName: media.fileName || null,
        sourcePath: media.fileName ? null : media.sourcePath || null,
      })),
    };
  }

  /** Replaces the whole project with restored state (from ProjectStore.loadProject). */
  loadState({ tracks, mediaPool }) {
    this.mediaPool = mediaPool;
    this.tracks = tracks;
    eventBus.emit('project:loaded');
  }

  /** Discards the current project in favor of a single blank track. Caller is
   * responsible for revoking any mediaPool object URLs first. */
  reset() {
    this.mediaPool = [];
    this.tracks = [this._createTrack()];
    eventBus.emit('project:loaded');
  }
}

/** Shared singleton — the whole app edits one project. */
export const projectModel = new ProjectModel();
