import assert from 'node:assert/strict';
import test from 'node:test';
import {DEFAULT_PARAMS} from '../config/defaults.ts';
import {EvidenceLog} from '../components/results/evidence.ts';
import {buildExportCsvText} from '../components/results/events.ts';
import {parseImportedCsvText, parseImportedJsonText} from '../components/results/import.ts';
import {DynamicShardScheduler} from '../analyzer/session/scheduler.ts';
import {allocate} from '../analyzer/common/resources.ts';
import {analysisRegions} from '../analyzer/common/regions.ts';
import type {
  Recording,
  Snapshot,
  ModelSpec,
  Region,
  MotionEvent,
  JitterRoute,
} from '../components/contracts/types.ts';

const roi: Region = {
  id: 'r',
  number: 1,
  enabled: true,
  name: 'ROI',
  x: 0,
  y: 0,
  w: 1,
  h: 1,
  params: {detectionMode: 'micro_jitter', recallMode: 'balanced'},
};
const rec = (id: string): Recording =>
  ({
    id,
    file: new File(['data'], id),
    keys: [],
    times: Float64Array.from({length: 140}, (_, i) => i),
    info: {width: 128, height: 128, duration: 140, fps: 1, timeBase: 0.001},
  }) as unknown as Recording;
const model = {id: 'test', byteLength: 800000000, size: 640, digest: 'm'} as ModelSpec;

test('whole recordings keep one ordered worker job, supersede only the failed generation', () => {
  const files = [rec('a'), rec('b')].map((r) => ({r, schedule: r.times!}));
  const scheduler = new DynamicShardScheduler({
    files,
    wholeFiles: true,
    totalLanes: 5,
    interval: 0,
    islands: [],
  });
  const a = scheduler.nextChunk(0)!,
    b = scheduler.nextChunk(0)!;
  assert.deepEqual([a.from, a.to, b.from, b.to], [0, 140, 0, 140]);
  assert.equal(scheduler.nextChunk(0), null);
  scheduler.abortChunk(0, a.id);
  assert.ok(scheduler.restartFile(a));
  const retry = scheduler.nextChunk(0)!;
  assert.equal(retry.r.id, a.r.id);
  assert.notEqual(retry.id, a.id);
  assert.ok(!scheduler.restartFile(a));
  scheduler.completeChunk(0, b, 1);
  assert.ok(scheduler.fileJobs(b.r.id).some((j) => j.id === b.id));
  const resources = allocate(
    files.map((f) => f.r),
    model,
    {...DEFAULT_PARAMS, maxMemoryMiB: 240},
    {cpuCores: 8, jitter: {only: true, cpuBytes: 1 << 20, hostBytes: 1 << 20, gpuBytes: 1 << 20}},
  );
  assert.equal(resources.inferenceWorkers, 0);
  assert.equal(resources.inferenceHeap, 0);
  assert.equal(resources.opencv, false);
});

test('GPU replay replaces only its own file and ignores old checkpoints', () => {
  const journal = new EvidenceLog('t', [roi], Infinity, {params: DEFAULT_PARAMS});
  function start(file: string, attempt: string, first: number) {
    journal.open(attempt, file, file, 0, 4);
    const event = {
      id: file + 'e',
      fileName: file,
      fileId: file,
      roiId: 'r',
      roiName: 'R',
      number: 1,
      start: first,
      end: 3,
      targets: [],
    } as MotionEvent;
    journal.apply({
      type: 'jitter_event',
      taskId: 't',
      shardId: attempt,
      sequence: 1,
      event,
      closed: false,
    });
  }
  start('a', 'g', 0);
  start('b', 'other', 1);
  const bytes = journal.bytes;
  journal.discardFile('a');
  start('a', 'cpu', 2);
  assert.equal(journal.bytes, bytes);
  assert.equal(
    journal.apply({
      type: 'motion',
      n: 1,
      time: 1,
      positive: ['r'],
      backend: 'GPU',
      taskId: 't',
      shardId: 'g',
      sequence: 2,
    }),
    false,
  );
  assert.equal(journal.count(0.5), 2);
  assert.deepEqual(
    journal
      .finish(
        0.5,
        true,
        new Map([
          ['a', 4],
          ['b', 4],
        ]),
      )
      .map((e) => [e.fileId, e.start, e.truncatedEnd]),
    [
      ['a', 2, true],
      ['b', 1, true],
    ],
  );
});

