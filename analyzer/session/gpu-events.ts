import type {GpuAdapterOption, MotionEvent} from '../../components/contracts/types';
import {GpuTracking} from '../../components/analysis/motion/gpu-tracking';
import type {TrackRoiInput} from '../../components/analysis/motion/tracker';
import {probeAdapter, waitForGpu} from '../../components/analysis/motion/webgpu';
import {STOP_IDLE_MS} from './stop-receipt';
import {attachSpanStatus} from '../../components/results/events';
import type {BatchCpuBudget} from './cpu-budget';

/** Finalization sees only ordered sample records. GPU contexts/frames never move between adapters. */
export async function finishGpuEvents(
  jobs: TrackRoiInput[],
  cpu: BatchCpuBudget,
  gpuFor: (id: string) => BatchCpuBudget,
  candidates: GpuAdapterOption[],
  preferred: Map<string, GpuAdapterOption>,
  errors: Map<string, string>,
  availableBytes: number,
  stopping = false,
) {
  // Each readback is independent. A long sequence of successful readbacks
  // must never consume a single, shared shutdown deadline.
  function guarded<T>(pending: Promise<T>, late?: (v: T) => void) {
    return stopping ? waitForGpu(pending, undefined, late, STOP_IDLE_MS) : pending;
  }
  const files = new Map<string, TrackRoiInput[]>();
  for (const job of jobs) {
    const rows = files.get(job.fileId);
    if (rows) rows.push(job);
    else files.set(job.fileId, [job]);
  }
  const events: MotionEvent[] = [];
  for (const [fileId, rows] of files) {
    const first = preferred.get(fileId);
    const devices = first ? [first, ...candidates.filter((d) => d.id !== first.id)] : candidates;
    let failure = '没有可用的物理 WebGPU 适配器';
    let complete = false;
    for (const adapter of devices) {
      const gpu = gpuFor(adapter.id),
        id = rows[0].taskId + '/' + fileId + '/' + rows[0].roi.id + '/tracking';
      const acquire = async () => {
        await new Promise<void>((resolve) => gpu.acquire(id, resolve));
        await new Promise<void>((resolve) => cpu.acquire(id, resolve));
      };
      async function wait<T>(submitted: Promise<T>) {
        cpu.release(id);
        try {
          return await guarded(submitted);
        } finally {
          gpu.release(id);
          await acquire();
        }
      }
      let device: any, reducer: GpuTracking | undefined;
      await acquire();
      try {
        const matched = await guarded(probeAdapter(false, adapter));
        if (!matched.adapter || matched.diagnostic.code !== 'ready')
          throw Error(matched.diagnostic.code);
        device = await guarded<any>(matched.adapter.requestDevice(), (late) => late.destroy());
        reducer = await guarded(GpuTracking.open(device, availableBytes), (late) => late.close());
        const found: MotionEvent[] = [];
        for (const row of rows) {
          for (const event of await reducer.events(row, wait))
            found.push(attachSpanStatus(event, row.pureMotionSpans ?? []));
        }
        for (const event of found) events.push(event);
        complete = true;
        break;
      } catch (error) {
        failure = adapter.label + ' · ' + (error instanceof Error ? error.message : String(error));
      } finally {
        reducer?.close();
        device?.destroy();
        cpu.release(id);
        gpu.release(id);
      }
    }
    if (!complete) errors.set(fileId, 'GPU 事件追踪 · ' + failure);
  }
  return events;
}
