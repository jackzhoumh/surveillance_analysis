import timeShader from './track-time.wgsl?raw';
import nightShader from './night-episodes.wgsl?raw';
import trackShader from './track-association.wgsl?raw';
import finishShader from './track-finalize.wgsl?raw';
import {category} from '../detection/adapters/categories';
import {matchesTargetWithOptions} from './target-colors';
import {
  closestThumbnail,
  orderedTrackFrames,
  type FramePacket,
  type TrackRoiInput,
} from './tracker';
import type {MotionEvidence} from './stability';
import type {NightVehicleResult, NightVehicleEpisode} from './night-vehicle';
import type {MotionEvent, Target} from '../../contracts/types';

const DARK = 0xffffffff;
const SOURCE = ['detector', 'detector-lowconf', 'night-light-motion', 'dark-motion'] as const;
type Assigned = {target: Target; metric?: MotionEvidence};
type Wait = <T>(pending: Promise<T>) => Promise<T>;
const ready: Wait = (p) => p;

function stamp(words: Uint32Array, position: number, time: number) {
  const micro = Math.round(time * 1e6),
    sec = Math.floor(micro / 1e6);
  words[position] = sec;
  words[position + 1] = micro - sec * 1e6;
}
class Scratch {
  buffers: any[] = [];
  private bytes = 0;
  constructor(
    private device: any,
    private budget: number,
  ) {}
  allocate(bytes: number, usage: number) {
    const size = Math.max(4, bytes);
    const limit =
      usage & (globalThis as any).GPUBufferUsage.STORAGE
        ? Math.min(this.device.limits.maxStorageBufferBindingSize, this.device.limits.maxBufferSize)
        : this.device.limits.maxBufferSize;
    if (!Number.isSafeInteger(size) || size > limit)
      throw Error('GPU tracking buffer exceeds device limits');
    if (this.bytes + size > this.budget) throw Error('GPU 事件缓冲超过剩余内存预算');
    const b = this.device.createBuffer({size, usage});
    this.bytes += size;
    this.buffers.push(b);
    return b;
  }
  close() {
    this.buffers.forEach((b) => b.destroy());
  }
}

