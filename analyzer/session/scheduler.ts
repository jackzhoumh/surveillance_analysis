import {apportionLanes, eligibleDevices} from './cpu-budget.ts';
import {DEFAULT_PARAMS} from '../../config/defaults.ts';
import type {
  GpuAdapterOption,
  GpuIslandPlan,
  GpuIslandStat,
  Recording,
} from '../../components/contracts/types';

export interface DynamicJob {
  r: Recording;
  id: string;
  islandIndex: number;
  generation: number;
  from: number;
  to: number;
  leadFrom: number;
  maxTo: number;
  lookback: number;
  begin: number;
  end: number;
  done: number;
  complete: boolean;
}

function vendorBaseWeight(gpu: Pick<GpuAdapterOption, 'vendor' | 'description' | 'tier'>): number {
  const text = `${gpu.vendor ?? ''} ${gpu.description ?? ''}`.toLowerCase();
  let base = 10;
  if (/nvidia|geforce|rtx|quadro|tesla/.test(text)) base = 40;
  else if (/amd|radeon|ati/.test(text)) base = 30;
  else if (/apple/.test(text)) base = 25;
  else if (/intel|arc|uhd|iris/.test(text)) base = 15;
  const tierMul = gpu.tier === 'high-performance' ? 1.35 : gpu.tier === 'low-power' ? 0.55 : 1.0;
  return base * tierMul;
}

export function adapterPerformanceWeight(gpu: GpuAdapterOption): number {
  if (typeof gpu.score === 'number' && Number.isFinite(gpu.score) && gpu.score > 0) {
    return gpu.score;
  }
  return vendorBaseWeight(gpu);
}

/** GPU-only estimate before task-specific costs are available. Never mix score units. */
export function allocateIslandLanes(
  gpus: GpuAdapterOption[],
  totalLanes: number,
  ratio = DEFAULT_PARAMS.prioritySpeedRatio,
): GpuIslandPlan[] {
  const lanes = Math.max(1, Math.floor(totalLanes));
  const measured = gpus.every((g) => Number.isFinite(g.score) && g.score! > 0);
  const selected = eligibleDevices(
    gpus.map((gpu) => ({
      gpu,
      domain: 'gpu' as const,
      rate: measured ? gpu.score! : vendorBaseWeight(gpu),
    })),
    'gpu',
    // Vendor estimates can seed lane counts, but cannot disqualify an unmeasured GPU.
    measured ? ratio : Infinity,
  ).slice(0, lanes);
  if (!selected.length) return [];
  const total = selected.reduce((sum, item) => sum + item.rate, 0);
  const slots = apportionLanes(
    selected.map((item) => item.rate),
    lanes,
  );
  return selected.map(({gpu, rate}, i) => ({
    gpuId: gpu.id,
    label: gpu.label,
    rank: gpu.rank,
    weight: rate / total,
    lanes: slots[i],
    score: gpu.score,
  }));
}

interface FileCursor {
  r: Recording;
  schedule: Float64Array;
  duration: number;
  cursor: number;
  effectiveInterval: number;
  lookback: number;
  warmup: number;
  maxExtend: number;
  jobs: DynamicJob[];
  failed: boolean;
}

interface IslandRuntime {
  plan: GpuIslandPlan;
  ewmaRate: number; // video-seconds per wall-second
  hasMeasuredRate: boolean;
  active: Map<string, {job: DynamicJob; startedAt: number; estWallSec: number}>;
  yielding: boolean;
  completedShards: number;
  videoSeconds: number;
  wallSeconds: number;
  tailCutoffs: number;
}

/**
 * Dynamic anti-straggler shard scheduler implementing:
 *  - Isolated per-GPU islands (each lane bound exclusively to 1 GPU; zero cross-GPU transfers)
 *  - Guided / Factoring equal-wall-time chunk sizing scaled by live EWMA island throughput
 *  - ETC tail-cutoff retiring slow GPUs early when a faster GPU can finish the remaining tail sooner
 */
export class DynamicShardScheduler {
  private readonly files: FileCursor[] = [];
  private readonly fileById = new Map<string, FileCursor>();
  private readonly islands: IslandRuntime[] = [];
  private readonly totalLanes: number;
  private fileRoundRobin = 0;
  private wholeFiles: boolean;
  private readonly ratio: number;
  private readonly referenceInterval: number;
  private retries = new Map<string, number>();
  private unavailable = new Set<number>();

