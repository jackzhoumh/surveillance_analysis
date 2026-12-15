import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {DEFAULT_PARAMS, defaultConcurrency, defaultParams} from '../config/defaults.ts';
import {defaults, preferences} from '../components/settings/preferences.ts';
import {sampleTimes} from '../media/indexing/samples.ts';
import {parameterErrors} from '../analyzer/common/parameters.ts';
import {
  aggregateTelemetry,
  allocate,
  estimateModelResources,
  formatModelEstimateTooltip,
  MIB,
} from '../analyzer/common/resources.ts';
import {MESSAGES} from '../analyzer/common/i18n.ts';
import {MODEL_DESCRIPTIONS} from '../analyzer/common/model-metadata.ts';
import {category} from '../components/analysis/detection/adapters/categories.ts';
import {
  f16ToF32,
  f32ToF16,
  parseDetections,
} from '../components/analysis/detection/adapters/detectors.ts';
import {
  groupCatalogModels,
  pickVariantForSort,
  sortModelGroups,
} from '../components/model_store/catalog-sort.ts';
import {
  buildCatalogSizeIndex,
  estimateCardCapacity,
  pickNextCandidate,
  visiblePriorityKeys,
} from '../components/model_store/priority.ts';
import {recommendationPages} from '../components/model_store/directory.ts';
import type {
  ModelQuantization,
  ModelSpec,
  Profile,
  Recording,
} from '../components/contracts/types.ts';

const COCO80 =
  'person,bicycle,car,motorcycle,airplane,bus,train,truck,boat,traffic light,fire hydrant,stop sign,parking meter,bench,bird,cat,dog,horse,sheep,cow,elephant,bear,zebra,giraffe,backpack,umbrella,handbag,tie,suitcase,frisbee,skis,snowboard,sports ball,kite,baseball bat,baseball glove,skateboard,surfboard,tennis racket,bottle,wine glass,cup,fork,knife,spoon,bowl,banana,apple,sandwich,orange,broccoli,carrot,hot dog,pizza,donut,cake,chair,couch,potted plant,bed,dining table,toilet,tv,laptop,mouse,remote,keyboard,cell phone,microwave,oven,toaster,sink,refrigerator,book,clock,vase,scissors,teddy bear,hair drier,toothbrush'.split(
    ',',
  );
const COCO91 = [
  '',
  'person',
  'bicycle',
  'car',
  'motorcycle',
  'airplane',
  'bus',
  'train',
  'truck',
  'boat',
  'traffic light',
  'fire hydrant',
  '',
  'stop sign',
  'parking meter',
  'bench',
  'bird',
  'cat',
  'dog',
  'horse',
  'sheep',
  'cow',
  'elephant',
  'bear',
  'zebra',
  'giraffe',
  '',
  'backpack',
  'umbrella',
  '',
  '',
  'handbag',
  'tie',
  'suitcase',
  'frisbee',
  'skis',
  'snowboard',
  'sports ball',
  'kite',
  'baseball bat',
  'baseball glove',
  'skateboard',
  'surfboard',
  'tennis racket',
  'bottle',
  '',
  'wine glass',
  'cup',
  'fork',
  'knife',
  'spoon',
  'bowl',
  'banana',
  'apple',
  'sandwich',
  'orange',
  'broccoli',
  'carrot',
  'hot dog',
  'pizza',
  'donut',
  'cake',
  'chair',
  'couch',
  'potted plant',
  'bed',
  '',
  'dining table',
  '',
  '',
  'toilet',
  '',
  'tv',
  'laptop',
  'mouse',
  'remote',
  'keyboard',
  'cell phone',
  'microwave',
  'oven',
  'toaster',
  'sink',
  'refrigerator',
  '',
  'book',
  'clock',
  'vase',
  'scissors',
  'teddy bear',
  'hair drier',
  'toothbrush',
];

const CATALOG: ModelSpec[] = (
  JSON.parse(readFileSync('components/analysis/detection/models/catalog.json', 'utf8')) as Array<
    Omit<ModelSpec, 'labels' | 'byteLength' | 'profile' | 'quantization'> & {
      bytes: number;
      profile: string;
      quantization?: string;
    }
  >
).map(({bytes, profile, quantization, ...m}) => ({
  ...m,
  profile: profile as Profile,
  quantization: quantization as ModelQuantization | undefined,
  labels: m.labelSpace === 'coco91' ? COCO91 : COCO80,
  byteLength: bytes,
}));

