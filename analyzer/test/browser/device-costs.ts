import {JitterGpu, JitterGpuProgram} from '../../../components/analysis/motion/jitter-core/gpu';
import {loadJitterWasm, JitterWasm} from '../../../components/analysis/motion/jitter-core/wasm';
import {
  arenaLayout,
  BATCH,
  RECORD_WORDS,
} from '../../../components/analysis/motion/jitter-core/abi';
import {DEFAULT_PARAMS} from '../../../config/defaults';
import {resolveRoiParams} from '../../common/parameters';

export async function measure(binary: number[], side: number, frames = 32) {
  const U = (globalThis as any).GPUBufferUsage;
  const adapter = await (navigator as any).gpu?.requestAdapter({
    powerPreference: 'high-performance',
  });
  if (
    !adapter ||
    adapter.info?.isFallbackAdapter ||
    /swiftshader|llvmpipe/i.test(adapter.info?.architecture ?? '')
  )
    throw Error('Physical GPU required');
  const timed = adapter.features.has('timestamp-query');
  const d = await adapter.requestDevice({requiredFeatures: timed ? ['timestamp-query'] : []});
  const native = await loadJitterWasm(Uint8Array.from(binary).buffer);
  const w = side * 2;
  const bounds = {
    srcX: 0,
    srcY: 0,
    srcW: w,
    srcH: w,
    ctxW: w,
    ctxH: w,
    inX: side / 2,
    inY: side / 2,
    inW: side,
    inH: side,
    scale: 1,
  };
  const layout = arenaLayout(
    bounds,
    resolveRoiParams({params: {detectionMode: 'micro_jitter'}}, DEFAULT_PARAMS),
    frames,
    1 / 1000,
  );
  const cpu = new JitterWasm(native, layout);
  let gpu: JitterGpu | undefined, staging: any;
  try {
    const startup = performance.now();
    gpu = new JitterGpu(
      await JitterGpuProgram.open(d),
      layout,
      cpu.words.subarray(0, layout.initialWords),
    );
    const compileMs = performance.now() - startup;
    staging = d.createBuffer({size: gpu.resultBytes, usage: U.COPY_DST | U.MAP_READ});
    const transfers = [];
    for (const bytes of [4, 96 * 96, 160 * 160 * 4, 416 * 416 * 3 * 4, 1920 * 1080 * 4]) {
      const input = new Uint8Array(bytes);
      input.fill(83);
      const target = d.createBuffer({size: bytes, usage: U.COPY_SRC | U.COPY_DST});
      const read = d.createBuffer({size: bytes, usage: U.MAP_READ | U.COPY_DST});
      const local = d.createBuffer({size: bytes, usage: U.COPY_SRC | U.COPY_DST});
      try {
        for (let i = 0; i < 6; i++) {
          const a = performance.now();
          d.queue.writeBuffer(target, 0, input);
          await d.queue.onSubmittedWorkDone();
          const b = performance.now(),
            e = d.createCommandEncoder();
          e.copyBufferToBuffer(target, 0, read, 0, bytes);
          d.queue.submit([e.finish()]);
          await read.mapAsync((globalThis as any).GPUMapMode.READ);
          if (new Uint8Array(read.getMappedRange())[bytes - 1] !== 83)
            throw Error('Readback mismatch');
          read.unmap();
          const c = performance.now();
          const back = d.createCommandEncoder();
          back.copyBufferToBuffer(target, 0, read, 0, bytes);
          d.queue.submit([back.finish()]);
          await read.mapAsync((globalThis as any).GPUMapMode.READ);
          const host = new Uint8Array(read.getMappedRange()).slice();
          read.unmap();
          d.queue.writeBuffer(local, 0, host);
          await d.queue.onSubmittedWorkDone();
          const returned = performance.now();
          const same = d.createCommandEncoder();
          same.copyBufferToBuffer(local, 0, target, 0, bytes);
          d.queue.submit([same.finish()]);
          await d.queue.onSubmittedWorkDone();
          const resident = performance.now();
          if (i)
            transfers.push({
              bytes,
              uploadAndFenceMs: b - a,
              readbackAndFenceMs: c - b,
              roundTripMs: c - a,
              gpuCpuGpuMs: returned - c,
              deviceCopyMs: resident - returned,
            });
        }
      } finally {
        target.destroy();
        local.destroy();
        read.destroy();
      }
    }
    let cpuMs = 0,
      gpuWallMs = 0;
    const inputs = new Int32Array(w * w);
    for (let n = 0; n < frames; n++) {
      for (let i = 0; i < inputs.length; i++) {
        const gray = (((i % w) + (n % 3)) * 17 + ((i / w) | 0) * 29) & 255;
        inputs[i] = gray * 0x01010101;
      }
      let t = performance.now();
      cpu.step(n, n * 100, inputs);
      cpuMs += performance.now() - t;
      t = performance.now();
      gpu.step(n, n * 100, inputs, true);
      const slot = n % BATCH;
      const e = d.createCommandEncoder();
      gpu.copyResults(e, staging, 0, slot, 1);
      d.queue.submit([e.finish()]);
      await staging.mapAsync((globalThis as any).GPUMapMode.READ);
      const data = staging.getMappedRange().slice(0);
      staging.unmap();
      gpu.takeTimings(data, 0);
      const g = await gpu.decodeRecords(new Int32Array(data, 4, RECORD_WORDS), 1);
      gpuWallMs += performance.now() - t;
      const c = cpu.record(slot);
      if (JSON.stringify(c[0] ? [...c] : []) !== JSON.stringify(g[0] ? [...g[0]] : []))
        throw Error('Unequal event');
    }
    return {
      side,
      frames,
      adapter: adapter.info.architecture,
      timed,
      compileMs,
      cpuMs,
      gpuWallMs,
      stageMs: gpu.stageMs,
      transfers,
    };
  } finally {
    staging?.destroy();
    gpu?.close();
    cpu.close();
    d.destroy();
  }
}

