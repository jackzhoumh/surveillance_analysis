import type {
  DeviceDomain,
  GpuAdapterOption,
  GpuDiagnostic,
  GpuIslandPlan,
  ModelSpec,
  Params,
  Recording,
} from '../../components/contracts/types';
import {cpuBudget, detectCpuCores} from '../../config/defaults.ts';
import type {Locale} from '../../components/settings/preferences';
import {resolveSelectedAdapters} from '../../components/analysis/motion/webgpu.ts';
import {allocateIslandLanes} from '../session/scheduler.ts';

export const MIB = 1 << 20;

export interface AllocateEnv {
  cpuCores?: number;
  crossOriginIsolated?: boolean;
  gpuAdapters?: GpuAdapterOption[];
  jitter?: {only: boolean; cpuBytes: number; gpuBytes: number; hostBytes: number};
}

export interface DeviceWork {
  units: number;
  samples: number;
  elapsedMs: number;
  firstStartMs?: number;
  lastFinishMs?: number;
}

export interface Resources {
  jitterRegions?: Record<
    string,
    Record<string, import('../../components/contracts/types').JitterRoute>
  >;
  jitterFiles?: Record<string, import('../../components/contracts/types').JitterRoute>;
  requested: number;
  lanes: number;
  threads: number;
  wasmThreads: number;
  fused: boolean;
  cpuCores: number;
  uiReservedThreads: number;
  cpuLimit: number;
  peakCpuPermits?: number;
  foregroundLevel?: number;
  foregroundReason?: string;
  foregroundWaitMs?: number;
  foregroundThrottleMs?: number;
  workByDevice?: Record<string, DeviceWork>;
  stageTimes?: Record<string, number>;
  inferenceWorkers: number;
  deviceAffinity?: DeviceDomain | 'mixed';
  gpuLanePlan?: GpuIslandPlan[];
  selectedGpus?: GpuAdapterOption[];
  loadedGpus?: GpuAdapterOption[];
  gpuSelectionFallback?: boolean;
  reserved: number;
  limit: number;
  codecHeap: number;
  opencv: boolean;
  opencvHeap: number;
  inferenceHeap: number;
  gpuBytes: number;
  gpu: boolean;
  gpuReason?: GpuDiagnostic;
  liteRtSkip?: string;
}

export type LoadLevel = 'veryLow' | 'low' | 'medium' | 'high' | 'veryHigh' | 'fallback';

export interface ModelResourceEstimate {
  cpuLevel: LoadLevel;
  ramMinMiB: number;
  ramMaxMiB: number;
  gpuLevel: LoadLevel;
  webgpuSupported: boolean;
  vramMinMiB: number;
  vramMaxMiB: number;
  weightsMiB: number;
  inputSize: number;
}

const pages = (n: number) => Math.ceil(n / 65536) * 65536;

export function modelWeightBytes(
  model: Pick<ModelSpec, 'bytes' | 'extras' | 'byteLength'>,
): number {
  if (model.bytes)
    return model.bytes.size + (model.extras ?? []).reduce((s, e) => s + e.data.size, 0);
  return model.byteLength ?? 0;
}

/**
 * Estimate single-session CPU, RAM, GPU, and VRAM resource footprint from real weight bytes,
 * input resolution, architecture profile, and verified WebGPU operator compatibility.
 */
