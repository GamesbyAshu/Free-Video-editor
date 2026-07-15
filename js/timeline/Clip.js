/**
 * Clip.js
 * Plain data shape for a clip instance placed on the timeline, plus small
 * pure helpers. Not a UI class — Track.js/Timeline.js render clips.
 *
 * A clip is either type 'video' (references a mediaPool item — the source
 * file — plus its own instance-specific edits: trim, speed, mute, crop,
 * scale/position) or type 'text' (a caption/title with no source media,
 * just text styling + position). Every clip carries both sets of fields
 * for simplicity; the unused half is just ignored for a given type.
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
 * @param {'linear'|'easeIn'|'easeOut'|'easeInOut'|'bounce'|'elastic'} [opts.easing]
 * @param {'video'|'text'|'audio'} [opts.type]
 * @param {number} [opts.volume]          0-1, audio clips only.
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
 * @param {boolean} [opts.chromaKeyEnabled]  Video clips only — green/blue-screen removal.
 * @param {string} [opts.chromaKeyColor]     '#rrggbb' color to key out.
 * @param {number} [opts.chromaKeySimilarity]  0-100 — how close a pixel must be to chromaKeyColor to be removed.
 * @param {number} [opts.chromaKeySmoothness]  0-100 — width of the soft-edge feather band past the similarity cutoff.
 */
export function createClip({
  mediaId = null, trackId, timelineStart, trimIn, trimOut, speed = 1, muted = false, crop = null,
  startPosition = null, endPosition = null, startRotation = 0, endRotation = null,
  startScale = 1, endScale = null, startOpacity = 1, endOpacity = null, easing = 'linear',
  type = 'video', text = 'Text', fontSize = 8, fontFamily = FONT_OPTIONS[0].value, color = '#ffffff', bold = true, italic = false,
  align = 'center', outline = true, bgEnabled = false, bgColor = '#000000', bgOpacity = 60,
  volume = 1, fadeInDuration = 0, fadeOutDuration = 0,
  chromaKeyEnabled = false, chromaKeyColor = '#00ff00', chromaKeySimilarity = 35, chromaKeySmoothness = 8,
}) {
  const resolvedStartPosition = startPosition || { x: 0, y: 0 };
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
 * Interpolates position/rotation/scale/opacity between a clip's start and
 * end keyframes, through its easing curve, at an arbitrary absolute
 * timeline `time` — shared by the live preview (Timeline.js), the split
 * point calculation (ProjectModel.splitClip) and the export renderer
 * (FFmpegEngine.js) so all three agree on where a clip's animation is at
 * any given moment.
 */
export function getAnimatedTransform(clip, time) {
  const duration = clipDuration(clip);
  const rawT = duration > 0 ? Math.min(1, Math.max(0, (time - clip.timelineStart) / duration)) : 0;
  const t = (EASING_FUNCTIONS[clip.easing] || EASING_FUNCTIONS.linear)(rawT);
  const lerp = (a, b) => a + (b - a) * t;
  return {
    x: lerp(clip.startPosition.x, clip.endPosition.x),
    y: lerp(clip.startPosition.y, clip.endPosition.y),
    rotation: lerp(clip.startRotation, clip.endRotation),
    scale: lerp(clip.startScale, clip.endScale),
    opacity: lerp(clip.startOpacity, clip.endOpacity),
  };
}

/** True if two clips' timeline spans overlap (touching edges is not an overlap). */
export function clipsOverlap(a, b) {
  return a.timelineStart < clipEnd(b) && b.timelineStart < clipEnd(a);
}
