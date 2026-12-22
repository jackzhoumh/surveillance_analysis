import assert from 'node:assert/strict';
import {test} from 'node:test';
import {RATES} from '../config/defaults.ts';
import {clockTime, fileWallTime, lastAt, parseTime, wallTime} from '../base/time.ts';
import {sampleTimes} from '../media/indexing/samples.ts';
import {difference, touchesMotion} from '../components/analysis/motion/measure.ts';
import {
  filterMovingTargets,
  filterStationaryTracks,
  isPureIlluminationShift,
  localContrast,
} from '../components/analysis/motion/stability.ts';
import {mergeSpans} from '../components/results/events.ts';
import {intervalMarks} from '../components/results/intervals.ts';
import {parseDetections} from '../components/analysis/detection/adapters/detectors.ts';
import type {ModelSpec, Span} from '../components/contracts/types.ts';
const roi = {id: 'a', number: 1, name: 'A', x: 0.25, y: 0, w: 0.5, h: 1, enabled: true};
const span = (first: number, last: number, start: number, end: number): Span => ({
  first,
  last,
  start,
  end,
  id: 'e' + first,
  fileId: 'f',
  fileName: 'a.mp4',
  roiId: 'a',
  roiName: 'A',
  number: 1,
  targets: [],
});
test('33 discrete rates, camera wall time crosses midnight and PTS keeps millisecond precision', () => {
  assert.deepEqual(RATES, [0.5, ...Array.from({length: 32}, (_, i) => i + 1)]);
  const origin = fileWallTime('camera_20010203175531.mp4');
  assert.equal(wallTime(origin, 36123.6), '2001-02-04 03:57:34.600');
  assert.equal(fileWallTime('X_20260230101010.ts'), null);
  assert.equal(parseTime('10:02:03.600'), 36123.6);
  assert.equal(parseTime('00:61:12'), null);
  assert.equal(clockTime(36123.7), '10:02:03.700');
});
test('variable timestamps and repeated grid points map to unique presented frames', () => {
  const frames = Float64Array.from([0, 0.1, 0.2, 0.233, 0.267, 0.3, 0.4]);
  assert.equal(
    lastAt(frames, 0.266, (x) => x),
    3,
  );
  assert.deepEqual([...sampleTimes(frames, 0.5, 0.033)], [0, 0.1, 0.2, 0.233, 0.267, 0.3, 0.4]);
});
test('motion masks retain pixel positions and exclude stationary objects outside the mask', () => {
  const first = new Uint8Array(100),
    next = first.slice();
  next[32] = 255;
  next[33] = 255;
  const change = difference(next, first, 10, 10, roi, 100);
  assert.ok(change.active);
  assert.equal(touchesMotion({x: 0, y: 0.3, w: 0.5, h: 0.1}, change), true);
  assert.equal(touchesMotion({x: 0, y: 0.6, w: 1, h: 0.1}, change), false);
});
test('merge before threshold, equality accepted, zero permits a singleton, order independent', () => {
  const parts = [span(3, 4, 1.5, 2), span(1, 2, 0.5, 1), span(7, 7, 3.5, 3.5)];
  assert.deepEqual(
    mergeSpans(parts, 1.5).map((m) => [m.start, m.end]),
    [[0.5, 2]],
  );
  assert.equal(mergeSpans(parts, 1.51).length, 0);
  assert.equal(mergeSpans(parts, 0).length, 2);
  assert.equal(parts[0].end, 2);
  assert.equal(parts[1].end, 1);
});
test('dense timeline crops crossing intervals but retains isolated marks in each lane', () => {
  const events = Array.from({length: 50000}, (_, i) => ({
    ...span(i, i, i % 33300, (i % 33300) + 2),
    number: 1 + (i % 5),
  }));
  const marks = intervalMarks(events, 100, 160, 25);
  assert.ok(marks.length <= 125);
  assert.deepEqual(new Set(marks.map((m) => m.roi)), new Set(['R1', 'R2', 'R3', 'R4', 'R5']));
  assert.ok(marks.every((m) => m.range[0] >= 100 && m.range[1] <= 160 && m.range[1] >= m.range[0]));
});
test('YOLO objectness, class-only, NMS and split outputs map through letterbox to the same ROI', () => {
  const spec = {size: 100, labels: ['box'], profile: 'nms'} as ModelSpec;
  const mapping = {left: 0, top: 25, w: 100, h: 50};
  const y = (data: number[], dims: number[]) => ({data, dims});
  const nms = parseDetections({v: y([10, 30, 60, 60, 0.9, 0], [1, 1, 6])}, spec, 0.4, mapping);
  assert.deepEqual(nms, [{x: 0.1, y: 0.1, w: 0.5, h: 0.6, label: 'box', confidence: 0.9}]);
  for (const [profile, data, dims] of [
    ['yolo-class', [35, 45, 50, 30, 0.9], [1, 5, 1]],
    ['yolo-objectness', [35, 45, 50, 30, 0.9, 1], [1, 1, 6]],
  ] as const) {
    const result = parseDetections({v: y([...data], [...dims])}, {...spec, profile}, 0.4, mapping);
    assert.deepEqual(result, nms);
  }
  assert.deepEqual(
    parseDetections(
      {boxes: y([10, 30, 60, 60], [1, 1, 4]), classes: y([0], [1, 1]), scores: y([0.9], [1, 1])},
      {...spec, profile: 'split'},
      0.4,
      mapping,
    ),
    nms,
  );
  assert.throws(() => parseDetections({v: y([1, 2, 3], [1, 3])}, spec, 0.3, mapping));
});
test('illumination-invariant gate blocks affine lighting shifts but passes real translation', () => {
  const w = 80,
    h = 60;
  const fullRoi = {id: 'r', number: 1, name: 'R1', x: 0, y: 0, w: 1, h: 1, enabled: true};
  const base = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const stripe = ((x >> 2) ^ (y >> 2)) & 1 ? 30 : 0;
      base[y * w + x] = 45 + stripe + ((x + y) % 25);
    }
  }
  const lit = new Uint8Array(w * h);
  for (let i = 0; i < base.length; i++) lit[i] = Math.min(255, Math.round(base[i] * 1.35 + 32));
  const litDiff = difference(lit, base, w, h, fullRoi, 55);
  assert.ok(litDiff.active);
  assert.equal(
    isPureIlluminationShift({
      roi: fullRoi,
      width: w,
      height: h,
      rawMask: litDiff.mask,
      curLuma: lit,
      prevLuma: base,
      curNorm: localContrast(lit, w, h),
      prevNorm: localContrast(base, w, h),
      sensitivity: 55,
      mogFgMask: new Uint8Array(w * h),
    }),
    true,
  );
  const moved = base.slice();
  for (let y = 18; y < 40; y++) {
    for (let x = 28; x < 54; x++) moved[y * w + x] = 235;
  }
  const movDiff = difference(moved, base, w, h, fullRoi, 55);
  assert.ok(movDiff.active);
  assert.equal(
    isPureIlluminationShift({
      roi: fullRoi,
      width: w,
      height: h,
      rawMask: movDiff.mask,
      curLuma: moved,
      prevLuma: base,
      curNorm: localContrast(moved, w, h),
      prevNorm: localContrast(base, w, h),
      sensitivity: 55,
    }),
    false,
  );
});
test('fused target filter rejects parked cars under glare or pedestrian occlusion while keeping moving cars and flat fixtures', () => {
  const w = 80,
    h = 60;
  const fullRoi = {id: 'r', number: 1, name: 'R1', x: 0, y: 0, w: 1, h: 1, enabled: true};
  const base = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      base[y * w + x] =
        40 + (((x * 7 + y * 13) & 31) + (x >= 16 && x < 56 && y >= 16 && y < 44 ? 35 : 0));
    }
  }
  const baseNorm = localContrast(base, w, h);

  // Case 1: Parked car under headlight glare + weak incoherent flow
  const glare = new Uint8Array(w * h);
  for (let i = 0; i < base.length; i++) glare[i] = Math.min(255, Math.round(base[i] * 1.4 + 28));
  const glareDiff = difference(glare, base, w, h, fullRoi, 55);
  const weakFlow = {
    data: new Float32Array((w / 2) * (h / 2) * 2).fill(0.1),
    width: w / 2,
    height: h / 2,
  };
  const parkedCar = {x: 0.2, y: 0.26, w: 0.5, h: 0.46, label: 'car', confidence: 0.92};
  assert.equal(
    filterMovingTargets({
      hits: [parkedCar],
      matchFn: (hit) => hit.label === 'car',
      roi: fullRoi,
      width: w,
      height: h,
      rawMask: glareDiff.mask,
      curLuma: glare,
      prevLuma: base,
      refLuma: base,
      curNorm: localContrast(glare, w, h),
      prevNorm: baseNorm,
      refNorm: baseNorm,
      sensitivity: 55,
      mogFgMask: new Uint8Array(w * h).fill(1),
      flow: weakFlow,
    }).length,
    0,
  );

  // Case 2: Pedestrian walking across the front of a parked SUV
  const occl = base.slice();
  for (let y = 20; y < 48; y++) {
    for (let x = 22; x < 34; x++) occl[y * w + x] = (x + y) & 2 ? 230 : 20;
  }
  const occlDiff = difference(occl, base, w, h, fullRoi, 55);
  const person = {x: 22 / w, y: 20 / h, w: 12 / w, h: 28 / h, label: 'person', confidence: 0.88};
  assert.equal(
    filterMovingTargets({
      hits: [parkedCar, person],
      matchFn: (hit) => hit.label === 'car',
      roi: fullRoi,
      width: w,
      height: h,
      rawMask: occlDiff.mask,
      curLuma: occl,
      prevLuma: base,
      refLuma: base,
      curNorm: localContrast(occl, w, h),
      prevNorm: baseNorm,
      refNorm: baseNorm,
      sensitivity: 55,
      mogFgMask: occlDiff.mask,
      flow: weakFlow,
    }).length,
    0,
  );

  // Case 3: Genuine moving car with strong coherent optical flow
  const moved = base.slice();
  for (let y = 16; y < 44; y++) {
    for (let x = 24; x < 64; x++) moved[y * w + x] = (x & 3) < 2 ? 225 : 40;
  }
  const movDiff = difference(moved, base, w, h, fullRoi, 55);
  const strongFlowData = new Float32Array((w / 2) * (h / 2) * 2);
  for (let i = 0; i < strongFlowData.length; i += 2) strongFlowData[i] = 2.4;
  const movingCar = {x: 0.3, y: 0.26, w: 0.5, h: 0.46, label: 'car', confidence: 0.91};
  const keptMoving = filterMovingTargets({
    hits: [movingCar],
    matchFn: (hit) => hit.label === 'car',
    roi: fullRoi,
    width: w,
    height: h,
    rawMask: movDiff.mask,
    curLuma: moved,
    prevLuma: base,
    refLuma: base,
    curNorm: localContrast(moved, w, h),
    prevNorm: baseNorm,
    refNorm: baseNorm,
    sensitivity: 55,
    mogFgMask: movDiff.mask,
    flow: {data: strongFlowData, width: w / 2, height: h / 2},
  });
  assert.equal(keptMoving.length, 1);

  // Case 4: Synthetic uniform color change fixture (low ZNCC) still passes
  const flatA = new Uint8Array(w * h).fill(35);
  const flatB = new Uint8Array(w * h).fill(180);
  const flatDiff = difference(flatB, flatA, w, h, fullRoi, 55);
  const synth = filterMovingTargets({
    hits: [{x: 0.1, y: 0.1, w: 0.8, h: 0.8, label: 'car', confidence: 0.9}],
    matchFn: () => true,
    roi: fullRoi,
    width: w,
    height: h,
    rawMask: flatDiff.mask,
    curLuma: flatB,
    prevLuma: flatA,
    refLuma: flatA,
    curNorm: localContrast(flatB, w, h),
    prevNorm: localContrast(flatA, w, h),
    refNorm: localContrast(flatA, w, h),
    sensitivity: 55,
  });
  assert.equal(synth.length, 1);
});
test('event-level stationary track filter drops pinned parked cars but preserves moving vehicles and low-ZNCC fixtures', () => {
  const pinnedTargets = Array.from({length: 6}, (_, k) => ({
    x: 0.2 + (k % 2) * 0.002,
    y: 0.3,
    w: 0.25,
    h: 0.2,
    label: 'car',
    confidence: 0.85,
    time: k * 0.1,
  }));
  const pinnedMetrics = pinnedTargets.map((_, k) => ({n: k, zp: 0.94, zr: 0.88, cohFlow: 0.12}));
  assert.equal(filterStationaryTracks(pinnedTargets, pinnedMetrics).length, 0);

  const movingTargets = Array.from({length: 6}, (_, k) => ({
    x: 0.1 + k * 0.06,
    y: 0.3,
    w: 0.2,
    h: 0.18,
    label: 'car',
    confidence: 0.88,
    time: k * 0.1,
  }));
  const movingMetrics = movingTargets.map((_, k) => ({n: k, zp: 0.88, zr: 0.72, cohFlow: 1.9}));
  assert.equal(filterStationaryTracks(movingTargets, movingMetrics).length, 6);

  const synthMetrics = pinnedTargets.map((_, k) => ({n: k, zp: 0.45, zr: 0.4, cohFlow: null}));
  assert.equal(filterStationaryTracks(pinnedTargets, synthMetrics).length, 6);

  const condSpan: Span = {
    ...span(0, 5, 0, 0.5),
    targets: pinnedTargets,
    motionMetrics: pinnedMetrics,
  };
  assert.equal(mergeSpans([condSpan], 0.4, {conditionalRoiIds: new Set(['a'])}).length, 0);
  const pure = mergeSpans([condSpan], 0.4);
  assert.equal(pure.length, 1);
  assert.equal(pure[0].targets.length, 0);
  assert.equal('motionMetrics' in pure[0], false);
});
