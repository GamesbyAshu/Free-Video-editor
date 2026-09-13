/**
 * Clip.js
 * Plain data shape for a clip instance placed on the timeline, plus small
 * pure helpers. Not a UI class — Track.js/Timeline.js render clips.
 *
 * A clip is type 'video' or 'image' (both reference a mediaPool item — the
 * source file — plus instance-specific edits: trim, crop, scale/position;
 * speed/mute/volume are video-only, ignored for images), 'audio' (a
 * mediaPool sound with volume/fade but nothing to paint), or 'text' (a
 * caption/title with no source media, just text styling + position). Every
 * clip carries all fields for simplicity; the unused half is just ignored
 * for a given type.
 */

import { EASING_FUNCTIONS } from '../effects/EasingFunctions.js';

let nextClipId = 1;

/** Web-safe font choices — no downloads needed, matches the app's offline design. */
export const FONT_OPTIONS = [
  { label: 'Space Grotesk (Display)', value: "'Space Grotesk', 'Segoe UI', system-ui, sans-serif" },
  { label: 'Inter (Body)', value: "'Inter', 'Segoe UI', system-ui, sans-serif" },
  { label: 'JetBrains Mono', value: "'JetBrains Mono', 'SFMono-Regular', Consolas, monospace" },
  { label: 'Impact (Meme)', value: "Impact, 'Arial Narrow', sans-serif" },
  { label: 'Arial', value: 'Arial, Helvetica, sans-serif' },
  { label: 'Georgia', value: "Georgia, 'Times New Roman', serif" },
  { label: 'Times New Roman', value: "'Times New Roman', Times, serif" },
  { label: 'Courier New', value: "'Courier New', Courier, monospace" },
  { label: 'Comic Sans MS', value: "'Comic Sans MS', 'Comic Sans', cursive" },
  { label: 'Verdana', value: 'Verdana, Geneva, sans-serif' },
  // Rounded/bubble-style picks for meme-y captions — built from fonts that
  // actually ship with Windows/macOS, so they work offline like the rest.
  { label: 'Arial Rounded (Bubble)', value: "'Arial Rounded MT Bold', 'Varela Round', ui-rounded, Arial, sans-serif" },
  { label: 'Bahnschrift (Rounded)', value: "Bahnschrift, ui-rounded, 'Segoe UI', sans-serif" },
  { label: 'Chalkboard (Fun)', value: "'Chalkboard SE', 'Comic Sans MS', cursive" },
  { label: 'Marker Felt (Fun)', value: "'Marker Felt', 'Comic Sans MS', fantasy" },
  { label: 'Segoe Print (Casual)', value: "'Segoe Print', 'Comic Sans MS', cursive" },
];

