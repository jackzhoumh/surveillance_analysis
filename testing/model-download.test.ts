import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {projectCompanion, upstreamSource} from '../components/model_store/distribution.ts';

const records = (file: string) =>
  JSON.parse(readFileSync('components/analysis/detection/models/' + file + '.json', 'utf8'));
const models = records('catalog');
const pairs = records('litert');

test('all recommended ONNX versions use a pinned upstream snapshot and a digest', () => {
  assert.equal(models.length, 60);
  for (const model of models) {
    const item = {...model, byteLength: model.bytes};
    assert.equal(upstreamSource(item), model.source);
    assert(model.source.includes('/resolve/' + model.revision + '/'));
    assert.equal(
      upstreamSource({...item, source: model.source.replace(model.revision, 'main')}),
      undefined,
    );
    assert.equal(upstreamSource({...item, digest: ''}), undefined);
  }
});

test('only exact first-party FP32 conversions are eligible for companion downloads', () => {
  const available = [];
  for (const pair of pairs) {
    const model = models.find((row: {id: string}) => row.id === pair.id);
    const item = {...model, liteRt: {...pair, byteLength: pair.bytes, onnxDigest: pair.onnx}};
    assert.equal(pair.onnx, model.digest);
    assert.equal(projectCompanion(item), pair.source);
    if (pair.source) {
      available.push(model.id);
      assert.equal(model.quantization, 'fp32');
      const url = 'https://raw.githubusercontent.com/jackzhoumh/surveillance_analysis/main/' +
        'components/analysis/detection/models/' + model.id + '.tflite';
      assert.equal(pair.source, url);
      for (const source of [
        url.replace('/main/', '/other/'),
        url.replace('/main/', '/' + '1'.repeat(40) + '/'),
        url.replace('/jackzhoumh/', '/someone-else/'),
        url + '?alt=1',
      ]) {
        assert.equal(projectCompanion({...item, liteRt: {...item.liteRt, source}}), undefined);
      }
      for (const byteLength of [0, -1, NaN, 1.5]) {
        assert.equal(projectCompanion({...item, liteRt: {...item.liteRt, byteLength}}), undefined);
      }
      assert.equal(projectCompanion({...item, quantization: 'fp16'}), undefined);
      assert.equal(projectCompanion({...item, liteRt: {...item.liteRt, digest: ''}}), undefined);
      const other = 'other.tflite';
      assert.equal(projectCompanion({...item, id: 'other', liteRt: {...item.liteRt,
        filename: other, source: url.replace(pair.filename, other)}}), undefined);
      assert.equal(projectCompanion({...item, license: 'AGPL-3.0'}), undefined);
      assert.equal(projectCompanion({...item, digest: 'incorrect'}), undefined);
      assert.equal(
        projectCompanion({...item, liteRt: {...item.liteRt, filename: 'other.tflite'}}),
        undefined,
      );
    }
  }
  assert.deepEqual(available.sort(), ['nanodet', 'yolox-s']);
});
