import {difference, luminance, roiBounds, measurement} from './measure.ts';
import type {RoiIlluminationStats} from './lowlight.ts';
import {measureAdapterScores, validBenchmarkScore} from './adapter-benchmarks.ts';
import {buildRuntimeTransition} from '../../logging/warnings.ts';
import type {
  GpuAdapterOption,
  GpuAdapterRequest,
  GpuDiagnostic,
  GpuEnvironmentReport,
  GpuPowerTier,
  GpuSelection,
  Region,
  RuntimeTransition,
} from '../../contracts/types';

export {clearAdapterBenchmarkCache} from './adapter-benchmarks.ts';

/** The shader uses the same 8-bit integer arithmetic and inclusive threshold as the CPU. */
const source = `struct Settings { count:u32, threshold:u32, darkAdaptive:u32, pad:u32 }
@group(0) @binding(0) var<storage,read> previous:array<u32>;
@group(0) @binding(1) var<storage,read> current:array<u32>;
@group(0) @binding(2) var<storage,read_write> result:array<u32>;
@group(0) @binding(3) var<uniform> config:Settings;
fn gray(v:u32)->i32{return i32((77u*(v&255u)+150u*((v>>8u)&255u)+29u*((v>>16u)&255u))>>8u);}
@compute @workgroup_size(128) fn main(@builtin(global_invocation_id) id:vec3<u32>){
 let i=id.x;
 if(i<config.count){
  let ga=gray(current[i]);
  let gb=gray(previous[i]);
  var eff=i32(config.threshold);
  if(config.darkAdaptive!=0u){
   let mn=min(ga,gb);
   if(mn<72){eff=max(6,(eff*5+4)>>3u);}
   else if(mn<112){eff=max(7,(eff*6+4)>>3u);}
  }
  result[i]=select(0u,1u,abs(ga-gb)>=eff);
 }
}`;

/**
 * GPU-resident VideoFrame pre-screen shader: samples hardware-decoded VideoFrame directly
 * via importExternalTexture, updates VRAM-resident previous & running background buffers,
 * and accumulates per-ROI motion/dark-foreground/illumination stats into a 320-byte buffer.
 */
const streamScreenWgsl = `
struct RoiSpec {
  x: u32, y: u32, w: u32, h: u32,
  threshold: u32, darkAdaptive: u32, pad0: u32, pad1: u32
}
struct StreamUniform {
  width: u32,
  height: u32,
  roiCount: u32,
  hasPrev: u32,
  rois: array<RoiSpec, 5>,
}
@group(0) @binding(0) var extTex: texture_external;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var<storage, read> prevLuma: array<u32>;
@group(0) @binding(3) var<storage, read_write> curLuma: array<u32>;
@group(0) @binding(4) var<storage, read_write> bgLuma: array<f32>;
@group(0) @binding(5) var<storage, read_write> stats: array<atomic<u32>>;
@group(0) @binding(6) var<uniform> uni: StreamUniform;

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let x = gid.x;
  let y = gid.y;
  if (x >= uni.width || y >= uni.height) { return; }
  let uv = vec2<f32>((f32(x) + 0.5) / f32(uni.width), (f32(y) + 0.5) / f32(uni.height));
  let rgba = textureSampleBaseClampToEdge(extTex, samp, uv);
  let r = u32(clamp(round(rgba.r * 255.0), 0.0, 255.0));
  let g = u32(clamp(round(rgba.g * 255.0), 0.0, 255.0));
  let b = u32(clamp(round(rgba.b * 255.0), 0.0, 255.0));
  let luma = (77u * r + 150u * g + 29u * b) >> 8u;
  let idx = y * uni.width + x;
  let prev = prevLuma[idx];
  let bg = bgLuma[idx];
  curLuma[idx] = luma;
  let nextBg = select(f32(luma), bg * 0.95 + f32(luma) * 0.05, uni.hasPrev != 0u);
  bgLuma[idx] = nextBg;

  let mx = max(r, max(g, b));
  let mn = min(r, min(g, b));
  let sat = select(0.0, f32(mx - mn) / f32(mx), mx > 0u);
  let isWhiteBright = (luma >= 155u) && (sat <= 0.48) && (g >= 135u);
  let isDarkFg = (uni.hasPrev != 0u) && (luma < 72u) && ((bg - f32(luma)) >= 14.0);

  for (var k: u32 = 0u; k < uni.roiCount; k = k + 1u) {
    let roi = uni.rois[k];
    if (x < roi.x || x >= roi.x + roi.w || y < roi.y || y >= roi.y + roi.h) { continue; }
    let base = k * 16u;
    if (uni.hasPrev != 0u) {
      var eff = i32(roi.threshold);
      if (roi.darkAdaptive != 0u) {
        let minL = min(i32(luma), i32(prev));
        if (minL < 72) { eff = max(6, (eff * 5 + 4) >> 3u); }
        else if (minL < 112) { eff = max(7, (eff * 6 + 4) >> 3u); }
      }
      if (abs(i32(luma) - i32(prev)) >= eff) {
        atomicAdd(&stats[base + 0u], 1u);
      }
      if (isDarkFg) {
        atomicAdd(&stats[base + 1u], 1u);
      }
    }
    atomicAdd(&stats[base + 2u], luma);
    if (luma < 55u) { atomicAdd(&stats[base + 3u], 1u); }
    if (luma > 215u) { atomicAdd(&stats[base + 4u], 1u); }
    if (isWhiteBright) { atomicAdd(&stats[base + 5u], 1u); }
    atomicAdd(&stats[base + 6u], u32(round(sat * 1000.0)));
    let lx = x - roi.x;
    let ly = y - roi.y;
    let q = select(0u, 2u, ly >= (roi.h >> 1u)) + select(0u, 1u, lx >= (roi.w >> 1u));
    atomicAdd(&stats[base + 7u + q], luma);
  }
}`;