  constructor(input: {
    files: {r: Recording; schedule: Float64Array}[];
    interval: number;
    wholeFiles?: boolean;
    prioritySpeedRatio?: number;
    islands: GpuIslandPlan[];
    totalLanes: number;
  }) {
    this.wholeFiles = input.wholeFiles === true;
    this.ratio = input.prioritySpeedRatio ?? DEFAULT_PARAMS.prioritySpeedRatio;
    this.referenceInterval = input.interval || 1 / (input.files[0]?.r.info?.fps || 10);
    this.totalLanes = Math.max(1, input.totalLanes);
    const plans: GpuIslandPlan[] = input.islands.length
      ? input.islands
      : [
          {
            gpuId: 'default',
            label: 'Default',
            rank: 0,
            weight: 1,
            lanes: this.totalLanes,
          },
        ];

    const maxWeight = Math.max(...plans.map((p) => p.weight), 1e-6);
    for (const plan of plans) {
      // Seed throughput proportionally to measured benchmark weight before first shard completes.
      const seedRate = plan.initialVideoRate ?? Math.max(0.5, 4.0 * (plan.weight / maxWeight));
      this.islands.push({
        plan,
        ewmaRate: seedRate,
        hasMeasuredRate: false,
        active: new Map(),
        yielding: false,
        completedShards: 0,
        videoSeconds: 0,
        wallSeconds: 0,
        tailCutoffs: 0,
      });
    }

    const ordered = this.wholeFiles
      ? [...input.files].sort((a, b) => b.schedule.length - a.schedule.length)
      : input.files;
    for (const {r, schedule} of ordered) {
      const duration = r.info!.duration;
      const effectiveInterval =
        input.interval > 0
          ? input.interval
          : schedule.length > 1
            ? duration / schedule.length
            : 1 / (r.info!.fps || 10);
      const dt = Math.max(0.05, effectiveInterval);
      const lookback = Math.max(1, Math.min(8, Math.round(0.5 / dt)));
      const warmup = Math.max(lookback, Math.min(50, Math.round(5.0 / dt)));
      const maxExtend = Math.max(10, Math.min(150, Math.round(12.0 / dt)));
      const entry: FileCursor = {
        r,
        schedule,
        duration,
        cursor: 0,
        effectiveInterval,
        lookback,
        warmup,
        maxExtend,
        jobs: [],
        failed: false,
      };
      this.files.push(entry);
      this.fileById.set(r.id, entry);
    }
  }

  get islandCount(): number {
    return this.islands.length;
  }

  fileJobs(fileId: string): DynamicJob[] {
    return this.fileById.get(fileId)?.jobs ?? [];
  }

  isCurrent(job: DynamicJob): boolean {
    return job.generation === (this.retries.get(job.r.id) ?? 0);
  }

  hasUnstartedWork(fileId?: string): boolean {
    if (fileId) {
      const f = this.fileById.get(fileId);
      return Boolean(f && !f.failed && f.cursor < f.schedule.length);
    }
    return this.files.some((f) => !f.failed && f.cursor < f.schedule.length);
  }

  isFileComplete(fileId: string): boolean {
    const f = this.fileById.get(fileId);
    if (!f) return true;
    return !f.failed && f.cursor >= f.schedule.length && f.jobs.every((j) => j.complete);
  }

  /** Leave at least one dispatcher alive to run file-local recovery routes. */
  deviceLost(islandIndex: number) {
    if (this.unavailable.size < this.islands.length - 1) this.unavailable.add(islandIndex);
  }

  markFileFailed(fileId: string): void {
    const f = this.fileById.get(fileId);
    if (f) f.failed = true;
  }

  remainingVideoSeconds(): number {
    let rem = 0;
    for (const f of this.files) {
      if (f.failed || f.cursor >= f.schedule.length) continue;
      const startTime = f.cursor ? f.schedule[f.cursor] : 0;
      rem += Math.max(0, f.duration - startTime);
    }
    return rem;
  }

