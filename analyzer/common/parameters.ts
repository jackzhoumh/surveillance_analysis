import type {
  NightEnhanceMode,
  Params,
  RecallMode,
  Region,
  RoiDetectionMode,
  RoiParams,
} from '../../components/contracts/types';
import {DEFAULT_JITTER_PARAMS, DEFAULT_PARAMS} from '../../config/defaults.ts';
import type {Locale} from '../../components/settings/preferences';

export interface EffectiveRoiParams {
  detectionMode: RoiDetectionMode;
  minimum: number;
  sensitivity: number;
  confidence: number;
  nightEnhance: NightEnhanceMode;
  recallMode: RecallMode;
  jitterThresholdPx: number;
  impactThresholdPx: number;
  minChangedPixelPercent: number;
  nonFeatureWeight: number;
  automaticCoverage?: {features: number; pixels: number};
  occlusionGuard: boolean;
  haloMarginRatio: number;
}

export function jitterDifference(sensitivity: number) {
  return Math.max(8, Math.round(36 - 0.28 * sensitivity));
}

// Scale the integer numerator before division so the kernel can round up exactly once.
export function automaticChangedPercent(
  ref: NonNullable<EffectiveRoiParams['automaticCoverage']>,
  scale = 1,
) {
  return Math.max(scale, (100 * ref.features * scale) / ref.pixels);
}

export function validCoverage(value: unknown, automatic = false): value is number {
  return (
    typeof value === 'number' &&
    value >= 1 &&
    value <= 100 &&
    (automatic || Number.isInteger(value * 10))
  );
}

export function validWeight(value: unknown): value is number {
  return (
    typeof value === 'number' && value >= 0 && value <= 1 && Math.round(value * 100) / 100 === value
  );
}

export function resolveRoiParams(
  region: Pick<Region, 'params' | 'jitterFeatures'>,
  global: Params,
): EffectiveRoiParams {
  const o = region.params ?? {};
  const detectionMode: RoiDetectionMode =
    o.detectionMode === 'micro_jitter' ? 'micro_jitter' : 'standard';
  const minimum =
    typeof o.minimum === 'number' && Number.isFinite(o.minimum) ? o.minimum : global.minimum;
  const sensitivity =
    typeof o.sensitivity === 'number' && Number.isFinite(o.sensitivity)
      ? o.sensitivity
      : global.sensitivity;
  const confidence =
    typeof o.confidence === 'number' && Number.isFinite(o.confidence)
      ? o.confidence
      : global.confidence;
  const nightEnhance: NightEnhanceMode =
    o.nightEnhance === 'auto' || o.nightEnhance === 'on' || o.nightEnhance === 'off'
      ? o.nightEnhance
      : (global.nightEnhance ?? DEFAULT_PARAMS.nightEnhance ?? 'auto');
  const recallMode: RecallMode = 'high_recall';
  const jitterThresholdPx =
    typeof o.jitterThresholdPx === 'number' && Number.isFinite(o.jitterThresholdPx)
      ? o.jitterThresholdPx
      : DEFAULT_JITTER_PARAMS.jitterThresholdPx;
  const impactThresholdPx =
    typeof o.impactThresholdPx === 'number' && Number.isFinite(o.impactThresholdPx)
      ? o.impactThresholdPx
      : DEFAULT_JITTER_PARAMS.impactThresholdPx;
  const automatic = o.minChangedPixelPercent === undefined || o.autoChangedPixelPercent;
  const sample = automatic && region.jitterFeatures;
  const automaticCoverage = sample
    ? {
        pixels: sample.pixels,
        features: sample.peaks.slice(jitterDifference(sensitivity)).reduce((a, b) => a + b, 0),
      }
    : undefined;
  const minChangedPixelPercent = automaticCoverage
    ? automaticChangedPercent(automaticCoverage)
    : (o.minChangedPixelPercent ?? 1);
  const nonFeatureWeight = o.nonFeatureWeight ?? DEFAULT_JITTER_PARAMS.nonFeatureWeight;
  const occlusionGuard =
    typeof o.occlusionGuard === 'boolean' ? o.occlusionGuard : DEFAULT_JITTER_PARAMS.occlusionGuard;
  const haloMarginRatio =
    typeof o.haloMarginRatio === 'number' && Number.isFinite(o.haloMarginRatio)
      ? o.haloMarginRatio
      : DEFAULT_JITTER_PARAMS.haloMarginRatio;
  return {
    detectionMode,
    minimum,
    sensitivity,
    confidence,
    nightEnhance,
    recallMode,
    jitterThresholdPx,
    impactThresholdPx,
    minChangedPixelPercent,
    nonFeatureWeight,
    automaticCoverage,
    occlusionGuard,
    haloMarginRatio,
  };
}

