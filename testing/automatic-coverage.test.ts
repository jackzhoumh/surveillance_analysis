import assert from 'node:assert/strict';
import test from 'node:test';
import {DEFAULT_PARAMS} from '../config/defaults.ts';
import type {Region} from '../components/contracts/types';
import {analysisRegions, normalizeRegions} from '../analyzer/common/regions.ts';
import {
  resolveRoiParams,
  snapshotRegion,
  regionParameterErrors,
} from '../analyzer/common/parameters.ts';
import {minimumChangedUnits} from '../components/analysis/motion/jitter-core/abi.ts';
import {parseImportedJsonText} from '../components/results/import.ts';

const base: Region = {
  id: 'a',
  name: 'A',
  enabled: true,
  number: 1,
  x: 0,
  y: 0,
  w: 1,
  h: 1,
  params: {detectionMode: 'micro_jitter'},
};
function sample(features: number, pixels = 100) {
  const peaks = new Array(256).fill(0);
  peaks[21] = features;
  return {...base, jitterFeatures: {pixels, peaks}};
}

test('automatic threshold is the selected peak share, minimum 1%, with the raw fraction retained', () => {
  assert.equal(DEFAULT_PARAMS.prioritySpeedRatio, 2);
  for (const [f, expected] of [
    [0, 1],
    [1, 1],
    [2, 2],
    [5, 5],
    [10, 10],
    [100, 100],
  ]) {
    const p = resolveRoiParams(sample(f), DEFAULT_PARAMS);
    assert.equal(p.minChangedPixelPercent, expected);
    assert.equal(p.nonFeatureWeight, 0.5);
    assert.equal(minimumChangedUnits(p, 100), 100 * expected);
  }
  const odd = resolveRoiParams(sample(10, 101), DEFAULT_PARAMS);
  assert.equal(minimumChangedUnits(odd, 101), 1000);
  assert.equal(minimumChangedUnits(odd, 10000), 99010);
  assert.equal(
    resolveRoiParams(sample(10), {...DEFAULT_PARAMS, sensitivity: 0}).minChangedPixelPercent,
    1,
  );
  assert.equal(
    minimumChangedUnits(resolveRoiParams(sample(102400, 102400), DEFAULT_PARAMS), 102400),
    10240000,
  );
});

test('automatic report values keep full precision, restored drafts use the current peak share', () => {
  const automatic = snapshotRegion(sample(61, 97), DEFAULT_PARAMS);
  assert.deepEqual(regionParameterErrors(automatic), {});
  const [saved] = normalizeRegions([automatic]);
  assert.equal(saved.params?.autoChangedPixelPercent, true);
  assert.equal(saved.params?.minChangedPixelPercent, 6100 / 97);

  // A snapshot from the preceding version keeps its reported percentage.
  const prior = {...saved, params: {...saved.params, minChangedPixelPercent: 3050 / 97}};
  const [historical] = normalizeRegions([prior]);
  const [draft] = analysisRegions([historical]);
  assert.equal(historical.params?.minChangedPixelPercent, 3050 / 97);
  assert.equal(resolveRoiParams(draft, DEFAULT_PARAMS).minChangedPixelPercent, 6100 / 97);
  assert.equal(minimumChangedUnits(resolveRoiParams(draft, DEFAULT_PARAMS), 97), 6100);
});

test('manual precision, weight zero and clearing survive the ROI and report boundaries', () => {
  for (const value of [1, 1.1, 5.1, 99.9, 100]) {
    const r = {
      ...sample(10),
      params: {...base.params, minChangedPixelPercent: value, nonFeatureWeight: 0},
    };
    assert.deepEqual(regionParameterErrors(r), {});
    const [draft] = analysisRegions([snapshotRegion(r, DEFAULT_PARAMS)]);
    assert.equal(draft.params?.minChangedPixelPercent, value);
    assert.equal(draft.params?.nonFeatureWeight, 0);
    delete draft.params!.minChangedPixelPercent;
    assert.equal(resolveRoiParams(draft, DEFAULT_PARAMS).minChangedPixelPercent, 10);
  }
  for (const v of [0.9, 1.01, 99.99, 100.1, NaN, Infinity]) {
    const r = {
      ...base,
      params: {...base.params, minChangedPixelPercent: v, nonFeatureWeight: 1.01},
    };
    const errors = regionParameterErrors(r);
    assert.ok(errors.nonFeatureWeight && errors.minChangedPixelPercent);
    assert.equal(normalizeRegions([r])[0].params?.minChangedPixelPercent, undefined);
  }
  const automatic = snapshotRegion(sample(10, 101), DEFAULT_PARAMS);
  const doc = parseImportedJsonText(
    JSON.stringify({
      schema: 3,
      snapshot: {id: 'sample', regions: [automatic, {...base, id: 'b', number: 2}]},
      events: [],
    }),
  );
  const [a, b] = doc.snapshot.regions;
  assert.equal(a.params?.autoChangedPixelPercent, true);
  assert.equal(a.params?.minChangedPixelPercent, 1000 / 101);
  assert.equal(b.params?.minChangedPixelPercent, 10);
  assert.equal(b.params?.nonFeatureWeight, 1);
  const [restored] = analysisRegions([a]);
  assert.equal(restored.params?.minChangedPixelPercent, undefined);
  assert.equal(resolveRoiParams(restored, DEFAULT_PARAMS).minChangedPixelPercent, 1000 / 101);
  assert.equal(normalizeRegions([{...sample(200)}])[0].jitterFeatures, undefined);
});
