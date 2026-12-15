import test from 'node:test';
import assert from 'node:assert/strict';
import {DEFAULT_PARAMS} from '../config/defaults.ts';
import {
  regionParameterErrors,
  resolveRoiParams,
} from '../analyzer/common/parameters.ts';
import {normalizeRegions} from '../analyzer/common/regions.ts';
import {gpuHeadline, gpuShortLabel} from '../analyzer/common/gpu-diagnostics.ts';
import {
  allocateIslandLanes,
  DynamicShardScheduler,
} from '../analyzer/session/scheduler.ts';
import {pixelDiffThreshold} from '../components/analysis/motion/measure.ts';
import {
  analyzeRoiIllumination,
  shouldEnhanceLowLight,
} from '../components/analysis/motion/lowlight.ts';
import {filterMovingTargets, localContrast} from '../components/analysis/motion/stability.ts';
import {detectNightLightVehicles} from '../components/analysis/motion/night-vehicle.ts';
import {hungarianAssign, trackRoiEvents} from '../components/analysis/motion/tracker.ts';
import {EvidenceLog} from '../components/results/evidence.ts';
import {buildExportCsvText, mergeSpans} from '../components/results/events.ts';
import {
  matchImportedEvents,
  parseImportedCsvText,
  parseImportedJsonText,
} from '../components/results/import.ts';
import type {
  GpuAdapterOption,
  MotionEvent,
  Recording,
  Region,
  RoiFrameObservation,
  Snapshot,
  Target,
} from '../components/contracts/types';

const baseRoi: Region = {
  id: 'roi-1',
  number: 1,
  name: '车道',
  enabled: true,
  x: 0,
  y: 0,
  w: 1,
  h: 1,
};

test('ByteTrack prevents duplicate alerts on flicker/pause while separating simultaneous & consecutive same-type objects', () => {
  const eff = resolveRoiParams(baseRoi, {...DEFAULT_PARAMS, minimum: 0.5});

  // 1) Single target with 1.4s dropout flicker -> ONE event
  const flickerTargets: Target[] = [
    {x: 0.1, y: 0.3, w: 0.15, h: 0.15, label: 'car', confidence: 0.85, time: 1.0},
    {x: 0.15, y: 0.3, w: 0.15, h: 0.15, label: 'car', confidence: 0.88, time: 1.5},
    {x: 0.2, y: 0.3, w: 0.15, h: 0.15, label: 'car', confidence: 0.82, time: 2.0},
    // 1.4s dropout (t=2.5, 3.0 missing)
    {x: 0.28, y: 0.3, w: 0.15, h: 0.15, label: 'car', confidence: 0.86, time: 3.4},
    {x: 0.34, y: 0.3, w: 0.15, h: 0.15, label: 'car', confidence: 0.89, time: 4.0},
  ];
  const flickerEvents = trackRoiEvents({
    fileId: 'f1',
    fileName: 'clip.mp4',
    taskId: 't1',
    roi: baseRoi,
    params: eff,
    conditional: false,
    targets: flickerTargets,
  });
  assert.equal(flickerEvents.length, 1);
  assert.equal(flickerEvents[0].start, 1.0);
  assert.equal(flickerEvents[0].end, 4.0);
  assert.equal(flickerEvents[0].targets.length, 5);

  // 2) Two simultaneous cars in the same ROI -> TWO independent events with distinct trackIds
  const simTargets: Target[] = [];
  for (let i = 0; i < 6; i++) {
    const t = i * 0.5;
    simTargets.push({x: 0.08 + i * 0.05, y: 0.15, w: 0.14, h: 0.12, label: 'car', confidence: 0.9, time: t});
    simTargets.push({x: 0.08 + i * 0.05, y: 0.65, w: 0.14, h: 0.12, label: 'car', confidence: 0.88, time: t});
  }
  const simEvents = trackRoiEvents({
    fileId: 'f1',
    fileName: 'clip.mp4',
    taskId: 't1',
    roi: baseRoi,
    params: eff,
    conditional: false,
    targets: simTargets,
  });
  assert.equal(simEvents.length, 2);
  assert.notEqual(simEvents[0].trackId, simEvents[1].trackId);
  assert.equal(simEvents[0].targets.length, 6);
  assert.equal(simEvents[1].targets.length, 6);

  // 3) Two consecutive same-type cars passing left->right with empty gap -> TWO independent events
  const consTargets: Target[] = [];
  for (let i = 0; i < 5; i++) {
    consTargets.push({x: 0.1 + i * 0.15, y: 0.4, w: 0.15, h: 0.15, label: 'car', confidence: 0.9, time: 1.0 + i * 0.5});
  }
  for (let i = 0; i < 5; i++) {
    consTargets.push({x: 0.1 + i * 0.15, y: 0.4, w: 0.15, h: 0.15, label: 'car', confidence: 0.87, time: 5.0 + i * 0.5});
  }
  const consObs: RoiFrameObservation[] = [];
  for (let n = 0; n <= 16; n++) {
    const time = n * 0.5;
    const quiet = time >= 3.5 && time <= 4.5;
    consObs.push({
      n,
      time,
      meanLuma: 120,
      p25Luma: 90,
      darkRatio: 0.1,
      brightRatio: 0.05,
      whiteBrightRatio: 0.02,
      meanSat: 0.1,
      quadLuma: [120, 120, 120, 120],
      rawMotionRatio: quiet ? 0.001 : 0.06,
      darkFgRatio: 0,
    });
  }
  const consEvents = trackRoiEvents({
    fileId: 'f1',
    fileName: 'clip.mp4',
    taskId: 't1',
    roi: baseRoi,
    params: eff,
    conditional: false,
    targets: consTargets,
    observations: consObs,
  });
  assert.equal(consEvents.length, 2);
  assert.equal(consEvents[0].start, 1.0);
  assert.equal(consEvents[0].end, 3.0);
  assert.equal(consEvents[1].start, 5.0);
  assert.equal(consEvents[1].end, 7.0);

  // 4) Exact Hungarian assignment verification
  const pairs = hungarianAssign(
    [
      [0.9, 0.1, 0.8],
      [0.2, 0.85, 0.7],
      [0.7, 0.9, 0.15],
    ],
    0.5,
  );
  assert.deepEqual(pairs, [
    [0, 1],
    [1, 0],
    [2, 2],
  ]);
});

