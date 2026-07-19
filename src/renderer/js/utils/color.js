/**
 * color.js
 * Small color-format helpers shared by the live preview (Timeline.js) and
 * the export renderer (FFmpegEngine.js), so both draw text backgrounds
 * identically.
 */

/** '#rrggbb' + 0-100 opacity -> 'rgba(r, g, b, a)', for the text background fill. */
export function hexToRgba(hex, opacityPct) {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.substring(0, 2), 16);
  const g = parseInt(clean.substring(2, 4), 16);
  const b = parseInt(clean.substring(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${opacityPct / 100})`;
}