export function estimateModelResources(
  model: Pick<
    ModelSpec,
    | 'id'
    | 'profile'
    | 'size'
    | 'byteLength'
    | 'bytes'
    | 'extras'
    | 'webgpuSupported'
    | 'gflops'
    | 'quantization'
  >,
): ModelResourceEstimate {
  const weights = Math.max(0, modelWeightBytes(model));
  const weightsMiB = weights / MIB;
  const inputSize = Number.isFinite(model.size) && model.size >= 16 ? model.size : 640;
  const pixels = inputSize * inputSize;
  const isRtdetrFallback = model.id === 'rtdetr-v2-r50vd' || model.profile === 'rtdetr';
  const webgpuSupported =
    model.webgpuSupported !== undefined ? model.webgpuSupported : !isRtdetrFallback;

  // Grounded directly in allocate(): inferenceHeap + weights residency + tensor workspace.
  const inferenceHeap = pages(Math.max(96 * MIB, weights * 4 + pixels * 96 + 32 * MIB));
  const ramBaseline = weights * 1.5 + pixels * 32 + inferenceHeap;
  const ramMinMiB = Math.max(110, Math.round((ramBaseline * 0.85) / MIB));
  const ramMaxMiB = Math.max(ramMinMiB + 35, Math.round((ramBaseline * 1.25) / MIB));

  const gpuAllowance = pages(Math.max(80 * MIB, weights * 4 + pixels * 128));
  const vramMinMiB = webgpuSupported ? Math.max(64, Math.round((gpuAllowance * 0.75) / MIB)) : 0;
  const vramMaxMiB = webgpuSupported
    ? Math.max(vramMinMiB + 32, Math.round((gpuAllowance * 1.15) / MIB))
    : 32;

  const isInt8 = model.quantization === 'int8' || model.id.includes('int8');
  const complexity =
    model.gflops && model.gflops > 0
      ? model.gflops * (isInt8 ? 0.58 : 1) * (webgpuSupported ? 1 : 1.15)
      : weightsMiB * (isInt8 ? 0.65 : 1) * (pixels / (640 * 640)) * (isRtdetrFallback ? 1.45 : 1);

  const cpuLevel: LoadLevel =
    complexity < 3
      ? 'veryLow'
      : complexity < 16
        ? 'low'
        : complexity < 55
          ? 'medium'
          : complexity < 115
            ? 'high'
            : 'veryHigh';

  const gpuLevel: LoadLevel = !webgpuSupported
    ? 'fallback'
    : complexity < 3
      ? 'veryLow'
      : complexity < 22
        ? 'low'
        : complexity < 72
          ? 'medium'
          : complexity < 130
            ? 'high'
            : 'veryHigh';

  return {
    cpuLevel,
    ramMinMiB,
    ramMaxMiB,
    gpuLevel,
    webgpuSupported,
    vramMinMiB,
    vramMaxMiB,
    weightsMiB,
    inputSize,
  };
}

const LOAD_ZH: Record<LoadLevel, string> = {
  veryLow: '极低',
  low: '低',
  medium: '中',
  high: '较高',
  veryHigh: '高',
  fallback: '自动回退 CPU',
};

const LOAD_EN: Record<LoadLevel, string> = {
  veryLow: 'Very Low',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  veryHigh: 'Very High',
  fallback: 'CPU Fallback',
};

export function loadLevelLabel(level: LoadLevel, locale: Locale): string {
  return (locale === 'en-US' ? LOAD_EN : LOAD_ZH)[level];
}

export function formatModelEstimateTooltip(
  name: string,
  est: ModelResourceEstimate,
  locale: Locale,
): string {
  const cpu = loadLevelLabel(est.cpuLevel, locale);
  const gpu = loadLevelLabel(est.gpuLevel, locale);
  const w =
    est.weightsMiB > 0
      ? est.weightsMiB.toFixed(1) + ' MiB'
      : locale === 'en-US'
        ? 'TBD'
        : '待选文件';
  if (locale === 'en-US') {
    const vramLine = est.webgpuSupported
      ? `VRAM: ~${est.vramMinMiB}–${est.vramMaxMiB} MiB (WebGPU)`
      : `VRAM: ~0 MiB (CPU/WASM operator fallback; full pipeline aligned to CPU)`;
    return [
      `${name} · Resource Estimate`,
      `CPU: ${cpu} (1 inference worker; optional WASM threads)`,
      `RAM: ~${est.ramMinMiB}–${est.ramMaxMiB} MiB (weights + ORT heap + tensors)`,
      `GPU: ${gpu}${est.webgpuSupported ? ' (WebGPU supported)' : ''}`,
      vramLine,
      `Basis: weights ${w} · input ${est.inputSize}×${est.inputSize}`,
    ].join('\n');
  }
  const vramLine = est.webgpuSupported
    ? `显存 (VRAM)：约 ${est.vramMinMiB}–${est.vramMaxMiB} MiB（WebGPU 推理）`
    : `显存 (VRAM)：约 0 MiB（算子自动回退 CPU/WASM，全流程同设备对齐 CPU）`;
  return [
    `${name} · 资源占用预估`,
    `CPU：${cpu}（单推理 Worker；跨源隔离下可用 WASM 多线程）`,
    `内存 (RAM)：约 ${est.ramMinMiB}–${est.ramMaxMiB} MiB（权重 + ORT 堆 + 张量缓冲）`,
    `GPU：${gpu}${est.webgpuSupported ? '（支持 WebGPU 加速）' : ''}`,
    vramLine,
    `依据：权重 ${w} · 输入 ${est.inputSize}×${est.inputSize}`,
  ].join('\n');
}

