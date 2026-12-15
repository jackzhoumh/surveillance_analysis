import type {RuntimeDomain, RuntimeTransition, RuntimeTransitionKind} from '../contracts/types';

export type LogLocale = 'zh-CN' | 'en-US';

export function roundMs(ms: number): number {
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.round(ms * 10) / 10;
}

export function formatDurationMs(ms: number | undefined, locale: LogLocale = 'zh-CN'): string {
  if (ms === undefined || !Number.isFinite(ms)) return '';
  const v = Math.max(0, ms);
  if (v < 1000) return `${v < 10 ? v.toFixed(1) : Math.round(v)} ms`;
  if (v < 60_000) return `${(v / 1000).toFixed(2)} s`;
  const m = Math.floor(v / 60_000);
  const s = ((v % 60_000) / 1000).toFixed(1);
  return locale === 'en-US' ? `${m}m ${s}s` : `${m}分${s}秒`;
}

export function sanitizeLogText(value: unknown, maxLen = 180): string | undefined {
  if (value == null) return undefined;
  const raw = value instanceof Error ? value.message : String(value);
  const cleaned = raw
    .replace(/(?:file:\/\/\/|[A-Za-z]:\\|\/(?:home|Users|tmp|var|usr|opt)\/)[^\s'")]+/g, '[local]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen - 3) + '...' : cleaned;
}

interface ReasonCopy {
  zh: string;
  en: string;
  guidanceZh?: string;
  guidanceEn?: string;
}

const REASON_COPY: Record<string, ReasonCopy> = {
  budget_exceeded: {
    zh: '批量分析内存预算不足',
    en: 'Batch memory budget is insufficient',
    guidanceZh: '请在高级配置中调大「批量分析内存预算」或设为 0（不限制）以恢复加速。',
    guidanceEn: 'Increase Batch Memory Budget or set it to 0 (unlimited) in Advanced Settings.',
  },
  operator_fallback: {
    zh: '模型存在当前 WebGPU 后端不支持的算子或精度特性',
    en: 'Model contains operators or precision unsupported by WebGPU',
    guidanceZh: '可切换至原生兼容 WebGPU 的模型（如 NanoDet-Plus / YOLOv10）以启用显卡推理。',
    guidanceEn:
      'Switch to a WebGPU-compatible model (e.g. NanoDet-Plus or YOLOv10) for GPU inference.',
  },
  shader_f16_unsupported: {
    zh: '当前 WebGPU 适配器不支持 FP16 模型所需的 shader-f16 特性',
    en: 'WebGPU adapter does not support shader-f16 required for FP16 weights',
    guidanceZh: '可切换为 FP32 / INT8 版本模型或更换支持 shader-f16 的显卡。',
    guidanceEn: 'Switch to an FP32 or INT8 variant, or use a GPU with shader-f16 support.',
  },
  device_lost: {
    zh: 'WebGPU 设备在运行期间丢失或被系统重置',
    en: 'WebGPU device was lost or reset during execution',
    guidanceZh: '建议降低分析 CPU 数上限或关闭占用显存的其他标签页后重试。',
    guidanceEn: 'Reduce concurrent shards or close other GPU-heavy tabs, then retry.',
  },
  init_failed: {
    zh: 'GPU 设备或执行管线初始化失败',
    en: 'GPU device or pipeline initialization failed',
    guidanceZh: '请检查浏览器 GPU 硬件加速与驱动状态，或降低分析 CPU 数上限后重试。',
    guidanceEn: 'Check browser hardware acceleration / GPU drivers, or retry with fewer shards.',
  },
  no_adapter: {
    zh: '浏览器未返回可用的物理 WebGPU 适配器',
    en: 'Browser returned no available WebGPU adapter',
    guidanceZh: '请确认已开启硬件加速与显卡驱动（Linux Chromium/Edge 需启用 Vulkan）。',
    guidanceEn:
      'Verify browser hardware acceleration and GPU drivers (enable Vulkan on Linux Chromium/Edge).',
  },
  api_unsupported: {
    zh: '当前浏览器未暴露 WebGPU 接口',
    en: 'Browser does not expose the WebGPU API',
    guidanceZh: '建议改用支持 WebGPU 的新版 Chromium / Edge 浏览器。',
    guidanceEn: 'Use a recent Chromium/Edge browser with WebGPU enabled.',
  },
  insecure_context: {
    zh: '当前页面处于非安全上下文，浏览器已禁用 WebGPU',
    en: 'WebGPU is blocked in an insecure context',
    guidanceZh: '请直接双击本地 HTML（file://）或通过 localhost / 127.0.0.1 / HTTPS 打开。',
    guidanceEn: 'Open via local file (file://), localhost/127.0.0.1, or HTTPS.',
  },
  software_adapter: {
    zh: '仅检测到软件 WebGPU 适配器（实际运行于 CPU）',
    en: 'Only a software WebGPU adapter was detected (runs on CPU)',
    guidanceZh: '请检查浏览器硬件加速设置或显卡驱动（Linux 请启用 Vulkan）。',
    guidanceEn: 'Enable hardware acceleration or update GPU drivers (enable Vulkan on Linux).',
  },
  unconfirmed_adapter: {
    zh: '未能确认独立物理 GPU 适配器身份',
    en: 'Could not confirm physical GPU adapter identity',
    guidanceZh: '已安全切换至 ORT Web 执行；如需 LiteRT 请检查浏览器 GPU 适配器信息。',
    guidanceEn: 'Switched safely to ORT Web; check GPU adapter info if LiteRT is desired.',
  },
  litert_failed: {
    zh: 'LiteRT 编译、校验或执行失败',
    en: 'LiteRT compilation, validation, or execution failed',
    guidanceZh: '已自动切换至 ORT Web 保障分析继续，无需手动干预。',
    guidanceEn: 'Automatically switched to ORT Web so analysis can proceed.',
  },
  multi_gpu_partial_fallback: {
    zh: '部分次级 GPU 推理通道回退至 CPU，已释放冗余通道',
    en: 'Secondary GPU inference worker fell back to CPU and was released',
    guidanceZh: '将继续使用其余可用的 WebGPU 显卡执行推理。',
    guidanceEn: 'Continuing inference on the remaining active WebGPU adapter(s).',
  },
  multi_gpu_all_cpu: {
    zh: '全部多卡 GPU 推理通道均已回退至 CPU / WASM',
    en: 'All multi-GPU inference workers fell back to CPU / WASM',
    guidanceZh: '已合并为单 CPU 推理通道避免内存浪费；可核对模型 WebGPU 兼容性或显卡状态。',
    guidanceEn:
      'Consolidated to a single CPU worker; check model WebGPU compatibility or GPU state.',
  },
  opencv_budget: {
    zh: '批量分析内存预算不足，已关闭 OpenCV WASM 前景模块',
    en: 'Batch memory budget disabled OpenCV WASM foreground module',
    guidanceZh: '调大内存预算或设为 0 可重新启用 OpenCV MOG2 与光流增强。',
    guidanceEn: 'Raise memory budget or set to 0 to re-enable OpenCV MOG2 and optical flow.',
  },
  opencv_init_failed: {
    zh: 'OpenCV WASM 初始化失败',
    en: 'OpenCV WASM initialization failed',
    guidanceZh: '已降级为纯局部对比度结构校验，运动检测继续运行。',
    guidanceEn: 'Degraded to pure local-contrast structural verification; detection continues.',
  },
  opencv_oom: {
    zh: 'OpenCV WASM 运行期内存不足（MOG2 分配异常）',
    en: 'OpenCV WASM ran out of memory during MOG2 allocation',
    guidanceZh: '已降级为纯结构校验继续分析；适当调大内存预算可恢复 OpenCV 融合。',
    guidanceEn: 'Degraded to pure structural verification; raise memory budget to restore OpenCV.',
  },
  libmedia_demux_fallback: {
    zh: 'libmedia 解封装不兼容当前录像特征',
    en: 'libmedia demuxer could not open this recording variant',
    guidanceZh: '已自动切换至内嵌 FFmpeg 解封装器配合 WebCodecs 解码。',
    guidanceEn: 'Automatically switched to embedded FFmpeg demuxer with WebCodecs.',
  },
  libmedia_seek_fallback: {
    zh: 'libmedia 跳转定位失败',
    en: 'libmedia seek failed on this recording',
    guidanceZh: '已自动切换至 FFmpeg 解封装定位，画面解码继续。',
    guidanceEn: 'Automatically switched to FFmpeg demuxer for seeking.',
  },
  webcodecs_unsupported: {
    zh: '浏览器未支持当前视频编码的 WebCodecs 硬件/平台解码',
    en: 'Browser WebCodecs does not support this video codec configuration',
    guidanceZh: '已自动回退至内嵌 FFmpeg WASM 软件解码。',
    guidanceEn: 'Automatically fell back to embedded FFmpeg WASM software decoding.',
  },
  webcodecs_init_fallback: {
    zh: 'WebCodecs 解码器初始化异常',
    en: 'WebCodecs decoder initialization failed',
    guidanceZh: '已自动回退至内嵌 FFmpeg WASM 软件解码。',
    guidanceEn: 'Automatically fell back to embedded FFmpeg WASM software decoding.',
  },
  webcodecs_decode_error: {
    zh: 'WebCodecs 运行期解码出错或超时未出帧',
    en: 'WebCodecs encountered a runtime decode error or stalled',
    guidanceZh: '已自动回退至内嵌 FFmpeg WASM 软件解码并重定位当前帧。',
    guidanceEn: 'Automatically fell back to embedded FFmpeg WASM software decoding and re-seeked.',
  },
  idb_unavailable: {
    zh: '浏览器 IndexedDB 不可用、被拦截或写入受限',
    en: 'Browser IndexedDB is unavailable, blocked, or write-restricted',
    guidanceZh: '已降级至备用存储，当前会话功能不受影响；关闭隐私限制可恢复持久化。',
    guidanceEn: 'Degraded to fallback storage without affecting current session functionality.',
  },
};

export interface RuntimeTransitionInput {
  domain: RuntimeDomain;
  kind: RuntimeTransitionKind;
  phase: RuntimeTransition['phase'];
  fromRuntime: string;
  toRuntime: string;
  fromDevice?: 'gpu' | 'cpu';
  toDevice?: 'gpu' | 'cpu';
  reasonCode: string;
  reasonDetail?: string;
  adapter?: string;
  durationMs?: number;
  taskId?: string;
  fileId?: string;
  shardId?: string;
  modelName?: string;
  extraZh?: string;
  extraEn?: string;
}

function makeId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    /* Fallback below. */
  }
  return 'rt-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function domainLabel(domain: RuntimeDomain, locale: LogLocale): string {
  const en = locale === 'en-US';
  switch (domain) {
    case 'inference':
      return en ? 'Object recognition runtime' : '目标识别推理引擎';
    case 'motion':
      return en ? 'Motion compute backend' : '运动计算后端';
    case 'decoder':
      return en ? 'Video decoder' : '视频解码器';
    case 'opencv':
      return en ? 'OpenCV motion module' : 'OpenCV 运动模块';
    case 'storage':
      return en ? 'Settings storage' : '配置存储引擎';
  }
}

