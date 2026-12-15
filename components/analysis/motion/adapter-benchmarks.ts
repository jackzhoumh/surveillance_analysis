import {settings} from '../../settings/cache.ts';

// Bump the version when the benchmark workload or score calculation changes.
const VERSION = 1;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const SETTINGS_KEY = 'gpuBenchmarks';

interface Measurement {
  id: string;
  score: number;
  measuredAt: number;
}

interface BenchmarkRecord {
  version: number;
  environment: string;
  measurements: Measurement[];
}

let memory: BenchmarkRecord | undefined;
let generation = 0;
const pending = new Map<
  string,
  {signal?: AbortSignal; refresh: boolean; result: Promise<Map<string, number>>}
>();

export function clearAdapterBenchmarkCache() {
  generation++;
  memory = undefined;
}

export function validBenchmarkScore(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** Retain only fresh measurements for adapters present in the current probe. */
function readMeasurements(
  raw: BenchmarkRecord | undefined,
  environment: string,
  ids: readonly string[],
  now: number,
): Map<string, Measurement> {
  const result = new Map<string, Measurement>();
  if (
    raw?.version !== VERSION ||
    raw.environment !== environment ||
    !Array.isArray(raw.measurements)
  )
    return result;
  for (const m of raw.measurements) {
    if (
      m &&
      ids.includes(m.id) &&
      validBenchmarkScore(m.score) &&
      Number.isSafeInteger(m.measuredAt) &&
      m.measuredAt >= 0 &&
      m.measuredAt <= now &&
      now - m.measuredAt < MAX_AGE_MS &&
      (result.get(m.id)?.measuredAt ?? -1) < m.measuredAt
    )
      result.set(m.id, m);
  }
  return result;
}

/** Share one ranked probe's measurements between diagnostics, analysis, and model validation. */
export async function measureAdapterScores(
  environment: string,
  ids: readonly string[],
  measure: (id: string) => Promise<number | undefined>,
  refresh = false,
  signal?: AbortSignal,
): Promise<Map<string, number>> {
  const store = typeof window === 'undefined' ? undefined : settings();
  const epoch = store?.epoch;
  const revision = generation;
  const current = () => !signal?.aborted && generation === revision && store?.epoch === epoch;
  const key = JSON.stringify([revision, epoch, environment]);
  const running = pending.get(key);
  if (running && !running.signal?.aborted) {
    const scores = await running.result;
    if (!current()) return new Map();
    if (!running.signal?.aborted && (!refresh || running.refresh)) return scores;
    return measureAdapterScores(environment, ids, measure, refresh, signal);
  }

  const result = (async () => {
    const raw = store ? store.get<BenchmarkRecord | undefined>(SETTINGS_KEY, undefined) : memory;
    const entries = refresh
      ? new Map<string, Measurement>()
      : readMeasurements(raw, environment, ids, Date.now());
    for (const id of ids) {
      if (entries.has(id)) continue;
      if (!current()) return new Map<string, number>();
      const score = await measure(id);
      if (validBenchmarkScore(score)) entries.set(id, {id, score, measuredAt: Date.now()});
    }
    if (!current()) return new Map<string, number>();
    const record: BenchmarkRecord = {
      version: VERSION,
      environment,
      measurements: [...entries.values()],
    };
    if (store) store.set(SETTINGS_KEY, record);
    else memory = record;
    return new Map(record.measurements.map(({id, score}) => [id, score]));
  })();
  pending.set(key, {signal, refresh, result});
  try {
    return await result;
  } finally {
    if (pending.get(key)?.result === result) pending.delete(key);
  }
}
