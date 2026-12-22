import type {RecallMode, Rect, Region, Target} from '../../contracts/types';
import {category} from '../detection/adapters/categories.ts';
import {roiBounds} from './measure.ts';

export interface MotionEvidence {
  n?: number;
  zp: number;
  zr: number;
  cohFlow: number | null;
}

export interface FlowField {
  data: Float32Array;
  width: number;
  height: number;
}

export interface TargetCandidate extends Rect {
  label: string;
  confidence: number;
}

export interface VerifiedTarget<T extends TargetCandidate = TargetCandidate> {
  hit: T;
  evidence: MotionEvidence;
}

const STRUCT_DIFF_THRESHOLD = 192; // 0.75 in Q8 fixed-point (256 = 1.0)
const CONTRAST_FLOOR = 16;

/**
 * Compute O(W*H) local-contrast normalized luminance via 2D integral images.
 * Quantized to Q8 Int16 so each frame occupies only 2 bytes/pixel and stays
 * invariant to affine illumination changes (I' = a*I + b, a > 0).
 */
export function localContrast(
  luma: Uint8Array,
  width: number,
  height: number,
  radius = 4,
  darkAdaptive = false,
): Int16Array {
  const out = new Int16Array(width * height);
  if (width <= 0 || height <= 0) return out;
  const stride = width + 1;
  const sum = new Int32Array(stride * (height + 1));
  const sumSq = new Float64Array(stride * (height + 1));
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    let rowSq = 0;
    const srcRow = y * width;
    const prevRow = y * stride;
    const curRow = (y + 1) * stride;
    for (let x = 0; x < width; x++) {
      const v = luma[srcRow + x];
      rowSum += v;
      rowSq += v * v;
      sum[curRow + x + 1] = sum[prevRow + x + 1] + rowSum;
      sumSq[curRow + x + 1] = sumSq[prevRow + x + 1] + rowSq;
    }
  }
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height, y + radius + 1);
    const rowTop = y0 * stride;
    const rowBot = y1 * stride;
    const dstRow = y * width;
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width, x + radius + 1);
      const count = (x1 - x0) * (y1 - y0);
      const s = sum[rowBot + x1] - sum[rowTop + x1] - sum[rowBot + x0] + sum[rowTop + x0];
      const sq = sumSq[rowBot + x1] - sumSq[rowTop + x1] - sumSq[rowBot + x0] + sumSq[rowTop + x0];
      const mean = s / count;
      const variance = Math.max(0, sq / count - mean * mean);
      const floor = darkAdaptive ? Math.max(6, Math.min(CONTRAST_FLOOR, mean * 0.22)) : CONTRAST_FLOOR;
      const norm = (256 * (luma[dstRow + x] - mean)) / (Math.sqrt(variance) + floor);
      out[dstRow + x] = Math.max(-32767, Math.min(32767, Math.round(norm)));
    }
  }
  return out;
}

/** Single-pass Zero-Mean Normalized Cross-Correlation (ZNCC) in [-1, 1]. */
export function patchZncc(
  curLuma: Uint8Array,
  refLuma: Uint8Array,
  stride: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  let sa = 0;
  let sb = 0;
  let saa = 0;
  let sbb = 0;
  let sab = 0;
  let sad = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    const row = y * stride;
    for (let x = x0; x < x1; x++) {
      const a = curLuma[row + x];
      const b = refLuma[row + x];
      sa += a;
      sb += b;
      saa += a * a;
      sbb += b * b;
      sab += a * b;
      sad += Math.abs(a - b);
      n++;
    }
  }
  if (!n) return 1;
  const va = Math.max(0, saa - (sa * sa) / n);
  const vb = Math.max(0, sbb - (sb * sb) / n);
  const den = Math.sqrt(va * vb);
  if (den < 1e-3) return sad / n < 5 ? 1 : 0;
  const cov = sab - (sa * sb) / n;
  return Math.max(-1, Math.min(1, cov / den));
}

