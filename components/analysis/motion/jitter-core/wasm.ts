import {BATCH, H, measureStages, RECORD_WORDS, stages, type ArenaLayout} from './abi.ts';
interface Native {
  memory: WebAssembly.Memory;
  malloc(bytes: number): number;
  free(pointer: number): void;
  create_plan(pointer: number): number;
  free_plan(plan: number): void;
  run_stage(plan: number, pointer: number, labels: number, stage: number, count: number): void;
  _initialize(): void;
}
export async function loadJitterWasm(bytes: BufferSource) {
  const {instance} = await WebAssembly.instantiate(bytes, {
    env: {emscripten_notify_memory_growth() {}},
    wasi_snapshot_preview1: {fd_write: () => 8, fd_seek: () => 8, fd_close: () => 8},
  });
  const native = instance.exports as unknown as Native;
  native._initialize();
  return native;
}
export class JitterWasm {
  private ptr: number;
  private labelPtr = 0;
  private plan = 0;
  private native: Native;
  readonly layout: ArenaLayout;
  constructor(native: Native, layout: ArenaLayout, tablesOnly = false) {
    this.native = native;
    this.layout = layout;
    const n = tablesOnly ? layout.initialWords : layout.words;
    this.ptr = native.malloc(4 * n);
    try {
      if (!this.ptr) throw Error('Jitter WASM memory');
      const words = new Int32Array(native.memory.buffer, this.ptr, n);
      words.fill(0);
      words.set(layout.header);
      if (!tablesOnly) {
        this.labelPtr = native.malloc(layout.labelWords * 4);
        if (!this.labelPtr) throw Error('Jitter label memory');
        this.labels.fill(0);
      }
      this.plan = native.create_plan(this.ptr);
      if (!this.plan) throw Error('KissFFT plan allocation failed');
    } catch (e) {
      this.close();
      throw e;
    }
  }
  get words() {
    return new Int32Array(
      this.native.memory.buffer,
      this.ptr,
      this.labelPtr ? this.layout.words : this.layout.initialWords,
    );
  }
  private get labels() {
    return new Int32Array(this.native.memory.buffer, this.labelPtr, this.layout.labelWords);
  }
  private dispatch(name: string, count: number) {
    this.native.run_stage(this.plan, this.ptr, this.labelPtr, stages.indexOf(name), count);
  }
  /** Selection uses the same peak extractor as each comparison, without running FFT or LK. */
  featureHistogram(input: Int32Array) {
    const a = this.words;
    a.set(input, a[H.INPUT]);
    this.dispatch('prepareInput', this.layout.counts.prepareInput);
    const pixels = this.layout.counts.featureScores;
    this.dispatch('featureScores', pixels);
    this.dispatch('spatialPixels', pixels);
    const peaks = new Array<number>(256).fill(0);
    for (let i = 0; i < pixels; i++) {
      const score = a[a[H.SPATIAL] + i] >>> 20;
      if (score) peaks[score]++;
    }
    return {pixels, peaks};
  }
  step(n: number, tick: number, input: Int32Array) {
    const a = this.words;
    a.set(input, a[H.INPUT]);
    a[H.FRAME] = n;
    a[H.PTS_LO] = tick;
    a[H.PTS_HI] = Math.floor(tick / 2 ** 32);
    a[H.OUT_SLOT] = n % BATCH;
    this.dispatch('prepareInput', this.layout.counts.prepareInput);
    this.dispatch('tileStats', 16);
    this.dispatch('fitLighting', 1);
    if (a[H.REUSE_SAMPLE]) {
      this.dispatch('classify', 1);
      this.dispatch('advanceReference', this.layout.counts.preparePixels);
    } else {
      for (let i = 3; i < measureStages.length; i++) {
        const name = measureStages[i];
        this.dispatch(name, this.layout.counts[name]);
      }
    }
  }
  record(slot: number) {
    const a = this.words;
    const start = a[H.OUT] + slot * RECORD_WORDS;
    const r = a.slice(start, start + RECORD_WORDS);
    if (r[0] === 2) {
      a[H.READ_FIRST] = r[10];
      a[H.READ_LAST] = r[11];
      const n = r[11] - r[10] + 1;
      this.dispatch('findTurns', n);
      this.dispatch('sumTurns', n);
      const counter = this.layout.labelWords - 1;
      r[6] = Math.max(r[6], this.labels[counter]);
      this.labels[counter] = 0;
    }
    return r;
  }
  finish() {
    this.words[H.OUT_SLOT] = BATCH;
    this.dispatch('finishState', 1);
    return this.record(BATCH);
  }
  close() {
    if (this.plan) this.native.free_plan(this.plan);
    if (this.ptr) this.native.free(this.ptr);
    if (this.labelPtr) this.native.free(this.labelPtr);
    this.plan = this.ptr = this.labelPtr = 0;
  }
}