test('Nighttime headlight illumination + motion/re-dim FSM recognizes vehicles and rejects neon/steady lights', () => {
  const mkObs = (
    n: number,
    time: number,
    meanLuma: number,
    extra: Partial<RoiFrameObservation> = {},
  ): RoiFrameObservation => ({
    n,
    time,
    meanLuma,
    p25Luma: Math.max(0, meanLuma - 20),
    darkRatio: meanLuma < 80 ? 0.45 : 0.08,
    brightRatio: meanLuma > 120 ? 0.15 : 0.02,
    whiteBrightRatio: meanLuma > 100 ? 0.12 : 0.01,
    meanSat: 0.18,
    quadLuma: [meanLuma, meanLuma, meanLuma, meanLuma],
    rawMotionRatio: 0.004,
    darkFgRatio: 0,
    ...extra,
  });

  // Path A: dark ambient -> headlight beam illuminates -> dark vehicle body passes -> re-dims
  const pathA: RoiFrameObservation[] = [
    mkObs(0, 0.0, 62),
    mkObs(1, 0.5, 63),
    mkObs(2, 1.0, 108, {quadLuma: [128, 122, 92, 90], whiteBrightRatio: 0.14}),
    mkObs(3, 1.5, 118, {quadLuma: [104, 134, 110, 124], whiteBrightRatio: 0.16, rawMotionRatio: 0.04}),
    mkObs(4, 2.0, 48, {darkRatio: 0.68, darkFgRatio: 0.28, rawMotionRatio: 0.08, blobs: [{x: 0.2, y: 0.3, w: 0.35, h: 0.25}]}),
    mkObs(5, 2.5, 58, {darkRatio: 0.45, darkFgRatio: 0.18, rawMotionRatio: 0.05}),
    mkObs(6, 3.0, 63, {whiteBrightRatio: 0.01}),
    mkObs(7, 3.5, 63, {whiteBrightRatio: 0.01}),
  ];
  const roiRedCar: Region = {
    ...baseRoi,
    targetTypes: ['group:机动车'],
    targetColors: ['红'],
  };
  const effHigh = resolveRoiParams(roiRedCar, {...DEFAULT_PARAMS, recallMode: 'high_recall', nightEnhance: 'auto'});
  const resHigh = detectNightLightVehicles({
    observations: pathA,
    existingTargets: [],
    roi: roiRedCar,
    params: effHigh,
  });
  assert.equal(resHigh.episodes.length, 1);
  assert.equal(resHigh.episodes[0].sawMotion, true);
  assert.equal(resHigh.targets[0].source, 'night-light-motion');
  assert.equal(resHigh.targets[0].colorUncertain, true);

  // New analysis of a legacy balanced draft uses the unified high-recall policy.
  const effBalanced = resolveRoiParams(roiRedCar, {...DEFAULT_PARAMS, recallMode: 'balanced', nightEnhance: 'auto'});
  const resBalanced = detectNightLightVehicles({
    observations: pathA,
    existingTargets: [],
    roi: roiRedCar,
    params: effBalanced,
  });
  assert.deepEqual(resBalanced, resHigh);

  // Path B: illumination followed by re-dimming even without visible motion blob -> confirms vehicle
  const pathB: RoiFrameObservation[] = [
    mkObs(0, 0.0, 58),
    mkObs(1, 0.5, 58),
    mkObs(2, 1.0, 92, {quadLuma: [115, 96, 80, 77], whiteBrightRatio: 0.11}),
    mkObs(3, 1.5, 98, {quadLuma: [84, 118, 92, 98], whiteBrightRatio: 0.13}),
    mkObs(4, 2.0, 60, {whiteBrightRatio: 0.01}),
    mkObs(5, 2.5, 59, {whiteBrightRatio: 0.01}),
  ];
  const resB = detectNightLightVehicles({
    observations: pathB,
    existingTargets: [],
    roi: baseRoi,
    params: resolveRoiParams(baseRoi, DEFAULT_PARAMS),
  });
  assert.equal(resB.episodes.length, 1);
  assert.equal(resB.episodes[0].sawRedim, true);

  // Saturated neon synthetic color flash (like color_movie) MUST be rejected!
  const neon: RoiFrameObservation[] = [
    mkObs(0, 0.0, 45, {meanSat: 0.98, whiteBrightRatio: 0}),
    mkObs(1, 0.5, 110, {meanSat: 0.98, whiteBrightRatio: 0}),
    mkObs(2, 1.0, 45, {meanSat: 0.98, whiteBrightRatio: 0}),
  ];
  const resNeon = detectNightLightVehicles({
    observations: neon,
    existingTargets: [],
    roi: baseRoi,
    params: resolveRoiParams(baseRoi, DEFAULT_PARAMS),
  });
  assert.equal(resNeon.episodes.length, 0);

  // Permanent streetlight switch-on (>25s steady, no motion) MUST be rejected!
  const steady: RoiFrameObservation[] = [mkObs(0, 0, 55), mkObs(1, 1, 55)];
  for (let s = 2; s <= 30; s++) steady.push(mkObs(s, s, 115, {whiteBrightRatio: 0.14}));
  const resSteady = detectNightLightVehicles({
    observations: steady,
    existingTargets: [],
    roi: baseRoi,
    params: resolveRoiParams(baseRoi, DEFAULT_PARAMS),
  });
  assert.equal(resSteady.episodes.length, 0);
});