/** Numerical fixture for the same gamma/YCrCb/CLAHE path used before GPU model inference. */
export async function enhanceFixture(
  bytes: number[],
  w: number,
  h: number,
  amount: number,
  limit: number,
) {
  const {GpuClahe} = await import('../../../components/analysis/motion/gpu-clahe');
  const adapter = await (navigator as any).gpu.requestAdapter({
    powerPreference: 'high-performance',
  });
  if (!adapter || adapter.info?.isFallbackAdapter) throw Error('Physical WebGPU required');
  const device = await adapter.requestDevice();
  const T = (globalThis as any).GPUTextureUsage,
    U = (globalThis as any).GPUBufferUsage;
  const texture = device.createTexture({
    size: [w, h],
    format: 'rgba8unorm',
    usage: T.TEXTURE_BINDING | T.COPY_DST,
  });
  const stride = Math.ceil((w * 4) / 256) * 256;
  const read = device.createBuffer({size: stride * h, usage: U.COPY_DST | U.MAP_READ});
  let clahe: Awaited<ReturnType<typeof GpuClahe.open>> | undefined;
  try {
    clahe = await GpuClahe.open(device);
    device.queue.writeTexture({texture}, Uint8Array.from(bytes), {bytesPerRow: w * 4}, [w, h]);
    const out = clahe.apply(texture, w, h, amount, limit);
    const e = device.createCommandEncoder();
    e.copyTextureToBuffer({texture: out}, {buffer: read, bytesPerRow: stride}, [w, h]);
    device.queue.submit([e.finish()]);
    await read.mapAsync((globalThis as any).GPUMapMode.READ);
    const flat = new Uint8Array(read.getMappedRange()),
      pixels: number[] = [];
    for (let y = 0; y < h; y++) pixels.push(...flat.subarray(y * stride, y * stride + w * 4));
    read.unmap();
    return pixels;
  } finally {
    clahe?.close();
    texture.destroy();
    read.destroy();
    device.destroy();
  }
}

export async function foregroundFixture(frames: number[][], w: number, h: number) {
  const {GpuMog2} = await import('../../../components/analysis/motion/gpu-mog2');
  const adapter = await (navigator as any).gpu.requestAdapter({
    powerPreference: 'high-performance',
  });
  if (!adapter || adapter.info?.isFallbackAdapter) throw Error('Physical WebGPU required');
  const device = await adapter.requestDevice();
  let pipeline: Awaited<ReturnType<typeof GpuMog2.open>> | undefined;
  try {
    pipeline = await GpuMog2.open(device, w, h, 24);
    const rows = [];
    for (const frame of frames) {
      const masks = await pipeline.apply(Uint8ClampedArray.from(frame), -1, true, async (p) => p);
      rows.push(Array.from(masks!.fg, (v, i) => v | (masks!.darkFg[i] << 1)));
    }
    return rows;
  } finally {
    pipeline?.close();
    device.destroy();
  }
}

export async function flowFixture(previous: number[], current: number[], w: number, h: number) {
  const {GpuFlow} = await import('../../../components/analysis/motion/gpu-flow');
  const adapter = await (navigator as any).gpu.requestAdapter({
    powerPreference: 'high-performance',
  });
  if (!adapter || adapter.info?.isFallbackAdapter) throw Error('Physical WebGPU required');
  const device = await adapter.requestDevice();
  let flow: Awaited<ReturnType<typeof GpuFlow.open>> | undefined;
  try {
    flow = await GpuFlow.open(device, w, h);
    const field = await flow.flow(
      Uint8Array.from(previous),
      Uint8Array.from(current),
      async (p) => p,
    );
    return Array.from(field!.data);
  } finally {
    flow?.close();
    device.destroy();
  }
}

