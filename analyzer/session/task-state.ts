import type {
  DecodeMode,
  ModelSpec,
  Params,
  Recording,
  Region,
  Snapshot,
} from '../../components/contracts/types';
import {cpuBudget} from '../../config/defaults.ts';
import type {TaskState} from './task';

/** A terminal percentage describes task lifecycle. Coverage and file work stay unmodified. */
export function displayPercent(ratio: number, complete: boolean): number {
  if (complete) return 100;
  return Number.isFinite(ratio) ? Math.max(0, Math.min(999, Math.round(ratio * 1000))) / 10 : 0;
}

export function terminalStatus(status: TaskState['status']): boolean {
  return status === 'done' || status === 'failed' || status === 'cancelled';
}

export function taskSnapshot(
  id: string,
  selected: Recording[],
  regions: Region[],
  params: Params,
  model: ModelSpec,
  mode: DecodeMode,
): Snapshot {
  const {bytes: _, liteBytes: _lite, liteValidated: _verified, extras, ...descriptor} = model;
  return {
    id,
    created: new Date().toISOString(),
    files: selected.map((f) => f.id),
    inputs: selected.map((f) => ({
      id: f.id,
      name: f.file.name,
      relativePath: f.relativePath,
      camera: f.camera,
      bytes: f.file.size,
      info: f.info,
      error: f.error,
    })),
    regions,
    params,
    model: {...descriptor, externalHashes: extras?.map((e) => e.digest)},
    mode,
  };
}

/** No workers or completed samples yet. Also used for runs stopped before discovery returns. */
export function emptyTask(snapshot: Snapshot, cpuCores: number): TaskState {
  return {
    snapshot,
    status: 'running',
    phase: 'preparing',
    files: snapshot.inputs.map((input) => ({
      id: input.id,
      name: input.name,
      duration: input.info?.duration ?? 0,
      done: 0,
      complete: false,
      shards: 0,
      finished: 0,
      error: input.error,
    })),
    progress: 0,
    elapsed: 0,
    eta: null,
    count: 0,
    events: [],
    message: '准备本地计算资源',
    resources: {
      requested: cpuBudget(snapshot.params.maxCpuCores, cpuCores),
      lanes: 0,
      threads: 0,
      wasmThreads: 1,
      fused: false,
      cpuCores,
      uiReservedThreads: 0,
      cpuLimit: 0,
      inferenceWorkers: 0,
      reserved: 0,
      limit: 0,
      codecHeap: 0,
      opencv: false,
      opencvHeap: 0,
      inferenceHeap: 0,
      gpuBytes: 0,
      gpu: false,
    },
    accounted: 0,
    activeLanes: 0,
    activeThreads: 0,
    peakLanes: 0,
    peakThreads: 0,
    backends: {motion: [], inference: []},
    gpuDiagnostics: {},
    warnings: [],
    faults: [],
    coverage: [],
    partial: false,
    telemetry: {
      cpuPercent: 0,
      peakCpuPercent: 0,
      cpuThreads: 0,
      cpuCores,
      uiReservedThreads: 0,
      ramBytes: 0,
      peakRamBytes: 0,
      gpuPercent: 0,
      peakGpuPercent: 0,
      gpuActive: false,
      gpuSubmitsPerSec: 0,
      vramBytes: 0,
      peakVramBytes: 0,
      jsHeapBytes: null,
    },
  };
}
