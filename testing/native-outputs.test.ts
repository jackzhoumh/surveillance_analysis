import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {nativeAssets, registeredAssets, verifyNativeOutputs} from '../build/notices.mjs';

test('browser native outputs agree with the four registered builds', () => {
  const receipts = Object.fromEntries(
    ['ffmpeg', 'opencv', 'onnxruntime', 'kissfft'].map((name) => [
      name + '/build',
      JSON.parse(readFileSync('third_party/' + name + '/build.json', 'utf8')),
    ]),
  );
  const artifacts = Object.fromEntries(
    registeredAssets.filter((name) => !name.startsWith('node_modules/')).map((name) => {
      const bytes = readFileSync(name);
      return [name, {bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex')}];
    }),
  );
  verifyNativeOutputs(artifacts, receipts);
  for (const file of [nativeAssets.codec, nativeAssets.opencv, nativeAssets.jitter,
    nativeAssets['gpu-wasm'], nativeAssets['cpu-wasm'], nativeAssets['threads-wasm']]) {
    assert.throws(() => verifyNativeOutputs({...artifacts, [file]: {...artifacts[file], sha256: '0'.repeat(64)}},
      receipts), /Native output does not match/);
    assert.throws(() => verifyNativeOutputs({...artifacts, [file]: undefined}, receipts),
      /Native output does not match/);
  }
  assert.throws(() => verifyNativeOutputs(artifacts, {}), /Missing native receipt/);
});
