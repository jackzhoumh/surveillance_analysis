import {GpuFlow} from '../../components/analysis/motion/gpu-flow';
import {GpuContrast} from '../../components/analysis/motion/gpu-contrast';
import {GpuRoiGate} from '../../components/analysis/motion/gpu-roi-gate';
import {GpuMog2} from '../../components/analysis/motion/gpu-mog2';
import {grayReference} from './gray-reference';
import {WorkerPermit} from '../common/worker-permit';
import {
  hasConditions,
  movingBox,
  mainColors,
  matchesTargetWithOptions,
} from '../../components/analysis/motion/target-colors';
import workerpool from 'workerpool';
import {installAssets} from '../../base/assets';
import {FrameReader} from '../../media/playback/reader';
import {luminance, touchesMotion} from '../../components/analysis/motion/measure';
import {MotionComputer} from '../../components/analysis/motion/webgpu';
import {OpenCvMotion} from '../../components/analysis/motion/opencv-motion';
import {
  analyzeRoiIllumination,
  computeLookbackMask,
  enhanceCropRgbaFallback,
  extractMotionBlobs,
  shouldEnhanceLowLight,
} from '../../components/analysis/motion/lowlight';
import {weatherFit, weatherExplainsRoi} from '../../components/analysis/motion/weather';
import {JitterRun} from '../../components/analysis/motion/jitter-core/run';
import {
  filterMovingTargets,
  isPureIlluminationShift,
  localContrast,
  type MotionEvidence,
} from '../../components/analysis/motion/stability';
import {Engine, type InferenceOptions} from '../../components/analysis/detection/engine';
import type {
  DeviceDomain,
  GpuDiagnostic,
  ModelSpec,
  RoiFrameObservation,
  RuntimeTransition,
} from '../../components/contracts/types';
import {buildRuntimeTransition, sanitizeLogText} from '../../components/logging/warnings.ts';
import type {Hit} from '../../components/analysis/detection/adapters/detectors';
import {resolveRoiParams} from '../common/parameters';
import type {
  Checkpoint,
  CheckpointBatchMessage,
  Evidence,
  InferenceReady,
  LocalInferenceRequest,
  RuntimeEventMessage,
  Segment,
  TelemetryMessage,
} from '../common/protocol';

let localEngine: Engine | undefined;
let localEngineTaskId = '';

async function openLocalInference(taskId: string, model: ModelSpec, options: InferenceOptions) {
  // A task owns an immutable model and a pool. Shards reuse its prepared engine.
  const engineKey = taskId + '/' + (options.gpu ? (options.gpuAdapter?.id ?? 'gpu') : 'cpu');
  if (localEngine && localEngineTaskId !== engineKey) {
    await localEngine.close();
    localEngine = undefined;
  }
  if (!localEngine) {
    localEngine = await Engine.open(model, options);
    localEngineTaskId = engineKey;
  }
  return localEngine;
}

async function prepareInference(request: LocalInferenceRequest): Promise<InferenceReady> {
  installAssets(request.assets);
  const engine = await openLocalInference(request.taskId, request.model, request.options);
  return {
    backend: engine.backend,
    diagnostic: engine.diagnostic,
    initDurationMs: engine.initDurationMs,
    transitions: engine.consumeTransitions(),
    gpuAdapter: engine.gpuAdapter,
  };
}

function extractCropRgbaFromBuffer(
  src: Uint8ClampedArray,
  fullW: number,
  fullH: number,
  x: number,
  y: number,
  w: number,
  h: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  const rowBytes = w * 4;
  for (let j = 0; j < h; j++) {
    const sy = Math.min(fullH - 1, y + j);
    const srcOff = (sy * fullW + x) * 4;
    out.set(src.subarray(srcOff, srcOff + rowBytes), j * rowBytes);
  }
  return out;
}

