import assert from 'node:assert/strict';
import {test} from 'node:test';
import {gzipSync} from 'node:zlib';
import {DEFAULT_PARAMS} from '../config/defaults.ts';
import type {MotionEvent, Snapshot} from '../components/contracts/types';
import {DisplayTargets} from '../components/results/display-targets.ts';
import {importResultsFile, MAX_IMPORT_BYTES} from '../components/results/import.ts';
import {createReport, readReport, type EventReport} from '../components/results/report.ts';
import {REPORT_MARKER} from '../components/results/report-codec.ts';

const name = '入口 </script><img src="https://example.invalid" onerror="alert(1)">.mp4';
const snapshot = {
  id: 'job',
  created: '2001-02-03T00:00:00.000Z',
  mode: 'auto',
  params: DEFAULT_PARAMS,
  files: ['f'],
  inputs: [{id: 'f', name, bytes: 0}],
  regions: [{id: 'r', number: 1, name: '东侧', enabled: true, x: 0, y: 0, w: 1, h: 1}],
  model: {id: 'local', name: 'Local', digest: 'abc', labels: [], source: 'builtin'},
} as Snapshot;
const pixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
function event(id: string, roiId = 'r'): MotionEvent {
  return {
    id,
    roiId,
    roiName: '东侧',
    number: 1,
    fileId: 'f',
    fileName: name,
    start: 0,
    end: 0,
    thumbnail: new Blob([pixel], {type: 'image/png'}),
    evidenceTime: 0,
    inferenceSource: 'detector',
    recognitionIncomplete: false,
    truncatedStart: false,
    truncatedEnd: true,
    targets: [
      {time: 0, x: 0, y: 0, w: 1, h: 1, confidence: 0, label: 'car', colorUncertain: false},
    ],
  };
}
const input: EventReport = {
  snapshot,
  scope: 'filtered',
  events: [event('b'), event('a')],
  status: 'cancelled',
  partial: true,
  errors: {f: 'missing range'},
  coverage: [{fileId: 'f', first: 0, last: 1, start: 0, end: 0.1}],
  backends: {motion: ['CPU'], inference: []},
  resources: {cpuLimit: 1, peakThreads: 1},
  diagnostics: {phase: 'cancelled', elapsed: 0},
};
const stub = {script: '', hash: 'test'};
const templates = {style: '', b64: stub, b85: stub};

for (const codec of ['b85', 'b64'] as const) {
  test(
    'offline HTML preserves order, diagnostics, zero values and distinct thumbnail references · ' +
      codec,
    async () => {
      const html = await createReport(
        input,
        {...templates, [codec === 'b85' ? 'b64' : 'b85']: {...stub, script: 'x'.repeat(10000)}},
        'zh-CN',
      );
      const text = await html.text();
      assert.ok(!text.includes(name));
      assert.ok(text.includes(REPORT_MARKER + codec + '"'));
      const {doc, images} = await readReport(text);
      assert.equal(images.length, 1);
      assert.equal(doc.scope, 'filtered');
      assert.deepEqual(
        doc.events.map((e: any) => e.thumbnail),
        [0, 0],
      );
      const opened = await importResultsFile(new File([html], 'report.html'));
      assert.equal(opened.format, 'html');
      assert.equal(opened.events[0].thumbnail, opened.events[1].thumbnail);
      assert.equal(opened.events[0].truncatedStart, false);
      assert.equal(opened.events[0].recognitionIncomplete, false);
      assert.equal(opened.events[0].fileBytes, 0);
      assert.deepEqual(
        opened.events.map((e) => e.id),
        ['b', 'a'],
      );
      assert.deepEqual(opened.events[0].targets, input.events[0].targets);
      assert.deepEqual(Buffer.from(await opened.events[0].thumbnail!.arrayBuffer()), pixel);
      assert.equal(opened.events[0].fileName, name);
      assert.deepEqual(opened.provenance?.snapshot, JSON.parse(JSON.stringify(snapshot)));
      assert.deepEqual(opened.provenance?.coverage, input.coverage);
      assert.deepEqual(opened.provenance?.diagnostics, input.diagnostics);
      assert.deepEqual(opened.provenance?.resources, input.resources);
      assert.deepEqual(opened.provenance?.backends, input.backends);
      assert.equal(opened.status, 'cancelled');
      assert.equal(opened.partial, true);
      assert.equal(opened.restorableRegions.length, 1);
      await assert.rejects(readReport(text.replace('data-size="', 'data-size="9')));
      await assert.rejects(readReport(text.replace(/data-size="\d+"/, 'data-size="1"')));
      await assert.rejects(
        readReport(text.replace(/data-size="\d+"/, 'data-size="' + (MAX_IMPORT_BYTES + 1) + '"')),
      );
      await assert.rejects(readReport(text.replace(/(data-size="\d+">)./, '$1<')));
      await assert.rejects(readReport(text + REPORT_MARKER));
      await assert.rejects(readReport(text.slice(0, -6)));
    },
  );
}
test('report limits and corrupt references are rejected before loading an event', async () => {
  await assert.rejects(createReport({...input, events: []}, templates, 'zh-CN'));
  await assert.rejects(
    createReport(
      {...input, events: [{...event('1'), thumbnail: new Blob(['bad'], {type: 'image/png'})}]},
      templates,
      'zh-CN',
    ),
  );
  await assert.rejects(
    importResultsFile(new File(['<!doctype html><p>unrelated</p>'], 'wrong.html')),
  );
  for (const [ref, mime] of [
    [1, 'image/png'],
    [-1, 'image/png'],
    [0, 'image/jpeg'],
  ] as const) {
    const raw = Buffer.concat([
      Buffer.from(
        JSON.stringify({
          schema: 3,
          htmlVersion: 1,
          events: [{thumbnail: ref}],
          images: [[mime, pixel.length]],
        }) + '\n',
      ),
      pixel,
    ]);
    const fake =
      REPORT_MARKER +
      'b64" data-size="' +
      raw.length +
      '">' +
      gzipSync(raw).toString('base64') +
      '</script></body></html>';
    await assert.rejects(readReport(fake));
  }
});
test('review index limits hits to the selected ROI on the active recording', () => {
  const rows = [event('1', 'other'), event('2'), {...event('3'), fileId: 'other'}];
  assert.deepEqual(new DisplayTargets(rows, 'f', 'r').at(0, 0), rows[1].targets);
  assert.deepEqual(new DisplayTargets(rows, 'f', 'missing').at(0, 0), []);
  assert.equal(new DisplayTargets(rows, 'f').at(0, 0).length, 2);
});
