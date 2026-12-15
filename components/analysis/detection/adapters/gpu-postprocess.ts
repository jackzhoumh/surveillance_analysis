import shader from './postprocess.wgsl?raw';
import type {ModelSpec} from '../../../contracts/types';
import type {Hit} from './detectors';

type Head = {
  kind: number;
  count: number;
  grid: number;
  transposed: boolean;
  stride: number;
  inputs: number[];
};
type Mapping = {left: number; top: number; w: number; h: number};
export type DeviceValues = {deviceBuffer: any; byteOffset: number; length: number};
type Values = ArrayLike<number | bigint> | DeviceValues;
export type PostOutputs = Record<string, {dims: readonly number[]; data: Values}>;

/** Tensor shapes determine dispatch sizes. Scoring, regression, NMS, clipping and
 * box mapping all run on the selected inference device. Host code labels final hits. */
export class GpuPostprocess {
  private pipes: any[] = [];
  private layout: any;
  private buffers: any[] = [];
  private signature = '';
  private constructor(
    private device: any,
    private model: ModelSpec,
    private limit: number,
  ) {}
  static async open(device: any, model: ModelSpec, limit: number) {
    const post = new GpuPostprocess(device, model, limit),
      visibility = (globalThis as any).GPUShaderStage.COMPUTE;
    post.layout = device.createBindGroupLayout({
      entries: ['uniform', 'read-only-storage', 'storage', 'storage', 'storage'].map(
        (type, binding) => ({binding, visibility, buffer: {type}}),
      ),
    });
    const layout = device.createPipelineLayout({bindGroupLayouts: [post.layout]});
    const module = device.createShaderModule({code: shader});
    const errors = (await module.getCompilationInfo()).messages.filter(
      (m: any) => m.type === 'error',
    );
    if (errors.length) throw Error(errors.map((x: any) => x.lineNum + ' ' + x.message).join(' · '));
    post.pipes = await Promise.all(
      ['decode', 'selectDetections'].map((entryPoint) =>
        device.createComputePipelineAsync({layout, compute: {module, entryPoint}}),
      ),
    );
    return post;
  }
  private heads(outputs: PostOutputs) {
    const tensors = Object.values(outputs),
      s = this.model,
      C = s.labels.length;
    const pieces: Values[] = [s.labels.map((label) => Number(!!label))];
    let words = C;
    const add = (data: Values) => {
      const start = words;
      pieces.push(data);
      words += data.length;
      return start;
    };
    const heads: Head[] = [];
    const push = (
      kind: number,
      count: number,
      inputs: number[],
      grid = 0,
      stride = 0,
      transposed = false,
    ) => {
      if (!Number.isSafeInteger(count) || count < 0)
        throw Error('Invalid detector output dimensions');
      heads.push({kind, count, inputs, grid, stride, transposed});
    };
    if (s.profile === 'nanodet') {
      for (const cls of tensors.filter((t) => t.dims.length === 3 && t.dims[2] === C)) {
        const count = cls.dims[1],
          grid = Math.round(Math.sqrt(count));
        const reg = tensors.find((t) => t !== cls && t.dims[1] === count && t.dims[2] === 32);
        if (
          !reg ||
          grid * grid !== count ||
          cls.data.length !== count * C ||
          reg.data.length !== 32 * count
        )
          throw Error('Invalid NanoDet levels');
        push(3, count, [add(cls.data), add(reg.data)], grid, s.size / grid);
      }
    } else if (s.profile === 'rtdetr') {
      const scores = outputs.logits ?? tensors.find((t) => t.dims.at(-1) === C);
      const boxes = outputs.pred_boxes ?? tensors.find((t) => t.dims.at(-1) === 4);
      if (
        !scores ||
        !boxes ||
        scores.dims[1] !== boxes.dims[1] ||
        scores.data.length !== C * boxes.dims[1]
      )
        throw Error('Invalid RT-DETR outputs');
      push(6, scores.data.length, [add(scores.data), add(boxes.data)]);
    } else if (s.profile === 'split') {
      const entries = Object.entries(outputs);
      const box = tensors.find((t) => t.dims.at(-1) === 4);
      const score = entries.find(([k]) => /score|conf/i.test(k))?.[1];
      const cls = entries.find(([k]) => /class|label/i.test(k))?.[1];
      if (
        !box ||
        !score ||
        !cls ||
        box.data.length !== score.data.length * 4 ||
        cls.data.length !== score.data.length
      )
        throw Error('Invalid box/score/class outputs');
      push(5, score.data.length, [add(box.data), add(score.data), add(cls.data)]);
    } else {
      const t = tensors[0],
        dims = t?.dims.slice(-2);
      if (!dims || dims.length !== 2 || t.data.length !== dims[0] * dims[1])
        throw Error('Invalid detector shape');
      const base = add(t.data);
      if (s.profile === 'nms') {
        if (dims[1] !== 6) throw Error('Invalid NMS shape');
        push(4, dims[0], [base]);
      } else if (s.profile === 'yolox') {
        let pos = 0;
        for (const stride of [8, 16, 32]) {
          const grid = s.size / stride;
          push(2, grid * grid, [base + pos * (5 + C)], grid, stride);
          pos += grid * grid;
        }
        if (pos !== dims[0] || dims[1] !== C + 5) throw Error('Invalid YOLOX grid');
      } else {
        const objectness = s.profile === 'yolo-objectness';
        const channels = C + (objectness ? 5 : 4),
          transposed = dims[0] === channels;
        if (!transposed && dims[1] !== channels) throw Error('Invalid YOLO channels');
        push(objectness ? 1 : 0, transposed ? dims[1] : dims[0], [base], 0, 0, transposed);
      }
    }
    if (!heads.length) throw Error('Missing detector output levels');
    return {heads, pieces, words};
  }
  async decode(outputs: PostOutputs, threshold: number, mapping: Mapping): Promise<Hit[]> {
    const {heads, pieces, words} = this.heads(outputs),
      d = this.device;
    const count = heads.reduce((n, h) => n + h.count, 0);
    if (!count) return [];
    const cap =
      this.model.profile === 'nms'
        ? count
        : Math.min(count, this.model.profile === 'rtdetr' ? 300 : 100);
    const sizes = [256 * heads.length, 4 * words, 32 * count, 32 * cap, 4, 8 + 32 * cap];
    if (
      Math.max(...sizes) > Math.min(d.limits.maxBufferSize, d.limits.maxStorageBufferBindingSize) ||
      (this.limit && sizes.reduce((s, n) => s + n, 0) > this.limit)
    )
      throw Error('GPU postprocessing exceeds buffer budget');
    const shape = sizes.join('/');
    if (shape !== this.signature) {
      this.close();
      const u = (globalThis as any).GPUBufferUsage;
      const usages = [
        u.UNIFORM | u.COPY_DST,
        u.STORAGE | u.COPY_DST,
        u.STORAGE,
        u.STORAGE | u.COPY_SRC,
        u.STORAGE | u.COPY_SRC | u.COPY_DST,
        u.MAP_READ | u.COPY_DST,
      ];
      for (const [i, size] of sizes.entries())
        this.buffers.push(d.createBuffer({size, usage: usages[i]}));
      this.signature = shape;
    }
    let offset = 0;
    const enc = d.createCommandEncoder();
    for (const piece of pieces) {
      if ('deviceBuffer' in piece)
        enc.copyBufferToBuffer(
          piece.deviceBuffer,
          piece.byteOffset,
          this.buffers[1],
          4 * offset,
          4 * piece.length,
        );
      else {
        const values = piece instanceof Float32Array ? piece : Float32Array.from(piece, Number);
        d.queue.writeBuffer(this.buffers[1], 4 * offset, values);
      }
      offset += piece.length;
    }
    enc.clearBuffer(this.buffers[4]);
    let first = 0;
    const groups = heads.map((head, i) => {
      const buffer = new ArrayBuffer(80),
        u = new Uint32Array(buffer),
        f = new Float32Array(buffer);
      u.set([
        head.kind,
        head.count,
        first,
        this.model.labels.length,
        head.grid,
        Number(head.transposed),
        Number(this.model.boxOrder === 'yxyx'),
        0,
      ]);
      u.set(head.inputs, 8);
      f.set(
        [
          this.model.size,
          threshold,
          head.stride,
          this.model.normalizedBoxes ? this.model.size : 1,
          mapping.left,
          mapping.top,
          mapping.w,
          mapping.h,
        ],
        12,
      );
      d.queue.writeBuffer(this.buffers[0], 256 * i, buffer);
      first += head.count;
      return d.createBindGroup({
        layout: this.layout,
        entries: this.buffers.slice(0, 5).map((buf, binding) => ({
          binding,
          resource: binding ? {buffer: buf} : {buffer: buf, offset: 256 * i, size: 80},
        })),
      });
    });
    const pass = enc.beginComputePass();
    pass.setPipeline(this.pipes[0]);
    heads.forEach((h, i) => {
      if (h.count) {
        pass.setBindGroup(0, groups[i]);
        pass.dispatchWorkgroups(Math.ceil(h.count / 64));
      }
    });
    pass.setPipeline(this.pipes[1]);
    pass.setBindGroup(0, groups[0]);
    pass.dispatchWorkgroups(1);
    pass.end();
    const read = this.buffers[5];
    enc.copyBufferToBuffer(this.buffers[4], 0, read, 0, 4);
    enc.copyBufferToBuffer(this.buffers[3], 0, read, 8, cap * 32);
    d.queue.submit([enc.finish()]);
    await read.mapAsync((globalThis as any).GPUMapMode.READ);
    try {
      const buf = read.getMappedRange(),
        u = new Uint32Array(buf),
        f = new Float32Array(buf);
      if (u[0] > cap) throw Error('Invalid GPU detection count');
      const result: Hit[] = [];
      for (let i = 0; i < u[0]; i++) {
        const j = 2 + 8 * i;
        result.push({
          x: f[j],
          y: f[j + 1],
          w: f[j + 2],
          h: f[j + 3],
          confidence: f[j + 4],
          label: this.model.labels[u[j + 5]],
        });
      }
      return result;
    } finally {
      read.unmap();
    }
  }
  close() {
    for (const buffer of this.buffers) buffer.destroy();
    this.buffers = [];
    this.signature = '';
  }
}