export function buildRuntimeTransition(input: RuntimeTransitionInput): RuntimeTransition {
  const cleanDetail = sanitizeLogText(input.reasonDetail);
  const copy = REASON_COPY[input.reasonCode];
  const reasonZh = copy?.zh ?? input.reasonCode;
  const reasonEn = copy?.en ?? input.reasonCode;
  const duration = input.durationMs !== undefined ? roundMs(input.durationMs) : undefined;
  const durZh = duration !== undefined ? `，耗时 ${formatDurationMs(duration, 'zh-CN')}` : '';
  const durEn = duration !== undefined ? `, took ${formatDurationMs(duration, 'en-US')}` : '';
  const detailZh = cleanDetail ? `（详情：${cleanDetail}）` : '';
  const detailEn = cleanDetail ? ` (detail: ${cleanDetail})` : '';
  const modelZh = input.modelName ? `[${input.modelName}] ` : '';
  const modelEn = input.modelName ? `[${input.modelName}] ` : '';
  const adapterZh = input.adapter ? `（适配器：${input.adapter}）` : '';
  const adapterEn = input.adapter ? ` (adapter: ${input.adapter})` : '';

  let warningZh: string;
  let warningEn: string;

  switch (input.kind) {
    case 'runtime_and_gpu':
      warningZh = `警示：${modelZh}${domainLabel(input.domain, 'zh-CN')}已从 ${input.fromRuntime} 切换至 ${input.toRuntime} 并从 GPU 回退至 CPU（原因：${reasonZh}${durZh}）${detailZh}，处理速度可能显著下降。`;
      warningEn = `Warning: ${modelEn}${domainLabel(input.domain, 'en-US')} switched from ${input.fromRuntime} to ${input.toRuntime} and fell back from GPU to CPU (reason: ${reasonEn}${durEn})${detailEn}; throughput may drop noticeably.`;
      break;
    case 'gpu_to_cpu':
      warningZh = `警示：${modelZh}${domainLabel(input.domain, 'zh-CN')}已从 GPU（${input.fromRuntime}）回退至 CPU（${input.toRuntime}）（原因：${reasonZh}${durZh}）${detailZh}，分析耗时可能增加。`;
      warningEn = `Warning: ${modelEn}${domainLabel(input.domain, 'en-US')} fell back from GPU (${input.fromRuntime}) to CPU (${input.toRuntime}) (reason: ${reasonEn}${durEn})${detailEn}; processing may take longer.`;
      break;
    case 'runtime_switch':
      warningZh = `警示：${modelZh}${domainLabel(input.domain, 'zh-CN')}已从 ${input.fromRuntime} 切换至 ${input.toRuntime}（原因：${reasonZh}${durZh}）${detailZh}。`;
      warningEn = `Warning: ${modelEn}${domainLabel(input.domain, 'en-US')} switched from ${input.fromRuntime} to ${input.toRuntime} (reason: ${reasonEn}${durEn})${detailEn}.`;
      break;
    case 'software_gpu':
      warningZh = `警示：${modelZh}${domainLabel(input.domain, 'zh-CN')}未获取到硬件显卡，已使用软件 WebGPU 适配器${adapterZh}（实际运行于 CPU${durZh}），性能低于硬件 GPU。`;
      warningEn = `Warning: ${modelEn}${domainLabel(input.domain, 'en-US')} found no hardware GPU and fell back to a software WebGPU adapter${adapterEn} (runs on CPU${durEn}); performance is lower than hardware GPU.`;
      break;
    case 'decoder_fallback':
      warningZh = `警示：${domainLabel(input.domain, 'zh-CN')}已从 ${input.fromRuntime} 回退至 ${input.toRuntime} 软件解码（原因：${reasonZh}${durZh}）${detailZh}。`;
      warningEn = `Warning: ${domainLabel(input.domain, 'en-US')} fell back from ${input.fromRuntime} to ${input.toRuntime} software decoding (reason: ${reasonEn}${durEn})${detailEn}.`;
      break;
    case 'opencv_fallback':
      warningZh = `警示：${domainLabel(input.domain, 'zh-CN')}已从 ${input.fromRuntime} 降级至 ${input.toRuntime}（原因：${reasonZh}${durZh}）${detailZh}。`;
      warningEn = `Warning: ${domainLabel(input.domain, 'en-US')} degraded from ${input.fromRuntime} to ${input.toRuntime} (reason: ${reasonEn}${durEn})${detailEn}.`;
      break;
    case 'storage_fallback':
      warningZh = `警示：${domainLabel(input.domain, 'zh-CN')}已从 ${input.fromRuntime} 降级至 ${input.toRuntime}（原因：${reasonZh}${durZh}）${detailZh}。`;
      warningEn = `Warning: ${domainLabel(input.domain, 'en-US')} degraded from ${input.fromRuntime} to ${input.toRuntime} (reason: ${reasonEn}${durEn})${detailEn}.`;
      break;
  }

  if (input.extraZh) warningZh += ' ' + input.extraZh;
  if (input.extraEn) warningEn += ' ' + input.extraEn;

  return {
    id: makeId(),
    domain: input.domain,
    kind: input.kind,
    phase: input.phase,
    fromRuntime: input.fromRuntime,
    toRuntime: input.toRuntime,
    ...(input.fromDevice ? {fromDevice: input.fromDevice} : {}),
    ...(input.toDevice ? {toDevice: input.toDevice} : {}),
    reasonCode: input.reasonCode,
    ...(cleanDetail ? {reasonDetail: cleanDetail} : {}),
    ...(input.adapter ? {adapter: input.adapter} : {}),
    ...(duration !== undefined ? {durationMs: duration} : {}),
    ...(input.taskId ? {taskId: input.taskId} : {}),
    ...(input.fileId ? {fileId: input.fileId} : {}),
    ...(input.shardId ? {shardId: input.shardId} : {}),
    ...(input.modelName ? {modelName: input.modelName} : {}),
    warningZh,
    warningEn,
    ...(copy?.guidanceZh ? {guidanceZh: copy.guidanceZh} : {}),
    ...(copy?.guidanceEn ? {guidanceEn: copy.guidanceEn} : {}),
    timestamp: Date.now(),
  };
}

export function transitionDedupeKey(t: RuntimeTransition): string {
  return [t.domain, t.kind, t.fromRuntime, t.toRuntime, t.reasonCode].join('|');
}
