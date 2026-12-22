import {validCoverage, validWeight} from './parameters.ts';
import type {Region, RoiParams} from '../../components/contracts/types';

function sanitizeRoiParams(raw: unknown): RoiParams | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const src = raw as Record<string, unknown>;
  const out: RoiParams = {};
  if (src.detectionMode === 'standard' || src.detectionMode === 'micro_jitter')
    out.detectionMode = src.detectionMode;
  if (typeof src.minimum === 'number' && Number.isFinite(src.minimum) && src.minimum >= 0)
    out.minimum = src.minimum;
  if (
    typeof src.sensitivity === 'number' &&
    Number.isFinite(src.sensitivity) &&
    src.sensitivity >= 0 &&
    src.sensitivity <= 100
  )
    out.sensitivity = src.sensitivity;
  if (
    typeof src.confidence === 'number' &&
    Number.isFinite(src.confidence) &&
    src.confidence >= 0 &&
    src.confidence <= 1
  )
    out.confidence = src.confidence;
  if (src.nightEnhance === 'auto' || src.nightEnhance === 'on' || src.nightEnhance === 'off')
    out.nightEnhance = src.nightEnhance;
  if (src.recallMode === 'high_recall' || src.recallMode === 'balanced')
    out.recallMode = src.recallMode;
  if (
    typeof src.jitterThresholdPx === 'number' &&
    Number.isFinite(src.jitterThresholdPx) &&
    src.jitterThresholdPx >= 0.1 &&
    src.jitterThresholdPx <= 20
  )
    out.jitterThresholdPx = src.jitterThresholdPx;
  if (
    typeof src.impactThresholdPx === 'number' &&
    Number.isFinite(src.impactThresholdPx) &&
    src.impactThresholdPx >= 0.3 &&
    src.impactThresholdPx <= 50
  )
    out.impactThresholdPx = src.impactThresholdPx;
  const changed = src.minChangedPixelPercent;
  if (src.autoChangedPixelPercent === true && validCoverage(changed, true)) {
    out.autoChangedPixelPercent = true;
    out.minChangedPixelPercent = changed;
  } else if (validCoverage(changed)) out.minChangedPixelPercent = changed;
  if (validWeight(src.nonFeatureWeight)) out.nonFeatureWeight = src.nonFeatureWeight;
  if (typeof src.occlusionGuard === 'boolean') out.occlusionGuard = src.occlusionGuard;
  if (
    typeof src.haloMarginRatio === 'number' &&
    Number.isFinite(src.haloMarginRatio) &&
    src.haloMarginRatio >= 0.15 &&
    src.haloMarginRatio <= 2
  )
    out.haloMarginRatio = src.haloMarginRatio;
  return Object.keys(out).length ? out : undefined;
}

/** Normalize persisted ROI rows from storage, enforcing bounds, uniqueness, and <= 5 cap. */
export function normalizeRegions(rows: unknown): Region[] {
  if (!Array.isArray(rows)) return [];
  const seenIds = new Set<string>();
  const seenNumbers = new Set<number>();
  const out: Region[] = [];
  for (const candidate of rows) {
    if (!candidate || typeof candidate !== 'object') continue;
    const row = candidate as Region;
    if (
      typeof row.id !== 'string' ||
      !row.id.length ||
      typeof row.name !== 'string' ||
      !Number.isInteger(row.number) ||
      !(
        row.x >= 0 &&
        row.y >= 0 &&
        row.w > 0 &&
        row.h > 0 &&
        row.x + row.w <= 1.000001 &&
        row.y + row.h <= 1.000001 &&
        row.number >= 1 &&
        row.number <= 5
      )
    ) {
      continue;
    }
    if (seenIds.has(row.id) || seenNumbers.has(row.number)) continue;
    seenIds.add(row.id);
    seenNumbers.add(row.number);
    const params = sanitizeRoiParams(row.params);
    const {jitterFeatures, ...rest} = row;
    const validFeatures =
      jitterFeatures &&
      Number.isInteger(jitterFeatures.pixels) &&
      jitterFeatures.pixels > 0 &&
      jitterFeatures.pixels <= 320 * 320 &&
      Array.isArray(jitterFeatures.peaks) &&
      jitterFeatures.peaks.length === 256 &&
      jitterFeatures.peaks.every((n) => Number.isInteger(n) && n >= 0) &&
      jitterFeatures.peaks.reduce((a, b) => a + b, 0) <= jitterFeatures.pixels;
    if (params?.autoChangedPixelPercent && !validFeatures) {
      delete params.autoChangedPixelPercent;
      delete params.minChangedPixelPercent;
    }
    out.push({
      ...rest,
      ...(validFeatures
        ? {jitterFeatures: {pixels: jitterFeatures.pixels, peaks: jitterFeatures.peaks}}
        : {}),
      enabled: row.enabled !== false,
      targetTypes: Array.isArray(row.targetTypes)
        ? row.targetTypes.filter((v): v is string => typeof v === 'string')
        : [],
      targetColors: Array.isArray(row.targetColors)
        ? row.targetColors.filter((v): v is string => typeof v === 'string')
        : [],
      ...(params ? {params} : {params: undefined}),
    });
    if (out.length === 5) break;
  }
  return out;
}

/** Keep preferred ROI if present; otherwise pick first enabled ROI or first ROI overall. */
export function resolveSelectedRegion(regions: readonly Region[], preferred?: string): string {
  if (!regions.length) return '';
  if (preferred && regions.some((r) => r.id === preferred)) return preferred;
  return (regions.find((r) => r.enabled) ?? regions[0]).id;
}

/** Pick the next selected ROI after removing one, preserving selection when another ROI is removed. */
export function nextSelectedAfterRemove(
  regions: readonly Region[],
  currentSelected: string,
  removedId: string,
): string {
  const removedIndex = regions.findIndex((r) => r.id === removedId);
  const remaining = regions.filter((r) => r.id !== removedId);
  if (!remaining.length) return '';
  if (
    currentSelected &&
    currentSelected !== removedId &&
    remaining.some((r) => r.id === currentSelected)
  ) {
    return currentSelected;
  }
  const fallbackIndex = removedIndex >= 0 ? Math.min(removedIndex, remaining.length - 1) : 0;
  return remaining[fallbackIndex].id;
}

/** An imported report keeps its historical snapshot. Only a new editable draft migrates. */
export function analysisRegions(raw: unknown): Region[] {
  return normalizeRegions(raw).map((region) => {
    if (region.params?.autoChangedPixelPercent) {
      delete region.params.minChangedPixelPercent;
      delete region.params.autoChangedPixelPercent;
    }
    if (!region.params?.recallMode) return region;
    const {recallMode: legacyPolicy, ...params} = region.params;
    return {...region, params: Object.keys(params).length ? params : undefined};
  });
}
