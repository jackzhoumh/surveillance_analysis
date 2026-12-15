import type {NightEnhanceMode, Rect, Region} from '../../contracts/types';
import {pixelDiffThreshold, roiBounds} from './measure.ts';

export interface RoiIlluminationStats {
  meanLuma: number;
  p25Luma: number;
  darkRatio: number;
  brightRatio: number;
  whiteBrightRatio: number;
  meanSat: number;
  quadLuma: [number, number, number, number];
}

export interface LowLightPlan {
  enhance: boolean;
  gamma: number;
  clipLimit: number;
}

/**
 * Single-pass illumination & chromaticity estimator inside an ROI.
 * Captures dark-body coverage, 2x2 sub-block brightness (headlight sweep detection),
 * and broad-spectrum white/warm headlight ratio to reject saturated synthetic color flashes.
 */
export function analyzeRoiIllumination(
  rgba: Uint8ClampedArray,
  luma: Uint8Array,
  width: number,
  height: number,
  roi: Region,
): RoiIlluminationStats {
  const {x, y, w, h} = roiBounds(width, height, roi);
  const area = Math.max(1, w * h);
  const hist = new Uint32Array(256);
  const midX = w >> 1;
  const midY = h >> 1;
  const quadSum = [0, 0, 0, 0];
  const quadCnt = [0, 0, 0, 0];
  let sumL = 0;
  let darkCnt = 0;
  let brightCnt = 0;
  let whiteBrightCnt = 0;
  let satSum = 0;

  for (let j = 0; j < h; j++) {
    const fRow = (y + j) * width + x;
    const qy = j < midY ? 0 : 2;
    for (let i = 0; i < w; i++) {
      const p = fRow + i;
      const v = luma[p];
      hist[v]++;
      sumL += v;
      if (v < 55) darkCnt++;
      if (v > 215) brightCnt++;

      const idx = p * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const mx = r > g ? (r > b ? r : b) : g > b ? g : b;
      const mn = r < g ? (r < b ? r : b) : g < b ? g : b;
      const sat = mx > 0 ? (mx - mn) / mx : 0;
      satSum += sat;
      // Headlight beam / illuminated asphalt: elevated luma with non-neon broad-spectrum chroma
      // (covers warm halogen, neutral LED, cool xenon, and monochrome IR).
      if (v >= 155 && sat <= 0.48 && g >= 135) {
        whiteBrightCnt++;
      }

      const q = qy + (i < midX ? 0 : 1);
      quadSum[q] += v;
      quadCnt[q]++;
    }
  }

  let acc = 0;
  const target25 = Math.ceil(area * 0.25);
  let p25 = 0;
  for (let b = 0; b < 256; b++) {
    acc += hist[b];
    if (acc >= target25) {
      p25 = b;
      break;
    }
  }

  return {
    meanLuma: sumL / area,
    p25Luma: p25,
    darkRatio: darkCnt / area,
    brightRatio: brightCnt / area,
    whiteBrightRatio: whiteBrightCnt / area,
    meanSat: satSum / area,
    quadLuma: [
      quadCnt[0] ? quadSum[0] / quadCnt[0] : sumL / area,
      quadCnt[1] ? quadSum[1] / quadCnt[1] : sumL / area,
      quadCnt[2] ? quadSum[2] / quadCnt[2] : sumL / area,
      quadCnt[3] ? quadSum[3] / quadCnt[3] : sumL / area,
    ],
  };
}

/** Decide whether an inference crop benefits from luminance-only low-light enhancement. */
export function shouldEnhanceLowLight(
  stats: RoiIlluminationStats,
  mode: NightEnhanceMode = 'auto',
): LowLightPlan {
  if (mode === 'off') return {enhance: false, gamma: 1, clipLimit: 1};
  const isDarkOrNight =
    mode === 'on' ||
    stats.meanLuma < 92 ||
    (stats.meanLuma < 128 &&
      (stats.darkRatio >= 0.12 || stats.p25Luma < 56 || stats.brightRatio >= 0.08));
  if (!isDarkOrNight) return {enhance: false, gamma: 1, clipLimit: 1};
  // Adaptive gamma: stronger lift for darker scenes, capped to avoid excessive noise boost.
  const darkFactor = Math.max(0, Math.min(1, (105 - stats.p25Luma) / 85));
  const gamma = Math.round((1.28 + 0.62 * darkFactor) * 100) / 100;
  const clipLimit = Math.round((1.8 + 1.1 * darkFactor) * 10) / 10;
  return {enhance: true, gamma, clipLimit};
}

