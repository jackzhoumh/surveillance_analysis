import {measureSelection} from './roi-features';
import {scope} from '../../base/assets';
import {cpuBudget} from '../../config/defaults';
import type {
  Region,
  JitterRoute,
  GpuIslandStat,
  MotionEvent,
} from '../../components/contracts/types';
import {BatchCpuBudget, eligibleDevices} from '../session/cpu-budget';
import {startTask, type TaskState, type TaskHooks} from '../session/task';
import {emptyTask, taskSnapshot, terminalStatus} from '../session/task-state';
import {sanitizeLogText} from '../../components/logging/warnings';
import {
  partitionRois,
  usableCost,
  workloadKey,
  type DeviceRate,
  type CostSample,
} from '../session/routing';
import {JITTER_VERSION} from '../../components/analysis/motion/jitter-core/abi';
import {resolveSelectedAdapters} from '../../components/analysis/motion/webgpu';

let cancel: (() => void) | undefined;
let acceptPage: (() => void) | undefined;
let budget: BatchCpuBudget | undefined;
const gpuBudgets = new Map<string, BatchCpuBudget>();
let pressure = {level: 0, reason: ''};
let stopping = false;

self.onmessage = ({data}) => {
  if (data.type === 'features') {
    void measureSelection(data);
    return;
  }
  if (data.type === 'eventsReady') {
    acceptPage?.();
    return;
  }
  if (data.type === 'pressure') {
    if (stopping) return;
    pressure = data;
    budget?.pressure(data.level, data.reason);
    for (const gpu of gpuBudgets.values()) gpu.pressure(data.level, data.reason);
    return;
  }
  if (data.type === 'cancel') {
    if (stopping) return;
    stopping = true;
    cancel?.();
    return;
  }
  if (data.type !== 'start') return;
  const {id, files, regions, params, model, mode, devices, hostCores} = data;
  const send = (payload: object) => self.postMessage({id, ...payload});
  let analysisUrl: string;
  try {
    analysisUrl = URL.createObjectURL(new Blob([data.analysis], {type: 'text/javascript'}));
    scope.__deskWorkerSource = async () => analysisUrl;
    const costs: Record<string, CostSample> = data.costs ?? {};
    const measured: Record<string, CostSample> = {};
    budget = new BatchCpuBudget(cpuBudget(params.maxCpuCores, hostCores));
    budget.pressure(pressure.level, pressure.reason);
    const groups: Region[][] = [];
    const standard = regions.filter((r: Region) => r.params?.detectionMode !== 'micro_jitter');
    const jitter = regions.filter((r: Region) => r.params?.detectionMode === 'micro_jitter');
    if (standard.length) groups.push(standard);
    const pins = new Map<Region[], string>();
    if (jitter.length) {
      const file = files.find((f) => f.info && !f.error);
      const count = files.filter((f) => f.info && !f.error).length;
      let parts: ReturnType<typeof partitionRois<Region>>;
      if (
        file &&
        count === 1 &&
        jitter.length > 1 &&
        !params.maxMemoryMiB &&
        params.accelerator !== 'cpu' &&
        mode !== 'software'
      ) {
        const info = file.info;
        const key = workloadKey(
          info.width,
          info.height,
          params.interval,
          info.fps,
          jitter.map((r) =>
            [
              r.params?.detectionMode,
              Math.round(r.w * 1000),
              Math.round(r.h * 1000),
              JSON.stringify(r.params),
              r.targetTypes,
              r.targetColors,
            ].join('/'),
          ),
          JITTER_VERSION,
          mode + '/' + Boolean(params.disableLiteRt),
          budget.cores,
          params.maxMemoryMiB,
        );
        const selected = resolveSelectedAdapters(
          devices.filter((d) => !d.software),
          params.gpuSelection,
        ).adapters;
        const candidates: DeviceRate[] = selected.map((adapter) => ({
          domain: 'gpu' as const,
          id: adapter.id,
          adapter,
          rate: 0,
          startupMs: 0,
        }));
        if (params.accelerator !== 'gpu')
          candidates.push({domain: 'cpu', id: 'cpu', rate: 0, startupMs: 0});
        const known = candidates.flatMap((d) => {
          const m = costs[key + d.id];
          return usableCost(m) && Number.isFinite(m.decodeMsPerFrame)
            ? [{...d, ...m, decodeMsPerFrame: m.decodeMsPerFrame!}]
            : [];
        });
        parts = partitionRois(
          jitter,
          params.interval ? Math.ceil(info.duration / params.interval) : file.times!.length,
          eligibleDevices(known, params.accelerator, params.prioritySpeedRatio),
        );
      }
      if (parts)
        for (const part of parts) {
          groups.push(part.regions);
          pins.set(part.regions, part.device.id);
        }
      else groups.push(jitter);
    }
    if (!groups.length) throw Error('请启用检测区域');
    const states = new Map<number, TaskState>();
    const handles = new Map<number, ReturnType<typeof startTask>>();
    let cancelled = false,
      launched = 0,
      peakLanes = 0,
      peakThreads = 0,
      peakRam = 0,
      peakVram = 0;
    const began = performance.now();
    const hooks: TaskHooks = {
      batchStart: began,
      id,
      budget,
      gpuBudget(adapter) {
        let gpu = gpuBudgets.get(adapter);
        if (!gpu) {
          gpu = new BatchCpuBudget(Math.max(1, budget!.cores));
          gpu.pressure(pressure.level, pressure.reason);
          gpuBudgets.set(adapter, gpu);
        }
        return gpu;
      },
      hostCores,
      devices,
      profileGpu: data.profileGpu,
      gpuReason: data.gpuReason,
      costs,
      recordCost(key, sample) {
        costs[key] = measured[key] = sample;
      },
      log(entry) {
        send({type: 'log', entry});
      },
      transition(entry) {
        send({type: 'transition', entry});
      },
    };
    let snapshotSent = false;
    function publish(s: TaskState, costs?: Record<string, CostSample>) {
      send({type: 'state', state: {...s, snapshot: snapshotSent ? undefined : s.snapshot}, costs});
      snapshotSent = true;
    }
    async function finish(s: TaskState) {
      budget?.close();
      for (const gpu of gpuBudgets.values()) gpu.close();
      URL.revokeObjectURL(analysisUrl);
      if (s.events.length <= 128 && s.events.every((e) => e.targets.length <= 256)) {
        publish(s, measured);
        return;
      }
      const receive = (payload: object) =>
        new Promise<void>((resolve) => {
          acceptPage = resolve;
          send(payload);
        });
      // Bound the structured clone at both ends, even for one hours-long track.
      let page: {index: number; event?: MotionEvent; targets: MotionEvent['targets']}[] = [];
      let size = 0;
      for (let i = 0; i < s.events.length; i++) {
        const event = s.events[i];
        for (let offset = 0; offset < Math.max(1, event.targets.length); offset += 256) {
          const targets = event.targets.slice(offset, offset + 256);
          page.push({index: i, event: offset === 0 ? {...event, targets: []} : undefined, targets});
          size += targets.length + 1;
          if (size >= 512 || page.length >= 128) {
            await receive({type: 'events', page});
            page = [];
            size = 0;
          }
        }
      }
      if (page.length) await receive({type: 'events', page});
      acceptPage = undefined;
      publish({...s, events: [], elapsed: (performance.now() - began) / 1000}, measured);
    }
    function changed(i: number, state: TaskState) {
      states.set(i, state);
      const rows = [...states.values()];
      const terminal =
        rows.every((s) => terminalStatus(s.status)) && (cancelled || launched === groups.length);
      if (groups.length === 1) {
        if (terminal) finish(state);
        else publish(state);
        return;
      }
      const resources = {...state.resources};
      resources.jitterFiles = Object.assign({}, ...rows.map((s) => s.resources.jitterFiles));
      resources.jitterRegions = {};
      const fileRoutesSeen = new Set<string>();
      for (const row of rows)
        for (const [file, byRoi] of Object.entries(row.resources.jitterRegions ?? {})) {
          const combined = (resources.jitterRegions[file] ??= {});
          Object.assign(combined, byRoi);
          if (
            fileRoutesSeen.has(file) ||
            new Set(Object.values(combined).map((r) => r.backend)).size > 1
          )
            delete resources.jitterFiles[file];
          fileRoutesSeen.add(file);
        }
      resources.loadedGpus = [
        ...new Map(
          rows.flatMap((s) => (s.resources.loadedGpus ?? []).map((g) => [g.id, g] as const)),
        ).values(),
      ];
      resources.gpu = resources.loadedGpus.length > 0;
      resources.workByDevice = {};
      resources.stageTimes = {};
      for (const row of rows) {
        for (const [device, stats] of Object.entries(row.resources.workByDevice ?? {})) {
          const item = (resources.workByDevice[device] ??= {units: 0, samples: 0, elapsedMs: 0});
          item.units += stats.units;
          item.samples += stats.samples;
          item.elapsedMs += stats.elapsedMs;
          if (stats.firstStartMs !== undefined)
            item.firstStartMs = Math.min(item.firstStartMs ?? Infinity, stats.firstStartMs);
          if (stats.lastFinishMs !== undefined)
            item.lastFinishMs = Math.max(item.lastFinishMs ?? 0, stats.lastFinishMs);
        }
        for (const [name, ms] of Object.entries(row.resources.stageTimes ?? {}))
          resources.stageTimes[name] = (resources.stageTimes[name] ?? 0) + ms;
      }
      const activeLanes = rows.reduce((n, s) => n + s.activeLanes, 0),
        activeThreads = rows.reduce((n, s) => n + s.activeThreads, 0);
      peakLanes = Math.max(peakLanes, activeLanes);
      peakThreads = Math.max(peakThreads, activeThreads);
      const telemetry = {...state.telemetry, cpuThreads: activeThreads};
      for (const key of ['ramBytes', 'vramBytes', 'gpuSubmitsPerSec', 'cpuPercent'] as const)
        telemetry[key] = rows.reduce((n, s) => n + s.telemetry[key], 0);
      telemetry.cpuPercent = Math.min(100, telemetry.cpuPercent);
      telemetry.gpuActive = rows.some((s) => s.telemetry.gpuActive);
      telemetry.peakRamBytes = peakRam = Math.max(peakRam, telemetry.ramBytes);
      telemetry.peakVramBytes = peakVram = Math.max(peakVram, telemetry.vramBytes);
      const progress = state.files.map((f, n) => {
        const parts = rows.map((s) => s.files[n]);
        return {
          ...f,
          done: parts.reduce((sum, v) => sum + v.done, 0) / groups.length,
          complete: parts.length === groups.length && parts.every((v) => v.complete),
          error: parts.find((v) => v.error)?.error,
          shards: parts.reduce((sum, v) => sum + v.shards, 0),
          finished: parts.reduce((sum, v) => sum + v.finished, 0),
          active: parts.flatMap((v) => v.active ?? []),
        };
      });
      const failed = rows.every((s) => s.status === 'failed'),
        partial = cancelled || rows.some((s) => s.partial);
      const finalizing =
        !terminal &&
        !cancelled &&
        launched === groups.length &&
        rows.every((s) => terminalStatus(s.status) || s.phase === 'finalizing');
      const status = terminal
        ? cancelled
          ? 'cancelled'
          : failed
            ? 'failed'
            : 'done'
        : cancelled
          ? 'cancelling'
          : 'running';
      const events: MotionEvent[] = terminal
        ? rows
            .flatMap((s) => s.events)
            .sort(
              (a, b) =>
                a.fileId.localeCompare(b.fileId) || a.start - b.start || a.number - b.number,
            )
        : [];
      const domains = new Set(
        rows.flatMap((s) =>
          Object.keys(s.resources.workByDevice ?? {}).map((k) =>
            k === 'cpu' ? ('cpu' as const) : ('gpu' as const),
          ),
        ),
      );
      const snapshot = {
        ...state.snapshot,
        params: {...state.snapshot.params, maxMemoryMiB: params.maxMemoryMiB},
        regions: groups.flat().sort((a, b) => a.number - b.number),
      };
      const combined: TaskState = {
        ...state,
        snapshot,
        files: progress,
        status,
        phase: finalizing
          ? 'finalizing'
          : terminal && status === 'done' && partial
            ? 'partial'
            : status,
        eta: finalizing || status !== 'running' ? null : state.eta,
        elapsed: (performance.now() - began) / 1000,
        progress: rows.reduce((n, s) => n + s.progress, 0) / groups.length,
        resources,
        events,
        count: rows.reduce((n, s) => n + s.count, 0),
        message: terminal
          ? cancelled
            ? '任务已取消，已保留确认事件'
            : failed
              ? '分析失败'
              : partial
                ? '分析结束，部分文件未完成'
                : '分析完成'
          : cancelled
            ? '正在停止，正在整理已检测结果'
            : finalizing
              ? '正在汇总结果'
              : '正在分析',
        partial,
        coverage: rows.flatMap((s) => s.coverage),
        deviceAffinity:
          rows.some((s) => s.deviceAffinity === 'mixed') || domains.size > 1
            ? 'mixed'
            : domains.size === 1
              ? [...domains][0]
              : undefined,
        activeThreads,
        activeLanes,
        peakThreads,
        peakLanes,
        telemetry,
        accounted: rows.reduce(
          (n, s) => n + (s.status === 'running' ? s.accounted : s.telemetry.ramBytes),
          0,
        ),
        backends: {
          motion: [...new Set(rows.flatMap((s) => s.backends.motion))],
          inference: [...new Set(rows.flatMap((s) => s.backends.inference))],
        },
        gpuIslandStats: rows.flatMap((s) => s.gpuIslandStats ?? []),
        warnings: rows.flatMap((s) => s.warnings),
        faults: rows.flatMap((s) => s.faults),
      };
      if (terminal) finish(combined);
      else publish(combined);
    }
    function launch(i: number) {
      const sub = groups[i];
      launched++;
      const report = (state: TaskState) => {
        changed(i, state);
        if (
          params.maxMemoryMiB &&
          !cancelled &&
          launched < groups.length &&
          terminalStatus(state.status)
        )
          launch(launched);
      };
      try {
        let localParams = params;
        if (params.maxMemoryMiB && i) {
          const retained = [...states.values()].reduce((sum, s) => sum + s.telemetry.ramBytes, 0);
          const remaining = params.maxMemoryMiB - Math.ceil(retained / 1048576);
          if (remaining < 1) throw Error('结果证据达到批量分析内存预算');
          localParams = {...params, maxMemoryMiB: remaining};
        }
        const handle = startTask(files, sub, localParams, model, mode, report, {
          ...hooks,
          groupKey: String(i),
          pinnedDevice: pins.get(sub),
        });
        handles.set(i, handle);
      } catch (error) {
        if (groups.length === 1) throw error;
        // A group that cannot start must not discard other groups' evidence.
        const detail = sanitizeLogText(error, 512) ?? 'Worker error';
        hooks.log({
          category: 'task',
          level: 'error',
          event: 'task.group.error',
          taskId: id,
          messageZh: '区域组准备失败 · ' + detail,
          messageEn: 'Region group preparation failed · ' + detail,
        });
        report({
          ...emptyTask(taskSnapshot(id, files, sub, params, model, mode), hostCores),
          status: 'failed',
          phase: 'failed',
          partial: true,
          message: detail,
          faults: [{stage: 'preparing', regions: sub.map((r) => r.number), detail}],
        });
      }
    }
    cancel = () => {
      cancelled = true;
      budget?.pressure(0, '');
      for (const gpu of gpuBudgets.values()) gpu.pressure(0, '');
      for (const h of handles.values()) void h.cancel();
    };
    if (params.maxMemoryMiB) launch(0);
    else groups.forEach((_, i) => launch(i));
  } catch (e) {
    cancel?.();
    budget?.close();
    if (analysisUrl) URL.revokeObjectURL(analysisUrl);
    send({type: 'error', message: String((e as Error).message ?? e)});
  }
};
