import shader from './mog2.wgsl?raw';

export class GpuMog2 {
  submissions = 0;
  get vramBytes() {
    return this.buffers.reduce((sum, b) => sum + b.size, 0);
  }
  private buffers: any[] = [];
  private steps: {pipeline: any; bindings: any}[] = [];
  private frames = 0;
  private constructor(
    private device: any,
    private width: number,
    private height: number,
    private threshold: number,
  ) {}
  static async open(device: any, w: number, h: number, threshold: number) {
    const self = new GpuMog2(device, w, h, threshold);
    const u = (globalThis as any).GPUBufferUsage,
      n = w * h;
    try {
      const specs = [
        [16, u.UNIFORM | u.COPY_DST],
        [4 * n, u.STORAGE | u.COPY_DST],
        [32 * 5 * n, u.STORAGE],
        [4 * n, u.STORAGE],
        [4 * n, u.STORAGE | u.COPY_SRC],
        [4 * n, u.STORAGE],
        [4 * n, u.MAP_READ | u.COPY_DST],
      ];
      for (const [size, usage] of specs) self.buffers.push(device.createBuffer({size, usage}));
      const mod = device.createShaderModule({code: shader});
      const stages = ['update', 'erode3', 'dilate3', 'dilate5', 'erode5'];
      self.steps = await Promise.all(
        stages.map(async (name, i) => {
          const pipeline = await device.createComputePipelineAsync({
            layout: 'auto',
            compute: {module: mod, entryPoint: name},
          });
          const indices = i ? [0, 4, 5] : [0, 1, 2, 3, 4];
          const bindings = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: indices.map((binding) => ({
              binding,
              resource: {buffer: self.buffers[binding]},
            })),
          });
          return {pipeline, bindings};
        }),
      );
      return self;
    } catch (error) {
      self.close();
      throw error;
    }
  }
  async apply(
    rgba: Uint8ClampedArray,
    rate: number,
    measure: boolean,
    wait: <T>(p: Promise<T>) => Promise<T>,
    sourceBuffer?: any,
    readback = true,
  ) {
    const n = this.width * this.height;
    if (rgba.byteLength !== 4 * n) throw Error('Invalid MOG2 frame size');
    this.frames++;
    const alpha = rate >= 0 && this.frames > 1 ? rate : 1 / Math.min(2 * this.frames, 25);
    const config = new ArrayBuffer(16);
    new Uint32Array(config).set([this.width, this.height]);
    new Float32Array(config).set([alpha, this.threshold], 2);
    const d = this.device,
      e = d.createCommandEncoder();
    d.queue.writeBuffer(this.buffers[0], 0, config);
    if (sourceBuffer) e.copyBufferToBuffer(sourceBuffer, 0, this.buffers[1], 0, n * 4);
    else d.queue.writeBuffer(this.buffers[1], 0, rgba);
    const total = measure && this.width >= 8 && this.height >= 8 ? this.steps.length : 1;
    const pass = e.beginComputePass();
    for (const {pipeline, bindings} of this.steps.slice(0, total)) {
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindings);
      pass.dispatchWorkgroups(Math.ceil(n / 128));
    }
    pass.end();
    if (measure && readback) e.copyBufferToBuffer(this.buffers[4], 0, this.buffers[6], 0, n * 4);
    this.submissions++;
    d.queue.submit([e.finish()]);
    if (!measure || !readback) return;
    const staging = this.buffers[6];
    await wait(staging.mapAsync((globalThis as any).GPUMapMode.READ));
    try {
      const raw = new Uint32Array(staging.getMappedRange());
      const fg = new Uint8Array(n),
        darkFg = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        fg[i] = raw[i] & 1;
        darkFg[i] = (raw[i] >> 1) & 1;
      }
      return {fg, darkFg};
    } finally {
      staging.unmap();
    }
  }
  get flagsBuffer() {
    return this.buffers[4];
  }
  close() {
    for (const b of this.buffers) b.destroy();
  }
}
