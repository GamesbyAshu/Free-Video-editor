/**
 * AudioClip.js
 * Pure helpers for audio clips: the volume/fade-envelope calculation used
 * during playback, and waveform rendering onto a clip block's canvas.
 * Not a UI class — Track.js/Timeline.js call into these.
 */

/**
 * Resolves the effective 0-1 volume multiplier for an audio clip at a given
 * position within its own timeline duration (0 = clip start).
 * Fade lengths are clamped to half the clip's duration so an in+out fade
 * that's longer than the clip (e.g. after a trim) can't cancel itself out.
 */
export function computeFadeVolume(clip, localTime, duration) {
  if (duration <= 0) return clip.volume;

  const fadeIn = Math.min(clip.fadeInDuration, duration / 2);
  const fadeOut = Math.min(clip.fadeOutDuration, duration / 2);

  let envelope = 1;
  if (fadeIn > 0 && localTime < fadeIn) envelope = Math.min(envelope, localTime / fadeIn);
  if (fadeOut > 0 && localTime > duration - fadeOut) envelope = Math.min(envelope, (duration - localTime) / fadeOut);

  return Math.max(0, Math.min(1, clip.volume * envelope));
}

/**
 * Draws a peak-based waveform into `canvas`, using the slice of `peaks`
 * (one amplitude value per bucket, 0-1, covering the whole source file)
 * between `startFrac` and `endFrac` (0-1 fractions of the source duration)
 * — i.e. the clip's current trim window.
 */
export function drawWaveform(canvas, peaks, startFrac, endFrac) {
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  if (!peaks || peaks.length === 0 || w <= 0 || h <= 0) return;

  const n = peaks.length;
  const i0 = Math.max(0, Math.floor(startFrac * n));
  const i1 = Math.min(n, Math.max(i0 + 1, Math.ceil(endFrac * n)));
  const count = i1 - i0;
  const barW = w / count;
  const mid = h / 2;

  ctx.fillStyle = 'rgba(255, 255, 255, 0.6)';
  for (let i = 0; i < count; i++) {
    const peak = peaks[i0 + i] || 0;
    const barH = Math.max(1, peak * h);
    ctx.fillRect(i * barW, mid - barH / 2, Math.max(1, barW - 0.5), barH);
  }
}
