import type {MotionEvent, Target} from '../contracts/types';

interface AtTime {
  target: Target;
  start: number;
  end: number;
  order: number;
}

/** Index once when results or the active recording change. Preserve overlay paint order at ties. */
export class DisplayTargets {
  private rows: AtTime[] = [];
  constructor(events: readonly MotionEvent[], fileId?: string, roiId?: string) {
    for (const e of events) {
      if (e.fileId !== fileId || (roiId !== undefined && e.roiId !== roiId)) continue;
      for (const target of e.targets)
        this.rows.push({target, start: e.start, end: e.end, order: this.rows.length});
    }
    this.rows.sort((a, b) => a.target.time - b.target.time || a.order - b.order);
  }
  at(time: number, tolerance: number): Target[] {
    let lo = 0,
      hi = this.rows.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.rows[mid].target.time < time - tolerance) lo = mid + 1;
      else hi = mid;
    }
    const matches: AtTime[] = [];
    for (let i = lo; i < this.rows.length && this.rows[i].target.time <= time + tolerance; i++) {
      const r = this.rows[i];
      if (
        Math.abs(r.target.time - time) <= tolerance &&
        time >= r.start - tolerance &&
        time <= r.end + tolerance
      )
        matches.push(r);
    }
    return matches.sort((a, b) => a.order - b.order).map((r) => r.target);
  }
}
