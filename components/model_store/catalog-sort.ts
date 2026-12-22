import type {ModelGroup, ModelQuantization, ModelSortMode, ModelSpec} from '../contracts/types.ts';

const QUANT_ORDER: Record<ModelQuantization, number> = {
  int8: 0,
  fp16: 1,
  fp32: 2,
};

const PRECISION_RANK: Record<ModelQuantization, number> = {
  fp32: 3,
  fp16: 2,
  int8: 1,
};

const CPU_QUANT_RANK: Record<ModelQuantization, number> = {
  int8: 0,
  fp32: 1,
  fp16: 2,
};

const GPU_QUANT_RANK: Record<ModelQuantization, number> = {
  fp32: 0,
  fp16: 1,
  int8: 2,
};

const RECOMMENDED_PRIORITY = [
  'nanodet-plus-416',
  'yolo26x',
  'dfine-x',
  'yolov10x',
  'yolo26s',
  'rfdetr-medium',
  'dfine-s',
  'yolo11s',
  'yolo26n',
  'rtdetr-v2-r50vd',
];

function quantOf(m: ModelSpec): ModelQuantization {
  if (m.quantization) return m.quantization;
  if (m.id.includes('int8')) return 'int8';
  if (m.id.includes('fp16')) return 'fp16';
  return 'fp32';
}

function bytesOf(m: ModelSpec): number {
  return m.byteLength ?? m.bytes?.size ?? Number.MAX_SAFE_INTEGER;
}

function cpuMsOf(m: ModelSpec): number {
  return m.cpuLatencyMs ?? Number.MAX_SAFE_INTEGER;
}

function gpuMsOf(m: ModelSpec): number {
  return m.gpuLatencyMs ?? Number.MAX_SAFE_INTEGER;
}

function defaultVariantFor(variants: ModelSpec[], builtinId?: string): ModelSpec {
  if (builtinId) {
    const builtin = variants.find((v) => v.id === builtinId);
    if (builtin) return builtin;
  }
  const webgpu = variants.filter((v) => v.webgpuSupported !== false);
  const pool = webgpu.length ? webgpu : variants;
  return (
    [...pool].sort(
      (a, b) => PRECISION_RANK[quantOf(b)] - PRECISION_RANK[quantOf(a)] || bytesOf(a) - bytesOf(b),
    )[0] ?? variants[0]
  );
}

/** Merge quantization variants of the same logical model while keeping distinct versions separate. */
export function groupCatalogModels(
  catalog: readonly ModelSpec[],
  builtinId?: string,
): ModelGroup[] {
  const byGroup = new Map<string, ModelSpec[]>();
  const order: string[] = [];
  for (const spec of catalog) {
    const key = spec.group ?? spec.id;
    const list = byGroup.get(key);
    if (list) list.push(spec);
    else {
      byGroup.set(key, [spec]);
      order.push(key);
    }
  }
  return order.map((group) => {
    const variants = [...byGroup.get(group)!].sort(
      (a, b) => QUANT_ORDER[quantOf(a)] - QUANT_ORDER[quantOf(b)] || bytesOf(a) - bytesOf(b),
    );
    const rep = defaultVariantFor(variants, builtinId);
    const maxMap = Math.max(...variants.map((v) => v.map50_95 ?? 0));
    return {
      group,
      name: rep.groupName ?? rep.name,
      family: rep.family ?? 'Custom',
      license: rep.license,
      size: rep.size,
      paramsM: rep.paramsM ?? 0,
      gflops: rep.gflops ?? 0,
      map50_95: maxMap,
      variants,
      defaultVariantId: rep.id,
    };
  });
}

