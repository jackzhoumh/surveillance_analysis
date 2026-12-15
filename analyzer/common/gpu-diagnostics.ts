import type {
  GpuAdapterOption,
  GpuDiagnostic,
  GpuEnvironmentReport,
  GpuPowerTier,
  GpuReasonCode,
} from '../../components/contracts/types';
import type {Locale} from '../../components/settings/preferences';

export interface GpuDiagnosticContext {
  isLinux?: boolean;
  browserHint?: GpuEnvironmentReport['browserHint'];
}

export function detectRuntimeContext(): GpuDiagnosticContext {
  const ua = String((globalThis as any).navigator?.userAgent ?? '');
  const platform = String((globalThis as any).navigator?.platform ?? '');
  const isLinux = /linux/i.test(ua + ' ' + platform) && !/android/i.test(ua);
  const browserHint: GpuEnvironmentReport['browserHint'] = /Edg\//i.test(ua)
    ? 'edge'
    : /Firefox\//i.test(ua)
      ? 'firefox'
      : /Chrome\/|Chromium\//i.test(ua)
        ? 'chromium'
        : /Safari\//i.test(ua)
          ? 'safari'
          : 'other';
  return {isLinux, browserHint};
}

const DIAGNOSTIC_PRIORITY: Record<GpuReasonCode, number> = {
  device_lost: 90,
  budget_exceeded: 85,
  operator_fallback: 80,
  init_failed: 75,
  insecure_context: 70,
  api_unsupported: 65,
  no_adapter: 60,
  disabled_by_user: 50,
  device_affinity_cpu: 45,
  software_adapter: 20,
  ready: 10,
};

/** Select the highest-priority diagnostic across motion, inference, and pre-flight allocation. */
export function mergeGpuDiagnostic(
  current: GpuDiagnostic | undefined,
  incoming: GpuDiagnostic | undefined,
): GpuDiagnostic | undefined {
  if (!incoming) return current;
  if (!current) return incoming;
  if (current.code === 'ready' && incoming.code === 'ready' && current.adapter) return current;
  return DIAGNOSTIC_PRIORITY[incoming.code] >= DIAGNOSTIC_PRIORITY[current.code]
    ? incoming
    : current;
}

export function pickPrimaryGpuDiagnostic(
  motion?: GpuDiagnostic,
  inference?: GpuDiagnostic,
  preReason?: GpuDiagnostic,
): GpuDiagnostic | undefined {
  return mergeGpuDiagnostic(mergeGpuDiagnostic(preReason, motion), inference);
}

export function gpuStatusKind(diag?: GpuDiagnostic): 'ok' | 'warn' | 'off' {
  if (!diag) return 'off';
  if (diag.code === 'ready') return 'ok';
  if (diag.code === 'disabled_by_user' || diag.code === 'device_affinity_cpu') return 'off';
  return 'warn';
}

function flagHint(ctx: GpuDiagnosticContext): {url: string; cli: string} {
  if (ctx.browserHint === 'edge')
    return {url: 'edge://flags/#enable-vulkan', cli: 'microsoft-edge --enable-features=Vulkan'};
  return {url: 'chrome://flags/#enable-vulkan', cli: '--enable-features=Vulkan'};
}

/** Compact single-line status tag for the GPU telemetry card. */
export function gpuShortLabel(
  diag: GpuDiagnostic | undefined,
  locale: Locale,
  ctx: GpuDiagnosticContext = detectRuntimeContext(),
): string {
  const en = locale === 'en-US';
  if (!diag) return en ? 'CPU only' : '仅 CPU';
  switch (diag.code) {
    case 'ready':
      return 'WebGPU';
    case 'software_adapter':
      return en ? 'SW WebGPU' : '软件 WebGPU';
    case 'disabled_by_user':
      return en ? 'CPU (set)' : '仅 CPU（已设）';
    case 'device_affinity_cpu':
      return en ? 'CPU aligned' : '全 CPU 对齐';
    case 'insecure_context':
      return en ? 'Insecure origin' : '非安全上下文';
    case 'api_unsupported':
      return en ? 'No WebGPU API' : '浏览器未支持';
    case 'no_adapter':
      if (ctx.isLinux && diag.webglHardware) return en ? 'Vulkan off' : '未启 Vulkan';
      return en ? 'No GPU adapter' : '无可用适配器';
    case 'budget_exceeded':
      return en ? 'Budget too low' : '内存预算不足';
    case 'operator_fallback':
      return en ? 'Op fallback' : '算子回退 CPU';
    case 'device_lost':
      return en ? 'GPU lost' : 'GPU 设备丢失';
    case 'init_failed':
      return en ? 'GPU init err' : 'GPU 初始化失败';
  }
}

