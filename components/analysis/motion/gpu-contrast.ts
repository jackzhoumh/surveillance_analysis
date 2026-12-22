import shader from './local-contrast.wgsl?raw';

/** Resized analysis pixels in, canonical luminance and signed Q8 contrast out. */
export class GpuContrast {
  submissions = 0;
  get vramBytes() {
    return this.buffers.reduce((sum, b) => sum + b.size, 0);
  }
  private buffers: any[] = [];
  private stages: {pipeline: any; group: any}[] = [];
  private constructor(
    private device: any,
    private pixels: number,
  ) {}

  static async open(device: any, width: number, height: number, dark: boolean) {
    const instance = new GpuContrast(device, width * height);
    const u = (globalThis as any).GPUBufferUsage;
    const n = width * height;
    const spec = [
      [16, u.UNIFORM | u.COPY_DST],
      [n * 4, u.STORAGE | u.COPY_DST | u.COPY_SRC],
      [n * 8, u.STORAGE],
      [n * 4, u.STORAGE | u.COPY_SRC],
      [n * 4, u.COPY_DST | u.MAP_READ],
    ];
    try {
      for (const [size, usage] of spec) instance.buffers.push(device.createBuffer({size, usage}));
      device.queue.writeBuffer(
        instance.buffers[0],
        0,
        Uint32Array.of(width, height, Number(dark), 0),
      );
      const module = device.createShaderModule({code: shader});
      for (const entryPoint of ['horizontal', 'vertical']) {
        const pipeline = await device.createComputePipelineAsync({
          layout: 'auto',
          compute: {module, entryPoint},
        });
        const entries = (entryPoint === 'horizontal' ? [0, 1, 2] : [0, 1, 2, 3]).map((binding) => ({
          binding,
          resource: {buffer: instance.buffers[binding]},
        }));
        instance.stages.push({
          pipeline,
          group: device.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries}),
        });
      }
      return instance;
    } catch (error) {
      instance.close();
      throw error;
    }
  }

  private encode(rgba: Uint8ClampedArray) {
    if (rgba.length !== this.pixels * 4) throw Error('Invalid analysis image size');
    const d = this.device,
      buffers = this.buffers;
    d.queue.writeBuffer(buffers[1], 0, rgba);
    const encoder = d.createCommandEncoder(),
      pass = encoder.beginComputePass();
    for (const {pipeline, group} of this.stages) {
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(this.pixels / 128));
    }
    pass.end();
    return encoder;
  }
  submit(rgba: Uint8ClampedArray) {
    this.device.queue.submit([this.encode(rgba).finish()]);
    this.submissions++;
    return {rgba: this.buffers[1], features: this.buffers[3]};
  }
  async measure(rgba: Uint8ClampedArray, wait: <T>(promise: Promise<T>) => Promise<T>) {
    const encoder = this.encode(rgba),
      buffers = this.buffers,
      d = this.device;
    encoder.copyBufferToBuffer(buffers[3], 0, buffers[4], 0, rgba.byteLength);
    this.submissions++;
    d.queue.submit([encoder.finish()]);
    await wait(buffers[4].mapAsync((globalThis as any).GPUMapMode.READ));
    try {
      const words = new Uint32Array(buffers[4].getMappedRange());
      const luma = new Uint8Array(this.pixels),
        norm = new Int16Array(this.pixels);
      for (let i = 0; i < words.length; i++) {
        luma[i] = words[i] & 255;
        norm[i] = words[i] >> 16;
      }
      return {luma, norm};
    } finally {
      buffers[4].unmap();
    }
  }
  close() {
    for (const buffer of this.buffers) buffer.destroy();
  }
}