/**
 * @param {Object} opts
 * @param {string} [opts.mediaId]
 * @param {string} opts.trackId
 * @param {number} opts.timelineStart  Position on the timeline, in seconds.
 * @param {number} opts.trimIn         In-point within the source media, in seconds.
 * @param {number} opts.trimOut        Out-point within the source media, in seconds.
 * @param {number} [opts.speed]
 * @param {boolean} [opts.muted]
 * @param {{top:number,right:number,bottom:number,left:number}} [opts.crop]
 * @param {{x:number,y:number}} [opts.startPosition]  Percent offset from center at the clip's start.
 * @param {{x:number,y:number}} [opts.endPosition]    Percent offset from center at the clip's end. Defaults to `startPosition` (no motion).
 * @param {number} [opts.startRotation]  Degrees, at the clip's start.
 * @param {number} [opts.endRotation]    Degrees, at the clip's end. Defaults to `startRotation` (no spin).
 * @param {number} [opts.startScale]     1 = 100%, at the clip's start.
 * @param {number} [opts.endScale]       1 = 100%, at the clip's end. Defaults to `startScale` (no zoom).
 * @param {number} [opts.startOpacity]   0-1, at the clip's start.
 * @param {number} [opts.endOpacity]     0-1, at the clip's end. Defaults to `startOpacity` (no fade).
 * @param {'linear'|'easeIn'|'easeOut'|'easeInOut'|'bounce'|'elastic'} [opts.easing]  Used for the
 *        legacy start->end sweep below when `keyframes` is empty.
 * @param {Array<{time:number,x:number,y:number,rotation:number,scale:number,opacity:number,easing:string}>} [opts.keyframes]
 *        Multi-point animation: `time` is seconds since the clip's own start (0 = clip start).
 *        When non-empty, this replaces the legacy startPosition/endPosition/etc. sweep entirely —
 *        see getAnimatedTransform. Each keyframe's `easing` shapes the segment arriving *into* it
 *        from the previous keyframe.
 * @param {'none'|'giggle'|'blink'|'pulse'|'shake'} [opts.loopEffect]  A continuous
 *        effect layered on top of the start/end animation, repeating for the
 *        clip's whole duration rather than sweeping once (see getAnimatedTransform).
 * @param {'video'|'image'|'text'|'audio'} [opts.type]
 * @param {number} [opts.volume]          0-2 (0-200%), audio and video clips — see Timeline.js's
 *        video 'mute' catalog entry / _audioCatalog's 'volume' entry for the Level+Mute UI.
 * @param {number} [opts.fadeInDuration]  Seconds, audio clips only.
 * @param {number} [opts.fadeOutDuration] Seconds, audio clips only.
 * @param {string} [opts.text]
 * @param {number} [opts.fontSize]       Percent of the preview canvas's height.
 * @param {string} [opts.fontFamily]     CSS font-family stack — see FONT_OPTIONS.
 * @param {string} [opts.color]
 * @param {boolean} [opts.bold]
 * @param {boolean} [opts.italic]
 * @param {'left'|'center'|'right'} [opts.align]
 * @param {boolean} [opts.outline]
 * @param {boolean} [opts.bgEnabled]
 * @param {string} [opts.bgColor]
 * @param {number} [opts.bgOpacity]      0-100 — the text background fill's own opacity, unrelated to startOpacity/endOpacity.
 * @param {boolean} [opts.chromaKeyEnabled]  Video/image clips only — green/blue-screen removal.
 * @param {string} [opts.chromaKeyColor]     '#rrggbb' color to key out.
 * @param {number} [opts.chromaKeySimilarity]  0-100 — how close a pixel must be to chromaKeyColor to be removed.
 * @param {number} [opts.chromaKeySmoothness]  0-100 — width of the soft-edge feather band past the similarity cutoff.
 * @param {string[]} [opts.enabledProperties]  Which optional properties-panel sections (by catalog id — see
 *        Timeline.js's _propertyCatalogFor) are currently added to this clip's Inspector, Unity-component-style.
 * @param {{x:number,y:number}} [opts.pivot]  Video/image clips only — the anchor point rotation and scale pivot
 *        around, as a percent of the frame (50/50 = center, the historical/default behavior; 0/0 = top-left
 *        corner, 100/100 = bottom-right). Lets rotation/scale animate in place around a cropped-in corner
 *        instead of always swinging around the full frame's center.
 */
export function createClip({
  mediaId = null, trackId, timelineStart, trimIn, trimOut, speed = 1, muted = false, crop = null,
  startPosition = null, endPosition = null, startRotation = 0, endRotation = null,
  startScale = 1, endScale = null, startOpacity = 1, endOpacity = null, easing = 'linear', keyframes = [], loopEffect = 'none',
  type = 'video', text = 'Text', fontSize = 8, fontFamily = FONT_OPTIONS[0].value, color = '#ffffff', bold = true, italic = false,
  align = 'center', outline = true, bgEnabled = false, bgColor = '#000000', bgOpacity = 60,
  volume = 1, fadeInDuration = 0, fadeOutDuration = 0,
  chromaKeyEnabled = false, chromaKeyColor = '#00ff00', chromaKeySimilarity = 35, chromaKeySmoothness = 8,
  enabledProperties = [], pivot = null,
}) {
  const resolvedStartPosition = startPosition || { x: 0, y: 0 };
  const resolvedPivot = pivot || { x: 50, y: 50 };
  return {
    id: 'clip_' + nextClipId++ + '_' + Math.random().toString(36).slice(2, 8),
    type,
    mediaId,
    trackId,
    timelineStart,
    trimIn,
    trimOut,
    speed,
    muted,
    crop: crop || { top: 0, right: 0, bottom: 0, left: 0 },
    startPosition: resolvedStartPosition,
    endPosition: endPosition || { ...resolvedStartPosition },
    startRotation,
    endRotation: endRotation != null ? endRotation : startRotation,
    startScale,
    endScale: endScale != null ? endScale : startScale,
    startOpacity,
    endOpacity: endOpacity != null ? endOpacity : startOpacity,
    easing,
    keyframes,
    loopEffect,
    text,
    fontSize,
    fontFamily,
    color,
    bold,
    italic,
    align,
    outline,
    bgEnabled,
    bgColor,
    bgOpacity,
    volume,
    fadeInDuration,
    fadeOutDuration,
    chromaKeyEnabled,
    chromaKeyColor,
    chromaKeySimilarity,
    chromaKeySmoothness,
    enabledProperties,
    pivot: resolvedPivot,
  };
}

/** Visible duration of a clip on the timeline, accounting for speed. */
export function clipDuration(clip) {
  return (clip.trimOut - clip.trimIn) / clip.speed;
}

export function clipEnd(clip) {
  return clip.timelineStart + clipDuration(clip);
}