export interface GpuScreenRoiResult {
  changed: number;
  rawMotionRatio: number;
  darkFgRatio: number;
  active: boolean;
  stats: RoiIlluminationStats;
}

const SOFTWARE_ADAPTER_RE =
  /swiftshader|llvmpipe|lavapipe|softpipe|mesa offscreen|microsoft basic render|software/i;

export function sanitizeDiagnosticDetail(error: unknown): string | undefined {
  if (error == null) return undefined;
  const raw = error instanceof Error ? error.message : String(error);
  const cleaned = raw
    .replace(/(?:file:\/\/\/|[A-Za-z]:\\|\/(?:home|Users|tmp|var|usr|opt)\/)[^\s'")]+/g, '[local]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > 140 ? cleaned.slice(0, 137) + '...' : cleaned;
}

export function isFallbackAdapter(a: any): boolean {
  return !!(
    a?.info?.isFallbackAdapter ||
    a?.isFallbackAdapter ||
    SOFTWARE_ADAPTER_RE.test(
      [a?.info?.vendor, a?.info?.architecture, a?.info?.description].filter(Boolean).join(' '),
    )
  );
}

export function adapterSummary(a: any): {
  adapter?: string;
  vendor?: string;
  architecture?: string;
} {
  const vendor = typeof a?.info?.vendor === 'string' ? a.info.vendor.trim() : '';
  const architecture = typeof a?.info?.architecture === 'string' ? a.info.architecture.trim() : '';
  const description = typeof a?.info?.description === 'string' ? a.info.description.trim() : '';
  const label = [vendor, architecture].filter(Boolean).join(' / ') || description || undefined;
  return {
    ...(label ? {adapter: label} : {}),
    ...(vendor ? {vendor} : {}),
    ...(architecture ? {architecture} : {}),
  };
}

export function adapterLabel(a: any) {
  return isFallbackAdapter(a) ? 'WebGPU（软件适配器）' : 'WebGPU';
}

export function probeWebGLCue(): {webglRenderer?: string; webglHardware?: boolean} {
  let gl: any = null;
  try {
    const canvas: any =
      typeof OffscreenCanvas !== 'undefined'
        ? new OffscreenCanvas(1, 1)
        : typeof document !== 'undefined'
          ? Object.assign(document.createElement('canvas'), {width: 1, height: 1})
          : null;
    if (!canvas || typeof canvas.getContext !== 'function') return {};
    const attrs = {failIfMajorPerformanceCaveat: false};
    gl = canvas.getContext('webgl2', attrs) || canvas.getContext('webgl', attrs);
    if (!gl) return {};
    const dbg = gl.getExtension?.('WEBGL_debug_renderer_info');
    const raw = String(
      (dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) ?? '',
    )
      .replace(/\s+/g, ' ')
      .trim();
    if (!raw) return {};
    const webglRenderer = raw.length > 120 ? raw.slice(0, 117) + '...' : raw;
    return {webglRenderer, webglHardware: !SOFTWARE_ADAPTER_RE.test(webglRenderer)};
  } catch {
    return {};
  } finally {
    try {
      gl?.getExtension?.('WEBGL_lose_context')?.loseContext?.();
    } catch {
      /* Context already lost. */
    }
  }
}

const BENCHMARK_WGSL = `
@group(0) @binding(0) var<storage, read_write> out: array<f32>;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let i = id.x;
  if (i >= arrayLength(&out)) { return; }
  var a: f32 = f32(i & 255u) * 0.00390625 + 1.0;
  var b: f32 = 1.000123;
  var c: f32 = 0.999877;
  for (var k: u32 = 0u; k < 512u; k = k + 1u) {
    a = a * b + c;
    b = b * c + 0.00001;
  }
  out[i] = a;
}`;

const BENCHMARK_COUNT = 65536;

const TIER_WEIGHT: Record<GpuPowerTier, number> = {
  'high-performance': 3,
  default: 2,
  'low-power': 1,
};

function hasF16Feature(a: any): boolean {
  return typeof a?.features?.has === 'function' && Boolean(a.features.has('shader-f16'));
}

export function adapterFingerprint(a: any, tier: GpuPowerTier = 'default'): string {
  const vendor = typeof a?.info?.vendor === 'string' ? a.info.vendor.trim().toLowerCase() : '';
  const arch =
    typeof a?.info?.architecture === 'string' ? a.info.architecture.trim().toLowerCase() : '';
  const device = typeof a?.info?.device === 'string' ? a.info.device.trim().toLowerCase() : '';
  const desc =
    typeof a?.info?.description === 'string' ? a.info.description.trim().toLowerCase() : '';
  const kind = isFallbackAdapter(a) ? 'sw' : 'hw';
  const named = [vendor, arch, device, desc].filter(Boolean);
  if (named.length) return [...named, kind].join('|');
  const lim = a?.limits;
  const sig = lim
    ? [
        lim.maxBufferSize ?? 0,
        lim.maxStorageBufferBindingSize ?? 0,
        lim.maxComputeWorkgroupStorageSize ?? 0,
        lim.maxComputeInvocationsPerWorkgroup ?? 0,
        hasF16Feature(a) ? 1 : 0,
      ].join(':')
    : tier;
  return `anon|${sig}|${kind}`;
}

export function adapterDisplayLabel(a: any, tier: GpuPowerTier = 'default'): string {
  const summary = adapterSummary(a);
  if (summary.adapter) return summary.adapter;
  if (isFallbackAdapter(a)) return 'Software WebGPU';
  if (tier === 'high-performance') return 'High-Performance GPU';
  if (tier === 'low-power') return 'Low-Power GPU';
  return 'WebGPU Adapter';
}

function vendorHeuristicWeight(vendor?: string, description?: string): number {
  const text = `${vendor ?? ''} ${description ?? ''}`.toLowerCase();
  if (/nvidia|geforce|rtx|quadro|tesla/.test(text)) return 40;
  if (/amd|radeon|ati/.test(text)) return 30;
  if (/apple/.test(text)) return 25;
  if (/intel|arc|uhd|iris/.test(text)) return 15;
  return 10;
}

function heuristicRankValue(
  opt: Pick<GpuAdapterOption, 'software' | 'tier' | 'vendor' | 'description'>,
  a?: any,
): number {
  if (opt.software) return -1000;
  const tierPart = TIER_WEIGHT[opt.tier] * 1000;
  const vendorPart = vendorHeuristicWeight(opt.vendor, opt.description) * 10;
  const inv = Number(a?.limits?.maxComputeInvocationsPerWorkgroup) || 0;
  return tierPart + vendorPart + Math.min(9, inv / 256);
}

// Guard individual browser calls, independent of the number or duration of trials.
// requestDevice may resolve after cancellation, so dispose of its late result too.
export function waitForGpu<T>(
  pending: Promise<T>,
  signal?: AbortSignal,
  late?: (value: T) => void,
  timeoutMs = 5000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = () => {
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    };
    const abort = () => {
      finish();
      reject(new DOMException('GPU probe cancelled', 'AbortError'));
    };
    const timer = setTimeout(() => {
      finish();
      reject(new DOMException('GPU probe timed out', 'TimeoutError'));
    }, timeoutMs);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, {once:true});
    Promise.resolve(pending).then((value) => {
      if (finished) {
        try { late?.(value); } catch {}
        return;
      }
      finish();
      resolve(value);
    }, (error) => { finish(); reject(error); });
  });
}

