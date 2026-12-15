import {GpuPostprocess, type PostOutputs} from './adapters/gpu-postprocess';
import {NanoDetGpu} from './adapters/nanodet-gpu';
import {GpuClahe} from '../motion/gpu-clahe';
import {LiteDetector, type Outputs} from './litert';
import {pairKey, compareProbe, probeInput} from './pair-validation';
import verifiedPairs from './models/litert.json';
import type {
  GpuAdapterOption,
  GpuDiagnostic,
  ModelSpec,
  RuntimeTransition,
} from '../../contracts/types';
import {
  f16ToF32,
  f32ToF16,
  imageTensor,
  parseDetections,
  rgbaTensor,
  tensorGeometry,
} from './adapters/detectors';
import {
  adapterLabel,
  adapterSummary,
  isFallbackAdapter,
  physicalAdapter,
  probeAdapter,
  sanitizeDiagnosticDetail,
} from '../motion/webgpu';
import {buildRuntimeTransition, roundMs} from '../../logging/warnings.ts';
import {heap, scope, unpack} from '../../../base/assets';
import type {WorkerMetricDelta} from '../../../analyzer/common/resources';

export interface InferenceOptions {
  strictGpu?: boolean;
  gpu: boolean;
  disableLiteRt?: boolean;
  liteRtSkip?: string;
  heapBytes: number;
  gpuBytes: number;
  wasmThreads?: number;
  gpuReason?: GpuDiagnostic;
  gpuAdapter?: GpuAdapterOption;
  gpuCandidates?: GpuAdapterOption[];
}

function classifyGpuError(
  error: unknown,
  deviceLost: boolean,
  gpuBytes: number,
  isInit: boolean,
): GpuDiagnostic {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const detail = sanitizeDiagnosticDetail(error);
  if (deviceLost || /GPU 设备已释放|device.?lost/i.test(raw)) {
    return {code: 'device_lost', ...(detail ? {detail} : {})};
  }
  if (/内存预算|budget/i.test(raw)) {
    return {
      code: 'budget_exceeded',
      ...(gpuBytes > 0 ? {limitMiB: Math.floor(gpuBytes / 1048576)} : {}),
      ...(detail ? {detail} : {}),
    };
  }
  if (
    isInit &&
    /not implemented|unsupported|operator|kernel|opset|graph|node|shape|validation|shader-f16|f16/i.test(
      raw,
    )
  ) {
    return {code: 'operator_fallback', ...(detail ? {detail} : {})};
  }
  return {code: 'init_failed', ...(detail ? {detail} : {})};
}

function textureBytes(desc: any): number {
  const size = desc?.size;
  const w = Array.isArray(size) ? (size[0] ?? 1) : (size?.width ?? 1);
  const h = Array.isArray(size) ? (size[1] ?? 1) : (size?.height ?? 1);
  const d = Array.isArray(size) ? (size[2] ?? 1) : (size?.depthOrArrayLayers ?? 1);
  const bpp = /rgba32|rg32/i.test(String(desc?.format))
    ? 16
    : /16/i.test(String(desc?.format))
      ? 8
      : 4;
  return Math.max(0, w * h * d * bpp);
}

const GPU_PREPROCESS_WGSL = `
struct PreUniform {
  n: u32,
  left: u32,
  top: u32,
  w: u32,
  h: u32,
  nhwc: u32,
  bgr: u32,
  padVal: f32,
  scale: f32,
  invGamma: f32,
  m0: f32,
  m1: f32,
  m2: f32,
  s0: f32,
  s1: f32,
  s2: f32,
}
@group(0) @binding(0) var srcTex: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> outBuf: array<f32>;
@group(0) @binding(2) var<uniform> u: PreUniform;

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let x = gid.x;
  let y = gid.y;
  if (x >= u.n || y >= u.n) { return; }
  var r = u.padVal;
  var g = u.padVal;
  var b = u.padVal;
  if (x >= u.left && x < u.left + u.w && y >= u.top && y < u.top + u.h) {
    let dims = textureDimensions(srcTex);
    let srcW = f32(dims.x);
    let srcH = f32(dims.y);
    let maxX = i32(dims.x) - 1;
    let maxY = i32(dims.y) - 1;
    let dx = f32(x - u.left);
    let dy = f32(y - u.top);
    let sxF = ((dx + 0.5) * srcW) / f32(max(1u, u.w)) - 0.5;
    let syF = ((dy + 0.5) * srcH) / f32(max(1u, u.h)) - 0.5;
    let x0 = clamp(i32(floor(sxF)), 0, maxX);
    let y0 = clamp(i32(floor(syF)), 0, maxY);
    let x1 = min(maxX, x0 + 1);
    let y1 = min(maxY, y0 + 1);
    let fx = clamp(sxF - f32(x0), 0.0, 1.0);
    let fy = clamp(syF - f32(y0), 0.0, 1.0);
    let qx = u32(floor(fx * 256.0 + 0.5));
    let qy = u32(floor(fy * 256.0 + 0.5));
    let qx0 = 256u - qx;
    let qy0 = 256u - qy;
    let c00 = vec3<u32>(round(textureLoad(srcTex, vec2<i32>(x0, y0), 0).rgb * 255.0));
    let c10 = vec3<u32>(round(textureLoad(srcTex, vec2<i32>(x1, y0), 0).rgb * 255.0));
    let c01 = vec3<u32>(round(textureLoad(srcTex, vec2<i32>(x0, y1), 0).rgb * 255.0));
    let c11 = vec3<u32>(round(textureLoad(srcTex, vec2<i32>(x1, y1), 0).rgb * 255.0));
    let w00 = qx0 * qy0;
    let w10 = qx * qy0;
    let w01 = qx0 * qy;
    let w11 = qx * qy;
    r = f32((c00.r * w00 + c10.r * w10 + c01.r * w01 + c11.r * w11 + 32768u) >> 16u);
    g = f32((c00.g * w00 + c10.g * w10 + c01.g * w01 + c11.g * w11 + 32768u) >> 16u);
    b = f32((c00.b * w00 + c10.b * w10 + c01.b * w01 + c11.b * w11 + 32768u) >> 16u);
    if (u.invGamma < 0.98) {
      let yv = 0.299 * r + 0.587 * g + 0.114 * b;
      let ny = pow(clamp(yv / 255.0, 0.0, 1.0), u.invGamma) * 255.0;
      let gain = min(select(1.0 + ny / 32.0, ny / yv, yv > 2.0), 2.4);
      let lift = max(0.0, ny - yv * gain);
      r = clamp(r * gain + lift, 0.0, 255.0);
      g = clamp(g * gain + lift, 0.0, 255.0);
      b = clamp(b * gain + lift, 0.0, 255.0);
    }
  }
  let c0 = ((select(r, b, u.bgr != 0u)) * u.scale - u.m0) / u.s0;
  let c1 = (g * u.scale - u.m1) / u.s1;
  let c2 = ((select(b, r, u.bgr != 0u)) * u.scale - u.m2) / u.s2;
  let idx = y * u.n + x;
  let plane = u.n * u.n;
  if (u.nhwc != 0u) {
    let o = idx * 3u;
    outBuf[o] = c0;
    outBuf[o + 1u] = c1;
    outBuf[o + 2u] = c2;
  } else {
    outBuf[idx] = c0;
    outBuf[plane + idx] = c1;
    outBuf[plane * 2u + idx] = c2;
  }
}`;