async function analyze(job: Segment) {
  const {file, from, to, params, regions, port, control, resources} = job;
  const permit = new WorkerPermit(job.cpuPermit);
  const gpuPermit = new WorkerPermit(job.gpuPermit);
  const leadFrom = job.leadFrom ?? Math.max(0, from - 1);
  const maxTo = job.maxTo ?? to;
  const lookback = Math.max(1, job.lookback ?? 1);
  installAssets(job.assets);
  Object.assign(globalThis, {__deskCodecHeap: resources.codecHeap});

  const roiEff = new Map(regions.map((r) => [r.id, resolveRoiParams(r, params)]));
  const standardRegions = regions.filter((r) => roiEff.get(r.id)!.detectionMode === 'standard');
  const jitterRegions = regions.filter((r) => roiEff.get(r.id)!.detectionMode === 'micro_jitter');
  const hasJitterRois = jitterRegions.length > 0;
  const hasStandardRois = standardRegions.length > 0;

  let laneDomain: DeviceDomain =
    job.deviceDomain ?? (resources.gpu && hasStandardRois ? 'gpu' : 'cpu');

  let stopRequested = false,
    seq = 0,
    reader: FrameReader | undefined,
    motion: MotionComputer | undefined,
    jitter: JitterRun | undefined,
    cvMotion: OpenCvMotion | null = null,
    gpuMog: GpuMog2 | undefined,
    gpuFlow: GpuFlow | undefined,
    gpuContrast: GpuContrast | undefined,
    gpuGate: GpuRoiGate | undefined,
    localCpuBusyMs = 0,
    lastTelemetry = performance.now(),
    lastFlush = lastTelemetry,
    lastYield = lastTelemetry;
  const queue: Checkpoint[] = [];

  const flushQueue = () => {
    if (!queue.length) return;
    const items = queue.splice(0, queue.length);
    lastFlush = performance.now();
    try {
      control.postMessage({
        type: 'batch',
        taskId: job.taskId,
        shardId: job.shardId,
        items,
      } satisfies CheckpointBatchMessage);
    } catch {
      /* Port already closed on cancellation. */
    }
  };

  const append = (e: Evidence, immediate = false) => {
    if (stopRequested) return;
    queue.push({
      ...e,
      sequence: ++seq,
      taskId: job.taskId,
      shardId: job.shardId,
    } satisfies Checkpoint);
    if (
      immediate ||
      e.type === 'thumbnail' ||
      e.type === 'stopped' ||
      e.type === 'done' ||
      queue.length >= 48 ||
      performance.now() - lastFlush >= 120
    ) {
      flushQueue();
    }
  };

  // The ordinary ROI evidence of a mixed file uses the same commit boundary.
  // Coverage includes only the batches that reach this commit boundary.
  const waiting: {e: Extract<Evidence, {n: number}>; immediate: boolean}[] = [];
  const send = (e: Evidence, immediate = false) => {
    if (stopRequested) return;
    while (waiting.length && waiting[0].e.n <= (jitter?.committedThrough ?? Infinity)) {
      const item = waiting.shift()!;
      append(item.e, item.immediate);
    }
    if (jitter && 'n' in e && e.n > jitter.committedThrough) {
      waiting.push({e, immediate});
    } else append(e, immediate);
  };

  const yieldIfNeeded = async () => {
    const now = performance.now();
    const sliceMs = permit.pressure || resources.cpuCores <= 1 ? 6 : 16;
    if (now - lastYield >= sliceMs) {
      flushQueue();
      gpuPermit.release();
      permit.release();
      await new Promise<void>((resolve) =>
        setTimeout(resolve, permit.pressure >= 2 ? 24 : permit.pressure ? 8 : 0),
      );
      if (!stopRequested) {
        await gpuPermit.acquire();
        await permit.acquire();
      }
      lastYield = performance.now();
    }
  };

  const width = Math.min(480, file.info.width),
    height = Math.max(1, Math.round((width * file.info.height) / file.info.width));
  const canvasBytes =
    (width * height + (hasStandardRois ? file.info.width * file.info.height : 1)) * 4;

  const emitRuntimeEvents = (items?: RuntimeTransition[]) => {
    if (!items?.length) return;
    const stamped = items.map((t) => ({
      ...t,
      taskId: t.taskId ?? job.taskId,
      fileId: t.fileId ?? file.id,
      shardId: t.shardId ?? job.shardId,
    }));
    try {
      control.postMessage({
        type: 'runtime_event',
        taskId: job.taskId,
        shardId: job.shardId,
        transitions: stamped,
      } satisfies RuntimeEventMessage);
    } catch {
      /* Port already closed on cancellation. */
    }
  };

  function withOpenCv<T>(operation: (cv: OpenCvMotion) => T): T | null {
    if (!cvMotion) return null;
    try {
      return operation(cvMotion);
    } catch (error) {
      if (
        !resources.opencvHeap ||
        !(error instanceof RangeError || (typeof error === 'object' && error && 'excPtr' in error))
      )
        throw error;
      cvMotion.close();
      cvMotion = null;
      emitRuntimeEvents([
        buildRuntimeTransition({
          domain: 'opencv',
          kind: 'opencv_fallback',
          phase: 'runtime',
          fromRuntime: 'OpenCV WASM',
          toRuntime: '纯结构校验',
          reasonCode: 'opencv_oom',
          reasonDetail: sanitizeLogText(error),
        }),
      ]);
      return null;
    }
  }

  let lastVisionSubmits = 0,
    visionFenceMs = 0;
  function waitVision<T>(pending: Promise<T>): Promise<T> {
    const begin = performance.now();
    return permit.gpuWait(
      pending.finally(() => {
        visionFenceMs += performance.now() - begin;
      }),
    );
  }
  const emitTelemetry = (force = false, closed = false) => {
    const now = performance.now();
    if (!force && now - lastTelemetry < 260) return;
    lastTelemetry = now;
    const motionMetrics = motion?.consumeMetrics() ?? {
      vramBytes: 0,
      peakVramBytes: 0,
      cpuBusyMs: 0,
      gpuBusyMs: 0,
      gpuSubmits: 0,
    };
    const vision = [gpuMog, gpuFlow, gpuContrast, gpuGate];
    const visionVram = vision.reduce((sum, step) => sum + (step?.vramBytes ?? 0), 0);
    const submits = vision.reduce((sum, step) => sum + (step?.submissions ?? 0), 0);
    const jitterGpu = jitter?.consumeGpuTime();
    const engMetrics = localEngine ? localEngine.consumeMetrics() : undefined;
    const jsHeapBytes =
      typeof (performance as any).memory?.usedJSHeapSize === 'number'
        ? (performance as any).memory.usedJSHeapSize
        : null;
    const ramBytes = closed
      ? 0
      : (reader?.heapBytes ?? 0) +
        (jitter?.ramBytes ?? 0) +
        (cvMotion?.heapBytes ?? 0) +
        (gpuGate?.hostBytes ?? 0) +
        canvasBytes +
        (engMetrics?.ramBytes ?? 0);
    const msg: TelemetryMessage = {
      type: 'telemetry',
      taskId: job.taskId,
      shardId: job.shardId,
      closed,
      ramBytes,
      vramBytes: closed
        ? 0
        : (jitter?.route.peakVramBytes ?? 0) +
          motionMetrics.vramBytes +
          visionVram +
          (engMetrics?.vramBytes ?? 0),
      peakVramBytes:
        (jitter?.route.peakVramBytes ?? 0) +
        motionMetrics.peakVramBytes +
        visionVram +
        (engMetrics?.peakVramBytes ?? 0),
      cpuBusyMs: localCpuBusyMs + motionMetrics.cpuBusyMs + (engMetrics?.cpuBusyMs ?? 0),
      gpuBusyMs:
        visionFenceMs +
        (jitterGpu?.ms ?? 0) +
        motionMetrics.gpuBusyMs +
        (engMetrics?.gpuBusyMs ?? 0),
      gpuSubmits:
        submits -
        lastVisionSubmits +
        (jitterGpu?.submits ?? 0) +
        motionMetrics.gpuSubmits +
        (engMetrics?.gpuSubmits ?? 0),
      jsHeapBytes,
    };
    localCpuBusyMs = 0;
    lastVisionSubmits = submits;
    visionFenceMs = 0;
    try {
      control.postMessage(msg);
    } catch {
      /* Port already closed on cancellation. */
    }
  };

  control.onmessage = ({data}) => {
    if (data !== 'stop' || stopRequested) return;
    // The coordinator keeps the prefix it has already received. Discard local
    // batches and acknowledge immediately, even if a GPU operation is pending.
    queue.length = 0;
    waiting.length = 0;
    append({type: 'stopped'}, true);
    stopRequested = true;
    jitter?.wake();
  };

  const inferRgba = (
    rgba: Uint8ClampedArray,
    w: number,
    h: number,
    threshold: number,
  ): Promise<{targets: Hit[]; backend: string; diagnostic?: GpuDiagnostic}> => {
    if (localEngine) {
      const e = localEngine;
      return e
        .inferRgba(rgba, w, h, threshold)
        .then((targets) => ({targets, backend: e.backend, diagnostic: e.diagnostic}));
    }
    const buf =
      rgba.byteOffset === 0 && rgba.byteLength === rgba.buffer.byteLength
        ? (rgba.buffer as ArrayBuffer)
        : (rgba.slice().buffer as ArrayBuffer);
    return new Promise((res, rej) => {
      port!.onmessage = ({data}) => (data.error ? rej(new Error(data.error)) : res(data));
      port!.postMessage({rgba: buf, width: w, height: h, threshold}, [buf]);
    });
  };

  const stages: Record<string, number> = {};
  function measured(stage: string, start: number) {
    const elapsed = performance.now() - start;
    stages[stage] = (stages[stage] ?? 0) + elapsed;
    return elapsed;
  }
  let stage = 'model initialization';
  const startedAt = performance.now();
  let setupMs = 0,
    inferMs = 0,
    calls = 0,
    decodeMs = 0,
    gpuInputs = 0;
  const inferenceDomain = job.inferenceDomain ?? laneDomain;
  const strictGpu = params.accelerator === 'gpu';
  async function prepareModel() {
    if (!job.model) throw Error('分析未提供检测模型');
    const engine = await openLocalInference(job.taskId, job.model, {
      gpu: inferenceDomain === 'gpu',
      strictGpu: strictGpu,
      heapBytes: resources.inferenceHeap,
      gpuBytes: resources.gpuBytes,
      wasmThreads: resources.wasmThreads,
      disableLiteRt: job.params.disableLiteRt,
      liteRtSkip: job.liteRtSkip,
      gpuReason: resources.gpuReason,
      gpuAdapter: job.gpuAdapter,
    });
    emitRuntimeEvents(engine.consumeTransitions());
    // Single-device affinity in fused mode: if inference landed on CPU, pin motion to CPU too!
    if (inferenceDomain === 'gpu' && !engine.backend.startsWith('WebGPU')) {
      throw Error('GPU inference is unavailable · ' + engine.diagnostic.code);
    }
  }
  try {
    await gpuPermit.acquire();
    await permit.acquire();
    if (hasStandardRois && job.model && !strictGpu) await prepareModel();

    stage = 'video decoder';
    reader = await FrameReader.open(
      file.file,
      file.info,
      file.keys,
      hasStandardRois || laneDomain === 'cpu' ? 'software' : job.mode,
      {
        deviceDomain: laneDomain,
      },
    );
    emitRuntimeEvents(reader.consumeTransitions());
    const thumb = new OffscreenCanvas(width, height),
      ctx = thumb.getContext('2d', {willReadFrequently: true})!;
    const full = new OffscreenCanvas(
        hasStandardRois ? file.info.width : 1,
        hasStandardRois ? file.info.height : 1,
      ),
      fullCtx = full.getContext('2d', {willReadFrequently: true})!;

    stage = 'motion initialization';
    motion = new MotionComputer(width, height);
    const useMotionGpu = laneDomain === 'gpu' && resources.gpu;
    const motionPreReason: GpuDiagnostic = useMotionGpu
      ? (resources.gpuReason ?? {code: 'ready'})
      : (resources.gpuReason ?? {code: 'device_affinity_cpu'});
    await motion.initialize(
      useMotionGpu,
      motionPreReason,
      useMotionGpu ? job.gpuAdapter : undefined,
      false,
    );
    emitRuntimeEvents(motion.consumeTransitions());
    if (useMotionGpu && !motion.backend.startsWith('WebGPU')) {
      throw Error('GPU motion is unavailable · ' + motion.diagnostic.code);
    }

    // Each image operator uses the lane's device. CPU inference on a crossed route may
    // still request the OpenCV crop enhancer under the common host budget.
    if (resources.opencv && hasStandardRois) {
      const tCvOpen = performance.now();
      const maxSens = Math.max(
        params.sensitivity,
        ...regions.map((r) => roiEff.get(r.id)!.sensitivity),
      );
      const varThreshold = Math.max(12, Math.round(36 - 0.2 * maxSens));
      if (laneDomain === 'cpu' || inferenceDomain === 'cpu')
        cvMotion = await OpenCvMotion.open(width, height, {
          history: 25,
          varThreshold,
          shadowThreshold: 0.55,
          heapBytes: resources.opencvHeap,
        });
      if (laneDomain === 'gpu' && motion.analysisDevice)
        gpuMog = await GpuMog2.open(
          motion.analysisDevice,
          width,
          height,
          Math.round(varThreshold * 10) / 10,
        );
      if (!cvMotion && !gpuMog) {
        emitRuntimeEvents([
          buildRuntimeTransition({
            domain: 'opencv',
            kind: 'opencv_fallback',
            phase: 'init',
            fromRuntime: 'OpenCV WASM',
            toRuntime: '纯结构校验',
            reasonCode: 'opencv_init_failed',
            durationMs: performance.now() - tCvOpen,
          }),
        ]);
      }
    }
    emitTelemetry(true);
    stage = 'frame analysis';

    if (hasJitterRois) {
      if (job.deviceDomain === 'gpu' && (!motion.analysisDevice || laneDomain !== 'gpu'))
        throw Error('Physical GPU device unavailable');
      jitter = await JitterRun.open(
        job,
        jitterRegions,
        laneDomain === 'gpu' ? motion.analysisDevice : undefined,
        () => stopRequested,
        (event, closed) => send({type: 'jitter_event', event, closed}, true),
      );
      jitter.permit = permit;
      jitter.route.decoder = reader.decodeContract;
      send({type: 'jitter_route', route: {...jitter.route}}, true);
    }
    const stdMotionConfigs = (list: typeof regions) =>
      list.map((r) => {
        const eff = roiEff.get(r.id)!;
        const darkAdaptive = eff.nightEnhance !== 'off';
        const minRatioScale = darkAdaptive ? 0.65 : 1;
        return {sensitivity: eff.sensitivity, darkAdaptive, minRatioScale};
      });

    // Cold-start background warmup for shards beginning at frame 0 (shard-size invariant).
    if (leadFrom === 0 && maxTo >= 6 && !stopRequested && (cvMotion || gpuMog) && hasStandardRois) {
      const coldEnd = Math.min(maxTo, 40);
      const coldSteps = Math.min(12, coldEnd);
      for (let k = 0; k < coldSteps && !stopRequested; k++) {
        const idx = coldSteps === 1 ? 0 : Math.floor((k * (coldEnd - 1)) / (coldSteps - 1));
        const ts = job.sampleTimes[idx];
        const tWarm = performance.now();
        const pic = await reader.at(ts, k === 0, () => stopRequested);
        if (!pic) break;
        try {
          const rgba =
            pic.readRgba?.(width, height) ??
            (() => {
              pic.draw(ctx, width, height);
              return ctx.getImageData(0, 0, width, height).data;
            })();
          if (gpuMog) await gpuMog.apply(rgba, 0.2, false, waitVision);
          else withOpenCv((cv) => cv.warmup(rgba, 0.2));
        } finally {
          pic.close();
        }
        localCpuBusyMs += performance.now() - tWarm;
        await yieldIfNeeded();
      }
    }

    setupMs = performance.now() - startedAt;
    let previous: Uint8ClampedArray | undefined,
      previousTime = -Infinity;
    const history: {luma: Uint8Array; norm: Int16Array; darkNorm?: Int16Array}[] = [];
    const lastRoiThumbTime = new Map<string, number>();
    const prevRoiTargetCount = new Map<string, number>();
    let active = new Set<string>();
    let crossingRois: Set<string> | null = null;
    const anyDarkAdaptive = standardRegions.some((r) => roiEff.get(r.id)!.nightEnhance !== 'off');
    if (hasStandardRois && laneDomain === 'gpu' && motion.analysisDevice) {
      gpuContrast = await GpuContrast.open(motion.analysisDevice, width, height, anyDarkAdaptive);
      gpuGate = await GpuRoiGate.open(
        motion.analysisDevice,
        width,
        height,
        standardRegions,
        lookback,
      );
    }

    for (let n = leadFrom; n < maxTo && !stopRequested; n++) {
      if (n === to) {
        if (!active.size) break;
        crossingRois = new Set(active);
      }
      if (n >= to && (!crossingRois || !crossingRois.size)) break;

      const timestamp = job.sampleTimes[n - leadFrom];
      if (timestamp <= previousTime - 1e-7) throw new Error('采样时刻倒退');
      jitter?.prefetchReference(n);
      const tDecode = performance.now();
      const pic = await reader.at(timestamp, n === leadFrom, () => stopRequested);
      decodeMs += performance.now() - tDecode;
      localCpuBusyMs += performance.now() - tDecode;
      emitRuntimeEvents(reader.consumeTransitions());
      if (!pic) {
        if (stopRequested || n >= to) break;
        throw new Error('在预期采样时刻之前到达文件末尾 · ' + timestamp.toFixed(3) + ' s');
      }
      try {
        if (stopRequested) break;
        const evalRegions = crossingRois ? regions.filter((r) => crossingRois!.has(r.id)) : regions;
        if (!evalRegions.length) break;
        const evalStandard = evalRegions.filter(
          (r) => roiEff.get(r.id)!.detectionMode === 'standard',
        );
        const extended = n >= to;

        // Use the same decoded, scaled RGBA samples for ordinary CPU and GPU
        // detection. Decoder-dependent color conversion otherwise changes model hits.
        const tDraw = performance.now();
        let current: Uint8ClampedArray | undefined;
        let fullRgba: Uint8ClampedArray | null = null;

        if (hasStandardRois) {
          current = pic.readRgba ? (pic.readRgba(width, height) ?? undefined) : undefined;
          if (!current) {
            pic.draw(ctx, width, height);
            current = ctx.getImageData(0, 0, width, height).data;
          }
        }
        const needHistory = hasStandardRois && n >= from - lookback;
        localCpuBusyMs += performance.now() - tDraw;
        const tHistory = performance.now();
        const gpuFeatures =
          needHistory && current && gpuContrast ? gpuContrast.submit(current) : undefined;
        const curLuma = needHistory && current && !gpuFeatures ? luminance(current) : undefined;
        const curNorm = curLuma
          ? localContrast(curLuma, width, height, 4, anyDarkAdaptive)
          : undefined;
        const curDarkNorm = curNorm;
        if (needHistory && current) {
          const elapsed = measured(gpuFeatures ? 'gpuContrastWallMs' : 'cpuContrastMs', tHistory);
          if (!gpuFeatures) localCpuBusyMs += elapsed;
        }

        if (n < from) {
          if ((cvMotion || gpuMog) && current && hasStandardRois) {
            const tCv = performance.now();
            if (gpuMog)
              await gpuMog.apply(current!, -1, false, waitVision, gpuFeatures?.rgba, false);
            else withOpenCv((cv) => cv.warmup(current!, -1));
            const dt = measured(gpuMog ? 'gpuMog2WarmupWallMs' : 'cpuMog2WarmupMs', tCv);
            if (!gpuMog) localCpuBusyMs += dt;
          }
          if (gpuFeatures && gpuGate) gpuGate.frameOnDevice(gpuFeatures, undefined);
          if (needHistory && curLuma && curNorm) {
            history.push({luma: curLuma, norm: curNorm, darkNorm: curDarkNorm});
            if (history.length > lookback) history.shift();
          }
          previous = current;
          previousTime = pic.time;
          emitTelemetry();
          continue;
        }

        // --- Active / evaluation frame (n >= from) ---
        const prevEntry = history.length ? history[history.length - 1] : undefined;
        const refEntry = history.length ? history[0] : undefined;

        let mogFgMask: Uint8Array | null = null;
        let darkFgMask: Uint8Array | null = null;
        if ((cvMotion || gpuMog) && current && evalStandard.length) {
          const tCv = performance.now();
          const dual = gpuMog
            ? await gpuMog.apply(current!, -1, true, waitVision, gpuFeatures?.rgba, !gpuFeatures)
            : withOpenCv((cv) => cv.applyDual(current!, -1));
          if (dual) {
            mogFgMask = dual.fg;
            darkFgMask = dual.darkFg;
          }
          const dt = measured(gpuMog ? 'gpuMog2WallMs' : 'cpuMog2Ms', tCv);
          if (!gpuMog) localCpuBusyMs += dt;
        }

        const stdConfigs = stdMotionConfigs(evalStandard);
        const compareAt = performance.now();
        const changes = gpuGate
          ? []
          : evalStandard.length && previous && current
            ? await motion.compare(previous, current, evalStandard, params.sensitivity, {
                perRegion: stdConfigs,
              })
            : evalStandard.map((r) => {
                const rw = Math.max(1, Math.round(r.w * width));
                const rh = Math.max(1, Math.round(r.h * height));
                return {
                  active: false,
                  ratio: 0,
                  changed: 0,
                  mask: new Uint8Array(rw * rh),
                  w: rw,
                  h: rh,
                };
              });
        measured(laneDomain === 'gpu' ? 'gpuDifferenceWallMs' : 'cpuDifferenceMs', compareAt);
        emitRuntimeEvents(motion.consumeTransitions());
        if (strictGpu && hasStandardRois && !gpuGate) throw Error('GPU ROI 检测不可用');
        if (jitter && job.deviceDomain === 'gpu' && !motion.analysisDevice)
          throw Error('GPU motion device lost');

        const observations: Record<string, RoiFrameObservation> = {};
        if (stopRequested) break;
        if (jitter) {
          const startJitter = performance.now();
          const previousCommit = jitter.committedThrough;
          await jitter.step(n, pic);
          if (jitter.route.backend === 'webgpu' && jitter.committedThrough > previousCommit)
            send({type: 'jitter_route', route: {...jitter.route}}, true);
          if (laneDomain === 'cpu') localCpuBusyMs += performance.now() - startJitter;
        }

        // 2. Evaluate standard ROIs: illumination stats, lookback dark diff, blobs, Layer 1 gate.
        const tGate = performance.now();
        const stdIllum = new Map<string, ReturnType<typeof analyzeRoiIllumination>>();
        const deviceGate = new Map<string, Awaited<ReturnType<GpuRoiGate['measure']>>>();
        if (gpuGate && gpuFeatures && current && evalStandard.length) {
          gpuGate.frameOnDevice(gpuFeatures, gpuMog?.flagsBuffer);
          for (const r of evalStandard) {
            const eff = roiEff.get(r.id)!;
            deviceGate.set(
              r.id,
              await gpuGate.measure(
                r,
                eff.sensitivity,
                eff.nightEnhance,
                pic.time - previousTime,
                n,
                pic.time,
                waitVision,
              ),
            );
          }
        }
        const ambientFit =
          !deviceGate.size && prevEntry && curLuma
            ? weatherFit(prevEntry.luma, curLuma, width, height, pic.time - previousTime)
            : null;
        const passedLayer1 = evalStandard.map((r, i) => {
          const onGpu = deviceGate.get(r.id);
          if (onGpu) {
            observations[r.id] = onGpu.observation;
            stdIllum.set(r.id, onGpu.observation);
            return onGpu.passed;
          }
          const eff = roiEff.get(r.id)!;
          const ch = changes[i];
          const darkAdaptive = eff.nightEnhance !== 'off';
          const illum = analyzeRoiIllumination(current!, curLuma!, width, height, r);
          stdIllum.set(r.id, illum);

          const isDarkScene =
            darkAdaptive &&
            (eff.nightEnhance === 'on' ||
              illum.meanLuma < 118 ||
              (illum.meanLuma < 135 && (illum.darkRatio >= 0.15 || illum.p25Luma < 56)));
          const lb =
            isDarkScene && refEntry && curLuma && (ch.changed > 0 || Boolean(darkFgMask))
              ? computeLookbackMask(curLuma, refEntry.luma, width, height, r, eff.sensitivity, true)
              : null;

          // Compute darkFgRatio quickly; only run full 4-connected blob extraction when motion/darkFg is present!
          let darkFgRatio = 0;
          let blobs: {x: number; y: number; w: number; h: number}[] = [];
          const maybeNeedBlobs =
            ch.active ||
            (lb !== null && lb.ratio >= 0.01) ||
            Boolean(darkFgMask) ||
            darkFgRatio >= 0.02;
          if (maybeNeedBlobs) {
            const extracted = extractMotionBlobs({
              rawMask: ch.mask,
              lookbackMask: lb?.mask,
              fgMask: mogFgMask,
              darkFgMask,
              width,
              height,
              roi: r,
            });
            blobs = extracted.blobs;
            darkFgRatio = Math.max(darkFgRatio, extracted.darkFgRatio);
          }

          const weatherOnly =
            !!prevEntry &&
            !!curLuma &&
            weatherExplainsRoi(ambientFit, prevEntry.luma, curLuma, width, height, r);
          observations[r.id] = {
            weatherOnly,
            n,
            time: pic.time,
            meanLuma: illum.meanLuma,
            p25Luma: illum.p25Luma,
            darkRatio: illum.darkRatio,
            brightRatio: illum.brightRatio,
            whiteBrightRatio: illum.whiteBrightRatio,
            meanSat: illum.meanSat,
            quadLuma: illum.quadLuma,
            rawMotionRatio: ch.changed / Math.max(1, ch.w * ch.h),
            darkFgRatio,
            ...(blobs.length ? {blobs} : {}),
          };

          const highRecallDarkTrigger =
            isDarkScene &&
            (darkFgRatio >= 0.035 ||
              (ch.changed > 0 &&
                lb !== null &&
                lb.ratio >= Math.max(0.01, (0.022 - 0.00018 * eff.sensitivity) * 0.85)));

          if (weatherOnly) return false;
          if (!ch?.active && !highRecallDarkTrigger) return false;
          if (!prevEntry) return true;
          const normCur = darkAdaptive ? curDarkNorm! : curNorm!;
          const normPrev = darkAdaptive ? (prevEntry.darkNorm ?? prevEntry.norm) : prevEntry.norm;
          return !isPureIlluminationShift({
            roi: r,
            width,
            height,
            rawMask: ch.mask,
            curLuma: curLuma!,
            prevLuma: prevEntry.luma,
            curNorm: normCur,
            prevNorm: normPrev,
            sensitivity: eff.sensitivity,
            mogFgMask,
            darkFgMask,
          });
        });
        const gateMs = measured(deviceGate.size ? 'gpuRoiGateWallMs' : 'roiVerificationMs', tGate);
        if (!deviceGate.size) localCpuBusyMs += gateMs;

        const positiveStd = evalStandard.filter((_, i) => passedLayer1[i]);
        if (stopRequested) break;
        const motionBackend = [
          motion.backend,
          ...(gpuMog ? ['WGSL MOG2'] : cvMotion ? ['OpenCV WASM'] : []),
          ...(deviceGate.size ? ['WGSL ROI and target verification'] : []),
          ...(jitter ? ['Q31 Jitter'] : []),
        ].join(' + ');
        send({
          type: 'motion',
          n,
          time: pic.time,
          positive: [...positiveStd.filter((r) => !hasConditions(r)).map((r) => r.id)],
          pending: positiveStd.filter(hasConditions).map((r) => r.id),
          extended: extended || undefined,
          activeRois: extended ? evalRegions.map((r) => r.id) : undefined,
          observations: Object.keys(observations).length ? observations : undefined,
          backend: motionBackend,
          diagnostic: motion.diagnostic,
          inferenceDiagnostic: localEngine?.diagnostic,
        });

        // Capture opening & jitter thumbnails
        const opening = [
          ...positiveStd
            .filter(
              (r) =>
                !hasConditions(r) &&
                (!active.has(r.id) || pic.time - (lastRoiThumbTime.get(r.id) ?? -Infinity) >= 2.5),
            )
            .map((r) => r.id),
        ];
        if (opening.length) {
          // Use the saved preview pixels without invalidating the full-size borrowed media view.
          if (pic.readRgba && current)
            ctx.putImageData(new ImageData(new Uint8ClampedArray(current), width, height), 0, 0);
          for (const id of opening) lastRoiThumbTime.set(id, pic.time);
          await thumb
            .convertToBlob({type: 'image/jpeg', quality: 0.68})
            .then((image) =>
              send({type: 'thumbnail', n, time: pic.time, roiIds: opening, image}, true),
            );
        }
        if (stopRequested) break;

        const nextActive = new Set([
          ...positiveStd.filter((r) => !hasConditions(r)).map((r) => r.id),
        ]);

        let flow = null;
        if (positiveStd.length) {
          const tFull = performance.now();
          if (gpuMog && gpuGate?.previousAvailable && motion.analysisDevice) {
            gpuFlow ??= await GpuFlow.open(motion.analysisDevice, width, height);
            gpuGate.flowComplete(gpuFlow.flowOnDevice(gpuGate.flowInput, gpuGate.flowOutput));
          } else if (cvMotion && prevEntry && curLuma)
            flow = withOpenCv((cv) => cv.flow(prevEntry.luma, curLuma));
          fullRgba = pic.readRgba?.(file.info.width, file.info.height, false) ?? null;
          if (!fullRgba) {
            pic.draw(fullCtx, full.width, full.height);
            fullRgba = fullCtx.getImageData(0, 0, full.width, full.height).data;
          }
          const dt = measured(gpuFlow ? 'gpuFlowAndCropWallMs' : 'cpuFlowAndCropMs', tFull);
          if (!gpuFlow) localCpuBusyMs += dt;
        }

        // 3. Run neural inference ONLY for active standard ROIs (micro_jitter skips neural detector!).
        for (let i = 0; i < evalStandard.length && !stopRequested; i++) {
          if (!passedLayer1[i]) continue;
          const r = evalStandard[i];
          const eff = roiEff.get(r.id)!;
          const x = Math.floor(r.x * full.width),
            y = Math.floor(r.y * full.height);
          const w = Math.min(full.width - x, Math.max(1, Math.round(r.w * full.width))),
            h = Math.min(full.height - y, Math.max(1, Math.round(r.h * full.height)));

          const illum = stdIllum.get(r.id)!;
          const enhPlan =
            deviceGate.get(r.id)?.enhance ?? shouldEnhanceLowLight(illum, eff.nightEnhance);
          // ByteTrack dual-threshold: run detector at lowThreshold so both high-conf and low-conf hits come from ONE pass!
          const lowThreshold = Math.max(0.12, Math.min(eff.confidence, eff.confidence * 0.45));

          let result: {targets: Hit[]; backend: string; diagnostic?: GpuDiagnostic};
          const inferStarted = performance.now();
          if (strictGpu) await prepareModel();
          if (stopRequested) break;
          const tCrop = performance.now();
          const rawCrop = extractCropRgbaFromBuffer(fullRgba!, full.width, full.height, x, y, w, h);
          if (inferenceDomain === 'gpu') {
            localCpuBusyMs += performance.now() - tCrop;
            if (!localEngine) throw Error('GPU 模型通道未就绪');
            const hits = await localEngine.inferGpuDirect(
              {width: w, height: h, rgba: rawCrop},
              lowThreshold,
              enhPlan.enhance ? enhPlan.gamma : 1,
              enhPlan.enhance ? enhPlan.clipLimit : undefined,
              !resources.opencv,
            );
            if (hits === null) throw Error('GPU 预处理或模型张量输入不可用');
            result = {
              targets: hits,
              backend: localEngine.backend,
              diagnostic: localEngine.diagnostic,
            };
          } else {
            const crop = enhPlan.enhance
              ? (withOpenCv((cv) =>
                  cv.enhanceLowLightRgba(rawCrop, w, h, enhPlan.gamma, enhPlan.clipLimit),
                ) ?? enhanceCropRgbaFallback(rawCrop, w, h, enhPlan.gamma))
              : rawCrop;
            localCpuBusyMs += performance.now() - tCrop;
            if (stopRequested) break;
            result = await inferRgba(crop, w, h, lowThreshold);
          }
          if (stopRequested) break;
          inferMs += performance.now() - inferStarted;
          calls++;
          if (result.backend.startsWith('WebGPU')) gpuInputs++;
          if (inferenceDomain === 'gpu' && !result.backend.startsWith('WebGPU'))
            throw Error('Model inference fell back to CPU');
          if (localEngine) emitRuntimeEvents(localEngine.consumeTransitions());
          const tPost = performance.now();
          const conditional = hasConditions(r);
          const darkAdaptive = eff.nightEnhance !== 'off';

          // Always compute colors on the ORIGINAL unenhanced frame so color filters stay truthful!
          const coloredHits = gpuGate
            ? []
            : result.targets.map((b) => ({
                ...b,
                colors: mainColors(current!, width, r, b, changes[i]),
              }));

          const matchFn = (b: (typeof coloredHits)[number]) =>
            conditional
              ? matchesTargetWithOptions(r, b.label, b.colors, {
                  colorUncertain: false,
                  recallMode: eff.recallMode,
                })
              : true;

          let verified: {
            hit: (typeof coloredHits)[number];
            evidence: MotionEvidence;
            low?: boolean;
          }[];
          if (gpuGate) {
            verified = await gpuGate.classify(
              r,
              eff.sensitivity,
              eff.nightEnhance,
              eff.confidence,
              result.targets,
              flow,
              waitVision,
            );
          } else if (prevEntry && refEntry && curLuma) {
            const normCur = darkAdaptive ? curDarkNorm! : curNorm!;
            const normPrev = darkAdaptive ? (prevEntry.darkNorm ?? prevEntry.norm) : prevEntry.norm;
            const normRef = darkAdaptive ? (refEntry.darkNorm ?? refEntry.norm) : refEntry.norm;
            verified = filterMovingTargets({
              hits: coloredHits,
              matchFn,
              roi: r,
              width,
              height,
              rawMask: changes[i].mask,
              curLuma,
              prevLuma: prevEntry.luma,
              refLuma: refEntry.luma,
              curNorm: normCur,
              prevNorm: normPrev,
              refNorm: normRef,
              sensitivity: eff.sensitivity,
              conditional,
              mogFgMask,
              darkFgMask,
              flow,
              darkAdaptive,
              recallMode: eff.recallMode,
            });
          } else {
            verified = coloredHits
              .filter((b) =>
                conditional ? movingBox(b, changes[i]) && matchFn(b) : touchesMotion(b, changes[i]),
              )
              .map((hit) => ({hit, evidence: {n, zp: 0, zr: 0, cohFlow: null}}));
          }

          const highVerified = verified.filter(({hit, low}) =>
            low === undefined ? hit.confidence >= eff.confidence : !low,
          );
          const lowVerified = verified.filter(({hit, low}) =>
            low === undefined ? hit.confidence < eff.confidence : low,
          );

          const toFullTarget = (
            b: (typeof coloredHits)[number],
            src: 'detector' | 'detector-lowconf',
          ) => ({
            ...b,
            time: pic.time,
            x: r.x + b.x * r.w,
            y: r.y + b.y * r.h,
            w: b.w * r.w,
            h: b.h * r.h,
            source: src,
          });

          const targets = highVerified.map(({hit}) => toFullTarget(hit, 'detector'));
          const motionMetrics = highVerified.map(({evidence}) => ({...evidence, n}));
          const lowTargets = lowVerified.map(({hit}) => toFullTarget(hit, 'detector-lowconf'));
          const lowMetrics = lowVerified.map(({evidence}) => ({...evidence, n}));

          const targetMs = measured(
            gpuGate ? 'gpuTargetVerificationWallMs' : 'targetVerificationMs',
            tPost,
          );
          if (!gpuGate) localCpuBusyMs += targetMs;
          send({
            type: 'classified',
            n,
            roiId: r.id,
            targets,
            motionMetrics,
            ...(lowTargets.length ? {lowTargets, lowMetrics} : {}),
            extended: extended || undefined,
            backend: result.backend,
            diagnostic: result.diagnostic,
          });

          const prevCount = prevRoiTargetCount.get(r.id) ?? 0;
          prevRoiTargetCount.set(r.id, targets.length);
          const needTargetThumb =
            targets.length > 0 &&
            ((conditional && !active.has(r.id)) ||
              (targets.length > prevCount &&
                pic.time - (lastRoiThumbTime.get(r.id) ?? -Infinity) >= 1.2));

          if (conditional && targets.length) nextActive.add(r.id);
          if (needTargetThumb) {
            if (pic.readRgba && current)
              ctx.putImageData(new ImageData(new Uint8ClampedArray(current), width, height), 0, 0);
            lastRoiThumbTime.set(r.id, pic.time);
            await thumb
              .convertToBlob({type: 'image/jpeg', quality: 0.68})
              .then((image) =>
                send({type: 'thumbnail', n, time: pic.time, roiIds: [r.id], image}, true),
              );
          }
        }

        active = nextActive;
        if (crossingRois) {
          for (const id of [...crossingRois]) {
            if (!nextActive.has(id)) crossingRois.delete(id);
          }
        }
        if (curLuma && curNorm) {
          history.push({luma: curLuma, norm: curNorm, darkNorm: curDarkNorm});
          if (history.length > lookback) history.shift();
        }
        previous = current;
        previousTime = pic.time;
        emitTelemetry();
      } finally {
        pic.close();
      }
      await yieldIfNeeded();
    }
    if (jitter && !stopRequested) {
      await permit.acquire();
      if (!stopRequested) await jitter.finish(false);
      send({type: 'jitter_route', route: {...jitter.route}}, true);
      // Presentation-only thumbnail extraction after the classifier has committed the peak PTS.
      for (const event of jitter.completed.values()) {
        if (stopRequested) break;
        const pic = await reader.at(event.evidenceTime!, true, () => stopRequested);
        if (!pic) continue;
        try {
          pic.draw(ctx, width, height);
          const image = await thumb.convertToBlob({type: 'image/jpeg', quality: 0.68});
          send({type: 'jitter_event', event: {...event, thumbnail: image}, closed: true}, true);
        } finally {
          pic.close();
        }
      }
    }
    if (!stopRequested) send({type: 'done'}, true);
    return {
      setupMs,
      inferMs,
      calls,
      gpuInputs,
      decodeMs,
      domain: laneDomain,
      transferDomain: inferenceDomain,
      stageMs: {
        setupMs,
        decodeMs,
        inferenceMs: inferMs,
        ...stages,
        ...(jitter?.route.stageMs ?? {}),
      },
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message || error.name : String(error);
    if (hasJitterRois && job.deviceDomain === 'gpu') {
      await localEngine?.close();
      localEngine = undefined;
      localEngineTaskId = '';
      return {retryCpu: true, reason: stage + ' · ' + reason, attempt: jitter?.attemptMetrics()};
    }
    throw new Error(stage + ' · ' + reason);
  } finally {
    if (!stopRequested) flushQueue();
    emitTelemetry(true, true);
    await jitter?.discardPendingInput();
    jitter?.close();
    gpuContrast?.close();
    gpuGate?.close();
    gpuFlow?.close();
    gpuMog?.close();
    cvMotion?.close();
    motion?.close();
    reader?.close();
    port?.postMessage({close: true});
    port?.close();
    gpuPermit.close();
    permit.close();
    control.close();
  }
}

workerpool.worker(
  {analyze, prepareInference, grayReference},
  {
    onTerminate: async () => {
      await localEngine?.close();
      localEngine = undefined;
      localEngineTaskId = '';
    },
  },
);