async function benchmarkAdapter(a: any, signal?: AbortSignal): Promise<number | undefined> {
  const U = (globalThis as any).GPUBufferUsage;
  if (typeof a?.requestDevice !== 'function' || !U?.STORAGE) return undefined;
  let device: any;
  let buf: any;
  let lost = false;
  try {
    device = await waitForGpu<any>(a.requestDevice(), signal, (d) => d.destroy());
    if (
      typeof device?.createBuffer !== 'function' ||
      typeof device?.createShaderModule !== 'function' ||
      typeof device?.createComputePipelineAsync !== 'function' ||
      typeof device?.queue?.onSubmittedWorkDone !== 'function'
    )
      return undefined;
    void device.lost?.then(() => {
      lost = true;
    });
    buf = device.createBuffer({size: BENCHMARK_COUNT * 4, usage: U.STORAGE});
    const mod = device.createShaderModule({code: BENCHMARK_WGSL});
    const pipe = await waitForGpu<any>(device.createComputePipelineAsync({
      layout: 'auto',
      compute: {module: mod, entryPoint: 'main'},
    }), signal);
    const bg = device.createBindGroup({
      layout: pipe.getBindGroupLayout(0),
      entries: [{binding: 0, resource: {buffer: buf}}],
    });
    const runOnce = async () => {
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(BENCHMARK_COUNT / 64);
      pass.end();
      device.queue.submit([enc.finish()]);
      await waitForGpu(device.queue.onSubmittedWorkDone(), signal);
    };
    await runOnce();
    const t0 = performance.now();
    for (let r = 0; r < 3; r++) await runOnce();
    const ms = Math.max(0.05, performance.now() - t0);
    return lost ? undefined : Math.round((1000 / ms) * 100) / 100;
  } catch (error) {
    if ((error as Error).name === 'TimeoutError') throw error;
    return undefined;
  } finally {
    try {
      buf?.destroy();
    } catch {}
    try {
      device?.destroy();
    } catch {}
  }
}

export function compareAdapterOptions(
  a: {opt: GpuAdapterOption; raw?: any},
  b: {opt: GpuAdapterOption; raw?: any},
): number {
  if (a.opt.software !== b.opt.software) return a.opt.software ? 1 : -1;
  const sa = validBenchmarkScore(a.opt.score) ? a.opt.score : 0;
  const sb = validBenchmarkScore(b.opt.score) ? b.opt.score : 0;
  if (sa !== sb) return sb - sa;
  const ha = heuristicRankValue(a.opt, a.raw);
  const hb = heuristicRankValue(b.opt, b.raw);
  if (ha !== hb) return hb - ha;
  return a.opt.id.localeCompare(b.opt.id);
}

export function resolveSelectedAdapters(
  discovered: GpuAdapterOption[],
  selection?: GpuSelection,
): {
  adapters: GpuAdapterOption[];
  candidates: GpuAdapterOption[];
  fallbackUsed: boolean;
  missingIds: string[];
} {
  const physical = discovered.filter((a) => !a.software);
  const pool = physical.length ? physical : discovered;
  if (!pool.length || !selection || selection === 'all')
    return {adapters: pool.slice(), candidates: pool, fallbackUsed: false, missingIds: []};
  if (selection === 'strongest')
    return {adapters: [pool[0]], candidates: pool, fallbackUsed: false, missingIds: []};
  const wanted = new Set(selection);
  const matched = pool.filter((a) => wanted.has(a.id));
  const missingIds = selection.filter((id) => !pool.some((a) => a.id === id));
  if (matched.length)
    return {adapters: matched, candidates: matched, fallbackUsed: false, missingIds};
  return {adapters: [pool[0]], candidates: pool, fallbackUsed: true, missingIds};
}

function benchmarkEnvironment(entries: {opt: GpuAdapterOption; raw: any}[]) {
  const nav = globalThis.navigator;
  const ua = nav?.userAgent ?? '';
  const major = /(?:Edg|Firefox|Chrome|Chromium|Version)\/(\d+)/g;
  const adapters = entries.map(({opt, raw}) => {
    const limits = raw.limits;
    return JSON.stringify([
      opt.id,
      opt.requestOptions.featureLevel,
      Array.from(raw.features ?? []).sort(),
      limits?.maxBufferSize,
      limits?.maxStorageBufferBindingSize,
      limits?.maxComputeWorkgroupStorageSize,
      limits?.maxComputeInvocationsPerWorkgroup,
    ]);
  });
  return JSON.stringify([
    nav?.platform ?? '',
    detectBrowserHint(ua),
    ua.match(major),
    adapters.sort(),
  ]);
}