export class Engine {
  backend = 'CPU / WASM';
  initDurationMs = 0;
  private currentDiagnostic: GpuDiagnostic = {code: 'disabled_by_user'};
  private liteReason?: string;
  private transitions: RuntimeTransition[] = [];
  validatedPair?: string;
  consumeTransitions(): RuntimeTransition[] | undefined {
    if (!this.transitions.length) return undefined;
    return this.transitions.splice(0, this.transitions.length);
  }
  get diagnostic(): GpuDiagnostic {
    return {
      ...this.currentDiagnostic,
      runtime: this.lite ? 'LiteRT' : 'ORT Web',
      ...(this.liteReason ? {liteRtReason: this.liteReason} : {}),
    };
  }
  set diagnostic(value: GpuDiagnostic) {
    this.currentDiagnostic = value;
  }
  private lite?: LiteDetector;
  private runtime: any;
  private session: any;
  private inputFloat16 = false;
  private device: any;
  private deviceLost = false;
  private gpuError?: string;
  private factoryUrl?: string;
  private lost?: Promise<never>;
  private submits = 0;
  private windowSubmits = 0;
  private cpuBusyMs = 0;
  private gpuBusyMs = 0;
  private vramUsed = 0;
  private vramPeak = 0;
  private weightBytes = 0;
  private context!: OffscreenCanvasRenderingContext2D;
  private srcCanvas?: OffscreenCanvas;
  private srcContext?: OffscreenCanvasRenderingContext2D;
  private gpuPre: any;
  private clahe?: GpuClahe;
  private post?: GpuPostprocess;
  private nano?: NanoDetGpu;
  private gpuPreDisabled = false;
  private claheDisabled = false;
  private gpuPreVerified = false;
  private constructor(
    private model: ModelSpec,
    private options: InferenceOptions,
  ) {}
  get gpuAdapter(): GpuAdapterOption | undefined {
    return this.backend.startsWith('WebGPU') && this.diagnostic.code === 'ready'
      ? this.options.gpuAdapter
      : undefined;
  }
  static async open(model: ModelSpec, options: InferenceOptions): Promise<Engine> {
    if (
      !Number.isSafeInteger(model.size) ||
      model.size < 16 ||
      model.size > 2048 ||
      !model.labels.length
    )
      throw new Error('模型输入或类别表无效');
    if (!options.gpu || !options.gpuCandidates?.length) {
      const engine = await Engine.openOne(model, options, !!options.strictGpu);
      if (options.strictGpu && !engine.gpuAdapter) {
        const reason = engine.diagnostic.detail ?? engine.diagnostic.code;
        await engine.close();
        throw Error('纯 GPU 模型不可用 · ' + reason);
      }
      return engine;
    }

    const started = performance.now();
    const failures: {target: GpuAdapterOption; diagnostic: GpuDiagnostic; ms: number}[] = [];
    let engine: Engine | undefined;
    for (const target of options.gpuCandidates) {
      const attemptStarted = performance.now();
      let diagnostic: GpuDiagnostic;
      try {
        engine = await Engine.openOne(model, {...options, gpuAdapter: target}, true);
        if (engine.gpuAdapter) break;
        diagnostic = engine.diagnostic;
        await engine.close();
      } catch (error) {
        diagnostic = classifyGpuError(error, false, options.gpuBytes, true);
      }
      engine = undefined;
      failures.push({target, diagnostic, ms: performance.now() - attemptStarted});
    }
    if (!engine) {
      if (options.strictGpu)
        throw Error('纯 GPU 模型不可用 · ' + (failures.at(-1)?.diagnostic.code ?? 'no_adapter'));
      engine = await Engine.openOne(model, {
        ...options,
        gpu: false,
        gpuAdapter: undefined,
        gpuReason: failures[0]?.diagnostic ?? {code: 'no_adapter'},
      });
    }
    const actual = engine.gpuAdapter;
    engine.transitions.unshift(
      ...failures.map(({target, diagnostic, ms}) =>
        buildRuntimeTransition({
          domain: 'inference',
          kind: actual ? 'runtime_switch' : 'gpu_to_cpu',
          phase: 'init',
          fromRuntime: target.label,
          toRuntime: actual?.label ?? engine.backend,
          fromDevice: 'gpu',
          toDevice: actual ? 'gpu' : 'cpu',
          reasonCode: diagnostic.code,
          reasonDetail: diagnostic.detail,
          adapter: target.label,
          durationMs: ms,
          modelName: model.name,
        }),
      ),
    );
    engine.initDurationMs = roundMs(performance.now() - started);
    return engine;
  }

