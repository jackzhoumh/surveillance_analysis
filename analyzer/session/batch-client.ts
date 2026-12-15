import {snapshotRegion} from '../common/parameters';
import {CODEC_ASSETS, createWorker, inferenceAssets, MOTION_ASSETS, scope} from '../../base/assets';
import {detectCpuCores} from '../../config/defaults';
import {discoverAdapters} from '../../components/analysis/motion/webgpu';
import {logs} from '../../components/logging/store';
import {sanitizeLogText} from '../../components/logging/warnings';
import {settings} from '../../components/settings/cache';
import type {
  DecodeMode,
  ModelSpec,
  Params,
  Recording,
  Region,
} from '../../components/contracts/types';
import {observeForeground} from './foreground';
import {usableCost, type CostSample} from './routing';
import type {TaskState} from './task';
import {emptyTask, taskSnapshot, terminalStatus} from './task-state';

const COSTS = 'analysis.deviceCosts.v2';
export function startWorkerTask(
  files: Recording[],
  regions: Region[],
  params: Params,
  model: ModelSpec,
  mode: DecodeMode,
  update: (state: TaskState) => void,
  fail: (message: string) => void,
) {
  const id = crypto.randomUUID();
  const started = performance.now();
  const discovery = new AbortController();
  const enabled = regions.filter((r) => r.enabled).map((r) => snapshotRegion(r, params));
  const hasJitter = enabled.some((r) => r.params?.detectionMode === 'micro_jitter');
  const standard = enabled.some((r) => r.params?.detectionMode !== 'micro_jitter');
  const keys = [
    ...CODEC_ASSETS,
    ...(hasJitter ? ['jitter'] : []),
    ...(standard ? MOTION_ASSETS : []),
    ...(standard
      ? inferenceAssets(
          Boolean(model.liteBytes),
          params.accelerator !== 'cpu',
          params.disableLiteRt,
        )
      : []),
  ];
  const worker = createWorker('coordinator', keys);
  const stopObserving = observeForeground((level, reason) =>
    worker.postMessage({type: 'pressure', level, reason}),
  );
  let live = true,
    sent = false,
    progressAtStop: number | undefined;
  let latest: TaskState | undefined;
  const output: TaskState['events'] = [];
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  function close() {
    if (!live) return;
    live = false;
    discovery.abort();
    stopObserving();
    worker.terminate();
    resolveDone();
  }
  function finishEarly(status: 'cancelled' | 'failed', reason: string) {
    if (!live) return;
    close();
    const prior =
      latest ?? emptyTask(taskSnapshot(id, files, enabled, params, model, mode), detectCpuCores());
    const message = sanitizeLogText(reason, 512) ?? 'Worker error';
    const faults = prior.faults.slice();
    if (status === 'failed') {
      faults.push({stage: latest ? 'worker' : 'preparing', detail: message});
      logs().record({
        level: 'error',
        category: 'task',
        event: 'task.worker.error',
        taskId: id,
        messageZh: '分析任务异常 · ' + message,
        messageEn: 'Batch error · ' + message,
      });
    }
    update({
      ...prior,
      status,
      phase: status,
      message,
      faults,
      elapsed: (performance.now() - started) / 1000,
      eta: null,
      partial: true,
      activeLanes: 0,
      activeThreads: 0,
      files: prior.files.map((f) => ({...f, active: [], eta: undefined})),
    });
    if (status === 'failed') fail(message);
  }
  const epoch = settings().epoch;
  worker.onmessage = ({data}) => {
    if (!live || data.id !== id) return;
    if (data.type === 'events') {
      for (const row of data.page) {
        if (row.event) output[row.index] = row.event;
        output[row.index].targets.push(...row.targets);
      }
      setTimeout(() => {
        if (live) worker.postMessage({type: 'eventsReady'});
      }, 0);
      return;
    }
    if (data.type === 'state') {
      const state: TaskState = data.state;
      state.snapshot ??= latest!.snapshot;
      if (output.length) state.events = output;
      latest = state;
      if (progressAtStop !== undefined && !terminalStatus(state.status)) {
        state.progressAtStop = progressAtStop;
        state.status = 'cancelling';
        state.phase = 'cancelling';
        state.eta = null;
        state.message = '正在停止，正在整理已检测结果';
      }
      if (terminalStatus(state.status)) {
        if (data.costs && epoch === settings().epoch) {
          const old = settings().get<Record<string, CostSample>>(COSTS, {});
          const recent = Object.entries({...old, ...data.costs} as Record<string, CostSample>)
            .filter(([, v]) => usableCost(v))
            .sort(([, a], [, b]) => b.recorded - a.recorded)
            .slice(0, 128);
          settings().set(COSTS, Object.fromEntries(recent));
        }
        close();
      }
      update(state);
    } else if (data.type === 'log') logs().record(data.entry);
    else if (data.type === 'transition') logs().recordTransition(data.entry);
    else if (data.type === 'error') finishEarly('failed', data.message);
  };
  worker.onerror = (e) => {
    if (live) finishEarly('failed', e.message || '分析调度 Worker 异常');
  };
  void (async () => {
    const [analysis, adapters] = await Promise.all([
      scope.__deskWorkerBlob!('analysis'),
      params.accelerator === 'cpu' ? undefined : discoverAdapters({signal: discovery.signal}),
    ]);
    if (!live) return;
    worker.postMessage({
      type: 'start',
      id,
      files,
      regions: enabled,
      params,
      model,
      mode,
      analysis,
      profileGpu: new URL(location.href).searchParams.has('gpu-profile'),
      hostCores: detectCpuCores(),
      devices: adapters?.adapters ?? [],
      gpuReason: adapters?.diagnostic,
      costs: settings().get(COSTS, {}),
    });
    sent = true;
  })().catch((e) => {
    finishEarly('failed', String(e));
  });
  return {
    snapshot: {id},
    cancel() {
      if (live && progressAtStop === undefined) {
        progressAtStop = latest?.progress ?? 0;
        stopObserving();
        if (sent) {
          if (latest?.status === 'running') {
            latest = {
              ...latest,
              progressAtStop,
              status: 'cancelling',
              phase: 'cancelling',
              eta: null,
              message: '正在停止，正在整理已检测结果',
            };
            update(latest);
          }
          worker.postMessage({type: 'cancel'});
        } else {
          finishEarly('cancelled', '任务已取消，未开始检测');
        }
      }
      return done;
    },
  };
}