export async function detectorFixture() {
  const {GpuPostprocess} =
    await import('../../../components/analysis/detection/adapters/gpu-postprocess');
  const {parseDetections} =
    await import('../../../components/analysis/detection/adapters/detectors');
  const adapter = await (navigator as any).gpu.requestAdapter({
    powerPreference: 'high-performance',
  });
  if (!adapter || adapter.info?.isFallbackAdapter) throw Error('Physical WebGPU required');
  const d = await adapter.requestDevice(),
    mapping = {w: 32, h: 30, left: 0, top: 1};
  const tests: {profile: string; outputs: any; normalizedBoxes?: boolean}[] = [
    {
      profile: 'nms',
      outputs: {
        out: {
          dims: [1, 3, 6],
          data: [1, 2, 10, 12, 0.75, 1, 2, 3, 9, 10, 0.5, 0, 10, 9, 10, 20, 0.99, 0],
        },
      },
    },
    {
      profile: 'split',
      outputs: {
        boxes: {dims: [1, 3, 4], data: [1, 2, 12, 15, 2, 3, 13, 16, 11, 13, 15, 21]},
        scores: {dims: [1, 3], data: [0.9, 0.8, 0.7]},
        classes: {dims: [1, 3], data: [0, 0, 1]},
      },
    },
    {
      profile: 'yolo-class',
      outputs: {
        head: {
          dims: [1, 6, 3],
          data: [14, 14, 24, 12, 12, 20, 10, 10, 8, 10, 10, 6, 0.9, 0.92, 0.1, 0.2, 0.1, 0.95],
        },
      },
    },
    {
      profile: 'yolo-objectness',
      outputs: {
        head: {dims: [1, 2, 7], data: [10, 12, 8, 9, 0.8, 0.9, 0.1, 18, 19, 7, 5, 0.4, 0.6, 0.85]},
      },
    },
    {
      profile: 'nanodet',
      outputs: {
        cls: {dims: [1, 4, 2], data: [0.8, 0.1, 0.1, 0.93, 0.4, 0.9, 0.7, 0.1]},
        reg: {dims: [1, 4, 32], data: Float32Array.from({length: 128}, (_, i) => Math.sin(i))},
      },
    },
    {
      profile: 'yolox',
      outputs: {
        out: {
          dims: [1, 21, 7],
          data: Float32Array.from(
            {length: 147},
            (_, i) => [0.4, 0.5, -0.1, -0.2, 0.84, 0.6, 0.1][i % 7],
          ),
        },
      },
    },
    {
      profile: 'rtdetr',
      outputs: {
        logits: {dims: [1, 2, 2], data: [2, 1, 3, -4]},
        pred_boxes: {dims: [1, 2, 4], data: [0.5, 0.5, 0.3, 0.4, 0.8, 0.7, 0.1, 0.16]},
      },
    },
  ];
  const report = [];
  try {
    for (const t of tests) {
      const model = {
        size: 32,
        labels: ['a', 'b'],
        profile: t.profile,
      } as import('../../../components/contracts/types').ModelSpec;
      const ref = parseDetections(t.outputs, model, 0.3, mapping);
      const gpu = await GpuPostprocess.open(d, model, 0);
      try {
        const out = await gpu.decode(t.outputs, 0.3, mapping);
        if (out.length !== ref.length)
          throw Error('GPU target count: ' + t.profile + ' ' + out.length + ' / ' + ref.length);
        let max = 0;
        ref.forEach((hit, i) => {
          if (out[i].label !== hit.label) throw Error('GPU target association: ' + t.profile);
          for (const key of ['x', 'y', 'w', 'h', 'confidence'] as const)
            max = Math.max(max, Math.abs(out[i][key] - hit[key]));
        });
        if (max > 0.00002) throw Error('GPU target error: ' + t.profile + ' ' + max);
        report.push({profile: t.profile, count: out.length, maxError: max});
      } finally {
        gpu.close();
      }
    }
    return report;
  } finally {
    d.destroy();
  }
}
import {GpuContrast} from '../../../components/analysis/motion/gpu-contrast';
import {luminance} from '../../../components/analysis/motion/measure';
import {localContrast} from '../../../components/analysis/motion/stability';

export async function contrastFixture() {
  const adapter = await (navigator as any).gpu.requestAdapter({
    powerPreference: 'high-performance',
  });
  if (!adapter || adapter.info?.isFallbackAdapter) throw Error('Physical WebGPU required');
  const d = await adapter.requestDevice();
  const results = [];
  let seed = 17;
  try {
    for (const [w, h] of [
      [1, 1],
      [12, 7],
      [31, 29],
      [127, 96],
      [173, 114],
    ]) {
      const rgba = Uint8ClampedArray.from({length: 4 * w * h}, (_, i) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return i % 4 === 3 ? 255 : seed >>> 24;
      });
      const expected = luminance(rgba);
      for (const dark of [false, true]) {
        const worker = await GpuContrast.open(d, w, h, dark);
        try {
          const a = performance.now(),
            norm = localContrast(expected, w, h, 4, dark),
            b = performance.now();
          const actual = await worker.measure(rgba, (p) => p);
          let maxNorm = 0,
            differentLuma = 0;
          for (let i = 0; i < norm.length; i++) {
            maxNorm = Math.max(maxNorm, Math.abs(norm[i] - actual.norm[i]));
            if (actual.luma[i] !== expected[i]) differentLuma++;
          }
          results.push({
            w,
            h,
            dark,
            maxNorm,
            differentLuma,
            cpuMs: b - a,
            gpuMs: performance.now() - b,
          });
          if (maxNorm || differentLuma)
            throw Error('Local contrast parity: ' + JSON.stringify(results.at(-1)));
        } finally {
          worker.close();
        }
      }
    }
    return results;
  } finally {
    d.destroy();
  }
}

