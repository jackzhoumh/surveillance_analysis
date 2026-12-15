import type {Params, RoiParams} from '../components/contracts/types';

export const OS_RESERVED_CORES = 2;
export const UI_RESERVED_CORES = 1;
export const DEFAULT_RESERVED_CORES = OS_RESERVED_CORES + UI_RESERVED_CORES;

export function detectCpuCores(cores?: number): number {
  const raw =
    cores ??
    (typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
      ? navigator.hardwareConcurrency
      : 1);
  return Math.max(1, Math.floor(Number.isFinite(raw) ? raw : 1));
}

export function defaultConcurrency(cores?: number): number {
  return Math.max(detectCpuCores(cores) - DEFAULT_RESERVED_CORES, 1);
}

export function cpuBudget(limit: number, cores?: number): number {
  const available = defaultConcurrency(cores);
  return limit > 0 ? Math.min(limit, available) : available;
}

export function defaultParams(_cores?: number): Params {
  return {
    interval: 0,
    minimum: 0.5,
    sensitivity: 55,
    confidence: 0.35,
    maxCpuCores: 0,
    prioritySpeedRatio: 2.0,
    maxMemoryMiB: 0,
    accelerator: 'hybrid',
    disableLiteRt: false,
    gpuSelection: 'all',
    nightEnhance: 'auto',
    recallMode: 'high_recall',
  };
}

/** Hidden options are migrated only on the live workbench, never in saved results. */
export function isLegacyAnalysisMode(value: unknown): boolean {
  return value === 'auto' || value === 'gpu_preferred' || value === 'cpu_preferred';
}

export function restoreWorkbenchParams(raw: unknown, cores?: number): Params {
  const params = restoreParams(raw, cores);
  if (isLegacyAnalysisMode(params.accelerator)) params.accelerator = 'hybrid';
  return params;
}

/** Read old local drafts and exported snapshots at the input boundary. */
export function restoreParams(raw: unknown, cores?: number): Params {
  const result = defaultParams(cores);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
  const values = raw as Record<string, unknown>;
  for (const key of Object.keys(result))
    if (Object.hasOwn(values, key)) Object.assign(result, {[key]: values[key]});
  if (values.accelerator === 'auto') result.accelerator = 'gpu_preferred';
  if (!Object.hasOwn(values, 'maxCpuCores')) {
    const old = [values.maxThreads];
    if (values.concurrency !== defaultConcurrency(cores)) old.push(values.concurrency);
    const limits = old.filter(
      (n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0,
    );
    result.maxCpuCores = limits.length ? Math.min(...limits) : 0;
  }
  return result;
}

export const DEFAULT_PARAMS: Params = defaultParams();
export const DEFAULT_JITTER_PARAMS: Required<
  Pick<
    RoiParams,
    | 'jitterThresholdPx'
    | 'impactThresholdPx'
    | 'nonFeatureWeight'
    | 'occlusionGuard'
    | 'haloMarginRatio'
  >
> = {
  jitterThresholdPx: 0.45,
  impactThresholdPx: 1.8,
  nonFeatureWeight: 0.5,
  occlusionGuard: true,
  haloMarginRatio: 0.5,
};
export const RATES = [0.5, ...Array.from({length: 32}, (_, i) => i + 1)];
export const REGION_COLORS = ['#55e5ce', '#ffb75b', '#a7a1ff', '#ff94bb', '#8ed5ff'];
export const REGION_DASHES = ['', '10 4', '2 4', '10 3 2 3', '5 3'];