test('Dark-adaptive pixel threshold & low-light enhancement rescue dark/black moving objects', () => {
  const base = 26;
  assert.equal(pixelDiffThreshold(base, 140, 145, true), base);
  assert.ok(pixelDiffThreshold(base, 40, 46, true) < base);
  assert.equal(pixelDiffThreshold(base, 40, 46, false), base);

  // Low-light illumination analysis & enhancement decision
  const w = 32, h = 32;
  const darkRgba = new Uint8ClampedArray(w * h * 4);
  const darkLuma = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    darkRgba[i * 4] = 32;
    darkRgba[i * 4 + 1] = 34;
    darkRgba[i * 4 + 2] = 36;
    darkRgba[i * 4 + 3] = 255;
    darkLuma[i] = 33;
  }
  const stats = analyzeRoiIllumination(darkRgba, darkLuma, w, h, baseRoi);
  assert.ok(stats.meanLuma < 40 && stats.darkRatio > 0.9);
  assert.equal(shouldEnhanceLowLight(stats, 'auto').enhance, true);
  assert.equal(shouldEnhanceLowLight(stats, 'off').enhance, false);

  // Dark-object rescue in filterMovingTargets (low-contrast black vehicle moving across dark road)
  const prevLuma = new Uint8Array(w * h).fill(48);
  const refLuma = new Uint8Array(w * h).fill(48);
  const curLuma = new Uint8Array(w * h).fill(48);
  const darkFgMask = new Uint8Array(w * h);
  const rawMask = new Uint8Array(w * h);
  for (let y = 8; y < 24; y++) {
    for (let x = 8; x < 24; x++) {
      curLuma[y * w + x] = 20 + ((x + y) % 5);
      darkFgMask[y * w + x] = 1;
      if (x < 12) rawMask[y * w + x] = 1;
    }
  }
  const kept = filterMovingTargets({
    hits: [{x: 0.25, y: 0.25, w: 0.5, h: 0.5, label: 'car', confidence: 0.7}],
    matchFn: () => true,
    roi: baseRoi,
    width: w,
    height: h,
    rawMask,
    curLuma,
    prevLuma,
    refLuma,
    curNorm: localContrast(curLuma, w, h, 4, true),
    prevNorm: localContrast(prevLuma, w, h, 4, true),
    refNorm: localContrast(refLuma, w, h, 4, true),
    sensitivity: 55,
    conditional: true,
    darkFgMask,
    darkAdaptive: true,
    recallMode: 'high_recall',
  });
  assert.equal(kept.length, 1);
});

