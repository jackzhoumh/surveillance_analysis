import {hasTfliteHeader} from '../../model_store/limits.ts';
import {unpack} from '../../../base/assets.ts';
import type {ModelSpec} from '../../contracts/types';
import type {CompiledModel, LiteRt, Tensor} from '@litertjs/core';

type Api = Pick<typeof import('@litertjs/core'), 'loadLiteRt' | 'unloadLiteRt' | 'Tensor'>;
type Scope = typeof globalThis & {
  __deskLiteApi?: Api;
  __deskLiteDevice?: any;
  Module?: any;
  ModuleFactory?: any;
};
const local = globalThis as Scope;
export type Outputs = Record<string, {dims: readonly number[]; data: ArrayLike<number | bigint>}>;

/** Only lower the declared maximum of the authenticated, single-memory runtime before compiling. */
export function limitWasmMemory(bytes: Uint8Array, budget: number) {
  if (!budget) return;
  let pos = 8;
  function leb() {
    let value = 0;
    for (let shift = 0; shift < 35 && pos < bytes.length; shift += 7) {
      const octet = bytes[pos++];
      value += (octet & 127) * 2 ** shift;
      if (octet < 128) return value;
    }
    throw Error('Invalid LiteRT WASM memory declaration');
  }
  while (pos < bytes.length) {
    const kind = bytes[pos++];
    const length = leb();
    const end = pos + length;
    if (end > bytes.length) break;
    if (kind === 5 && leb() === 1 && leb() === 1) {
      const minimum = leb(),
        start = pos,
        maximum = leb();
      let pages = Math.min(maximum, Math.floor(budget / 65536));
      if (pages < minimum || pos !== end) break;
      for (let i = start; i < end; i++) {
        bytes[i] = (pages % 128) + (i + 1 < end ? 128 : 0);
        pages = Math.floor(pages / 128);
      }
      return;
    }
    pos = end;
  }
  throw Error('LiteRT WASM heap exceeds budget');
}

function reorder(values: Float32Array, plane: number, nhwc: boolean) {
  const result = new Float32Array(values.length);
  for (let i = 0; i < plane; i++)
    for (let c = 0; c < 3; c++) {
      const planar = c * plane + i,
        packed = i * 3 + c;
      result[nhwc ? packed : planar] = values[nhwc ? planar : packed];
    }
  return result;
}

export class LiteDetector {
  private api!: Api;
  private runtime?: LiteRt;
  private compiled?: CompiledModel;
  private shape: number[];
  private nhwc: boolean;
  private memory?: WebAssembly.Memory;
  private capped = false;
  get heapBytes() {
    return this.memory?.buffer.byteLength ?? 0;
  }
  get isNhwc() {
    return this.nhwc;
  }
  get inputShape() {
    return this.shape;
  }
  private readonly spec: ModelSpec;
  private constructor(spec: ModelSpec) {
    this.spec = spec;
  }

  static async open(
    spec: ModelSpec,
    adapter: any,
    heapBudget: number,
    track: (device: any) => void,
  ) {
    const detector = new LiteDetector(spec);
    detector.capped = heapBudget > 0;
    try {
      const blob = spec.liteBytes;
      if (
        !blob ||
        !spec.liteRt ||
        spec.liteRt.onnxDigest !== spec.digest ||
        blob.size !== spec.liteRt.byteLength
      )
        throw Error('LiteRT pair does not match ONNX');
      if (!(await hasTfliteHeader(blob))) throw Error('Invalid TFLite header');
      const device = await adapter.requestDevice({
        requiredFeatures: ['shader-f16', 'subgroups'].filter((f) => adapter.features.has(f)),
        requiredLimits: Object.fromEntries(
          [
            'maxBufferSize',
            'maxStorageBufferBindingSize',
            'maxStorageBuffersPerShaderStage',
            'maxTextureDimension2D',
          ].map((k) => [k, adapter.limits[k]]),
        ),
      });
      track(device);
      const binary = new Uint8Array(await (await unpack('lite-wasm')).arrayBuffer());
      limitWasmMemory(binary, heapBudget);
      const module = await WebAssembly.compile(binary.buffer as ArrayBuffer);
      new Function(await (await unpack('lite-api')).text())();
      detector.api = local.__deskLiteApi!;
      const factory = await (await unpack('lite-factory')).text();
      local.ModuleFactory = new Function(factory + '\nreturn ModuleFactory;')();
      local.__deskLiteDevice = device;
      local.Module = {
        instantiateWasm(imports: WebAssembly.Imports, ready: (i: WebAssembly.Instance) => void) {
          const instance = new WebAssembly.Instance(module, imports);
          detector.memory = Object.values(instance.exports).find(
            (v) => v instanceof WebAssembly.Memory,
          ) as WebAssembly.Memory;
          ready(instance);
        },
      };
      detector.runtime = await detector.api.loadLiteRt('litert_wasm_internal.js');
      detector.compiled = await detector.runtime.loadAndCompile(
        new Uint8Array(await blob.arrayBuffer()),
        {accelerator: 'webgpu'},
      );
      if (
        !detector.compiled.isFullyAccelerated ||
        detector.compiled.options.accelerator !== 'webgpu'
      )
        throw Error('LiteRT graph requires CPU operators');
      const inputs = detector.compiled.getInputDetails();
      const shape = Array.from(inputs[0]?.shape ?? []),
        n = spec.size;
      if (
        inputs.length !== 1 ||
        inputs[0].dtype !== 'float32' ||
        ![
          [1, n, n, 3],
          [1, 3, n, n],
        ].some((s) => s.join() === shape.join())
      )
        throw Error('Unsupported LiteRT image input shape or dtype');
      detector.shape = shape;
      detector.nhwc = shape[3] === 3;
      return detector;
    } catch (e) {
      detector.close();
      throw e;
    } finally {
      local.Module = local.ModuleFactory = local.__deskLiteDevice = undefined;
    }
  }

