import {installAssets} from '../../../base/assets';
import {Engine} from '../../../components/analysis/detection/engine';
import {LiteDetector} from '../../../components/analysis/detection/litert';
import {CATALOG} from '../../../components/analysis/detection/models/catalog';
import {
  imageTensor,
  parseDetections,
} from '../../../components/analysis/detection/adapters/detectors';
import {detectionAgreement} from '../../../components/analysis/detection/pair-validation';
import {probeAdapter} from '../../../components/analysis/motion/webgpu';
self.onmessage = async ({data}) => {
  installAssets(data.assets);
  let cpu: Engine, lite: LiteDetector, device: any;
  const bitmaps: ImageBitmap[] = [];
  try {
    const m = {
      ...CATALOG.find((v) => v.id === data.id),
      bytes: data.onnx,
      liteBytes: data.tflite,
      liteRt: {
        filename: data.tflite.name,
        digest: data.digest,
        byteLength: data.tflite.size,
        onnxDigest: data.onnxDigest,
      },
    };
    const {adapter, diagnostic} = await probeAdapter();
    if (!adapter || diagnostic.code !== 'ready' || !(diagnostic.vendor || diagnostic.architecture))
      throw Error('No confirmed physical WebGPU');
    for (const photo of data.photos) bitmaps.push(await createImageBitmap(photo));
    if (data.faults) {
      // Exercise the unregistered/custom path and the same production engine used by a fused worker.
      const custom = {...m, id: 'custom-pair-test'};
      const opts = {gpu: true, heapBytes: 128 * 1048576, gpuBytes: 96 * 1048576};
      cpu = await Engine.open(custom as any, opts);
      if (cpu.backend !== 'WebGPU / LiteRT' || !cpu.validatedPair)
        throw Error('Custom validation failed: ' + JSON.stringify(cpu.diagnostic));
      const before = await cpu.infer(bitmaps[0], 0.35);
      const actual = (cpu as any).device;
      actual.destroy();
      await actual.lost;
      const after = await cpu.infer(bitmaps[0], 0.35),
        path = cpu.backend,
        reason = cpu.diagnostic.liteRtReason;
      const next = await cpu.infer(bitmaps[0], 0.35);
      if (
        !before.length ||
        !detectionAgreement(before, after).matched ||
        !detectionAgreement(after, next).matched ||
        path.includes('LiteRT') ||
        !reason?.startsWith('device_lost')
      )
        throw Error('Same-sample device loss fallback failed: ' + JSON.stringify([path, reason]));
      await cpu.close();
      cpu = undefined;
      const broken = new Blob(['not a flatbuffer']);
      cpu = await Engine.open(
        {...custom, liteBytes: broken, liteRt: {...m.liteRt, byteLength: broken.size}} as any,
        opts,
      );
      if (cpu.backend.includes('LiteRT') || !(await cpu.infer(bitmaps[0], 0.35)).length)
        throw Error('Corrupt companion blocked ONNX');
      self.postMessage({
        ok: true,
        deviceLossBackend: path,
        reason,
        corruptBackend: cpu.backend,
        matched: before.length,
      });
      return;
    }
    const start = performance.now();
    let submissions = 0;
    lite = await LiteDetector.open(m as any, adapter, 0, (d) => {
      device = d;
      const submit = d.queue.submit.bind(d.queue);
      d.queue.submit = (v: any) => {
        submissions++;
        submit(v);
      };
    });
    const ctx = new OffscreenCanvas(m.size, m.size).getContext('2d', {willReadFrequently: true})!;
    const observed = [],
      counts = [],
      costs = [];
    let first = 0;
    for (let i = 0; i < bitmaps.length; i++) {
      const v = imageTensor(ctx, bitmaps[i], m as any);
      const t = performance.now();
      const out = await lite.run(v.values);
      const hits = parseDetections(out, m as any, 0.35, v);
      costs.push(performance.now() - t);
      if (!i) first = performance.now() - start;
      for (const o of Object.values(out))
        for (let j = 0; j < o.data.length; j++)
          if (!Number.isFinite(Number(o.data[j]))) throw Error('Non-finite tensor values');
      observed.push(hits);
      counts.push(hits.length);
    }
    await device.queue.onSubmittedWorkDone();
    if (!submissions || !counts.some(Boolean))
      throw Error('No physical GPU submissions or no positive reference detections');
    lite.close();
    lite = undefined;
    device.destroy();
    device = undefined;
    cpu = await Engine.open(m as any, {gpu: false, disableLiteRt: true, heapBytes: 0, gpuBytes: 0});
    let minIoU = 1,
      maxConfidenceDelta = 0;
    for (let i = 0; i < bitmaps.length; i++) {
      const hits = await cpu.infer(bitmaps[i], 0.35);
      const agreement = detectionAgreement(hits, observed[i]);
      minIoU = Math.min(minIoU, agreement.minIoU);
      maxConfidenceDelta = Math.max(maxConfidenceDelta, agreement.maxConfidenceDelta);
      if (!agreement.matched)
        throw Error(
          'Detection parity failed on frame ' +
            (i + 1) +
            ' (ORT ' +
            hits.length +
            ', LiteRT ' +
            observed[i].length +
            ')',
        );
    }
    self.postMessage({
      ok: true,
      counts,
      minIoU,
      maxConfidenceDelta,
      submissions,
      firstMs: Math.round(first),
      inferenceMs: costs.map(Math.round),
      vendor: diagnostic.vendor,
      architecture: diagnostic.architecture,
    });
  } catch (e) {
    self.postMessage({ok: false, reason: String((e as Error).message).slice(0, 450)});
  } finally {
    try {
      lite?.close();
    } finally {
      device?.destroy();
      await cpu?.close();
      bitmaps.forEach((b) => b.close());
    }
  }
};
