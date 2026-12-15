import type {NightEnhanceMode, Region, RoiFrameObservation} from '../../contracts/types';
import {roiBounds} from './measure';
import shader from './roi-gate.wgsl?raw';
import targetShader from './target-stability.wgsl?raw';
import historyShader from './history-ring.wgsl?raw';
import {category} from '../detection/adapters/categories';
import {COLORS, hasConditions} from './target-colors';
import type {Hit} from '../detection/adapters/detectors';
import type {FlowField, MotionEvidence} from './stability';
import type {Target} from '../../contracts/types';

export interface PixelHistory {
  luma: Uint8Array;
  norm: Int16Array;
}

export class GpuRoiGate {
  submissions = 0;
  get hostBytes() {
    return this.words?.byteLength ?? 0;
  }
  get vramBytes() {
    return [...this.buffers, ...this.ring].reduce((sum, b) => sum + b.size, 0) + 2 * this.hitBytes;
  }
  private buffers: any[] = [];
  private stages: {pipeline: any; group: any; size: 'one' | 'pixels'}[] = [];
  private words?: Uint32Array<ArrayBuffer>;
  private ring: any[] = [];
  private ringPos = 0;
  private seen = 0;
  private historyPipeline: any;
  private residentFlow = false;
  get previousAvailable() {
    return this.hasPrevious;
  }
  get flowInput() {
    return this.buffers[7];
  }
  get flowOutput() {
    return this.buffers[6];
  }
  flowComplete(available: boolean) {
    this.residentFlow = available;
  }
  private firstRoi = true;
  private hasPrevious = false;
  private hasForeground = false;
  private ctorConfig = new ArrayBuffer(48);
  private verifiers: any[] = [];
  private hitBuffer?: any;
  private hitRead?: any;
  private hitBytes = 0;
  private lastFlow?: FlowField;

  private constructor(
    private device: any,
    private width: number,
    private height: number,
  ) {}

