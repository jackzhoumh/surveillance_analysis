import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkBytes, MODEL_LIMIT, safePart} from '../components/model_store/limits.ts';
import {EvidenceLog} from '../components/results/evidence.ts';
import {allocate, MIB} from '../analyzer/common/resources.ts';
import {DEFAULT_PARAMS, cpuBudget, defaultConcurrency, defaultParams, restoreParams} from '../config/defaults.ts';
import {keysForRange} from '../media/indexing/samples.ts';
import {lastAt} from '../base/time.ts';
import type {Checkpoint} from '../analyzer/common/protocol.ts';
import type {ModelSpec, Recording} from '../components/contracts/types.ts';

test('decimal limits apply to the whole model, including unknown-length chunks', () => {
  for (const limit of [MODEL_LIMIT]) {
    assert.equal(checkBytes(1000, limit - 1001, limit), limit - 1);
    assert.throws(() => checkBytes(1000, limit - 1000, limit));
    assert.throws(() => checkBytes(limit - 1, 2, limit));
  }
  assert.equal(checkBytes(0, 90_000_000), 90_000_000);
  assert.equal(checkBytes(0, MODEL_LIMIT, Infinity), MODEL_LIMIT);
  for (const path of ['../weight', '/abs', 'x//b', 'a\\b']) assert.throws(() => safePart(path));
  assert.deepEqual(safePart('tensor/weights.data'), ['tensor', 'weights.data']);
});
test('CPU budget reserves one foreground and two OS cores and respects finite memory', () => {
  const files = [{info:{width:320,height:180,duration:8,fps:10},keys:[{time:0,pos:0}],times:new Float64Array(80)}] as Recording[];
  const model={size:416, byteLength:1031424} as ModelSpec;
  assert.equal(DEFAULT_PARAMS.maxCpuCores,0);
  assert.equal(DEFAULT_PARAMS.accelerator,'hybrid');
  for (const [cores,expected] of [[1,1],[2,1],[3,1],[4,1],[5,2],[8,5],[24,21]]) {
    assert.equal(cpuBudget(0,cores),expected);
    assert.equal(cpuBudget(200,cores),expected);
    const plan=allocate(files,model,{...DEFAULT_PARAMS,accelerator:'cpu'},{cpuCores:cores});
    assert.equal(plan.cpuLimit,expected);
    assert.ok(plan.lanes<=expected);
  }
  assert.equal(cpuBudget(7,8),5);
  const capped=allocate(files,model,{...DEFAULT_PARAMS,maxCpuCores:2,maxMemoryMiB:384});
  assert.ok(capped.reserved<=384*MIB);
  assert.throws(()=>allocate(files,model,{...DEFAULT_PARAMS,maxMemoryMiB:1}),/预算不足/);
});
test('cancel merges adjacent shards before threshold, retains pending recognition, and never bridges a gap', () => {
  const roi = {id: 'r', number: 1, name: '入口', enabled: true, x: 0, y: 0, w: 1, h: 1};
  const log = new EvidenceLog('t', [roi], 1e6);
  for (const [id, from] of [
    ['a', 0],
    ['b', 2],
    ['c', 6],
  ] as const)
    log.open(id, 'f', 'sample', from);
  function emit(shardId: string, sequence: number, e: object) {
    return log.apply({taskId: 't', shardId, sequence, ...e} as Checkpoint);
  }
  emit('b', 1, {type: 'motion', n: 2, time: 1, positive: ['r'], backend: 'CPU'});
  emit('a', 1, {type: 'motion', n: 0, time: 0, positive: [], backend: 'CPU'});
  emit('a', 2, {type: 'motion', n: 1, time: 0.5, positive: ['r'], backend: 'CPU'});
  emit('a', 3, {type: 'classified', n: 1, roiId: 'r', targets: [], backend: 'CPU'});
  emit('c', 1, {type: 'motion', n: 6, time: 3, positive: ['r'], backend: 'CPU'});
  assert.equal(
    emit('b', 1, {type: 'motion', n: 2, time: 1, positive: ['r'], backend: 'CPU'}),
    false,
  );
  const counts = new Map([['f', 10]]);
  const confirmed = log.finish(0.5, true, counts);
  assert.equal(confirmed.length, 1);
  assert.deepEqual(
    [
      confirmed[0].start,
      confirmed[0].end,
      confirmed[0].truncatedStart,
      confirmed[0].truncatedEnd,
      confirmed[0].recognitionIncomplete,
    ],
    [0.5, 1, false, true, true],
  );
  assert.equal(log.finish(0.501, true, counts).length, 0);
  assert.equal(log.finish(0, true, counts).length, 2);
  emit('b', 2, {type: 'classified', n: 2, roiId: 'r', targets: [], backend: 'CPU'});
  emit('b', 3, {type: 'motion', n: 3, time: 1.5, positive: [], backend: 'CPU'});
  const closed = log.finish(0.5, true, counts)[0];
  assert.equal(closed.truncatedEnd, false);
  assert.equal(closed.recognitionIncomplete, false);
  assert.equal(log.coverage().length, 2);
});

test('legacy settings migrate once and results can restore older snapshots', () => {
  assert.equal(restoreParams({accelerator:'auto',maxThreads:0,concurrency:5},8).accelerator,'gpu_preferred');
  assert.equal(restoreParams({maxThreads:0,concurrency:5},8).maxCpuCores,0);
  assert.equal(restoreParams({maxThreads:3,concurrency:2},8).maxCpuCores,2);
  assert.equal(restoreParams({maxCpuCores:0,maxThreads:3,concurrency:2},8).maxCpuCores,0);
  assert.equal(restoreParams({accelerator:'cpu'},8).accelerator,'cpu');
});
test('keysForRange slices shard keyframes without altering lastAt lookups and EvidenceLog caches count accurately', () => {
  const keys = Array.from({length: 500}, (_, i) => ({time: 2 + i * 2, pos: i * 65536}));
  for (const [start, end] of [
    [0, 5],
    [2, 10],
    [101.5, 199.2],
    [990, 1020],
  ]) {
    const sliced = keysForRange(keys, start, end);
    assert.ok(sliced.length < keys.length);
    for (let t = start; t <= end; t += 0.7) {
      const fullIdx = lastAt(keys, t, (k) => k.time);
      const partIdx = lastAt(sliced, t, (k) => k.time);
      assert.deepEqual(
        partIdx < 0 ? null : sliced[partIdx],
        fullIdx < 0 ? null : keys[fullIdx],
        `mismatch at t=${t} for [${start}, ${end}]`,
      );
    }
  }

  const roi = {id: 'r', number: 1, name: 'R1', enabled: true, x: 0, y: 0, w: 1, h: 1};
  const log = new EvidenceLog('t', [roi], Infinity);
  log.open('s', 'f', 'clip.mp4', 0, 20);
  let seq = 0;
  const push = (n: number, time: number, pos: boolean) =>
    log.apply({
      taskId: 't',
      shardId: 's',
      sequence: ++seq,
      type: 'motion',
      n,
      time,
      positive: pos ? ['r'] : [],
      backend: 'CPU',
    });
  push(0, 0, false);
  assert.equal(log.count(1), 0);
  push(1, 0.5, true);
  assert.equal(log.count(1), 0);
  assert.equal(log.count(0), 1);
  push(2, 1.5, true);
  assert.equal(log.count(1), 1);
  push(3, 2.0, false);
  assert.equal(log.count(1), 1);
  push(4, 2.5, false);
  assert.equal(log.count(1), 1);
});
