import createModule from './native/opencv.mjs';
import {heap, unpack} from '../../../base/assets';
import type {JitterSample} from '../../contracts/types';
import type {FlowField} from './stability';

let compiled: Promise<WebAssembly.Module> | undefined;

export interface OpenCvMotionOptions {
  history?: number;
  varThreshold?: number;
  shadowThreshold?: number;
  heapBytes?: number;
}

export interface OpenCvForeground {
  fg: Uint8Array;
  darkFg: Uint8Array;
}

export class OpenCvMotion {
  private m: any;
  private ctx: number;
  private width: number;
  private height: number;
  private flowWidth: number;
  private flowHeight: number;
  private fgCopy: Uint8Array;
  private darkFgCopy: Uint8Array;
  private flowCopy: Float32Array;
  private closed = false;

  private constructor(m: any, ctx: number, width: number, height: number) {
    this.m = m;
    this.ctx = ctx;
    this.width = width;
    this.height = height;
    this.flowWidth = m._cv_motion_flow_width(ctx);
    this.flowHeight = m._cv_motion_flow_height(ctx);
    this.fgCopy = new Uint8Array(width * height);
    this.darkFgCopy = new Uint8Array(width * height);
    this.flowCopy = new Float32Array(Math.max(1, this.flowWidth * this.flowHeight * 2));
  }

  static async open(
    width: number,
    height: number,
    options: OpenCvMotionOptions = {},
  ): Promise<OpenCvMotion | null> {
    if (width <= 0 || height <= 0 || width > 2048 || height > 2048) return null;
    try {
      const wasmMemory = options.heapBytes ? heap(options.heapBytes, 16) : undefined;
      const wasm = await (compiled ??= unpack('opencv').then((b) =>
        WebAssembly.compileStreaming(
          new Response(b, {headers: {'Content-Type': 'application/wasm'}}),
        ),
      ));
      const m = await createModule({
        locateFile: () => 'embedded-opencv',
        wasmMemory,
        instantiateWasm(
          imports: WebAssembly.Imports,
          ready: (i: WebAssembly.Instance, mod: WebAssembly.Module) => void,
        ) {
          const instance = new WebAssembly.Instance(wasm, imports);
          ready(instance, wasm);
          return instance.exports;
        },
      });
      const history = Math.max(5, Math.round(options.history ?? 50));
      const varThreshold = Math.max(4, options.varThreshold ?? 25);
      const shadowThreshold = Math.max(0.1, Math.min(0.95, options.shadowThreshold ?? 0.55));
      const ctx = m._cv_motion_create(
        width,
        height,
        history,
        Math.round(varThreshold * 10),
        Math.round(shadowThreshold * 100),
      );
      if (!ctx) return null;
      return new OpenCvMotion(m, ctx, width, height);
    } catch {
      return null;
    }
  }

  get heapBytes(): number {
    if (this.closed || !this.m?.HEAPU8) return 0;
    return this.m.HEAPU8.buffer.byteLength;
  }

  reset() {
    if (this.closed) return;
    this.m._cv_motion_reset(this.ctx);
  }

  warmup(rgba: Uint8ClampedArray, learningRate = -1) {
    if (this.closed) return;
    const expected = this.width * this.height * 4;
    if (rgba.length !== expected) return;
    const ptr = this.m._cv_motion_rgba_ptr(this.ctx);
    this.m.HEAPU8.set(rgba, ptr);
    const lr = learningRate < 0 ? -1 : Math.round(learningRate * 1000);
    this.m._cv_motion_warmup(this.ctx, lr);
  }

  apply(rgba: Uint8ClampedArray, learningRate = -1): Uint8Array | null {
    return this.applyDual(rgba, learningRate)?.fg ?? null;
  }

  applyDual(rgba: Uint8ClampedArray, learningRate = -1): OpenCvForeground | null {
    if (this.closed) return null;
    const expected = this.width * this.height * 4;
    if (rgba.length !== expected) return null;
    const ptr = this.m._cv_motion_rgba_ptr(this.ctx);
    this.m.HEAPU8.set(rgba, ptr);
    const lr = learningRate < 0 ? -1 : Math.round(learningRate * 1000);
    this.m._cv_motion_apply(this.ctx, lr);
    const fgPtr = this.m._cv_motion_fg_ptr(this.ctx);
    this.fgCopy.set(this.m.HEAPU8.subarray(fgPtr, fgPtr + this.fgCopy.length));
    if (typeof this.m._cv_motion_dark_fg_ptr === 'function') {
      const darkPtr = this.m._cv_motion_dark_fg_ptr(this.ctx);
      this.darkFgCopy.set(this.m.HEAPU8.subarray(darkPtr, darkPtr + this.darkFgCopy.length));
    } else {
      this.darkFgCopy.fill(0);
    }
    return {fg: this.fgCopy, darkFg: this.darkFgCopy};
  }

