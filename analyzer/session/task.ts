import {taskSnapshot, terminalStatus} from './task-state';
import {StopReceipt} from './stop-receipt';
import {streamReference} from './reference-stream';
import {BatchCpuBudget, eligibleDevices} from './cpu-budget.ts';
import {devicePlan, usableCost, workloadKey, type DeviceRate, type CostSample} from './routing.ts';
import type {LogInput} from '../../components/logging/store';
import workerpool from 'workerpool';
import {
  arenaLayout,
  BATCH,
  RECORD_WORDS,
  JITTER_VERSION,
} from '../../components/analysis/motion/jitter-core/abi';
import {jitterContextBounds} from '../../components/analysis/motion/jitter';
import type {JitterRoute, JitterAttempt} from '../../components/contracts/types';
import {
  CODEC_ASSETS,
  createWorker,
  inferenceAssets,
  MOTION_ASSETS,
  packedAssets,
  scope,
} from '../../base/assets';
import {parameterErrors, regionParameterErrors, resolveRoiParams} from '../common/parameters';
import {
  aggregateTelemetry,
  allocate,
  modelWeightBytes,
  type Resources,
  type TaskTelemetry,
  type WorkerMetricDelta,
} from '../common/resources';
import {DynamicShardScheduler, type DynamicJob} from './scheduler';
import {finishGpuEvents} from './gpu-events';
import {sha256 as bundledInt8Digest} from '../../components/analysis/detection/adapters/nanodet-int8-plan.json';
import type {TrackRoiInput} from '../../components/analysis/motion/tracker';
import type {Checkpoint, ControlMessage, InferenceReady, Segment} from '../common/protocol';
import {mergeGpuDiagnostic} from '../common/gpu-diagnostics';
import {resolveSelectedAdapters} from '../../components/analysis/motion/webgpu';
import type {InferenceOptions} from '../../components/analysis/detection/engine';
import type {
  DecodeMode,
  DeviceDomain,
  GpuAdapterOption,
  GpuDiagnostic,
  GpuIslandPlan,
  GpuIslandStat,
  ModelSpec,
  MotionEvent,
  Params,
  Recording,
  Region,
  RuntimeTransition,
  Snapshot,
} from '../../components/contracts/types';
import {
  buildRuntimeTransition,
  sanitizeLogText,
  transitionDedupeKey,
} from '../../components/logging/warnings';
import {keysForRange, sampleTimes} from '../../media/indexing/samples';
import {EvidenceLog, type Coverage} from '../../components/results/evidence';

export interface FileProgress {
  id: string;
  name: string;
  duration: number;
  done: number;
  complete: boolean;
  shards: number;
  finished: number;
  active?: {from: number; progress: number}[];
  elapsed?: number;
  eta?: number;
  error?: string;
}

type Status = 'running' | 'cancelling' | 'cancelled' | 'done' | 'failed';
export type TaskPhase =
  | 'preparing'
  | 'running'
  | 'cancelling'
  | 'finalizing'
  | 'done'
  | 'partial'
  | 'cancelled'
  | 'failed';

export interface TaskFault {
  stage: 'preparing' | 'analysis' | 'stopping' | 'finalizing' | 'worker';
  detail: string;
  fileId?: string;
  regions?: number[];
  from?: number;
  shardId?: string;
  device?: string;
  timedOut?: boolean;
}

export interface TaskRuntimeWarning extends RuntimeTransition {
  occurrences: number;
}

export interface TaskState {
  snapshot: Snapshot;
  status: Status;
  phase: TaskPhase;
  files: FileProgress[];
  progress: number;
  /** Last displayed ratio when Stop was clicked. Coverage continues to use committed evidence. */
  progressAtStop?: number;
  elapsed: number;
  eta: number | null;
  count: number;
  events: MotionEvent[];
  message: string;
  resources: Resources;
  accounted: number;
  activeLanes: number;
  activeThreads: number;
  peakLanes: number;
  peakThreads: number;
  backends: {motion: string[]; inference: string[]};
  gpuDiagnostics: {motion?: GpuDiagnostic; inference?: GpuDiagnostic};
  warnings: TaskRuntimeWarning[];
  faults: TaskFault[];
  coverage: Coverage[];
  partial: boolean;
  telemetry: TaskTelemetry;
  deviceAffinity?: DeviceDomain | 'mixed';
  gpuIslandStats?: GpuIslandStat[];
  imported?: {
    sourceFormat: 'html' | 'json' | 'csv';
    provenance?: import('../../components/results/import').ImportedResultsPayload['provenance'];
    fileName: string;
    importedAt: string;
  };
}

export interface LiveTaskStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => TaskState | null;
  set: (state: TaskState | null) => void;
}

export function createLiveTaskStore(): LiveTaskStore {
  let current: TaskState | null = null;
  const listeners = new Set<() => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return current;
    },
    set(next) {
      if (current === next) return;
      current = next;
      for (const listener of listeners) listener();
    },
  };
}

export function newInference(
  model: ModelSpec,
  options: InferenceOptions = {gpu: false, heapBytes: 0, gpuBytes: 0, wasmThreads: 1},
  onTelemetry?: (delta: WorkerMetricDelta) => void,
  onRuntimeEvents?: (transitions: RuntimeTransition[]) => void,
) {
  const worker = createWorker(
    'inference',
    inferenceAssets(
      Boolean(model.liteBytes),
      options.gpu,
      options.disableLiteRt || options.liteRtSkip,
    ),
  );
  let rejectReady: (e: Error) => void = () => {};
  const ready = new Promise<InferenceReady>((resolve, reject) => {
    rejectReady = reject;
    worker.onerror = (e) => reject(new Error(e.message));
    worker.onmessage = ({data}) => {
      if (data.type === 'telemetry') {
        onTelemetry?.(data);
        return;
      }
      if (data.type === 'runtime_event') {
        if (Array.isArray(data.transitions) && data.transitions.length) {
          onRuntimeEvents?.(data.transitions);
        }
        return;
      }
      if (data.type === 'ready')
        resolve({
          backend: data.backend,
          validatedPair: data.validatedPair,
          diagnostic: data.diagnostic,
          initDurationMs: data.initDurationMs,
          transitions: data.transitions,
          gpuAdapter: data.gpuAdapter,
        });
      else if (data.type === 'error') reject(new Error(data.message));
    };
  });
  worker.postMessage({type: 'init', model, options});
  return {
    worker,
    ready,
    adapter: options.gpuAdapter,
    close() {
      rejectReady(new Error('推理已终止'));
      worker.terminate();
    },
  };
}