/** Shards hand over ordered evidence. Only compact detections and public result records cross this boundary. */
export class GpuTracking {
  private pipelines = new Map<string, any>();
  private fault = '';
  private constructor(
    private device: any,
    private budget: number,
  ) {
    device.addEventListener('uncapturederror', this.onError);
    void device.lost.then((reason: any) => {
      this.fault = reason.message || 'GPU tracking device lost';
    });
  }
  private onError = (event: any) => {
    this.fault = event.error?.message || 'GPU tracking error';
  };
  static async open(device: any, budget = Infinity) {
    const self = new GpuTracking(device, budget);
    try {
      for (const [text, entries] of [
        [nightShader, ['episodes']],
        [trackShader, ['advance']],
        [finishShader, ['subtracks', 'stationary', 'confirm', 'uncovered']],
      ] as const) {
        const mod = device.createShaderModule({code: timeShader + '\n' + text});
        const errors = (await mod.getCompilationInfo()).messages.filter(
          (m: any) => m.type === 'error',
        );
        if (errors.length)
          throw Error(errors.map((m: any) => m.lineNum + ' ' + m.message).join(' · '));
        await Promise.all(
          entries.map(async (name) => {
            self.pipelines.set(
              name,
              await device.createComputePipelineAsync({
                layout: 'auto',
                compute: {module: mod, entryPoint: name},
              }),
            );
          }),
        );
      }
      return self;
    } catch (e) {
      self.close();
      throw e;
    }
  }
  close() {
    this.device.removeEventListener('uncapturederror', this.onError);
  }
  private compute(
    pass: any,
    name: string,
    resources: any[],
    indices: readonly number[],
    groups = 1,
  ) {
    const pipe = this.pipelines.get(name);
    const group = this.device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: indices.map((binding) => ({binding, resource: {buffer: resources[binding]}})),
    });
    pass.setPipeline(pipe);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(groups);
  }
  private async read(encoder: any, from: any, buffer: any, bytes: number, wait: Wait, offset = 0) {
    if (this.fault) throw Error(this.fault);
    encoder.copyBufferToBuffer(from, offset, buffer, 0, bytes);
    this.device.queue.submit([encoder.finish()]);
    await wait(buffer.mapAsync((globalThis as any).GPUMapMode.READ, 0, bytes));
    try {
      if (this.fault) throw Error(this.fault);
      return buffer.getMappedRange(0, bytes).slice(0);
    } finally {
      buffer.unmap();
    }
  }

  async night(input: TrackRoiInput, wait: Wait = ready): Promise<NightVehicleResult> {
    const result: NightVehicleResult = {targets: [], episodes: []};
    const {roi, params} = input;
    if (
      params.nightEnhance === 'off' ||
      !matchesTargetWithOptions(roi, 'car', [], {
        colorUncertain: true,
        recallMode: params.recallMode,
      })
    )
      return result;
    const sorted = [
      ...new Map(
        (input.observations ?? [])
          .slice()
          .reverse()
          .map((o) => [o.n, o]),
      ).values(),
    ].sort((a, b) => a.n - b.n || a.time - b.time);
    if (sorted.length < 2) return result;
    const cars = input.targets
      .filter((t) => category(t.label) === '机动车')
      .map((t) => t.time)
      .sort((a, b) => a - b);
    const carStamps = new Uint32Array(Math.max(2, 2 * cars.length));
    cars.forEach((t, i) => stamp(carStamps, 2 * i, t));
    const chunk = Math.min(512, sorted.length),
      d = this.device,
      u = (globalThis as any).GPUBufferUsage,
      mem = new Scratch(d, this.budget);
    try {
      const bindings = [
        mem.allocate(32, u.UNIFORM | u.COPY_DST),
        mem.allocate(64 * chunk, u.STORAGE | u.COPY_DST),
        mem.allocate(96, u.STORAGE),
        mem.allocate(carStamps.byteLength, u.STORAGE | u.COPY_DST),
        mem.allocate(32 * chunk, u.STORAGE | u.COPY_SRC),
      ];
      const read = mem.allocate(32 * chunk, u.COPY_DST | u.MAP_READ);
      d.queue.writeBuffer(bindings[3], 0, carStamps);
      const byId = new Map<number, number[]>();
      const box = {
        x: roi.x + 0.08 * roi.w,
        y: roi.y + 0.08 * roi.h,
        w: Math.max(0.02, roi.w * (1 - 0.16)),
        h: Math.max(0.02, roi.h * (1 - 0.16)),
      };
      for (let start = 0; start < sorted.length; start += chunk) {
        const count = Math.min(chunk, sorted.length - start),
          data = new ArrayBuffer(64 * count),
          words = new Uint32Array(data),
          f = new Float32Array(data);
        for (let i = 0; i < count; i++) {
          const o = sorted[start + i],
            j = i * 16;
          stamp(words, j, o.time);
          words[j + 2] = Number(!!o.weatherOnly);
          words[j + 3] = Number(o.lowTargets?.some((t) => category(t.label) === '机动车') ?? false);
          f.set(
            [
              o.meanLuma,
              o.whiteBrightRatio,
              o.meanSat,
              o.darkRatio,
              ...o.quadLuma,
              o.rawMotionRatio,
              o.darkFgRatio,
            ],
            j + 4,
          );
        }
        d.queue.writeBuffer(
          bindings[0],
          0,
          Uint32Array.of(
            count,
            start,
            Number(start + count === sorted.length),
            Number(params.nightEnhance === 'on'),
            cars.length,
            0,
            0,
            0,
          ),
        );
        d.queue.writeBuffer(bindings[1], 0, data);
        const e = d.createCommandEncoder(),
          p = e.beginComputePass();
        this.compute(p, 'episodes', bindings, [0, 1, 2, 3, 4]);
        p.end();
        const values = await this.read(e, bindings[4], read, 32 * count, wait),
          v = new Uint32Array(values),
          floats = new Float32Array(values);
        for (let i = 0; i < count; i++) {
          const j = i * 8,
            id = v[j],
            completed = v[j + 2];
          if (id) {
            let members = byId.get(id);
            if (!members) {
              byId.clear();
              members = [];
              byId.set(id, members);
            }
            for (let k = 0; k < v[j + 1]; k++) members.push(start + i);
          }
          if (!completed) continue;
          const ids = byId.get(completed) ?? [completed - 1];
          const end = v[j + 5];
          if (ids.at(-1) !== end) ids.push(end);
          const reasons = ['headlight_illumination'];
          if (v[j + 3] & 1) reasons.push('object_motion');
          if (v[j + 3] & 2) reasons.push('illumination_redim');
          const targets: Target[] = ids.map((i) => ({
            ...box,
            time: sorted[i].time,
            label: 'car',
            confidence: floats[j + 6],
            source: 'night-light-motion',
            colorUncertain: true,
          }));
          const ep: NightVehicleEpisode = {
            start: sorted[completed - 1].time,
            end: sorted[end].time,
            peakTime: sorted[v[j + 4]].time,
            sawMotion: !!(v[j + 3] & 1),
            sawRedim: !!(v[j + 3] & 2),
            peakLumaDelta: floats[j + 7],
            box,
            reasons,
            targets,
          };
          result.episodes.push(ep);
          for (const t of targets) result.targets.push(t);
          byId.delete(completed);
        }
      }
    } finally {
      mem.close();
    }
    return result;
  }

  private async assign(input: TrackRoiInput, frames: FramePacket[], capacity: number, wait: Wait) {
    const u = (globalThis as any).GPUBufferUsage,
      d = this.device,
      mem = new Scratch(d, this.budget);
    const countDets = (f: FramePacket) =>
      f.highDets.length + f.lowDets.length + (f.obs?.blobs?.length ?? 0);
    const framePeak = frames.reduce((n, f) => Math.max(n, countDets(f)), 1);
    const stride = Math.max(capacity, framePeak) + 1,
      groups = new Map<string, number>();
    const size = Math.max(1, Math.min(96, Math.floor(8192 / framePeak)));
    const batchDets = Math.max(
      1,
      Math.min(
        size * framePeak,
        frames.reduce((n, f) => n + countDets(f), 0),
      ),
    );
    const assigned = new Map<number, Assigned[]>();
    try {
      const bindings = [
        mem.allocate(32, u.UNIFORM | u.COPY_DST),
        mem.allocate(48 * batchDets, u.STORAGE | u.COPY_SRC | u.COPY_DST),
        mem.allocate(16, u.STORAGE | u.COPY_SRC),
        mem.allocate(96 * capacity, u.STORAGE),
        mem.allocate(11 * stride * 4, u.STORAGE),
        mem.allocate(size * 32, u.STORAGE | u.COPY_DST),
      ];
      const staging = mem.allocate(16 + 48 * batchDets, u.COPY_DST | u.MAP_READ);
      const config = new ArrayBuffer(32),
        words = new Uint32Array(config);
      words.set([capacity, stride, 0, Number(input.conditional)]);
      new Float32Array(config).set([input.roi.x, input.roi.y, input.roi.w, input.roi.h], 4);
      for (let start = 0; start < frames.length; start += size) {
        const count = Math.min(size, frames.length - start);
        const frameData = new ArrayBuffer(count * 32),
          fw = new Uint32Array(frameData),
          ff = new Float32Array(frameData);
        const batch: Assigned[] = [];
        for (let i = 0; i < count; i++) {
          const f = frames[i + start],
            j = i * 8;
          stamp(fw, j, f.time);
          fw[j + 2] = batch.length;
          for (const v of f.highDets) batch.push(v);
          for (const v of f.lowDets) batch.push(v);
          for (const b of f.obs?.blobs ?? [])
            batch.push({
              target: {
                ...b,
                time: f.time,
                confidence: 0,
                label: 'dark_object',
                source: 'dark-motion',
                colorUncertain: true,
              },
            });
          fw[j + 3] = batch.length - fw[j + 2];
          ff[j + 4] = f.obs?.rawMotionRatio ?? 0;
          ff[j + 5] = f.obs?.darkFgRatio ?? 0;
        }
        const data = new ArrayBuffer(48 * batch.length),
          w = new Uint32Array(data),
          float = new Float32Array(data);
        batch.forEach(({target: t}, i) => {
          const j = 12 * i,
            clazz = category(t.label);
          if (!groups.has(clazz)) groups.set(clazz, groups.size + 1);
          float.set([t.x, t.y, t.w, t.h], j);
          w[j + 4] = t.source === 'dark-motion' ? DARK : groups.get(clazz)!;
          w[j + 5] = Math.max(
            0,
            SOURCE.indexOf((t.source ?? 'detector') as (typeof SOURCE)[number]),
          );
          float[j + 8] = t.confidence;
        });
        words[2] = count;
        d.queue.writeBuffer(bindings[0], 0, config);
        d.queue.writeBuffer(bindings[5], 0, frameData);
        if (batch.length) d.queue.writeBuffer(bindings[1], 0, data);
        const enc = d.createCommandEncoder(),
          pass = enc.beginComputePass();
        this.compute(pass, 'advance', bindings, [0, 1, 2, 3, 4, 5]);
        pass.end();
        if (batch.length) enc.copyBufferToBuffer(bindings[1], 0, staging, 16, data.byteLength);
        enc.copyBufferToBuffer(bindings[2], 0, staging, 0, 16);
        d.queue.submit([enc.finish()]);
        await wait(staging.mapAsync((globalThis as any).GPUMapMode.READ, 0, 16 + data.byteLength));
        try {
          const buf = staging.getMappedRange(0, 16 + data.byteLength),
            v = new Uint32Array(buf),
            floats = new Float32Array(buf);
          if (this.fault) throw Error(this.fault);
          if (v[3]) return null; // Re-run this ROI with more live-track storage.
          batch.forEach((item, i) => {
            const j = 4 + 12 * i,
              id = v[j + 6];
            if (!id) return;
            if (item.target.source === 'dark-motion')
              item.target = {...item.target, confidence: floats[j + 8]};
            const list = assigned.get(id);
            if (list) list.push(item);
            else assigned.set(id, [item]);
          });
        } finally {
          staging.unmap();
        }
      }
      return assigned;
    } finally {
      mem.close();
    }
  }

  private async confirm(samples: Assigned[], needStationary: boolean, minimum: number, wait: Wait) {
    const d = this.device,
      u = (globalThis as any).GPUBufferUsage,
      mem = new Scratch(d, this.budget),
      n = samples.length,
      groups = new Map<string, number>();
    const data = new ArrayBuffer(n * 48),
      w = new Uint32Array(data),
      f = new Float32Array(data);
    samples.forEach(({target: t, metric}, i) => {
      const j = i * 12,
        g = category(t.label);
      if (!groups.has(g)) groups.set(g, groups.size);
      f.set([t.x, t.y, t.w, t.h], j);
      stamp(w, j + 4, t.time);
      w[j + 6] = groups.get(g)!;
      w[j + 7] = Number(!!metric);
      if (metric) f.set([metric.zp, metric.zr, metric.cohFlow ?? -1], j + 8);
    });
    try {
      const cfg = Uint32Array.of(n, 0, Number(needStationary), 0);
      new Float32Array(cfg.buffer)[1] = minimum;
      const bindings = [
        mem.allocate(16, u.UNIFORM | u.COPY_DST),
        mem.allocate(data.byteLength, u.STORAGE | u.COPY_DST),
        mem.allocate(n * 4 * 4, u.STORAGE),
        mem.allocate((n + 1) * 4, u.STORAGE | u.COPY_SRC),
      ];
      d.queue.writeBuffer(bindings[0], 0, cfg);
      d.queue.writeBuffer(bindings[1], 0, data);
      const staging = mem.allocate((n + 1) * 4, u.COPY_DST | u.MAP_READ),
        e = d.createCommandEncoder(),
        p = e.beginComputePass();
      this.compute(p, 'subtracks', bindings, [0, 1, 2, 3]);
      if (needStationary) this.compute(p, 'stationary', bindings, [0, 1, 2, 3], Math.ceil(n / 64));
      this.compute(p, 'confirm', bindings, [0, 1, 3]);
      p.end();
      const out = new Uint32Array(await this.read(e, bindings[3], staging, (n + 1) * 4, wait));
      return out[0] ? samples.filter((_, i) => out[i + 1]) : [];
    } finally {
      mem.close();
    }
  }

  private async pure(input: TrackRoiInput, events: MotionEvent[], wait: Wait) {
    const spans = input.conditional ? [] : (input.pureMotionSpans ?? []);
    if (!spans.length) return;
    const ranges = (rows: {start: number; end: number}[]) => {
      const v = new Uint32Array(Math.max(4, rows.length * 4));
      rows.forEach((r, i) => {
        stamp(v, 4 * i, r.start);
        stamp(v, 4 * i + 2, r.end);
      });
      return v;
    };
    const data = ranges(spans),
      others = ranges(events),
      d = this.device,
      u = (globalThis as any).GPUBufferUsage,
      mem = new Scratch(d, this.budget);
    try {
      const cfg = Uint32Array.of(spans.length, 0, 0, events.length);
      new Float32Array(cfg.buffer)[1] = input.params.minimum;
      const bindings = [
        mem.allocate(16, u.UNIFORM | u.COPY_DST),
        undefined,
        undefined,
        mem.allocate(4 * spans.length, u.STORAGE | u.COPY_SRC),
        mem.allocate(data.byteLength, u.STORAGE | u.COPY_DST),
        mem.allocate(others.byteLength, u.STORAGE | u.COPY_DST),
      ];
      d.queue.writeBuffer(bindings[0], 0, cfg);
      d.queue.writeBuffer(bindings[4], 0, data);
      d.queue.writeBuffer(bindings[5], 0, others);
      const read = mem.allocate(4 * spans.length, u.COPY_DST | u.MAP_READ);
      const e = d.createCommandEncoder(),
        pass = e.beginComputePass();
      this.compute(pass, 'uncovered', bindings, [0, 3, 4, 5], Math.ceil(spans.length / 64));
      pass.end();
      const selected = new Uint32Array(
        await this.read(e, bindings[3], read, 4 * spans.length, wait),
      );
      let seq = 0;
      spans.forEach((sp, i) => {
        if (!selected[i]) return;
        const thumb = closestThumbnail(input.thumbnails, sp.start),
          {fileId, fileName, roi, taskId} = input;
        events.push({
          id: taskId + '-' + fileId + '-' + roi.id + '-m' + ++seq + '-' + sp.first,
          fileId,
          fileName,
          roiId: roi.id,
          roiName: roi.name,
          number: roi.number,
          targets: [],
          start: sp.start,
          end: sp.end,
          thumbnail: thumb?.image,
          evidenceTime: thumb?.time ?? sp.start,
          ...input.meta,
          truncatedStart: sp.truncatedStart,
          truncatedEnd: sp.truncatedEnd,
          recognitionIncomplete: sp.recognitionIncomplete,
          inferenceSource: 'pure-motion',
          evidenceReasons: ['pixel_motion'],
        });
      });
    } finally {
      mem.close();
    }
  }

  async events(input: TrackRoiInput, wait: Wait = ready) {
    const night = await this.night(input, wait),
      ordered = orderedTrackFrames({...input, nightResult: night});
    let assigned: Map<number, Assigned[]> | null = null;
    for (let capacity = 16; !assigned; capacity *= 2)
      assigned = await this.assign(input, ordered, capacity, wait);
    const reasonsByTarget = new Map(
      night.episodes.flatMap((ep) => ep.targets.map((t) => [t, ep.reasons] as const)),
    );
    const events: MotionEvent[] = [];
    for (const [seq, rows] of assigned) {
      const sources = new Set(rows.map((v) => v.target.source ?? 'detector'));
      const detector = sources.has('detector'),
        lit = sources.has('night-light-motion'),
        dark = sources.has('dark-motion');
      const kept = await this.confirm(
        rows,
        detector && !lit && rows.length >= 2 && rows.some((v) => v.metric),
        input.params.minimum,
        wait,
      );
      if (!kept.length) continue;
      const {fileId, fileName, roi, taskId} = input;
      const start = kept[0].target.time,
        end = kept.at(-1)!.target.time,
        trackId = fileId + ':' + roi.id + ':t' + seq;
      const reasons = new Set<string>();
      if (detector) reasons.add('detector');
      if (sources.has('detector-lowconf')) reasons.add('low_conf_bridge');
      if (lit) {
        for (const v of rows) {
          if (v.target.source === 'night-light-motion')
            for (const r of reasonsByTarget.get(v.target) ?? ['headlight_illumination'])
              reasons.add(r);
        }
      }
      if (dark) reasons.add('dark_body_motion');
      const thumb = closestThumbnail(input.thumbnails, start);
      events.push({
        id: taskId + '-' + fileId + '-' + roi.id + '-t' + seq + '-' + Math.round(start * 1000),
        fileId,
        fileName,
        roiId: roi.id,
        roiName: roi.name,
        number: roi.number,
        start,
        end,
        trackId,
        targets: kept.map((v) => ({...v.target, trackId})),
        thumbnail: thumb?.image,
        evidenceTime: thumb?.time ?? start,
        ...input.meta,
        inferenceSource: detector
          ? 'detector'
          : lit
            ? 'night-light-motion'
            : dark
              ? 'dark-motion'
              : 'detector',
        evidenceReasons: [...reasons],
      });
    }
    await this.pure(input, events, wait);
    return events.sort(
      (a, b) =>
        a.start - b.start || a.end - b.end || (a.trackId ?? a.id).localeCompare(b.trackId ?? b.id),
    );
  }
}