  enhanceLowLightRgba(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    gamma = 1.5,
    clipLimit = 2.4,
  ): Uint8ClampedArray | null {
    if (this.closed || typeof this.m._cv_motion_enhance_ptr !== 'function') return null;
    const expected = width * height * 4;
    if (rgba.length !== expected || width * height > 640 * 640) return null;
    const ptr = this.m._cv_motion_enhance_ptr(this.ctx, width, height);
    if (!ptr) return null;
    this.m.HEAPU8.set(rgba, ptr);
    const ok = this.m._cv_motion_enhance_rgba(
      this.ctx,
      width,
      height,
      Math.round(gamma * 100),
      Math.round(clipLimit * 10),
    );
    if (!ok) return null;
    const out = new Uint8ClampedArray(expected);
    out.set(this.m.HEAPU8.subarray(ptr, ptr + expected));
    return out;
  }

  measureJitter(input: {
    n: number;
    time: number;
    prevCtx: Uint8Array;
    curCtx: Uint8Array;
    refCtx: Uint8Array;
    ctxW: number;
    ctxH: number;
    inX: number;
    inY: number;
    inW: number;
    inH: number;
    diffThresh: number;
  }): JitterSample | null {
    if (this.closed || typeof this.m._cv_jitter_measure !== 'function') return null;
    const size = input.ctxW * input.ctxH;
    if (
      size <= 0 ||
      size > 320 * 320 ||
      input.prevCtx.length !== size ||
      input.curCtx.length !== size ||
      input.refCtx.length !== size
    ) {
      return null;
    }
    const pPtr = this.m._cv_jitter_prev_ptr(this.ctx, size);
    const cPtr = this.m._cv_jitter_cur_ptr(this.ctx, size);
    const rPtr = this.m._cv_jitter_ref_ptr(this.ctx, size);
    if (!pPtr || !cPtr || !rPtr) return null;
    this.m.HEAPU8.set(input.prevCtx, pPtr);
    this.m.HEAPU8.set(input.curCtx, cPtr);
    this.m.HEAPU8.set(input.refCtx, rPtr);
    const ok = this.m._cv_jitter_measure(
      this.ctx,
      input.ctxW,
      input.ctxH,
      input.inX,
      input.inY,
      input.inW,
      input.inH,
      Math.round(input.diffThresh),
    );
    if (!ok) return null;
    const oPtr = this.m._cv_jitter_out_ptr(this.ctx) >>> 2;
    const f = this.m.HEAPF32;
    return {
      n: input.n,
      time: input.time,
      dx: f[oPtr],
      dy: f[oPtr + 1],
      shiftPx: f[oPtr + 2],
      phaseResponse: f[oPtr + 3],
      lkShiftPx: f[oPtr + 4],
      lkP90Px: f[oPtr + 5],
      lkInlierRatio: f[oPtr + 6],
      refShiftPx: f[oPtr + 7],
      refZncc: f[oPtr + 8],
      alignedZncc: f[oPtr + 9],
      innerActiveRatio: f[oPtr + 10],
      haloActiveRatio: f[oPtr + 11],
      connectedToHaloRatio: f[oPtr + 12],
      innerLumaDelta: f[oPtr + 13],
      haloLumaDelta: f[oPtr + 14],
    };
  }

  flow(prevLuma: Uint8Array, curLuma: Uint8Array): FlowField | null {
    if (this.closed || this.flowWidth < 8 || this.flowHeight < 8) return null;
    const expected = this.width * this.height;
    if (prevLuma.length !== expected || curLuma.length !== expected) return null;
    const prevPtr = this.m._cv_motion_prev_luma_ptr(this.ctx);
    const curPtr = this.m._cv_motion_cur_luma_ptr(this.ctx);
    this.m.HEAPU8.set(prevLuma, prevPtr);
    this.m.HEAPU8.set(curLuma, curPtr);
    const ok = this.m._cv_motion_flow(this.ctx);
    if (!ok) return null;
    const flowPtr = this.m._cv_motion_flow_ptr(this.ctx) >>> 2;
    const len = this.flowWidth * this.flowHeight * 2;
    this.flowCopy.set(this.m.HEAPF32.subarray(flowPtr, flowPtr + len));
    return {
      data: this.flowCopy,
      width: this.flowWidth,
      height: this.flowHeight,
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.m._cv_motion_destroy(this.ctx);
    } catch {
      /* Ignore teardown failures on aborted workers. */
    }
    this.ctx = 0;
    this.m = undefined;
  }
}
