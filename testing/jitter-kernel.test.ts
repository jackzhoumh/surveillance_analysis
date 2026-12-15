import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {arenaLayout, H, stages} from '../components/analysis/motion/jitter-core/abi.ts';
import {loadJitterWasm, JitterWasm} from '../components/analysis/motion/jitter-core/wasm.ts';
import {resolveRoiParams} from '../analyzer/common/parameters.ts';
import type {RoiParams} from '../components/contracts/types.ts';
import {DEFAULT_PARAMS} from '../config/defaults.ts';

const native = await loadJitterWasm(
  readFileSync(new URL('../components/analysis/motion/jitter-core/jitter.wasm', import.meta.url)),
);
const b = {
  srcX: 0,
  srcY: 0,
  srcW: 56,
  srcH: 48,
  ctxW: 56,
  ctxH: 48,
  inX: 14,
  inY: 10,
  inW: 28,
  inH: 28,
  scale: 1,
};
const roi = {params: {detectionMode: 'micro_jitter' as const}};
function engine(minimum: number, count: number, options: RoiParams = {}, bounds = b) {
  return new JitterWasm(
    native,
    arenaLayout(
      bounds,
      resolveRoiParams({params: {...roi.params, ...options}}, {...DEFAULT_PARAMS, minimum}),
      count,
      0.001,
    ),
  );
}
function plane(shift: number, light: number, bar: boolean, gain = 256) {
  const pixels = new Int32Array(b.ctxW * b.ctxH);
  for (let y = 0; y < b.ctxH; y++)
    for (let x = 0; x < b.ctxW; x++) {
      let v = 40 + Math.floor(x / 8) * 4 + Math.floor(y / 8) * 6;
      const u = x - shift;
      if (u >= 18 && u < 37 && y >= 14 && y < 33) v = 80 + ((u * 19 + y * 37) % 99);
      if (bar && x >= 20 && x < 35 && y < 42) v = 224;
      pixels[y * b.ctxW + x] = Math.max(0, Math.min(255, Math.round((v * gain) / 256) + light));
    }
  return pixels;
}
function analyze(
  frames: Int32Array[],
  minimum = 0.5,
  times = frames.map((_, i) => i * 100),
  options: RoiParams = {},
  bounds = b,
) {
  const core = engine(minimum, frames.length, options, bounds);
  const results = new Map<number, number[]>();
  try {
    const accept = (r: Int32Array) => {
      if (r[0]) results.set(r[9], Array.from(r));
    };
    frames.forEach((pixels, n) => {
      core.step(n, times[n], pixels);
      accept(core.record(n % 8));
    });
    accept(core.finish());
    return [...results.values()];
  } finally {
    core.close();
  }
}
test('find_peaks prominence, plateau centre, both axes, endpoints and coverage gaps', () => {
  const turns = (x: number[], y = x, missing = -1) => {
    const c = engine(0, x.length),
      a = c.words;
    try {
      for (let i = 0; i < x.length; i++)
        a.set(
          [Math.round(x[i] * 256), Math.round(y[i] * 256), Number(i !== missing)],
          a[H.TRACE] + 3 * i,
        );
      a.set([2, 0, x.length - 1, 0, 0, 0, 0, 0, 0, 1, 0, x.length - 1], a[H.OUT]);
      return c.record(0)[6];
    } finally {
      c.close();
    }
  };
  assert.equal(turns([0, 3, -3, 3, 0]), 3);
  assert.equal(turns([0, 3, 3, -3, -3, 3, 3, 0]), 3);
  assert.equal(turns([0, 0.25, 0, 0.25, 0]), 0);
  assert.equal(turns([0, 3, 4, 5]), 0);
  assert.equal(turns([0, 3, 0, 0], undefined, 2), 0);
});
test('static additive and multiplicative weather ramps and passing occlusion stay quiet', () => {
  const weather = Array.from({length: 66}, (_, i) => {
    const intensity = i < 33 ? i : 65 - i;
    return plane(0, intensity, false, 230 + intensity * 2);
  });
  assert.deepEqual(analyze(weather, 0), []);
  const occluded = Array.from({length: 30}, (_, i) => plane(0, 0, i >= 6 && i < 16));
  assert.deepEqual(analyze(occluded), []);
});
test('impact residual during weather counts actual consecutive PTS including equality', () => {
  const frames = Array.from({length: 11}, (_, i) => plane(i >= 5 ? 3 : 0, i, false));
  const exact = analyze(frames, 0.5);
  assert.equal(exact.length, 1);
  assert.equal(exact[0][1], 5);
  assert.equal(exact[0][7], 1);
  assert.equal(analyze(frames, 0.501).length, 0);
  assert.equal(analyze(frames.slice(0, 6), 0).length, 1);
  assert.equal(analyze(frames.slice(0, 6), 0.001).length, 0);
  const vfr = [0, 60, 150, 233, 310, 400, 432, 517, 649, 777, 900];
  assert.equal(analyze(frames, 0.5, vfr).length, 1);
  assert.equal(analyze(frames, 0.501, vfr).length, 0);
  const separated = Array.from({length: 20}, (_, i) =>
    plane(i === 3 || i === 12 ? 3 : 0, 0, false),
  );
  assert.deepEqual(analyze(separated, 0.5), []);
});

