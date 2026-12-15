/** FIFO grants for application-controlled CPU work. Waiting workers hold no grant. */
export class BatchCpuBudget {
  private owners = new Map<string, number>();
  private used = 0;
  private waiting = new Map<string, {grant: () => void; weight: number}>();
  private throttledAt = 0;
  private previousThrottleMs = 0;
  private suspendedAt = 0;
  lastReason = '';
  private suspendedMs = 0;
  private stopped = false;
  peak = 0;
  level = 0;
  reason = '';

  readonly cores: number;
  constructor(cores: number) {
    this.cores = cores;
  }

  get capacity() {
    if (this.level >= 3) return 0;
    return Math.max(1, Math.ceil(this.cores / (1 << this.level)));
  }

  get throttleMs() {
    return this.previousThrottleMs + (this.throttledAt ? performance.now() - this.throttledAt : 0);
  }

  get waitMs() {
    return this.suspendedMs + (this.suspendedAt ? performance.now() - this.suspendedAt : 0);
  }

  pressure(level: number, reason: string) {
    if (this.level === level) return;
    if (this.suspendedAt) this.suspendedMs += performance.now() - this.suspendedAt;
    if (this.throttledAt) this.previousThrottleMs += performance.now() - this.throttledAt;
    this.throttledAt = level ? performance.now() : 0;
    if (reason) this.lastReason = reason;
    this.level = level;
    this.reason = reason;
    this.suspendedAt = level === 3 ? performance.now() : 0;
    this.drain();
  }

  acquire(id: string, grant: () => void, weight = 1) {
    if (this.stopped || this.waiting.has(id) || this.owners.has(id)) return;
    this.waiting.set(id, {grant, weight: Math.max(1, Math.min(this.cores, weight))});
    this.drain();
  }

  async run<T>(id: string, operation: () => T): Promise<T> {
    if (this.stopped) throw Error('CPU budget closed');
    await new Promise<void>((resolve) => this.acquire(id, resolve));
    try {
      return operation();
    } finally {
      this.release(id);
    }
  }

  release(id: string) {
    this.waiting.delete(id);
    this.used -= this.owners.get(id) ?? 0;
    this.owners.delete(id);
    this.drain();
  }

  close() {
    this.stopped = true;
    this.pressure(0, '');
    this.waiting.clear();
    this.owners.clear();
    this.used = 0;
  }

  private drain() {
    for (const [id, {grant, weight}] of this.waiting) {
      if (this.stopped || !this.capacity || (this.used && this.used + weight > this.capacity))
        break;
      this.waiting.delete(id);
      this.owners.set(id, weight);
      this.used += weight;
      this.peak = Math.max(this.peak, this.used);
      grant();
    }
  }
}

/** Rank end-to-end observations from identical input (measured samples / wall second). */
export function eligibleDevices<T extends {domain: 'cpu' | 'gpu'; rate: number}>(
  candidates: T[],
  mode: import('../../components/contracts/types').AnalysisMode,
  ratio: number,
): T[] {
  const ranked = candidates
    .filter(
      (c) =>
        Number.isFinite(c.rate) &&
        c.rate > 0 &&
        ((mode !== 'cpu' && mode !== 'gpu') || c.domain === mode),
    )
    .sort((a, b) => b.rate - a.rate);
  if (!ranked.length) return [];
  const fastest = ranked[0].rate;
  const eligible = ranked.filter((c) => c.rate >= fastest / ratio);
  const preferred = mode === 'cpu_preferred' ? 'cpu' : mode === 'gpu_preferred' ? 'gpu' : undefined;
  if (preferred) {
    const near = (c: T) => c.domain === preferred && c.rate >= fastest * 0.95;
    eligible.sort((a, b) => Number(near(b)) - Number(near(a)));
  }
  return eligible;
}

/** Largest remainders, with a lane for each admitted device while capacity permits. */
export function apportionLanes(rates: number[], count: number) {
  if (
    !Number.isSafeInteger(count) ||
    count < rates.length ||
    !rates.length ||
    rates.some((rate) => !Number.isFinite(rate) || rate <= 0)
  )
    throw Error('Invalid device lane count or rate');
  const sum = rates.reduce((a, b) => a + b, 0);
  const exact = rates.map((rate) => (count * rate) / sum);
  const slots = exact.map((n) => Math.max(1, Math.floor(n)));
  let spare = count - slots.reduce((a, b) => a + b, 0);
  while (spare !== 0) {
    const adding = spare > 0;
    let chosen = -1;
    for (let i = 0; i < slots.length; i++) {
      if (!adding && slots[i] === 1) continue;
      const delta = exact[i] - slots[i];
      if (
        chosen < 0 ||
        (adding ? delta > exact[chosen] - slots[chosen] : delta <= exact[chosen] - slots[chosen])
      )
        chosen = i;
    }
    if (chosen === -1) throw Error('Invalid device lane count');
    slots[chosen] += adding ? 1 : -1;
    spare += adding ? -1 : 1;
  }
  return slots;
}
