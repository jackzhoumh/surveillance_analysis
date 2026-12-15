import type {MotionEvent} from '../contracts/types';
/** Merge subpixel coverage on each ROI lane; interaction always uses original events. */
export function intervalMarks(events: MotionEvent[], lo: number, hi: number, pixels: number) {
  const bins = Math.max(1, Math.floor(pixels)),
    span = hi - lo;
  if (!(span > 0)) return [];
  const visible = events.filter((e) => e.end >= lo && e.start <= hi);
  if (visible.length <= bins)
    return visible.map((e) => ({
      roi: 'R' + e.number,
      range: [Math.max(lo, e.start), Math.min(hi, Math.max(e.end, e.start + span / bins))],
    }));
  const lanes = Array.from({length: 5}, () => new Int32Array(bins + 1));
  for (const e of visible) {
    const lane = lanes[e.number - 1];
    if (!lane) continue;
    const start = Math.min(bins - 1, Math.max(0, Math.floor(((e.start - lo) * bins) / span)));
    const end = Math.min(bins, Math.max(start + 1, Math.ceil(((e.end - lo) * bins) / span)));
    lane[start]++;
    lane[end]--;
  }
  const marks: {roi: string; range: number[]}[] = [];
  lanes.forEach((lane, row) => {
    let depth = 0,
      start = 0;
    for (let i = 0; i <= bins; i++) {
      const next = depth + lane[i];
      if (!depth && next) start = i;
      if (depth && !next)
        marks.push({
          roi: 'R' + (row + 1),
          range: [lo + (start * span) / bins, lo + (i * span) / bins],
        });
      depth = next;
    }
  });
  return marks;
}
