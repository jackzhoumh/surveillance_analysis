import type {ModelSpec} from '../../contracts/types';
import type {Outputs} from './litert';
import {parseDetections, type Hit} from './adapters/detectors.ts';

export function pairKey(m: ModelSpec) {
  return JSON.stringify([
    'litert-2.6.0/ort-1.32.0/probe-1',
    m.digest,
    m.extras?.map((e) => [e.path, e.digest]),
    m.liteRt?.digest,
    m.profile,
    m.size,
    m.labels,
    m.layout,
    m.color,
    m.scale,
    m.mean,
    m.std,
    m.resize,
    m.boxOrder,
    m.normalizedBoxes,
    m.ioDtype,
  ]);
}
export function probeInput(model: ModelSpec, seed: number) {
  const n = model.size,
    out = new Float32Array(n * n * 3);
  for (let i = 0; i < n * n; i++)
    for (let c = 0; c < 3; c++) {
      const raw = (i * (seed ? 37 : 11) + Math.floor(i / n) * 7 + c * 67 + 13 * seed) % 256;
      out[model.layout === 'nhwc' ? i * 3 + c : c * n * n + i] =
        (raw * (model.scale ?? 1 / 255) - (model.mean?.[c] ?? 0)) / (model.std?.[c] ?? 1);
    }
  return out;
}
function overlap(a: Hit, b: Hit) {
  const w = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const h = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return (w * h) / (a.w * a.h + b.w * b.h - w * h);
}
export function detectionAgreement(reference: Hit[], result: Hit[]) {
  let minIoU = 1,
    maxConfidenceDelta = 0;
  if (reference.length !== result.length) return {matched: false, minIoU: 0, maxConfidenceDelta: 1};
  const left = result.slice();
  for (const h of reference) {
    let best = -1,
      score = 0;
    left.forEach((v, i) => {
      const s = v.label === h.label ? overlap(h, v) : 0;
      if (s > score) {
        score = s;
        best = i;
      }
    });
    if (best < 0) return {matched: false, minIoU: 0, maxConfidenceDelta: 1};
    minIoU = Math.min(minIoU, score);
    maxConfidenceDelta = Math.max(
      maxConfidenceDelta,
      Math.abs(left[best].confidence - h.confidence),
    );
    left.splice(best, 1);
  }
  return {matched: minIoU > 0.98 && maxConfidenceDelta < 0.015, minIoU, maxConfidenceDelta};
}
export function compareProbe(reference: Outputs, candidate: Outputs, spec: ModelSpec) {
  const map = {left: 0, top: 0, w: spec.size, h: spec.size};
  const hits = parseDetections(reference, spec, 0.35, map),
    other = parseDetections(candidate, spec, 0.35, map);
  if (!detectionAgreement(hits, other).matched)
    throw Error('LiteRT detection output disagrees with ONNX');
  if (hits.length) return;
  // Empty detection lists alone cannot establish that two files encode the same detector.
  const rest = new Map(Object.entries(candidate));
  for (const [name, expected] of Object.entries(reference)) {
    const matches = [...rest].filter(([, v]) => v.dims.join() === expected.dims.join());
    const entry =
      matches.find(([k]) => k === name) ?? (matches.length === 1 ? matches[0] : undefined);
    if (!entry || !expected.data.length || expected.data.length !== entry[1].data.length)
      throw Error('LiteRT output tensor layout disagrees with ONNX');
    for (let i = 0; i < expected.data.length; i++) {
      const a = Number(expected.data[i]),
        b = Number(entry[1].data[i]);
      if (!Number.isFinite(a + b) || Math.abs(a - b) > 0.015 * (1 + Math.abs(a)))
        throw Error('LiteRT numeric probe disagrees with ONNX');
    }
    rest.delete(entry[0]);
  }
  if (rest.size || !Object.keys(reference).length)
    throw Error('LiteRT output count disagrees with ONNX');
}