export async function roiGateFixture() {
  const {GpuRoiGate} = await import('../../../components/analysis/motion/gpu-roi-gate');
  const {difference} = await import('../../../components/analysis/motion/measure');
  const {analyzeRoiIllumination, computeLookbackMask, extractMotionBlobs, shouldEnhanceLowLight} =
    await import('../../../components/analysis/motion/lowlight');
  const {isPureIlluminationShift, filterMovingTargets} =
    await import('../../../components/analysis/motion/stability');
  const {mainColors, matchesTarget, hasConditions} =
    await import('../../../components/analysis/motion/target-colors');
  const {weatherFit, weatherExplainsRoi} =
    await import('../../../components/analysis/motion/weather');
  const adapter = await (navigator as any).gpu.requestAdapter({
    powerPreference: 'high-performance',
  });
  if (!adapter || adapter.info?.isFallbackAdapter) throw Error('Physical WebGPU required');
  const d = await adapter.requestDevice();
  const width = 143,
    height = 97;
  const regions = [
    {x: 0, y: 0, w: 1, h: 1},
    {x: 0.12, y: 0.16, w: 0.74, h: 0.51},
    {x: 0.23, y: 0.35, w: 0.17, h: 0.13},
  ].map((r, i) => ({...r, id: String(i), name: String(i), number: i + 1, enabled: true}));
  const gate = await GpuRoiGate.open(d, width, height, regions);
  let checked = 0,
    verifiedTargets = 0,
    rejectedTargets = 0,
    maxScalarError = 0,
    maxMetricError = 0;
  try {
    for (const night of ['on', 'off', 'auto'] as const) {
      const resident = await GpuRoiGate.open(d, width, height, regions, 2);
      const deviceContrast = await GpuContrast.open(d, width, height, night !== 'off');
      const usage = (globalThis as any).GPUBufferUsage;
      const foreground = d.createBuffer({
        size: width * height * 4,
        usage: usage.STORAGE | usage.COPY_DST,
      });
      try {
        let prev: {luma: Uint8Array; norm: Int16Array} | undefined, ref: typeof prev;
        for (let n = 0; n < 12; n++) {
          const input = new Uint8ClampedArray(width * height * 4);
          const fg = new Uint8Array(width * height),
            dfg = new Uint8Array(width * height);
          for (let y = 0; y < height; y++)
            for (let x = 0; x < width; x++) {
              const i = y * width + x;
              const body = n > 3 && x > 3 * n && x < 3 * n + 30 && y > 12 && y < 41;
              const v = body ? 12 : 40 + ((x * 3 + y * 5) % 89) + Math.min(n, 3);
              input.set([v, v + (body ? 0 : 23), v + 3, 255], 4 * i);
              if (n > 2 && (body || (y < 16 && x % 21 < 9))) fg[i] = 1;
              if (n >= 6 && body) dfg[i] = 1;
            }
          const luma = luminance(input),
            norm = localContrast(luma, width, height, 4, night !== 'off');
          const curr = {luma, norm};
          gate.frame(input, curr, prev, ref, fg, dfg);
          d.queue.writeBuffer(
            foreground,
            0,
            Uint32Array.from(fg, (val, i) => val | (dfg[i] << 1)),
          );
          resident.frameOnDevice(deviceContrast.submit(input), foreground);
          for (const roi of regions) {
            const sens = 69;
            const ch = difference(
              luma,
              prev?.luma ?? luma,
              width,
              height,
              roi,
              sens,
              night !== 'off',
              night === 'off' ? 1 : 0.65,
            );
            const illum = analyzeRoiIllumination(input, luma, width, height, roi);
            const dark =
              night !== 'off' &&
              (night === 'on' ||
                illum.meanLuma < 118 ||
                (illum.meanLuma < 135 && (illum.darkRatio >= 0.15 || illum.p25Luma < 56)));
            const lb =
              dark && ref
                ? computeLookbackMask(luma, ref.luma, width, height, roi, sens, true)
                : null;
            const blobs = extractMotionBlobs({
              rawMask: ch.mask,
              lookbackMask: lb?.mask,
              fgMask: fg,
              darkFgMask: dfg,
              width,
              height,
              roi,
            });
            const weather =
              !!prev &&
              weatherExplainsRoi(
                weatherFit(prev.luma, luma, width, height, 0.1),
                prev.luma,
                luma,
                width,
                height,
                roi,
              );
            const high =
              dark &&
              (blobs.darkFgRatio >= 0.035 ||
                (ch.changed > 0 &&
                  lb &&
                  lb.ratio >= Math.max(0.01, (0.022 - 0.00018 * sens) * 0.85)));
            const passed =
              !weather &&
              !!(ch.active || high) &&
              (!prev ||
                !isPureIlluminationShift({
                  roi,
                  width,
                  height,
                  rawMask: ch.mask,
                  curLuma: luma,
                  prevLuma: prev.luma,
                  curNorm: norm,
                  prevNorm: prev.norm,
                  sensitivity: sens,
                  mogFgMask: fg,
                  darkFgMask: dfg,
                }));
            const actual = await gate.measure(roi, sens, night, 0.1, n, n * 0.1, (p) => p);
            const onDevice = await resident.measure(roi, sens, night, 0.1, n, n * 0.1, (p) => p);
            if (JSON.stringify(onDevice) !== JSON.stringify(actual))
              throw Error('Device history differs at sample ' + n);
            const o = actual.observation;
            const expected = shouldEnhanceLowLight(illum, night);
            const pairs = [
              ...(
                [
                  'meanLuma',
                  'p25Luma',
                  'darkRatio',
                  'brightRatio',
                  'whiteBrightRatio',
                  'meanSat',
                ] as const
              ).map((k) => [o[k], illum[k]]),
              ...o.quadLuma.map((v, i) => [v, illum.quadLuma[i]]),
              [actual.enhance.gamma, expected.gamma],
              [actual.enhance.clipLimit, expected.clipLimit],
              [o.darkFgRatio, blobs.darkFgRatio],
              [o.rawMotionRatio, ch.changed / (ch.w * ch.h)],
            ];
            for (const [a, b] of pairs) maxScalarError = Math.max(maxScalarError, Math.abs(a - b));
            if (
              maxScalarError > 0.0001 ||
              passed !== actual.passed ||
              weather !== o.weatherOnly ||
              JSON.stringify(o.blobs ?? []) !== JSON.stringify(blobs.blobs)
            )
              throw Error(
                'ROI gate disagreement: ' +
                  JSON.stringify({n, night, roi, passed, weather, actual, blobs, maxScalarError}),
              );
            if (prev && ref) {
              const boxes = [
                {x: 0.05, y: 0.06, w: 0.5, h: 0.77, label: 'car', confidence: 0.8},
                {x: 0.12, y: 0.15, w: 0.45, h: 0.42, label: 'person', confidence: 0.36},
                {x: 0.63, y: 0.13, w: 0.08, h: 0.08, label: 'bus', confidence: 0.21},
              ];
              const filter = {
                ...roi,
                targetTypes: n % 3 === 1 ? ['class:car'] : [],
                targetColors: n % 3 === 2 ? ['黑', '灰'] : [],
              };
              const conditional = hasConditions(filter);
              const hits = boxes.map((hit) => ({
                ...hit,
                colors: mainColors(input, width, filter, hit, ch),
              }));
              const flow =
                n % 2
                  ? {
                      width: width >> 1,
                      height: height >> 1,
                      data: new Float32Array((width >> 1) * (height >> 1) * 2).fill(0.84),
                    }
                  : null;
              const expected = filterMovingTargets({
                hits,
                matchFn: (h) => matchesTarget(filter, h.label, h.colors),
                roi: filter,
                width,
                height,
                rawMask: ch.mask,
                curLuma: luma,
                prevLuma: prev.luma,
                refLuma: ref.luma,
                curNorm: norm,
                prevNorm: prev.norm,
                refNorm: ref.norm,
                sensitivity: sens,
                conditional,
                mogFgMask: fg,
                darkFgMask: dfg,
                flow,
                darkAdaptive: night !== 'off',
              });
              const accepted = await gate.classify(filter, sens, night, 0.4, boxes, flow, (p) => p);
              if (accepted.length !== expected.length)
                throw Error('Target count: ' + JSON.stringify({n, night, roi, accepted, expected}));
              for (let i = 0; i < accepted.length; i++) {
                const a = accepted[i],
                  b = expected[i];
                if (
                  a.hit.label !== b.hit.label ||
                  a.low !== b.hit.confidence < 0.4 ||
                  a.hit.colors.length !== b.hit.colors.length ||
                  a.hit.colors.some(
                    (c, j) =>
                      c.name !== b.hit.colors[j].name ||
                      Math.abs(c.share - b.hit.colors[j].share) > 1e-6,
                  )
                )
                  throw Error('Target association or color mismatch');
                for (const k of ['zp', 'zr', 'cohFlow'] as const)
                  maxMetricError = Math.max(
                    maxMetricError,
                    Math.abs((a.evidence[k] ?? -1) - (b.evidence[k] ?? -1)),
                  );
              }
              verifiedTargets += accepted.length;
              rejectedTargets += boxes.length - accepted.length;
            }
            checked++;
          }
          ref = prev ?? curr;
          prev = curr;
        }
      } finally {
        foreground.destroy();
        deviceContrast.close();
        resident.close();
      }
    }
    if (!verifiedTargets || !rejectedTargets || maxMetricError > 0.0002)
      throw Error('Target stability mismatch ' + maxMetricError);
    return {checked, maxScalarError, verifiedTargets, rejectedTargets, maxMetricError};
  } finally {
    gate.close();
    d.destroy();
  }
}

