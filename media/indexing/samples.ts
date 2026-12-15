import {lastAt} from '../../base/time.ts';
import type {KeyPoint} from '../../components/contracts/types';

/** Select actual presentation timestamps on a file-wide grid, once per visible frame. */
export function sampleTimes(times: Float64Array, duration: number, interval: number): Float64Array {
  if (!times.length) return new Float64Array(0);
  const slots = interval > 0 ? Math.ceil(duration / interval) : times.length;
  const selected = new Float64Array(Math.max(0, Math.min(times.length, slots)));
  let previous = -Infinity,
    length = 0;
  if (!(interval > 0)) {
    for (const t of times)
      if (t > previous) {
        previous = t;
        selected[length++] = t;
      }
  } else {
    let frame = 0;
    for (let i = 0; i < slots;) {
      const target = i * interval;
      while (frame + 1 < times.length && times[frame + 1] <= target + 1e-7) frame++;
      if (times[frame] > previous) {
        previous = times[frame];
        selected[length++] = previous;
      }
      if (frame + 1 === times.length) break;
      // Skip grid cells that provably select the same sample. Visit the preceding
      // grid point too, to retain the original floating-point equality convention.
      const next = Math.ceil((times[frame + 1] - 1e-7) / interval) - 1;
      i = Number.isFinite(next) ? Math.max(i + 1, next) : i + 1;
    }
  }
  return length === selected.length ? selected : selected.slice(0, length);
}

/** Return the minimal contiguous slice of keyframes needed to seek and decode [start, end]. */
export function keysForRange(keys: KeyPoint[], start: number, end: number): KeyPoint[] {
  if (keys.length <= 4) return keys;
  const firstIdx = Math.max(
    0,
    lastAt(keys, start, (k) => k.time),
  );
  const lastIdx = lastAt(keys, end, (k) => k.time);
  const toIdx = Math.min(keys.length, Math.max(firstIdx, lastIdx) + 2);
  return keys.slice(firstIdx, toIdx);
}