export async function discoverAdapters(
  options: {benchmark?: boolean; refresh?: boolean; signal?: AbortSignal} = {},
): Promise<{
  adapters: GpuAdapterOption[];
  raw: Map<string, any>;
  diagnostic: GpuDiagnostic;
}> {
  if (globalThis.isSecureContext === false) {
    return {adapters: [], raw: new Map(), diagnostic: {code: 'insecure_context'}};
  }
  const gpu = (globalThis as any).navigator?.gpu;
  if (!gpu || typeof gpu.requestAdapter !== 'function') {
    return {
      adapters: [],
      raw: new Map(),
      diagnostic: {code: 'api_unsupported', ...probeWebGLCue()},
    };
  }
  const found = new Map<string, {opt: GpuAdapterOption; raw: any}>();
  const signal = options.signal;
  let timedOut = false;
  let lastError: unknown;
  const tryProbe = async (
    req: GpuAdapterRequest | undefined,
    tier: GpuPowerTier,
  ): Promise<boolean> => {
    try {
      signal?.throwIfAborted();
      if (timedOut) return false;
      const a = await waitForGpu<any>(
        req && Object.keys(req).length ? gpu.requestAdapter(req) : gpu.requestAdapter(), signal);
      if (!a) return false;
      const software = isFallbackAdapter(a);
      const id = adapterFingerprint(a, tier);
      const summary = adapterSummary(a);
      const device = typeof a?.info?.device === 'string' ? a.info.device.trim() : '';
      const description = typeof a?.info?.description === 'string' ? a.info.description.trim() : '';
      const existing = found.get(id);
      if (!existing || TIER_WEIGHT[tier] > TIER_WEIGHT[existing.opt.tier]) {
        found.set(id, {
          raw: a,
          opt: {
            id,
            label: adapterDisplayLabel(a, tier),
            ...(summary.vendor ? {vendor: summary.vendor} : {}),
            ...(summary.architecture ? {architecture: summary.architecture} : {}),
            ...(device ? {device} : {}),
            ...(description ? {description} : {}),
            software,
            requestOptions: req ? {...req} : {},
            tier,
            hasF16: hasF16Feature(a),
            rank: 0,
          },
        });
      }
      return !software;
    } catch (e) {
      signal?.throwIfAborted();
      if ((e as Error).name === 'TimeoutError') timedOut = true;
      lastError = e;
      return false;
    }
  };

  const hpPhys = await tryProbe({powerPreference: 'high-performance'}, 'high-performance');
  const lpPhys = await tryProbe({powerPreference: 'low-power'}, 'low-power');
  if (!hpPhys && !lpPhys) {
    await tryProbe(undefined, 'default');
  }
  if (!hpPhys) {
    await tryProbe(
      {featureLevel: 'compatibility', powerPreference: 'high-performance'},
      'high-performance',
    );
  }
  if (!lpPhys) {
    await tryProbe({featureLevel: 'compatibility', powerPreference: 'low-power'}, 'low-power');
  }
  if (!found.size) {
    await tryProbe({featureLevel: 'compatibility'}, 'default');
  }

  const timeoutResult = {
    adapters: [], raw: new Map(), diagnostic: {code:'init_failed' as const, detail:'gpu_probe_timeout'},
  };
  if (!found.size) {
    if (timedOut) return timeoutResult;
    const detail = sanitizeDiagnosticDetail(lastError);
    return {
      adapters: [],
      raw: new Map(),
      diagnostic: {
        code: 'no_adapter',
        ...probeWebGLCue(),
        ...(detail ? {detail} : {}),
      },
    };
  }

  let entries = [...found.values()];
  const physical = entries.filter((e) => !e.opt.software);
  if (physical.length) entries = physical;

  if (options.benchmark !== false && physical.length > 1) {
    const stalled = new Set<string>();
    const scores = await measureAdapterScores(
      benchmarkEnvironment(entries),
      entries.map(({opt}) => opt.id),
      async (id) => {
        try {
          return await benchmarkAdapter(found.get(id)!.raw, signal);
        } catch {
          stalled.add(id);
          return undefined;
        }
      },
      options.refresh,
      signal,
    );
    signal?.throwIfAborted();
    entries = entries.filter(({opt}) => !stalled.has(opt.id));
    if (!entries.length) return timeoutResult;
    timedOut ||= stalled.size > 0;
    for (const entry of entries) {
      const score = scores.get(entry.opt.id);
      if (score !== undefined) entry.opt.score = score;
    }
  }

  entries.sort(compareAdapterOptions);
  const raw = new Map<string, any>();
  const adapters = entries.map((entry, idx) => {
    const opt: GpuAdapterOption = {...entry.opt, rank: idx};
    raw.set(opt.id, entry.raw);
    return opt;
  });
  const primary = adapters[0];
  const primaryRaw = raw.get(primary.id);
  const diagnostic: GpuDiagnostic = {
    code: primary.software ? 'software_adapter' : 'ready',
    ...(timedOut ? {detail: 'gpu_probe_timeout'} : {}),
    ...adapterSummary(primaryRaw),
  };
  return {adapters, raw, diagnostic};
}

