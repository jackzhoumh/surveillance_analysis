import layout from './layout.json' with {type: 'json'};
import type {JitterContextBounds} from '../jitter.ts';
import {
  automaticChangedPercent,
  jitterDifference,
  type EffectiveRoiParams,
} from '../../../../analyzer/common/parameters.ts';
import type {MotionEvent, Region} from '../../../contracts/types';

export const JITTER_VERSION = 'q31-lk-weighted-peaks-4';
export const BATCH = 8;
export const RECORD_WORDS = 13;
export const stages = [...layout.stages, 'findTurns', 'sumTurns', 'finishState'];
export const fields = [
  ...layout.geometry,
  ...layout.buffers,
  ...layout.frame,
  ...layout.metrics,
  ...layout.episode,
];
export const H: Record<string, number> = Object.fromEntries(fields.map((name, i) => [name, i]));
export const metrics = layout.metrics;

/** One unit is 1/100 of a pixel. The largest product fits exactly in a JS number. */
export function minimumChangedUnits(p: EffectiveRoiParams, pixels: number) {
  const ref = p.automaticCoverage;
  if (ref) return Math.ceil(automaticChangedPercent(ref, pixels));
  return Math.ceil((Math.round(p.minChangedPixelPercent * 10) * pixels) / 10);
}

export function arenaLayout(
  b: JitterContextBounds,
  p: EffectiveRoiParams,
  frames: number,
  timeBase: number,
) {
  if (!(timeBase > 0) || !Number.isSafeInteger(frames) || frames < 1)
    throw Error('Invalid jitter sample time base or frame count');
  const h = new Int32Array(fields.length);
  const power2 = (n: number) => 2 ** Math.ceil(Math.log2(n));
  const fw = power2(b.inW),
    fh = power2(b.inH);
  const pixels = b.ctxW * b.ctxH,
    inside = b.inW * b.inH,
    freq = fw * fh;
  const blocks = Math.ceil(b.ctxW / 2) * Math.ceil(b.ctxH / 2);
  const ticks = (t: number) => Math.ceil(Number((t / timeBase).toPrecision(15)));
  for (const [key, v] of Object.entries({
    W: b.ctxW,
    H: b.ctxH,
    IX: b.inX,
    IY: b.inY,
    IW: b.inW,
    IH: b.inH,
    FW: fw,
    FH: fh,
    SRC_X: b.srcX,
    SRC_Y: b.srcY,
    SRC_W: b.srcW,
    SRC_H: b.srcH,
    THRESH: Math.ceil(p.jitterThresholdPx * 256),
    IMPACT: Math.ceil(p.impactThresholdPx * 256),
    DIFF: jitterDifference(p.sensitivity),
    MIN_CHANGED_UNITS: minimumChangedUnits(p, inside),
    NON_FEATURE_WEIGHT: Math.round(100 * p.nonFeatureWeight),
    GUARD: Number(p.occlusionGuard),
    NFRAMES: frames,
    MIN_LO: ticks(p.minimum),
    MIN_HI: Math.floor(ticks(p.minimum) / 2 ** 32),
    COOL_LO: ticks(2),
    COOL_HI: Math.floor(ticks(2) / 2 ** 32),
  }))
    h[H[key]] = v;
  let words = fields.length;
  function reserve(key: string, size: number) {
    h[H[key]] = words;
    words += size;
  }
  reserve('TWX', fw * 5);
  reserve('TWY', fh * 5);
  reserve('WINDOW', inside);
  const initialWords = words;
  for (const name of ['INPUT', 'CUR', 'PREV', 'REF', 'NORM_P', 'NORM_R', 'MASK', 'ERODE', 'OPENED'])
    reserve(name, pixels);
  const pyr =
    inside +
    Math.ceil(b.inW / 2) * Math.ceil(b.inH / 2) +
    Math.ceil(b.inW / 4) * Math.ceil(b.inH / 4);
  reserve('PYR_P', pyr);
  reserve('PYR_C', pyr);
  reserve('CORNER', inside);
  const tiles = Math.ceil(b.inW / 8) * Math.ceil(b.inH / 8);
  reserve('TILES', 66 * tiles);
  reserve('LIGHT_TILES', 3 * 16 * 8 + 32);
  reserve('LIGHT_PARAMS', 3 * 5);
  reserve('FEATURE_SCORES', inside);
  reserve('SPATIAL', inside);
  const spatialWords = 3 * 2 * 3; // Channels × pairs × changed/high contrast/peak.
  reserve('SPATIAL_ROWS', b.inH * spatialWords);
  reserve('SPATIAL_COLS', b.inW * spatialWords);
  reserve('POINTS', 33);
  reserve('FLOW', 32);
  reserve('ROWS', 25 * b.ctxH);
  reserve('FFT', 6 * freq);
  reserve('FFT_TMP', 6 * freq);
  reserve('ROW_PEAK', 2 * fh);
  reserve('TRACE', 3 * frames);
  reserve('TURN_STATE', 6);
  const leaves = power2(Math.ceil(frames / 32));
  h[H.LEAF_BASE] = leaves;
  reserve('STACK', 10 * leaves);
  reserve('OUT', (BATCH + 1) * RECORD_WORDS);
  const labelWords = 2 * blocks + frames + 1;
  if (words >= 0x1fffffff || labelWords >= 0x1fffffff)
    throw Error('Jitter recording exceeds address space');
  const counts: Record<string, number> = {
    prepareInput: pixels,
    tileStats: 16,
    fitLighting: 1,
    preparePixels: pixels,
    featureScores: inside,
    spatialPixels: inside,
    spatialRows: b.inH,
    spatialColumns: b.inW,
    selectChannel: 1,
    prepareFlow: inside,
    pyramid1: Math.ceil(b.inW / 2) * Math.ceil(b.inH / 2),
    pyramid2: Math.ceil(b.inW / 4) * Math.ceil(b.inH / 4),
    cornerScore: inside,
    tileCorner: tiles,
    chooseCorners: 1,
    trackPoint: 32,
    fftInput: freq,
    forwardRows: 3 * fh,
    forwardCols: 3 * fw,
    crossPower: freq,
    inverseRows: 2 * fh,
    inverseCols: 2 * fw,
    rowPeaks: fh * 2,
    centroids: 1,
    erodeMask: pixels,
    openMask: pixels,
    initBlocks: blocks,
    compressBlocks: blocks,
    linkBlocks: blocks,
    markRing: pixels,
    measureRows: b.ctxH,
    summarize: 1,
    classify: 1,
    advanceReference: pixels,
  };
  return {header: h, words, initialWords, labelWords, blocks, counts};
}
export type ArenaLayout = ReturnType<typeof arenaLayout>;
export const measureStages = layout.stages;

