import type {Asset} from '../components/security/envelope.ts';
import {expandAsset} from '../components/security/expand.ts';
import type {ReleaseManager} from '../components/security/manager.ts';
export type AssetMap = Record<string, Asset>;
type RuntimeScope = typeof globalThis & {
  __deskAssets?: AssetMap;
  __deskWorkers?: Record<string, string>;
  __deskWorkerSource?: (kind: string) => Promise<string>;
  __deskWorkerBlob?: (kind: string) => Promise<Blob>;
  __deskProtection?: ReleaseManager;
  __deskApi?: any;
  __deskFactory?: (options: any) => Promise<any>;
  __deskHeapBytes?: number;
  __deskHeap?: WebAssembly.Memory;
};
export const scope = globalThis as RuntimeScope;
export function installAssets(assets: AssetMap) {
  scope.__deskAssets = assets;
}
export function packedAssets(keys: string[]): AssetMap {
  return Object.fromEntries(
    keys.map((key) => {
      const blob = scope.__deskAssets?.[key];
      if (!blob) throw new Error('内嵌资源缺失 · ' + key);
      return [key, blob];
    }),
  );
}
export async function unpack(key: string): Promise<Blob> {
  const blob = packedAssets([key])[key];
  return expandAsset(blob);
}
export function workerUrl(kind: string): string {
  const url = scope.__deskWorkers?.[kind];
  if (!url) throw new Error('Worker 入口缺失 · ' + kind);
  return url;
}
export function createWorker(kind: string, keys: string[] = []) {
  const worker = new Worker(workerUrl(kind), {name: 'desk-' + kind});
  scope.__deskWorkerBlob!(kind).then(
    (blob) => worker.postMessage({__deskStart: blob, assets: packedAssets(keys)}),
    (error) => worker.postMessage({__deskFailure: String(error.message ?? error)}),
  );
  return worker;
}
export const CODEC_ASSETS = ['codec'];
export const MOTION_ASSETS = ['opencv'];
export const INFERENCE_ASSETS = [
  'ort-js',
  'gpu-factory',
  'gpu-wasm',
  'cpu-factory',
  'cpu-wasm',
  'threads-factory',
  'threads-wasm',
  'builtin',
];
export function inferenceAssets(hasPair: boolean, gpu: boolean, skip?: boolean | string) {
  if (!gpu) return INFERENCE_ASSETS.filter(key => !key.startsWith('gpu-'));
  return hasPair && !skip
    ? [...INFERENCE_ASSETS, 'lite-api', 'lite-wasm', 'lite-factory']
    : INFERENCE_ASSETS;
}
export function heap(bytes: number | undefined, initialMiB: number, shared = false) {
  if (!bytes) return undefined;
  const maximum = Math.min(65536, Math.floor(bytes / 65536));
  if (maximum < 16 * initialMiB) throw new Error('预算不足以初始化 WASM 堆');
  return new WebAssembly.Memory({initial: initialMiB * 16, maximum, shared});
}