  async run(values: Float32Array): Promise<Outputs> {
    const spec = this.spec;
    const data =
      this.nhwc === (spec.layout === 'nhwc') ? values : reorder(values, spec.size ** 2, this.nhwc);
    const input = this.api.Tensor.fromTypedArray(data, this.shape);
    return this.runInputTensor(input);
  }

  /** Zero-copy GPU-buffer inference input for All-GPU lanes (avoids CPU getImageData + upload). */
  async runGpuBuffer(gpuBuffer: any): Promise<Outputs> {
    const TensorCtor = this.api.Tensor as any;
    const input: Tensor = new TensorCtor(gpuBuffer, this.shape, 'float32');
    return this.runInputTensor(input);
  }

  private async runInputTensor(input: Tensor): Promise<Outputs> {
    const spec = this.spec,
      compiled = this.compiled!;
    let tensors: Tensor[] = [];
    try {
      tensors = await compiled.run(input);
      const details = compiled.getOutputDetails(),
        outputs: Outputs = {};
      let readbackBytes = 0;
      for (const [i, t] of tensors.entries()) {
        readbackBytes += Array.from(t.shape).reduce((a, n) => a * n, 1) * 4;
        if (this.capped && readbackBytes > 16 * 1048576)
          throw Error('LiteRT output readback exceeds the batch budget');
        let dims = Array.from(t.shape),
          raw = await t.data();
        // The converter may expose NanoDet's per-level class/regression channels before anchors.
        const channels =
          spec.profile === 'nanodet'
            ? [32, spec.labels.length]
            : spec.profile === 'yolox'
              ? [5 + spec.labels.length]
              : [];
        if (dims.length === 3 && channels.includes(dims[1]) && !channels.includes(dims[2])) {
          const [, c, n] = dims,
            ordered = new Float32Array(raw.length);
          for (let k = 0; k < n; k++)
            for (let j = 0; j < c; j++) ordered[k * c + j] = Number(raw[j * n + k]);
          raw = ordered;
          dims = [1, n, c];
        }
        if (!raw.length || dims.some((n) => !Number.isSafeInteger(n) || n < 1))
          throw Error('Invalid LiteRT output dimensions');
        for (let k = 0; k < raw.length; k++)
          if (!Number.isFinite(Number(raw[k]))) throw Error('Non-finite LiteRT output');
        outputs[details[i].name] = {dims, data: raw};
      }
      return outputs;
    } finally {
      tensors.forEach((t) => t.delete());
      input.delete();
    }
  }
  close() {
    try {
      this.compiled?.delete();
    } catch {
      /* A lost device can invalidate native handles before teardown. */
    } finally {
      this.compiled = undefined;
      try {
        this.api?.unloadLiteRt();
      } catch {
        /* Release references even if the delegate has already torn down. */
      } finally {
        this.runtime = this.memory = undefined;
        local.__deskLiteApi = undefined;
      }
    }
  }
}