  private static async openOne(model: ModelSpec, options: InferenceOptions, gpuOnly = false) {
    const openStart = performance.now();
    const engine = new Engine(model, options);
    try {
      let probed = options.gpu
        ? await probeAdapter(
            Boolean(model.liteBytes && !options.disableLiteRt && !options.liteRtSkip),
            options.gpuAdapter,
          ).catch((e) => ({
            adapter: null,
            diagnostic: {
              code: 'init_failed' as const,
              detail: sanitizeDiagnosticDetail(e),
            },
          }))
        : {adapter: null, diagnostic: options.gpuReason ?? ({code: 'disabled_by_user'} as const)};
      const gpuAdapter = probed.adapter;
      const probedDiag: GpuDiagnostic = probed.diagnostic;
      engine.diagnostic = probedDiag;
      engine.context = new OffscreenCanvas(model.size, model.size).getContext('2d', {
        willReadFrequently: true,
      })!;
      if (options.gpu && !gpuAdapter && probedDiag.code !== 'disabled_by_user') {
        engine.transitions.push(
          buildRuntimeTransition({
            domain: 'inference',
            kind: 'gpu_to_cpu',
            phase: 'init',
            fromRuntime: 'WebGPU',
            toRuntime: 'CPU / WASM',
            fromDevice: 'gpu',
            toDevice: 'cpu',
            reasonCode: probedDiag.code,
            reasonDetail: probedDiag.detail,
            durationMs: performance.now() - openStart,
            modelName: model.name,
          }),
        );
      } else if (options.gpu && gpuAdapter && isFallbackAdapter(gpuAdapter)) {
        engine.transitions.push(
          buildRuntimeTransition({
            domain: 'inference',
            kind: 'software_gpu',
            phase: 'init',
            fromRuntime: 'WebGPU (Hardware)',
            toRuntime: adapterLabel(gpuAdapter),
            fromDevice: 'gpu',
            toDevice: 'cpu',
            reasonCode: 'software_adapter',
            adapter: probedDiag.adapter,
            durationMs: performance.now() - openStart,
            modelName: model.name,
          }),
        );
      }
      const physical = physicalAdapter(gpuAdapter);
      if (options.strictGpu && !physical) throw Error('模型试运行需要物理 WebGPU 适配器');
      if (
        physical &&
        model.digest === NanoDetGpu.digest &&
        model.profile === 'nanodet' &&
        model.size === 416 &&
        model.layout !== 'nhwc'
      ) {
        const device = await gpuAdapter.requestDevice();
        engine.track(device);
        engine.nano = await NanoDetGpu.open(device, model.bytes ?? (await unpack('builtin')));
        engine.backend = adapterLabel(gpuAdapter) + ' / WGSL NanoDet INT8';
        await engine.run(new Float32Array(3 * 416 * 416), 1, {left: 0, top: 0, w: 416, h: 416});
        if (engine.gpuError || engine.deviceLost) throw Error(engine.gpuError ?? 'GPU device lost');
        engine.initDurationMs = roundMs(performance.now() - openStart);
        return engine;
      }
      let liteFallback: {reasonCode: string; reasonDetail?: string; startedAt: number} | undefined;
      if (options.disableLiteRt) engine.liteReason = 'disabled';
      else if (options.liteRtSkip) engine.liteReason = options.liteRtSkip;
      else if (!options.gpu) engine.liteReason = options.gpuReason?.code ?? 'cpu_only';
      else if (!physical) {
        engine.liteReason =
          gpuAdapter && probedDiag.code === 'ready' ? 'unconfirmed_adapter' : probedDiag.code;
        if (gpuAdapter && model.liteBytes && model.liteRt) {
          liteFallback = {
            reasonCode: engine.liteReason,
            reasonDetail: probedDiag.detail,
            startedAt: openStart,
          };
        }
      } else if (!model.liteBytes || !model.liteRt) engine.liteReason = 'no_pair';
      else {
        const liteStart = performance.now();
        try {
          await engine.openLite(gpuAdapter);
          engine.initDurationMs = roundMs(performance.now() - openStart);
          return engine;
        } catch (error) {
          const classified = classifyGpuError(error, engine.deviceLost, options.gpuBytes, true);
          const detail = sanitizeDiagnosticDetail(error);
          engine.liteReason = classified.code + ' · ' + (detail ?? 'LiteRT');
          liteFallback = {
            reasonCode: classified.code,
            reasonDetail: detail,
            startedAt: liteStart,
          };
          await engine.releaseRuntime();
          // A successful requestDevice consumes the adapter handle, even if model setup fails later.
          probed = await probeAdapter(false, options.gpuAdapter);
        }
      }
      await engine.openOrt(probed.adapter, probed.diagnostic, {liteFallback, gpuOnly});
      engine.initDurationMs = roundMs(performance.now() - openStart);
      return engine;
    } catch (e) {
      await engine.close();
      throw e;
    }
  }
  private async openLite(adapter: any) {
    const model = this.model;
    const pair = model.liteRt!;
    const key = pairKey(model);
    const known = (verifiedPairs as {id: string; onnx: string; digest?: string}[]).some(
      (v) => v.id === model.id && v.onnx === model.digest && v.digest === pair.digest,
    );
    const references: Outputs[] = [];
    let referenceBytes = 0;
    if (!known && model.liteValidated !== key) {
      if (this.options.strictGpu) throw Error('此 LiteRT 配对需要先完成本地验证');
      await this.openOrt(null, {code: 'disabled_by_user'}, {suppressTransition: true});
      for (let seed = 0; seed < 2; seed++) {
        references.push(
          await this.withOrtOutputs(probeInput(model, seed), (outputs) => {
            referenceBytes += Object.values(outputs).reduce((sum, t) => sum + t.data.length * 4, 0);
            if (this.options.heapBytes && referenceBytes > 32 * 1048576)
              throw Error('LiteRT validation readback exceeds the batch budget');
            return Object.fromEntries(
              Object.entries(outputs).map(([k, t]) => [
                k,
                {dims: [...t.dims], data: Float32Array.from(t.data, Number)},
              ]),
            );
          }),
        );
      }
      await this.releaseRuntime();
    }
    this.lite = await LiteDetector.open(model, adapter, this.options.heapBytes, (device) =>
      this.track(device),
    );
    const before = this.submits;
    for (let seed = 0; seed < Math.max(1, references.length); seed++) {
      const out = await this.lite.run(probeInput(model, seed));
      parseDetections(out, model, 1, {left: 0, top: 0, w: model.size, h: model.size});
      if (references[seed]) compareProbe(references[seed], out, model);
    }
    await this.device.queue.onSubmittedWorkDone();
    if (this.gpuError || this.deviceLost || this.submits <= before)
      throw Error(this.gpuError || 'LiteRT WebGPU submission not observed');
    this.validatedPair = key;
    this.weightBytes = pair.byteLength;
    this.backend = 'WebGPU / LiteRT';
    this.diagnostic = {
      code: 'ready',
      ...adapterSummary(adapter),
    };
  }
  private async openOrt(
    gpuAdapter: any,
    diagnostic: GpuDiagnostic,
    meta?: {
      liteFallback?: {reasonCode: string; reasonDetail?: string; startedAt: number};
      suppressTransition?: boolean;
      gpuOnly?: boolean;
    },
  ) {
    const ortStart = performance.now();
    const model = this.model,
      options = this.options;
    this.backend = 'CPU / WASM';
    this.submits = 0;
    this.diagnostic = diagnostic;
    const needsF16 = model.quantization === 'fp16' || model.ioDtype === 'float16';
    const hasF16 =
      typeof gpuAdapter?.features?.has === 'function' && gpuAdapter.features.has('shader-f16');
    let canTryGpu = Boolean(gpuAdapter);
    let cpuFallbackReason: {code: string; detail?: string} | undefined;
    if (gpuAdapter && model.webgpuSupported === false) {
      canTryGpu = false;
      const detail =
        'Model uses quantized or Transformer operators not accelerated by WebGPU; running directly on CPU/WASM';
      this.diagnostic = {
        code: 'operator_fallback',
        detail,
      };
      cpuFallbackReason = {code: 'operator_fallback', detail};
    } else if (gpuAdapter && needsF16 && !hasF16) {
      canTryGpu = false;
      const detail =
        'WebGPU adapter does not expose shader-f16 required for FP16 weights; falling back to CPU/WASM';
      this.diagnostic = {
        code: 'operator_fallback',
        detail,
      };
      cpuFallbackReason = {code: 'shader_f16_unsupported', detail};
    }
    if (!canTryGpu && meta?.gpuOnly) return;
    const threads =
      !canTryGpu && globalThis.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined'
        ? (options.wasmThreads ?? 1)
        : 1;
    const variant = canTryGpu ? 'gpu' : threads > 1 ? 'threads' : 'cpu';
    scope.__deskHeap = heap(options.heapBytes, 32, threads > 1);
    if (!scope.__deskApi) {
      if (threads > 1) {
        const source = await unpack('threads-factory');
        this.factoryUrl = URL.createObjectURL(new Blob([source], {type: 'text/javascript'}));
        scope.__deskFactory = (await import(/* @vite-ignore */ this.factoryUrl)).default;
      } else new Function(await (await unpack(variant + '-factory')).text())();
      // Keep the vendor's top-level variables inside this call so closing the session releases its WASM heap.
      new Function(await (await unpack('ort-js')).text())();
    }
    this.runtime = scope.__deskApi;
    const env = this.runtime.env;
    env.wasm.numThreads = threads;
    env.wasm.proxy = false;
    env.logLevel = 'error';
    env.wasm.wasmBinary = await (await unpack(variant + '-wasm')).arrayBuffer();
    if (threads > 1) this.backend = 'CPU / WASM（' + threads + ' 线程）';
    scopeTrackDevice(this);
    if (canTryGpu && gpuAdapter) {
      try {
        const a = gpuAdapter;
        env.webgpu.adapter = a;
        await this.initialize(options.strictGpu ? ['webgpu'] : ['webgpu', 'wasm']);
        if (this.deviceLost) throw new Error('GPU 设备已释放');
        if (this.gpuError) {
          throw new Error('WebGPU validation error: ' + this.gpuError);
        }
        if (this.submits > 0) {
          this.backend = adapterLabel(a) + ' / ORT';
          this.diagnostic = diagnostic;
          if (!meta?.suppressTransition && meta?.liteFallback) {
            this.transitions.push(
              buildRuntimeTransition({
                domain: 'inference',
                kind: 'runtime_switch',
                phase: 'init',
                fromRuntime: 'WebGPU / LiteRT',
                toRuntime: this.backend,
                fromDevice: 'gpu',
                toDevice: 'gpu',
                reasonCode: meta.liteFallback.reasonCode,
                reasonDetail: meta.liteFallback.reasonDetail,
                adapter: diagnostic.adapter,
                durationMs: performance.now() - meta.liteFallback.startedAt,
                modelName: model.name,
              }),
            );
          }
        } else {
          this.backend = 'CPU / WASM（算子回退）';
          this.diagnostic = {code: 'operator_fallback'};
          if (!meta?.suppressTransition) {
            this.transitions.push(
              buildRuntimeTransition({
                domain: 'inference',
                kind: meta?.liteFallback ? 'runtime_and_gpu' : 'gpu_to_cpu',
                phase: 'init',
                fromRuntime: meta?.liteFallback ? 'WebGPU / LiteRT' : adapterLabel(a) + ' / ORT',
                toRuntime: this.backend,
                fromDevice: 'gpu',
                toDevice: 'cpu',
                reasonCode: 'operator_fallback',
                reasonDetail: meta?.liteFallback?.reasonDetail,
                adapter: diagnostic.adapter,
                durationMs: performance.now() - (meta?.liteFallback?.startedAt ?? ortStart),
                modelName: model.name,
              }),
            );
          }
        }
        return;
      } catch (e) {
        const failure = classifyGpuError(e, this.deviceLost, options.gpuBytes, true);
        this.diagnostic = failure;
        cpuFallbackReason = {code: failure.code, detail: failure.detail};
        await this.releaseSession();
      }
    }
    if (meta?.gpuOnly) return;
    await this.initialize(['wasm']);
    if (!meta?.suppressTransition && (meta?.liteFallback || cpuFallbackReason)) {
      const from = meta?.liteFallback
        ? 'WebGPU / LiteRT'
        : gpuAdapter
          ? adapterLabel(gpuAdapter) + ' / ORT'
          : 'WebGPU / ORT';
      this.transitions.push(
        buildRuntimeTransition({
          domain: 'inference',
          kind: meta?.liteFallback ? 'runtime_and_gpu' : 'gpu_to_cpu',
          phase: 'init',
          fromRuntime: from,
          toRuntime: this.backend,
          fromDevice: 'gpu',
          toDevice: 'cpu',
          reasonCode: cpuFallbackReason?.code ?? meta?.liteFallback?.reasonCode ?? 'init_failed',
          reasonDetail: cpuFallbackReason?.detail ?? meta?.liteFallback?.reasonDetail,
          adapter: diagnostic.adapter,
          durationMs: performance.now() - (meta?.liteFallback?.startedAt ?? ortStart),
          modelName: model.name,
        }),
      );
    }
    return;
  }
  private async initialize(providers: string[]) {
    const m = this.model;
    const bytes = m.bytes ?? (await unpack('builtin'));
    const externalData = await Promise.all(
      (m.extras ?? []).map(async (f) => ({
        path: f.path,
        data: new Uint8Array(await f.data.arrayBuffer()),
      })),
    );
    this.weightBytes =
      bytes.size + externalData.reduce((sum, item) => sum + item.data.byteLength, 0);
    this.session = await this.runtime.InferenceSession.create(
      new Uint8Array(await bytes.arrayBuffer()),
      {
        executionProviders: providers,
        externalData,
        logSeverityLevel: 3,
        ...(this.options.strictGpu ? {extra: {session: {disable_cpu_ep_fallback: '1'}}} : {}),
      },
    );
    if (this.session.inputNames.length !== 1) throw new Error('检测模型需要单个图像输入');
    const inMeta = this.session.inputMetadata?.[0];
    this.inputFloat16 = this.model.ioDtype === 'float16' || inMeta?.type === 'float16';
    const checkScope =
      providers.includes('webgpu') &&
      typeof this.device?.pushErrorScope === 'function' &&
      typeof this.device?.popErrorScope === 'function';
    if (checkScope) this.device.pushErrorScope('validation');
    await this.run(new Float32Array(3 * m.size ** 2), 1, {left: 0, top: 0, w: m.size, h: m.size});
    if (checkScope) {
      const err = await this.device.popErrorScope().catch(() => null);
      if (err) {
        this.gpuError ??=
          sanitizeDiagnosticDetail(err?.message ?? err) ?? 'WebGPU validation error';
      }
    }
  }
  private async run(
    values: Float32Array,
    threshold: number,
    mapping: {left: number; top: number; w: number; h: number},
  ) {
    if (this.nano) return this.decodeDevice(this.nano.forward(values), threshold, mapping);
    const decode = (outputs: Outputs) =>
      this.device && (this.options.strictGpu || this.backend.startsWith('WebGPU'))
        ? this.decodeDevice(outputs, threshold, mapping)
        : parseDetections(outputs, this.model, threshold, mapping);
    return this.lite ? decode(await this.lite.run(values)) : this.withOrtOutputs(values, decode);
  }
  private async withOrtOutputs<T>(values: Float32Array, read: (out: Outputs) => T): Promise<T> {
    const n = this.model.size,
      shape = this.model.layout === 'nhwc' ? [1, n, n, 3] : [1, 3, n, n];
    const Float16Ctor = (globalThis as any).Float16Array;
    const input = this.inputFloat16
      ? new this.runtime.Tensor(
          'float16',
          typeof Float16Ctor === 'function' ? new Float16Ctor(values) : f32ToF16(values),
          shape,
        )
      : new this.runtime.Tensor('float32', values, shape);
    let out: Record<string, any> = {};
    try {
      out = await this.session.run({[this.session.inputNames[0]]: input});
      const decoded: Record<string, {data: ArrayLike<number | bigint>; dims: readonly number[]}> =
        {};
      for (const [k, t] of Object.entries(out)) {
        decoded[k] =
          t.type === 'float16' && t.data instanceof Uint16Array
            ? {data: f16ToF32(t.data), dims: t.dims}
            : t;
      }
      return await read(decoded);
    } finally {
      input.dispose();
      Object.values(out).forEach((t) => t.dispose());
    }
  }
  private async decodeDevice(
    outputs: PostOutputs,
    threshold: number,
    mapping: {left: number; top: number; w: number; h: number},
  ) {
    this.post ??= await GpuPostprocess.open(this.device, this.model, this.options.gpuBytes);
    return this.post.decode(outputs, threshold, mapping);
  }
  private destroyGpuPre() {
    this.post?.close();
    this.post = undefined;
    this.clahe?.close();
    this.clahe = undefined;
    if (!this.gpuPre) return;
    const p = this.gpuPre;
    this.gpuPre = undefined;
    try {
      p.tex?.destroy();
      p.outBuf?.destroy();
      p.halfBuffer?.destroy();
      p.uniBuf?.destroy();
    } catch {
      /* Device may already be destroyed. */
    }
  }