export async function trackingFixture() {
  const {GpuTracking} = await import('../../../components/analysis/motion/gpu-tracking');
  const {trackRoiEvents} = await import('../../../components/analysis/motion/tracker');
  const {detectNightLightVehicles} =
    await import('../../../components/analysis/motion/night-vehicle');
  type Input = import('../../../components/analysis/motion/tracker').TrackRoiInput;
  type Observation = import('../../../components/contracts/types').RoiFrameObservation;
  type Target = import('../../../components/contracts/types').Target;
  const adapter = await (navigator as any).gpu.requestAdapter({
    powerPreference: 'high-performance',
  });
  if (!adapter || adapter.info?.isFallbackAdapter) throw Error('Physical WebGPU required');
  const device = await adapter.requestDevice();
  const reducer = await GpuTracking.open(device);
  const result = [];
  const roi: import('../../../components/contracts/types').Region = {
    id: 'r',
    number: 1,
    name: 'lane',
    x: 0,
    y: 0,
    w: 1,
    h: 1,
    enabled: true,
  };
  const base: Input = {
    roi,
    fileId: 'f',
    fileName: 'fixture',
    taskId: 'batch',
    conditional: false,
    targets: [],
    params: resolveRoiParams(roi, {...DEFAULT_PARAMS, minimum: 0.5}),
  };
  const target = (x: number, y: number, time: number, label = 'car'): Target => ({
    x,
    y,
    time,
    w: 0.13,
    h: 0.12,
    label,
    confidence: 0.9,
  });
  const obs = (
    n: number,
    time: number,
    meanLuma: number,
    other: Partial<Observation> = {},
  ): Observation => ({
    n,
    time,
    meanLuma,
    p25Luma: meanLuma - 20,
    darkRatio: meanLuma < 80 ? 0.45 : 0.08,
    brightRatio: 0.02,
    whiteBrightRatio: meanLuma > 100 ? 0.12 : 0.01,
    meanSat: 0.18,
    quadLuma: [meanLuma, meanLuma, meanLuma, meanLuma],
    rawMotionRatio: 0.004,
    darkFgRatio: 0,
    ...other,
  });
  const light = [
    obs(0, 0, 62),
    obs(1, 0.5, 63),
    obs(2, 1, 108, {quadLuma: [128, 122, 92, 90], whiteBrightRatio: 0.14}),
    obs(3, 1.5, 118, {
      quadLuma: [104, 134, 110, 124],
      whiteBrightRatio: 0.16,
      rawMotionRatio: 0.04,
    }),
    obs(4, 2, 48, {
      darkRatio: 0.68,
      darkFgRatio: 0.28,
      rawMotionRatio: 0.08,
      blobs: [{x: 0.2, y: 0.3, w: 0.35, h: 0.25}],
    }),
    obs(5, 2.5, 58, {darkFgRatio: 0.18, rawMotionRatio: 0.05}),
    obs(6, 3, 63),
    obs(7, 3.5, 63),
  ];
  const simultaneous = Array.from({length: 6}, (_, i) => [
    target(0.08 + i * 0.05, 0.15, i * 0.5),
    target(0.08 + i * 0.05, 0.65, i * 0.5),
  ]).flat();
  const dots = Array.from({length: 20}, (_, i) => [
    target(0.02 + (i % 5) * 0.19, 0.02 + Math.floor(i / 5) * 0.2, 1),
    target(0.024 + (i % 5) * 0.19, 0.02 + Math.floor(i / 5) * 0.2, 2),
  ]).flat();
  const cases: [string, Partial<Input>][] = [
    [
      'flicker',
      {
        targets: [
          target(0.1, 0.3, 1),
          target(0.15, 0.3, 1.5),
          target(0.2, 0.3, 2),
          target(0.28, 0.3, 3.4),
          target(0.34, 0.3, 4),
        ],
      },
    ],
    ['simultaneous', {targets: simultaneous}],
    ['capacity-replay', {targets: dots}],
    [
      'consecutive',
      {
        targets: [
          ...Array.from({length: 5}, (_, i) => target(0.1 + i * 0.15, 0.4, 1 + i * 0.5)),
          ...Array.from({length: 5}, (_, i) => target(0.1 + i * 0.15, 0.4, 5 + i * 0.5)),
        ],
        observations: Array.from({length: 17}, (_, i) => obs(i, i * 0.5, 120)),
      },
    ],
    [
      'low-reconnect',
      {
        targets: [target(0.1, 0.3, 0), target(0.13, 0.3, 0.5), target(0.17, 0.3, 4.5)],
        observations: Array.from({length: 11}, (_, i) =>
          obs(
            i,
            i * 0.5,
            160,
            i === 2
              ? {
                  lowTargets: [
                    {...target(0.15, 0.3, 1), source: 'detector-lowconf', confidence: 0.24},
                  ],
                }
              : {},
          ),
        ),
      },
    ],
    ['night-motion', {observations: light}],
    ['night-overlap', {observations: light, targets: [target(0.2, 0.2, 1), target(0.21, 0.2, 2)]}],
    [
      'neon',
      {
        observations: [45, 110, 45].map((v, i) =>
          obs(i, i * 0.5, v, {meanSat: 0.98, whiteBrightRatio: 0}),
        ),
      },
    ],
    ['permanent', {observations: Array.from({length: 32}, (_, i) => obs(i, i, i < 2 ? 55 : 115))}],
    [
      'weather-and-gap',
      {
        observations: light.map((o) => ({
          ...o,
          time: o.time + 33300 + (o.n > 5 ? 7 : 0),
          weatherOnly: o.n === 0,
        })),
      },
    ],
    [
      'night-chunk',
      {
        observations: [
          ...Array.from({length: 509}, (_, i) => obs(i, i * 0.5, 62)),
          ...light.map((o) => ({...o, n: o.n + 509, time: o.time + 254.5})),
        ],
      },
    ],
    [
      'stationary',
      {
        targets: [target(0.2, 0.2, 0), target(0.201, 0.2, 1)],
        motionMetrics: [
          {zp: 0.95, zr: 0.8, cohFlow: 0.1},
          {zp: 0.9, zr: 0.75, cohFlow: 0.3},
        ],
      },
    ],
    [
      'dark',
      {
        observations: Array.from({length: 7}, (_, i) =>
          obs(i, i * 0.4, 74, {
            darkFgRatio: 0.21,
            blobs: [{x: 0.13 + i * 0.015, y: 0.22, w: 0.34, h: 0.22}],
          }),
        ),
      },
    ],
    [
      'uncovered',
      {
        targets: simultaneous,
        pureMotionSpans: [
          {first: 0, last: 2, start: 0, end: 1},
          {first: 7, last: 10, start: 4, end: 4.5},
          {first: 12, last: 12, start: 6, end: 6},
        ],
      },
    ],
  ];
  try {
    for (const [name, fixture] of cases) {
      const input = {...base, ...fixture};
      const night = detectNightLightVehicles({
        roi: input.roi,
        params: input.params,
        observations: input.observations ?? [],
        existingTargets: input.targets,
      });
      const reference = trackRoiEvents({...input, nightResult: night});
      const t = performance.now(),
        actual = await reducer.events(input),
        elapsed = performance.now() - t;
      const compact = (events: typeof actual) =>
        events.map((e) => [
          e.id,
          e.start,
          e.end,
          e.inferenceSource,
          e.evidenceReasons,
          e.targets.map((t) => [
            t.time,
            t.label,
            t.source,
            Math.round(t.confidence * 1000),
            t.trackId,
            Math.round(t.x * 1e6),
            Math.round(t.w * 1e6),
          ]),
        ]);
      if (JSON.stringify(compact(actual)) !== JSON.stringify(compact(reference)))
        throw Error(
          'Tracking disagreement ' +
            JSON.stringify({name, reference: compact(reference), actual: compact(actual)}),
        );
      result.push({
        name,
        events: actual.length,
        samples: actual.reduce((v, e) => v + e.targets.length, 0),
        wallMs: elapsed,
      });
    }
    return result;
  } finally {
    reducer.close();
    device.destroy();
  }
}

