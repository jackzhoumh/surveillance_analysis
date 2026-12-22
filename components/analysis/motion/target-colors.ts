import type {RecallMode, Rect, Region, Target} from '../../contracts/types';
import {category} from '../detection/adapters/categories.ts';
import {roiBounds, type measurement} from './measure.ts';

export const COLORS = [
  '黑',
  '白',
  '灰',
  '红',
  '橙',
  '黄',
  '绿',
  '青',
  '蓝',
  '紫',
  '粉',
  '棕',
] as const;
export function hasConditions(r: Region) {
  return !!(r.targetTypes?.length || r.targetColors?.length);
}
type Change = Pick<ReturnType<typeof measurement>, 'mask' | 'w' | 'h' | 'active'>;
function bounds(b: Rect, c: Change) {
  return [
    Math.max(0, Math.floor(b.x * c.w)),
    Math.max(0, Math.floor(b.y * c.h)),
    Math.min(c.w, Math.ceil((b.x + b.w) * c.w)),
    Math.min(c.h, Math.ceil((b.y + b.h) * c.h)),
  ];
}
export function movingBox(b: Rect, c: Change) {
  const [x0, y0, x1, y1] = bounds(b, c);
  const threshold = Math.max(2, Math.ceil((x1 - x0) * (y1 - y0) * 0.005));
  let changed = 0;
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) if (c.mask[y * c.w + x] && ++changed >= threshold) return true;
  return false;
}
function colorBin(r: number, g: number, b: number): number {
  const v = Math.max(r, g, b),
    d = v - Math.min(r, g, b),
    s = v ? d / v : 0;
  if (v < 42) return 0;
  if (s < 0.19) return v >= 210 ? 1 : 2;
  const h =
    ((v === r ? (g - b) / d : v === g ? 2 + (b - r) / d : 4 + (r - g) / d) * 60 + 360) % 360;
  if (h >= 310 || h < 18) return v > 175 && s < 0.6 ? 10 : 3;
  if (h < 46) return v < 157 ? 11 : 4;
  if (h < 67) return 5;
  if (h < 164) return 6;
  if (h < 196) return 7;
  if (h < 258) return 8;
  return h > 286 && v > 175 && s < 0.63 ? 10 : 9;
}
export function mainColors(
  rgba: Uint8ClampedArray,
  width: number,
  region: Region,
  box: Rect,
  c: Change,
): NonNullable<Target['colors']> {
  const origin = roiBounds(width, rgba.length / 4 / width, region),
    [left, top, right, bottom] = bounds(box, c);
  const dx = Math.floor((right - left) * 0.1),
    dy = Math.floor((bottom - top) * 0.1);
  const sx = Math.max(1, Math.ceil((right - left) / 48)),
    sy = Math.max(1, Math.ceil((bottom - top) / 48));
  const counts = new Uint32Array(COLORS.length);
  let total = 0,
    samples = 0;
  for (let y = top + dy; y < bottom - dy; y += sy)
    for (let x = left + dx; x < right - dx; x += sx) {
      const i = ((origin.y + y) * width + origin.x + x) * 4;
      const center =
        Math.abs(2 * x - left - right) < (right - left) / 2 &&
        Math.abs(2 * y - top - bottom) < (bottom - top) / 2;
      const weight = 1 + Number(center) + Number(!!c.mask[y * c.w + x]);
      counts[colorBin(rgba[i], rgba[i + 1], rgba[i + 2])] += weight;
      total += weight;
      samples++;
    }
  if (samples < 9) return [];
  return COLORS.map((name, index) => ({name, share: counts[index] / total}))
    .filter((v) => v.share >= 0.15)
    .sort((a, b) => b.share - a.share)
    .slice(0, 3);
}
export function matchesTarget(
  region: Region,
  label: string,
  colors: NonNullable<Target['colors']>,
) {
  const types = region.targetTypes ?? [],
    requested = region.targetColors ?? [];
  return (
    (!types.length ||
      types.includes('class:' + label) ||
      types.includes('group:' + category(label))) &&
    (!requested.length || colors.some((c) => requested.includes(c.name)))
  );
}

/**
 * Extended filter matcher honoring high-recall nighttime headlight-inferred vehicles:
 * when glare/darkness makes paint color unreadable (`colorUncertain`), high-recall mode
 * passes the target rather than dropping a real motor vehicle (never-miss priority).
 */
export function matchesTargetWithOptions(
  region: Region,
  label: string,
  colors: NonNullable<Target['colors']>,
  options?: {colorUncertain?: boolean; recallMode?: RecallMode},
): boolean {
  const types = region.targetTypes ?? [];
  const requested = region.targetColors ?? [];
  const typeOk =
    !types.length ||
    types.includes('class:' + label) ||
    types.includes('group:' + category(label));
  if (!typeOk) return false;
  if (!requested.length) return true;
  if (colors.some((c) => requested.includes(c.name))) return true;
  return options?.colorUncertain === true;
}
