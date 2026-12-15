import {unpack} from '../../../../base/assets';
import type {Segment} from '../../../../analyzer/common/protocol';
import {resolveRoiParams} from '../../../../analyzer/common/parameters';
import {FrameReader, type Picture} from '../../../../media/playback/reader';
import type {JitterAttempt, JitterRoute, MotionEvent, Region} from '../../../contracts/types';
import {jitterContextBounds, type JitterContextBounds} from '../jitter';
import {
  arenaLayout,
  BATCH,
  RECORD_WORDS,
  H,
  cropGray,
  cropRgb,
  eventFromRecord,
  JITTER_VERSION,
} from './abi';
import {JitterGpu, JitterGpuProgram} from './gpu';
import {JitterWasm, loadJitterWasm} from './wasm';

interface RoiKernel {
  roi: Region;
  bounds: JitterContextBounds;
  patch: Int32Array | Uint8Array;
  cpu?: JitterWasm;
  gpu?: JitterGpu;
}
export class JitterRun {
  permit?: import('../../../../analyzer/common/worker-permit').WorkerPermit;
  private lanes: RoiKernel[] = [];
  committedThrough = -1;
  private pending = 0;
  private firstSlot = 0;
  private reference?: FrameReader;
  private stop: () => boolean = () => false;
  private lastSubmits = 0;
  private gpuWaitMs = 0;
  consumeGpuTime() {
    const total =
      this.submissions + this.lanes.reduce((sum, lane) => sum + (lane.gpu?.submits ?? 0), 0);
    const value = {submits: total - this.lastSubmits, ms: this.gpuWaitMs};
    this.lastSubmits = total;
    this.gpuWaitMs = 0;
    return value;
  }
  private last = -1;
  private gpuDevice: any;
  private sourceTexture: any;
  private sourceView: any;
  private referenceRanges = new Map<number, {data: Uint8Array; stride: number}>();
  private notifyRange?: () => void;
  private referenceFailure?: string;
  private rgbaUpload?: Uint8Array<ArrayBuffer>;
  private frameCopySupported = true;
  private inputRect = {x: 0, y: 0, w: 0, h: 0};
  private readback: any;
  private submissions = 0;
  private referenceFrame?: Promise<{pic?: Picture; error?: unknown}>;
  private scopeError: Error | null = null;
  readonly route: JitterRoute;
  get ramBytes() {
    return (
      (this.reference?.heapBytes ?? 0) +
      this.lanes.reduce(
        (n, l) =>
          n + l.patch.byteLength + (l.cpu ? 4 * (l.cpu.layout.words + l.cpu.layout.labelWords) : 0),
        0,
      )
    );
  }
  readonly completed = new Map<string, MotionEvent>();
  private constructor(
    private job: Segment,
    private publish: (event: MotionEvent, closed: boolean) => void,
  ) {
    this.route = {
      version: JITTER_VERSION,
      backend: 'cpu',
      verifiedFrames: 0,
      inputCheckMs: 0,
      stageMs: {},
      uploadedBytes: 0,
      textureBytes: 0,
      readbackBytes: 0,
      peakVramBytes: 0,
    };
  }
  static async open(
    job: Segment,
    regions: Region[],
    device: any,
    stop: () => boolean,
    publish: (e: MotionEvent, closed: boolean) => void,
  ) {
    const run = new JitterRun(job, publish);
    run.gpuDevice = device;
    run.stop = stop;
    device?.addEventListener('uncapturederror', run.onError);
    device?.pushErrorScope('out-of-memory');
    device?.pushErrorScope('validation');
    try {
      if (job.from !== 0 || job.maxTo !== job.sampleTimes.length)
        throw Error('Jitter history requires the complete recording');
      const native = await loadJitterWasm(await (await unpack('jitter')).arrayBuffer());
      const program = device ? await JitterGpuProgram.open(device) : undefined;
      run.route.backend = device ? 'webgpu' : 'cpu';
      const geometry = regions.map((roi) => {
        const eff = resolveRoiParams(roi, job.params);
        return {
          roi,
          eff,
          bounds: jitterContextBounds(
            job.file.info.width,
            job.file.info.height,
            roi,
            eff.haloMarginRatio,
          ),
        };
      });
      const x = Math.min(...geometry.map((g) => g.bounds.srcX)),
        y = Math.min(...geometry.map((g) => g.bounds.srcY));
      run.inputRect = {
        x,
        y,
        w:
          Math.min(
            job.file.info.width,
            Math.max(...geometry.map((g) => g.bounds.srcX + g.bounds.srcW)),
          ) - x,
        h:
          Math.min(
            job.file.info.height,
            Math.max(...geometry.map((g) => g.bounds.srcY + g.bounds.srcH)),
          ) - y,
      };
      for (const {roi, eff, bounds} of geometry) {
        const {timeBase} = job.file.info;
        const layout = arenaLayout(bounds, eff, job.sampleTimes.length, timeBase);
        const cpu = new JitterWasm(native, layout, !!device);
        const lane: RoiKernel = {
          roi,
          bounds,
          patch: device
            ? new Uint8Array(4 * Math.ceil((bounds.ctxW * bounds.ctxH) / 4))
            : new Int32Array(bounds.ctxW * bounds.ctxH),
          cpu,
        };
        run.lanes.push(lane);
        if (program) {
          cpu.words[H.SRC_X] -= x;
          cpu.words[H.SRC_Y] -= y;
          lane.gpu = new JitterGpu(program, layout, cpu.words);
          cpu.close();
          lane.cpu = undefined;
          run.route.peakVramBytes += lane.gpu.bytes;
        }
      }
      if (device) {
        run.route.grayMismatchFrames = 0;
        const f = job.file;
        const usage = (globalThis as any).GPUTextureUsage;
        run.sourceTexture = device.createTexture({
          size: [run.inputRect.w, run.inputRect.h],
          format: 'rgba8unorm',
          usage: usage.COPY_DST | usage.TEXTURE_BINDING | usage.RENDER_ATTACHMENT,
        });
        run.sourceView = run.sourceTexture.createView();
        const size = run.lanes.reduce((n, l) => n + l.gpu!.resultBytes, 0);
        run.readback = device.createBuffer({
          size,
          usage:
            (globalThis as any).GPUBufferUsage.COPY_DST |
            (globalThis as any).GPUBufferUsage.MAP_READ,
        });
        run.route.peakVramBytes += size;
        run.route.peakVramBytes += run.inputRect.w * run.inputRect.h * 4;
        if (job.referencePort) {
          job.referencePort.onmessage = ({data}) => {
            if (data.error) run.referenceFailure = data.error;
            else {
              run.referenceRanges.set(data.first, data);
              const times = run.route.stageMs!;
              times.referenceWorkerMs = (times.referenceWorkerMs ?? 0) + data.decodeMs;
            }
            run.notifyRange?.();
          };
        } else
          run.reference = await FrameReader.open(f.file, f.info, f.keys, 'software', {
            deviceDomain: 'cpu',
          });
      }
      return run;
    } catch (e) {
      run.close();
      throw e;
    } finally {
      if (device) {
        const validation = await device.popErrorScope();
        const memory = await device.popErrorScope();
        if (validation || memory) {
          run.close();
          throw Error((validation ?? memory).message);
        }
      }
    }
  }
  async discardPendingInput() {
    const pending = this.referenceFrame;
    this.referenceFrame = undefined;
    if (pending) (await pending).pic?.close();
  }
  private onError = (ev: any) => {
    this.scopeError = new Error(ev.error?.message ?? 'Jitter GPU validation failed');
  };
  private validatePicture(pic: Picture | null, n: number) {
    const info = this.job.file.info;
    if (
      !pic ||
      Math.round(pic.time / info.timeBase) !== Math.round(this.job.sampleTimes[n] / info.timeBase)
    )
      throw Error('Decoded PTS differs from the indexed sample');
    if (
      this.gpuDevice &&
      (!pic.frame ||
        pic.frame.displayWidth !== info.width ||
        pic.frame.displayHeight !== info.height)
    )
      throw Error('Decoded texture or display geometry is unavailable');
    if (this.scopeError) throw this.scopeError;
  }
  private async copyInput(frame: VideoFrame) {
    const {x, y, w, h} = this.inputRect;
    // Copy through a browser-owned crop to isolate the decoder's native
    // surface. Importing that surface directly can lose a Vulkan device on
    // systems that decode video and run WebGPU on different adapters.
    // A browser-owned RGBA crop also works when decoding and WebGPU use different adapters.
    // It avoids a compositor round trip for CPU-backed VideoFrames. FFmpeg's gray reference
    // is decoded independently and is never used as the detection texture.
    const visible = frame.visibleRect;
    const orientation: VideoFrame & {rotation?: number; flip?: boolean} = frame;
    if (
      this.frameCopySupported &&
      visible &&
      visible.width === frame.displayWidth &&
      visible.height === frame.displayHeight &&
      !(orientation.rotation || orientation.flip)
    ) {
      const padX = (visible.x + x) % 2,
        padY = (visible.y + y) % 2,
        stride = (w + padX) * 4;
      const options: VideoFrameCopyToOptions = {
        format: 'RGBA',
        colorSpace: 'srgb',
        rect: {x: visible.x + x - padX, y: visible.y + y - padY, width: w + padX, height: h + padY},
        layout: [{offset: 0, stride}],
      };
      try {
        this.rgbaUpload ??= new Uint8Array(frame.allocationSize(options));
        await frame.copyTo(this.rgbaUpload, options);
        this.gpuDevice.queue.writeTexture(
          {texture: this.sourceTexture},
          this.rgbaUpload,
          {offset: padY * stride + padX * 4, bytesPerRow: stride, rowsPerImage: h + padY},
          [w, h],
        );
        return;
      } catch {
        this.frameCopySupported = false;
        this.rgbaUpload = undefined;
      }
    }
    const bitmap = await createImageBitmap(frame, x, y, w, h, {
      colorSpaceConversion: 'none',
      premultiplyAlpha: 'none',
    });
    try {
      if (bitmap.width !== w || bitmap.height !== h)
        throw Error('Unexpected decoded bitmap dimensions');
      this.gpuDevice.queue.copyExternalImageToTexture(
        {source: bitmap},
        {texture: this.sourceTexture, colorSpace: 'srgb'},
        [w, h],
      );
    } finally {
      bitmap.close();
    }
  }