export interface TaskHooks {
  batchStart: number;
  groupKey?: string;
  profileGpu?: boolean;
  pinnedDevice?: string;
  id: string;
  budget: BatchCpuBudget;
  gpuBudget: (adapter: string) => BatchCpuBudget;
  hostCores: number;
  devices: GpuAdapterOption[];
  gpuReason?: GpuDiagnostic;
  costs: Record<string, CostSample>;
  recordCost: (key: string, sample: CostSample) => void;
  log: (input: LogInput) => void;
  transition: (t: RuntimeTransition) => void;
}
export function startTask(
  files: Recording[],
  regions: Region[],
  params: Params,
  model: ModelSpec,
  mode: DecodeMode,
  update: (s: TaskState) => void,
  hooks: TaskHooks,
) {
  const selected = files.slice(),
    settings: Params = {...params, recallMode: 'high_recall'},
    enabled = structuredClone(regions.filter((r) => r.enabled));
  for (const r of enabled) if (r.params?.recallMode) r.params.recallMode = 'high_recall';
  const usable = selected.filter((f) => !f.error && f.info && f.keys && f.times);
  if (!usable.length || !enabled.length) throw new Error('请选择有效录像并启用检测区域');
  const longest = Math.max(...usable.map((f) => f.info!.duration));
  const issues = [
    ...Object.values(parameterErrors(settings, longest)),
    ...enabled.flatMap((r) =>
      Object.values(regionParameterErrors(r, longest)).map((msg) => `${r.name}: ${msg}`),
    ),
  ];
  if (issues.length) throw new Error(issues.join(' · '));
  const jitterRegions = enabled.filter(
    (r) => resolveRoiParams(r, settings).detectionMode === 'micro_jitter',
  );
  const hasJitter = jitterRegions.length > 0;
  const allJitterOnly = jitterRegions.length === enabled.length;
  const fileRoutes: Record<string, JitterRoute> = Object.create(null);
  const cpuReplays = new Map<string, string>();
  const gpuAttempts = new Map<string, JitterAttempt>();
  const rerouted = new Map<string, DeviceRate>();
  const failedDevices = new Map<string, Set<string>>();
  const candidateCards = resolveSelectedAdapters(
    hooks.devices.filter((d) => !d.software),
    settings.gpuSelection,
  ).candidates;
  const fileBackends = new Map<string, {motion: Set<string>; inference: Set<string>}>();
  const prepareAt = performance.now();
  const schedules = new Map<string, Float64Array>(),
    counts = new Map<string, number>();
  for (const r of usable) {
    const duration = r.info!.duration,
      schedule = sampleTimes(r.times!, duration, settings.interval);
    schedules.set(r.id, schedule);
    counts.set(r.id, schedule.length);
  }

  const scheduleMs = performance.now() - prepareAt;
  const footprints = hasJitter
    ? usable.map((file) => {
        const info = file.info!;
        const frames = counts.get(file.id)!;
        const memory = {
          cpuBytes: 1 << 20,
          gpuBytes: info.width * info.height * 4,
          hostBytes: 1 << 20,
        };
        for (const roi of jitterRegions) {
          const p = resolveRoiParams(roi, settings);
          const b = jitterContextBounds(info.width, info.height, roi, p.haloMarginRatio);
          const l = arenaLayout(b, p, frames, info.timeBase);
          const pixels = b.ctxW * b.ctxH;
          memory.cpuBytes += 4 * (l.words + l.labelWords + pixels);
          memory.gpuBytes +=
            4 * (l.words + l.labelWords + (1 + BATCH) * pixels + (BATCH + 1) * RECORD_WORDS + 1);
          memory.hostBytes += 4 * (pixels + l.initialWords);
        }
        return memory;
      })
    : [];
  const jitterBudget = hasJitter
    ? {
        only: allJitterOnly,
        cpuBytes: Math.max(...footprints.map((v) => v.cpuBytes)),
        gpuBytes: Math.max(...footprints.map((v) => v.gpuBytes)),
        hostBytes: Math.max(...footprints.map((v) => v.hostBytes)),
      }
    : undefined;
  const effectiveSettings =
    hasJitter && mode === 'software' ? {...settings, accelerator: 'cpu' as const} : settings;
  let resources = allocate(usable, model, effectiveSettings, {
    jitter: jitterBudget,
    cpuCores: hooks.hostCores,
    gpuAdapters: hooks.devices,
  });
  if (hasJitter && mode === 'software' && settings.accelerator !== 'cpu')
    resources.gpuReason = {
      code: 'device_affinity_cpu',
      detail: 'Canonical software decode selected',
    };
  const snapshot = taskSnapshot(hooks.id, selected, enabled, settings, model, mode);
  const fileMetaById = new Map(
    selected.map((f) => [
      f.id,
      {fileBytes: f.file.size, relativePath: f.relativePath, camera: f.camera},
    ]),
  );
  const journal = new EvidenceLog(
    snapshot.id,
    enabled,
    resources.limit ? resources.limit - resources.reserved : Infinity,
    {params: settings, fileMeta: fileMetaById},
  );
  const errors = new Map(selected.filter((f) => f.error).map((f) => [f.id, f.error!]));
  const starts = new Map<string, number>(),
    ends = new Map<string, number>();

  let scheduler = new DynamicShardScheduler({
    files: usable.map((r) => ({r, schedule: schedules.get(r.id)!})),
    interval: settings.interval,
    wholeFiles: hasJitter,
    prioritySpeedRatio: settings.prioritySpeedRatio,
    islands: resources.gpuLanePlan ?? [],
    totalLanes: resources.lanes,
  });

  function rebuildScheduler(islands: GpuIslandPlan[], totalLanes: number) {
    scheduler = new DynamicShardScheduler({
      files: usable.map((r) => ({r, schedule: schedules.get(r.id)!})),
      interval: settings.interval,
      wholeFiles: hasJitter,
      prioritySpeedRatio: settings.prioritySpeedRatio,
      islands,
      totalLanes,
    });
  }

  // Live telemetry state (out-of-band from EvidenceLog).
  const cpuCores = resources.cpuCores;
  const gpuAllowed = resources.gpu;
  const baseWeightBytes = allJitterOnly ? 0 : modelWeightBytes(model);
  const shardRam = new Map<string, number>();
  const shardVram = new Map<string, number>();
  const references = new Map<string, ReturnType<typeof streamReference>>();
  let workerPeakVram = 0,
    windowCpuMs = 0,
    windowGpuMs = 0,
    windowGpuSubmits = 0,
    lastJsHeap: number | null = null,
    lastWindowStamp = performance.now(),
    peakCpuPercent = 0,
    peakGpuPercent = 0,
    peakRamBytes = 0,
    peakVramBytes = 0;

  let pool: ReturnType<typeof workerpool.pool> | undefined;
  let activeLoadedGpus: GpuAdapterOption[] = [];
  const observedGpus = new Map<string, GpuAdapterOption>();
  const gpuByFile = new Map<string, GpuAdapterOption>();
  let laneDomain: DeviceDomain = resources.gpu ? 'gpu' : 'cpu';
  const workByDevice: NonNullable<Resources['workByDevice']> = {};
  const stageTimes: Record<string, number> = {scheduleMs};
  let islandDevices: (DeviceRate & GpuIslandPlan)[] = [];
  const actualDevices = new Set<DeviceDomain>();
  const costKey = workloadKey(
    usable[0].info!.width,
    usable[0].info!.height,
    settings.interval,
    usable[0].info!.fps,
    enabled.map((r) =>
      [
        r.params?.detectionMode ?? 'standard',
        Math.round(r.w * 1000),
        Math.round(r.h * 1000),
        JSON.stringify(r.params ?? {}),
        r.targetTypes,
        r.targetColors,
      ].join('/'),
    ),
    allJitterOnly ? JITTER_VERSION : model.digest,
    mode + '/' + Boolean(settings.disableLiteRt),
    resources.cpuLimit,
    settings.maxMemoryMiB,
  );
  const attachPermit = (unitId: string, weight = 1, budget = hooks.budget) => {
    const id = (hooks.groupKey ?? '') + '/' + unitId;
    const channel = new MessageChannel();
    channel.port1.onmessage = ({data}) => {
      if (data === 'acquire')
        budget.acquire(
          id,
          () => channel.port1.postMessage({granted: true, level: budget.level}),
          weight,
        );
      else if (data === 'release') budget.release(id);
    };
    return {
      port: channel.port2,
      close() {
        channel.port1.close();
        budget.release(id);
      },
    };
  };

  const active = new Map<string, {port: MessagePort; stop: () => Promise<void>}>();
  const faults: TaskFault[] = [];
  function fault(input: TaskFault) {
    const detail = sanitizeLogText(input.detail, 512) ?? 'Unknown error';
    faults.push({...input, detail, regions: enabled.map((r) => r.number)});
    hooks.log({
      level: 'error',
      category: 'task',
      event:
        input.stage === 'analysis' && input.fileId
          ? 'task.file.error'
          : 'task.' + input.stage + '.error',
      taskId: snapshot.id,
      fileId: input.fileId,
      shardId: input.shardId,
      messageZh: '检测故障 · ' + detail,
      messageEn: 'Analysis error · ' + detail,
      meta: {
        device: input.device,
        from: input.from,
        stage: input.stage,
        regions: enabled.map((r) => r.number).join(', '),
        fileName: input.fileId ? selected.find((r) => r.id === input.fileId)?.file.name : undefined,
      },
    });
  }
  const motion = new Set<string>(),
    prediction = new Set<string>();
  let motionDiag: GpuDiagnostic | undefined = resources.gpuReason,
    inferenceDiag: GpuDiagnostic | undefined = resources.gpuReason;
  let peakLanes = 0,
    peakThreads = 0;
  const started = performance.now(),
    total = usable.reduce((sum, r) => sum + r.info!.duration, 0);
  let state: Status | 'finalizing' = 'running',
    phase: TaskPhase = 'preparing',
    message = '准备本地计算资源',
    events: MotionEvent[] = [],
    termination: Promise<void> | undefined;

  const warningsByKey = new Map<string, TaskRuntimeWarning>();
  const loggedInitKeys = new Set<string>();
  let warningsList: TaskRuntimeWarning[] = [];

  function recordTransitions(items?: RuntimeTransition[]) {
    if (!items?.length) return;
    let changed = false;
    for (const raw of items) {
      const t: RuntimeTransition = {
        ...raw,
        taskId: raw.taskId ?? snapshot.id,
        modelName: raw.modelName ?? model.name,
      };
      const key =
        transitionDedupeKey(t) + (t.phase === 'runtime' ? '/' + (t.shardId ?? t.fileId ?? '') : '');
      const existing = warningsByKey.get(key);
      if (existing) {
        existing.occurrences++;
        warningsByKey.set(key, {...existing});
      } else {
        warningsByKey.set(key, {...t, occurrences: 1});
      }
      changed = true;
      // Log every mid-run transition; deduplicate identical preflight/init transitions across shards.
      if (t.phase === 'runtime') {
        hooks.transition(t);
      } else if (!loggedInitKeys.has(key)) {
        loggedInitKeys.add(key);
        hooks.transition(t);
      }
    }
    if (changed) {
      warningsList = [...warningsByKey.values()];
      publish();
    }
  }

  function recordPreflightWarnings(res: Resources) {
    const items: RuntimeTransition[] = [];
    if (settings.accelerator !== 'cpu' && !res.gpu && res.gpuReason?.code === 'budget_exceeded') {
      const detail =
        res.gpuReason.requiredMiB && res.gpuReason.limitMiB
          ? `budget ${res.gpuReason.limitMiB} MiB < required ~${res.gpuReason.requiredMiB} MiB`
          : undefined;
      items.push(
        buildRuntimeTransition({
          domain: 'inference',
          kind: 'gpu_to_cpu',
          phase: 'preflight',
          fromRuntime: 'WebGPU',
          toRuntime: 'CPU / WASM',
          fromDevice: 'gpu',
          toDevice: 'cpu',
          reasonCode: 'budget_exceeded',
          reasonDetail: detail,
          taskId: snapshot.id,
          modelName: model.name,
        }),
      );
    }
    if (res.liteRtSkip === 'budget_exceeded') {
      items.push(
        buildRuntimeTransition({
          domain: 'inference',
          kind: 'runtime_switch',
          phase: 'preflight',
          fromRuntime: 'WebGPU / LiteRT',
          toRuntime: 'WebGPU / ORT',
          fromDevice: 'gpu',
          toDevice: 'gpu',
          reasonCode: 'budget_exceeded',
          taskId: snapshot.id,
          modelName: model.name,
        }),
      );
    }
    if (!allJitterOnly && !res.opencv && res.limit > 0) {
      items.push(
        buildRuntimeTransition({
          domain: 'opencv',
          kind: 'opencv_fallback',
          phase: 'preflight',
          fromRuntime: 'OpenCV WASM',
          toRuntime: '纯结构校验',
          reasonCode: 'opencv_budget',
          taskId: snapshot.id,
        }),
      );
    }
    recordTransitions(items);
  }

  hooks.log({
    level: 'action',
    category: 'task',
    event: 'task.start',
    messageZh: `启动批量检测：${usable.length} 个录像、${enabled.length} 个启用区域、模型 ${model.name}`,
    messageEn: `Started batch detection: ${usable.length} video(s), ${enabled.length} active ROI(s), model ${model.name}`,
    fromState: 'idle',
    toState: 'preparing',
    taskId: snapshot.id,
    modelId: model.id,
    meta: {
      files: usable.length,
      regions: enabled.length,
      modelName: model.name,
      accelerator: settings.accelerator,
      disableLiteRt: Boolean(settings.disableLiteRt),
      cpuLimit: resources.cpuLimit,
      lanes: resources.lanes,
      maxCpuCores: settings.maxCpuCores,
      maxMemoryMiB: settings.maxMemoryMiB,
      interval: settings.interval,
      wholeFiles: hasJitter,
      prioritySpeedRatio: settings.prioritySpeedRatio,
      minimum: settings.minimum,
    },
  });
  recordPreflightWarnings(resources);

  function publish() {
    const now = performance.now();
    const elapsed = (now - started) / 1000;
    const progress: FileProgress[] = selected.map((r) => {
      const jobs = scheduler.fileJobs(r.id),
        duration = r.info?.duration ?? 0,
        done = Math.min(
          duration,
          jobs.reduce((sum, j) => sum + j.done, 0),
        );
      const begin = starts.get(r.id),
        spent = begin === undefined ? 0 : ((ends.get(r.id) ?? now) - begin) / 1000;
      return {
        id: r.id,
        name: r.file.name,
        duration,
        done,
        complete: !errors.has(r.id) && jobs.length > 0 && scheduler.isFileComplete(r.id),
        shards: jobs.length,
        finished: jobs.filter((j) => j.complete).length,
        error: errors.get(r.id),
        elapsed: spent,
        eta:
          state === 'running' && done > 0 && done < duration
            ? (spent * (duration - done)) / done
            : undefined,
        active: jobs
          .filter((j) => active.has(j.id))
          .map((j) => ({from: j.begin, progress: j.done / Math.max(1e-6, j.end - j.begin)})),
      };
    });
    const ratio = Math.min(1, progress.reduce((sum, f) => sum + f.done, 0) / total);
    const status = state === 'finalizing' ? 'running' : state;
    const terminal = terminalStatus(status);
    const poolSize = pool?.stats().totalWorkers ?? 0;
    const activeLanes = terminal ? 0 : active.size;
    const referenceWorkers = [...references.values()].reduce(
      (n, stream) => n + stream.workers(),
      0,
    );
    const activeThreads = terminal ? 0 : poolSize * resources.wasmThreads + referenceWorkers;
    peakLanes = Math.max(peakLanes, activeLanes);
    peakThreads = Math.max(peakThreads, activeThreads);

    const windowMs = Math.max(100, now - lastWindowStamp);
    const mainJsHeap =
      typeof (performance as any).memory?.usedJSHeapSize === 'number'
        ? (performance as any).memory.usedJSHeapSize
        : null;
    const liveWorkerRam =
      [...shardRam.values()].reduce((a, b) => a + b, 0) +
      [...references.values()].reduce((n, r) => n + r.bytes(), 0);
    const liveVram = [...shardVram.values()].reduce((a, b) => a + b, 0);
    const routes = Object.values(fileRoutes);
    const actualDomains = new Set(
      routes.map((route) => (route.backend === 'webgpu' ? ('gpu' as const) : ('cpu' as const))),
    );
    const domains = actualDomains.size ? actualDomains : actualDevices;
    const actualDomain =
      domains.size === 1 ? [...domains][0] : domains.size > 1 ? ('mixed' as const) : undefined;
    resources.loadedGpus = [...observedGpus.values()];
    if (terminal) {
      resources.gpuLanePlan = resources.loadedGpus.map((adapter, rank) => {
        const planned = islandDevices.find((d) => d.adapter?.id === adapter.id);
        const lanes = planned?.lanes ?? Math.max(1, Math.min(resources.lanes, peakLanes));
        return {
          gpuId: adapter.id,
          label: adapter.label,
          rank,
          lanes,
          weight: planned?.weight ?? 1,
          score: adapter.score,
        };
      });
    }
    resources.deviceAffinity = actualDomain;
    resources.peakCpuPermits = hooks.budget.peak;
    resources.foregroundLevel = hooks.budget.level;
    resources.foregroundWaitMs = hooks.budget.waitMs;
    resources.foregroundReason = hooks.budget.reason || hooks.budget.lastReason;
    resources.foregroundThrottleMs = hooks.budget.throttleMs;
    resources.workByDevice = {...workByDevice};
    resources.stageTimes = {...stageTimes};
    const currentBackends = hasJitter
      ? {
          motion: [...new Set([...fileBackends.values()].flatMap((row) => [...row.motion]))],
          inference: [...new Set([...fileBackends.values()].flatMap((row) => [...row.inference]))],
        }
      : {motion: [...motion], inference: [...prediction]};
    const visibleResources = hasJitter
      ? {
          ...resources,
          jitterFiles: {...fileRoutes},
          jitterRegions: Object.fromEntries(
            Object.entries(fileRoutes).map(([id, route]) => [
              id,
              Object.fromEntries(jitterRegions.map((r) => [r.id, route])),
            ]),
          ),
          deviceAffinity: actualDomain,
          gpu: actualDomain === 'cpu' ? false : resources.gpu,
        }
      : resources;
    const gpuActive =
      hasJitter && routes.length
        ? routes.some((row) => row.backend === 'webgpu')
        : [...motion].some((b) => b.startsWith('WebGPU')) ||
          [...prediction].some((b) => b.startsWith('WebGPU')) ||
          liveVram > 0;
    const activeGpuCount = Math.max(1, activeLoadedGpus.length);
    const telemetry = aggregateTelemetry({
      windowMs,
      cpuBusyMs: windowCpuMs,
      gpuBusyMs: windowGpuMs,
      gpuSubmits: windowGpuSubmits,
      activeThreads,
      cpuCores,
      uiReservedThreads: resources.uiReservedThreads,
      activeGpuCount,
      workerRamBytes: liveWorkerRam,
      evidenceBytes: journal.bytes,
      baseWeightBytes,
      vramBytes: liveVram,
      workerPeakVramBytes: workerPeakVram,
      gpuActive,
      jsHeapBytes: mainJsHeap ?? lastJsHeap,
      terminal,
      prevPeakCpu: peakCpuPercent,
      prevPeakGpu: peakGpuPercent,
      prevPeakRam: peakRamBytes,
      prevPeakVram: peakVramBytes,
    });
    peakCpuPercent = telemetry.peakCpuPercent;
    peakGpuPercent = telemetry.peakGpuPercent;
    peakRamBytes = telemetry.peakRamBytes;
    peakVramBytes = telemetry.peakVramBytes;
    if (windowMs >= 250 || terminal) {
      lastWindowStamp = now;
      windowCpuMs = 0;
      windowGpuMs = 0;
      windowGpuSubmits = 0;
    }

    update({
      snapshot,
      activeLanes,
      activeThreads,
      peakLanes,
      peakThreads,
      status,
      phase,
      files: progress,
      progress: ratio,
      elapsed,
      eta: state === 'running' && ratio > 0 ? (elapsed * (1 - ratio)) / ratio : null,
      count:
        state === 'running' || state === 'cancelling'
          ? journal.count(settings.minimum)
          : events.length,
      events,
      message,
      resources: visibleResources,
      accounted: resources.reserved + journal.bytes,
      backends: currentBackends,
      gpuDiagnostics: {motion: motionDiag, inference: inferenceDiag},
      warnings: warningsList,
      faults,
      coverage: terminal ? journal.coverage() : [],
      partial: state === 'cancelled' || state === 'failed' || errors.size > 0 || faults.length > 0,
      telemetry,
      deviceAffinity: actualDomain,
      gpuIslandStats: visibleResources.gpu
        ? scheduler
            .stats()
            .filter((row) => islandDevices.some((d) => d.domain === 'gpu' && d.id === row.gpuId))
        : undefined,
    });
  }

  let periodicAt = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    if (hooks.budget.level > 0 && now - periodicAt < (hooks.budget.level === 3 ? 2000 : 1000))
      return;
    periodicAt = now;
    publish();
  }, 350);
  function stop(
    terminal: 'cancelled' | 'done' | 'failed',
    reason: string,
    finalPhase: TaskPhase = terminal,
  ) {
    if (termination) return termination;
    const prevPhase = phase;
    const drainStart = performance.now();
    if (terminal === 'cancelled') {
      hooks.log({
        level: 'action',
        category: 'task',
        event: 'task.cancel',
        messageZh: '用户取消批量检测，正在保留已检出事件',
        messageEn: 'User cancelled batch detection; preserving confirmed events',
        fromState: prevPhase,
        toState: 'cancelling',
        taskId: snapshot.id,
      });
    }
    if (terminal === 'failed' && !faults.length) {
      fault({stage: prevPhase === 'preparing' ? 'preparing' : 'analysis', detail: reason});
    }
    state = terminal === 'cancelled' ? 'cancelling' : 'finalizing';
    phase = state;
    message = terminal === 'cancelled' ? '正在停止，正在整理已检测结果' : '正在汇总结果';
    const outstanding = [...active.values()].map((lane) => lane.stop());
    termination = (async () => {
      await Promise.all(outstanding);
      clearInterval(timer);
      active.clear();
      shardRam.clear();
      shardVram.clear();
      await pool?.terminate(true).catch(() => {});
      // Allow the page to present the non-terminal state before synchronous tracking.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      try {
        const deviceJobs: TrackRoiInput[] | undefined =
          settings.accelerator === 'gpu' && !allJitterOnly ? [] : undefined;
        events = await hooks.budget.run((hooks.groupKey ?? '') + '/merge', () =>
          journal.finish(
            settings.minimum,
            terminal !== 'done',
            counts,
            new Set(errors.keys()),
            deviceJobs,
          ),
        );
        if (deviceJobs?.length) {
          const before = performance.now();
          const priorErrors = new Map(errors);
          const found = await finishGpuEvents(
            deviceJobs,
            hooks.budget,
            hooks.gpuBudget,
            candidateCards,
            gpuByFile,
            errors,
            resources.limit
              ? Math.max(0, resources.limit - journal.bytes - 48 * 1048576)
              : Infinity,
            terminal === 'cancelled',
          );
          for (const [fileId, detail] of errors) {
            if (priorErrors.get(fileId) !== detail)
              fault({stage: 'finalizing', fileId, device: 'GPU', detail});
          }
          for (const event of found) events.push(event);
          events.sort(
            (a, b) =>
              a.fileName.localeCompare(b.fileName) ||
              a.start - b.start ||
              a.number - b.number ||
              (a.trackId ?? a.id).localeCompare(b.trackId ?? b.id),
          );
          stageTimes.gpuTrackingWallMs = performance.now() - before;
          if (terminal === 'done' && errors.size) {
            if (errors.size === selected.length) {
              terminal = 'failed';
              finalPhase = 'failed';
              reason = '分析失败 · ' + [...errors.values()][0];
            } else {
              finalPhase = 'partial';
              reason = '分析结束，部分文件未完成';
            }
          }
        }
      } catch (error) {
        fault({stage: 'finalizing', detail: String(error)});
        if (terminal !== 'cancelled') {
          terminal = 'failed';
          finalPhase = 'failed';
          reason = '分析失败 · 结果汇总异常';
        }
      }
      state = terminal;
      phase = finalPhase;
      message = reason;
      const totalMs = performance.now() - started;
      const drainMs = performance.now() - drainStart;
      hooks.log({
        level: terminal === 'failed' ? 'error' : 'state',
        category: 'task',
        event: 'task.' + finalPhase,
        messageZh: `批量检测结束（${reason}）：检出 ${events.length} 条事件，警示 ${warningsList.length} 条`,
        messageEn: `Batch detection finished (${finalPhase}): ${events.length} event(s), ${warningsList.length} warning(s)`,
        durationMs: totalMs,
        fromState: prevPhase,
        toState: finalPhase,
        taskId: snapshot.id,
        modelId: model.id,
        meta: {
          events: events.length,
          warnings: warningsList.length,
          errors: errors.size,
          drainMs: Math.round(drainMs * 10) / 10,
          motionBackends: [...motion].join(', '),
          inferenceBackends: [...prediction].join(', '),
          peakThreads,
          peakLanes,
        },
      });
      publish();
    })();
    publish();
    return termination;
  }

  async function dispatchIsland(islandIndex: number) {
    while (state === 'running') {
      if (hooks.budget.level >= 3) {
        await new Promise((resolve) => setTimeout(resolve, 35));
        continue;
      }
      const j: DynamicJob | null = scheduler.nextChunk(islandIndex);
      if (!j) {
        // A still-running file can restart from zero after a device loss.
        if (!scheduler.hasUnstartedWork() && !active.size) break;
        // Another device is faster right now. Remain available if its throughput changes.
        await new Promise((resolve) => setTimeout(resolve, 35));
        continue;
      }
      const r = j.r;
      if (errors.has(r.id)) {
        scheduler.abortChunk(islandIndex, j.id);
        continue;
      }
      const chunkStartMs = performance.now();
      if (!starts.has(r.id)) {
        starts.set(r.id, chunkStartMs);
        hooks.log({
          level: 'state',
          category: 'task',
          event: 'task.file.start',
          messageZh: `开始分析录像：${r.relativePath || r.file.name}`,
          messageEn: `Started analyzing video: ${r.relativePath || r.file.name}`,
          taskId: snapshot.id,
          fileId: r.id,
          meta: {
            fileName: r.file.name,
            island: islandIndex,
            deviceDomain: (rerouted.get(r.id) ?? islandDevices[islandIndex]).domain,
          },
        });
      }
      const replay = cpuReplays.get(r.id);
      const device = rerouted.get(r.id) ?? islandDevices[islandIndex];
      const fileDomain: DeviceDomain = device.domain;
      const inferenceDomain: DeviceDomain = device.inferenceDomain ?? fileDomain;
      const ctrl = new MessageChannel();
      const receipt = new StopReceipt();
      const location = {
        fileId: r.id,
        shardId: j.id,
        from: j.begin,
        device: device.inferenceDomain
          ? [fileDomain, inferenceDomain]
              .map((d) => (d === 'cpu' ? 'CPU' : device.adapter!.label))
              .join(' → ')
          : (device.adapter?.label ?? 'CPU'),
      };
      journal.open(j.id, r.id, r.file.name, j.from, j.to);

      const observed = {motion: new Set<string>(), inference: new Set<string>()};
      if (hasJitter) fileBackends.set(r.id, observed);
      const applyCheckpoint = (m: Checkpoint) => {
        if (!journal.apply(m)) return;
        receipt.committed();
        if (
          device.adapter &&
          ((m.type === 'jitter_route' && m.route.backend === 'webgpu') ||
            ((m.type === 'motion' || m.type === 'classified') && m.backend.startsWith('WebGPU')))
        ) {
          observedGpus.set(device.adapter.id, device.adapter);
          gpuByFile.set(r.id, device.adapter);
        }
        if (m.type === 'jitter_route') {
          const fallback =
            cpuReplays.get(r.id) ??
            (m.route.backend === 'cpu' && settings.accelerator !== 'cpu'
              ? (resources.gpuReason?.detail ?? resources.gpuReason?.code)
              : undefined);
          fileRoutes[r.id] = {...m.route, fallback, gpuAttempt: gpuAttempts.get(r.id)};
        } else if (m.type === 'motion') {
          j.done = Math.min(j.end - j.begin, Math.max(0, m.time - j.begin));
          motion.add(m.backend);
          observed.motion.add(m.backend);
          motionDiag = mergeGpuDiagnostic(motionDiag, m.diagnostic);
          if (m.inferenceDiagnostic)
            inferenceDiag = mergeGpuDiagnostic(inferenceDiag, m.inferenceDiagnostic);
        } else if (m.type === 'classified') {
          prediction.add(m.backend);
          observed.inference.add(m.backend);
          inferenceDiag = mergeGpuDiagnostic(inferenceDiag, m.diagnostic);
        } else if (m.type === 'stopped' || m.type === 'done') {
          receipt.finish();
        }
      };

      const consume = (m: ControlMessage) => {
        if (!scheduler.isCurrent(j)) {
          if (
            m.taskId === snapshot.id &&
            m.shardId === j.id &&
            (m.type === 'stopped' ||
              m.type === 'done' ||
              (m.type === 'batch' &&
                m.items.some((x) => x.type === 'stopped' || x.type === 'done')))
          )
            receipt.finish();
          return;
        }
        if (
          (state !== 'running' && state !== 'cancelling' && state !== 'finalizing') ||
          !active.has(j.id) ||
          !scheduler.isCurrent(j) ||
          m.taskId !== snapshot.id ||
          m.shardId !== j.id
        )
          return;
        if (m.type === 'runtime_event') {
          recordTransitions(m.transitions);
          return;
        }
        if (m.type === 'telemetry') {
          if (m.closed) {
            shardRam.delete(j.id);
            shardVram.delete(j.id);
          } else {
            shardRam.set(j.id, m.ramBytes);
            shardVram.set(j.id, m.vramBytes);
          }
          workerPeakVram = Math.max(workerPeakVram, m.peakVramBytes);
          windowCpuMs += m.cpuBusyMs;
          windowGpuMs += m.gpuBusyMs;
          windowGpuSubmits += m.gpuSubmits;
          if (m.jsHeapBytes !== null) lastJsHeap = m.jsHeapBytes;
          return;
        }
        try {
          if (m.type === 'batch') {
            for (const item of m.items) {
              if (
                (state !== 'running' && state !== 'cancelling' && state !== 'finalizing') ||
                !active.has(j.id) ||
                item.taskId !== snapshot.id ||
                item.shardId !== j.id
              )
                break;
              applyCheckpoint(item);
            }
          } else {
            applyCheckpoint(m);
          }
        } catch (e) {
          fault({
            ...location,
            stage: state === 'running' ? 'analysis' : 'stopping',
            detail: String(e),
          });
          if (state === 'running') void stop('failed', String((e as Error).message));
        }
      };
      let evidenceQueue = Promise.resolve();
      ctrl.port1.onmessage = ({data}: {data: ControlMessage}) => {
        if (data.taskId !== snapshot.id || data.shardId !== j.id || !active.has(j.id)) return;
        if (data.type === 'telemetry' || data.type === 'runtime_event') {
          if (state === 'running') consume(data);
          return;
        }
        // Freeze at the coordinator's receive boundary. Only an acknowledgement
        // can follow the queued prefix once stop() has closed admissions.
        if (state !== 'running') {
          const items = data.type === 'batch' ? data.items : [data];
          if (
            items.some(
              (item) =>
                item.taskId === snapshot.id &&
                item.shardId === j.id &&
                (item.type === 'stopped' || item.type === 'done'),
            )
          ) {
            void evidenceQueue.then(() => receipt.finish());
          }
          return;
        }
        evidenceQueue = evidenceQueue
          .then(async () => {
            if (!active.has(j.id)) return;
            await hooks.budget.run((hooks.groupKey ?? '') + '/' + j.id + '/evidence', () =>
              consume(data),
            );
          })
          .catch((e) => {
            if (state === 'running') void stop('failed', String(e));
          });
      };
      const sample = schedules.get(r.id)!.slice(j.leadFrom, j.maxTo);
      const shardKeys = sample.length
        ? keysForRange(r.keys!, sample[0], sample[sample.length - 1])
        : r.keys!;
      const permit = attachPermit(j.id, inferenceDomain === 'cpu' ? resources.wasmThreads : 1);
      const gpuPermit =
        device.adapter && (fileDomain === 'gpu' || inferenceDomain === 'gpu')
          ? attachPermit(j.id + '/gpu', 1, hooks.gpuBudget(device.adapter.id))
          : undefined;
      const transfer: Transferable[] = [ctrl.port2, sample.buffer, permit.port];
      if (gpuPermit) transfer.push(gpuPermit.port);
      const refStream =
        allJitterOnly && fileDomain === 'gpu' && resources.cpuLimit > 1 && !resources.limit
          ? streamReference(
              {id: r.id, file: r.file, info: r.info!, keys: shardKeys},
              enabled,
              // Retain the coordinator schedule. The segment buffer below transfers ownership.
              schedules.get(r.id)!,
              resources.cpuLimit,
              attachPermit,
              (ms) => {
                windowCpuMs += ms;
              },
              settings.interval < 5,
            )
          : undefined;
      if (refStream) {
        transfer.push(refStream.port);
        references.set(j.id, refStream);
      }
      const useLocalModel = !allJitterOnly;
      const assetKeys = [
        ...CODEC_ASSETS,
        ...(hasJitter ? ['jitter'] : []),
        ...(resources.opencv ? MOTION_ASSETS : []),
        ...(useLocalModel
          ? inferenceAssets(
              Boolean(model.liteBytes),
              inferenceDomain === 'gpu',
              settings.disableLiteRt || inferenceDiag?.liteRtReason || resources.liteRtSkip,
            )
          : []),
      ];
      const shardGpu =
        fileDomain === 'gpu' || inferenceDomain === 'gpu' ? device.adapter : undefined;
      const payload: Segment = {
        taskId: snapshot.id,
        shardId: j.id,
        file: {id: r.id, file: r.file, info: r.info!, keys: shardKeys},
        from: j.from,
        to: j.to,
        leadFrom: j.leadFrom,
        maxTo: j.maxTo,
        lookback: j.lookback,
        begin: j.begin,
        end: j.end,
        sampleTimes: sample,
        regions: enabled,
        params: settings,
        mode: replay ? 'software' : mode,
        resources:
          fileDomain === 'cpu'
            ? {
                ...resources,
                gpu: false,
                deviceAffinity: 'cpu',
                gpuReason: replay
                  ? {code: 'device_affinity_cpu', detail: replay}
                  : (resources.gpuReason ?? {code: 'disabled_by_user'}),
              }
            : {...resources, gpu: true, deviceAffinity: 'gpu', gpuReason: undefined},
        model: useLocalModel ? model : undefined,
        liteRtSkip: inferenceDiag?.liteRtReason ?? resources.liteRtSkip,
        gpuAdapter: shardGpu,
        deviceDomain: fileDomain,
        inferenceDomain,
        control: ctrl.port2,
        cpuPermit: permit.port,
        gpuPermit: gpuPermit?.port,
        referencePort: refStream?.port,
        profileGpu: hooks.profileGpu,
        assets: packedAssets(assetKeys),
      };
      let referenceClosed: Promise<void> | undefined;
      const closeReference = () => (referenceClosed ??= refStream?.close());
      let isolated = false;
      try {
        const operation = pool!.exec('analyze', [payload], {transfer});
        active.set(j.id, {
          port: ctrl.port1,
          async stop() {
            ctrl.port1.postMessage('stop');
            // A stuck decoder or GPU must not hold the last grant needed to
            // consume the accepted checkpoints or merge the other recordings.
            permit.close();
            gpuPermit?.close();
            const closing = closeReference();
            const received = await receipt.wait();
            ctrl.port1.close();
            if (!received) {
              isolated = true;
              active.delete(j.id);
              operation.cancel();
              if (scheduler.isCurrent(j)) {
                const detail = 'Worker 停止回执超时（连续 15 秒无进展）';
                errors.set(r.id, detail);
                fault({...location, stage: 'stopping', timedOut: true, detail});
                publish();
              }
            }
            await closing;
          },
        });
        const outcome = await operation;
        if (outcome?.stageMs)
          for (const [k, ms] of Object.entries(outcome.stageMs as Record<string, number>))
            stageTimes[k] = (stageTimes[k] ?? 0) + ms;
        if (outcome?.retryCpu) {
          if (outcome.attempt) gpuAttempts.set(r.id, outcome.attempt);
          throw Error('jitter-replay: ' + outcome.reason);
        }
        await receipt.done;
        if (state === 'running' && scheduler.isCurrent(j)) {
          j.complete = true;
          j.done = j.end - j.begin;
          const wallSec = (performance.now() - chunkStartMs) / 1000;
          scheduler.completeChunk(islandIndex, j, wallSec);
          const id = device.id;
          const done = (workByDevice[id] ??= {units: 0, samples: 0, elapsedMs: 0});
          done.units++;
          done.samples += j.to - j.from;
          done.elapsedMs += wallSec * 1000;
          done.firstStartMs = Math.min(
            done.firstStartMs ?? Infinity,
            chunkStartMs - hooks.batchStart,
          );
          done.lastFinishMs = performance.now() - hooks.batchStart;
          actualDevices.add(fileDomain);
          if (!allJitterOnly && fileDomain === 'gpu' && settings.accelerator !== 'gpu')
            actualDevices.add('cpu');
          if (outcome?.calls) actualDevices.add(inferenceDomain);
          if (!replay && wallSec > 0) {
            const key = costKey + id;
            const previous = hooks.costs[key];
            hooks.recordCost(key, {
              rate: previous
                ? previous.rate * 0.65 + ((j.to - j.from) / wallSec) * 0.35
                : (j.to - j.from) / wallSec,
              startupMs: previous?.startupMs ?? 0,
              recorded: Date.now(),
              inferenceRate: outcome?.calls
                ? (outcome.calls * 1000) / Math.max(0.01, outcome.inferMs)
                : previous?.inferenceRate,
              decodeMsPerFrame:
                Math.min(
                  wallSec * 1000,
                  outcome?.decodeMs + (outcome?.stageMs?.referenceDecode ?? 0),
                ) / Math.max(1, j.to - j.from),
            });
          }
          if (scheduler.isFileComplete(r.id)) {
            const finishedAt = performance.now();
            ends.set(r.id, finishedAt);
            const fileMs = finishedAt - (starts.get(r.id) ?? finishedAt);
            const route = fileRoutes[r.id];
            const comparison = route?.gpuAttempt ?? route;
            const grayMismatchFrames = comparison?.grayMismatchFrames;
            hooks.log({
              level: 'state',
              category: 'task',
              event: 'task.file.done',
              messageZh:
                `录像分析完成：${r.relativePath || r.file.name}` +
                (grayMismatchFrames ? ` · 灰度差异 ${grayMismatchFrames} 帧` : ''),
              messageEn:
                `Finished analyzing video: ${r.relativePath || r.file.name}` +
                (grayMismatchFrames ? ` · Gray mismatch in ${grayMismatchFrames} frame(s)` : ''),
              durationMs: fileMs,
              taskId: snapshot.id,
              fileId: r.id,
              meta: {
                fileName: r.file.name,
                shards: scheduler.fileJobs(r.id).length,
                ...(grayMismatchFrames === undefined
                  ? {}
                  : {
                      verifiedFrames: comparison.verifiedFrames,
                      grayMismatchFrames,
                      firstGrayMismatchSample: comparison.firstGrayMismatchSample,
                    }),
              },
            });
          }
        } else {
          scheduler.abortChunk(islandIndex, j.id);
        }
      } catch (e) {
        scheduler.abortChunk(islandIndex, j.id);
        if (termination && !isolated && active.has(j.id) && scheduler.isCurrent(j)) {
          fault({...location, stage: 'stopping', detail: String(e)});
        }
        if (state === 'running' && scheduler.isCurrent(j)) {
          const errText = e instanceof Error ? e.message || e.name : String(e);
          // A retry starts from clean file-local state. Other files and ROI groups keep their evidence.
          const tried = failedDevices.get(r.id) ?? new Set<string>();
          tried.add(device.id);
          if (device.adapter) tried.add(device.adapter.id);
          if (
            device.adapter &&
            /device.*lost|lost.*device/i.test(errText) &&
            islandDevices[islandIndex].adapter?.id === device.adapter.id
          )
            scheduler.deviceLost(islandIndex);
          failedDevices.set(r.id, tried);
          const alternatives: DeviceRate[] =
            gpuAllowed && settings.accelerator !== 'cpu'
              ? candidateCards
                  .filter((card) => !tried.has(card.id))
                  .map((adapter) => ({
                    domain: 'gpu',
                    id: adapter.id,
                    adapter,
                    rate: 1,
                    startupMs: 0,
                  }))
              : [];
          if (
            settings.accelerator !== 'gpu' &&
            (fileDomain === 'gpu' || inferenceDomain === 'gpu') &&
            !tried.has('cpu')
          )
            alternatives.push({domain: 'cpu', id: 'cpu', rate: 1, startupMs: 0});
          // Re-rank with the failed device removed. An unmeasured spare card still
          // gets a serial initialization attempt before falling back to CPU.
          const measured = alternatives.flatMap((d) => {
            const cost = hooks.costs[costKey + d.id];
            return usableCost(cost) ? [{...d, ...cost}] : [];
          });
          const target =
            measured.length === alternatives.length
              ? eligibleDevices(measured, settings.accelerator, settings.prioritySpeedRatio)[0]
              : alternatives[0];
          if (target && scheduler.restartFile(j)) {
            const detail = errText.replace(/^.*?jitter-replay: /, '').slice(0, 512);
            rerouted.set(r.id, target);
            if (target.domain === 'cpu') cpuReplays.set(r.id, detail);
            journal.discardFile(r.id);
            fileBackends.delete(r.id);
            delete fileRoutes[r.id];
            for (const [id, running] of active)
              if (id !== j.id && id.startsWith(r.id + '/')) running.port.postMessage('stop');
            recordTransitions([
              buildRuntimeTransition({
                domain: 'motion',
                kind: target.domain === 'cpu' ? 'gpu_to_cpu' : 'runtime_switch',
                phase: 'runtime',
                fromRuntime: hasJitter ? 'WebGPU Q31' : (device.adapter?.label ?? device.id),
                toRuntime: target.adapter?.label ?? (hasJitter ? 'WASM Q31' : 'CPU/WASM'),
                adapter: device.adapter?.label,
                fromDevice: fileDomain,
                toDevice: target.domain,
                shardId: j.id,
                reasonCode: /device.*lost|lost.*device/i.test(detail)
                  ? 'device_lost'
                  : target.domain === 'cpu'
                    ? 'device_affinity_cpu'
                    : 'init_failed',
                reasonDetail: detail,
                fileId: r.id,
                taskId: snapshot.id,
              }),
            ]);
            continue;
          }
          errors.set(r.id, sanitizeLogText(errText, 512) ?? 'Unknown error');
          scheduler.markFileFailed(r.id);
          fault({...location, stage: 'analysis', detail: errText});
        }
      } finally {
        shardRam.delete(j.id);
        shardVram.delete(j.id);
        await closeReference();
        references.delete(j.id);
        gpuPermit?.close();
        permit.close();
        await evidenceQueue;
        ctrl.port1.close();
        receipt.finish();
        active.delete(j.id);
      }
      if (state === 'running') publish();
    }
  }

  async function analysisPool() {
    if (pool) return pool;
    const workerSource = await scope.__deskWorkerSource!('analysis');
    if (state !== 'running') return undefined;
    pool = workerpool.pool(workerSource, {
      maxWorkers: resources.lanes,
      workerType: 'web',
      workerOpts: {type: 'classic'},
    });
    return pool;
  }

  async function execute() {
    try {
      const src = await analysisPool();
      if (!src || state !== 'running') return;
      const physical = resources.gpu
        ? resolveSelectedAdapters(
            hooks.devices.filter((a) => !a.software),
            settings.gpuSelection,
          ).candidates
        : [];
      const gpuOptions = physical;
      let devices: DeviceRate[] = gpuOptions.map((adapter) => ({
        id: adapter.id,
        adapter,
        domain: 'gpu' as const,
        rate: 1,
        startupMs: 0,
      }));
      if (settings.accelerator !== 'gpu')
        devices.push({id: 'cpu', domain: 'cpu', rate: 1, startupMs: 0});
      if (!hasJitter && settings.accelerator !== 'gpu' && settings.accelerator !== 'cpu') {
        for (const adapter of gpuOptions) {
          devices.push({
            id: adapter.id + '/cpu-inference',
            domain: 'gpu',
            adapter,
            inferenceDomain: 'cpu',
            rate: 1,
            startupMs: 0,
          });
          devices.push({
            id: 'cpu/' + adapter.id,
            domain: 'cpu',
            adapter,
            inferenceDomain: 'gpu',
            rate: 1,
            startupMs: 0,
          });
        }
      }
      if (hooks.pinnedDevice) devices = devices.filter((d) => d.id === hooks.pinnedDevice);
      if (!devices.length) {
        motionDiag = resources.gpuReason ?? hooks.gpuReason ?? {code: 'no_adapter'};
        throw Error(
          '仅 GPU 模式需要可用的物理 WebGPU 设备与兼容的解码路径 · ' + motionDiag.code,
        );
      }
      const ready: DeviceRate[] = [];
      const problems: {device: DeviceRate; detail: string}[] = [];
      const eligibleCount = Math.max(1, hasJitter ? usable.length : resources.lanes);
      const sampleCount = [...counts.values()].reduce((a, b) => a + b, 0);
      const shortRun = !hasJitter && sampleCount <= 2 * (8 + 12) * devices.length;
      const coldPreference =
        settings.accelerator === 'gpu' ||
        settings.accelerator === 'gpu_preferred' ||
        (settings.accelerator === 'hybrid' && model.digest === bundledInt8Digest && !hasJitter)
          ? 'gpu'
          : 'cpu';
      const firstDomain = devices.some((d) => d.domain === coldPreference)
        ? coldPreference
        : devices[0].domain;
      // Short clips may skip trials. Use relative GPU scores only when every card
      // was measured, and never compare a WGSL score to frames per second.
      const gpuSeed = gpuOptions.every((g) => g.score && g.score > 0)
        ? Math.max(...gpuOptions.map((g) => g.score!)) : 0;
      const priorRoute = devices.some((d) => usableCost(hooks.costs[costKey + d.id]));
      for (const device of devices) {
        if (state !== 'running') return;
        if (
          settings.gpuSelection === 'strongest' &&
          device.adapter &&
          ready.some((d) => d.adapter && d.adapter.id !== device.adapter!.id)
        )
          continue;
        const key = costKey + device.id;
        const stored = hooks.costs[key];
        const old = usableCost(stored) ? stored : undefined;
        const validateCard =
          shortRun &&
          gpuOptions.length > 1 &&
          settings.gpuSelection === 'strongest' &&
          device.domain === 'gpu' &&
          !device.inferenceDomain;
        if (shortRun && !old && device.inferenceDomain) continue;
        // Two cold trials per route can cost more than the entire short clip.
        // With no matching observations, the short-clip entry uses a validated device
        // graph when available. The completed run seeds the next measured comparison.
        if (
          shortRun &&
          !old &&
          !priorRoute &&
          device.domain !== firstDomain &&
          (device.domain !== 'cpu' || ready.length)
        )
          continue;
        if (
          !validateCard &&
          (devices.length === 1 || usableCost(old) || (shortRun && (!priorRoute || old)))
        ) {
          ready.push({
            ...device,
            rate: old?.rate ?? (!priorRoute && gpuSeed > 0 && device.adapter
              ? device.adapter.score! / gpuSeed : 1),
            startupMs: old?.startupMs || 0,
            inferenceRate: old?.inferenceRate,
            noise: old?.noise,
          });
          continue;
        }
        async function probeOnce() {
          const r = usable[0];
          const samples = schedules.get(r.id)!.slice(0, 8);
          const ch = new MessageChannel();
          const permit = attachPermit('probe/' + device.id);
          const startedAt = performance.now();
          let fallback = false;
          const check = (m: Checkpoint) => {
            if (m.type === 'jitter_route' && device.domain === 'gpu' && m.route.backend === 'cpu')
              fallback = true;
            if (m.type === 'motion' && device.domain === 'gpu' && !m.backend.startsWith('WebGPU'))
              fallback = true;
            if (
              m.type === 'classified' &&
              (device.inferenceDomain ?? device.domain) === 'gpu' &&
              !m.backend.startsWith('WebGPU')
            )
              fallback = true;
          };
          ch.port1.onmessage = ({data}) => {
            if (data.type === 'batch') for (const entry of data.items) check(entry);
            else check(data);
          };
          try {
            const trial: Segment = {
              taskId: snapshot.id,
              shardId: 'probe/' + device.id,
              file: {
                id: r.id,
                file: r.file,
                info: r.info!,
                keys: keysForRange(r.keys!, samples[0], samples[samples.length - 1]),
              },
              from: 0,
              to: samples.length,
              leadFrom: 0,
              maxTo: samples.length,
              lookback: 1,
              begin: 0,
              end: samples[samples.length - 1],
              sampleTimes: samples,
              regions: enabled,
              params: settings,
              mode,
              resources: {...resources, gpu: device.domain === 'gpu'},
              model: allJitterOnly ? undefined : model,
              gpuAdapter: device.adapter,
              deviceDomain: device.domain,
              inferenceDomain: device.inferenceDomain,
              cpuPermit: permit.port,
              control: ch.port2,
              assets: packedAssets([
                ...CODEC_ASSETS,
                ...(hasJitter ? ['jitter'] : []),
                ...(resources.opencv ? MOTION_ASSETS : []),
                ...(!allJitterOnly
                  ? inferenceAssets(
                      !!model.liteBytes,
                      (device.inferenceDomain ?? device.domain) === 'gpu',
                      settings.disableLiteRt,
                    )
                  : []),
              ]),
            };
            const result = await src.exec('analyze', [trial], {
              transfer: [ch.port2, permit.port, samples.buffer],
            });
            if (state !== 'running') throw Error('Cancelled');
            if (
              result?.retryCpu ||
              (fallback && device.domain === 'gpu') ||
              result?.domain !== device.domain
            )
              throw Error(result?.reason ?? 'operator_fallback');
            const wall = Math.max(1, performance.now() - startedAt);
            const setupMs = result?.setupMs ?? 0;
            const amortized =
              Math.max(1, wall - setupMs) +
              (setupMs * trial.to) / Math.max(trial.to, schedules.get(r.id)!.length);
            const measured = {
              rate: (trial.to * 1000) / amortized,
              startupMs: setupMs,
              decodeMsPerFrame:
                Math.min(
                  amortized,
                  (result?.decodeMs ?? 0) + (result?.stageMs?.referenceDecode ?? 0),
                ) / trial.to,
              inferenceRate: result?.calls
                ? (result.calls * 1000) / Math.max(0.001, result.inferMs)
                : 0,
              recorded: Date.now(),
            };
            return measured;
          } finally {
            ch.port1.close();
            permit.close();
          }
        }
        try {
          const first = await probeOnce();
          if (state !== 'running') return;
          const second = validateCard ? first : await probeOnce();
          const measured = {
            ...second,
            rate: (first.rate + second.rate) / 2,
            noise: Math.abs(first.rate - second.rate) / 2,
          };
          hooks.recordCost(key, measured);
          ready.push({...device, ...measured});
        } catch (error) {
          if (state !== 'running') return;
          problems.push({device, detail: sanitizeLogText(error, 240) ?? 'Unknown error'});
        }
      }
      const better = ready
        .filter((d) => {
          if (!d.inferenceDomain) return true;
          const own = ready.find(
            (v) =>
              !v.inferenceDomain &&
              v.domain === d.domain &&
              (d.domain === 'cpu' || v.adapter?.id === d.adapter?.id),
          );
          return (
            d.inferenceRate > 0 &&
            (!own || (d.rate - (d.noise ?? 0) > own.rate + (own.noise ?? 0) &&
              d.inferenceRate >= (own.inferenceRate ?? 0) / settings.prioritySpeedRatio))
          );
        })
        .sort((a, b) => b.rate - a.rate);
      const best = better.filter(
        (d, i) =>
          better.findIndex(
            (x) => x.domain === d.domain && (d.domain === 'cpu' || x.adapter?.id === d.adapter?.id),
          ) === i,
      );
      if (!best.length && problems.length)
        throw Error(problems.map(({device, detail}) => device.id + ' · ' + detail).join(' / '));
      const plans = devicePlan(
        best,
        settings.accelerator,
        settings.prioritySpeedRatio,
        resources.lanes,
        eligibleCount,
      );
      islandDevices = plans;
      // Failed trials can be followed by a successful route. Preserve the reason
      // as a warning without marking the recording or the batch as failed.
      recordTransitions(
        problems.map(({device, detail}) => {
          const from = device.adapter?.label ?? 'CPU';
          const to = plans.map((p) => p.label).join(' / ');
          const skipped = buildRuntimeTransition({
            domain: device.inferenceDomain ? 'inference' : 'motion',
            kind: 'runtime_switch',
            phase: 'preflight',
            fromRuntime: device.id,
            toRuntime: to,
            fromDevice: device.domain,
            reasonCode: 'trial_failed',
            reasonDetail: detail,
            fileId: usable[0].id,
          });
          return {
            ...skipped,
            warningZh: `跳过试跑失败的路径 ${from}（${device.id}），改用 ${to}。原因是 ${detail}`,
            warningEn: `Trial failed for ${from} (${device.id}). Using ${to}. ${detail}`,
          };
        }),
      );
      activeLoadedGpus = plans.flatMap((p) => (p.adapter ? [p.adapter] : []));
      laneDomain = plans[0].domain;
      resources = {
        ...resources,
        loadedGpus: activeLoadedGpus,
        gpu: activeLoadedGpus.length > 0,
        gpuLanePlan: plans.filter((p) => p.domain === 'gpu'),
        deviceAffinity: plans.every((p) => p.domain === laneDomain) ? laneDomain : undefined,
      };
      if (!resources.gpu && settings.accelerator !== 'cpu') {
        motionDiag = resources.gpuReason ?? hooks.gpuReason ?? {code: 'device_affinity_cpu'};
        if (
          !gpuOptions.length &&
          gpuAllowed &&
          hooks.gpuReason &&
          hooks.gpuReason.code !== 'ready'
        ) {
          recordTransitions([
            buildRuntimeTransition({
              domain: 'motion',
              kind: 'gpu_to_cpu',
              phase: 'preflight',
              fromRuntime: 'WebGPU',
              toRuntime: 'CPU / WASM',
              fromDevice: 'gpu',
              toDevice: 'cpu',
              reasonCode: hooks.gpuReason.code,
              reasonDetail: hooks.gpuReason.detail,
            }),
          ]);
        }
      }
      const interval = settings.interval || 1 / (usable[0].info!.fps || 10);
      rebuildScheduler(
        plans.map((p) => ({...p, initialVideoRate: p.rate * interval})),
        plans.reduce((n, p) => n + p.lanes, 0),
      );
      if (state !== 'running') return;
      phase = 'running';
      message = '正在分析';

      hooks.log({
        level: 'state',
        category: 'task',
        event: 'task.running',
        taskId: snapshot.id,
        messageZh: '进入批量分析',
        messageEn: 'Batch analysis running',
        meta: {
          lanes: resources.lanes,
          cpuLimit: resources.cpuLimit,
          devices: plans.map((p) => p.label).join(', '),
        },
      });
      publish();
      const islandPlans = plans;
      const runners: Promise<void>[] = [];
      const launchOrder = islandPlans.map((_, i) => i);
      if (hasJitter) launchOrder.sort((a,b) => islandPlans[b].rate - islandPlans[a].rate);
      for (const g of launchOrder) {
        for (let l = 0; l < islandPlans[g].lanes; l++) {
          runners.push(dispatchIsland(g));
        }
      }
      await Promise.all(runners);
      if (state === 'running') {
        const failedAll = errors.size === selected.length;
        await stop(
          failedAll ? 'failed' : 'done',
          failedAll
            ? '分析失败 · ' + [...errors.values()][0]
            : errors.size
              ? '分析结束，部分文件未完成'
              : '分析完成',
          failedAll ? 'failed' : errors.size ? 'partial' : 'done',
        );
      }
    } catch (e) {
      if (state === 'running') await stop('failed', String((e as Error).message));
    }
  }

  publish();
  queueMicrotask(() => void execute());
  return {snapshot, cancel: () => stop('cancelled', '任务已取消，已保留确认事件')};
}
