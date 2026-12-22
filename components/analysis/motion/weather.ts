import type {Rect} from '../../contracts/types';

function median(v: number[]): number {
  v.sort((a, b) => a - b);
  return (v[v.length >> 1] + v[(v.length - 1) >> 1]) / 2;
}
// Theil–Sen joint intercept. The samples are stable tile means, not object boxes.
export function weatherFit(
  previous: Uint8Array,
  current: Uint8Array,
  width: number,
  height: number,
  dt: number,
) {
  if (!(dt > 0)) return null;
  const a: number[] = [],
    b: number[] = [];
  for (let ty = 0; ty < 4; ty++)
    for (let tx = 0; tx < 4; tx++) {
      let old = 0,
        now = 0,
        count = 0;
      for (let y = Math.floor((ty * height) / 4); y < Math.floor(((ty + 1) * height) / 4); y += 3)
        for (let x = Math.floor((tx * width) / 4); x < Math.floor(((tx + 1) * width) / 4); x += 3) {
          const p = previous[y * width + x],
            c = current[y * width + x];
          if (Math.min(p, c) < 3 || Math.max(p, c) > 252) continue;
          old += p;
          now += c;
          count++;
        }
      if (count) {
        a.push(old / count);
        b.push(now / count);
      }
    }
  if (a.length < 3) return null;
  const slopes: number[] = [];
  for (let i = 0; i < a.length; i++)
    for (let j = 0; j < i; j++)
      if (Math.abs(a[i] - a[j]) >= 4) slopes.push((b[i] - b[j]) / (a[i] - a[j]));
  const gain = slopes.length ? Math.max(0.25, Math.min(4, median(slopes))) : 1;
  const bias = median(b.map((v, i) => v - gain * a[i]));
  const change = median(b.map((v, i) => Math.abs(v - a[i])));
  return change >= 0.15 && change <= Math.max(3, dt * 10) ? {gain, bias} : null;
}
export function weatherExplainsRoi(
  fit: ReturnType<typeof weatherFit>,
  previous: Uint8Array,
  current: Uint8Array,
  width: number,
  height: number,
  roi: Rect,
) {
  if (!fit) return false;
  const x0 = Math.floor(roi.x * width),
    y0 = Math.floor(roi.y * height);
  const x1 = Math.min(width, Math.ceil((roi.x + roi.w) * width)),
    y1 = Math.min(height, Math.ceil((roi.y + roi.h) * height));
  let sum = 0;
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      const i = y * width + x;
      const error = Math.abs(
        current[i] - Math.max(0, Math.min(255, previous[i] * fit.gain + fit.bias)),
      );
      if (error > 6) return false;
      sum += error;
    }
  return sum <= 2 * Math.max(1, (x1 - x0) * (y1 - y0));
}