/**
 * Continuous effects that repeat for a clip's whole duration, layered on top
 * of the one-shot start->end sweep above (see getAnimatedTransform). Each
 * takes seconds-since-the-clip-started and returns an offset to add to the
 * base transform. Deliberately small/subtle — these are meant to be able to
 * run underneath the start/end animation without fighting it.
 */
const LOOP_EFFECTS = {
  giggle: (t) => ({ x: 0, y: 0, rotation: Math.sin(t * 14) * 4, scale: 0, opacity: 0 }),
  blink: (t) => ({ x: 0, y: 0, rotation: 0, scale: 0, opacity: (t * 3) % 1 < 0.82 ? 0 : -0.9 }),
  pulse: (t) => ({ x: 0, y: 0, rotation: 0, scale: (Math.sin(t * 8) + 1) / 2 * 0.12, opacity: 0 }),
  shake: (t) => ({ x: Math.sin(t * 30) * 1.5, y: Math.cos(t * 22) * 1.2, rotation: 0, scale: 0, opacity: 0 }),
};

/** A keyframe's own values, without `time`/`easing` — what gets interpolated between two keyframes. */
function keyframeValues(kf) {
  return { x: kf.x, y: kf.y, rotation: kf.rotation, scale: kf.scale, opacity: kf.opacity };
}

/**
 * Piecewise-interpolates position/rotation/scale/opacity across an arbitrary
 * number of keyframes (sorted by `time`, seconds since the clip's own
 * start). Before the first keyframe or after the last, holds that
 * keyframe's value. Between two, eases using the *later* keyframe's easing
 * curve — i.e. a keyframe's easing shapes the segment arriving into it.
 */
function sampleKeyframes(keyframes, localTime) {
  const sorted = [...keyframes].sort((a, b) => a.time - b.time);
  const first = sorted[0];
  if (localTime <= first.time) return keyframeValues(first);

  const last = sorted[sorted.length - 1];
  if (localTime >= last.time) return keyframeValues(last);

  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (localTime >= a.time && localTime <= b.time) {
      const span = b.time - a.time;
      const rawT = span > 0 ? (localTime - a.time) / span : 1;
      const t = (EASING_FUNCTIONS[b.easing] || EASING_FUNCTIONS.linear)(rawT);
      const lerp = (p, q) => p + (q - p) * t;
      return {
        x: lerp(a.x, b.x),
        y: lerp(a.y, b.y),
        rotation: lerp(a.rotation, b.rotation),
        scale: lerp(a.scale, b.scale),
        opacity: lerp(a.opacity, b.opacity),
      };
    }
  }
  return keyframeValues(last); // unreachable in practice — guards against float edge cases
}

/**
 * Interpolates position/rotation/scale/opacity at an arbitrary absolute
 * timeline `time`, then layers on a continuous loop effect (if any) driven
 * by elapsed time since the clip started — shared by the live preview
 * (Timeline.js), the split point calculation (ProjectModel.splitClip) and
 * the export renderer (FFmpegEngine.js) so all three agree on where a
 * clip's animation is at any given moment.
 *
 * If `clip.keyframes` has any entries, they entirely replace the legacy
 * start/end sweep below (see the "Animation" property in Timeline.js) —
 * the legacy fields stay as a simple 2-point fallback for clips that have
 * never used the keyframe editor (including projects saved before it
 * existed), and as the always-visible Transform section's static pose.
 */
export function getAnimatedTransform(clip, time) {
  const localTime = Math.max(0, time - clip.timelineStart);

  let base;
  if (clip.keyframes && clip.keyframes.length > 0) {
    base = sampleKeyframes(clip.keyframes, localTime);
  } else {
    const duration = clipDuration(clip);
    const rawT = duration > 0 ? Math.min(1, Math.max(0, localTime / duration)) : 0;
    const t = (EASING_FUNCTIONS[clip.easing] || EASING_FUNCTIONS.linear)(rawT);
    const lerp = (a, b) => a + (b - a) * t;
    base = {
      x: lerp(clip.startPosition.x, clip.endPosition.x),
      y: lerp(clip.startPosition.y, clip.endPosition.y),
      rotation: lerp(clip.startRotation, clip.endRotation),
      scale: lerp(clip.startScale, clip.endScale),
      opacity: lerp(clip.startOpacity, clip.endOpacity),
    };
  }

  const loop = clip.loopEffect && LOOP_EFFECTS[clip.loopEffect];
  if (!loop) return base;

  const delta = loop(localTime);
  return {
    x: base.x + delta.x,
    y: base.y + delta.y,
    rotation: base.rotation + delta.rotation,
    scale: Math.max(0, base.scale + delta.scale),
    opacity: Math.min(1, Math.max(0, base.opacity + delta.opacity)),
  };
}

/** True if two clips' timeline spans overlap (touching edges is not an overlap). */
export function clipsOverlap(a, b) {
  return a.timelineStart < clipEnd(b) && b.timelineStart < clipEnd(a);
}
