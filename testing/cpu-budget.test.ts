import assert from 'node:assert/strict';
import {test} from 'node:test';
import {BatchCpuBudget, eligibleDevices} from '../analyzer/session/cpu-budget.ts';

test('one batch shares FIFO CPU grants across motion, jitter, and GPU host work', () => {
  const b = new BatchCpuBudget(2),
    runs: string[] = [];
  for (const id of ['motion', 'jitter', 'gpu']) b.acquire(id, () => runs.push(id));
  assert.deepEqual(runs, ['motion', 'jitter']);
  b.pressure(3, 'input');
  b.release('jitter');
  b.release('motion');
  assert.equal(runs.length, 2);
  b.pressure(1, 'playback');
  assert.deepEqual(runs, ['motion', 'jitter', 'gpu']);
  assert.equal(b.peak, 2);
  b.close();
});
test('the relative floor applies after mode filtering, with equality and a 5% tie band', async () => {
  const {devicePlan} = await import('../analyzer/session/routing.ts');
  const gpu = {id: 'a', domain: 'gpu' as const, rate: 100, startupMs: 0};
  const cpu = {id: 'cpu', domain: 'cpu' as const, rate: 50, startupMs: 0};
  const weak = {...gpu, id: 'b', rate: 49.99};
  for (const mode of ['gpu_preferred', 'cpu_preferred', 'hybrid'] as const) {
    assert.deepEqual(eligibleDevices([cpu, weak, gpu], mode, 2), [gpu, cpu]);
    assert.deepEqual(
      devicePlan([cpu, weak, gpu], mode, 2, 6, 6).map((d) => d.lanes),
      [4, 2],
    );
    assert.deepEqual(eligibleDevices([gpu, cpu], mode, 1.99), [gpu]);
  }
  const near = {...cpu, rate: 95};
  assert.deepEqual(eligibleDevices([near, gpu], 'cpu_preferred', 2), [near, gpu]);
  assert.deepEqual(eligibleDevices([near, gpu], 'gpu_preferred', 2), [gpu, near]);
  assert.deepEqual(eligibleDevices([gpu, weak, cpu], 'gpu', 2), [gpu]);
  assert.deepEqual(eligibleDevices([gpu, weak, cpu], 'cpu', 2), [cpu]);
  assert.deepEqual(eligibleDevices([cpu], 'gpu', 1), []);
  assert.deepEqual(eligibleDevices([weak, {...gpu, rate: Infinity}], 'gpu', 2), [weak]);
  assert.deepEqual(eligibleDevices([cpu], 'gpu_preferred', 2), [cpu]);
});

test('native CPU threads acquire an indivisible weighted grant and release it before another group starts', () => {
  const b = new BatchCpuBudget(3);
  const active: string[] = [];
  b.acquire('inference', () => active.push('inference'), 2);
  b.acquire('reference', () => active.push('reference'));
  b.acquire('tracking', () => active.push('tracking'), 2);
  assert.deepEqual(active, ['inference', 'reference']);
  b.release('inference');
  assert.equal(active.at(-1), 'tracking');
  assert.equal(b.peak, 3);
  b.close();
});

test('ROI split charges duplicate decoding and startup to both devices', async () => {
  const {partitionRois} = await import('../analyzer/session/routing.ts');
  const regions = [
    {w: 0.5, h: 0.5},
    {w: 0.5, h: 0.5},
  ];
  const cpu = {id: 'cpu', domain: 'cpu' as const, rate: 100, startupMs: 0, decodeMsPerFrame: 1};
  const gpu = {id: 'gpu', domain: 'gpu' as const, rate: 120, startupMs: 0, decodeMsPerFrame: 1};
  assert.equal(partitionRois(regions, 100, [cpu, gpu])?.length, 2);
  assert.equal(
    partitionRois(regions, 100, [
      {...cpu, decodeMsPerFrame: 10},
      {...gpu, decodeMsPerFrame: 1000 / 120},
    ]),
    undefined,
  );
});