  async inferGpuDirect(
    bitmap: ImageBitmap | {width: number; height: number; rgba: Uint8ClampedArray},
    threshold: number,
    enhanceGamma = 1,
    clipLimit?: number,
    contrastCurve = false,
  ): Promise<ReturnType<typeof parseDetections> | null> {
    if (
      this.gpuPreDisabled ||
      (clipLimit !== undefined && this.claheDisabled) ||
      !this.backend.startsWith('WebGPU') ||
      !this.device ||
      this.deviceLost
    ) {
      return null;
    }
    const canLiteGpu = Boolean(this.lite && typeof this.lite.runGpuBuffer === 'function');
    const canOrtGpu = Boolean(
      !this.lite && this.session && typeof this.runtime?.Tensor?.fromGpuBuffer === 'function',
    );
    if (!this.nano && !canLiteGpu && !canOrtGpu) {
      this.gpuPreDisabled = true;
      return null;
    }
    const device = this.device;
    const U = (globalThis as any).GPUBufferUsage;
    const T = (globalThis as any).GPUTextureUsage;
    if (
      !U?.STORAGE ||
      !T?.TEXTURE_BINDING ||
      typeof device.queue?.copyExternalImageToTexture !== 'function'
    ) {
      this.gpuPreDisabled = true;
      return null;
    }

    const spec = this.model;
    const geom = tensorGeometry(bitmap.width, bitmap.height, spec);
    const nhwc = this.lite ? this.lite.isNhwc : spec.layout === 'nhwc';
    const checkValidation = !this.gpuPreVerified && typeof device.pushErrorScope === 'function';
    const t0 = performance.now();
    try {
      if (checkValidation) device.pushErrorScope('validation');
      if (!this.gpuPre) {
        const pipeline = await device.createComputePipelineAsync({
          layout: 'auto',
          compute: {
            module: device.createShaderModule({code: GPU_PREPROCESS_WGSL}),
            entryPoint: 'main',
          },
        });
        const outBuf = device.createBuffer({
          size: geom.n * geom.n * 3 * 4,
          usage: U.STORAGE | U.COPY_SRC | U.COPY_DST,
        });
        const uniBuf = device.createBuffer({size: 64, usage: U.UNIFORM | U.COPY_DST});
        this.gpuPre = {pipeline, outBuf, uniBuf, tex: null, texW: 0, texH: 0};
      }
      const gp = this.gpuPre;
      if (this.inputFloat16 && !gp.halfBuffer) {
        const n = geom.n * geom.n * 3;
        gp.halfBuffer = device.createBuffer({
          size: 4 * Math.ceil(n / 2),
          usage: U.STORAGE | U.COPY_SRC,
        });
        gp.halfPipeline = await device.createComputePipelineAsync({
          layout: 'auto',
          compute: {
            module: device.createShaderModule({
              code: `
            @group(0) @binding(0) var<storage, read> v:array<f32>;
            @group(0) @binding(1) var<storage, read_write> out:array<u32>;
            @compute @workgroup_size(128) fn pack(@builtin(global_invocation_id) id:vec3u){
              let i=id.x;if(i<arrayLength(&out)){out[i]=pack2x16float(vec2f(v[2u*i],v[min(2u*i+1u,arrayLength(&v)-1u)]));}
            }`,
            }),
            entryPoint: 'pack',
          },
        });
        gp.halfGroup = device.createBindGroup({
          layout: gp.halfPipeline.getBindGroupLayout(0),
          entries: [gp.outBuf, gp.halfBuffer].map((buffer, binding) => ({
            binding,
            resource: {buffer},
          })),
        });
      }
      if (!gp.tex || gp.texW !== bitmap.width || gp.texH !== bitmap.height) {
        gp.tex?.destroy();
        gp.tex = device.createTexture({
          size: [bitmap.width, bitmap.height, 1],
          format: 'rgba8unorm',
          usage: T.TEXTURE_BINDING | T.COPY_DST | T.RENDER_ATTACHMENT,
        });
        gp.texW = bitmap.width;
        gp.texH = bitmap.height;
      }
      if ('rgba' in bitmap)
        device.queue.writeTexture({texture: gp.tex}, bitmap.rgba, {bytesPerRow: bitmap.width * 4}, [
          bitmap.width,
          bitmap.height,
        ]);
      else
        device.queue.copyExternalImageToTexture({source: bitmap}, {texture: gp.tex}, [
          bitmap.width,
          bitmap.height,
        ]);
      let inputTexture = gp.tex;
      if (clipLimit !== undefined) {
        this.clahe ??= await GpuClahe.open(device);
        inputTexture = this.clahe.apply(
          gp.tex,
          bitmap.width,
          bitmap.height,
          enhanceGamma,
          clipLimit,
          contrastCurve,
        );
      }
      const uniBufData = new ArrayBuffer(64);
      const u32 = new Uint32Array(uniBufData);
      const f32 = new Float32Array(uniBufData);
      u32[0] = geom.n;
      u32[1] = geom.left;
      u32[2] = geom.top;
      u32[3] = geom.w;
      u32[4] = geom.h;
      u32[5] = nhwc ? 1 : 0;
      u32[6] = spec.color === 'bgr' ? 1 : 0;
      f32[7] = geom.padVal;
      f32[8] = geom.scale;
      f32[9] = clipLimit === undefined && enhanceGamma > 1.02 ? 1 / Math.min(3, enhanceGamma) : 1;
      f32[10] = spec.mean?.[0] ?? 0;
      f32[11] = spec.mean?.[1] ?? 0;
      f32[12] = spec.mean?.[2] ?? 0;
      f32[13] = spec.std?.[0] ?? 1;
      f32[14] = spec.std?.[1] ?? 1;
      f32[15] = spec.std?.[2] ?? 1;
      device.queue.writeBuffer(gp.uniBuf, 0, uniBufData);

      const bg = device.createBindGroup({
        layout: gp.pipeline.getBindGroupLayout(0),
        entries: [
          {binding: 0, resource: inputTexture.createView()},
          {binding: 1, resource: {buffer: gp.outBuf}},
          {binding: 2, resource: {buffer: gp.uniBuf}},
        ],
      });
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(gp.pipeline);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(Math.ceil(geom.n / 16), Math.ceil(geom.n / 16));
      if (this.inputFloat16) {
        pass.setPipeline(gp.halfPipeline);
        pass.setBindGroup(0, gp.halfGroup);
        pass.dispatchWorkgroups(Math.ceil((geom.n * geom.n * 3) / 256));
      }
      pass.end();
      device.queue.submit([enc.finish()]);

      let hits: ReturnType<typeof parseDetections>;
      if (this.nano) {
        hits = await this.decodeDevice(this.nano.forward(gp.outBuf), threshold, geom);
        if (this.gpuError || this.deviceLost) throw Error(this.gpuError ?? 'GPU device lost');
      } else if (canLiteGpu && this.lite) {
        const out = await (this.lost
          ? Promise.race([this.lite.runGpuBuffer(gp.outBuf), this.lost])
          : this.lite.runGpuBuffer(gp.outBuf));
        if (this.gpuError) throw Error(this.gpuError);
        hits = await this.decodeDevice(out, threshold, geom);
      } else {
        const shape = nhwc ? [1, geom.n, geom.n, 3] : [1, 3, geom.n, geom.n];
        const input = this.runtime.Tensor.fromGpuBuffer(
          this.inputFloat16 ? gp.halfBuffer : gp.outBuf,
          {
            dataType: this.inputFloat16 ? 'float16' : 'float32',
            dims: shape,
          },
        );
        let out: Record<string, any> = {};
        try {
          const runPromise = this.session.run({[this.session.inputNames[0]]: input});
          out = await (this.lost ? Promise.race([runPromise, this.lost]) : runPromise);
          const decoded: Outputs = {};
          for (const [k, t] of Object.entries(out)) {
            decoded[k] =
              t.type === 'float16' && t.data instanceof Uint16Array
                ? {data: f16ToF32(t.data), dims: t.dims}
                : t;
          }
          hits = await this.decodeDevice(decoded, threshold, geom);
        } finally {
          input.dispose();
          Object.values(out).forEach((t) => t.dispose());
        }
      }
      if (checkValidation) {
        const err = await device.popErrorScope().catch(() => null);
        if (err) throw new Error(String(err?.message ?? err));
        this.gpuPreVerified = true;
      }
      this.gpuBusyMs += performance.now() - t0;
      return hits;
    } catch {
      if (checkValidation) await device.popErrorScope().catch(() => null);
      if (clipLimit !== undefined) this.claheDisabled = true;
      else this.gpuPreDisabled = true;
      this.destroyGpuPre();
      return null;
    }
  }