test('schema 3 and CSV preserve per-file jitter provenance and historical recall settings', () => {
  const historicalRoute: JitterRoute = {
    version: 'q31-lk-peaks-1',
    backend: 'cpu',
    decoder: 'ffmpeg-wasm',
    fallback: 'input mismatch',
    verifiedFrames: 0,
    inputCheckMs: 0,
    readbackBytes: 0,
    peakVramBytes: 0,
  };
  const currentRoute: JitterRoute = {
    version: historicalRoute.version,
    backend: 'webgpu',
    decoder: 'webcodecs-hardware-preferred',
    verifiedFrames: 14,
    grayMismatchFrames: 3,
    firstGrayMismatchSample: 0,
    inputCheckMs: 10,
    readbackBytes: 12,
    peakVramBytes: 98304,
  };
  const replayRoute: JitterRoute = {
    ...historicalRoute,
    fallback: 'GPU device lost',
    gpuAttempt: {
      verifiedFrames: 6,
      grayMismatchFrames: 2,
      firstGrayMismatchSample: 0,
      inputCheckMs: 5,
      readbackBytes: 4,
      peakVramBytes: 98304,
    },
  };
  const snapshot = {
    id: 't',
    created: '',
    inputs: [{id: 'file', name: 'clip.mp4', bytes: 7}],
    files: ['file'],
    regions: [roi],
    params: {...DEFAULT_PARAMS, recallMode: 'balanced'},
    model,
    mode: 'auto',
  } as Snapshot;
  const event: MotionEvent = {
    id: 'one',
    fileId: 'file',
    fileName: 'clip.mp4',
    roiId: 'r',
    roiName: 'ROI',
    number: 1,
    start: 1,
    end: 2,
    targets: [],
    jitterMetrics: {
      kind: 'jitter',
      peakShiftPx: 1,
      residualShiftPx: 0,
      oscillationCount: 3,
      haloGuarded: true,
    },
  };
  for (const route of [historicalRoute, currentRoute, replayRoute]) {
    const outcome = {status: 'done', partial: false, resources: {jitterFiles: {file: route}}};
    const json = parseImportedJsonText(
      JSON.stringify({schema: 3, snapshot, events: [event], ...outcome}),
    );
    const csv = parseImportedCsvText(buildExportCsvText([event], snapshot, outcome));
    assert.deepEqual(json.jitterFiles?.file, route);
    assert.deepEqual(csv.jitterFiles?.file, route);
    assert.equal(json.snapshot.params.recallMode, 'balanced');
    assert.equal(json.snapshot.regions[0].params?.recallMode, 'balanced');
    assert.equal(analysisRegions(json.snapshot.regions)[0].params?.recallMode, undefined);
  }
  const perRegion = {r: currentRoute, second: historicalRoute};
  const twoEvents = [event, {...event, id: 'two', roiId: 'second', roiName: 'Other', number: 2}];
  const summary = {
    cpuLimit: 2,
    peakCpuPermits: 2,
    foregroundWaitMs: 175,
    workByDevice: {
      cpu: {units: 1, samples: 17, elapsedMs: 205, firstStartMs: 3, lastFinishMs: 208},
    },
    stageTimes: {decodeMs: 23},
  };
  const outcome = {
    status: 'done',
    partial: false,
    resources: {...summary, jitterRegions: {file: perRegion}},
  };
  const mixedJson = parseImportedJsonText(
    JSON.stringify({schema: 3, snapshot, events: twoEvents, ...outcome}),
  );
  const mixedCsv = parseImportedCsvText(buildExportCsvText(twoEvents, snapshot, outcome));
  assert.deepEqual({...mixedJson.jitterRegions?.file}, perRegion);
  assert.deepEqual({...mixedCsv.jitterRegions?.file}, perRegion);
  assert.equal(mixedCsv.jitterFiles?.file, undefined);
  assert.deepEqual(mixedJson.batchSummary, summary);
});
