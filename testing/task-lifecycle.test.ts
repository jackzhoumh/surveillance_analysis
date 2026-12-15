import assert from 'node:assert/strict';
import {test} from 'node:test';
import {displayPercent, terminalStatus} from '../analyzer/session/task-state.ts';
import {StopReceipt} from '../analyzer/session/stop-receipt.ts';
import {restoreParams, restoreWorkbenchParams} from '../config/defaults.ts';

test('only the workbench migrates hidden modes and preserves device selection and budgets', () => {
  for (const accelerator of ['auto', 'gpu_preferred', 'cpu_preferred', 'hybrid', 'cpu', 'gpu']) {
    const raw = {accelerator, gpuSelection: ['card-b'], maxCpuCores: 2, prioritySpeedRatio: 1.3};
    const workbench = restoreWorkbenchParams(raw);
    const history = restoreParams(raw);
    assert.equal(history.accelerator, accelerator === 'auto' ? 'gpu_preferred' : accelerator);
    assert.deepEqual(workbench, {
      ...history,
      accelerator: ['cpu', 'gpu'].includes(accelerator) ? accelerator : 'hybrid',
    });
    assert.deepEqual(restoreWorkbenchParams(workbench), workbench);
  }
});

test('show tenths with no trailing zero and reserve 100 for every final status', () => {
  for (const [ratio, expected] of [
    [0, '0'],
    [0.001, '0.1'],
    [0.501, '50.1'],
    [0.8, '80'],
    [0.9949, '99.5'],
    [0.999, '99.9'],
    [0.9995, '99.9'],
    [1, '99.9'],
    [1.1, '99.9'],
    [-1, '0'],
    [NaN, '0'],
  ] as const) {
    for (const status of ['running', 'cancelling'] as const)
      assert.equal(String(displayPercent(ratio, terminalStatus(status))), expected);
    for (const status of ['cancelled', 'failed', 'done'] as const)
      assert.equal(displayPercent(ratio, terminalStatus(status)), 100);
  }
});

test('a stop receipt has its own 15 s idle deadline and accepts a late healthy worker', async (t) => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const silent = new StopReceipt(),
    slow = new StopReceipt(),
    working = new StopReceipt();
  const results: string[] = [];
  for (const [key, receipt] of Object.entries({silent, slow, working}))
    void receipt.wait().then((v) => results.push(key + '/' + v));
  t.mock.timers.tick(14_000);
  slow.finish();
  working.committed();
  await Promise.resolve();
  assert.deepEqual(results, ['slow/true']);
  t.mock.timers.tick(999);
  await Promise.resolve();
  assert.deepEqual(results, ['slow/true']);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.deepEqual(results, ['slow/true', 'silent/false']);
  silent.finish();
  silent.committed();
  t.mock.timers.tick(13_999);
  working.finish();
  t.mock.timers.tick(15_000);
  await Promise.resolve();
  assert.deepEqual(results, ['slow/true', 'silent/false', 'working/true']);
  assert.equal(await silent.wait(), false);
  const early = new StopReceipt();
  early.finish();
  assert.equal(await early.wait(), true);
});