/** Pick the best quantization variant inside a model group for the active sort mode. */
export function pickVariantForSort(
  group: ModelGroup,
  mode: ModelSortMode,
  activeId?: string,
  manualVariantId?: string,
): ModelSpec {
  if (manualVariantId) {
    const manual = group.variants.find((v) => v.id === manualVariantId);
    if (manual) return manual;
  }
  if (mode === 'recommended') {
    const active = activeId ? group.variants.find((v) => v.id === activeId) : undefined;
    return (
      active ?? group.variants.find((v) => v.id === group.defaultVariantId) ?? group.variants[0]
    );
  }
  if (mode === 'accuracy') {
    return [...group.variants].sort(
      (a, b) =>
        (b.map50_95 ?? 0) - (a.map50_95 ?? 0) ||
        PRECISION_RANK[quantOf(b)] - PRECISION_RANK[quantOf(a)] ||
        bytesOf(a) - bytesOf(b),
    )[0];
  }
  if (mode === 'size') {
    return [...group.variants].sort(
      (a, b) => bytesOf(a) - bytesOf(b) || (b.map50_95 ?? 0) - (a.map50_95 ?? 0),
    )[0];
  }
  if (mode === 'cpu_fast') {
    return [...group.variants].sort(
      (a, b) =>
        cpuMsOf(a) - cpuMsOf(b) ||
        CPU_QUANT_RANK[quantOf(a)] - CPU_QUANT_RANK[quantOf(b)] ||
        bytesOf(a) - bytesOf(b),
    )[0];
  }
  // gpu_fast: WebGPU-accelerated variants strictly ahead of CPU-fallback variants.
  return [...group.variants].sort((a, b) => {
    const aGpu = a.webgpuSupported !== false ? 0 : 1;
    const bGpu = b.webgpuSupported !== false ? 0 : 1;
    if (aGpu !== bGpu) return aGpu - bGpu;
    if (aGpu === 0) {
      return (
        gpuMsOf(a) - gpuMsOf(b) ||
        GPU_QUANT_RANK[quantOf(a)] - GPU_QUANT_RANK[quantOf(b)] ||
        bytesOf(a) - bytesOf(b)
      );
    }
    return cpuMsOf(a) - cpuMsOf(b) || gpuMsOf(a) - gpuMsOf(b) || bytesOf(a) - bytesOf(b);
  })[0];
}

/** Sort merged model groups by recommended, accuracy, size, CPU speed, or GPU speed. */
export function sortModelGroups(groups: readonly ModelGroup[], mode: ModelSortMode): ModelGroup[] {
  const index = new Map(groups.map((g, i) => [g.group, i]));
  const list = [...groups];
  if (mode === 'recommended') {
    const rank = new Map(RECOMMENDED_PRIORITY.map((id, i) => [id, i]));
    return list.sort((a, b) => {
      const ra = rank.get(a.group) ?? Number.MAX_SAFE_INTEGER;
      const rb = rank.get(b.group) ?? Number.MAX_SAFE_INTEGER;
      return ra - rb || (index.get(a.group) ?? 0) - (index.get(b.group) ?? 0);
    });
  }
  if (mode === 'accuracy') {
    return list.sort((a, b) => {
      const va = pickVariantForSort(a, 'accuracy');
      const vb = pickVariantForSort(b, 'accuracy');
      return (
        b.map50_95 - a.map50_95 ||
        a.gflops - b.gflops ||
        bytesOf(va) - bytesOf(vb) ||
        (index.get(a.group) ?? 0) - (index.get(b.group) ?? 0)
      );
    });
  }
  if (mode === 'size') {
    return list.sort((a, b) => {
      const va = pickVariantForSort(a, 'size');
      const vb = pickVariantForSort(b, 'size');
      return (
        bytesOf(va) - bytesOf(vb) ||
        b.map50_95 - a.map50_95 ||
        a.gflops - b.gflops ||
        (index.get(a.group) ?? 0) - (index.get(b.group) ?? 0)
      );
    });
  }
  if (mode === 'cpu_fast') {
    return list.sort((a, b) => {
      const va = pickVariantForSort(a, 'cpu_fast');
      const vb = pickVariantForSort(b, 'cpu_fast');
      return (
        cpuMsOf(va) - cpuMsOf(vb) ||
        a.gflops - b.gflops ||
        bytesOf(va) - bytesOf(vb) ||
        (index.get(a.group) ?? 0) - (index.get(b.group) ?? 0)
      );
    });
  }
  // gpu_fast: WebGPU-capable models first, sorted by GPU latency & FLOPs; CPU-fallback models follow.
  return list.sort((a, b) => {
    const va = pickVariantForSort(a, 'gpu_fast');
    const vb = pickVariantForSort(b, 'gpu_fast');
    const aGpu = va.webgpuSupported !== false ? 0 : 1;
    const bGpu = vb.webgpuSupported !== false ? 0 : 1;
    if (aGpu !== bGpu) return aGpu - bGpu;
    return (
      gpuMsOf(va) - gpuMsOf(vb) ||
      a.gflops - b.gflops ||
      b.map50_95 - a.map50_95 ||
      (index.get(a.group) ?? 0) - (index.get(b.group) ?? 0)
    );
  });
}