export function physicalAdapter(a: any) {
  return Boolean(
    a && !isFallbackAdapter(a) && (a.info?.vendor || a.info?.architecture || a.info?.description),
  );
}
export async function probeAdapter(
  preferPhysical = false,
  target?: GpuAdapterOption,
): Promise<{adapter: any | null; diagnostic: GpuDiagnostic}> {
  if (globalThis.isSecureContext === false) {
    return {adapter: null, diagnostic: {code: 'insecure_context'}};
  }
  const gpu = (globalThis as any).navigator?.gpu;
  if (!gpu || typeof gpu.requestAdapter !== 'function') {
    return {adapter: null, diagnostic: {code: 'api_unsupported', ...probeWebGLCue()}};
  }
  if (target) {
    const candidates: Array<{req: GpuAdapterRequest | undefined; tier: GpuPowerTier}> = [
      {req: target.requestOptions, tier: target.tier},
      {req: {powerPreference: 'high-performance'}, tier: 'high-performance'},
      {req: {powerPreference: 'low-power'}, tier: 'low-power'},
      {req: undefined, tier: 'default'},
      {
        req: {
          featureLevel: 'compatibility',
          powerPreference: target.requestOptions.powerPreference,
        },
        tier: target.tier,
      },
      {req: {featureLevel: 'compatibility'}, tier: 'default'},
    ];
    let lastError: unknown;
    for (const c of candidates) {
      try {
        const req = c.req && Object.keys(c.req).length ? c.req : undefined;
        const a = req ? await gpu.requestAdapter(req) : await gpu.requestAdapter();
        if (!a) continue;
        const diag: GpuDiagnostic = {
          code: isFallbackAdapter(a) ? 'software_adapter' : 'ready',
          ...adapterSummary(a),
        };
        if (adapterFingerprint(a, c.tier) === target.id) {
          return {adapter: a, diagnostic: diag};
        }
      } catch (e) {
        lastError = e;
      }
    }
    const detail = sanitizeDiagnosticDetail(lastError);
    return {
      adapter: null,
      diagnostic: {
        code: 'no_adapter',
        ...probeWebGLCue(),
        ...(detail ? {detail} : {}),
      },
    };
  }
  const attempts: Array<Record<string, unknown> | undefined> = [
    {powerPreference: 'high-performance'},
    undefined,
    {featureLevel: 'compatibility'},
  ];
  let fallback: {adapter: any; diagnostic: GpuDiagnostic} | undefined;
  let lastError: unknown;
  for (const options of attempts) {
    try {
      const a = options ? await gpu.requestAdapter(options) : await gpu.requestAdapter();
      if (a) {
        const result = {
          adapter: a,
          diagnostic: {
            code: isFallbackAdapter(a) ? ('software_adapter' as const) : ('ready' as const),
            ...adapterSummary(a),
          },
        };
        if (!preferPhysical || physicalAdapter(a)) return result;
        fallback ??= result;
      }
    } catch (e) {
      lastError = e;
    }
  }
  if (fallback) return fallback;
  const detail = sanitizeDiagnosticDetail(lastError);
  return {
    adapter: null,
    diagnostic: {
      code: 'no_adapter',
      ...probeWebGLCue(),
      ...(detail ? {detail} : {}),
    },
  };
}

export async function adapter() {
  return (await probeAdapter()).adapter;
}