export function rectIoU(a: Rect, b: Rect): number {
  const ix0 = Math.max(a.x, b.x);
  const iy0 = Math.max(a.y, b.y);
  const ix1 = Math.min(a.x + a.w, b.x + b.w);
  const iy1 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, ix1 - ix0) * Math.max(0, iy1 - iy0);
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Layer 1 conservative ROI-level gate: skip pure diffuse illumination/exposure shifts
 * before running expensive optical flow or ONNX inference.
 */
export function isPureIlluminationShift(input: {
  roi: Region;
  width: number;
  height: number;
  rawMask: Uint8Array;
  curLuma: Uint8Array;
  prevLuma: Uint8Array;
  curNorm: Int16Array;
  prevNorm: Int16Array;
  sensitivity: number;
  mogFgMask?: Uint8Array | null;
  darkFgMask?: Uint8Array | null;
}): boolean {
  const {
    roi,
    width,
    height,
    rawMask,
    curLuma,
    prevLuma,
    curNorm,
    prevNorm,
    sensitivity,
    mogFgMask,
    darkFgMask,
  } = input;
  const {x, y, w, h} = roiBounds(width, height, roi);
  const area = w * h;
  if (area < 16) return false;
  let structCount = 0;
  let fgCount = 0;
  let darkFgCount = 0;
  for (let j = 0; j < h; j++) {
    const frameRow = (y + j) * width + x;
    const roiRow = j * w;
    for (let i = 0; i < w; i++) {
      const p = frameRow + i;
      if (rawMask[roiRow + i] && Math.abs(curNorm[p] - prevNorm[p]) >= STRUCT_DIFF_THRESHOLD) {
        structCount++;
      }
      if (mogFgMask && mogFgMask[p]) fgCount++;
      if (darkFgMask && darkFgMask[p]) darkFgCount++;
    }
  }
  const minStructRatio = Math.max(0.0015, 0.007 - 0.000055 * sensitivity);
  if (structCount / area >= minStructRatio) return false;
  if (mogFgMask && fgCount / area >= 0.015) return false;
  if (darkFgMask && darkFgCount / area >= 0.012) return false;
  const zncc = patchZncc(curLuma, prevLuma, width, x, y, x + w, y + h);
  return zncc > 0.96;
}

function boxLocalBounds(b: Rect, rw: number, rh: number): [number, number, number, number] {
  return [
    Math.max(0, Math.floor(b.x * rw)),
    Math.max(0, Math.floor(b.y * rh)),
    Math.min(rw, Math.ceil((b.x + b.w) * rw)),
    Math.min(rh, Math.ceil((b.y + b.h) * rh)),
  ];
}