// Pixel centres with nearest-neighbour reduction, in original display coordinates.
// In the CPU patch, the high bytes already contain RGB. The GPU diagnostic uses a byte array.
export function cropGray(
  gray: Uint8Array,
  width: number,
  height: number,
  b: JitterContextBounds,
  out: Int32Array | Uint8Array,
) {
  if (gray.length !== width * height) throw Error('Invalid gray plane');
  for (let y = 0; y < b.ctxH; y++) {
    const sy = Math.min(height - 1, b.srcY + Math.floor(((2 * y + 1) * b.srcH) / (2 * b.ctxH)));
    for (let x = 0; x < b.ctxW; x++) {
      const sx = Math.min(width - 1, b.srcX + Math.floor(((2 * x + 1) * b.srcW) / (2 * b.ctxW)));
      const i = y * b.ctxW + x;
      out[i] = (out[i] & ~255) | gray[sy * width + sx];
    }
  }
}

export function cropRgb(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  b: JitterContextBounds,
  out: Int32Array,
) {
  if (rgba.length !== width * height * 4) throw Error('Invalid RGBA plane');
  for (let y = 0; y < b.ctxH; y++) {
    const sy = Math.min(height - 1, b.srcY + Math.floor(((2 * y + 1) * b.srcH) / (2 * b.ctxH)));
    for (let x = 0; x < b.ctxW; x++) {
      const sx = Math.min(width - 1, b.srcX + Math.floor(((2 * x + 1) * b.srcW) / (2 * b.ctxW)));
      const i = 4 * (sy * width + sx);
      out[y * b.ctxW + x] = (rgba[i] << 8) | (rgba[i + 1] << 16) | (rgba[i + 2] << 24);
    }
  }
}

export function eventFromRecord(
  row: Int32Array,
  roi: Region,
  fileId: string,
  fileName: string,
  taskId: string,
  times: Float64Array,
): MotionEvent {
  const [, first, last, peakFrame, peak, residual, turns, kind, contact] = row;
  const source = kind ? 'pixel-impact' : 'pixel-jitter',
    label = kind ? 'impact' : 'jitter';
  const start = times[first],
    end = times[last],
    peakTime = times[peakFrame];
  const trackId = fileId + ':' + roi.id + ':j' + first;
  const confidence = row[12] / 1000;
  const guarded = roi.params?.occlusionGuard !== false;
  return {
    id: taskId + '-' + trackId,
    trackId,
    fileId,
    fileName,
    roiId: roi.id,
    roiName: roi.name,
    number: roi.number,
    start,
    end,
    evidenceTime: peakTime,
    inferenceSource: source,
    targets: [
      {x: roi.x, y: roi.y, w: roi.w, h: roi.h, label, confidence, trackId, time: peakTime, source},
    ],
    jitterMetrics: {
      kind: label,
      peakShiftPx: Math.round((peak * 100) / 256) / 100,
      residualShiftPx: Math.round((residual * 100) / 256) / 100,
      oscillationCount: turns,
      haloGuarded: guarded,
      contactDetected: contact ? true : undefined,
    },
    evidenceReasons: [
      kind ? 'pixel_impact' : 'pixel_jitter',
      ...(guarded ? ['halo_guard_active'] : []),
      ...(contact ? ['occlusion_contact_confirmed'] : []),
    ],
  };
}