  async infer(bitmap: ImageBitmap, threshold: number, enhanceGamma = 1) {
    const direct = await this.inferGpuDirect(bitmap, threshold, enhanceGamma);
    if (direct !== null) return direct;
    if (this.options.strictGpu) throw Error('GPU 张量预处理不可用');
    const t0 = performance.now();
    // Use bit-exact rgbaTensor matching GPU_PREPROCESS_WGSL so CPU and GPU produce identical inputs.
    if (
      !this.srcCanvas ||
      this.srcCanvas.width !== bitmap.width ||
      this.srcCanvas.height !== bitmap.height
    ) {
      this.srcCanvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      this.srcContext = this.srcCanvas.getContext('2d', {willReadFrequently: true}) ?? undefined;
    }
    const p = this.srcContext
      ? (() => {
          this.srcContext!.drawImage(bitmap, 0, 0);
          const rgba = this.srcContext!.getImageData(0, 0, bitmap.width, bitmap.height).data;
          return rgbaTensor(rgba, bitmap.width, bitmap.height, this.model);
        })()
      : imageTensor(this.context, bitmap, this.model);
    const tPre = performance.now();
    this.cpuBusyMs += tPre - t0;
    return this.inferPrepared(p, threshold);
  }

  /** Pure-CPU RGBA inference entry point avoiding Canvas/ImageBitmap GPU round-trips. */
  async inferRgba(rgba: Uint8ClampedArray, width: number, height: number, threshold: number) {
    const t0 = performance.now();
    const p = rgbaTensor(rgba, width, height, this.model);
    const tPre = performance.now();
    this.cpuBusyMs += tPre - t0;
    return this.inferPrepared(p, threshold);
  }
  private async inferPrepared(
    p: ReturnType<typeof imageTensor>,
    threshold: number,
  ): Promise<ReturnType<typeof parseDetections>> {
    try {
      const start = performance.now();
      const result = this.run(p.values, threshold, p);
      const out = await (this.lost ? Promise.race([result, this.lost]) : result);
      const dt = performance.now() - start;
      if (this.lite && this.gpuError) throw Error(this.gpuError);
      if (this.backend.startsWith('WebGPU')) this.gpuBusyMs += dt;
      else this.cpuBusyMs += dt;
      return out;
    } catch (e) {
      if (this.options.strictGpu || !this.backend.startsWith('WebGPU')) throw e;
      const switchStart = performance.now();
      const prevBackend = this.backend;
      const prevAdapter = this.currentDiagnostic.adapter;
      const failure = classifyGpuError(e, this.deviceLost, this.options.gpuBytes, false);
      if (this.lite) {
        this.liteReason = failure.code + (failure.detail ? ' · ' + failure.detail : '');
        const gpuUsable =
          !this.deviceLost && failure.code !== 'device_lost' && failure.code !== 'budget_exceeded';
        await this.releaseRuntime();
        const probe = gpuUsable
          ? await probeAdapter(false, this.options.gpuAdapter).catch(() => null)
          : null;
        await this.openOrt(probe?.adapter, probe?.diagnostic ?? failure, {
          suppressTransition: true,
        });
        const stayedGpu = this.backend.startsWith('WebGPU');
        this.transitions.push(
          buildRuntimeTransition({
            domain: 'inference',
            kind: stayedGpu ? 'runtime_switch' : 'runtime_and_gpu',
            phase: 'runtime',
            fromRuntime: prevBackend,
            toRuntime: this.backend,
            fromDevice: 'gpu',
            toDevice: stayedGpu ? 'gpu' : 'cpu',
            reasonCode: failure.code,
            reasonDetail: failure.detail,
            adapter: prevAdapter,
            durationMs: performance.now() - switchStart,
            modelName: this.model.name,
          }),
        );
        return this.inferPrepared(p, threshold);
      }
      this.diagnostic = failure;
      await this.releaseSession();
      this.backend = 'CPU / WASM（GPU 回退）';
      await this.initialize(['wasm']);
      this.transitions.push(
        buildRuntimeTransition({
          domain: 'inference',
          kind: 'gpu_to_cpu',
          phase: 'runtime',
          fromRuntime: prevBackend,
          toRuntime: this.backend,
          fromDevice: 'gpu',
          toDevice: 'cpu',
          reasonCode: failure.code,
          reasonDetail: failure.detail,
          adapter: prevAdapter,
          durationMs: performance.now() - switchStart,
          modelName: this.model.name,
        }),
      );
      const start = performance.now();
      const out = await this.run(p.values, threshold, p);
      this.cpuBusyMs += performance.now() - start;
      return out;
    }
  }
  track(device: any) {
    this.device = device;
    this.deviceLost = false;
    this.gpuError = undefined;
    if (typeof device.addEventListener === 'function') {
      device.addEventListener('uncapturederror', (ev: any) => {
        if (this.device !== device) return;
        this.gpuError ??=
          sanitizeDiagnosticDetail(ev?.error?.message ?? ev?.error ?? 'WebGPU validation error') ??
          'WebGPU validation error';
      });
    }
    const submit = device.queue.submit.bind(device.queue);
    device.queue.submit = (commands: any) => {
      this.submits++;
      this.windowSubmits++;
      return submit(commands);
    };
    this.lost = device.lost.then(() => {
      if (this.device === device) this.deviceLost = true;
      throw new Error('GPU 设备已释放');
    });
    void this.lost.catch(() => {});
    const cap = this.options.gpuBytes;
    const account = (size: number, destroyOwner: any) => {
      if (cap && this.vramUsed + size > cap) throw new Error('GPU 缓冲将超过批量分析内存预算');
      this.vramUsed += size;
      this.vramPeak = Math.max(this.vramPeak, this.vramUsed);
      let freed = false;
      const destroy = destroyOwner.destroy?.bind(destroyOwner);
      if (destroy) {
        destroyOwner.destroy = () => {
          if (!freed) {
            this.vramUsed = Math.max(0, this.vramUsed - size);
            freed = true;
          }
          destroy();
        };
      }
      return destroyOwner;
    };
    const createBuffer = device.createBuffer.bind(device);
    device.createBuffer = (desc: any) => {
      const size = Math.max(0, Number(desc?.size) || 0);
      if (cap && this.vramUsed + size > cap) throw new Error('GPU 缓冲将超过批量分析内存预算');
      const b = createBuffer(desc);
      return account(size, b);
    };
    if (typeof device.createTexture === 'function') {
      const createTexture = device.createTexture.bind(device);
      device.createTexture = (desc: any) => {
        const size = textureBytes(desc);
        if (cap && this.vramUsed + size > cap) throw new Error('GPU 缓冲将超过批量分析内存预算');
        const t = createTexture(desc);
        return account(size, t);
      };
    }
  }
  consumeMetrics(): WorkerMetricDelta {
    const importedHeap =
      (scope.__deskHeap as WebAssembly.Memory | undefined)?.buffer?.byteLength ?? 0;
    const jsHeap =
      typeof (performance as any).memory?.usedJSHeapSize === 'number'
        ? (performance as any).memory.usedJSHeapSize
        : null;
    const inputBytes = this.model.size * this.model.size * 16;
    const wasmBaseline = this.lite
      ? this.lite.heapBytes
      : importedHeap > 0
        ? importedHeap
        : Math.max(32 * 1048576, this.weightBytes * 2 + inputBytes * 4);
    const delta: WorkerMetricDelta = {
      ramBytes: wasmBaseline + this.weightBytes + inputBytes,
      vramBytes: this.vramUsed,
      peakVramBytes: this.vramPeak,
      cpuBusyMs: this.cpuBusyMs,
      gpuBusyMs: this.gpuBusyMs,
      gpuSubmits: this.windowSubmits,
      jsHeapBytes: jsHeap,
    };
    this.cpuBusyMs = 0;
    this.gpuBusyMs = 0;
    this.windowSubmits = 0;
    return delta;
  }
  private async releaseSession() {
    this.destroyGpuPre();
    const s = this.session;
    this.session = undefined;
    try {
      await s?.release();
    } catch {
      /* Device loss invalidates outstanding handles. */
    } finally {
      this.device?.destroy();
      this.device = undefined;
      this.deviceLost = false;
      this.gpuError = undefined;
      this.lost = undefined;
      this.vramUsed = 0;
    }
  }
  async close() {
    await this.releaseRuntime();
  }
  private async releaseRuntime() {
    this.nano?.close();
    this.nano = undefined;
    try {
      try {
        this.destroyGpuPre();
        this.lite?.close();
      } finally {
        this.lite = undefined;
        await this.releaseSession();
      }
    } finally {
      if (this.factoryUrl) URL.revokeObjectURL(this.factoryUrl);
      this.factoryUrl = undefined;
      if (this.runtime) this.runtime.env.wasm.wasmBinary = undefined;
      scope.__deskApi = undefined;
      scope.__deskFactory = undefined;
      this.runtime = undefined;
      scope.__deskHeap = undefined;
      (globalThis as any).__deskTrackDevice = undefined;
    }
  }
}
function scopeTrackDevice(engine: Engine) {
  (globalThis as any).__deskTrackDevice = (d: unknown) => engine.track(d);
}