test('occlusion exit versus true contact and ringing stay separate', () => {
  const contact = Array.from({length: 40}, (_, i) =>
    plane(i < 14 ? 0 : i < 18 ? (i % 2 ? 2 : 4) : 3, 0, i >= 6 && i < 14),
  );
  const events = analyze(contact, 0.2);
  assert.equal(events.length, 1);
  assert.equal(events[0][7], 1);
  assert.equal(events[0][8], 1);
  assert.ok(events[0][5] >= 2 * 256);
  const ringing = Array.from({length: 30}, (_, i) =>
    plane(i < 5 || i > 14 ? 0 : i % 2 ? 1 : -1, 0, false),
  );
  const oscillation = analyze(ringing, 0.2);
  assert.ok(oscillation.some((e) => e[6] >= 3));
});

test('small rigid oscillation remains jitter while a larger lasting offset is impact', () => {
  const frames = Array.from({length: 25}, (_, i) => plane(i >= 4 && i < 15 ? i % 2 : 0, 0, false));
  const events = analyze(frames, 0.2);
  assert.equal(events.length, 1);
  assert.equal(events[0][7], 0);
  assert.ok(events[0][6] >= 3);
  assert.deepEqual(analyze(frames, 0.2, undefined, {minChangedPixelPercent: 20}), []);
});

test('changed pixels must pass both area and spread, including threshold equality', () => {
  const bounds = {...b, inW: 20, inH: 20};
  const layout = arenaLayout(bounds, {...resolveRoiParams(roi, DEFAULT_PARAMS), minChangedPixelPercent:10, nonFeatureWeight:1}, 1, 0.001);
  const ptr = native.malloc(layout.words * 4);
  try {
    const a = new Int32Array(native.memory.buffer, ptr, layout.words);
    a.fill(0);
    a.set(layout.header);
    a[H.RUN_START] = -1;
    const mask = a.subarray(a[H.SPATIAL], a[H.SPATIAL] + 400);
    const spread = (left: number, right: number, rightSalient = true) => {
      mask.fill(0);
      for (let i = 0; i < left; i++) mask[Math.floor(i / 8) * 20 + i % 8] = 3;
      for (let i = 0; i < right; i++)
        mask[Math.floor(i / 4) * 20 + 16 + (i % 4)] = rightSalient ? 3 : 1;
      for (const [stage, count] of [['spatialRows', 20], ['spatialColumns', 20], ['selectChannel', 1]] as const)
        native.run_stage(0, ptr, 0, stages.indexOf(stage), count);
      return a[H.PREV_SUPPORT];
    };
    assert.equal(spread(32, 8), 1); // 10% of the ROI and 80% in one half.
    assert.equal(spread(31, 8), 0);
    assert.equal(spread(33, 8), 0);
    assert.equal(spread(32, 8, false), 0); // Raw changes spread, strong edges clustered.
  } finally {
    native.free(ptr);
  }
});

test('a flickering point and a textured patch astride the centre produce no alarms', () => {
  const bounds = {
    ...b, ctxW: 80, ctxH: 80, srcW: 80, srcH: 80, inX: 16, inY: 16, inW: 48, inH: 48,
  };
  for (const side of [1, 16]) {
    const images = Array.from({length: 30}, (_, n) => {
      const shift = n >= 5 && n <= 18 ? (n % 2 ? 1 : -1) : 0;
      return Int32Array.from({length: bounds.ctxW * bounds.ctxH}, (_, i) => {
        const x = i % bounds.ctxW;
        const y = Math.floor(i / bounds.ctxW);
        const u = x - shift;
        if (u >= 32 && u < 32 + side && y >= 32 && y < 32 + side)
          return 125 + ((u * 19 + y * 37) % 115);
        const inside = x >= 16 && x < 64 && y >= 16 && y < 64;
        return inside ? 80 : 55 + 6 * Math.floor(x / 4) + 3 * Math.floor(y / 4);
      });
    });
    assert.deepEqual(analyze(images, 0.5, undefined, {}, bounds), [], `side ${side}`);
  }
});

