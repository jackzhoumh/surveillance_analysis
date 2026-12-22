import plan from './nanodet-int8-plan.json';
import shader from './nanodet-int8.wgsl?raw';
import type {Outputs} from '../litert';
import type {PostOutputs} from './gpu-postprocess';

/** A fixed graph for exactly the distributed ONNX digest. No substitute weights or CPU EP. */
export class NanoDetGpu {
  static readonly digest = plan.sha256;
  private stages: {pipeline: any; offset: number; groups: number}[] = [];
  private buffers: any[] = [];
  private group: any;
  private outputWords = 0;
  private deviceOutputs: PostOutputs = {};
  private constructor(private device: any) {}
  static async open(device: any, blob: Blob) {
    const bytes = await blob.arrayBuffer();
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) =>
      b.toString(16).padStart(2, '0'),
    ).join('');
    if (digest !== plan.sha256) throw Error('GPU graph does not match selected INT8 weights');
    const session = new NanoDetGpu(device);
    try {
      const u = (globalThis as any).GPUBufferUsage,
        stage = (globalThis as any).GPUShaderStage.COMPUTE;
      const stride = Math.max(256, device.limits.minUniformBufferOffsetAlignment),
        params = new Uint32Array((stride / 4) * plan.steps.length);
      const outputWords = plan.outputs.reduce(
        (n, entry) => n + (entry[2] as number[]).reduce((p, x) => p * x, 1),
        0,
      );
      session.outputWords = outputWords;
      const specs = [
        [params.byteLength, u.UNIFORM | u.COPY_DST],
        [4 * plan.words, u.STORAGE | u.COPY_SRC | u.COPY_DST],
        [Math.ceil(bytes.byteLength / 4) * 4, u.STORAGE | u.COPY_DST],
      ];
      for (const [size, usage] of specs) session.buffers.push(device.createBuffer({size, usage}));
      const layout = device.createBindGroupLayout({
        entries: [
          {binding: 0, visibility: stage, buffer: {type: 'uniform', hasDynamicOffset: true}},
          {binding: 1, visibility: stage, buffer: {type: 'storage'}},
          {binding: 2, visibility: stage, buffer: {type: 'read-only-storage'}},
        ],
      });
      session.group = device.createBindGroup({
        layout,
        entries: [
          {binding: 0, resource: {buffer: session.buffers[0], size: 96}},
          {binding: 1, resource: {buffer: session.buffers[1]}},
          {binding: 2, resource: {buffer: session.buffers[2]}},
        ],
      });
      const pipelineLayout = device.createPipelineLayout({bindGroupLayouts: [layout]});
      const module = device.createShaderModule({code: shader});
      const errors = (await module.getCompilationInfo()).messages.filter(
        (m: any) => m.type === 'error',
      );
      if (errors.length)
        throw Error(errors.map((m: any) => m.lineNum + ' ' + m.message).join(' · '));
      const kernels = new Map<string, any>();
      await Promise.all(
        [...new Set(plan.steps.map((s) => String(s[0])))].map(async (name) => {
          kernels.set(
            name,
            await device.createComputePipelineAsync({
              layout: pipelineLayout,
              compute: {module, entryPoint: name},
            }),
          );
        }),
      );
      plan.steps.forEach(([name, ...args], i) => {
        params.set(args as number[], (i * stride) / 4);
        session.stages.push({
          pipeline: kernels.get(String(name)),
          offset: i * stride,
          groups: Math.ceil(Number(args[0]) / 128),
        });
      });
      device.queue.writeBuffer(session.buffers[0], 0, params);
      device.queue.writeBuffer(session.buffers[2], 0, bytes);
      for (const entry of plan.outputs) {
        const dims = entry[2] as number[],
          length = dims.reduce((p, v) => p * v, 1);
        session.deviceOutputs[String(entry[0])] = {
          dims,
          data: {deviceBuffer: session.buffers[1], byteOffset: 4 * Number(entry[1]), length},
        };
      }
      return session;
    } catch (e) {
      session.close();
      throw e;
    }
  }
  private encode(input: any) {
    const bytes = 3 * 416 * 416 * 4,
      d = this.device,
      e = d.createCommandEncoder(),
      arena = this.buffers[1];
    if (input instanceof Float32Array) {
      if (input.byteLength !== bytes) throw Error('Invalid fixed graph input');
      d.queue.writeBuffer(arena, 0, input);
    } else e.copyBufferToBuffer(input, 0, arena, 0, bytes);
    const pass = e.beginComputePass();
    for (const op of this.stages) {
      pass.setPipeline(op.pipeline);
      pass.setBindGroup(0, this.group, [op.offset]);
      pass.dispatchWorkgroups(op.groups);
    }
    pass.end();
    return e;
  }
  forward(input: any): PostOutputs {
    this.device.queue.submit([this.encode(input).finish()]);
    return this.deviceOutputs;
  }
  async run(input: any): Promise<Outputs> {
    const e = this.encode(input),
      d = this.device,
      arena = this.buffers[1],
      u = (globalThis as any).GPUBufferUsage;
    this.buffers[3] ??= d.createBuffer({
      size: 4 * this.outputWords,
      usage: u.COPY_DST | u.MAP_READ,
    });
    let offset = 0;
    const staging = this.buffers[3];
    for (const entry of plan.outputs) {
      const length = (entry[2] as number[]).reduce((p, v) => p * v, 1);
      e.copyBufferToBuffer(arena, 4 * Number(entry[1]), staging, offset * 4, length * 4);
      offset += length;
    }
    d.queue.submit([e.finish()]);
    await staging.mapAsync((globalThis as any).GPUMapMode.READ);
    try {
      const words = new Float32Array(staging.getMappedRange()).slice(0, this.outputWords);
      offset = 0;
      const outputs: Outputs = {};
      for (const entry of plan.outputs) {
        const dims = entry[2] as number[],
          length = dims.reduce((p, v) => p * v, 1);
        outputs[String(entry[0])] = {dims, data: words.subarray(offset, offset + length)};
        offset += length;
      }
      return outputs;
    } finally {
      staging.unmap();
    }
  }
  close() {
    for (const b of this.buffers) b.destroy();
  }
}
