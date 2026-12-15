import fixed from './fixed.wgsl?raw';
import measure from './measure.wgsl?raw';
import lightTiles from './light-tiles.wgsl?raw';
import spatial from './spatial.wgsl?raw';
import flow from './flow.wgsl?raw';
import parallelFlow from './flow-parallel.wgsl?raw';
import phase from './phase.wgsl?raw';
import fft from './fft-gpu.wgsl?raw';
import events from './events.wgsl?raw';
import {BATCH, fields, H, measureStages, RECORD_WORDS, stages, type ArenaLayout} from './abi.ts';

const single = new Set([
  'fitLighting',
  'selectChannel',
  'chooseCorners',
  'centroids',
  'summarize',
  'classify',
  'finishState',
]);
const transforms: Record<string, [boolean, boolean]> = {
  forwardRows: [false, false],
  forwardCols: [true, false],
  inverseRows: [false, true],
  inverseCols: [true, true],
};
const definitions = fields.map((s, i) => 'const ' + s + ': i32 = ' + i + ';').join('\n');
const bindings = `
@group(0) @binding(0) var<storage,read_write> m:array<i32>;
@group(0) @binding(1) var<storage,read_write> labels:array<atomic<i32>>;
fn labelLoad(i:i32)->i32 {return atomicLoad(&labels[i]);}
fn labelStore(i:i32,v:i32) {atomicStore(&labels[i],v);}
fn labelMin(i:i32,v:i32)->i32 {return atomicMin(&labels[i],v);}
fn addTurn() {atomicAdd(&labels[2*blockCount()+m[NFRAMES]],1);}
`;
const kernel =
  definitions +
  bindings +
  fixed +
  measure +
  lightTiles +
  spatial +
  flow +
  parallelFlow +
  phase +
  fft +
  events +
  stages
    .map((s) => {
      if (s === 'tileStats')
        return '@compute @workgroup_size(64) fn run_tileStats(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){parallelLightTile(i32(group.x),lane);}';
      if (s === 'chooseCorners')
        return '@compute @workgroup_size(64) fn run_chooseCorners(@builtin(local_invocation_index) lane:u32){parallelChooseCorners(lane);}';
      if (s === 'trackPoint')
        return '@compute @workgroup_size(64) fn run_trackPoint(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){parallelTrackPoint(i32(group.x),lane);}';
      if (transforms[s])
        return (
          '@compute @workgroup_size(64) fn run_' +
          s +
          '(@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_index) lane:u32){transformLine(i32(group.x),i32(lane),' +
          transforms[s].join(',') +
          ');}'
        );
      const cached =
        measureStages.includes(s) &&
        !['prepareInput', 'tileStats', 'fitLighting', 'classify', 'advanceReference'].includes(s);
      const guard = cached ? 'if(m[REUSE_SAMPLE]!=0){return;}' : '';
      const size = single.has(s) ? 1 : 64;
      return (
        '@compute @workgroup_size(' +
        size +
        ') fn run_' +
        s +
        '(@builtin(global_invocation_id) id:vec3u) {' +
        guard +
        s +
        '(i32(id.x+id.y*' +
        size * 65535 +
        'u));}'
      );
    })
    .join('\n');