test('preferences normalize language, step mode, jump step, and legacy theme migration', () => {
  assert.deepEqual(preferences(), defaults);
  assert.equal(preferences({light: true}).theme, 'day');
  assert.equal(preferences({light: false}).theme, 'night');
  assert.equal(preferences({lang: 'en-US'}).lang, 'en-US');
  assert.equal(preferences({lang: 'fr-FR'}).lang, 'zh-CN');
  assert.equal(preferences({stepMode: 'scaled'}).stepMode, 'scaled');
  assert.equal(preferences({stepMode: 'fixed'}).stepMode, 'fixed');
  assert.equal(preferences({stepMode: 'bad'}).stepMode, 'unscaled');
  assert.equal(preferences({jumpStep: 2.5}).jumpStep, 2.5);
  assert.equal(preferences({jumpStep: 0}).jumpStep, 1);
  assert.equal(preferences({jumpStep: -5}).jumpStep, 1);
  assert.equal(preferences({jumpStep: 9999}).jumpStep, 1);
});

test('default sampling interval uses native video frame interval cleanly across CFR and VFR', () => {
  assert.equal(DEFAULT_PARAMS.interval, 0);
  assert.equal(DEFAULT_PARAMS.minimum, 0.5);
  assert.equal(DEFAULT_PARAMS.maxCpuCores, 0);
  const vfr = Float64Array.from([0, 0.04, 0.04, 0.1, 0.233, 0.267, 0.4]);
  assert.deepEqual([...sampleTimes(vfr, 0.5, 0)], [0, 0.04, 0.1, 0.233, 0.267, 0.4]);
  assert.equal(Object.keys(parameterErrors({...DEFAULT_PARAMS, interval: 0})).length, 0);
  assert.equal(Object.keys(parameterErrors({...DEFAULT_PARAMS, interval: 0.016})).length, 0);
  assert.ok(parameterErrors({...DEFAULT_PARAMS, interval: -0.1}).interval);
  assert.ok(parameterErrors({...DEFAULT_PARAMS, interval: 4000}).interval);
  assert.ok(parameterErrors({...DEFAULT_PARAMS, interval: NaN}, undefined, 'en-US').interval);

  const files = [
    {
      info: {width: 640, height: 360, duration: 8, fps: 10},
      keys: [{time: 0, pos: 0}],
      times: Float64Array.from({length: 80}, (_, i) => i * 0.1),
    },
  ] as Recording[];
  const model = {size: 416, byteLength: 1031424} as ModelSpec;
  const res = allocate(files, model, {...defaultParams(8), interval: 0}, {cpuCores: 8});
  assert.equal(res.cpuLimit, 5);
  assert.ok(res.lanes > 0 && res.lanes <= res.cpuLimit);
  assert.ok(Number.isFinite(res.reserved) && res.reserved > 0);
});

test('model resource estimates cover CPU, RAM, GPU, VRAM for all catalog models and WebGPU fallbacks', () => {
  assert.equal(CATALOG.length, 60);
  const groups = groupCatalogModels(CATALOG, CATALOG[0].id);
  assert.equal(groups.length, 30);
  for (const m of CATALOG) {
    const est = estimateModelResources(m);
    assert.ok(est.ramMinMiB > 0 && est.ramMaxMiB > est.ramMinMiB, m.id);
    assert.ok(est.vramMinMiB >= 0 && est.vramMaxMiB >= est.vramMinMiB, m.id);
    if (m.webgpuSupported === false) {
      assert.equal(est.webgpuSupported, false, m.id);
      assert.equal(est.gpuLevel, 'fallback', m.id);
      assert.equal(est.vramMinMiB, 0, m.id);
    } else {
      assert.equal(est.webgpuSupported, true, m.id);
      assert.ok(est.vramMinMiB > 0, m.id);
    }
    const zhTip = formatModelEstimateTooltip(m.name, est, 'zh-CN');
    const enTip = formatModelEstimateTooltip(m.name, est, 'en-US');
    assert.match(zhTip, /CPU.*内存.*GPU.*显存/s);
    assert.match(enTip, /CPU.*RAM.*GPU.*VRAM/s);
    // Hard surveillance domain gate: every recommended model must cover pedestrian, motor, non-motor & animal.
    const mapped = new Set(m.labels.filter(Boolean).map(category));
    for (const required of ['行人', '机动车', '非机动车', '动物']) {
      assert.ok(mapped.has(required), `${m.id} missing category ${required}`);
    }
  }
  const small = estimateModelResources(CATALOG.find((m) => m.id === 'yolov10n')!);
  const large = estimateModelResources(CATALOG.find((m) => m.id === 'yolov10x')!);
  assert.ok(large.ramMinMiB > small.ramMinMiB && large.vramMinMiB > small.vramMinMiB);
});