  /**
   * Request the next dynamically sized chunk for `islandIndex`.
   * Returns `null` if no work remains OR if ETC tail-cutoff retires this slower GPU early
   * so a faster GPU completes the final tail sooner.
   */
  nextChunk(islandIndex: number, nowMs = performance.now()): DynamicJob | null {
    const island = this.islands[islandIndex] ?? this.islands[0];
    const remSec = this.remainingVideoSeconds();
    const available = this.islands.filter((_, i) => !this.unavailable.has(i));
    const bestRate = Math.max(...available.map((item) => item.ewmaRate));
    const eligible = available.filter((item) => item.ewmaRate >= bestRate / this.ratio);
    const defer = () => {
      if (!island.yielding) island.tailCutoffs++;
      island.yielding = true;
      return null;
    };
    if (!eligible.includes(island)) return defer();

    // Pick next file with unstarted frames (round-robin across files).
    let chosen: FileCursor | undefined;
    for (let step = 0; step < this.files.length; step++) {
      const idx = (this.fileRoundRobin + step) % this.files.length;
      const f = this.files[idx];
      if (!f.failed && f.cursor < f.schedule.length) {
        chosen = f;
        if (!this.wholeFiles) this.fileRoundRobin = (idx + 1) % this.files.length;
        break;
      }
    }
    if (!chosen) return null;

    const fileRemSec = Math.max(
      chosen.effectiveInterval,
      chosen.duration - (chosen.cursor ? chosen.schedule[chosen.cursor] : 0),
    );
    const minChunkSec = Math.max(
      chosen.effectiveInterval * 4,
      Math.min(4, chosen.duration / this.totalLanes),
    );
    let targetSec: number;

    if (this.islands.length === 1) {
      // Single island (single GPU or all-CPU): balanced Factoring chunks ensuring all lanes stay busy.
      const uniformCap = Math.min(300, Math.max(minChunkSec, chosen.duration / this.totalLanes));
      if (this.totalLanes > 1 && chosen.duration > 60) {
        // Guided tapering for long recordings prevents one lane holding a giant trailing shard.
        targetSec = Math.max(minChunkSec, Math.min(uniformCap, remSec / (this.totalLanes * 1.5)));
      } else {
        targetSec = uniformCap;
      }
    } else {
      // Compare equal work even when successive recordings have different frame rates.
      const scale = this.referenceInterval / chosen.effectiveInterval;
      const workLeft =
        this.files.reduce((sum, f) => sum + (f.failed ? 0 : f.schedule.length - f.cursor), 0) *
        this.referenceInterval;
      const totalRate = eligible.reduce((sum, item) => sum + item.plan.lanes * item.ewmaRate, 0);
      const proportional = (0.55 * workLeft * island.ewmaRate) / totalRate;
      targetSec = Math.max(
        minChunkSec,
        Math.min((240 * island.ewmaRate) / bestRate, proportional / scale),
      );
      const candidate = (this.wholeFiles ? fileRemSec : Math.min(fileRemSec, targetSec)) * scale;
      if (workLeft <= Math.max(2.5 * candidate, 12 * eligible.length)) {
        for (const other of eligible) {
          if (other.ewmaRate <= island.ewmaRate) continue;
          let wait = 0;
          if (other.active.size >= other.plan.lanes) {
            wait = Infinity;
            for (const act of other.active.values()) {
              const elapsed = Math.max(0, (nowMs - act.startedAt) / 1000);
              const fraction = act.job.done / Math.max(0.001, act.job.end - act.job.begin);
              const estimate =
                fraction > 0 ? (elapsed * (1 - fraction)) / fraction : act.estWallSec - elapsed;
              wait = Math.min(wait, Math.max(0, estimate));
            }
          }
          if (candidate / island.ewmaRate > wait + candidate / other.ewmaRate) return defer();
        }
      }
    }
    island.yielding = false;

    const framesWanted = Math.max(
      1,
      Math.ceil(targetSec / Math.max(0.001, chosen.effectiveInterval)),
    );
    const from = chosen.cursor;
    const to = this.wholeFiles
      ? chosen.schedule.length
      : Math.min(chosen.schedule.length, from + framesWanted);
    chosen.cursor = to;

    const begin = from ? chosen.schedule[from] : 0;
    const end = to < chosen.schedule.length ? chosen.schedule[to] : chosen.duration;

    const job: DynamicJob = {
      r: chosen.r,
      id:
        chosen.r.id +
        '/' +
        from +
        (this.retries.has(chosen.r.id) ? '/retry-' + this.retries.get(chosen.r.id) : ''),
      islandIndex,
      generation: this.retries.get(chosen.r.id) ?? 0,
      from,
      to,
      leadFrom: Math.max(0, from - chosen.warmup),
      maxTo: Math.min(chosen.schedule.length, to + chosen.maxExtend),
      lookback: chosen.lookback,
      begin,
      end,
      done: 0,
      complete: false,
    };
    chosen.jobs.push(job);
    island.active.set(job.id, {
      job,
      startedAt: nowMs,
      estWallSec: ((to - from) * this.referenceInterval) / island.ewmaRate,
    });
    return job;
  }

  restartFile(job: DynamicJob) {
    const file = this.fileById.get(job.r.id);
    if (!file || !this.isCurrent(job)) return false;
    this.retries.set(job.r.id, (this.retries.get(job.r.id) ?? 0) + 1);
    file.cursor = 0;
    file.jobs = [];
    return true;
  }

  completeChunk(islandIndex: number, job: DynamicJob, wallSec: number): void {
    const island = this.islands[islandIndex] ?? this.islands[0];
    island.active.delete(job.id);
    const videoSec = Math.max(0.05, job.end - job.begin);
    const clampedWall = Math.max(0.02, wallSec);
    const observedRate = ((job.to - job.from) * this.referenceInterval) / clampedWall;
    if (!island.hasMeasuredRate) {
      island.ewmaRate = observedRate;
      island.hasMeasuredRate = true;
    } else {
      island.ewmaRate = island.ewmaRate * 0.65 + observedRate * 0.35;
    }
    island.completedShards++;
    island.videoSeconds += videoSec;
    island.wallSeconds += clampedWall;
  }

  abortChunk(islandIndex: number, jobId: string): void {
    const island = this.islands[islandIndex] ?? this.islands[0];
    island.active.delete(jobId);
  }

  stats(): GpuIslandStat[] {
    return this.islands.map((is) => ({
      ...is.plan,
      completedShards: is.completedShards,
      videoSeconds: Math.round(is.videoSeconds * 10) / 10,
      wallSeconds: Math.round(is.wallSeconds * 100) / 100,
      throughputX:
        is.wallSeconds > 0
          ? Math.round((is.videoSeconds / is.wallSeconds) * 100) / 100
          : Math.round(is.ewmaRate * 100) / 100,
      tailCutoffs: is.tailCutoffs,
    }));
  }
}