  prefetchReference(n: number) {
    if (!this.reference || this.referenceFrame) return;
    const started = performance.now();
    this.referenceFrame = this.reference
      .at(this.job.sampleTimes[n], n === 0, this.stop)
      .then(
        (pic) => ({pic}),
        (error) => ({error}),
      )
      .finally(() => this.addTime('referenceDecode', started));
  }
  private addTime(stage: string, started: number) {
    const times = this.route.stageMs!;
    times[stage] = (times[stage] ?? 0) + performance.now() - started;
  }
  private async remoteGray(n: number) {
    for (;;) {
      if (this.referenceFailure) throw Error(this.referenceFailure);
      if (this.stop()) return;
      for (const [first, range] of this.referenceRanges) {
        const index = n - first;
        if (index < 0 || (index + 1) * range.stride > range.data.length) continue;
        const patch = range.data.subarray(index * range.stride, (index + 1) * range.stride);
        if ((index + 1) * range.stride === range.data.length) {
          this.referenceRanges.delete(first);
          this.job.referencePort!.postMessage({consumed: first});
        }
        return patch;
      }
      const ready = new Promise<void>((resolve) => {
        this.notifyRange = resolve;
      });
      if (this.permit) await this.permit.gpuWait(ready);
      else await ready;
      this.notifyRange = undefined;
    }
  }
  wake() {
    this.notifyRange?.();
  }
  // Capture the texture pixels for detection and compare them to the FFmpeg reference.
  private async captureInput(pic: Picture, n: number) {
    const t = performance.now();
    const f = this.job.file,
      ts = this.job.sampleTimes[n];
    this.prefetchReference(n);
    const copyAt = performance.now();
    const copy = this.copyInput(pic.frame!).finally(() => this.addTime('textureIngress', copyAt));
    let ref: Picture | undefined;
    let packed: Uint8Array | undefined;
    if (this.job.referencePort) {
      await copy;
      packed = await this.remoteGray(n);
      if (!packed && this.stop()) return false;
    } else {
      const [reference] = await Promise.all([this.referenceFrame!, copy]);
      this.referenceFrame = undefined;
      if (reference.error) throw reference.error;
      ref = reference.pic;
      if (!ref && this.stop()) return false;
    }
    try {
      if (
        !packed &&
        (!ref?.readGray ||
          Math.round(ref.time / f.info.timeBase) !== Math.round(ts / f.info.timeBase))
      )
        throw Error('FFmpeg reference PTS mismatch');
      this.route.textureBytes! += this.inputRect.w * this.inputRect.h * 4;
      const uploadAt = performance.now();
      const encoder = this.gpuDevice.createCommandEncoder();
      const gray = ref?.readGray();
      let offset = 0;
      for (const lane of this.lanes) {
        if (packed) {
          lane.patch.set(packed.subarray(offset, offset + lane.patch.byteLength));
          offset += lane.patch.byteLength;
        } else cropGray(gray!, f.info.width, f.info.height, lane.bounds, lane.patch);
        lane.gpu!.captureInput(
          pic.frame!,
          this.sourceView,
          lane.patch as Uint8Array,
          n % BATCH,
          encoder,
        );
        this.route.uploadedBytes! += lane.patch.byteLength;
      }
      this.gpuDevice.queue.submit([encoder.finish()]);
      this.submissions++;
      this.addTime('grayCropAndUpload', uploadAt);
      return true;
    } finally {
      ref?.close();
      this.route.inputCheckMs += performance.now() - t;
    }
  }
  async step(n: number, pic: Picture) {
    this.validatePicture(pic, n);
    if (n !== this.last + 1) throw Error('Non-contiguous jitter history');
    const {width, height, timeBase} = this.job.file.info;
    const tick = Math.round(this.job.sampleTimes[n] / timeBase);
    if (!this.pending) this.firstSlot = n % BATCH;
    if (this.gpuDevice) {
      if (!(await this.captureInput(pic, n))) return false;
    } else {
      const rgba = pic.readRgba?.(width, height, false);
      if (!rgba) throw Error('FFmpeg RGBA plane unavailable');
      for (const lane of this.lanes)
        cropRgb(rgba, width, height, lane.bounds, lane.patch as Int32Array);
      const gray = pic.readGray?.();
      if (!gray) throw Error('Canonical FFmpeg gray plane unavailable');
      for (const lane of this.lanes) {
        cropGray(gray, width, height, lane.bounds, lane.patch);
        lane.cpu!.step(n, tick, lane.patch as Int32Array);
      }
    }
    this.last = n;
    this.pending++;
    const batchSize = Math.max(1, BATCH >> (this.permit?.pressure ?? 0));
    if (n % BATCH === BATCH - 1 || this.pending >= batchSize) await this.flush();
    return true;
  }
  private accept(roi: RoiKernel, row: Int32Array, truncated = false) {
    if (!row[0]) return;
    const f = this.job.file;
    const e = eventFromRecord(
      row,
      roi.roi,
      f.id,
      f.file.name,
      this.job.taskId,
      this.job.sampleTimes,
    );
    if (truncated) e.truncatedEnd = true;
    this.completed.set(e.id, e);
    this.publish(e, row[0] === 2);
  }
  private async flush() {
    if (!this.pending) return;
    const firstSample = this.last - this.pending + 1;
    let mismatchMask = 0;
    let mapped: ArrayBuffer | undefined;
    if (this.gpuDevice) {
      const t = performance.now();
      const encoder = this.gpuDevice.createCommandEncoder();
      let offset = 0;
      for (const lane of this.lanes) {
        lane.gpu!.batch(
          firstSample,
          this.pending,
          this.job.sampleTimes,
          this.job.file.info.timeBase,
          encoder,
          !!this.job.profileGpu,
        );
        lane.gpu!.copyResults(encoder, this.readback, offset, this.firstSlot, this.pending);
        offset += lane.gpu!.resultBytes;
      }
      this.gpuDevice.queue.submit([encoder.finish()]);
      this.submissions++;
      this.addTime('encodeAndSubmit', t);
      const readAt = performance.now();
      const ready = this.readback
        .mapAsync((globalThis as any).GPUMapMode.READ)
        .then(() => this.addTime('gpuFenceAndMap', readAt));
      if (this.permit) await this.permit.gpuWait(ready);
      else await ready;
      try {
        mapped = this.readback.getMappedRange().slice(0);
      } finally {
        this.readback.unmap();
      }
      this.gpuWaitMs += performance.now() - readAt;
      this.addTime('queueAndReadback', readAt);
    }
    const committed: {lane: RoiKernel; row: Int32Array}[] = [];
    let offset = 0;
    for (const lane of this.lanes) {
      let rows: Int32Array[];
      if (lane.gpu && mapped) {
        mismatchMask |= new Uint32Array(mapped, offset, 1)[0];
        lane.gpu.takeTimings(mapped, offset);
        rows = await lane.gpu.decodeRecords(
          new Int32Array(mapped, offset + 4, this.pending * RECORD_WORDS),
          this.pending,
        );
        offset += lane.gpu.resultBytes;
      } else
        rows = Array.from({length: this.pending}, (_, j) => lane.cpu!.record(this.firstSlot + j));
      const latest = new Map<number, Int32Array>();
      for (const row of rows) if (row[0]) latest.set(row[9], row);
      for (const row of latest.values()) committed.push({lane, row});
    }
    if (this.scopeError) throw this.scopeError;
    if (this.gpuDevice) {
      let mismatched = 0;
      for (let i = 0; i < this.pending; i++) {
        if (mismatchMask & (1 << (this.firstSlot + i))) {
          this.route.firstGrayMismatchSample ??= firstSample + i;
          mismatched++;
        }
      }
      this.route.grayMismatchFrames = (this.route.grayMismatchFrames ?? 0) + mismatched;
      this.route.verifiedFrames += this.pending - mismatched;
    }
    for (const key of Object.keys(this.lanes[0]?.gpu?.stageMs ?? {})) {
      this.route.stageMs!['gpu.' + key] = this.lanes.reduce(
        (sum, lane) => sum + (lane.gpu?.stageMs[key] ?? 0),
        0,
      );
    }
    this.committedThrough = this.last;
    for (const {lane, row} of committed) this.accept(lane, row);
    this.pending = 0;
    this.route.readbackBytes = this.lanes.reduce((sum, lane) => sum + (lane.gpu?.readback ?? 0), 0);
    if (this.scopeError) throw this.scopeError;
  }
  async finish(cancelled: boolean) {
    await this.flush();
    if (this.last < 0) return;
    for (const lane of this.lanes) {
      const rows = lane.gpu ? await lane.gpu.finish() : [lane.cpu!.finish()];
      for (const r of rows) this.accept(lane, r, cancelled);
    }
    this.route.readbackBytes = this.lanes.reduce((sum, lane) => sum + (lane.gpu?.readback ?? 0), 0);
  }
  attemptMetrics(): JitterAttempt {
    return {
      verifiedFrames: this.route.verifiedFrames,
      grayMismatchFrames: this.route.grayMismatchFrames,
      firstGrayMismatchSample: this.route.firstGrayMismatchSample,
      inputCheckMs: this.route.inputCheckMs,
      readbackBytes: this.lanes.reduce((n, l) => n + (l.gpu?.readback ?? 0), 0),
      peakVramBytes: this.route.peakVramBytes,
    };
  }
  close() {
    this.job.referencePort?.close();
    this.referenceRanges.clear();
    this.readback?.destroy();
    this.sourceTexture?.destroy();
    this.reference?.close();
    this.reference = undefined;
    this.gpuDevice?.removeEventListener('uncapturederror', this.onError);
    for (const lane of this.lanes.splice(0)) {
      lane.cpu?.close();
      lane.gpu?.close();
    }
  }
}