function coherentFlowMagnitude(
  flow: FlowField,
  rx: number,
  ry: number,
  bx0: number,
  by0: number,
  bx1: number,
  by1: number,
  occluders: [number, number, number, number][],
): number {
  const fx0 = Math.max(0, Math.floor((rx + bx0) / 2));
  const fy0 = Math.max(0, Math.floor((ry + by0) / 2));
  const fx1 = Math.min(flow.width, Math.max(fx0 + 1, Math.ceil((rx + bx1) / 2)));
  const fy1 = Math.min(flow.height, Math.max(fy0 + 1, Math.ceil((ry + by1) / 2)));
  let svx = 0;
  let svy = 0;
  let count = 0;
  for (let fy = fy0; fy < fy1; fy++) {
    const py = fy * 2 - ry;
    const row = fy * flow.width;
    for (let fx = fx0; fx < fx1; fx++) {
      const px = fx * 2 - rx;
      let blocked = false;
      for (let k = 0; k < occluders.length; k++) {
        const o = occluders[k];
        if (px >= o[0] && px < o[2] && py >= o[1] && py < o[3]) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;
      const idx = (row + fx) * 2;
      svx += flow.data[idx];
      svy += flow.data[idx + 1];
      count++;
    }
  }
  if (!count) return 0;
  return Math.hypot(svx / count, svy / count);
}

/**
 * Layer 2 fused target-level motion verifier combining:
 * - Plan A: OpenCV MOG2 shadow-free morphological foreground + Farneback coherent optical flow
 * - Plan C: Local-contrast structural diff (vs prev & lookback ref) + patch ZNCC +
 *   non-matching foreground occlusion attribution.
 */
export function filterMovingTargets<T extends TargetCandidate>(input: {
  hits: T[];
  matchFn: (hit: T) => boolean;
  roi: Region;
  width: number;
  height: number;
  rawMask: Uint8Array;
  curLuma: Uint8Array;
  prevLuma: Uint8Array;
  refLuma: Uint8Array;
  curNorm: Int16Array;
  prevNorm: Int16Array;
  refNorm: Int16Array;
  sensitivity: number;
  conditional?: boolean;
  mogFgMask?: Uint8Array | null;
  darkFgMask?: Uint8Array | null;
  flow?: FlowField | null;
  darkAdaptive?: boolean;
  recallMode?: RecallMode;
}): VerifiedTarget<T>[] {
  const {
    hits,
    matchFn,
    roi,
    width,
    height,
    rawMask,
    curLuma,
    prevLuma,
    refLuma,
    curNorm,
    prevNorm,
    refNorm,
    sensitivity,
    conditional = true,
    mogFgMask,
    darkFgMask,
    flow,
    darkAdaptive = false,
  } = input;
  if (!hits.length) return [];

  const {x: rx, y: ry, w: rw, h: rh} = roiBounds(width, height, roi);
  const rawThresh = Math.round(48 - 0.4 * sensitivity);
  const darkStructThresh = darkAdaptive ? 144 : STRUCT_DIFF_THRESHOLD;

  // Build ROI-local structural diff masks (cur vs prev, cur vs lookback ref) once per ROI.
  const structPrev = new Uint8Array(rw * rh);
  const structRef = new Uint8Array(rw * rh);
  for (let j = 0; j < rh; j++) {
    const fRow = (ry + j) * width + rx;
    const rRow = j * rw;
    for (let i = 0; i < rw; i++) {
      const p = fRow + i;
      const r = rRow + i;
      const darkPx = darkAdaptive && Math.min(curLuma[p], prevLuma[p]) < 72;
      const sThresh = darkPx ? darkStructThresh : STRUCT_DIFF_THRESHOLD;
      if (rawMask[r] && Math.abs(curNorm[p] - prevNorm[p]) >= sThresh) {
        structPrev[r] = 1;
      }
      const refDark = darkAdaptive && Math.min(curLuma[p], refLuma[p]) < 72;
      const rThresh = refDark ? Math.max(6, (rawThresh * 5 + 4) >> 3) : rawThresh;
      if (
        Math.abs(curLuma[p] - refLuma[p]) >= rThresh &&
        Math.abs(curNorm[p] - refNorm[p]) >= (refDark ? darkStructThresh : STRUCT_DIFF_THRESHOLD)
      ) {
        structRef[r] = 1;
      }
    }
  }

  // First pass: measure raw activity of every detected object so active non-matching
  // objects (e.g. pedestrians walking past a parked car) can claim their foreground pixels.
  const stats = hits.map((hit) => {
    const bounds = boxLocalBounds(hit, rw, rh);
    const [bx0, by0, bx1, by1] = bounds;
    const area = Math.max(1, (bx1 - bx0) * (by1 - by0));
    let spCnt = 0;
    let srCnt = 0;
    for (let y = by0; y < by1; y++) {
      const rRow = y * rw;
      for (let x = bx0; x < bx1; x++) {
        spCnt += structPrev[rRow + x];
        srCnt += structRef[rRow + x];
      }
    }
    const zp = patchZncc(curLuma, prevLuma, width, rx + bx0, ry + by0, rx + bx1, ry + by1);
    const zr = patchZncc(curLuma, refLuma, width, rx + bx0, ry + by0, rx + bx1, ry + by1);
    const coh = flow ? coherentFlowMagnitude(flow, rx, ry, bx0, by0, bx1, by1, []) : null;
    const matched = matchFn(hit);
    return {
      hit,
      matched,
      group: category(hit.label),
      bounds,
      area,
      sp: spCnt / area,
      sr: srCnt / area,
      zp,
      zr,
      coh,
    };
  });

  const kept: VerifiedTarget<T>[] = [];
  for (let idx = 0; idx < stats.length; idx++) {
    const st = stats[idx];
    if (!st.matched) continue;
    const [bx0, by0, bx1, by1] = st.bounds;
    const area = st.area;

    // Collect overlapping active objects from a different class group (or non-matching)
    // so their motion cannot falsely trigger a stationary object behind them.
    const occluders: [number, number, number, number][] = [];
    for (let j = 0; j < stats.length; j++) {
      if (j === idx) continue;
      const other = stats[j];
      const differentClass = !other.matched || other.group !== st.group;
      if (!differentClass) continue;
      const otherActive =
        other.sp >= 0.015 ||
        other.sr >= 0.025 ||
        other.zp <= 0.85 ||
        (other.coh !== null && other.coh >= 0.8);
      if (!otherActive) continue;
      const [ox0, oy0, ox1, oy1] = other.bounds;
      const ix0 = Math.max(bx0, ox0);
      const iy0 = Math.max(by0, oy0);
      const ix1 = Math.min(bx1, ox1);
      const iy1 = Math.min(by1, oy1);
      if (ix1 > ix0 && iy1 > iy0) {
        // In pure-motion mode (both matched), only treat the other object as occluder
        // when it is notably more active than this candidate.
        if (
          !other.matched ||
          other.sp > st.sp * 1.15 ||
          (other.coh !== null && st.coh !== null && other.coh > st.coh * 1.35)
        ) {
          occluders.push([ix0, iy0, ix1, iy1]);
        }
      }
    }

    let exclRawCnt = 0;
    let exclSpCnt = 0;
    let exclSrCnt = 0;
    let exclFgCnt = 0;
    let exclDarkFgCnt = 0;
    let boxLumaSum = 0;
    let boxDarkPx = 0;
    let unoccludedArea = 0;
    for (let y = by0; y < by1; y++) {
      const rRow = y * rw;
      const fRow = (ry + y) * width + rx;
      for (let x = bx0; x < bx1; x++) {
        let blocked = false;
        for (let k = 0; k < occluders.length; k++) {
          const o = occluders[k];
          if (x >= o[0] && x < o[2] && y >= o[1] && y < o[3]) {
            blocked = true;
            break;
          }
        }
        if (blocked) continue;
        unoccludedArea++;
        const rIdx = rRow + x;
        const fIdx = fRow + x;
        const lv = curLuma[fIdx];
        boxLumaSum += lv;
        if (lv < 60) boxDarkPx++;
        exclRawCnt += rawMask[rIdx];
        exclSpCnt += structPrev[rIdx];
        exclSrCnt += structRef[rIdx];
        if (mogFgMask) exclFgCnt += mogFgMask[fIdx];
        if (darkFgMask) exclDarkFgCnt += darkFgMask[fIdx];
      }
    }

    const boxMeanLuma = unoccludedArea > 0 ? boxLumaSum / unoccludedArea : 128;
    const isDarkBox =
      darkAdaptive && (boxMeanLuma < 68 || (unoccludedArea > 0 && boxDarkPx / unoccludedArea >= 0.32));
    const exclDarkFgRatio = darkFgMask ? exclDarkFgCnt / area : 0;

    const baseRawThreshold = Math.max(2, Math.ceil(area * 0.005));
    const hasDarkSupport =
      isDarkBox && (exclDarkFgRatio >= 0.06 || exclSrCnt >= Math.max(2, Math.ceil(area * 0.015)));
    if ((exclRawCnt < baseRawThreshold && !hasDarkSupport) || unoccludedArea === 0) continue;

    const exclSp = exclSpCnt / area;
    const exclSr = exclSrCnt / area;
    const combinedFgRatio =
      mogFgMask || darkFgMask
        ? Math.min(1, (exclFgCnt + (isDarkBox ? exclDarkFgCnt : 0)) / area)
        : null;
    const exclFgRatio = combinedFgRatio;
    const exclCoh = flow
      ? occluders.length
        ? coherentFlowMagnitude(flow, rx, ry, bx0, by0, bx1, by1, occluders)
        : st.coh
      : null;

    let passed = false;
    if (occluders.length > 0) {
      // Stricter exclusive verification when partially occluded by an active non-matching object.
      passed =
        exclSp >= 0.025 &&
        exclSpCnt >= 4 &&
        ((exclCoh !== null && exclCoh >= 0.75 && (exclFgRatio === null || exclFgRatio >= 0.12)) ||
          (st.zp <= 0.85 && (exclFgRatio === null || exclFgRatio >= 0.15)) ||
          (st.zr <= 0.72 && exclSr >= 0.035 && (exclFgRatio === null || exclFgRatio >= 0.15)));
    } else {
      // Channel 1 (Plan A+C optical flow + MOG2 + structural agreement):
      // Strong coherent translation captures real moving vehicles including slow ones,
      // while rejecting parked vehicles under headlight glare (cohFlow < 0.4).
      const flowPass =
        exclCoh !== null &&
        exclCoh >= (isDarkBox ? 0.62 : 0.85) &&
        (exclFgRatio === null || exclFgRatio >= (isDarkBox ? 0.07 : 0.12)) &&
        (exclSp >= (isDarkBox ? 0.008 : 0.012) || st.zp <= 0.9 || exclDarkFgRatio >= 0.08);

      // Channel 2 (Plan C illumination-invariant structure & ZNCC):
      // Covers head-on scaling vehicles, synthetic flat-color fixtures (color_movie),
      // and fallback mode when OpenCV WASM is unavailable.
      const structPass =
        exclSp >= (isDarkBox ? 0.012 : 0.02) &&
        exclSpCnt >= (isDarkBox ? 2 : 3) &&
        (st.zp <= (isDarkBox ? 0.91 : 0.88) || st.zr <= 0.75) &&
        (exclFgRatio === null || exclFgRatio >= 0.06 || st.zp <= 0.82);

      const appearancePass = st.zp <= 0.8 && exclRawCnt >= Math.max(2, Math.ceil(area * 0.01));

      const lookbackPass =
        exclSr >= (isDarkBox ? 0.02 : 0.032) &&
        st.zr <= (isDarkBox ? 0.74 : 0.65) &&
        (exclSpCnt >= 2 || (isDarkBox && exclDarkFgRatio >= 0.08)) &&
        (exclFgRatio === null || exclFgRatio >= (isDarkBox ? 0.06 : 0.1));

      // Channel 3 (Dark-object rescue for black cars & dark pedestrians in nighttime footage):
      // Requires MOG2 dark-body foreground OR lookback structural displacement while still
      // rejecting static parked cars (zp > 0.92 && zr > 0.84 && weak flow).
      const darkObjectRescue =
        isDarkBox &&
        !(st.zp >= 0.92 && st.zr >= 0.84 && (exclCoh === null || exclCoh < 0.35)) &&
        ((exclDarkFgRatio >= 0.1 && (st.zr <= 0.82 || exclSr >= 0.018 || (exclCoh !== null && exclCoh >= 0.45))) ||
          (exclSr >= 0.03 && st.zr <= 0.78));

      // In pure-motion mode (no ROI filter conditions), retain low-contrast non-vehicle
      // targets on their entry frame when MOG2 foreground and coherent optical flow confirm
      // motion, while keeping full strict filtering on motor vehicles to reject parked cars.
      const pureMotionEntry =
        !conditional &&
        st.group !== '机动车' &&
        (exclCoh !== null
          ? exclCoh >= 0.5 && (exclFgRatio === null || exclFgRatio >= 0.03)
          : exclRawCnt >= Math.max(2, Math.ceil(area * 0.01)));

      passed =
        flowPass || structPass || appearancePass || lookbackPass || darkObjectRescue || pureMotionEntry;
    }

    if (passed) {
      kept.push({
        hit: st.hit,
        evidence: {zp: st.zp, zr: st.zr, cohFlow: exclCoh},
      });
    }
  }
  return kept;
}

function median(values: number[]): number {
  const s = values.slice().sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
}

/**
 * Layer 3 event-level stationary-track suppression.
 * Removes multi-frame tracks whose bounding boxes stay pinned in place with
 * high appearance correlation and low coherent optical flow (parked vehicles),
 * while preserving real moving vehicles and low-ZNCC synthetic test fixtures.
 */
export function filterStationaryTracks(
  targets: Target[],
  metrics: (MotionEvidence | undefined)[],
): Target[] {
  if (targets.length < 2) return targets;
  const pairs = targets
    .map((target, index) => ({target, metric: metrics[index]}))
    .sort((a, b) => a.target.time - b.target.time);

  // If no motion metrics were attached (e.g. legacy synthetic unit tests), keep as-is.
  if (!pairs.some((p) => p.metric)) return targets;

  const tracks: (typeof pairs)[] = [];
  for (const item of pairs) {
    let bestTrack: typeof pairs | undefined;
    let bestIoU = 0;
    const itemGroup = category(item.target.label);
    for (const tr of tracks) {
      const last = tr[tr.length - 1].target;
      if (last.time >= item.target.time) continue;
      if (category(last.label) !== itemGroup) continue;
      const ov = rectIoU(last, item.target);
      if (ov >= 0.25 && ov > bestIoU) {
        bestIoU = ov;
        bestTrack = tr;
      }
    }
    if (bestTrack) bestTrack.push(item);
    else tracks.push([item]);
  }

  const kept: Target[] = [];
  for (const tr of tracks) {
    const withMetric = tr.filter((x) => x.metric !== undefined);
    if (tr.length >= 2 && withMetric.length >= 2) {
      let minIoU = 1;
      let maxShift = 0;
      let diagSum = 0;
      for (let i = 0; i < tr.length; i++) {
        const a = tr[i].target;
        diagSum += Math.hypot(a.w, a.h);
        const ax = a.x + a.w / 2;
        const ay = a.y + a.h / 2;
        for (let j = i + 1; j < tr.length; j++) {
          const b = tr[j].target;
          minIoU = Math.min(minIoU, rectIoU(a, b));
          maxShift = Math.max(maxShift, Math.hypot(ax - (b.x + b.w / 2), ay - (b.y + b.h / 2)));
        }
      }
      const relShift = maxShift / Math.max(1e-6, diagSum / tr.length);
      const medZp = median(withMetric.map((x) => x.metric!.zp));
      const medZr = median(withMetric.map((x) => x.metric!.zr));
      const flows = withMetric
        .map((x) => x.metric!.cohFlow)
        .filter((v): v is number => v !== null && Number.isFinite(v));
      const medFlow = flows.length ? median(flows) : null;

      const stationary =
        minIoU >= 0.78 &&
        relShift < 0.06 &&
        medZp >= 0.86 &&
        medZr >= 0.65 &&
        (medFlow === null || medFlow < 0.75);
      if (stationary) continue;
    }
    for (const item of tr) kept.push(item.target);
  }
  return kept.sort((a, b) => a.time - b.time);
}