/** Materialize once before splitting groups so UI, cache keys and all snapshots agree. */
export function snapshotRegion(region: Region, global: Params): Region {
  if (region.params?.detectionMode !== 'micro_jitter') {
    const {jitterFeatures, ...rest} = region;
    return rest;
  }
  const {minChangedPixelPercent, nonFeatureWeight, automaticCoverage} = resolveRoiParams(
    region,
    global,
  );
  return {
    ...region,
    params: {
      ...region.params,
      minChangedPixelPercent,
      nonFeatureWeight,
      ...(automaticCoverage ? {autoChangedPixelPercent: true} : {}),
    },
  };
}

export function hasCustomRoiParams(region?: Pick<Region, 'params'>): boolean {
  const o = region?.params;
  if (!o) return false;
  return Boolean(
    (o.detectionMode && o.detectionMode !== 'standard') ||
    o.minimum !== undefined ||
    o.sensitivity !== undefined ||
    o.confidence !== undefined ||
    o.nightEnhance !== undefined ||
    o.recallMode !== undefined ||
    o.jitterThresholdPx !== undefined ||
    o.impactThresholdPx !== undefined ||
    o.minChangedPixelPercent !== undefined ||
    o.nonFeatureWeight !== undefined ||
    o.occlusionGuard !== undefined ||
    o.haloMarginRatio !== undefined,
  );
}

export function regionParameterErrors(
  region: Pick<Region, 'params'>,
  longest?: number,
  locale: Locale = 'zh-CN',
): Partial<Record<keyof RoiParams, string>> {
  const o = region.params;
  if (!o) return {};
  const en = locale === 'en-US';
  const errors: Partial<Record<keyof RoiParams, string>> = {};
  if (
    o.detectionMode !== undefined &&
    o.detectionMode !== 'standard' &&
    o.detectionMode !== 'micro_jitter'
  ) {
    errors.detectionMode = en ? 'Invalid ROI detection mode' : '区域检测模式无效';
  }
  if (
    o.minimum !== undefined &&
    (!Number.isFinite(o.minimum) || o.minimum < 0 || (longest !== undefined && o.minimum > longest))
  ) {
    errors.minimum = en
      ? 'ROI minimum duration must be >= 0 and within the longest recording'
      : '区域最小确认时长须非负，且不能超过最长录像时长';
  }
  if (
    o.sensitivity !== undefined &&
    (!Number.isFinite(o.sensitivity) || o.sensitivity < 0 || o.sensitivity > 100)
  ) {
    errors.sensitivity = en ? 'ROI sensitivity must be 0–100' : '区域灵敏度须为 0–100';
  }
  if (
    o.confidence !== undefined &&
    (!Number.isFinite(o.confidence) || o.confidence < 0 || o.confidence > 1)
  ) {
    errors.confidence = en ? 'ROI confidence must be 0–1' : '区域置信度须为 0–1';
  }
  if (o.nightEnhance !== undefined && !['auto', 'on', 'off'].includes(o.nightEnhance)) {
    errors.nightEnhance = en ? 'Invalid ROI night enhancement mode' : '区域夜间增强模式无效';
  }
  if (o.recallMode !== undefined && !['high_recall', 'balanced'].includes(o.recallMode)) {
    errors.recallMode = en ? 'Invalid ROI recall strategy' : '区域召回策略无效';
  }
  const jit = o.jitterThresholdPx;
  const imp = o.impactThresholdPx;
  if (jit !== undefined && (!Number.isFinite(jit) || jit < 0.1 || jit > 20)) {
    errors.jitterThresholdPx = en
      ? 'Jitter threshold must be 0.1–20 px'
      : '抖动位移阈值须为 0.1–20 像素';
  }
  if (imp !== undefined && (!Number.isFinite(imp) || imp < 0.3 || imp > 50)) {
    errors.impactThresholdPx = en
      ? 'Impact threshold must be 0.3–50 px'
      : '碰撞冲击阈值须为 0.3–50 像素';
  }
  const effJit = jit ?? DEFAULT_JITTER_PARAMS.jitterThresholdPx;
  const effImp = imp ?? DEFAULT_JITTER_PARAMS.impactThresholdPx;
  if (Number.isFinite(effJit) && Number.isFinite(effImp) && effImp < effJit) {
    errors.impactThresholdPx = en
      ? 'Impact threshold must be >= jitter threshold'
      : '碰撞冲击阈值须不小于抖动位移阈值';
  }
  const changed = o.minChangedPixelPercent;
  if (
    o.detectionMode === 'micro_jitter' &&
    changed !== undefined &&
    !validCoverage(changed, o.autoChangedPixelPercent === true)
  ) {
    errors.minChangedPixelPercent = en
      ? 'Enter 1.0–100.0% in steps of 0.1 percentage points'
      : '最小变化像素占比须为 1.0%～100.0%，最多一位小数';
  }
  if (o.nonFeatureWeight !== undefined && !validWeight(o.nonFeatureWeight)) {
    errors.nonFeatureWeight = en
      ? 'Enter a weight from 0 to 1 with up to two decimal places'
      : '非特征像素权重须为 0～1，最多两位小数';
  }
  if (o.occlusionGuard !== undefined && typeof o.occlusionGuard !== 'boolean') {
    errors.occlusionGuard = en ? 'Invalid occlusion guard flag' : '框外防遮蔽开关无效';
  }
  if (
    o.haloMarginRatio !== undefined &&
    (!Number.isFinite(o.haloMarginRatio) || o.haloMarginRatio < 0.15 || o.haloMarginRatio > 2)
  ) {
    errors.haloMarginRatio = en
      ? 'Outer guard ring ratio must be 0.15–2.0'
      : '框外环带比例须为 0.15–2.0';
  }
  return errors;
}