const ingress =
  definitions +
  `
@group(0) @binding(4) var<storage,read_write> captured:array<i32>;
@group(0) @binding(0) var frameTex:texture_2d<f32>;
@group(0) @binding(1) var<storage,read_write> m:array<i32>;
@group(0) @binding(2) var<storage,read> reference:array<u32>;
@group(0) @binding(3) var<storage,read_write> mismatch:array<atomic<u32>>;
fn inputAt(i:i32)->i32 {
  let w=m[W];let h=m[H];
  let dim=vec2i(textureDimensions(frameTex));
  let x=clamp(m[SRC_X]+((2*(i%w)+1)*m[SRC_W])/(2*w),0,dim.x-1);
  let y=clamp(m[SRC_Y]+((2*(i/w)+1)*m[SRC_H])/(2*h),0,dim.y-1);
  let rgb=textureLoad(frameTex,vec2i(x,y),0).rgb;
  var weights=vec3f(0.299,0.587,0.114);
  if(m[GRAY_MATRIX]==1) {weights=vec3f(0.2126,0.7152,0.0722);}
  if(m[GRAY_MATRIX]==2) {weights=vec3f(0.2627,0.6780,0.0593);}
  let luma=clamp(dot(rgb,weights),0.0,1.0);
  // RGB reconstruction can dither chroma-neutral pixels by one code. Recover the
  // source studio-range Y code before the same full-range expansion as FFmpeg.
  let gray=select((i32(round(luma*219.0))*255+109)/219,i32(round(luma*255.0)),m[FULL_RANGE]!=0);
  let bytes=vec3u(round(clamp(rgb,vec3f(0.0),vec3f(1.0))*255.0));
  return i32(u32(gray)|(bytes.r << 8u)|(bytes.g << 16u)|(bytes.b << 24u));
}
@compute @workgroup_size(64) fn verifyInput(@builtin(global_invocation_id) id:vec3u) {
  let i=i32(id.x);if(i>=m[W]*m[H]) {return;}
  let slot=m[OUT_SLOT];
  let input=inputAt(i);
  captured[slot*m[W]*m[H]+i]=input;
  if((input&255)!=i32((reference[i/4] >> u32((i%4)*8))&255u)) {
    atomicOr(&mismatch[0],1u << u32(slot));
  }
}`;
const U = () => (globalThis as any).GPUBufferUsage;
export class JitterGpuProgram {
  private constructor(
    readonly device: any,
    readonly groupLayout: any,
    readonly pipelines: Map<string, any>,
    readonly verify: any,
  ) {}
  static async open(device: any) {
    const visibility = (globalThis as any).GPUShaderStage.COMPUTE;
    const groupLayout = device.createBindGroupLayout({
      entries: [0, 1].map((binding) => ({binding, visibility, buffer: {type: 'storage'}})),
    });
    const layout = device.createPipelineLayout({bindGroupLayouts: [groupLayout]});
    const module = device.createShaderModule({code: kernel});
    const io = device.createShaderModule({code: ingress});
    for (const m of [module, io]) {
      const info = await m.getCompilationInfo();
      const errors = info.messages.filter((v: any) => v.type === 'error');
      if (errors.length)
        throw Error(
          'Jitter WGSL: ' + errors.map((v: any) => v.lineNum + ': ' + v.message).join(' | '),
        );
    }
    const pipelines = new Map<string, any>();
    await Promise.all(
      stages.map(async (s) =>
        pipelines.set(
          s,
          await device.createComputePipelineAsync({
            layout,
            compute: {module, entryPoint: 'run_' + s},
          }),
        ),
      ),
    );
    const make = (entryPoint: string) =>
      device.createComputePipelineAsync({layout: 'auto', compute: {module: io, entryPoint}});
    return new JitterGpuProgram(device, groupLayout, pipelines, await make('verifyInput'));
  }
}
export class JitterGpu {
  private arena: any;
  private labels: any;
  private ref: any;
  private mismatch: any;
  private captured: any;
  private frameParameters: any;
  private inputGroup: any;
  private inputView: any;
  private staging: any;
  private group: any;
  private buffers: any[] = [];
  readonly bytes: number;
  readback = 0;
  submits = 0;
  private lost = false;
  private querySet: any;
  private resolved: any;
  private timingCount = 0;
  readonly stageMs: Record<string, number> = {};
  private readonly timedGroups = [
    ['prepareInput', 'fitLighting', 'photometry'],
    ['preparePixels', 'selectChannel', 'spatial'],
    ['prepareFlow', 'trackPoint', 'opticalFlow'],
    ['fftInput', 'centroids', 'phaseCorrelation'],
    ['erodeMask', 'summarize', 'occlusion'],
    ['classify', 'advanceReference', 'event'],
  ] as const;
  constructor(
    private program: JitterGpuProgram,
    readonly layout: ArenaLayout,
    tables: Int32Array,
  ) {
    const d = program.device,
      u = U();
    if (Math.max(layout.words, layout.labelWords) * 4 > d.limits.maxStorageBufferBindingSize)
      throw Error('Jitter storage limit');
    const alloc = (words: number, usage: number) => {
      const buf = d.createBuffer({size: words * 4, usage});
      this.buffers.push(buf);
      return buf;
    };
    try {
      if (d.features?.has('timestamp-query')) {
        const count = 2 * BATCH * this.timedGroups.length;
        this.querySet = d.createQuerySet({type: 'timestamp', count});
        this.resolved = alloc(count * 2, u.QUERY_RESOLVE | u.COPY_SRC);
      }
      this.arena = alloc(layout.words, u.STORAGE | u.COPY_DST | u.COPY_SRC);
      this.labels = alloc(layout.labelWords, u.STORAGE | u.COPY_DST | u.COPY_SRC);
      this.ref = alloc(Math.ceil(layout.counts.preparePixels / 4), u.STORAGE | u.COPY_DST);
      this.captured = alloc(BATCH * layout.counts.preparePixels, u.STORAGE | u.COPY_SRC);
      this.frameParameters = alloc(4 * BATCH, u.COPY_SRC | u.COPY_DST);
      this.mismatch = alloc(1, u.STORAGE | u.COPY_SRC | u.COPY_DST);
      this.staging = alloc((BATCH + 1) * RECORD_WORDS, u.COPY_DST | u.MAP_READ);
      d.queue.writeBuffer(this.arena, 0, tables);
      this.group = d.createBindGroup({
        layout: program.groupLayout,
        entries: [this.arena, this.labels].map((buffer, binding) => ({
          binding,
          resource: {buffer},
        })),
      });
      this.bytes = this.buffers.reduce((a, b) => a + b.size, 0);
      void d.lost.then(() => {
        this.lost = true;
      });
    } catch (e) {
      this.close();
      throw e;
    }
  }
  private get device() {
    if (this.lost) throw Error('Jitter GPU device lost');
    return this.program.device;
  }
  private write(pos: number, values: Int32Array) {
    this.device.queue.writeBuffer(this.arena, pos * 4, values);
  }
  private encodeDispatch(pass: any, name: string, count: number) {
    const work =
      transforms[name] || name === 'trackPoint' || name === 'tileStats'
        ? count
        : Math.ceil(count / (single.has(name) ? 1 : 64));
    pass.setPipeline(this.program.pipelines.get(name));
    pass.dispatchWorkgroups(Math.min(work, 65535), Math.ceil(work / 65535));
  }
  private dispatch(encoder: any, name: string, count: number) {
    const pass = encoder.beginComputePass();
    pass.setBindGroup(0, this.group);
    this.encodeDispatch(pass, name, count);
    pass.end();
  }
  private measure(encoder: any, timed = false) {
    let pass: any;
    let group = 0;
    for (const stage of measureStages) {
      if (!pass) {
        const timestampWrites =
          timed && this.querySet
            ? {
                querySet: this.querySet,
                beginningOfPassWriteIndex: this.timingCount++,
                endOfPassWriteIndex: this.timingCount++,
              }
            : undefined;
        pass = encoder.beginComputePass(timestampWrites ? {timestampWrites} : {});
        pass.setBindGroup(0, this.group);
      }
      this.encodeDispatch(pass, stage, this.layout.counts[stage]);
      if (timed && this.querySet && stage === this.timedGroups[group][1]) {
        pass.end();
        pass = undefined;
        group++;
      }
    }
    pass?.end();
  }
  private submit(encoder: any) {
    this.device.queue.submit([encoder.finish()]);
    this.submits++;
  }
  private inputPass(encoder: any, frame: VideoFrame, view: any) {
    const matrix = String(frame.colorSpace.matrix);
    this.write(
      H.GRAY_MATRIX,
      Int32Array.of(
        matrix === 'bt709' ? 1 : matrix === 'bt2020-ncl' ? 2 : 0,
        Number(frame.colorSpace.fullRange === true),
      ),
    );
    const pipeline = this.program.verify;
    if (this.inputView !== view) {
      this.inputView = view;
      this.inputGroup = this.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          {binding: 0, resource: view},
          ...[this.arena, this.ref, this.mismatch, this.captured].map((buffer, i) => ({
            binding: i + 1,
            resource: {buffer},
          })),
        ],
      });
    }
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this.inputGroup);
    pass.dispatchWorkgroups(Math.ceil(this.layout.counts.preparePixels / 64));
    pass.end();
  }
  captureInput(frame: VideoFrame, view: any, gray: Uint8Array, slot: number, e: any) {
    this.write(H.OUT_SLOT, Int32Array.of(slot));
    this.device.queue.writeBuffer(this.ref, 0, gray);
    if (slot === 0) e.clearBuffer(this.mismatch);
    this.inputPass(e, frame, view);
  }
  async readMismatchMask() {
    return (await this.read(this.mismatch, 0, 1))[0];
  }
  /** Explicit numerical-audit input. Recording analysis uses the captured texture pixels. */
  step(n: number, tick: number, input: Int32Array, timed = false) {
    this.timingCount = 0;
    this.write(H.FRAME, Int32Array.of(n, tick, Math.floor(tick / 2 ** 32)));
    this.write(H.OUT_SLOT, Int32Array.of(n % BATCH));
    this.write(this.layout.header[H.INPUT], input);
    const encoder = this.device.createCommandEncoder();
    this.measure(encoder, timed);
    this.submit(encoder);
  }
  batch(
    first: number,
    count: number,
    schedule: Float64Array,
    timeBase: number,
    encoder: any,
    timed: boolean,
  ) {
    const parameters = new Int32Array(count * 4);
    for (let i = 0; i < count; i++) {
      const n = first + i,
        tick = Math.round(schedule[n] / timeBase);
      parameters.set([n, tick, Math.floor(tick / 2 ** 32), n % BATCH], 4 * i);
    }
    this.device.queue.writeBuffer(this.frameParameters, 0, parameters);
    this.timingCount = 0;
    const bytes = this.layout.counts.preparePixels * 4;
    for (let i = 0; i < count; i++) {
      encoder.copyBufferToBuffer(this.frameParameters, 16 * i, this.arena, 4 * H.FRAME, 12);
      encoder.copyBufferToBuffer(this.frameParameters, 16 * i + 12, this.arena, 4 * H.OUT_SLOT, 4);
      encoder.copyBufferToBuffer(
        this.captured,
        ((first + i) % BATCH) * bytes,
        this.arena,
        this.layout.header[H.INPUT] * 4,
        bytes,
      );
      this.measure(encoder, timed);
    }
  }
  private async read(buffer: any, word: number, count: number): Promise<Int32Array> {
    const e = this.device.createCommandEncoder();
    e.copyBufferToBuffer(buffer, word * 4, this.staging, 0, count * 4);
    this.submit(e);
    await this.staging.mapAsync((globalThis as any).GPUMapMode.READ, 0, count * 4);
    try {
      this.readback += count * 4;
      return new Int32Array(this.staging.getMappedRange(0, count * 4)).slice();
    } finally {
      this.staging.unmap();
    }
  }
  async records(first: number, count: number) {
    const data = await this.read(
      this.arena,
      this.layout.header[H.OUT] + first * RECORD_WORDS,
      count * RECORD_WORDS,
    );
    return this.decodeRecords(data, count);
  }
  get resultBytes() {
    return (
      Math.ceil((4 * (1 + BATCH * RECORD_WORDS)) / 8) * 8 +
      (this.querySet ? BATCH * this.timedGroups.length * 16 : 0)
    );
  }
  copyResults(encoder: any, target: any, offset: number, first: number, count: number) {
    encoder.copyBufferToBuffer(this.mismatch, 0, target, offset, 4);
    encoder.copyBufferToBuffer(
      this.arena,
      4 * (this.layout.header[H.OUT] + first * RECORD_WORDS),
      target,
      offset + 4,
      4 * count * RECORD_WORDS,
    );
    this.readback += 4 * (1 + count * RECORD_WORDS);
    if (this.timingCount) {
      encoder.resolveQuerySet(this.querySet, 0, this.timingCount, this.resolved, 0);
      encoder.copyBufferToBuffer(
        this.resolved,
        0,
        target,
        offset + this.resultBytes - BATCH * this.timedGroups.length * 16,
        this.timingCount * 8,
      );
      this.readback += this.timingCount * 8;
    }
  }
  takeTimings(data: ArrayBuffer, offset: number) {
    if (!this.timingCount) return;
    const times = new BigUint64Array(
      data,
      offset + this.resultBytes - BATCH * this.timedGroups.length * 16,
      this.timingCount,
    );
    for (let i = 0; i < times.length; i += 2) {
      const name = this.timedGroups[(i / 2) % this.timedGroups.length][2];
      this.stageMs[name] = (this.stageMs[name] ?? 0) + Number(times[i + 1] - times[i]) / 1e6;
    }
  }
  async decodeRecords(data: Int32Array, count: number) {
    const rows: Int32Array[] = [];
    for (let k = 0; k < count; k++) {
      const r = data.subarray(k * RECORD_WORDS, (k + 1) * RECORD_WORDS);
      if (!r[0]) continue;
      if (r[0] === 2) {
        this.write(H.READ_FIRST, Int32Array.of(r[10], r[11]));
        const n = r[11] - r[10] + 1;
        const e = this.device.createCommandEncoder();
        const off = (this.layout.labelWords - 1) * 4;
        e.clearBuffer(this.labels, off, 4);
        this.dispatch(e, 'findTurns', n);
        this.dispatch(e, 'sumTurns', n);
        this.submit(e);
        r[6] = Math.max(r[6], (await this.read(this.labels, this.layout.labelWords - 1, 1))[0]);
      }
      rows.push(r);
    }
    return rows;
  }
  // Full readback is available to the numerical audit only. Production reads event records.
  async auditWords(start: number, count: number) {
    if (count <= this.staging.size / 4) return this.read(this.arena, start, count);
    const buffer = this.device.createBuffer({size: count * 4, usage: U().COPY_DST | U().MAP_READ});
    try {
      const e = this.device.createCommandEncoder();
      e.copyBufferToBuffer(this.arena, start * 4, buffer, 0, count * 4);
      this.submit(e);
      await buffer.mapAsync((globalThis as any).GPUMapMode.READ);
      return new Int32Array(buffer.getMappedRange()).slice();
    } finally {
      buffer.destroy();
    }
  }
  async finish() {
    this.write(H.OUT_SLOT, Int32Array.of(BATCH));
    const e = this.device.createCommandEncoder();
    this.dispatch(e, 'finishState', 1);
    this.submit(e);
    return this.records(BATCH, 1);
  }
  close() {
    this.querySet?.destroy();
    for (const buffer of this.buffers) buffer.destroy();
    this.buffers = [];
  }
}
