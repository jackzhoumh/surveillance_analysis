// Browser-only cross-check of the production shader and ORT model outputs.
import {installAssets} from '../../../base/assets';
import {MotionComputer} from '../../../components/analysis/motion/webgpu';
import {Engine} from '../../../components/analysis/detection/engine';
import {imageTensor} from '../../../components/analysis/detection/adapters/detectors';
self.onmessage = async ({data}) => {
  try {
    installAssets(data.assets);
    const w = 97,
      h = 53,
      a = new Uint8ClampedArray(w * h * 4),
      b = a.slice();
    for (let i = 0; i < a.length; i++) {
      a[i] = (i * 29 + 17) % 256;
      b[i] = i % 19 < 4 ? (a[i] + 37) % 256 : a[i];
    }
    const region = [
      {id: 'a', number: 1, name: 'a', enabled: true, x: 0.21, y: 0.14, w: 0.57, h: 0.73},
    ];
    const cpu = new MotionComputer(w, h),
      gpu = new MotionComputer(w, h);
    await gpu.initialize(true);
    let same = true;
    for (const sensitivity of [0, 55, 100]) {
      const x = (await cpu.compare(a, b, region, sensitivity))[0],
        y = (await gpu.compare(a, b, region, sensitivity))[0];
      same &&=
        x.active === y.active &&
        x.mask.length === y.mask.length &&
        x.mask.every((v, i) => v === y.mask[i]);
    }
    const motion = gpu.backend;
    gpu.close();
    cpu.close();
    const bitmap = await createImageBitmap(data.photo),
      results: any = {},
      reference: Record<string, Float32Array> = {};
    let maxRelative = 0,
      nonFinite = 0,
      lossFallback = false;
    for (const enable of [false, true]) {
      const e = await Engine.open(data.model, {gpu: enable, heapBytes: 0, gpuBytes: 0});
      const m = data.model,
        ctx = new OffscreenCanvas(m.size, m.size).getContext('2d')!;
      const prep = imageTensor(ctx, bitmap, m),
        s = (e as any).session,
        ort = (e as any).runtime;
      const t = new ort.Tensor('float32', prep.values, [1, 3, m.size, m.size]);
      const outs = await s.run({[s.inputNames[0]]: t});
      for (const [key, tensor] of Object.entries(outs) as [string, any][]) {
        if (!enable) reference[key] = Float32Array.from(tensor.data);
        else
          for (let i = 0; i < tensor.data.length; i++) {
            const a = reference[key][i],
              b = Number(tensor.data[i]);
            if (!Number.isFinite(a + b)) nonFinite++;
            else maxRelative = Math.max(maxRelative, Math.abs(a - b) / (1 + Math.abs(a)));
          }
      }
      results[String(enable)] = {
        backend: e.backend,
        outputs: Object.entries(outs).map(([k, v]: [string, any]) => {
          let min = Infinity,
            max = -Infinity,
            nan = 0;
          const val = v.data;
          for (let j = 0; j < val.length; j++) {
            if (!Number.isFinite(val[j])) nan++;
            else {
              min = Math.min(min, val[j]);
              max = Math.max(max, val[j]);
            }
          }
          return [k, v.dims, min, max, nan, Array.from(val.slice(0, 5))];
        }),
        hits: await e.infer(bitmap, 0.35),
      };
      for (const v of Object.values(outs) as any[]) v.dispose();
      t.dispose();
      if (enable && data.model.id === 'nanodet-int8') {
        const device = (e as any).device;
        device.destroy();
        await device.lost;
        const after = await e.infer(bitmap, 0.35);
        lossFallback = e.backend.startsWith('CPU') && after.some((h) => h.label === 'person');
      }
      await e.close();
    }
    bitmap.close();
    self.postMessage({same, motion, results, maxRelative, nonFinite, lossFallback});
  } catch (e) {
    self.postMessage({error: String((e as Error).stack ?? e)});
  }
};