test('model grouping merges quantizations, separates versions, and supports all 5 sort modes', () => {
  const groups = groupCatalogModels(CATALOG, CATALOG[0].id);
  assert.equal(groups.length, 30);
  // Same model different quantizations merged; distinct versions kept separate.
  const nanodet = groups.find((g) => g.group === 'nanodet-plus-416')!;
  assert.deepEqual(
    nanodet.variants.map((v) => v.quantization),
    ['int8', 'fp32'],
  );
  assert.ok(groups.some((g) => g.group === 'yolo26n'));
  assert.ok(groups.some((g) => g.group === 'yolo26s'));
  assert.ok(groups.some((g) => g.group === 'yolo26x'));

  // 1. Accuracy sort (mAP descending)
  const byAcc = sortModelGroups(groups, 'accuracy');
  assert.equal(byAcc[0].group, 'dfine-x');
  assert.equal(byAcc[1].group, 'yolo26x');
  for (let i = 1; i < byAcc.length; i++) {
    assert.ok(byAcc[i - 1].map50_95 >= byAcc[i].map50_95, `accuracy order at ${i}`);
  }
  assert.equal(pickVariantForSort(byAcc[0], 'accuracy').quantization, 'fp16');

  // 2. Size sort (smallest byteLength ascending)
  const bySize = sortModelGroups(groups, 'size');
  assert.equal(bySize[0].group, 'nanodet-plus-416');
  assert.equal(pickVariantForSort(bySize[0], 'size').id, 'nanodet-int8');
  assert.equal(bySize[1].group, 'yolov10n');
  assert.equal(pickVariantForSort(bySize[1], 'size').id, 'yolov10n-int8');
  for (let i = 1; i < bySize.length; i++) {
    const prev = pickVariantForSort(bySize[i - 1], 'size').byteLength!;
    const curr = pickVariantForSort(bySize[i], 'size').byteLength!;
    assert.ok(prev <= curr, `size order at ${i}`);
  }

  // 3. CPU fastest sort (INT8-first & lowest CPU latency)
  const byCpu = sortModelGroups(groups, 'cpu_fast');
  assert.equal(byCpu[0].group, 'nanodet-plus-416');
  assert.equal(byCpu[1].group, 'yolov10n');
  assert.equal(pickVariantForSort(byCpu[1], 'cpu_fast').id, 'yolov10n-int8');
  for (let i = 1; i < byCpu.length; i++) {
    const prev = pickVariantForSort(byCpu[i - 1], 'cpu_fast').cpuLatencyMs!;
    const curr = pickVariantForSort(byCpu[i], 'cpu_fast').cpuLatencyMs!;
    assert.ok(prev <= curr, `cpu order at ${i}`);
  }

  // 4. GPU fastest sort (WebGPU-accelerated models strictly ahead of CPU fallback)
  const byGpu = sortModelGroups(groups, 'gpu_fast');
  assert.equal(byGpu[0].group, 'nanodet-plus-416');
  assert.equal(byGpu[1].group, 'yolo11n');
  // Equal GPU latency: FP32 wins because FP16 shaders need the optional shader-f16 adapter feature.
  assert.equal(pickVariantForSort(byGpu[1], 'gpu_fast').quantization, 'fp32');
  assert.ok(
    CATALOG.filter((m) => m.group?.startsWith('yolo26')).every((m) => m.quantization !== 'int8'),
    'YOLO26 dynamic INT8 collapses vehicle recall and must not be recommended',
  );
  let seenFallback = false;
  for (const g of byGpu) {
    const v = pickVariantForSort(g, 'gpu_fast');
    if (v.webgpuSupported === false) seenFallback = true;
    else assert.equal(seenFallback, false, `WebGPU model ${g.group} appeared after fallback`);
  }
  assert.equal(seenFallback, true);
});

