import test from 'node:test';
import assert from 'node:assert/strict';
import {cameraKey, clipsFor, locate, atWall, plotEvents} from '../media/playlist/groups.ts';
import {mainColors, movingBox, matchesTarget} from '../components/analysis/motion/target-colors.ts';
import {recommendationPages} from '../components/model_store/directory.ts';
import {EvidenceLog} from '../components/results/evidence.ts';
import {
  nextSelectedAfterRemove,
  normalizeRegions,
  resolveSelectedRegion,
} from '../analyzer/common/regions.ts';
import type {Recording, Region, MotionEvent} from '../components/contracts/types';
import type {Evidence} from '../analyzer/common/protocol';
const region: Region = {id: 'r', number: 1, name: '入口', enabled: true, x: 0, y: 0, w: 1, h: 1};
const box = {x: 0.1, y: 0.1, w: 0.8, h: 0.8};
test('camera clips compact gaps, trim overlaps, and preserve the owning file of an event', () => {
  const file = (id: string, wall: number | null, duration: number, camera = 'A') =>
    ({id, camera, file: {name: id}, info: {wall, duration}}) as Recording;
  const files = [
    file('c', 40000, 5),
    file('b', 5000, 10),
    file('a', 0, 10),
    file('covered', 2000, 2),
    file('other', 0, 12, 'B'),
    file('unknown', null, 2),
  ];
  const clips = clipsFor(files, 'A');
  assert.deepEqual(
    clips.map((c) => [c.record.id, c.input, c.start, c.end]),
    [
      ['a', 0, 0, 10],
      ['b', 5, 10, 15],
      ['c', 0, 15, 20],
      ['unknown', 0, 20, 22],
    ],
  );
  assert.equal(locate(clips, 10)?.local, 5);
  assert.equal(locate(clips, 15)?.clip.record.id, 'c');
  assert.equal(atWall(clips, 30000), null);
  assert.equal(atWall(clips, 41000), 16);
  const evt = {id: 'e', fileId: 'covered', start: 0, end: 1} as MotionEvent;
  assert.deepEqual(plotEvents([evt], files, clips, 'A'), [{...evt, start: 2, end: 3}]);
  assert.equal(
    cameraKey('CamA_20010203175531.mp4', 'folder/CamA_20010203175531.mp4', 'id'),
    'CamA',
  );
});
test('conditional boxes observe their own motion and major colors, including two-color clothing', () => {
  const w = 30,
    rgba = new Uint8ClampedArray(w * w * 4),
    mask = new Uint8Array(w * w);
  for (let y = 0; y < w; y++)
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      rgba[p + (y < w / 2 ? 0 : 2)] = 240;
      rgba[p + 3] = 255;
      mask[y * w + x] = x < 2 ? 1 : 0;
    }
  const change = {mask, w, h: w, active: true};
  assert.equal(movingBox(box, change), false);
  for (let y = 4; y < 22; y++) mask[y * w + 10] = 1;
  assert.equal(movingBox(box, change), true);
  const colors = mainColors(rgba, w, region, box, change);
  assert.deepEqual(new Set(colors.map((c) => c.name)), new Set(['红', '蓝']));
  const filter = {
    ...region,
    targetTypes: ['group:行人', 'class:bicycle'],
    targetColors: ['红', '绿'],
  };
  assert.ok(matchesTarget(filter, 'person', colors));
  assert.ok(!matchesTarget(filter, 'car', colors));
  assert.ok(!matchesTarget(filter, 'person', [{name: '黑', share: 1}]));
});
test('cancel excludes pending filtered samples while retaining ordinary raw motion', () => {
  const filtered = {...region, id: 'filtered', targetColors: ['红']};
  const log = new EvidenceLog('t', [region, filtered], Infinity);
  log.open('s', 'f', 'sample', 0);
  let sequence = 0;
  const add = (m: Evidence) => log.apply({...m, shardId: 's', taskId: 't', sequence: ++sequence});
  for (let n = 0; n < 3; n++) {
    add({type: 'motion', n, time: n, positive: ['r'], pending: ['filtered'], backend: 'CPU'});
    if (n < 2)
      add({
        type: 'classified',
        roiId: 'filtered',
        n,
        targets: [
          {...box, time: n, label: 'person', confidence: 0.9, colors: [{name: '红', share: 1}]},
        ],
        backend: 'CPU',
      });
  }
  const result = log.finish(1, true, new Map([['f', 4]]));
  assert.equal(result.find((e) => e.roiId === 'r')?.end, 2);
  const hit = result.find((e) => e.roiId === 'filtered');
  assert.equal(hit?.end, 1);
  assert.equal(hit?.truncatedEnd, true);
  assert.equal(hit?.recognitionIncomplete, false);
});
test('all responsive pages have two to ten items without losing or duplicating a model', () => {
  const entries = Array.from({length: 10}, (_, i) => i);
  for (let size = 1; size <= 12; size++) {
    const pages = recommendationPages(entries, size);
    assert.deepEqual(pages.flat(), entries);
    assert.ok(pages.every((p) => p.length >= 2 && p.length <= Math.min(10, Math.max(2, size))));
  }
});
test('dynamic shard extension deduplicates crossing overlaps, stitches long events, and keeps coverage exact on cancel', () => {
  const r2: Region = {id: 'r2', number: 2, name: '车道', enabled: true, x: 0, y: 0, w: 1, h: 1};
  const log = new EvidenceLog('t', [region, r2], Infinity);
  log.open('s0', 'f', 'clip.mp4', 0, 5);
  log.open('s1', 'f', 'clip.mp4', 5, 12);
  let seq0 = 0,
    seq1 = 0;
  const emit0 = (m: Evidence) => log.apply({...m, shardId: 's0', taskId: 't', sequence: ++seq0});
  const emit1 = (m: Evidence) => log.apply({...m, shardId: 's1', taskId: 't', sequence: ++seq1});
  const carAt = (n: number, x: number) => ({
    x,
    y: 0.2,
    w: 0.2,
    h: 0.2,
    time: n * 0.1,
    label: 'car',
    confidence: 0.9,
  });

  // Shard 0: active at n=3,4 then dynamically extends n=5,6,7 and closes cleanly at n=8
  for (let n = 0; n < 5; n++) {
    const pos = n >= 3 ? ['r'] : [];
    emit0({type: 'motion', n, time: n * 0.1, positive: pos, backend: 'CPU'});
    if (pos.length)
      emit0({
        type: 'classified',
        n,
        roiId: 'r',
        targets: [carAt(n, 0.1 + n * 0.05)],
        motionMetrics: [{n, zp: 0.5, zr: 0.4, cohFlow: 2.1}],
        backend: 'CPU',
      });
  }
  for (let n = 5; n <= 8; n++) {
    const pos = n <= 7 ? ['r'] : [];
    emit0({
      type: 'motion',
      n,
      time: n * 0.1,
      positive: pos,
      extended: true,
      activeRois: ['r'],
      backend: 'CPU',
    });
    if (pos.length)
      emit0({
        type: 'classified',
        n,
        roiId: 'r',
        targets: [carAt(n, 0.1 + n * 0.05)],
        motionMetrics: [{n, zp: 0.5, zr: 0.4, cohFlow: 2.2}],
        extended: true,
        backend: 'CPU',
      });
  }

  // Before shard 1 runs (simulating partial cancellation): full-ROI coverage ends at 4,
  // while r's explicitly closed crossing span is NOT truncatedEnd.
  assert.deepEqual(
    log.coverage().map((c) => [c.first, c.last]),
    [[0, 4]],
  );
  const partialEvents = log.finish(0.3, true, new Map([['f', 12]]));
  assert.equal(partialEvents.length, 1);
  assert.equal(partialEvents[0].truncatedEnd, false);

  // Shard 1 emits duplicate prefix [5, 7] and continues to [8, 10] (simulating >maxExtend stitch)
  for (let n = 5; n <= 11; n++) {
    const pos = n <= 10 ? ['r'] : [];
    emit1({type: 'motion', n, time: n * 0.1, positive: pos, backend: 'CPU'});
    if (pos.length)
      emit1({
        type: 'classified',
        n,
        roiId: 'r',
        targets: [carAt(n, 0.1 + n * 0.05)],
        motionMetrics: [{n, zp: 0.5, zr: 0.4, cohFlow: 2.0}],
        backend: 'CPU',
      });
  }
  assert.equal(log.count(0.4), 1);
  const doneEvents = log.finish(0.4, false, new Map([['f', 12]]));
  assert.equal(doneEvents.length, 1);
  assert.ok(Math.abs(doneEvents[0].start - 0.3) < 1e-9);
  assert.ok(Math.abs(doneEvents[0].end - 1.0) < 1e-9);
  // 8 unique frames (3..10): 3..7 from shard 0 + 8..10 stitched from shard 1, zero duplicates.
  assert.equal(doneEvents[0].targets.length, 8);
  assert.deepEqual(
    doneEvents[0].targets.map((t) => Math.round(t.time * 10)),
    [3, 4, 5, 6, 7, 8, 9, 10],
  );
});
test('persisted ROI normalization, auto-selection on restore, and removal fallback stay valid', () => {
  const normalized = normalizeRegions([
    {id: '', number: 1, name: '空标识', x: 0, y: 0, w: 0.2, h: 0.2},
    {id: 'r1', number: 1, name: '入口', enabled: false, x: 0.1, y: 0.1, w: 0.3, h: 0.3},
    {id: 'r1', number: 2, name: '重复ID', x: 0.1, y: 0.1, w: 0.3, h: 0.3},
    {
      id: 'r2',
      number: 2,
      name: '车道',
      x: 0.2,
      y: 0.2,
      w: 0.4,
      h: 0.4,
      targetTypes: ['group:行人', 123],
      targetColors: ['红', null],
    },
    {id: 'bad', number: 6, name: '越界编号', x: 0, y: 0, w: 0.2, h: 0.2},
    {id: 'oob', number: 3, name: '越界坐标', x: 0.8, y: 0, w: 0.3, h: 0.2},
    {id: 'r3', number: 3, name: '门岗', x: 0.5, y: 0.5, w: 0.2, h: 0.2},
  ]);
  assert.deepEqual(
    normalized.map((r) => [r.id, r.enabled, r.targetTypes, r.targetColors]),
    [
      ['r1', false, [], []],
      ['r2', true, ['group:行人'], ['红']],
      ['r3', true, [], []],
    ],
  );

  // Empty list has no selection; restored list honors saved ID even if disabled,
  // and otherwise prefers the first enabled ROI before falling back to index 0.
  assert.equal(resolveSelectedRegion([], 'r1'), '');
  assert.equal(resolveSelectedRegion(normalized, 'r1'), 'r1');
  assert.equal(resolveSelectedRegion(normalized, ''), 'r2');
  assert.equal(resolveSelectedRegion(normalized, 'missing'), 'r2');
  assert.equal(resolveSelectedRegion([normalized[0]], ''), 'r1');

  // Removing an unselected ROI keeps the active selection; removing the active ROI
  // shifts to the adjacent remaining ROI and returns '' only when the last ROI is gone.
  assert.equal(nextSelectedAfterRemove(normalized, 'r2', 'r1'), 'r2');
  assert.equal(nextSelectedAfterRemove(normalized, 'r2', 'r2'), 'r3');
  assert.equal(nextSelectedAfterRemove(normalized, 'r3', 'r3'), 'r2');
  assert.equal(nextSelectedAfterRemove([normalized[0]], 'r1', 'r1'), '');
});

test('displayed boxes retain source order and require both target PTS and event coverage', async () => {
  const {DisplayTargets}=await import('../components/results/display-targets.ts');
  const a={time:1.001},b={time:1},c={time:2},d={time:1.001};
  const index=new DisplayTargets([
    {fileId:'f',start:1,end:2,targets:[a,b,c]},
    {fileId:'f',start:3,end:5,targets:[d]},
    {fileId:'unloaded',start:0,end:3,targets:[d]},
  ] as any,'f');
  assert.deepEqual(index.at(1.0005,.001),[a,b]);
  assert.deepEqual(index.at(2,0),[c]);
  assert.deepEqual(index.at(4,.001),[]);
});

test('playback readouts notify only subscribers to the changed clock', async () => {
  const {playbackClock}=await import('../analyzer/session/playback-clock.ts');
  const logical=playbackClock(),shown=playbackClock();
  const changes:number[]=[];
  const off=shown.subscribe(()=>changes.push(shown.getSnapshot()));
  logical.set(2);
  shown.set(1);shown.set(1);shown.set(1.1);
  off();shown.set(1.2);
  assert.deepEqual(changes,[1,1.1]);
  assert.equal(logical.getSnapshot(),2);
});
