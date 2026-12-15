import test from 'node:test';
import assert from 'node:assert/strict';
import {inferenceAssets, INFERENCE_ASSETS} from '../base/assets.ts';
import {limitWasmMemory} from '../components/analysis/detection/litert.ts';
import {compareProbe, pairKey} from '../components/analysis/detection/pair-validation.ts';
import {allocate, MIB} from '../analyzer/common/resources.ts';
import {DEFAULT_PARAMS} from '../config/defaults.ts';
import {parameterErrors} from '../analyzer/common/parameters.ts';
import type {ModelSpec} from '../components/contracts/types.ts';

const model: ModelSpec = {
  id: 'fixture',
  name: 'fixture',
  size: 32,
  profile: 'nms',
  labels: ['person'],
  source: 'local',
  digest: 'a',
  license: 'local',
  byteLength: 1024,
};

test('only eligible model workers receive the encrypted LiteRT assets', () => {
  for (const [pair, gpu, skip] of [
    [false, true, false],
    [true, false, false],
    [true, true, true],
    [true, true, 'budget_exceeded'],
  ] as const)
    assert.deepEqual(inferenceAssets(pair, gpu, skip), gpu ? INFERENCE_ASSETS : INFERENCE_ASSETS.filter(k=>!k.startsWith('gpu-')));
  assert.ok(inferenceAssets(true, true, false).includes('lite-wasm'));
  assert.equal(DEFAULT_PARAMS.disableLiteRt, false);
  assert.ok(parameterErrors({...DEFAULT_PARAMS, disableLiteRt: 'false' as any}).disableLiteRt);
});
test('LiteRT bounds intrinsic WASM memory before instantiation', () => {
  const binary = Uint8Array.from([
    0, 97, 115, 109, 1, 0, 0, 0, 5, 6, 1, 1, 1, 128, 128, 2, 7, 5, 1, 1, 109, 2, 0,
  ]);
  assert.throws(() => limitWasmMemory(binary.slice(), 200));
  limitWasmMemory(binary, 65536 * 3);
  const memory = new WebAssembly.Instance(new WebAssembly.Module(binary)).exports
    .m as WebAssembly.Memory;
  assert.equal(memory.grow(2), 1);
  assert.throws(() => memory.grow(1), RangeError);
});
test('empty detections require matching numeric outputs and changed preprocessing invalidates validation', () => {
  const empty = {boxes: {dims: [1, 1, 6], data: [1, 1, 2, 2, 0.1, 0]}};
  compareProbe(empty, empty, model);
  assert.throws(() =>
    compareProbe(empty, {boxes: {dims: [1, 1, 6], data: [0, 0, 0, 0, 0.1, 0]}}, model),
  );
  assert.notEqual(pairKey(model), pairKey({...model, color: 'bgr'}));
  assert.notEqual(
    pairKey(model),
    pairKey({...model, extras: [{digest: 'b', data: new Blob(), path: 'w'}]}),
  );
});
test('a large optional companion leaves the original ORT batch viable', () => {
  const p = {...DEFAULT_PARAMS, maxMemoryMiB: 384};
  const base = allocate([], model, p);
  // Size alone is read by the admission estimator. No large allocation is necessary.
  const extra = allocate([], {...model, liteBytes: {size: 300 * MIB} as Blob}, p);
  assert.ok(base.gpu);
  assert.deepEqual(extra, {...base, liteRtSkip: 'budget_exceeded'});
});
