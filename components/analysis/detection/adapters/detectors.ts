import type {ModelSpec, Rect} from '../../../contracts/types';
import {clamp} from '../../../../base/time.ts';
type Tensor = {data: ArrayLike<number | bigint>; dims: readonly number[]};
type Box = {
  left: number;
  top: number;
  right: number;
  bottom: number;
  score: number;
  category: number;
};
export type Hit = Rect & {label: string; confidence: number};

const _f16Buf = new ArrayBuffer(4);
const _f32View = new Float32Array(_f16Buf);
const _u32View = new Uint32Array(_f16Buf);

/** Convert Float32 values into IEEE-754 binary16 bit patterns (round-to-nearest-even). */
export function f32ToF16(src: Float32Array): Uint16Array {
  const dst = new Uint16Array(src.length);
  for (let i = 0; i < src.length; i++) {
    _f32View[0] = src[i];
    const x = _u32View[0];
    const sign = (x >>> 16) & 0x8000;
    const exp = ((x >>> 23) & 0xff) - 112;
    const mant = x & 0x7fffff;
    if (exp <= 0) {
      if (exp < -10) {
        dst[i] = sign;
      } else {
        const m = (mant | 0x800000) >>> (1 - exp);
        const half = (m + 0x0fff + ((m >>> 13) & 1)) >>> 13;
        dst[i] = sign | half;
      }
    } else if (exp === 143) {
      dst[i] = sign | 0x7c00 | (mant ? 0x0200 | (mant >>> 13) : 0);
    } else if (exp > 30) {
      dst[i] = sign | 0x7c00;
    } else {
      const round =
        (mant & 0x1fff) > 0x1000 || ((mant & 0x1fff) === 0x1000 && ((mant >>> 13) & 1) === 1)
          ? 1
          : 0;
      const bits = ((exp << 10) | (mant >>> 13)) + round;
      dst[i] = sign | Math.min(0x7c00, bits);
    }
  }
  return dst;
}

/** Decode IEEE-754 binary16 uint16 bit patterns into Float32 values. */
export function f16ToF32(src: ArrayLike<number>): Float32Array {
  const dst = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const h = src[i] & 0xffff;
    const sign = (h & 0x8000) << 16;
    const exp = (h >>> 10) & 0x1f;
    const mant = h & 0x03ff;
    if (exp === 0) {
      if (mant === 0) {
        _u32View[0] = sign;
      } else {
        let m = mant;
        let e = -1;
        do {
          e++;
          m <<= 1;
        } while ((m & 0x0400) === 0);
        _u32View[0] = sign | ((127 - 15 - e) << 23) | ((m & 0x03ff) << 13);
      }
    } else if (exp === 31) {
      _u32View[0] = sign | 0x7f800000 | (mant << 13);
    } else {
      _u32View[0] = sign | ((exp + 112) << 23) | (mant << 13);
    }
    dst[i] = _f32View[0];
  }
  return dst;
}
export function tensorGeometry(srcW: number, srcH: number, spec: ModelSpec) {
  const n = spec.size;
  const sw = Math.max(1, srcW);
  const sh = Math.max(1, srcH);
  const ratio = Math.min(n / sw, n / sh);
  const stretch = spec.resize === 'stretch' || spec.profile === 'rtdetr';
  const w = stretch ? n : Math.max(1, Math.round(sw * ratio));
  const h = stretch ? n : Math.max(1, Math.round(sh * ratio));
  const left = spec.profile === 'yolox' ? 0 : Math.floor((n - w) / 2);
  const top = spec.profile === 'yolox' ? 0 : Math.floor((n - h) / 2);
  const padVal = spec.profile === 'nanodet' ? 0 : 114;
  const scale = spec.scale ?? (spec.profile === 'nanodet' ? 1 : 1 / 255);
  return {n, left, top, w, h, padVal, scale};
}

