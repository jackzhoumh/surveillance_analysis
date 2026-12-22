import shader from './farneback.wgsl?raw';
import type {FlowField} from './stability';

function nearestEven(v: number) {
  const f = Math.floor(v);
  return v - f === 0.5 ? f + (f % 2) : Math.round(v);
}

function coefficients(level: number) {
  const g = Float32Array.from({length: 6}, (_, i) => Math.exp((-i * i) / (2 * 1.1 ** 2)));
  const total = 2 * g.reduce((a, b) => a + b, 0) - g[0];
  for (let i = 0; i < g.length; i++) g[i] /= total;
  let a = 0,
    b = 0,
    c = 0,
    d = 0;
  for (let y = -5; y <= 5; y++)
    for (let x = -5; x <= 5; x++) {
      const w = Math.fround(g[Math.abs(x)] * g[Math.abs(y)]);
      a += w;
      b += w * x * x;
      c += w * x ** 4;
      d += w * x * x * y * y;
    }
  const det = (c - d) * (a * (c + d) - 2 * b * b);
  const sigma = (2 ** level - 1) * 0.5;
  const radius = Math.max(3, nearestEven(sigma * 5) | 1) >> 1;
  const blur = Array.from({length: radius + 1}, (_, i) =>
    sigma ? Math.exp((-i * i) / (2 * sigma * sigma)) : i === 0 ? 2 : 1,
  );
  const sum = 2 * blur.reduce((a, b) => a + b, 0) - blur[0];
  return {
    radius,
    values: Float32Array.of(
      ...g,
      1 / b,
      (b * (d - c)) / det,
      (a * c - b * b) / det,
      1 / d,
      ...blur.map((v) => v / sum),
    ),
  };
}

/** OpenCV Farneback configuration used by the CPU bridge: half-size area input,
 * pyramid 0.5 / 2, 11-pixel box, 2 refinements and degree-2 projection (5, 1.1). */
