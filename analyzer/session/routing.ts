import type {AnalysisMode, DeviceDomain, GpuAdapterOption} from '../../components/contracts/types';
import {apportionLanes, eligibleDevices} from './cpu-budget.ts';

export interface DeviceRate {
  id: string;
  domain: DeviceDomain;
  adapter?: GpuAdapterOption;
  inferenceDomain?: DeviceDomain;
  inferenceRate?: number;
  noise?: number;
  rate: number;
  startupMs: number;
}
export interface CostSample {
  rate: number;
  startupMs: number;
  recorded: number;
  decodeMsPerFrame?: number;
  inferenceRate?: number;
  noise?: number;
}

export function usableCost(value: unknown, now = Date.now()): value is CostSample {
  const cost = value as CostSample | null;
  return (
    !!cost &&
    Number.isFinite(cost.rate) &&
    cost.rate > 0 &&
    Number.isFinite(cost.startupMs) &&
    cost.startupMs >= 0 &&
    Number.isFinite(cost.recorded) &&
    cost.recorded <= now &&
    now - cost.recorded < 30 * 86400000
  );
}

export function workloadKey(
  width: number,
  height: number,
  interval: number,
  fps: number,
  roiSizes: string[],
  model: string,
  decoder: string,
  cores: number,
  budget: number,
) {
  return JSON.stringify([
    4,
    globalThis.navigator?.userAgent ?? null,
    width,
    height,
    interval,
    fps,
    roiSizes,
    model,
    decoder,
    cores,
    budget,
  ]);
}

export function devicePlan(
  measurements: DeviceRate[],
  mode: AnalysisMode,
  ratio: number,
  lanes: number,
  units: number,
) {
  const choices = eligibleDevices(measurements, mode, ratio);
  if (!choices.length) throw Error('所选分析模式没有可执行当前检测与模型的设备');
  const count = Math.max(1, Math.min(lanes, units));
  const used = choices.slice(0, count);
  const slots = apportionLanes(
    used.map((d) => d.rate),
    count,
  );
  return used.map((device, i) => ({
    ...device,
    lanes: slots[i],
    gpuId: device.id,
    label: device.adapter?.label ?? 'CPU',
    rank: i,
    weight: device.rate / used.reduce((n, d) => n + d.rate, 0),
    score: device.adapter?.score,
  }));
}

/** Estimate two independent, contiguous ROI histories, charging each device its own decode. */
export function partitionRois<T extends {w: number; h: number}>(
  regions: T[],
  samples: number,
  devices: (DeviceRate & {decodeMsPerFrame: number})[],
): {regions: T[]; device: DeviceRate}[] | undefined {
  if (devices.length < 2 || regions.length < 2 || !samples) return;
  const area = regions.reduce((n, r) => n + r.w * r.h, 0);
  const rows = devices.map((device) => ({device, regions: [] as T[], area: 0}));
  const eta = (d: (typeof rows)[number], fraction: number) =>
    d.device.startupMs +
    samples *
      (d.device.decodeMsPerFrame +
        fraction * Math.max(0, 1000 / d.device.rate - d.device.decodeMsPerFrame));
  for (const r of [...regions].sort((a, b) => b.w * b.h - a.w * a.h)) {
    const share = (r.w * r.h) / area;
    const best = rows.reduce((a, b) => (eta(a, a.area + share) <= eta(b, b.area + share) ? a : b));
    best.regions.push(r);
    best.area += share;
  }
  const used = rows.filter((r) => r.regions.length);
  if (
    used.length > 1 &&
    Math.max(...used.map((r) => eta(r, r.area))) < Math.min(...rows.map((r) => eta(r, 1)))
  )
    return used;
}