export function parameterErrors(
  p: Params,
  longest?: number,
  locale: Locale = 'zh-CN',
): Partial<Record<keyof Params, string>> {
  const en = locale === 'en-US';
  const errors: Partial<Record<keyof Params, string>> = {};
  if (
    !Number.isFinite(p.interval) ||
    (p.interval !== 0 && (p.interval < 0.001 || p.interval > 3600))
  )
    errors.interval = en
      ? 'Sampling interval must be blank/0 (every frame) or 0.001–3600 s'
      : '采样间隔须留空（每帧均检测）或填入 0.001–3600 秒';
  if (
    !Number.isFinite(p.minimum) ||
    p.minimum < 0 ||
    (longest !== undefined && p.minimum > longest)
  )
    errors.minimum = en
      ? 'Minimum confirmation duration must be >= 0 and within the longest recording'
      : '最小确认时长须非负，且不能超过本批最长录像时长';
  if (!Number.isFinite(p.sensitivity) || p.sensitivity < 0 || p.sensitivity > 100)
    errors.sensitivity = en ? 'Sensitivity must be 0–100' : '灵敏度须为 0–100';
  if (!Number.isFinite(p.confidence) || p.confidence < 0 || p.confidence > 1)
    errors.confidence = en ? 'Class confidence must be 0–1' : '类别置信度须为 0–1';
  if (!Number.isSafeInteger(p.maxCpuCores) || p.maxCpuCores < 0)
    errors.maxCpuCores = en
      ? 'Enter a non-negative integer (0 = automatic)'
      : 'CPU 数上限须为非负整数，0 表示自动';
  if (!Number.isFinite(p.prioritySpeedRatio) || p.prioritySpeedRatio < 1)
    errors.prioritySpeedRatio = en
      ? 'Enter a speed ratio of at least 1.00'
      : '速度倍率须为不小于 1.00 的有限数值';
  if (
    !Number.isSafeInteger(p.maxMemoryMiB) ||
    p.maxMemoryMiB < 0 ||
    !Number.isSafeInteger(p.maxMemoryMiB * 1048576)
  )
    errors.maxMemoryMiB = en
      ? 'Memory budget must be a non-negative integer MiB (0 = unlimited)'
      : '内存上限须为非负整数 MiB，0 表示不限制';
  if (!['hybrid', 'cpu_preferred', 'gpu_preferred', 'gpu', 'cpu'].includes(p.accelerator))
    errors.accelerator = en ? 'Invalid accelerator mode' : '加速方式无效';
  if (p.disableLiteRt !== undefined && typeof p.disableLiteRt !== 'boolean')
    errors.disableLiteRt = en ? 'Choose a LiteRT setting' : '请选择有效的 LiteRT 配置';
  if (
    p.gpuSelection !== undefined &&
    p.gpuSelection !== 'all' &&
    p.gpuSelection !== 'strongest' &&
    !(
      Array.isArray(p.gpuSelection) &&
      p.gpuSelection.length > 0 &&
      p.gpuSelection.every((id) => typeof id === 'string' && id.trim().length > 0)
    )
  )
    errors.gpuSelection = en
      ? 'Choose all GPUs, strongest GPU, or at least one specific GPU'
      : '请选择全部 GPU、最强 GPU 或至少一个具体 GPU';
  if (p.nightEnhance !== undefined && !['auto', 'on', 'off'].includes(p.nightEnhance))
    errors.nightEnhance = en ? 'Invalid night enhancement mode' : '夜间增强模式无效';
  if (p.recallMode !== undefined && !['high_recall', 'balanced'].includes(p.recallMode))
    errors.recallMode = en ? 'Invalid recall strategy' : '检出策略无效';
  return errors;
}