test('Per-ROI independent parameters validate, normalize, and apply heterogeneous thresholds', () => {
  const r1: Region = {
    id: 'r1',
    number: 1,
    name: '短确认框',
    enabled: true,
    x: 0,
    y: 0,
    w: 0.4,
    h: 0.4,
    params: {minimum: 0.2, sensitivity: 80, minChangedPixelPercent: 17},
  };
  const r2: Region = {
    id: 'r2',
    number: 2,
    name: '长确认框',
    enabled: true,
    x: 0.5,
    y: 0.5,
    w: 0.4,
    h: 0.4,
    params: {minimum: 3.0, sensitivity: 30},
  };
  const normalized = normalizeRegions([r1, r2]);
  assert.equal(normalized[0].params?.minimum, 0.2);
  assert.equal(normalized[1].params?.minimum, 3.0);
  assert.equal(normalized[0].params?.minChangedPixelPercent, 17);
  assert.equal(resolveRoiParams(r2, DEFAULT_PARAMS).minChangedPixelPercent, 1);

  const badErr = regionParameterErrors({
    params: {detectionMode: 'micro_jitter', jitterThresholdPx: 5, impactThresholdPx: 2, haloMarginRatio: 5, minChangedPixelPercent: 1.55},
  });
  assert.ok(badErr.impactThresholdPx && badErr.haloMarginRatio);
  assert.ok(badErr.minChangedPixelPercent);
  const invalid = normalizeRegions([{...r1, params: {...r1.params, minChangedPixelPercent: 101}}]);
  assert.equal(invalid[0].params?.minChangedPixelPercent, undefined);

  // Same 1.0s motion in both ROIs: R1 (min=0.2s) triggers, R2 (min=3.0s) is filtered out!
  const log = new EvidenceLog('t-het', [r1, r2], Infinity, {params: {...DEFAULT_PARAMS, minimum: 1.0}});
  log.open('s0', 'f1', 'vid.mp4', 0, 5);
  let seq = 0;
  for (let n = 0; n < 3; n++) {
    log.apply({
      taskId: 't-het',
      shardId: 's0',
      sequence: ++seq,
      type: 'motion',
      n,
      time: n * 0.5,
      positive: ['r1', 'r2'],
      backend: 'CPU',
    });
  }
  const out = log.finish(1.0, false, new Map([['f1', 3]]));
  assert.deepEqual(
    out.map((e) => e.roiId),
    ['r1'],
  );
});

