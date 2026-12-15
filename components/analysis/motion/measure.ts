import type {Rect, Region} from '../../contracts/types';
export function luminance(rgba: Uint8ClampedArray) {
  const out = new Uint8Array(rgba.length / 4);
  for (let i = 0, j = 0; i < out.length; i++, j += 4)
    out[i] = (77 * rgba[j] + 150 * rgba[j + 1] + 29 * rgba[j + 2]) >> 8;
  return out;
}
/**
 * Bit-exact integer adaptive threshold shared between CPU (`measure.ts`) and WebGPU (`webgpu.ts`).
 * Lowers the luma delta threshold in dark pixels so dark/black objects at night trigger reliably.
 */
export function pixelDiffThreshold(baseThreshold: number, a: number, b: number, darkAdaptive: boolean) {
  if (!darkAdaptive) return baseThreshold;
  const minL = a < b ? a : b;
  if (minL < 72) {
    const scaled = (baseThreshold * 5 + 4) >> 3;
    return scaled > 6 ? scaled : 6;
  }
  if (minL < 112) {
    const scaled = (baseThreshold * 6 + 4) >> 3;
    return scaled > 7 ? scaled : 7;
  }
  return baseThreshold;
}
export function difference(
  now: Uint8Array,
  previous: Uint8Array,
  width: number,
  height: number,
  roi: Region,
  sensitivity: number,
  darkAdaptive = false,
  minRatioScale = 1,
) {
  const {x, y, w, h} = roiBounds(width, height, roi);
  const mask = new Uint8Array(w * h);
  const threshold = Math.round(48 - 0.4 * sensitivity);
  let changed = 0;
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++) {
      const p = (y + j) * width + x + i;
      const eff = pixelDiffThreshold(threshold, now[p], previous[p], darkAdaptive);
      if (Math.abs(now[p] - previous[p]) >= eff) {
        mask[j * w + i] = 1;
        changed++;
      }
    }
  return measurement(mask, w, h, changed, sensitivity, minRatioScale);
}
export function roiBounds(width: number, height: number, roi: Region) {
  const x = Math.min(width - 1, Math.floor(roi.x * width)),
    y = Math.min(height - 1, Math.floor(roi.y * height));
  const w = Math.max(1, Math.min(width - x, Math.ceil((roi.x + roi.w) * width) - x));
  const h = Math.max(1, Math.min(height - y, Math.ceil((roi.y + roi.h) * height) - y));
  return {x, y, w, h};
}
export function measurement(
  mask: Uint8Array,
  w: number,
  h: number,
  changed: number,
  sensitivity: number,
  minRatioScale = 1,
) {
  const baseRatio = Math.max(0.002, (0.08 - 0.00075 * sensitivity) * minRatioScale);
  return {
    active: changed >= Math.max(1, Math.ceil(w * h * baseRatio)),
    changed,
    mask,
    w,
    h,
  };
}
export function touchesMotion(box: Rect, change: ReturnType<typeof difference>) {
  const {w, h, mask} = change;
  for (let y = Math.floor(box.y * h); y < Math.min(h, Math.ceil((box.y + box.h) * h)); y++)
    for (let x = Math.floor(box.x * w); x < Math.min(w, Math.ceil((box.x + box.w) * w)); x++)
      if (mask[y * w + x]) return true;
  return false;
}