test('FP16 conversion, COCO-91 empty slot skipping, and traffic category aliases work accurately', () => {
  const sample = Float32Array.from([0, -0, 1, -1, 0.5, 0.003921569, 65504, -42.25]);
  const round = f16ToF32(f32ToF16(sample));
  for (let i = 0; i < sample.length; i++) {
    assert.ok(Math.abs(round[i] - sample[i]) <= Math.max(1e-3, Math.abs(sample[i]) * 2e-3));
  }
  assert.equal(category('motorbike'), '机动车');
  assert.equal(category('SUV'), '机动车');
  assert.equal(category('scooter'), '非机动车');
  assert.equal(category('Tricycle'), '非机动车');
  assert.equal(category('pedestrian'), '行人');

  // Verify RF-DETR COCO-91 skips unused slot 0 and maps slot 1 (person) & slot 2 (bicycle) & slot 3 (car).
  const rfSpec = CATALOG.find((m) => m.id === 'rfdetr-nano-fp16')!;
  const logits = new Float32Array(3 * 91).fill(-10);
  logits[0 * 91 + 0] = 8; // unused background slot 0 -> must be ignored
  logits[1 * 91 + 1] = 4; // slot 1 -> person
  logits[2 * 91 + 2] = 3; // slot 2 -> bicycle
  const boxes = new Float32Array([0.5, 0.5, 0.4, 0.4, 0.5, 0.5, 0.4, 0.4, 0.25, 0.25, 0.2, 0.2]);
  const hits = parseDetections(
    {logits: {data: logits, dims: [1, 3, 91]}, pred_boxes: {data: boxes, dims: [1, 3, 4]}},
    rfSpec,
    0.5,
    {left: 0, top: 0, w: rfSpec.size, h: rfSpec.size},
  );
  assert.deepEqual(
    hits.map((h) => h.label),
    ['person', 'bicycle'],
  );
});

test('live telemetry aggregates CPU, RAM, GPU, VRAM, retains peaks and zeroes live usage on finish', () => {
  const running = aggregateTelemetry({
    windowMs: 500,
    cpuBusyMs: 1000,
    gpuBusyMs: 250,
    gpuSubmits: 20,
    activeThreads: 5,
    cpuCores: 8,
    uiReservedThreads: 1,
    activeGpuCount: 1,
    workerRamBytes: 180 * MIB,
    evidenceBytes: 4 * MIB,
    baseWeightBytes: 0,
    vramBytes: 120 * MIB,
    workerPeakVramBytes: 140 * MIB,
    gpuActive: true,
    jsHeapBytes: 50 * MIB,
    terminal: false,
    prevPeakCpu: 0,
    prevPeakGpu: 0,
    prevPeakRam: 0,
    prevPeakVram: 0,
  });
  assert.equal(running.cpuPercent, 25);
  assert.equal(running.gpuPercent, 50);
  assert.equal(running.gpuSubmitsPerSec, 40);
  assert.equal(running.uiReservedThreads, 1);
  assert.equal(running.ramBytes, 184 * MIB);
  assert.equal(running.vramBytes, 120 * MIB);
  assert.equal(running.peakVramBytes, 140 * MIB);

  const done = aggregateTelemetry({
    windowMs: 500,
    cpuBusyMs: 0,
    gpuBusyMs: 0,
    gpuSubmits: 0,
    activeThreads: 0,
    cpuCores: 8,
    workerRamBytes: 0,
    evidenceBytes: 4 * MIB,
    baseWeightBytes: 0,
    vramBytes: 0,
    workerPeakVramBytes: 140 * MIB,
    gpuActive: true,
    jsHeapBytes: 50 * MIB,
    terminal: true,
    prevPeakCpu: running.peakCpuPercent,
    prevPeakGpu: running.peakGpuPercent,
    prevPeakRam: running.peakRamBytes,
    prevPeakVram: running.peakVramBytes,
  });
  assert.equal(done.cpuPercent, 0);
  assert.equal(done.gpuPercent, 0);
  assert.equal(done.vramBytes, 0);
  assert.equal(done.peakCpuPercent, 25);
  assert.equal(done.peakGpuPercent, 50);
  assert.equal(done.peakRamBytes, 184 * MIB);
  assert.equal(done.peakVramBytes, 140 * MIB);
});