/**
 * Pure-TS luminance-preserving Gamma + gentle S-curve contrast fallback
 * used when OpenCV WASM is unavailable (strict memory budget).
 */
export function enhanceCropRgbaFallback(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  gamma = 1.5,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(rgba.length);
  const lut = new Uint8Array(256);
  const invG = 1 / Math.max(0.8, Math.min(3.0, gamma));
  for (let i = 0; i < 256; i++) {
    const lifted = Math.pow(i / 255, invG);
    // Mild shadow contrast stretch while softly compressing extreme highlights.
    const curved = lifted < 0.5 ? 0.5 * Math.pow(2 * lifted, 0.92) : 1 - 0.5 * Math.pow(2 * (1 - lifted), 0.95);
    lut[i] = Math.max(0, Math.min(255, Math.round(curved * 255)));
  }
  const n = width * height;
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const r = rgba[j];
    const g = rgba[j + 1];
    const b = rgba[j + 2];
    const y = (77 * r + 150 * g + 29 * b) >> 8;
    const ny = lut[y];
    const scale = y > 2 ? ny / y : ny > 0 ? 1 + ny / 32 : 1;
    // Clamp chromatic gain so dark noise does not explode into vivid colors.
    const gain = Math.min(scale, 2.4);
    out[j] = Math.min(255, Math.round(r * gain + Math.max(0, ny - y * gain)));
    out[j + 1] = Math.min(255, Math.round(g * gain + Math.max(0, ny - y * gain)));
    out[j + 2] = Math.min(255, Math.round(b * gain + Math.max(0, ny - y * gain)));
    out[j + 3] = rgba[j + 3];
  }
  return out;
}

/**
 * Multi-frame lookback difference mask (current frame vs ref frame ~0.5-1.0s earlier).
 * Captures slow-moving black/dark vehicles and pedestrians whose frame-to-frame edge delta is tiny.
 */
export function computeLookbackMask(
  curLuma: Uint8Array,
  refLuma: Uint8Array,
  width: number,
  height: number,
  roi: Region,
  sensitivity: number,
  darkAdaptive: boolean,
): {mask: Uint8Array; changed: number; ratio: number; w: number; h: number} {
  const {x, y, w, h} = roiBounds(width, height, roi);
  const mask = new Uint8Array(w * h);
  const baseThresh = Math.round(48 - 0.4 * sensitivity);
  let changed = 0;
  for (let j = 0; j < h; j++) {
    const fRow = (y + j) * width + x;
    const rRow = j * w;
    for (let i = 0; i < w; i++) {
      const p = fRow + i;
      const eff = pixelDiffThreshold(baseThresh, curLuma[p], refLuma[p], darkAdaptive);
      if (Math.abs(curLuma[p] - refLuma[p]) >= eff) {
        mask[rRow + i] = 1;
        changed++;
      }
    }
  }
  return {mask, changed, ratio: changed / Math.max(1, w * h), w, h};
}

/**
 * Extract top-K spatially separated moving/dark blobs inside an ROI via 4-connected components.
 * Coordinates are returned in full-frame normalized space [0, 1] so blobs feed directly into ByteTrack.
 */