export function imageTensor(
  ctx: OffscreenCanvasRenderingContext2D,
  source: ImageBitmap,
  spec: ModelSpec,
) {
  const {n, left, top, w, h, scale} = tensorGeometry(source.width, source.height, spec);
  ctx.fillStyle = spec.profile === 'nanodet' ? '#000' : '#727272';
  ctx.fillRect(0, 0, n, n);
  ctx.drawImage(source, left, top, w, h);
  const pix = ctx.getImageData(0, 0, n, n).data,
    values = new Float32Array(n * n * 3);
  for (let i = 0; i < n * n; i++)
    for (let c = 0; c < 3; c++) {
      const v = pix[4 * i + (spec.color === 'bgr' ? 2 - c : c)];
      values[spec.layout === 'nhwc' ? i * 3 + c : c * n * n + i] =
        (v * scale - (spec.mean?.[c] ?? 0)) / (spec.std?.[c] ?? 1);
    }
  return {values, left, top, w, h};
}

/**
 * Pure-CPU bilinear letterbox + normalize directly from raw RGBA pixels.
 * Used on All-CPU analysis lanes to completely avoid Canvas/ImageBitmap GPU transfers.
 */
export function rgbaTensor(
  rgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  spec: ModelSpec,
) {
  const {n, left, top, w, h, padVal, scale} = tensorGeometry(srcW, srcH, spec);
  const values = new Float32Array(n * n * 3);
  const bgr = spec.color === 'bgr';
  const nhwc = spec.layout === 'nhwc';
  const m0 = spec.mean?.[0] ?? 0;
  const m1 = spec.mean?.[1] ?? 0;
  const m2 = spec.mean?.[2] ?? 0;
  const s0 = spec.std?.[0] ?? 1;
  const s1 = spec.std?.[1] ?? 1;
  const s2 = spec.std?.[2] ?? 1;
  const plane = n * n;

  const p0 = (padVal * scale - m0) / s0;
  const p1 = (padVal * scale - m1) / s1;
  const p2 = (padVal * scale - m2) / s2;

  if (nhwc) {
    for (let i = 0, o = 0; i < plane; i++, o += 3) {
      values[o] = p0;
      values[o + 1] = p1;
      values[o + 2] = p2;
    }
  } else {
    values.fill(p0, 0, plane);
    values.fill(p1, plane, plane * 2);
    values.fill(p2, plane * 2, plane * 3);
  }

  const maxX = Math.max(0, srcW - 1);
  const maxY = Math.max(0, srcH - 1);
  for (let dy = 0; dy < h; dy++) {
    const syF = ((dy + 0.5) * srcH) / h - 0.5;
    const y0 = Math.max(0, Math.min(maxY, Math.floor(syF)));
    const y1 = Math.min(maxY, y0 + 1);
    const qy = Math.round(Math.max(0, Math.min(1, syF - y0)) * 256);
    const qy0 = 256 - qy;
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    const dstRow = (top + dy) * n + left;

    for (let dx = 0; dx < w; dx++) {
      const sxF = ((dx + 0.5) * srcW) / w - 0.5;
      const x0 = Math.max(0, Math.min(maxX, Math.floor(sxF)));
      const x1 = Math.min(maxX, x0 + 1);
      const qx = Math.round(Math.max(0, Math.min(1, sxF - x0)) * 256);
      const qx0 = 256 - qx;

      const i00 = (row0 + x0) * 4;
      const i10 = (row0 + x1) * 4;
      const i01 = (row1 + x0) * 4;
      const i11 = (row1 + x1) * 4;

      const w00 = qx0 * qy0;
      const w10 = qx * qy0;
      const w01 = qx0 * qy;
      const w11 = qx * qy;

      const r = (rgba[i00] * w00 + rgba[i10] * w10 + rgba[i01] * w01 + rgba[i11] * w11 + 32768) >> 16;
      const g =
        (rgba[i00 + 1] * w00 +
          rgba[i10 + 1] * w10 +
          rgba[i01 + 1] * w01 +
          rgba[i11 + 1] * w11 +
          32768) >>
        16;
      const b =
        (rgba[i00 + 2] * w00 +
          rgba[i10 + 2] * w10 +
          rgba[i01 + 2] * w01 +
          rgba[i11 + 2] * w11 +
          32768) >>
        16;

      const c0 = ((bgr ? b : r) * scale - m0) / s0;
      const c1 = (g * scale - m1) / s1;
      const c2 = ((bgr ? r : b) * scale - m2) / s2;

      const idx = dstRow + dx;
      if (nhwc) {
        const o = idx * 3;
        values[o] = c0;
        values[o + 1] = c1;
        values[o + 2] = c2;
      } else {
        values[idx] = c0;
        values[plane + idx] = c1;
        values[plane * 2 + idx] = c2;
      }
    }
  }
  return {values, left, top, w, h};
}
function suppress(boxes: Box[]) {
  const kept: Box[] = [];
  for (const b of boxes.sort((a, b) => b.score - a.score)) {
    const overlap = kept.some((k) => {
      if (k.category !== b.category) return false;
      const inter =
        Math.max(0, Math.min(k.right, b.right) - Math.max(k.left, b.left)) *
        Math.max(0, Math.min(k.bottom, b.bottom) - Math.max(k.top, b.top));
      return (
        inter /
          (Math.max(0, (k.right - k.left) * (k.bottom - k.top)) +
            Math.max(0, (b.right - b.left) * (b.bottom - b.top)) -
            inter) >
        0.6
      );
    });
    if (!overlap) kept.push(b);
    if (kept.length === 100) break;
  }
  return kept;
}
export function parseDetections(
  outputs: Record<string, Tensor>,
  s: ModelSpec,
  threshold: number,
  mapping: {left: number; top: number; w: number; h: number},
): Hit[] {
  const tensors = Object.values(outputs),
    boxes: Box[] = [],
    n = s.size;
  const add = (x: number, y: number, r: number, b: number, score: number, category: number) => {
    if ((s.profile === 'split' || s.profile === 'nms') && s.boxOrder === 'yxyx') {
      [x, y] = [y, x];
      [r, b] = [b, r];
    }
    if (
      Number.isFinite(x + y + r + b + score + category) &&
      score >= threshold &&
      r > x &&
      b > y &&
      Number.isInteger(category) &&
      category >= 0 &&
      category < s.labels.length &&
      Boolean(s.labels[category])
    )
      boxes.push({left: x, top: y, right: r, bottom: b, score, category});
  };
  if (s.profile === 'nanodet') {
    const levels = tensors.filter((t) => t.dims.length === 3 && t.dims[2] === s.labels.length);
    if (!levels.length) throw new Error('NanoDet 分类输出与类别表不匹配');
    for (const cls of levels) {
      const count = cls.dims[1],
        width = Math.round(Math.sqrt(count)),
        stride = n / width;
      const reg = tensors.find((t) => t !== cls && t.dims[1] === count && t.dims[2] === 32);
      if (!reg || width * width !== count) throw new Error('缺少对应的 NanoDet 边框输出');
      for (let i = 0; i < count; i++) {
        let score = -Infinity,
          category = 0;
        for (let c = 0; c < s.labels.length; c++) {
          const v = Number(cls.data[i * s.labels.length + c]);
          if (v > score) {
            score = v;
            category = c;
          }
        }
        if (score < threshold) continue;
        const distances: number[] = [];
        for (let k = 0; k < 4; k++) {
          let max = -Infinity;
          const start = (i * 4 + k) * 8;
          for (let j = 0; j < 8; j++) max = Math.max(max, Number(reg.data[start + j]));
          let weight = 0,
            sum = 0;
          for (let j = 0; j < 8; j++) {
            const v = Math.exp(Number(reg.data[start + j]) - max);
            weight += v;
            sum += j * v;
          }
          distances.push((stride * sum) / weight);
        }
        const x = (i % width) * stride + 0.5 * (stride - 1),
          y = Math.floor(i / width) * stride + 0.5 * (stride - 1);
        add(
          x - distances[0],
          y - distances[1],
          x + distances[2],
          y + distances[3],
          score,
          category,
        );
      }
    }
  } else if (s.profile === 'rtdetr') {
    const logits = outputs.logits,
      coords = outputs.pred_boxes;
    if (
      !logits ||
      !coords ||
      logits.dims.at(-1) !== s.labels.length ||
      coords.dims.at(-1) !== 4 ||
      logits.dims[1] !== coords.dims[1]
    )
      throw new Error('RT-DETR 输出与类别表不匹配');
    for (let i = 0; i < coords.dims[1]; i++) {
      const [x, y, w, h] = Array.from({length: 4}, (_, k) => Number(coords.data[i * 4 + k]) * n);
      for (let c = 0; c < s.labels.length; c++) {
        const score = 1 / (1 + Math.exp(-Number(logits.data[i * s.labels.length + c])));
        add(x - w / 2, y - h / 2, x + w / 2, y + h / 2, score, c);
      }
    }
  } else if (s.profile === 'yolox') {
    const t = tensors[0],
      channels = 5 + s.labels.length;
    if (
      t?.dims.at(-1) !== channels ||
      t.dims[1] !== [8, 16, 32].reduce((a, k) => a + (n / k) ** 2, 0)
    )
      throw new Error('YOLOX 网格或类别表不匹配');
    let j = 0;
    for (const stride of [8, 16, 32])
      for (let y = 0; y < n / stride; y++)
        for (let x = 0; x < n / stride; x++, j++) {
          const offset = j * channels,
            at = (k: number) => Number(t.data[offset + k]);
          let best = 0;
          for (let c = 1; c < s.labels.length; c++) if (at(5 + c) > at(5 + best)) best = c;
          const score = at(4) * at(5 + best);
          if (score < threshold) continue;
          const cx = (at(0) + x) * stride,
            cy = (at(1) + y) * stride,
            w = Math.exp(at(2)) * stride,
            h = Math.exp(at(3)) * stride;
          add(cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2, score, best);
        }
  } else if (s.profile === 'split') {
    const box = tensors.find((t) => t.dims.at(-1) === 4);
    const scores = Object.entries(outputs).find(([k]) => /score|conf/i.test(k))?.[1];
    const classes = Object.entries(outputs).find(([k]) => /class|label/i.test(k))?.[1];
    if (
      !box ||
      !scores ||
      !classes ||
      box.data.length / 4 !== scores.data.length ||
      classes.data.length !== scores.data.length
    )
      throw new Error('分离输出需要 boxes、scores、classes 及匹配的目标数');
    for (let i = 0; i < scores.data.length; i++)
      add(
        Number(box.data[4 * i]),
        Number(box.data[4 * i + 1]),
        Number(box.data[4 * i + 2]),
        Number(box.data[4 * i + 3]),
        Number(scores.data[i]),
        Number(classes.data[i]),
      );
  } else {
    const t = tensors[0],
      dims = t?.dims.slice(-2);
    if (!t || !dims || dims.length !== 2) throw new Error('检测输出必须是二维或单批三维张量');
    if (s.profile === 'nms') {
      if (dims[1] !== 6) throw new Error('NMS 输出应为 [N,6] 或 [1,N,6]');
      for (let i = 0; i < dims[0]; i++) {
        const j = i * 6;
        add(
          Number(t.data[j]),
          Number(t.data[j + 1]),
          Number(t.data[j + 2]),
          Number(t.data[j + 3]),
          Number(t.data[j + 4]),
          Number(t.data[j + 5]),
        );
      }
    } else {
      const begin = s.profile === 'yolo-objectness' ? 5 : 4,
        channels = begin + s.labels.length;
      const transposed = dims[0] === channels;
      if (!transposed && dims[1] !== channels)
        throw new Error('YOLO 输出通道数与类别表或目标分数设置不匹配');
      const count = transposed ? dims[1] : dims[0];
      for (let i = 0; i < count; i++) {
        const at = (c: number) => Number(t.data[transposed ? c * count + i : i * channels + c]);
        let best = 0,
          score = at(begin);
        for (let c = 1; c < s.labels.length; c++)
          if (at(begin + c) > score) {
            best = c;
            score = at(begin + c);
          }
        if (begin === 5) score *= at(4);
        if (score < threshold) continue;
        add(
          at(0) - at(2) / 2,
          at(1) - at(3) / 2,
          at(0) + at(2) / 2,
          at(1) + at(3) / 2,
          score,
          best,
        );
      }
    }
  }
  const factor = s.normalizedBoxes ? n : 1;
  return (
    s.profile === 'rtdetr'
      ? boxes.sort((a, b) => b.score - a.score).slice(0, 300)
      : s.profile === 'nms'
        ? boxes
        : suppress(boxes)
  ).flatMap((b) => {
    const left = clamp((b.left * factor - mapping.left) / mapping.w, 0, 1),
      top = clamp((b.top * factor - mapping.top) / mapping.h, 0, 1);
    const right = clamp((b.right * factor - mapping.left) / mapping.w, 0, 1),
      bottom = clamp((b.bottom * factor - mapping.top) / mapping.h, 0, 1);
    return right > left && bottom > top
      ? [
          {
            x: left,
            y: top,
            w: right - left,
            h: bottom - top,
            label: s.labels[b.category],
            confidence: b.score,
          },
        ]
      : [];
  });
}