export function allocate(
  files: Recording[],
  model: ModelSpec,
  p: Params,
  env?: AllocateEnv,
): Resources {
  const base = allocateFor(files, model, p, 0, env);
  if (env?.jitter?.only || p.disableLiteRt || !base.gpu || !model.liteBytes) return base;
  // Keep an ORT reserve so that an optional companion cannot prevent an otherwise viable batch.
  try {
    const withPair = allocateFor(files, model, p, model.liteBytes.size, env);
    if (withPair.gpu) return withPair;
  } catch (error) {
    if (!p.maxMemoryMiB) throw error;
  }
  return {...base, liteRtSkip: 'budget_exceeded'};
}
// MOG2 and flow, packed temporal images, ROI structure/components, and the model crop.
function standardGpuScratch(motionPixels: number, sourcePixels: number) {
  return 360 * motionPixels + 16 + Math.max(640 * 640, sourcePixels) * 4 + 64 * 256 * 4;
}
const standardHostBytesPerPixel = 55;

function allocateFor(
  files: Recording[],
  model: ModelSpec,
  p: Params,
  pairBytes: number,
  env?: AllocateEnv,
): Resources {
  const usable = files.filter((f) => f.info && f.keys && !f.error);
  const pixels = Math.max(1, ...usable.map((f) => f.info!.width * f.info!.height));
  const count = usable.reduce((s, f) => {
    const nativeFrames = f.times?.length ?? Math.ceil(f.info!.duration * (f.info!.fps || 10));
    return (
      s +
      (p.interval > 0
        ? Math.min(nativeFrames, Math.ceil(f.info!.duration / p.interval))
        : nativeFrames)
    );
  }, 0);
  const only = env?.jitter?.only === true;
  const weights = only ? 0 : Math.max(modelWeightBytes(model), pairBytes);
  const inputSize = only ? 0 : model.size;
  const codecHeap = pages(Math.max(48 * MIB, 24 * MIB + pixels * 16));
  const inferenceHeap = only
    ? 0
    : pages(Math.max(96 * MIB, weights * 4 + inputSize ** 2 * 96 + 32 * MIB));
  const modelRam =
    weights * 2 +
    inputSize ** 2 * 32 +
    inferenceHeap +
    (pairBytes ? 64 * MIB + Math.min(modelWeightBytes(model), pairBytes) : 0);
  const shared = 48 * MIB + count * 24 + (env?.jitter ? 0 : modelRam);
  const motionPixels = Math.max(
    1,
    ...usable.map((f) => {
      const w = Math.min(480, f.info!.width);
      return w * Math.max(1, Math.round((w * f.info!.height) / f.info!.width));
    }),
  );
  const scratchGPU = pages(
    (only ? 0 : standardGpuScratch(motionPixels, pixels)) +
      (env?.jitter ? codecHeap + env.jitter.gpuBytes + env.jitter.hostBytes : 0),
  );
  const cvHeap = only ? 0 : pages(16 * MIB + motionPixels * 96);
  const lane =
    (env?.jitter ? modelRam : 0) +
    (only ? 0 : motionPixels * standardHostBytesPerPixel) +
    4 * MIB +
    codecHeap +
    32 * MIB +
    pixels * 32 +
    Math.max(0, ...usable.map((f) => (f.keys?.length ?? 0) * 96)) +
    8 * MIB;
  const limit = p.maxMemoryMiB * MIB;
  let gpu = p.accelerator !== 'cpu';
  let gpuReason: GpuDiagnostic | undefined = gpu ? undefined : {code: 'disabled_by_user'};
  let opencv = !only;
  const gpuAllowance = only ? 0 : pages(Math.max(80 * MIB, weights * 4 + inputSize ** 2 * 128));
  const gpuRequiredBytes = shared + lane + cvHeap + gpuAllowance + scratchGPU;
  if (limit && gpu && gpuRequiredBytes > limit) {
    gpu = false;
    gpuReason = {
      code: 'budget_exceeded',
      requiredMiB: Math.ceil(gpuRequiredBytes / MIB),
      limitMiB: Math.floor(limit / MIB),
    };
  }
  const gpuBytes = gpu ? gpuAllowance : 0;
  if (limit && shared + gpuBytes + lane + (gpu ? scratchGPU : 0) + cvHeap > limit) opencv = false;
  const laneBytes =
    lane +
    (gpu ? scratchGPU + (env?.jitter ? gpuAllowance : 0) : (env?.jitter?.cpuBytes ?? 0)) +
    (opencv ? cvHeap : 0);
  const cpuCores = detectCpuCores(env?.cpuCores);
  const cpuLimit = cpuBudget(p.maxCpuCores, cpuCores);
  const uiReservedThreads = Math.min(1, cpuCores - 1);
  const selection =
    gpu && env?.gpuAdapters?.length
      ? resolveSelectedAdapters(
          env.gpuAdapters.filter((a) => !a.software),
          p.gpuSelection,
        )
      : {adapters: [] as GpuAdapterOption[], fallbackUsed: false};
  const selectedGpus = selection.adapters;
  // A queued GPU lane may wait for readback while another lane uses the same CPU permit.
  // Even an eight-second clip can contain dozens of expensive model calls. Keep
  // independent CPU lanes available; warmup cost belongs in measured device rates.
  const workUnits = env?.jitter ? usable.length : Math.max(usable.length, Math.ceil(count / 32));
  const requested = Math.max(1, Math.min(workUnits, cpuLimit + selectedGpus.length));
  // Each fused worker owns its decoder, optional OpenCV state and model session.
  const sharedBytes = shared - (env?.jitter ? 0 : modelRam);
  const perWorker = laneBytes + (env?.jitter ? 0 : modelRam + gpuBytes);
  // The browser's coarse RAM hint guides parallelism only; a single large job remains eligible.
  const memoryGiB = Number(
    (globalThis.navigator as Navigator & {deviceMemory?: number})?.deviceMemory,
  );
  const autoLanes =
    Number.isFinite(memoryGiB) && memoryGiB > 0
      ? Math.max(1, Math.floor((memoryGiB * 1024 * MIB * 0.4 - sharedBytes) / perWorker))
      : requested;
  const byMemory = limit ? Math.floor((limit - sharedBytes) / perWorker) : autoLanes;
  if (byMemory < 1)
    throw new Error(
      '批量分析预算不足：单分片至少需预留 ' + Math.ceil((sharedBytes + perWorker) / MIB) + ' MiB',
    );
  const lanes = Math.min(requested, byMemory);
  const workingBytes = sharedBytes + lanes * perWorker;
  const isolated =
    env?.crossOriginIsolated ??
    (globalThis.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined');
  const extra =
    isolated && !only && !gpu
      ? Math.max(
          0,
          Math.min(
            Math.floor(cpuLimit / lanes) - 1,
            limit ? Math.floor((limit - workingBytes) / (lanes * 8 * MIB)) : Infinity,
          ),
        )
      : 0;
  const reserved = workingBytes + extra * lanes * 8 * MIB;
  const gpuLanePlan = allocateIslandLanes(selectedGpus, lanes, p.prioritySpeedRatio);
  const loadedGpus = selectedGpus.filter((gpu) => gpuLanePlan.some((plan) => plan.gpuId === gpu.id));
  return {
    requested,
    lanes,
    threads: lanes * (1 + extra),
    wasmThreads: 1 + extra,
    fused: true,
    cpuCores,
    uiReservedThreads,
    cpuLimit,
    inferenceWorkers: 0,
    deviceAffinity: gpu ? 'gpu' : 'cpu',
    ...(gpuLanePlan.length ? {gpuLanePlan} : {}),
    ...(selectedGpus.length ? {selectedGpus} : {}),
    ...(loadedGpus.length ? {loadedGpus} : {}),
    ...(selection.fallbackUsed ? {gpuSelectionFallback: true} : {}),
    reserved,
    limit,
    codecHeap: limit ? codecHeap : 0,
    opencv,
    opencvHeap: opencv && limit ? cvHeap : 0,
    inferenceHeap: limit ? inferenceHeap : 0,
    gpuBytes: limit ? gpuBytes + (gpu ? (env?.jitter?.gpuBytes ?? 0) : 0) : 0,
    gpu,
    ...(gpuReason ? {gpuReason} : {}),
  };
}

/** Estimate minimum batch memory budget (MiB) required to keep WebGPU enabled for current inputs. */
export function estimateGpuMinimumBudgetMiB(
  files: Recording[],
  model: ModelSpec,
  p: Pick<Params, 'interval'>,
): number {
  const usable = files.filter((f) => f.info && f.keys && !f.error);
  const pixels = usable.length
    ? Math.max(1, ...usable.map((f) => f.info!.width * f.info!.height))
    : 1920 * 1080;
  const count = usable.reduce((s, f) => {
    const nativeFrames = f.times?.length ?? Math.ceil(f.info!.duration * (f.info!.fps || 10));
    return (
      s +
      (p.interval > 0
        ? Math.min(nativeFrames, Math.ceil(f.info!.duration / p.interval))
        : nativeFrames)
    );
  }, 0);
  const weights = modelWeightBytes(model);
  const codecHeap = pages(Math.max(48 * MIB, 24 * MIB + pixels * 16));
  const inferenceHeap = pages(Math.max(96 * MIB, weights * 4 + model.size ** 2 * 96 + 32 * MIB));
  const shared = 48 * MIB + count * 24 + weights * 2 + model.size ** 2 * 32 + inferenceHeap;
  const motionPixels = usable.length
    ? Math.max(
        1,
        ...usable.map((f) => {
          const w = Math.min(480, f.info!.width);
          return w * Math.max(1, Math.round((w * f.info!.height) / f.info!.width));
        }),
      )
    : 480 * 270;
  const scratchGPU = pages(standardGpuScratch(motionPixels, pixels));
  const cvHeap = pages(16 * MIB + motionPixels * 96);
  const lane =
    motionPixels * standardHostBytesPerPixel +
    4 * MIB +
    codecHeap +
    32 * MIB +
    pixels * 32 +
    (usable.length ? Math.max(0, ...usable.map((f) => (f.keys?.length ?? 0) * 96)) : 0) +
    8 * MIB;
  const gpuAllowance = pages(Math.max(80 * MIB, weights * 4 + model.size ** 2 * 128));
  return Math.ceil((shared + lane + cvHeap + gpuAllowance + scratchGPU) / MIB);
}

export interface WorkerMetricDelta {
  ramBytes: number;
  vramBytes: number;
  peakVramBytes: number;
  cpuBusyMs: number;
  gpuBusyMs: number;
  gpuSubmits: number;
  jsHeapBytes: number | null;
}

export interface TaskTelemetry {
  cpuPercent: number;
  peakCpuPercent: number;
  cpuThreads: number;
  cpuCores: number;
  uiReservedThreads: number;
  ramBytes: number;
  peakRamBytes: number;
  gpuPercent: number;
  peakGpuPercent: number;
  gpuActive: boolean;
  gpuSubmitsPerSec: number;
  vramBytes: number;
  peakVramBytes: number;
  jsHeapBytes: number | null;
}

export function aggregateTelemetry(input: {
  windowMs: number;
  cpuBusyMs: number;
  gpuBusyMs: number;
  gpuSubmits: number;
  activeThreads: number;
  cpuCores: number;
  uiReservedThreads?: number;
  activeGpuCount?: number;
  workerRamBytes: number;
  evidenceBytes: number;
  baseWeightBytes: number;
  vramBytes: number;
  workerPeakVramBytes: number;
  gpuActive: boolean;
  jsHeapBytes: number | null;
  terminal: boolean;
  prevPeakCpu: number;
  prevPeakGpu: number;
  prevPeakRam: number;
  prevPeakVram: number;
}): TaskTelemetry {
  const w = Math.max(100, input.windowMs);
  const cores = Math.max(1, input.cpuCores);
  const gpus = Math.max(1, input.activeGpuCount ?? 1);
  const rawCpu = input.terminal
    ? 0
    : Math.min(100, Math.round((input.cpuBusyMs / (w * cores)) * 100));
  const rawGpu =
    input.terminal || !input.gpuActive
      ? 0
      : Math.min(100, Math.round((input.gpuBusyMs / (w * gpus)) * 100));
  const submitsPerSec =
    input.terminal || !input.gpuActive ? 0 : Math.round((input.gpuSubmits * 1000) / w);
  const liveRam = input.terminal
    ? input.evidenceBytes
    : input.workerRamBytes + input.evidenceBytes + input.baseWeightBytes;
  const liveVram = input.terminal ? 0 : Math.max(0, input.vramBytes);
  return {
    cpuPercent: rawCpu,
    peakCpuPercent: Math.max(input.prevPeakCpu, rawCpu),
    cpuThreads: input.terminal ? 0 : input.activeThreads,
    cpuCores: cores,
    uiReservedThreads: Math.max(0, input.uiReservedThreads ?? 0),
    ramBytes: liveRam,
    peakRamBytes: Math.max(input.prevPeakRam, liveRam),
    gpuPercent: rawGpu,
    peakGpuPercent: Math.max(input.prevPeakGpu, rawGpu),
    gpuActive: input.gpuActive,
    gpuSubmitsPerSec: submitsPerSec,
    vramBytes: liveVram,
    peakVramBytes: Math.max(input.prevPeakVram, liveVram, input.workerPeakVramBytes),
    jsHeapBytes: input.jsHeapBytes,
  };
}