/** Concise one-line headline describing the GPU state or fallback cause. */
export function gpuHeadline(
  diag: GpuDiagnostic | undefined,
  locale: Locale,
  ctx: GpuDiagnosticContext = detectRuntimeContext(),
): string {
  const en = locale === 'en-US';
  if (!diag) return en ? 'GPU not checked' : '尚未探测 GPU';
  if (diag.code === 'init_failed' && diag.detail === 'gpu_probe_timeout')
    return en ? 'GPU check timed out' : 'GPU 探测超时';
  const adapterSuffix = diag.adapter ? ` (${diag.adapter})` : '';
  switch (diag.code) {
    case 'ready':
      return en ? `Hardware WebGPU available${adapterSuffix}` : `硬件 WebGPU 可用${adapterSuffix}`;
    case 'software_adapter':
      return en
        ? `Software WebGPU adapter only${adapterSuffix}`
        : `仅检测到软件 WebGPU 适配器${adapterSuffix}`;
    case 'disabled_by_user':
      return en ? 'GPU disabled by setting (CPU Only)' : '高级配置已选择「仅 CPU」，未启用 GPU';
    case 'device_affinity_cpu':
      return en
        ? 'Aligned to CPU-only domain to avoid CPU↔GPU transfer overhead'
        : '已对齐全 CPU 同域执行，避免 CPU↔GPU 数据往返延迟';
    case 'insecure_context':
      return en
        ? 'WebGPU blocked in insecure context'
        : '当前页面处于非安全上下文，浏览器已屏蔽 WebGPU';
    case 'api_unsupported':
      return en
        ? 'Browser does not expose WebGPU API (navigator.gpu missing)'
        : '当前浏览器未暴露 WebGPU 接口（缺少 navigator.gpu）';
    case 'no_adapter':
      if (ctx.isLinux && diag.webglHardware) {
        return en
          ? 'No WebGPU adapter (Linux Vulkan likely disabled)'
          : '未获取到 WebGPU 适配器（Linux 下通常因未启用 Vulkan）';
      }
      return en ? 'Browser returned no available WebGPU adapter' : '浏览器未返回可用 WebGPU 适配器';
    case 'budget_exceeded':
      return en
        ? diag.requiredMiB && diag.limitMiB
          ? `Memory budget (${diag.limitMiB} MiB) is below GPU requirement (~${diag.requiredMiB} MiB)`
          : 'Batch memory budget is too small for GPU buffers'
        : diag.requiredMiB && diag.limitMiB
          ? `批量分析内存预算（${diag.limitMiB} MiB）低于启用 GPU 所需（约 ${diag.requiredMiB} MiB）`
          : '批量分析内存预算不足，已自动回退 CPU';
    case 'operator_fallback':
      return en
        ? 'Model operators unsupported on WebGPU; inference fell back to CPU / WASM'
        : '当前模型存在 WebGPU 不支持的算子，推理已自动回退 CPU / WASM';
    case 'device_lost':
      return en
        ? 'WebGPU device lost during analysis; fell back to CPU'
        : '分析期间 WebGPU 设备丢失或重置，已回退 CPU';
    case 'init_failed':
      return en
        ? 'WebGPU device or pipeline initialization failed; fell back to CPU'
        : 'WebGPU 设备或管线初始化失败，已回退 CPU';
  }
}

