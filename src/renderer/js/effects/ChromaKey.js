/**
 * ChromaKey.js
 * Pure green/blue-screen removal: given a captured video frame's
 * ImageData, makes pixels near `keyColor` transparent, with a soft-edged
 * feather band rather than a hard cutoff so cut edges aren't jagged.
 * Not a UI class — Timeline.js owns the per-frame canvas draw loop
 * (_drawChromaFrame) that calls into this.
 */

/** '#rrggbb' -> {r,g,b} (0-255 each). */
export function hexToRgb(hex) {
  const clean = hex.replace('#', '');
  return {
    r: parseInt(clean.substring(0, 2), 16),
    g: parseInt(clean.substring(2, 4), 16),
    b: parseInt(clean.substring(4, 6), 16),
  };
}

const MAX_RGB_DISTANCE = Math.sqrt(255 * 255 * 3);

/**
 * Mutates `imageData.data` in place. Pixels within `similarity` (0-100, as
 * a fraction of the maximum possible RGB distance) of `keyColor` are made
 * fully transparent; pixels within the next `smoothness` (0-100) band
 * beyond that are partially faded rather than cut off outright.
 */
export function applyChromaKey(imageData, keyColor, similarity, smoothness) {
  const data = imageData.data;
  const { r: kr, g: kg, b: kb } = keyColor;
  const simThreshold = (similarity / 100) * MAX_RGB_DISTANCE;
  const smoothRange = Math.max(1, (smoothness / 100) * MAX_RGB_DISTANCE);

  for (let i = 0; i < data.length; i += 4) {
    const dr = data[i] - kr;
    const dg = data[i + 1] - kg;
    const db = data[i + 2] - kb;
    const dist = Math.sqrt(dr * dr + dg * dg + db * db);

    if (dist < simThreshold) {
      data[i + 3] = 0;
    } else if (dist < simThreshold + smoothRange) {
      const t = (dist - simThreshold) / smoothRange;
      data[i + 3] = Math.round(data[i + 3] * t);
    }
  }
}