test('JSON & CSV export/import round-trip safely and reactively match/grey-out missing videos', () => {
  const snap: Snapshot = {
    id: 'snap-1',
    created: '2026-12-10T00:00:00.000Z',
    files: ['f-a', 'f-b'],
    inputs: [
      {id: 'f-a', name: 'camA.mp4', bytes: 123456, relativePath: 'dir/camA.mp4', camera: 'camA'},
      {id: 'f-b', name: 'camB.mp4', bytes: 654321, relativePath: 'dir/camB.mp4', camera: 'camB'},
    ],
    regions: [baseRoi],
    params: DEFAULT_PARAMS,
    model: {
      id: 'nanodet',
      name: 'NanoDet-Plus 416 INT8',
      profile: 'nanodet',
      size: 416,
      labels: ['person', 'car'],
      digest: 'abc123',
      source: 'builtin',
      license: 'Apache-2.0',
    },
    mode: 'auto',
  };
  const evs: MotionEvent[] = [
    {
      id: 'ev-1',
      fileId: 'f-a',
      fileName: 'camA.mp4',
      roiId: 'roi-1',
      roiName: '车道',
      number: 1,
      start: 2.5,
      end: 5.0,
      targets: [{x: 0.1, y: 0.2, w: 0.3, h: 0.2, label: 'car', confidence: 0.91, time: 3.0, trackId: 'f-a:roi-1:t1', source: 'night-light-motion', colorUncertain: true}],
      trackId: 'f-a:roi-1:t1',
      inferenceSource: 'night-light-motion',
      evidenceReasons: ['headlight_illumination', 'object_motion'],
      fileBytes: 123456,
      relativePath: 'dir/camA.mp4',
    },
    {
      id: 'ev-2',
      fileId: 'f-b',
      fileName: 'camB.mp4',
      roiId: 'roi-1',
      roiName: '车道',
      number: 1,
      start: 8.0,
      end: 9.2,
      targets: [{x: 0.4, y: 0.4, w: 0.1, h: 0.1, label: 'impact', confidence: 0.95, time: 8.4, source: 'pixel-impact'}],
      trackId: 'f-b:roi-1:j1',
      inferenceSource: 'pixel-impact',
      jitterMetrics: {kind: 'impact', peakShiftPx: 4.2, residualShiftPx: 2.1, oscillationCount: 3, haloGuarded: true, contactDetected: true},
      fileBytes: 654321,
    },
  ];

  // JSON round-trip (with valid thumbnail + unsafe SVG thumbnail rejected silently)
  const jsonText = JSON.stringify({
    schema: 3,
    scope: 'all',
    status: 'done',
    partial: false,
    errors: {},
    snapshot: snap,
    events: [
      {...evs[0], thumbnail: 'data:image/jpeg;base64,/9j/4AAQSkZJRg=='},
      {...evs[1], thumbnail: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='},
    ],
  });
  const parsedJson = parseImportedJsonText(jsonText, 'report.json');
  assert.equal(parsedJson.events.length, 2);
  assert.ok(parsedJson.events[0].thumbnail instanceof Blob);
  assert.equal(parsedJson.events[1].thumbnail, undefined); // unsafe SVG dropped
  assert.equal(parsedJson.events[1].jitterMetrics?.peakShiftPx, 4.2);
  assert.equal(parsedJson.restorableRegions.length, 1);

  // CSV round-trip via d3-dsv
  const csvText = buildExportCsvText(evs, snap, {status: 'done', partial: false});
  const parsedCsv = parseImportedCsvText(csvText, 'report.csv');
  assert.equal(parsedCsv.events.length, 2);
  assert.equal(parsedCsv.events[0].inferenceSource, 'night-light-motion');
  assert.equal(parsedCsv.events[1].jitterMetrics?.residualShiftPx, 2.1);

  // Reactive video matching: 0 videos -> all missing; load camA -> camA matched & remapped, camB still greyed; remove -> all missing again
  const m0 = matchImportedEvents(parsedJson.events, parsedJson.snapshot, []);
  assert.equal(m0.matchedEventCount, 0);
  assert.equal(m0.missingEventCount, 2);
  assert.equal(m0.linkedEvents.length, 0);

  const liveRecA: Recording = {
    id: 'new-runtime-id-A',
    file: new File([new Uint8Array(123456)], 'camA.mp4'),
    relativePath: 'dir/camA.mp4',
    progress: 1,
  };
  const m1 = matchImportedEvents(parsedJson.events, parsedJson.snapshot, [liveRecA]);
  assert.equal(m1.matchedEventCount, 1);
  assert.equal(m1.missingEventCount, 1);
  assert.equal(m1.byEventId.get('ev-1')?.matched, true);
  assert.equal(m1.byEventId.get('ev-2')?.matched, false);
  assert.equal(m1.linkedEvents[0].fileId, 'new-runtime-id-A');
});

test('Multi-GPU isolated island allocation, anti-straggler ETC tail-cutoff, and CPU device affinity diagnostics', () => {
  const fastGpu: GpuAdapterOption = {
    id: 'nvidia-rtx',
    label: 'NVIDIA RTX',
    vendor: 'nvidia',
    software: false,
    requestOptions: {powerPreference: 'high-performance'},
    tier: 'high-performance',
    hasF16: true,
    score: 100,
    rank: 0,
  };
  const midGpu: GpuAdapterOption = {
    id: 'intel-igpu',
    label: 'Intel Graphics',
    vendor: 'intel',
    software: false,
    requestOptions: {powerPreference: 'low-power'},
    tier: 'low-power',
    hasF16: false,
    score: 25,
    rank: 1,
  };
  const tinyGpu: GpuAdapterOption = {
    ...midGpu,
    id: 'tiny-igpu',
    score: 5, // 5% of fastGpu -> should be dropped!
  };

  // Proportional Hamilton apportionment: 100:25 across 5 lanes -> 4:1
  assert.equal(allocateIslandLanes([fastGpu, midGpu], 5).length, 1);
  const plan = allocateIslandLanes([fastGpu, midGpu], 5, 4);
  assert.equal(plan.length, 2);
  assert.equal(plan[0].lanes, 4);
  assert.equal(plan[1].lanes, 1);

  // GPU below half speed dropped completely so it cannot straggle
  const planDrop = allocateIslandLanes([fastGpu, tinyGpu], 4);
  assert.equal(planDrop.length, 1);
  assert.equal(planDrop[0].gpuId, 'nvidia-rtx');
  assert.equal(planDrop[0].lanes, 4);

  // Simulate heterogeneous 2-GPU batch (fast=12x realtime, slow=1.5x realtime) and verify ETC tail-cutoff!
  const fakeRec: Recording = {
    id: 'long-vid',
    file: new File([new Uint8Array(1024)], 'long.mp4'),
    info: {
      kind: 2,
      container: 'MP4/MOV',
      offset: 0,
      codec: 'h264',
      audio: '',
      audioOffset: null,
      width: 1280,
      height: 720,
      fps: 10,
      duration: 600,
      origin: 0,
      timeBase: 0.001,
      wall: null,
    },
    progress: 1,
  };
  const sched = new DynamicShardScheduler({
    files: [{r: fakeRec, schedule: Float64Array.from({length: 600}, (_, i) => i)}],
    interval: 1,
    islands: plan,
    prioritySpeedRatio: 4,
    totalLanes: 5,
  });

  // Warm up live measured speeds: fast island runs 12x realtime, slow island runs 1.5x realtime
  let now = 0;
  let fastTotalSec = 0;
  let slowTotalSec = 0;
  for (let round = 0; round < 40; round++) {
    const jf = sched.nextChunk(0, now);
    if (jf) {
      const sec = jf.end - jf.begin;
      fastTotalSec += sec;
      sched.completeChunk(0, jf, sec / 12);
    }
    const js = sched.nextChunk(1, now);
    if (js) {
      const sec = js.end - js.begin;
      slowTotalSec += sec;
      sched.completeChunk(1, js, sec / 1.5);
    }
    now += 2000;
    if (!jf && !js) break;
  }
  const stats = sched.stats();
  assert.equal(sched.remainingVideoSeconds(), 0);
  assert.ok(fastTotalSec > slowTotalSec * 3, `fast=${fastTotalSec} should do bulk vs slow=${slowTotalSec}`);
  assert.ok(stats[1].tailCutoffs >= 1, 'slow GPU must trigger ETC tail-cutoff before straggling');

  // CPU device affinity diagnostic strings in both locales
  assert.ok(gpuShortLabel({code: 'device_affinity_cpu'}, 'zh-CN').includes('CPU'));
  assert.ok(gpuShortLabel({code: 'device_affinity_cpu'}, 'en-US').includes('CPU'));
  assert.ok(gpuHeadline({code: 'device_affinity_cpu'}, 'zh-CN').length > 0);
  assert.ok(gpuHeadline({code: 'device_affinity_cpu'}, 'en-US').length > 0);
});