test('time-grid acceleration preserves VFR ownership, duplicate timestamps and boundary equality', async () => {
  const {sampleTimes} = await import('../media/indexing/samples.ts');
  const pts = Float64Array.of(0, 0, 0.03999999, 0.13, 0.13000008, 0.5, 1.72, 1.72, 2.031);
  for (const interval of [0.001, 0.01, 0.04, 0.05, 0.13, 0.2, 0.26, 0.5, 1, 5]) {
    const expected: number[] = [];
    for (let n = 0; n < Math.ceil(2.2 / interval); n++) {
      const target = n * interval;
      const value = pts.filter((p) => p <= target + 1e-7).at(-1) ?? pts[0];
      if (!expected.length || expected.at(-1) !== value) expected.push(value);
    }
    assert.deepEqual([...sampleTimes(pts, 2.2, interval)], expected);
  }
});

test('measured four-to-one devices cover the recording once and finish within a tail chunk', async () => {
  const {DynamicShardScheduler} = await import('../analyzer/session/scheduler.ts');
  const schedule = Float64Array.from({length: 1000}, (_, i) => i);
  const recording = {
    id: 'movie',
    info: {duration: 1000, fps: 1},
  } as import('../components/contracts/types').Recording;
  const rates = [4, 1];
  const scheduler = new DynamicShardScheduler({
    interval: 1,
    prioritySpeedRatio: 4,
    totalLanes: 2,
    files: [{r: recording, schedule}],
    islands: rates.map((rate, i) => ({
      gpuId: i ? 'cpu' : 'gpu',
      label: i ? 'CPU' : 'GPU',
      rank: i,
      lanes: 1,
      weight: rate / 5,
      initialVideoRate: rate,
    })),
  });
  const active: {
    i: number;
    time: number;
    job: NonNullable<ReturnType<typeof scheduler.nextChunk>>;
  }[] = [];
  const ends = [0, 0];
  const covered = new Uint8Array(schedule.length);
  function launch(i: number, now: number) {
    const job = scheduler.nextChunk(i, now * 1000);
    if (job) active.push({i, time: now + (job.end - job.begin) / rates[i], job});
  }
  launch(0, 0);
  launch(1, 0);
  while (active.length) {
    active.sort((a, b) => a.time - b.time);
    const {i, time, job} = active.shift()!;
    for (let n = job.from; n < job.to; n++) covered[n]++;
    scheduler.completeChunk(i, job, (job.end - job.begin) / rates[i]);
    ends[i] = time;
    launch(i, time);
  }
  assert.ok(covered.every((count) => count === 1));
  assert.ok(Math.abs(ends[0] - ends[1]) < 25, JSON.stringify(ends));
  assert.ok(Math.max(...ends) < 225, JSON.stringify(ends));
});

test('live slowdowns stop new assignments and allow recovery without abandoning the tail', async () => {
  const {DynamicShardScheduler} = await import('../analyzer/session/scheduler.ts');
  const schedule = Float64Array.from({length: 1000}, (_, i) => i);
  const scheduler = new DynamicShardScheduler({
    interval: 1,
    totalLanes: 2,
    prioritySpeedRatio: 2,
    files: [
      {
        r: {
          id: 'sample',
          info: {duration: 1000, fps: 1},
        } as import('../components/contracts/types').Recording,
        schedule,
      },
    ],
    islands: [10, 5].map((initialVideoRate, rank) => ({
      gpuId: String(rank),
      label: String(rank),
      rank,
      lanes: 1,
      weight: 1,
      initialVideoRate,
    })),
  });
  const a = scheduler.nextChunk(0, 0)!;
  const b = scheduler.nextChunk(1, 0)!;
  assert.ok(a && b);
  scheduler.completeChunk(1, b, (b.to - b.from) / 4);
  assert.equal(scheduler.nextChunk(1, 1), null);
  scheduler.completeChunk(0, a, (a.to - a.from) / 6);
  assert.ok(scheduler.nextChunk(1, 2));
  scheduler.deviceLost(0);
  assert.equal(scheduler.nextChunk(0, 3), null);
  assert.ok(scheduler.nextChunk(1, 3));
});
