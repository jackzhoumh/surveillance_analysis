import shader from './clahe.wgsl?raw';

/** Enhance detector input on its own device. The original texture remains the color reference. */
export class GpuClahe {
  private buffers: any[] = [];
  private output: any;
  private pipelines: any[] = [];
  private width = 0;
  private height = 0;
  private previousGamma = NaN;
  private previousLarge = false;
  private constructor(private device: any) {}

  static async open(device: any) {
    const self = new GpuClahe(device);
    const u = (globalThis as any).GPUBufferUsage;
    try {
      const module = device.createShaderModule({code: shader});
      self.pipelines = await Promise.all(
        ['histograms', 'enhance'].map((entryPoint) =>
          device.createComputePipelineAsync({layout: 'auto', compute: {module, entryPoint}}),
        ),
      );
      for (const [size, usage] of [
        [48, u.UNIFORM | u.COPY_DST],
        [1024, u.STORAGE | u.COPY_DST],
        [64 * 256 * 4, u.STORAGE],
      ])
        self.buffers.push(device.createBuffer({size, usage}));
      return self;
    } catch (error) {
      self.close();
      throw error;
    }
  }

  apply(src: any, w: number, h: number, amount: number, clipLimit: number, contrastCurve = false) {
    const d = this.device;
    const gamma = Math.max(0.8, Math.min(3, Math.round(amount * 100) / 100));
    const large = contrastCurve || w * h > 640 * 640;
    if (gamma !== this.previousGamma || large !== this.previousLarge) {
      const values = Uint32Array.from({length: 256}, (_, v) => {
        const lifted = (v / 255) ** (1 / gamma);
        if (large)
          return Math.round(
            255 *
              (lifted < 0.5 ? 0.5 * (2 * lifted) ** 0.92 : 1 - 0.5 * (2 * (1 - lifted)) ** 0.95),
          );
        return Math.abs(gamma - 1) > 0.02 ? Math.round(lifted * 255) : v;
      });
      d.queue.writeBuffer(this.buffers[1], 0, values);
      this.previousGamma = gamma;
      this.previousLarge = large;
    }
    if (this.width !== w || this.height !== h) {
      this.output?.destroy();
      const t = (globalThis as any).GPUTextureUsage;
      this.output = d.createTexture({
        size: [w, h],
        format: 'rgba8unorm',
        usage: t.STORAGE_BINDING | t.TEXTURE_BINDING | t.COPY_SRC,
      });
      this.width = w;
      this.height = h;
    }
    const padded = !!(w % 8 || h % 8);
    const tw = padded ? Math.floor(w / 8) + 1 : w / 8,
      th = padded ? Math.floor(h / 8) + 1 : h / 8;
    const clip = Math.max(0.5, Math.min(6, Math.round(clipLimit * 10) / 10));
    const enabled = !large && w >= 16 && h >= 16;
    const params = Uint32Array.of(
      w,
      h,
      tw,
      th,
      Math.max(1, Math.floor((clip * tw * th) / 256)),
      large ? 2 : Number(enabled),
      0,
      0,
      0,
      0,
      0,
      0,
    );
    new Float32Array(params.buffer).set([255 / (tw * th), 1 / tw, 1 / th], 6);
    d.queue.writeBuffer(this.buffers[0], 0, params);
    const entries = [
      {binding: 0, resource: src.createView()},
      ...this.buffers.map((buffer, i) => ({binding: i + 1, resource: {buffer}})),
    ];
    const enc = d.createCommandEncoder();
    if (enabled) {
      const p = enc.beginComputePass();
      p.setPipeline(this.pipelines[0]);
      p.setBindGroup(
        0,
        d.createBindGroup({layout: this.pipelines[0].getBindGroupLayout(0), entries}),
      );
      p.dispatchWorkgroups(8, 8);
      p.end();
    }
    const p = enc.beginComputePass();
    p.setPipeline(this.pipelines[1]);
    p.setBindGroup(
      0,
      d.createBindGroup({
        layout: this.pipelines[1].getBindGroupLayout(0),
        entries: [...entries, {binding: 4, resource: this.output.createView()}],
      }),
    );
    p.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
    p.end();
    d.queue.submit([enc.finish()]);
    return this.output;
  }
  close() {
    for (const b of this.buffers) b.destroy();
    this.output?.destroy();
  }
}