test('a sub-impact one-way step stays silent through settlement and cancellation', () => {
  const c = engine(0, 40);
  try {
    for (let n = 0; n < 40; n++) {
      c.step(n, n * 100, plane(Number(n >= 5), 0, false));
      assert.equal(c.record(n % 8)[0], 0);
    }
    assert.equal(c.finish()[0], 0);
    assert.equal(c.words[H.EP_OPEN], 0);
  } finally {
    c.close();
  }
});

test('a long high-contrast edge can confirm a one-pixel oscillation with a low area threshold', () => {
  const images = Array.from({length: 25}, (_, n) => {
    const shift = n >= 5 && n < 17 ? n % 2 : 0;
    return Int32Array.from({length: b.ctxW * b.ctxH}, (_, i) => {
      const x = i % b.ctxW;
      const y = Math.floor(i / b.ctxW);
      if (x < b.inX || x >= b.inX + b.inW || y < b.inY || y >= b.inY + b.inH) return 110;
      return x < 28 + shift ? 54 : 191;
    });
  });
  assert.deepEqual(analyze(images, 0.5, undefined, {minChangedPixelPercent:10}), []);
  const events = analyze(images, 0.2, undefined, {minChangedPixelPercent: 1});
  assert.equal(events.length, 1);
  assert.equal(events[0][7], 0);
  assert.ok(events[0][6] >= 1);
});

test('equal-luma colored texture confirms jitter while a stationary hue change stays quiet', () => {
  const bounds = {...b, inW: 32, inH: 32};
  const red = 88 | (200 << 8) | (40 << 16) | (40 << 24);
  const green = 88 | (20 << 8) | (128 << 16) | (62 << 24);
  const gray = 88 | (88 << 8) | (88 << 16) | (88 << 24);
  const colors = Array.from({length: 30}, (_, n) => {
    const shift = n >= 5 && n <= 18 ? n % 2 : 0;
    return Int32Array.from({length: b.ctxW * b.ctxH}, (_, i) => {
      const x = (i % b.ctxW) - shift;
      const y = Math.floor(i / b.ctxW);
      if (x < 16 || x >= 42 || y < 12 || y >= 39) return gray;
      const a = x >> 1;
      const d = y >> 1;
      return (a * 31 + d * 43 + 7 * a * d) % 97 < 49 ? red : green;
    });
  });
  const events = analyze(colors, 0.5, undefined, {}, bounds);
  assert.equal(events.length, 1);
  assert.equal(events[0][7], 0);
  assert.ok(events[0][6] >= 1);
  assert.deepEqual(analyze(colors.map((f) => f.map((v) => v & 255)), 0, undefined, {}, bounds), []);
  const stationary = Array.from({length: 15}, (_, n) => colors[0].map(() => n % 2 ? red : green));
  assert.deepEqual(analyze(stationary, 0, undefined, {}, bounds), []);
  const mutedRed = 88 | (119 << 8) | (70 << 16) | (98 << 24);
  const mutedGreen = 88 | (85 << 8) | (89 << 16) | (90 << 24);
  const contrastFlicker = colors.map((_, n) =>
    n < 5 || n > 20 || n % 2 === 0
      ? colors[0]
      : colors[0].map((v) => v === red ? mutedRed : v === green ? mutedGreen : v),
  );
  assert.deepEqual(analyze(contrastFlicker, 0, undefined, {}, bounds), []);
});

test('long and gapped two-axis plateaus match SciPy 1.18.1 prominence results', () => {
  // Independent reference: union of find_peaks(axis * sign, prominence=116)
  // on each continuous interval, for both signed Q8 axes and both signs.
  for (const [length, expected] of [
    [97, 49],
    [417, 220],
    [4097, 2110],
  ]) {
    const l = arenaLayout(b, resolveRoiParams(roi, DEFAULT_PARAMS), length, 0.001);
    const ptr = native.malloc(l.words * 4),
      lp = native.malloc(l.labelWords * 4);
    const words = new Int32Array(native.memory.buffer, ptr, l.words);
    words.fill(0);
    words.set(l.header);
    const plan = native.create_plan(ptr);
    try {
      const a = new Int32Array(native.memory.buffer, ptr, l.words);
      const labels = new Int32Array(native.memory.buffer, lp, l.labelWords);
      labels.fill(0);
      let rand = 73,
        x = 0,
        y = 0;
      for (let n = 0; n < length; n++) {
        rand = (Math.imul(1664525, rand) + 1013904223) >>> 0;
        if (n === 0 || n % 9 >= 3) x = (((rand >>> 24) % 17) - 8) * 32;
        if (n === 0 || n % 5 >= 2) y = (((rand >>> 19) % 13) - 6) * 32;
        a.set([x, y, Number(n % 67 !== 32)], a[H.TRACE] + n * 3);
        a[H.FRAME] = n;
        if (n % 32 === 31) native.run_stage(plan, ptr, lp, stages.indexOf('advanceReference'), 1);
      }
      a[H.READ_FIRST] = 0;
      a[H.READ_LAST] = length - 1;
      native.run_stage(plan, ptr, lp, stages.indexOf('findTurns'), length);
      native.run_stage(plan, ptr, lp, stages.indexOf('sumTurns'), length);
      assert.equal(labels[labels.length - 1], expected);
    } finally {
      native.free_plan(plan);
      native.free(ptr);
      native.free(lp);
    }
  }
});