  static async open(device: any, width: number, height: number, regions: Region[], lookback = 1) {
    const gate = new GpuRoiGate(device, width, height);
    const u = (globalThis as any).GPUBufferUsage;
    const maxArea = Math.max(
      1,
      ...regions.map((r) => {
        const b = roiBounds(width, height, r);
        return b.w * b.h;
      }),
    );
    const maxBoxes = Math.floor(maxArea / Math.max(12, Math.ceil(maxArea / 400))) + 1;
    const specs = [
      [48, u.UNIFORM | u.COPY_DST],
      [width * height * 4, u.STORAGE | u.COPY_DST],
      [width * height * 16, u.STORAGE | u.COPY_DST],
      [(7 * maxArea + 1) * 4, u.STORAGE | u.COPY_DST],
      [(128 + 12 * Math.max(maxBoxes, 400)) * 4, u.STORAGE | u.COPY_SRC],
      [44 * 4, u.COPY_DST | u.MAP_READ],
      [Math.max(8, (width >> 1) * (height >> 1) * 8), u.COPY_DST | u.STORAGE],
      [width * height * 4, u.STORAGE | u.COPY_SRC],
      [width * height * 4, u.STORAGE],
    ];
    const stages = [
      ['tiles', [0, 2, 4]],
      ['fit', [0, 4]],
      ['survey', [0, 1, 2, 3, 4]],
      ['illumination', [0, 2, 4]],
      ['componentsInit', [0, 3, 4]],
      ['link', [0, 3]],
      ['componentBoxes', [0, 3]],
      ['compactBoxes', [0, 3, 4]],
      ['mergeBoxes', [0, 3, 4]],
    ] as const;
    try {
      for (const [size, usage] of specs) gate.buffers.push(device.createBuffer({size, usage}));
      for (let i = 0; i < lookback; i++)
        gate.ring.push(
          device.createBuffer({size: width * height * 4, usage: u.STORAGE | u.COPY_DST}),
        );
      gate.historyPipeline = await device.createComputePipelineAsync({
        layout: 'auto',
        compute: {module: device.createShaderModule({code: historyShader}), entryPoint: 'history'},
      });
      const module = device.createShaderModule({code: shader + '\n' + targetShader});
      const errors = (await module.getCompilationInfo()).messages.filter(
        (m: any) => m.type === 'error',
      );
      if (errors.length)
        throw Error(errors.map((m: any) => m.lineNum + ' ' + m.message).join(' · '));
      gate.stages = await Promise.all(
        stages.map(async ([entryPoint, bindings], i) => {
          const pipeline = await device.createComputePipelineAsync({
            layout: 'auto',
            compute: {module, entryPoint},
          });
          const group = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: bindings.map((binding) => ({
              binding,
              resource: {buffer: gate.buffers[binding]},
            })),
          });
          return {pipeline, group, size: i < 4 || i === 8 ? ('one' as const) : ('pixels' as const)};
        }),
      );
      gate.verifiers = await Promise.all(
        ['candidates', 'verifyTargets'].map((entryPoint) =>
          device.createComputePipelineAsync({layout: 'auto', compute: {module, entryPoint}}),
        ),
      );
      return gate;
    } catch (error) {
      gate.close();
      throw error;
    }
  }

  frameOnDevice(input: {rgba: any; features: any}, foreground: any) {
    const d = this.device,
      encoder = d.createCommandEncoder(),
      pixels = this.width * this.height;
    const prev = this.seen
      ? this.ring[(this.ringPos + this.ring.length - 1) % this.ring.length]
      : input.features;
    const past = this.seen
      ? this.ring[this.seen >= this.ring.length ? this.ringPos : 0]
      : input.features;
    encoder.copyBufferToBuffer(input.rgba, 0, this.buffers[1], 0, 4 * pixels);
    const pass = encoder.beginComputePass();
    pass.setPipeline(this.historyPipeline);
    pass.setBindGroup(
      0,
      d.createBindGroup({
        layout: this.historyPipeline.getBindGroupLayout(0),
        entries: [
          input.features,
          prev,
          past,
          foreground ?? this.buffers[8],
          this.buffers[2],
          this.flowInput,
        ].map((buffer, binding) => ({binding, resource: {buffer}})),
      }),
    );
    pass.dispatchWorkgroups(Math.ceil(pixels / 128));
    pass.end();
    encoder.copyBufferToBuffer(input.features, 0, this.ring[this.ringPos], 0, 4 * pixels);
    d.queue.submit([encoder.finish()]);
    this.submissions++;
    this.hasPrevious = this.seen > 0;
    this.hasForeground = !!foreground;
    this.firstRoi = true;
    this.residentFlow = false;
    this.ringPos = (this.ringPos + 1) % this.ring.length;
    this.seen++;
  }

  frame(
    rgba: Uint8ClampedArray,
    current: PixelHistory,
    previous: PixelHistory | undefined,
    reference: PixelHistory | undefined,
    fg?: Uint8Array | null,
    darkFg?: Uint8Array | null,
  ) {
    const before = previous ?? current,
      lookback = reference ?? current;
    this.words ??= new Uint32Array(this.width * this.height * 4);
    for (let i = 0, j = 0; i < current.luma.length; i++, j += 4) {
      this.words[j] = current.luma[i] | (current.norm[i] << 16);
      this.words[j + 1] = before.luma[i] | (before.norm[i] << 16);
      this.words[j + 2] = lookback.luma[i] | (lookback.norm[i] << 16);
      this.words[j + 3] = (fg?.[i] ?? 0) | ((darkFg?.[i] ?? 0) << 1);
    }
    this.device.queue.writeBuffer(this.buffers[1], 0, rgba);
    this.device.queue.writeBuffer(this.buffers[2], 0, this.words);
    this.hasPrevious = !!previous;
    this.hasForeground = !!fg || !!darkFg;
    this.firstRoi = true;
    this.lastFlow = undefined;
    this.residentFlow = false;
  }

  async measure(
    roi: Region,
    sensitivity: number,
    night: NightEnhanceMode,
    dt: number,
    n: number,
    time: number,
    wait: <T>(work: Promise<T>) => Promise<T>,
  ) {
    const {x, y, w, h} = roiBounds(this.width, this.height, roi);
    const d = this.device,
      config = this.ctorConfig;
    const words = new Uint32Array(config),
      floats = new Float32Array(config);
    words.set([this.width, this.height, x, y, w, h]);
    floats[6] = sensitivity;
    words[7] = night === 'off' ? 0 : night === 'on' ? 2 : 1;
    words[8] = Number(this.hasPrevious);
    floats[9] = Number.isFinite(dt) ? dt : 0;
    words[10] = Number(this.hasForeground);
    d.queue.writeBuffer(this.buffers[0], 0, config);
    const encoder = d.createCommandEncoder();
    encoder.clearBuffer(this.buffers[3], 7 * w * h * 4, 4);
    const pass = encoder.beginComputePass();
    for (let i = this.firstRoi ? 0 : 2; i < this.stages.length; i++) {
      const stage = this.stages[i];
      pass.setPipeline(stage.pipeline);
      pass.setBindGroup(0, stage.group);
      pass.dispatchWorkgroups(stage.size === 'one' ? 1 : Math.ceil((w * h) / 128));
    }
    pass.end();
    this.firstRoi = false;
    const read = this.buffers[5];
    encoder.copyBufferToBuffer(this.buffers[4], 0, read, 0, 44 * 4);
    this.submissions++;
    d.queue.submit([encoder.finish()]);
    await wait(read.mapAsync((globalThis as any).GPUMapMode.READ));
    try {
      const data = read.getMappedRange(),
        u = new Uint32Array(data),
        f = new Float32Array(data);
      const blobs = Array.from({length: u[18]}, (_, i) => {
        const j = 20 + 4 * i;
        return {
          x: roi.x + (u[j] / w) * roi.w,
          y: roi.y + (u[j + 1] / h) * roi.h,
          w: ((u[j + 2] - u[j]) / w) * roi.w,
          h: ((u[j + 3] - u[j + 1]) / h) * roi.h,
        };
      });
      const observation: RoiFrameObservation = {
        n,
        time,
        weatherOnly: !!u[2],
        meanLuma: f[3],
        p25Luma: f[4],
        darkRatio: f[5],
        brightRatio: f[6],
        whiteBrightRatio: f[7],
        meanSat: f[8],
        rawMotionRatio: f[9],
        darkFgRatio: f[10],
        quadLuma: [f[11], f[12], f[13], f[14]],
        ...(blobs.length ? {blobs} : {}),
      };
      return {
        passed: !!u[0],
        observation,
        enhance: {enhance: f[16] !== 1, gamma: f[16], clipLimit: f[17]},
      };
    } finally {
      read.unmap();
    }
  }
  async classify(
    roi: Region,
    sensitivity: number,
    night: NightEnhanceMode,
    confidence: number,
    hits: Hit[],
    flow: FlowField | null,
    wait: <T>(work: Promise<T>) => Promise<T>,
  ) {
    const kept: {
      hit: Hit & {colors: NonNullable<Target['colors']>};
      evidence: MotionEvidence;
      low: boolean;
    }[] = [];
    if (!hits.length) return kept;
    const d = this.device,
      u = (globalThis as any).GPUBufferUsage;
    const {x, y, w, h} = roiBounds(this.width, this.height, roi);
    const params = new Uint32Array(this.ctorConfig),
      pFloat = new Float32Array(this.ctorConfig);
    params.set([this.width, this.height, x, y, w, h]);
    pFloat[6] = sensitivity;
    params[7] = night === 'off' ? 0 : night === 'on' ? 2 : 1;
    params[11] = Number(hasConditions(roi)) | (Number(this.residentFlow || !!flow) << 1);
    d.queue.writeBuffer(this.buffers[0], 0, params);
    if (flow && this.lastFlow !== flow) {
      d.queue.writeBuffer(this.buffers[6], 0, flow.data);
      this.lastFlow = flow;
    }
    const stride = 28,
      bytes = hits.length * stride * 4;
    if (bytes > this.hitBytes) {
      this.hitBuffer?.destroy();
      this.hitRead?.destroy();
      this.hitBuffer = d.createBuffer({size: bytes, usage: u.COPY_DST | u.STORAGE | u.COPY_SRC});
      this.hitRead = d.createBuffer({size: bytes, usage: u.COPY_DST | u.MAP_READ});
      this.hitBytes = bytes;
    }
    const data = new ArrayBuffer(bytes),
      words = new Uint32Array(data),
      floats = new Float32Array(data);
    const groups = new Map<string, number>();
    const mask = COLORS.reduce(
      (bits, name, index) => bits | ((roi.targetColors?.includes(name) ? 1 : 0) << index),
      0,
    );
    hits.forEach((hit, i) => {
      const j = i * stride,
        g = category(hit.label);
      if (!groups.has(g)) groups.set(g, groups.size);
      const allowed =
        !roi.targetTypes?.length ||
        roi.targetTypes.includes('class:' + hit.label) ||
        roi.targetTypes.includes('group:' + g);
      floats.set([hit.confidence, confidence], j);
      words.set(
        [
          groups.get(g)!,
          Number(allowed),
          mask,
          Number(g === '机动车'),
          Math.max(0, Math.floor(hit.x * w)),
          Math.max(0, Math.floor(hit.y * h)),
          Math.min(w, Math.ceil((hit.x + hit.w) * w)),
          Math.min(h, Math.ceil((hit.y + hit.h) * h)),
        ],
        j + 4,
      );
    });
    d.queue.writeBuffer(this.hitBuffer, 0, data);
    const encoder = d.createCommandEncoder(),
      pass = encoder.beginComputePass();
    this.verifiers.forEach((pipe, i) => {
      const entries = (i === 0 ? [0, 1, 2, 5, 6] : [0, 2, 5, 6]).map((binding) => ({
        binding,
        resource:
          binding === 5 ? {buffer: this.hitBuffer, size: bytes} : {buffer: this.buffers[binding]},
      }));
      pass.setPipeline(pipe);
      pass.setBindGroup(0, d.createBindGroup({layout: pipe.getBindGroupLayout(0), entries}));
      pass.dispatchWorkgroups(hits.length);
    });
    pass.end();
    encoder.copyBufferToBuffer(this.hitBuffer, 0, this.hitRead, 0, bytes);
    this.submissions++;
    d.queue.submit([encoder.finish()]);
    await wait(this.hitRead.mapAsync((globalThis as any).GPUMapMode.READ, 0, bytes));
    try {
      const buffer = this.hitRead.getMappedRange(0, bytes),
        u32 = new Uint32Array(buffer),
        f32 = new Float32Array(buffer);
      hits.forEach((hit, i) => {
        const j = i * stride;
        if (!u32[j + 18]) return;
        const colors: NonNullable<Target['colors']> = [];
        for (let k = 0; k < 3; k++) {
          const bin = u32[j + 20 + k];
          if (bin < COLORS.length) colors.push({name: COLORS[bin], share: f32[j + 24 + k]});
        }
        kept.push({
          hit: {...hit, colors},
          low: u32[j + 18] === 2,
          evidence: this.hasPrevious
            ? {zp: f32[j + 14], zr: f32[j + 15], cohFlow: f32[j + 19] < 0 ? null : f32[j + 19]}
            : {zp: 0, zr: 0, cohFlow: null},
        });
      });
      return kept;
    } finally {
      this.hitRead.unmap();
    }
  }
  close() {
    for (const b of this.ring) b.destroy();
    this.hitBuffer?.destroy();
    this.hitRead?.destroy();
    for (const buffer of this.buffers) buffer.destroy();
  }
}