export function detectBrowserHint(ua: string): GpuEnvironmentReport['browserHint'] {
  if (/Edg\//i.test(ua)) return 'edge';
  if (/Firefox\//i.test(ua)) return 'firefox';
  if (/Chrome\/|Chromium\//i.test(ua)) return 'chromium';
  if (/Safari\//i.test(ua) && !/Chrome\/|Chromium\//i.test(ua)) return 'safari';
  return 'other';
}

export async function probeGpuEnvironment(refresh = false, signal?: AbortSignal): Promise<GpuEnvironmentReport> {
  const discovered = await discoverAdapters({refresh, signal});
  signal?.throwIfAborted();
  let webcodecsHwDecode: GpuEnvironmentReport['webcodecsHwDecode'] = 'unsupported';
  try {
    const Decoder = (globalThis as any).VideoDecoder;
    if (Decoder && typeof Decoder.isConfigSupported === 'function') {
      const base = {
        codec: 'avc1.4d4028',
        codedWidth: 1920,
        codedHeight: 1080,
        optimizeForLatency: true,
      };
      const hw = await waitForGpu<any>(Decoder.isConfigSupported({
        ...base,
        hardwareAcceleration: 'prefer-hardware',
      }), signal);
      if (hw?.supported) webcodecsHwDecode = 'supported';
      else {
        const sw = await waitForGpu<any>(Decoder.isConfigSupported(base), signal);
        webcodecsHwDecode = sw?.supported ? 'software_only' : 'unsupported';
      }
    }
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as Error).name === 'TimeoutError') throw error;
    webcodecsHwDecode = 'unsupported';
  }
  const ua = String((globalThis as any).navigator?.userAgent ?? '');
  const platform = String((globalThis as any).navigator?.platform ?? '');
  const isLinux = /linux/i.test(ua + ' ' + platform) && !/android/i.test(ua);
  const isWindows = /\bwindows\b/i.test(ua) || /^win/i.test(platform);
  return {
    webgpu: discovered.diagnostic,
    adapters: discovered.adapters,
    webcodecsHwDecode,
    isLinux,
    isWindows,
    browserHint: detectBrowserHint(ua),
    checkedAt: Date.now(),
  };
}

export class MotionComputer {
  private gpu: any;
  private streamGpu: any;
  private streamDisabled = false;
  private streamHasPrev = false;
  private streamFlip = 0;
  private lost = false;
  private cachedFrame?: Uint8ClampedArray;
  private cachedLuma?: Uint8Array;
  private vramUsed = 0;
  private vramPeak = 0;
  private gpuBusyMs = 0;
  private cpuBusyMs = 0;
  private gpuSubmits = 0;
  backend = 'CPU';
  diagnostic: GpuDiagnostic = {code: 'disabled_by_user'};
  private transitions: RuntimeTransition[] = [];
  private width: number;
  private height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
  consumeTransitions(): RuntimeTransition[] | undefined {
    if (!this.transitions.length) return undefined;
    return this.transitions.splice(0, this.transitions.length);
  }
  async initialize(enable: boolean, preReason?: GpuDiagnostic, target?: GpuAdapterOption, standardMotion=true) {
    if (!enable) {
      this.diagnostic = preReason ?? {code: 'disabled_by_user'};
      return;
    }
    const t0 = performance.now();
    let device: any;
    try {
      const probed = await waitForGpu(probeAdapter(false, target));
      const a = probed.adapter;
      if (!a) {
        this.diagnostic = probed.diagnostic;
        this.transitions.push(
          buildRuntimeTransition({
            domain: 'motion',
            kind: 'gpu_to_cpu',
            phase: 'init',
            fromRuntime: 'WebGPU',
            toRuntime: 'CPU',
            fromDevice: 'gpu',
            toDevice: 'cpu',
            reasonCode: probed.diagnostic.code,
            reasonDetail: probed.diagnostic.detail,
            durationMs: performance.now() - t0,
          }),
        );
        return;
      }
      const timing = !standardMotion && a.features?.has('timestamp-query');
      device = await waitForGpu<any>(a.requestDevice(timing ? {requiredFeatures: ['timestamp-query']} : {}), undefined, d => d.destroy());
      if(standardMotion){
      const U = (globalThis as any).GPUBufferUsage;
      const n = this.width * this.height,
        size = n * 4;
      const buffer = (usage: number, length = size) => device.createBuffer({size: length, usage});
      const buffers = [
        buffer(U.STORAGE | U.COPY_DST),
        buffer(U.STORAGE | U.COPY_DST),
        buffer(U.STORAGE | U.COPY_SRC),
        buffer(U.UNIFORM | U.COPY_DST, 16),
        buffer(U.COPY_DST | U.MAP_READ),
      ];
      const pipeline = await device.createComputePipelineAsync({
        layout: 'auto',
        compute: {module: device.createShaderModule({code: source}), entryPoint: 'main'},
      });
      const group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: buffers.slice(0, 4).map((b, binding) => ({binding, resource: {buffer: b}})),
      });
      this.gpu = {device, buffers, pipeline, group, size, n};
      this.vramUsed = size * 4 + 16;
      this.vramPeak = Math.max(this.vramPeak, this.vramUsed);
      } else {this.gpu={device,buffers:[]};}
      this.backend = adapterLabel(a);
      this.diagnostic = probed.diagnostic;
      if (isFallbackAdapter(a)) {
        this.transitions.push(
          buildRuntimeTransition({
            domain: 'motion',
            kind: 'software_gpu',
            phase: 'init',
            fromRuntime: 'WebGPU (Hardware)',
            toRuntime: this.backend,
            fromDevice: 'gpu',
            toDevice: 'cpu',
            reasonCode: 'software_adapter',
            adapter: probed.diagnostic.adapter,
            durationMs: performance.now() - t0,
          }),
        );
      }
      void device.lost.then((info: any) => {
        this.lost = true;
        const detail = sanitizeDiagnosticDetail(info?.message);
        this.diagnostic = {code: 'device_lost', ...(detail ? {detail} : {})};
      });
    } catch (e) {
      device?.destroy();
      this.vramUsed = 0;
      this.backend = 'CPU';
      const detail = sanitizeDiagnosticDetail(e);
      this.diagnostic = {code: 'init_failed', ...(detail ? {detail} : {})};
      this.transitions.push(
        buildRuntimeTransition({
          domain: 'motion',
          kind: 'gpu_to_cpu',
          phase: 'init',
          fromRuntime: 'WebGPU',
          toRuntime: 'CPU',
          fromDevice: 'gpu',
          toDevice: 'cpu',
          reasonCode: 'init_failed',
          reasonDetail: detail,
          durationMs: performance.now() - t0,
        }),
      );
    }
  }
  get analysisDevice() { return this.lost || this.diagnostic.code !== 'ready' ? undefined : this.gpu?.device; }
  resetStream() {
    this.streamHasPrev = false;
    this.streamFlip = 0;
  }

  /**
   * All-GPU quiet-frame pre-screen: ingests a VideoFrame via zero-copy importExternalTexture,
   * maintains previous & running-background buffers in VRAM, and reads back only 320 bytes
   * of per-ROI motion/illumination statistics (zero full-frame CPU readback on quiet frames).
   */
  async screenVideoFrame(
    frame: VideoFrame,
    rois: Region[],
    configs: {sensitivity: number; darkAdaptive: boolean; minRatioScale: number}[],
    warmupOnly = false,
  ): Promise<GpuScreenRoiResult[] | null> {
    if (this.streamDisabled || !this.gpu || this.lost || !rois.length || rois.length > 5) {
      return null;
    }
    const {device, n} = this.gpu;
    if (typeof device?.importExternalTexture !== 'function') {
      this.streamDisabled = true;
      return null;
    }
    const U = (globalThis as any).GPUBufferUsage;
    const t0 = performance.now();
    try {
      if (!this.streamGpu) {
        const lumaBytes = n * 4;
        const statsBytes = 5 * 16 * 4; // 320 bytes total
        const uniformBytes = 16 + 5 * 32; // 176 bytes
        const pipeline = await device.createComputePipelineAsync({
          layout: 'auto',
          compute: {
            module: device.createShaderModule({code: streamScreenWgsl}),
            entryPoint: 'main',
          },
        });
        const sampler = device.createSampler({magFilter: 'linear', minFilter: 'linear'});
        const lumaA = device.createBuffer({size: lumaBytes, usage: U.STORAGE});
        const lumaB = device.createBuffer({size: lumaBytes, usage: U.STORAGE});
        const bgLuma = device.createBuffer({size: lumaBytes, usage: U.STORAGE});
        const statsBuf = device.createBuffer({
          size: statsBytes,
          usage: U.STORAGE | U.COPY_SRC | U.COPY_DST,
        });
        const zeroStats = new Uint32Array(5 * 16);
        const staging = device.createBuffer({
          size: statsBytes,
          usage: U.COPY_DST | U.MAP_READ,
        });
        const uniformBuf = device.createBuffer({
          size: uniformBytes,
          usage: U.UNIFORM | U.COPY_DST,
        });
        this.streamGpu = {
          pipeline,
          sampler,
          lumaA,
          lumaB,
          bgLuma,
          statsBuf,
          zeroStats,
          staging,
          uniformBuf,
          statsBytes,
          vramExtra: lumaBytes * 3 + statsBytes * 2 + uniformBytes,
        };
        this.vramUsed += this.streamGpu.vramExtra;
        this.vramPeak = Math.max(this.vramPeak, this.vramUsed);
      }

      const sg = this.streamGpu;
      const extTex = device.importExternalTexture({source: frame});
      const uniData = new Uint32Array(4 + 5 * 8);
      uniData[0] = this.width;
      uniData[1] = this.height;
      uniData[2] = rois.length;
      uniData[3] = this.streamHasPrev ? 1 : 0;
      const roiRects = rois.map((r, idx) => {
        const b = roiBounds(this.width, this.height, r);
        const cfg = configs[idx] ?? {sensitivity: 55, darkAdaptive: false, minRatioScale: 1};
        const off = 4 + idx * 8;
        uniData[off] = b.x;
        uniData[off + 1] = b.y;
        uniData[off + 2] = b.w;
        uniData[off + 3] = b.h;
        uniData[off + 4] = Math.round(48 - 0.4 * cfg.sensitivity);
        uniData[off + 5] = cfg.darkAdaptive ? 1 : 0;
        return {b, cfg};
      });

      device.queue.writeBuffer(sg.uniformBuf, 0, uniData);
      device.queue.writeBuffer(sg.statsBuf, 0, sg.zeroStats);

      const prevBuf = this.streamFlip === 0 ? sg.lumaA : sg.lumaB;
      const curBuf = this.streamFlip === 0 ? sg.lumaB : sg.lumaA;
      const bg = device.createBindGroup({
        layout: sg.pipeline.getBindGroupLayout(0),
        entries: [
          {binding: 0, resource: extTex},
          {binding: 1, resource: sg.sampler},
          {binding: 2, resource: {buffer: prevBuf}},
          {binding: 3, resource: {buffer: curBuf}},
          {binding: 4, resource: {buffer: sg.bgLuma}},
          {binding: 5, resource: {buffer: sg.statsBuf}},
          {binding: 6, resource: {buffer: sg.uniformBuf}},
        ],
      });

      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(sg.pipeline);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(Math.ceil(this.width / 16), Math.ceil(this.height / 16));
      pass.end();
      if (!warmupOnly) {
        encoder.copyBufferToBuffer(sg.statsBuf, 0, sg.staging, 0, sg.statsBytes);
      }
      device.queue.submit([encoder.finish()]);
      this.gpuSubmits++;
      this.streamFlip ^= 1;
      const hadPrev = this.streamHasPrev;
      this.streamHasPrev = true;

      if (warmupOnly) {
        this.gpuBusyMs += performance.now() - t0;
        return [];
      }

      await sg.staging.mapAsync((globalThis as any).GPUMapMode.READ);
      this.gpuBusyMs += performance.now() - t0;
      const tRead = performance.now();
      try {
        const raw = new Uint32Array(sg.staging.getMappedRange());
        const out: GpuScreenRoiResult[] = roiRects.map(({b, cfg}, idx) => {
          const base = idx * 16;
          const area = Math.max(1, b.w * b.h);
          const changed = hadPrev ? raw[base] : 0;
          const darkFg = hadPrev ? raw[base + 1] : 0;
          const sumL = raw[base + 2];
          const darkCnt = raw[base + 3];
          const brightCnt = raw[base + 4];
          const whiteBrightCnt = raw[base + 5];
          const satSum = raw[base + 6] / 1000;
          const midX = b.w >> 1;
          const midY = b.h >> 1;
          const qCnt = [
            Math.max(1, midX * midY),
            Math.max(1, (b.w - midX) * midY),
            Math.max(1, midX * (b.h - midY)),
            Math.max(1, (b.w - midX) * (b.h - midY)),
          ];
          const meanLuma = sumL / area;
          const darkRatio = darkCnt / area;
          const rawMotionRatio = changed / area;
          const darkFgRatio = darkFg / area;
          const minRatio = Math.max(
            0.002,
            (0.08 - 0.00075 * cfg.sensitivity) * (cfg.minRatioScale ?? 1),
          );
          const active = hadPrev && changed >= Math.max(1, Math.ceil(area * minRatio));
          const p25Est = Math.max(0, Math.min(255, Math.round(meanLuma * (1 - darkRatio * 0.65))));
          return {
            changed,
            rawMotionRatio,
            darkFgRatio,
            active,
            stats: {
              meanLuma,
              p25Luma: p25Est,
              darkRatio,
              brightRatio: brightCnt / area,
              whiteBrightRatio: whiteBrightCnt / area,
              meanSat: satSum / area,
              quadLuma: [
                raw[base + 7] / qCnt[0],
                raw[base + 8] / qCnt[1],
                raw[base + 9] / qCnt[2],
                raw[base + 10] / qCnt[3],
              ],
            },
          };
        });
        this.cpuBusyMs += performance.now() - tRead;
        return out;
      } finally {
        sg.staging.unmap();
      }
    } catch {
      this.streamDisabled = true;
      this.destroyStreamGpu();
      return null;
    }
  }

  private destroyStreamGpu() {
    if (!this.streamGpu) return;
    const sg = this.streamGpu;
    this.streamGpu = undefined;
    this.vramUsed = Math.max(0, this.vramUsed - (sg.vramExtra ?? 0));
    try {
      sg.lumaA?.destroy();
      sg.lumaB?.destroy();
      sg.bgLuma?.destroy();
      sg.statsBuf?.destroy();
      sg.staging?.destroy();
      sg.uniformBuf?.destroy();
    } catch {
      /* Device may already be destroyed. */
    }
  }

  async compare(
    a: Uint8ClampedArray,
    b: Uint8ClampedArray,
    regions: Region[],
    sensitivity: number,
    options?: {
      darkAdaptive?: boolean;
      minRatioScale?: number;
      perRegion?: {sensitivity: number; darkAdaptive: boolean; minRatioScale: number}[];
    },
  ) {
    const defaultDark = Boolean(options?.darkAdaptive);
    const defaultScale = options?.minRatioScale ?? 1;
    const configs = regions.map(
      (_, i) =>
        options?.perRegion?.[i] ?? {
          sensitivity,
          darkAdaptive: defaultDark,
          minRatioScale: defaultScale,
        },
    );
    if (this.gpu && this.lost) {
      const tFall = performance.now();
      const prevBackend = this.backend;
      const lostDiag = this.diagnostic;
      this.close();
      this.diagnostic = lostDiag;
      this.transitions.push(
        buildRuntimeTransition({
          domain: 'motion',
          kind: 'gpu_to_cpu',
          phase: 'runtime',
          fromRuntime: prevBackend,
          toRuntime: 'CPU',
          fromDevice: 'gpu',
          toDevice: 'cpu',
          reasonCode: 'device_lost',
          reasonDetail: lostDiag.detail,
          durationMs: performance.now() - tFall,
        }),
      );
    }
    if (this.gpu && !this.lost) {
      const t0 = performance.now();
      try {
        const {device, buffers, pipeline, group, n, size} = this.gpu;
        device.queue.writeBuffer(buffers[0], 0, a);
        device.queue.writeBuffer(buffers[1], 0, b);
        // Group regions sharing the same (threshold, darkAdaptive) config to minimize GPU dispatches.
        const groups = new Map<
          string,
          {threshold: number; darkAdaptive: boolean; indices: number[]}
        >();
        for (let i = 0; i < regions.length; i++) {
          const cfg = configs[i];
          const threshold = Math.round(48 - 0.4 * cfg.sensitivity);
          const key = `${threshold}:${cfg.darkAdaptive ? 1 : 0}`;
          let g = groups.get(key);
          if (!g) {
            g = {threshold, darkAdaptive: cfg.darkAdaptive, indices: []};
            groups.set(key, g);
          }
          g.indices.push(i);
        }
        const out = new Array<ReturnType<typeof measurement>>(regions.length);
        for (const g of groups.values()) {
          device.queue.writeBuffer(
            buffers[3],
            0,
            new Uint32Array([n, g.threshold, g.darkAdaptive ? 1 : 0, 0]),
          );
          const encoder = device.createCommandEncoder(),
            pass = encoder.beginComputePass();
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, group);
          pass.dispatchWorkgroups(Math.ceil(n / 128));
          pass.end();
          encoder.copyBufferToBuffer(buffers[2], 0, buffers[4], 0, size);
          device.queue.submit([encoder.finish()]);
          this.gpuSubmits++;
          await buffers[4].mapAsync((globalThis as any).GPUMapMode.READ);
          const tRead = performance.now();
          try {
            const bits = new Uint32Array(buffers[4].getMappedRange());
            for (const idx of g.indices) {
              const r = regions[idx];
              const cfg = configs[idx];
              const {x, y, w, h} = roiBounds(this.width, this.height, r),
                mask = new Uint8Array(w * h);
              let changed = 0;
              for (let j = 0; j < h; j++)
                for (let i = 0; i < w; i++) {
                  const v = bits[(y + j) * this.width + x + i];
                  mask[j * w + i] = v;
                  changed += v;
                }
              out[idx] = measurement(
                mask,
                w,
                h,
                changed,
                cfg.sensitivity,
                cfg.minRatioScale,
              );
            }
            this.cpuBusyMs += performance.now() - tRead;
          } finally {
            buffers[4].unmap();
          }
        }
        this.gpuBusyMs += performance.now() - t0;
        return out;
      } catch (e) {
        const wasLost = this.lost;
        const prevBackend = this.backend;
        const detail = sanitizeDiagnosticDetail(e);
        this.close();
        this.diagnostic = {
          code: wasLost ? 'device_lost' : 'init_failed',
          ...(detail ? {detail} : {}),
        };
        this.transitions.push(
          buildRuntimeTransition({
            domain: 'motion',
            kind: 'gpu_to_cpu',
            phase: 'runtime',
            fromRuntime: prevBackend,
            toRuntime: 'CPU',
            fromDevice: 'gpu',
            toDevice: 'cpu',
            reasonCode: wasLost ? 'device_lost' : 'init_failed',
            reasonDetail: detail,
            durationMs: performance.now() - t0,
          }),
        );
      }
    }
    const tCpu = performance.now();
    this.backend = 'CPU';
    const prev = this.cachedFrame === a && this.cachedLuma ? this.cachedLuma : luminance(a),
      now = luminance(b);
    this.cachedFrame = b;
    this.cachedLuma = now;
    const out = regions.map((r, i) =>
      difference(
        now,
        prev,
        this.width,
        this.height,
        r,
        configs[i].sensitivity,
        configs[i].darkAdaptive,
        configs[i].minRatioScale,
      ),
    );
    this.cpuBusyMs += performance.now() - tCpu;
    return out;
  }
  consumeMetrics() {
    const out = {
      vramBytes: this.vramUsed,
      peakVramBytes: this.vramPeak,
      cpuBusyMs: this.cpuBusyMs,
      gpuBusyMs: this.gpuBusyMs,
      gpuSubmits: this.gpuSubmits,
    };
    this.cpuBusyMs = 0;
    this.gpuBusyMs = 0;
    this.gpuSubmits = 0;
    return out;
  }
  close() {
    this.destroyStreamGpu();
    if (this.gpu) {
      for (const b of this.gpu.buffers) b.destroy();
      this.gpu.device.destroy();
      this.gpu = undefined;
    }
    this.vramUsed = 0;
    this.backend = 'CPU';
  }
}