test('i18n message dictionaries and offline help catalogs maintain exact key parity', () => {
  assert.deepEqual(Object.keys(MESSAGES['zh-CN']).sort(), Object.keys(MESSAGES['en-US']).sort());
  assert.deepEqual(
    Object.keys(MESSAGES['zh-CN'].tips).sort(),
    Object.keys(MESSAGES['en-US'].tips).sort(),
  );
  const zhHelp = JSON.parse(readFileSync('docs/help/zh-CN.json', 'utf8'));
  const enHelp = JSON.parse(readFileSync('docs/help/en-US.json', 'utf8'));
  assert.deepEqual(Object.keys(zhHelp).sort(), Object.keys(enHelp).sort());
  const groups = groupCatalogModels(CATALOG, CATALOG[0].id)
    .map((g) => g.group)
    .sort();
  assert.deepEqual(Object.keys(MODEL_DESCRIPTIONS['zh-CN']).sort(), groups);
  assert.deepEqual(Object.keys(MODEL_DESCRIPTIONS['en-US']).sort(), groups);
});

test('visible-first model verification scheduler prioritizes on-screen cards, companions, and dropdown picks', () => {
  const index = buildCatalogSizeIndex(CATALOG);
  const nanodet = CATALOG.find((m) => m.id === 'nanodet-int8')!;
  const yolo26x = CATALOG.find((m) => m.id === 'yolo26x')!;
  assert.ok(index.onnxBySize.get(nanodet.byteLength!)?.some((m) => m.id === 'nanodet-int8'));
  assert.ok(index.onnxBySize.get(yolo26x.byteLength!)?.some((m) => m.id === 'yolo26x'));
  assert.equal(index.onnxBySize.get(12345), undefined);

  const groups = groupCatalogModels(CATALOG, CATALOG[0].id);
  const sorted = sortModelGroups(groups, 'recommended');
  const pages = recommendationPages(sorted, 4);
  const page0Keys = visiblePriorityKeys({
    sortedGroups: sorted,
    pages,
    page: 0,
    viewMode: 'cards',
    sortMode: 'recommended',
    activeId: 'nanodet-int8',
  });
  // Page 0 primary variants (nanodet-int8, yolo26x, dfine-x-fp16, yolov10x) must appear ahead of off-screen models.
  const idxYolo26x = page0Keys.indexOf('yolo26x');
  const idxDfineL = page0Keys.indexOf('dfine-l-fp16');
  assert.ok(idxYolo26x >= 0 && idxYolo26x < 8, `expected yolo26x in Tier 0, got ${idxYolo26x}`);
  assert.ok(idxDfineL > idxYolo26x, `expected off-screen dfine-l-fp16 after visible yolo26x`);

  // Alphabetical pending list puts dfine-l first, yet pickNextCandidate must pick visible yolo26x first!
  const pending = [
    {path: 'dfine-l-fp16.onnx', size: 63060000, candidateKeys: ['dfine-l-fp16']},
    {path: 'rfdetr-large-fp16.onnx', size: 245560000, candidateKeys: ['rfdetr-large-fp16']},
    {path: 'yolo26x.onnx', size: 223250000, candidateKeys: ['yolo26x']},
  ];
  assert.equal(pickNextCandidate(pending, page0Keys), 2);
  // Explicit dropdown selection preempts even visible cards.
  assert.equal(pickNextCandidate(pending, page0Keys, pending[1].path), 1);

  // Page switch dynamically reprioritizes newly visible models.
  const accSorted = sortModelGroups(groups, 'accuracy');
  const accPages = recommendationPages(accSorted, 4);
  const accKeys = visiblePriorityKeys({
    sortedGroups: accSorted,
    pages: accPages,
    page: 0,
    viewMode: 'cards',
    sortMode: 'accuracy',
  });
  assert.equal(pickNextCandidate(pending, accKeys), 2); // yolo26x is #2 in accuracy, ahead of #3 dfine-l!

  // Synchronous initial card capacity matches responsive bounds across mobile and desktop viewports.
  assert.equal(estimateCardCapacity(390, 660), 2);
  const desktopCap = estimateCardCapacity(1440, 900);
  assert.ok(desktopCap >= 4 && desktopCap <= 10, `desktopCap=${desktopCap}`);
});