export async function bundledQuantizedFixture(
  weights: string,
  wasm: string,
  recordingRgb?: string,
) {
  const {NanoDetGpu} = await import('../../../components/analysis/detection/adapters/nanodet-gpu');
  const weight = Uint8Array.from(atob(weights), (c) => c.charCodeAt(0));
  const api = (globalThis as any).__deskApi;
  api.env.wasm.numThreads = 1;
  api.env.wasm.proxy = false;
  api.env.logLevel = 'error';
  api.env.wasm.wasmBinary = Uint8Array.from(atob(wasm), (c) => c.charCodeAt(0));
  const cpu = await api.InferenceSession.create(weight, {executionProviders: ['wasm']});
  const adapter = await (navigator as any).gpu.requestAdapter({
    powerPreference: 'high-performance',
  });
  if (!adapter || adapter.info?.isFallbackAdapter) throw Error('Physical WebGPU required');
  const device = await adapter.requestDevice();
  const gpu = await NanoDetGpu.open(device, new Blob([weight]));
  const results = [];
  try {
    const rgb = recordingRgb
      ? Uint8Array.from(atob(recordingRgb), (c) => c.charCodeAt(0))
      : undefined;
    for (const seed of rgb ? [0, 1, 2, 3] : [0, 1, 2]) {
      let rnd = seed;
      const v = Float32Array.from({length: 3 * 416 * 416}, (_, i) => {
        if (!seed) return 0;
        if (seed === 3 && rgb) {
          const plane = 416 * 416,
            c = Math.floor(i / plane);
          return (
            (rgb[(i % plane) * 3 + 2 - c] - [103.53, 116.28, 123.675][c]) /
            [57.375, 57.12, 58.395][c]
          );
        }
        rnd = (Math.imul(rnd, 1664525) + 1013904223) >>> 0;
        return seed === 1 ? Math.sin(i * 0.003) * 2 : (rnd / 0xffffffff - 0.5) * 5;
      });
      const tensor = new api.Tensor('float32', v, [1, 3, 416, 416]);
      const t = performance.now(),
        ref = await cpu.run({[cpu.inputNames[0]]: tensor}),
        c = performance.now();
      const out = await gpu.run(v),
        g = performance.now();
      const heads = [];
      for (const name of Object.keys(ref)) {
        const a = ref[name].data,
          b = out[name].data;
        let max = 0,
          different = 0,
          sum = 0,
          argmax = 0;
        for (let i = 0; i < a.length; i++) {
          const delta = Math.abs(a[i] - Number(b[i]));
          if (delta > max) {
            max = delta;
            argmax = i;
          }
          sum += delta;
          if (delta !== 0) different++;
        }
        heads.push({
          name,
          n: a.length,
          different,
          max,
          mean: sum / a.length,
          where: argmax,
          reference: a[argmax],
          device: b[argmax],
        });
        ref[name].dispose();
      }
      tensor.dispose();
      results.push({seed, cpuMs: c - t, gpuMs: g - c, heads});
    }
    return results;
  } finally {
    gpu.close();
    device.destroy();
    await cpu.release();
  }
}

