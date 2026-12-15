import {unpack} from '../../base/assets';
import {DEFAULT_PARAMS} from '../../config/defaults';
import {resolveRoiParams} from '../common/parameters';
import type {JitterContextBounds} from '../../components/analysis/motion/jitter';
import {arenaLayout} from '../../components/analysis/motion/jitter-core/abi';
import {JitterWasm, loadJitterWasm} from '../../components/analysis/motion/jitter-core/wasm';

let modulePromise: ReturnType<typeof loadJitterWasm> | undefined;

/** An independent instance of the packaged coordinator handles selection snapshots. */
export async function measureSelection(data: {
  bitmap: ImageBitmap;
  bounds: JitterContextBounds;
  id: string;
  revision: number;
}) {
  const {bitmap, bounds, id, revision} = data;
  let core: JitterWasm | undefined;
  try {
    modulePromise ??= unpack('jitter').then(async (blob) =>
      loadJitterWasm(await blob.arrayBuffer()),
    );
    const native = await modulePromise;
    const {ctxW: w, ctxH: h} = bounds;
    const surface = new OffscreenCanvas(w, h);
    const ctx = surface.getContext('2d', {willReadFrequently: true})!;
    ctx.drawImage(bitmap, 0, 0);
    const {data: rgba} = ctx.getImageData(0, 0, w, h);
    const input = new Int32Array(w * h);
    for (let i = 0; i < input.length; i++) {
      const r = rgba[4 * i],
        g = rgba[4 * i + 1],
        b = rgba[4 * i + 2];
      const y = (4899 * r + 9617 * g + 1868 * b + 8192) >> 14;
      input[i] = y | (r << 8) | (g << 16) | (b << 24);
    }
    core = new JitterWasm(native, arenaLayout(bounds, resolveRoiParams({}, DEFAULT_PARAMS), 1, 1));
    self.postMessage({id, revision, features: core.featureHistogram(input)});
  } catch {
    self.postMessage({id, revision, error: true});
  } finally {
    core?.close();
    bitmap.close();
  }
}