export function extractMotionBlobs(input: {
  rawMask: Uint8Array;
  lookbackMask?: Uint8Array | null;
  fgMask?: Uint8Array | null;
  darkFgMask?: Uint8Array | null;
  width: number;
  height: number;
  roi: Region;
  maxBlobs?: number;
}): {blobs: Rect[]; darkFgRatio: number} {
  const {rawMask, lookbackMask, fgMask, darkFgMask, width, height, roi, maxBlobs = 6} = input;
  const {x: rx, y: ry, w: rw, h: rh} = roiBounds(width, height, roi);
  const area = Math.max(1, rw * rh);
  const combined = new Uint8Array(area);
  let darkCnt = 0;
  for (let j = 0; j < rh; j++) {
    const fRow = (ry + j) * width + rx;
    const rRow = j * rw;
    for (let i = 0; i < rw; i++) {
      const rIdx = rRow + i;
      const fIdx = fRow + i;
      const isDark = darkFgMask ? darkFgMask[fIdx] : 0;
      if (isDark) darkCnt++;
      if (
        rawMask[rIdx] ||
        isDark ||
        (fgMask && fgMask[fIdx]) ||
        (lookbackMask && lookbackMask[rIdx])
      ) {
        combined[rIdx] = 1;
      }
    }
  }

  // Fast 3x3 majority/neighbor filter to suppress isolated single-pixel high-ISO speckles.
  const clean = new Uint8Array(area);
  for (let j = 0; j < rh; j++) {
    const y0 = j > 0 ? j - 1 : 0;
    const y1 = j + 1 < rh ? j + 1 : rh - 1;
    for (let i = 0; i < rw; i++) {
      const idx = j * rw + i;
      if (!combined[idx]) continue;
      const x0 = i > 0 ? i - 1 : 0;
      const x1 = i + 1 < rw ? i + 1 : rw - 1;
      let nb = 0;
      for (let yy = y0; yy <= y1; yy++) {
        const row = yy * rw;
        for (let xx = x0; xx <= x1; xx++) nb += combined[row + xx];
      }
      if (nb >= 3) clean[idx] = 1;
    }
  }

  const visited = new Uint8Array(area);
  const queue = new Int32Array(area);
  const minBlobPx = Math.max(12, Math.ceil(area * 0.0025));
  interface RawBlob {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    px: number;
  }
  const found: RawBlob[] = [];

  for (let start = 0; start < area; start++) {
    if (!clean[start] || visited[start]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = 1;
    let x0 = rw;
    let y0 = rh;
    let x1 = 0;
    let y1 = 0;
    let px = 0;
    while (head < tail) {
      const cur = queue[head++];
      const cy = Math.floor(cur / rw);
      const cx = cur - cy * rw;
      if (cx < x0) x0 = cx;
      if (cx > x1) x1 = cx;
      if (cy < y0) y0 = cy;
      if (cy > y1) y1 = cy;
      px++;
      if (cx > 0 && clean[cur - 1] && !visited[cur - 1]) {
        visited[cur - 1] = 1;
        queue[tail++] = cur - 1;
      }
      if (cx + 1 < rw && clean[cur + 1] && !visited[cur + 1]) {
        visited[cur + 1] = 1;
        queue[tail++] = cur + 1;
      }
      if (cy > 0 && clean[cur - rw] && !visited[cur - rw]) {
        visited[cur - rw] = 1;
        queue[tail++] = cur - rw;
      }
      if (cy + 1 < rh && clean[cur + rw] && !visited[cur + rw]) {
        visited[cur + rw] = 1;
        queue[tail++] = cur + rw;
      }
    }
    if (px >= minBlobPx) found.push({x0, y0, x1: x1 + 1, y1: y1 + 1, px});
  }

  // Merge fragmented blobs belonging to the same object (tight gap <= 4% of ROI dimension),
  // without merging genuinely separated vehicles.
  const padX = Math.max(2, Math.round(rw * 0.03));
  const padY = Math.max(2, Math.round(rh * 0.03));
  found.sort((a, b) => b.px - a.px);
  const merged: RawBlob[] = [];
  for (const b of found) {
    let absorbed = false;
    for (const m of merged) {
      if (
        b.x0 <= m.x1 + padX &&
        b.x1 >= m.x0 - padX &&
        b.y0 <= m.y1 + padY &&
        b.y1 >= m.y0 - padY
      ) {
        m.x0 = Math.min(m.x0, b.x0);
        m.y0 = Math.min(m.y0, b.y0);
        m.x1 = Math.max(m.x1, b.x1);
        m.y1 = Math.max(m.y1, b.y1);
        m.px += b.px;
        absorbed = true;
        break;
      }
    }
    if (!absorbed) merged.push({...b});
  }

  const blobs: Rect[] = merged
    .sort((a, b) => b.px - a.px)
    .slice(0, maxBlobs)
    .map((b) => ({
      x: roi.x + (b.x0 / rw) * roi.w,
      y: roi.y + (b.y0 / rh) * roi.h,
      w: ((b.x1 - b.x0) / rw) * roi.w,
      h: ((b.y1 - b.y0) / rh) * roi.h,
    }));

  return {blobs, darkFgRatio: darkCnt / area};
}