/** Actionable platform-aware guidance explaining how to restore GPU acceleration. */
export function gpuGuidance(
  diag: GpuDiagnostic | undefined,
  locale: Locale,
  ctx: GpuDiagnosticContext = detectRuntimeContext(),
): string {
  const en = locale === 'en-US';
  if (!diag) return '';
  const {url, cli} = flagHint(ctx);
  switch (diag.code) {
    case 'ready':
      return en
        ? 'Motion masks and WebGPU-compatible ONNX models will run on the GPU.'
        : '运动掩码与兼容 WebGPU 的 ONNX 模型将自动使用显卡加速。';
    case 'software_adapter':
      return ctx.isLinux
        ? en
          ? `Software emulation runs on CPU. On Linux Chromium/Edge, enable Vulkan at ${url} and restart (or launch with ${cli}).`
          : `软件适配器实际运行在 CPU 上。Linux Chromium/Edge 请在 ${url} 启用 Vulkan 并重启浏览器（或使用 ${cli} 启动）。`
        : en
          ? 'Software emulation runs on CPU; enable browser hardware acceleration or update GPU drivers.'
          : '软件适配器实际运行在 CPU 上；请检查浏览器硬件加速开关或显卡驱动。';
    case 'disabled_by_user':
      return en
        ? 'Select Hybrid under Analysis mode in Advanced Settings to enable WebGPU.'
        : '在「高级配置 → 分析模式」选择「混合运行模式」即可重新启用。';
    case 'device_affinity_cpu':
      return en
        ? 'Motion and inference stay in CPU memory together when the model or micro-jitter mode executes on CPU.'
        : '当前模型推理或小框微动在 CPU 执行，运动初筛自动保持同进程全 CPU 以消除跨设备传输开销。';
    case 'insecure_context':
      return en
        ? 'Open the standalone HTML directly (file://), via http://localhost / http://127.0.0.1, or over HTTPS.'
        : '请直接本地双击打开 HTML（file://），或通过 http://127.0.0.1 / localhost / HTTPS 访问。';
    case 'api_unsupported':
      if (ctx.browserHint === 'firefox') {
        return en
          ? 'Firefox on Linux disables WebGPU by default. Use Chromium/Edge with Vulkan enabled, or enable dom.webgpu.enabled in about:config.'
          : 'Linux 版 Firefox 默认未启用 WebGPU。建议改用开启 Vulkan 的 Chromium/Edge，或在 about:config 中开启 dom.webgpu.enabled。';
      }
      return en
        ? 'Use a recent Chromium/Edge browser with WebGPU enabled.'
        : '请使用支持 WebGPU 的较新版 Chromium / Edge 浏览器。';
    case 'no_adapter':
      if (ctx.isLinux && (ctx.browserHint === 'edge' || ctx.browserHint === 'chromium')) {
        const cue = diag.webglRenderer ? ` WebGL2 detected: ${diag.webglRenderer}.` : '';
        const cueZh = diag.webglRenderer ? `（WebGL2 已识别显卡：${diag.webglRenderer}）` : '';
        return en
          ? `Linux Chromium/Edge keeps Vulkan disabled by default.${cue} Enable Vulkan at ${url} and fully restart the browser (or launch with ${cli}).`
          : `Linux 下 Chromium/Edge 默认关闭 Vulkan${cueZh}。请在地址栏打开 ${url} 设为 Enabled 并彻底重启浏览器（或关闭旧进程后运行 ${cli}）。`;
      }
      if (diag.webglHardware === false) {
        return en
          ? 'Browser is currently using software graphics (no hardware GPU exposed). Enable hardware acceleration in browser settings and verify GPU drivers.'
          : '浏览器当前处于软件渲染或无头环境，未暴露硬件显卡；请在浏览器设置中开启硬件加速并核对显卡驱动。';
      }
      return en
        ? 'Enable hardware acceleration in browser settings, verify GPU drivers, or check chrome://gpu / edge://gpu.'
        : '请在浏览器设置中开启硬件加速、核对显卡驱动，或打开 chrome://gpu / edge://gpu 排查适配器状态。';
    case 'budget_exceeded':
      return en
        ? diag.requiredMiB
          ? `Raise "Batch Memory Budget" to at least ${diag.requiredMiB} MiB or set it to 0 (unlimited) in Advanced Settings.`
          : 'Increase "Batch Memory Budget" or set it to 0 (unlimited) in Advanced Settings.'
        : diag.requiredMiB
          ? `请在高级配置中将「批量分析内存预算」调至至少 ${diag.requiredMiB} MiB，或设为 0（不限制）。`
          : '请在高级配置中调大「批量分析内存预算」或设为 0（不限制）。';
    case 'operator_fallback':
      return en
        ? 'Motion and inference stay aligned on CPU/WASM to avoid cross-device transfer delay. Switch to a WebGPU-compatible model (e.g. NanoDet-Plus or YOLOv10) for full-GPU analysis.'
        : '为避免跨设备数据传输延迟，本通道运动与推理已同步保持全 CPU/WASM；切换至兼容 WebGPU 的模型（如内置 NanoDet-Plus 或 YOLOv10）即可启用全 GPU 通道。';
    case 'device_lost':
      return en
        ? 'Reduce the analysis CPU budget or close other GPU-heavy tabs, then run again to retry WebGPU.'
        : '可降低分析 CPU 数上限或关闭占用显存的其他标签页后重新运行以恢复 GPU 加速。';
    case 'init_failed':
      return en
        ? 'Check chrome://gpu / edge://gpu or retry with fewer concurrent shards.'
        : '请检查 chrome://gpu / edge://gpu 状态，或降低分析 CPU 数上限后重试。';
  }
}