test('confirmation across a low-word PTS rollover preserves the threshold equality', () => {
  const images = Array.from({length: 11}, (_, i) => plane(i >= 5 ? 3 : 0, 0, false));
  const ticks = images.map((_, i) => 2 ** 32 - 700 + 100 * i);
  assert.equal(analyze(images, 0.5, ticks).length, 1);
  assert.equal(analyze(images, 0.501, ticks).length, 0);
});

test('weighted area uses the entire inner rectangle and includes the exact tenth', () => {
  const core = engine(0, 1, {}, {...b, inW: 10, inH: 10});
  const a = core.words;
  const mask = a.subarray(a[H.SPATIAL], a[H.SPATIAL] + 100);
  // Three salient peak changes and four other changes, spread across two edges.
  for (const i of [0, 1, 99]) mask[i] = 7;
  for (const i of [10, 11, 89, 98]) mask[i] = 1;
  const check = (threshold: number | undefined, weight: number) => {
    const peaks = new Array(256).fill(0);
    peaks[21] = 10;
    const params = {...roi.params, minChangedPixelPercent: threshold, nonFeatureWeight: weight};
    const effective = resolveRoiParams(
      {params, jitterFeatures: {pixels: 100, peaks}},
      DEFAULT_PARAMS,
    );
    const layout = arenaLayout({...b, inW: 10, inH: 10}, effective, 1, 0.001);
    a[H.MIN_CHANGED_UNITS] = layout.header[H.MIN_CHANGED_UNITS];
    a[H.NON_FEATURE_WEIGHT] = layout.header[H.NON_FEATURE_WEIGHT];
    // The public WASM step also updates later motion stages. Isolate the area and spread test.
    const ptr = a.byteOffset;
    for (const [stage, count] of [
      ['spatialRows', 10],
      ['spatialColumns', 10],
      ['selectChannel', 1],
    ] as const)
      native.run_stage(0, ptr, 0, stages.indexOf(stage), count);
    return a[H.PREV_SUPPORT];
  };
  try {
    a[H.RUN_START] = -1;
    assert.equal(check(5, 0.5), 1);
    assert.equal(check(5.1, 0.5), 0);
    assert.equal(check(3, 0), 1);
    assert.equal(check(3.1, 0), 0);
    assert.equal(check(7, 1), 1);
    assert.equal(check(7.1, 1), 0);
    // 5% must now fall short of the automatic threshold for 10 peaks in 100 pixels.
    assert.equal(check(undefined, 0.5), 0);
    for (const i of [3, 5, 94, 96, 98]) mask[i] = 7;
    mask[97] = 1;
    // Eight peak changes and four other changes contribute exactly 10%.
    assert.equal(check(undefined, 0.5), 1);
    assert.equal(check(10.1, 0.5), 0);
  } finally {
    core.close();
  }
});

test('selection and comparison use the same peaks, including reference-only changes',()=>{
  const core=engine(0,3);
  try {
    const flat=new Int32Array(b.ctxW*b.ctxH).fill(100);
    const contrast=plane(0,0,false);
    const {pixels,peaks}=core.featureHistogram(contrast);
    assert.equal(pixels,784);
    const count=peaks.slice(21).reduce((a,b)=>a+b,0);
    assert.ok(count>0 && count<100);
    core.step(0,0,contrast);
    core.step(1,100,flat);
    const a=core.words, mask=a.slice(a[H.SPATIAL],a[H.SPATIAL]+pixels);
    assert.ok(mask.some(v=>(v&4)!==0 && (v>>>20)===0));
    assert.ok(mask.some(v=>(v&32)!==0));
  }finally{core.close()}
});