export class GpuFlow {
  submissions = 0;
  get vramBytes() {
    return this.all.reduce((sum, b) => sum + b.size, 0);
  }
  private all: any[] = [];
  private pipes = new Map<string, any>();
  private levels: {pixels: number; group: any}[] = [];
  private raw: any;
  private arena: any;
  private read: any;
  private flowOffset = 0;
  private packed: Uint32Array<ArrayBuffer>;
  readonly w: number;
  readonly h: number;
  private constructor(
    private device: any,
    private width: number,
    private height: number,
  ) {
    this.w = Math.max(1, width >> 1);
    this.h = Math.max(1, height >> 1);
    this.packed = new Uint32Array(width * height);
  }
  static async open(device: any, width: number, height: number) {
    const self = new GpuFlow(device, width, height);
    try {
      await self.init();
      return self;
    } catch (e) {
      self.close();
      throw e;
    }
  }
  private async init() {
    const d = this.device,
      u = (globalThis as any).GPUBufferUsage,
      stage = (globalThis as any).GPUShaderStage.COMPUTE;
    const buffer = (bytes: number, usage: number) => {
      const b = d.createBuffer({size: bytes, usage});
      this.all.push(b);
      return b;
    };
    const n = this.w * this.h;
    const offsets: number[] = [];
    let words = 0;
    for (const channels of [2, 2, 2, 2, 6, 10, 2, 2, 5, 5]) {
      offsets.push(words);
      words += channels * n;
    }
    this.flowOffset = offsets[6] * 4;
    this.raw = buffer(this.packed.byteLength, u.STORAGE | u.COPY_DST);
    this.arena = buffer(words * 4, u.STORAGE | u.COPY_SRC);
    this.read = buffer(8 * n, u.COPY_DST | u.MAP_READ);
    const layout = d.createBindGroupLayout({
      entries: ['uniform', 'read-only-storage', 'storage', 'read-only-storage'].map(
        (type, binding) => ({binding, visibility: stage, buffer: {type}}),
      ),
    });
    const pipelineLayout = d.createPipelineLayout({bindGroupLayouts: [layout]}),
      module = d.createShaderModule({code: shader});
    const errors = (await module.getCompilationInfo()).messages.filter(
      (m: any) => m.type === 'error',
    );
    if (errors.length)
      throw Error(errors.map((m: any) => m.lineNum + ': ' + m.message).join(' · '));
    await Promise.all(
      [
        'area',
        'blurX',
        'blurY',
        'resizeLevel',
        'expansionY',
        'expansionX',
        'equations',
        'boxX',
        'solve',
        'preserveFlow',
      ].map(async (name) =>
        this.pipes.set(
          name,
          await d.createComputePipelineAsync({
            layout: pipelineLayout,
            compute: {module, entryPoint: name},
          }),
        ),
      ),
    );
    let top = 0;
    while (top < 2 && Math.min(this.w, this.h) / 2 ** (top + 1) >= 32) top++;
    let previousW = 0,
      previousH = 0;
    for (let level = top; level >= 0; level--) {
      const w = nearestEven(this.w / 2 ** level),
        h = nearestEven(this.h / 2 ** level);
      const {values, radius} = coefficients(level);
      const config = Uint32Array.of(
        this.width,
        this.height,
        this.w,
        this.h,
        w,
        h,
        previousW,
        previousH,
        ...offsets,
        radius,
        0,
      );
      const params = buffer(config.byteLength, u.UNIFORM | u.COPY_DST),
        weights = buffer(values.byteLength, u.STORAGE | u.COPY_DST);
      d.queue.writeBuffer(params, 0, config);
      d.queue.writeBuffer(weights, 0, values);
      this.levels.push({
        pixels: w * h,
        group: d.createBindGroup({
          layout,
          entries: [params, this.raw, this.arena, weights].map((buffer, binding) => ({
            binding,
            resource: {buffer},
          })),
        }),
      });
      previousW = w;
      previousH = h;
    }
  }
  async flow(
    previous: Uint8Array,
    current: Uint8Array,
    wait: <T>(pending: Promise<T>) => Promise<T>,
  ): Promise<FlowField | null> {
    if (this.w < 8 || this.h < 8) return null;
    if (previous.length !== this.packed.length || current.length !== previous.length)
      throw Error('Invalid flow frame size');
    for (let i = 0; i < previous.length; i++) this.packed[i] = previous[i] | (current[i] << 8);
    const d = this.device;
    d.queue.writeBuffer(this.raw, 0, this.packed);
    const e = d.createCommandEncoder();
    this.compute(e);
    e.copyBufferToBuffer(this.arena, this.flowOffset, this.read, 0, 8 * this.w * this.h);
    this.submissions++;
    d.queue.submit([e.finish()]);
    await wait(this.read.mapAsync((globalThis as any).GPUMapMode.READ));
    try {
      return {
        data: new Float32Array(this.read.getMappedRange()).slice(),
        width: this.w,
        height: this.h,
      };
    } finally {
      this.read.unmap();
    }
  }
  flowOnDevice(packed: any, destination: any) {
    if (this.w < 8 || this.h < 8) return false;
    const d = this.device,
      e = d.createCommandEncoder();
    e.copyBufferToBuffer(packed, 0, this.raw, 0, this.width * this.height * 4);
    this.compute(e);
    e.copyBufferToBuffer(this.arena, this.flowOffset, destination, 0, 8 * this.w * this.h);
    d.queue.submit([e.finish()]);
    this.submissions++;
    return true;
  }
  private compute(e: any) {
    const pass = e.beginComputePass();
    const run = (name: string, pixels: number) => {
      pass.setPipeline(this.pipes.get(name));
      pass.dispatchWorkgroups(Math.ceil(pixels / 128));
    };
    for (const [index, {pixels, group}] of this.levels.entries()) {
      pass.setBindGroup(0, group);
      if (!index) run('area', this.w * this.h);
      run('blurX', this.w * this.h);
      run('blurY', this.w * this.h);
      for (const stage of [
        'resizeLevel',
        'expansionY',
        'expansionX',
        'equations',
        'boxX',
        'solve',
        'equations',
        'boxX',
        'solve',
      ])
        run(stage, pixels);
      if (index + 1 < this.levels.length) run('preserveFlow', pixels);
    }
    pass.end();
  }
  close() {
    for (const b of this.all) b.destroy();
  }
}