export function formatGpuDiagnosticSummary(
  diagnostics: {motion?: GpuDiagnostic; inference?: GpuDiagnostic},
  locale: Locale,
  ctx: GpuDiagnosticContext = detectRuntimeContext(),
): string[] {
  const en = locale === 'en-US';
  const lines: string[] = [];
  const primary = pickPrimaryGpuDiagnostic(diagnostics.motion, diagnostics.inference);
  if (!primary) return lines;

  if (
    diagnostics.motion &&
    diagnostics.inference &&
    diagnostics.motion.code !== diagnostics.inference.code
  ) {
    lines.push(
      (en ? 'Motion: ' : '运动：') + gpuHeadline(diagnostics.motion, locale, ctx),
      (en ? 'Inference: ' : '识别：') + gpuHeadline(diagnostics.inference, locale, ctx),
    );
  } else {
    lines.push(gpuHeadline(primary, locale, ctx));
  }

  const detail = primary.detail || diagnostics.inference?.detail || diagnostics.motion?.detail;
  if (detail && primary.code !== 'ready') {
    lines.push((en ? 'Detail: ' : '诊断详情：') + detail);
  }
  const guide = gpuGuidance(primary, locale, ctx);
  if (guide) lines.push(guide);
  return lines;
}

export function formatWebcodecsDecodeStatus(
  status: GpuEnvironmentReport['webcodecsHwDecode'],
  isLinux: boolean,
  locale: Locale,
): string {
  const en = locale === 'en-US';
  if (status === 'supported') {
    return en ? 'WebCodecs H.264 hardware decode: available' : 'WebCodecs H.264 视频硬解：可用';
  }
  if (status === 'software_only') {
    return isLinux
      ? en
        ? 'WebCodecs H.264 hardware decode: unavailable (software decode active; Linux Chromium VA-API commonly skips NVIDIA devices — independent of WebGPU)'
        : 'WebCodecs H.264 视频硬解：不可用（当前走软解；Linux Chromium VA-API 常跳过 NVIDIA 设备，与 WebGPU 加速相互独立）'
      : en
        ? 'WebCodecs H.264 hardware decode: unavailable (platform software decode active)'
        : 'WebCodecs H.264 视频硬解：不可用（当前使用平台软解）';
  }
  return en
    ? 'WebCodecs H.264 decode: unavailable (FFmpeg WASM software fallback)'
    : 'WebCodecs H.264 解码：不可用（将使用内嵌 FFmpeg WASM 软解）';
}

export function gpuTierLabel(tier: GpuPowerTier, locale: Locale): string {
  const en = locale === 'en-US';
  if (tier === 'high-performance') return en ? 'High-Perf' : '高性能';
  if (tier === 'low-power') return en ? 'Low-Power' : '低功耗';
  return en ? 'Default' : '默认';
}

export function formatGpuRelativeSpeed(
  adapter: GpuAdapterOption,
  all: GpuAdapterOption[],
): string | null {
  if (typeof adapter.score !== 'number' || !Number.isFinite(adapter.score) || all.length < 2)
    return null;
  const scores = all
    .map((a) => a.score)
    .filter((s): s is number => typeof s === 'number' && Number.isFinite(s) && s > 0);
  if (scores.length < 2) return null;
  const minScore = Math.min(...scores);
  if (minScore <= 0) return null;
  const ratio = adapter.score / minScore;
  return `${ratio >= 10 ? ratio.toFixed(1) : ratio.toFixed(1)}×`;
}

export function liteRtReasonLabel(reason: string, locale: Locale) {
  const labels: Record<string, [string, string]> = {
    disabled: ['已手动禁用 LiteRT', 'LiteRT disabled by setting'],
    cpu_only: ['已选择仅 CPU', 'CPU only'],
    no_pair: ['当前没有已验证的 TFLite 配对', 'No verified TFLite companion'],
    unconfirmed_adapter: ['无法确认物理 GPU', 'Physical GPU unconfirmed'],
    software_adapter: ['软件 WebGPU 适配器', 'Software WebGPU adapter'],
    api_unsupported: ['环境不支持 WebGPU', 'WebGPU unavailable'],
    insecure_context: ['需要安全上下文', 'Secure context required'],
    no_adapter: ['没有 WebGPU 适配器', 'No WebGPU adapter'],
    disabled_by_user: ['仅 CPU', 'CPU only'],
    budget_exceeded: ['LiteRT 超出预算', 'LiteRT budget exceeded'],
    device_lost: ['LiteRT 设备丢失', 'LiteRT device lost'],
    operator_fallback: ['LiteRT 算子或输出不兼容', 'Incompatible LiteRT graph or outputs'],
    init_failed: ['LiteRT 验证或执行失败', 'LiteRT validation or execution failed'],
  };
  const [code, ...detail] = reason.split(' · ');
  return [labels[code]?.[locale === 'en-US' ? 1 : 0] ?? code, ...detail].join(' · ');
}
