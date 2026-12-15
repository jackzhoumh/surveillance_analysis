import {JitterGpu, JitterGpuProgram} from '../../../components/analysis/motion/jitter-core/gpu';
import {loadJitterWasm, JitterWasm} from '../../../components/analysis/motion/jitter-core/wasm';
import {arenaLayout, H, metrics} from '../../../components/analysis/motion/jitter-core/abi';
import {DEFAULT_PARAMS} from '../../../config/defaults';
import {resolveRoiParams} from '../../common/parameters';

export async function audit(bytes: number[], software: boolean) {
  const gpu = (navigator as any).gpu;
  const adapter = await gpu?.requestAdapter({powerPreference: 'high-performance'});
  if (!adapter) throw Error('No GPU adapter');
  if (
    !software &&
    (adapter.info?.isFallbackAdapter ||
      /swiftshader|llvmpipe/i.test(JSON.stringify(adapter.info) + adapter.info?.architecture))
  )
    throw Error('Physical adapter required');
  const device = await adapter.requestDevice();
  const errors: string[] = [];
  device.addEventListener('uncapturederror', (e: any) => errors.push(e.error.message));
  try {
    const prog = await JitterGpuProgram.open(device);
    const native = await loadJitterWasm(Uint8Array.from(bytes));
    let checked = 0;
    let comparedWords = 0;
    const events: number[][] = [];
    let chromaEvents = 0;
    let lossRejected = false;
    for (const [w, h] of [
      [40, 40],
      [61, 49],
      [98, 77],
      [192, 192],
      [320, 319],
    ]) {
      const nframes = w === 320 ? 20 : w === 40 ? 74 : 28,
        iw = w - 16,
        ih = h - 16;
      const b = {
        ctxW: w,
        ctxH: h,
        srcW: w === 320 ? 2 * w : w,
        srcH: w === 320 ? 2 * h : h,
        srcX: 0,
        srcY: 0,
        inX: 8,
        inY: 8,
        inW: iw,
        inH: ih,
        scale: 1,
      };
      const peaks = new Array(256).fill(0);
      peaks[21] = 10;
      const p = resolveRoiParams(
        {
          ...(w === 320 ? {jitterFeatures: {pixels: 101, peaks}} : {}),
          params: {
            detectionMode: 'micro_jitter',
            ...(w === 40
              ? {minChangedPixelPercent: 1.1, nonFeatureWeight: 1}
              : w === 98
                ? {minChangedPixelPercent: 5.1, nonFeatureWeight: 0}
                : w === 192
                  ? {minChangedPixelPercent: 9.9, nonFeatureWeight: 0.37}
                  : {}),
          },
        },
        {...DEFAULT_PARAMS, minimum: 0.2},
      );
      const l = arenaLayout(b, p, nframes, 0.001);
      const cpu = new JitterWasm(native, l);
      const g = new JitterGpu(prog, l, cpu.words.subarray(0, l.initialWords));
      const chroma = w === 61;
      try {
        for (let n = 0; n < nframes; n++) {
          const input = new Int32Array(w * h);
          for (let y = 0; y < h; y++)
            for (let x = 0; x < w; x++) {
              const shift = n < 10 ? 0 : n < 16 ? (n % 2 ? 3 : -2) : 3;
              const ox = x - shift;
              let value = 35 + ((x >> 3) + (y >> 3)) * 3;
              const textured = ox >= 12 && ox < iw && y >= 12 && y < ih;
              if (chroma) {
                const a = ox >> 1;
                const d = y >> 1;
                input[y * w + x] = !textured
                  ? 88 | (88 << 8) | (88 << 16) | (88 << 24)
                  : (a * 31 + d * 43 + 7 * a * d) % 97 < 49
                    ? 88 | (200 << 8) | (40 << 16) | (40 << 24)
                    : 88 | (20 << 8) | (128 << 16) | (62 << 24);
              } else {
                if (textured) value = 85 + ((ox * 19 + y * 37) % 110);
                input[y * w + x] = value + Math.min(8, n);
              }
            }
          cpu.step(n, n * 100, input);
          g.step(n, n * 100, input);
          for (const [start, length, label] of [
            [H.FRAME, H.OUT_SLOT - H.FRAME + 1, 'clock, photometry, measurements and event state'],
            [l.header[H.CUR], w * h, 'luma and chroma'],
            [l.header[H.REF], w * h, 'reference'],
            [l.header[H.OPENED], w * h, 'opened mask'],
            [l.header[H.FEATURE_SCORES], iw * ih, 'local feature responses'],
            [l.header[H.SPATIAL], iw * ih, 'weighted spatial support mask'],
            [l.header[H.SPATIAL_ROWS], ih * 18, 'row counts'],
            [l.header[H.SPATIAL_COLS], iw * 18, 'column counts'],
          ] as const) {
            const a = cpu.words.subarray(start, start + length),
              q = await g.auditWords(start, length);
            for (let k = 0; k < length; k++)
              if (a[k] !== q[k])
                throw Error(
                  'CPU/GPU mismatch ' + JSON.stringify({n, w, label, k, cpu: a[k], gpu: q[k]}),
                );
            comparedWords += length;
          }
          const rc = cpu.record(n % 8);
          const rg = await g.records(n % 8, 1);
          if (
            JSON.stringify(rc[0] ? [Array.from(rc)] : []) !==
            JSON.stringify(rg.map((r) => Array.from(r)))
          )
            throw Error('GPU event mismatch at ' + n);
          if (rc[0] === 2) {
            events.push(Array.from(rc));
            if (chroma) chromaEvents++;
          }
          checked++;
        }
        const a = cpu.finish(),
          q = await g.finish();
        if (
          JSON.stringify(a[0] ? [Array.from(a)] : []) !==
          JSON.stringify(q.map((r) => Array.from(r)))
        )
          throw Error('Terminal state mismatch');
        if (a[0]) {
          events.push(Array.from(a));
          if (chroma) chromaEvents++;
        }
        if (w === 320) {
          device.destroy();
          await device.lost;
          try {
            await g.records(0, 1);
          } catch {
            lossRejected = true;
          }
        }
      } finally {
        cpu.close();
        g.close();
      }
    }
    if (!events.length || !chromaEvents || !lossRejected || errors.length)
      throw Error('No impacts or GPU errors ' + JSON.stringify(errors));
    return {
      adapter: [adapter.info?.vendor, adapter.info?.architecture],
      checked,
      comparedWords,
      lossRejected,
      metrics: metrics.length,
      chromaEvents,
      events,
    };
  } finally {
    device.destroy();
  }
}