export async function quantizedTrace(
  original: string,
  debugGraph: string,
  wasm: string,
  probes: {name: string; step: number; offset: number; size: number; float: boolean}[],
  seed: number,
) {
  const {NanoDetGpu} = await import('../../../components/analysis/detection/adapters/nanodet-gpu');
  const bytes = (v: string) => Uint8Array.from(atob(v), (c) => c.charCodeAt(0));
  const ort = (globalThis as any).__deskApi;
  ort.env.wasm.numThreads = 1;
  ort.env.logLevel = 'error';
  ort.env.wasm.wasmBinary = bytes(wasm);
  const session = await ort.InferenceSession.create(bytes(debugGraph), {
    executionProviders: ['wasm'],
  });
  const ad = await (navigator as any).gpu.requestAdapter({powerPreference: 'high-performance'});
  const d = await ad.requestDevice();
  const gpu = await NanoDetGpu.open(d, new Blob([bytes(original)]));
  const diagnostic = gpu as any;
  const all = diagnostic.stages;
  let rng = seed;
  const input = Float32Array.from({length: 416 * 416 * 3}, (_, i) => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return !seed ? 0 : seed === 1 ? Math.sin(i * 0.003) * 2 : (rng / 0xffffffff - 0.5) * 5;
  });
  const tensor = new ort.Tensor('float32', input, [1, 3, 416, 416]),
    out = await session.run({[session.inputNames[0]]: tensor}),
    result = [];
  const U = (globalThis as any).GPUBufferUsage;
  try {
    for (const {name, step, offset, size, float} of probes) {
      diagnostic.stages = all.slice(0, step + 1);
      await gpu.run(input);
      const stage = d.createBuffer({size: 4 * size, usage: U.MAP_READ | U.COPY_DST});
      const cmd = d.createCommandEncoder();
      cmd.copyBufferToBuffer(diagnostic.buffers[1], offset * 4, stage, 0, 4 * size);
      d.queue.submit([cmd.finish()]);
      await stage.mapAsync(1);
      const g = float
          ? new Float32Array(stage.getMappedRange())
          : new Int32Array(stage.getMappedRange()),
        cpu = out[name].data;
      let different = 0,
        max = 0;
      const sample = [];
      for (let j = 0; j < g.length; j++) {
        if (g[j] !== cpu[j]) {
          different++;
          max = Math.max(max, Math.abs(g[j] - cpu[j]));
          if (sample.length < 3) sample.push([j, cpu[j], g[j]]);
        }
      }
      result.push({step, name, different, max, sample});
      stage.unmap();
      stage.destroy();
    }
    return result;
  } finally {
    tensor.dispose();
    Object.values(out).forEach((t: any) => t.dispose());
    await session.release();
    gpu.close();
    d.destroy();
  }
}
