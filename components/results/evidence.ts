import type {
  FrameThumbnail,
  MotionEvent,
  Params,
  Region,
  RoiFrameObservation,
  Span,
} from '../contracts/types';
import type {Checkpoint} from '../../analyzer/common/protocol';
import {hasConditions} from '../analysis/motion/target-colors.ts';
import {mergeSpans, confirmedCount, type FileMeta} from './events.ts';
import type {TrackRoiInput} from '../analysis/motion/tracker';
export interface Coverage {
  fileId: string;
  first: number;
  last: number;
  start: number;
  end: number;
}
interface Shard {
  fileId: string;
  name: string;
  from: number;
  to: number;
  last: number;
  fullLast: number;
  start: number;
  end: number;
  fullEnd: number;
  sequence: number;
  active: Map<string, Span>;
  pending: Set<string>;
}
export class EvidenceLog {
  readonly spans: Span[] = [];
  readonly shards = new Map<string, Shard>();
  bytes = 0;
  readonly taskId: string;
  private regions: Region[];
  private remaining: number;
  private params?: Params;
  private fileMeta?: Map<string, FileMeta>;
  private spanVersion = 0;
  private readonly jitterEvents = new Map<
    string,
    Map<string, {event: MotionEvent; closed: boolean}>
  >();
  private readonly bytesByFile = new Map<string, number>();
  private currentFile = '';
  discardFile(fileId: string) {
    this.bytes -= this.bytesByFile.get(fileId) ?? 0;
    this.bytesByFile.delete(fileId);
    this.jitterEvents.delete(fileId);
    for (let i = this.spans.length - 1; i >= 0; i--)
      if (this.spans[i].fileId === fileId) this.spans.splice(i, 1);
    for (const [id, shard] of this.shards) if (shard.fileId === fileId) this.shards.delete(id);
    for (const index of [this.observationsByKey, this.thumbnailsByKey])
      for (const key of index.keys()) if (key.startsWith(fileId + '\0')) index.delete(key);
    this.spanVersion++;
  }
  private cachedCount?: {version: number; minimum: number; value: number};
  private observationsByKey = new Map<string, Map<number, RoiFrameObservation>>();
  private thumbnailsByKey = new Map<string, FrameThumbnail[]>();
  private fileNamesById = new Map<string, string>();

  constructor(
    taskId: string,
    regions: Region[],
    remaining: number,
    options?: {params?: Params; fileMeta?: Map<string, FileMeta>},
  ) {
    this.taskId = taskId;
    this.regions = regions;
    this.remaining = remaining;
    this.params = options?.params;
    this.fileMeta = options?.fileMeta;
  }
  setRemaining(remaining: number) {
    this.remaining = remaining;
  }
  open(id: string, fileId: string, name: string, from: number, to = Infinity) {
    this.fileNamesById.set(fileId, name);
    this.shards.set(id, {
      fileId,
      name,
      from,
      to,
      last: from - 1,
      fullLast: from - 1,
      start: 0,
      end: 0,
      fullEnd: 0,
      sequence: 0,
      active: new Map(),
      pending: new Set(),
    });
  }
  private reserve(n: number) {
    if (this.bytes + n > this.remaining) throw new Error('结果证据达到批量分析内存预算');
    this.bytes += n;
    this.bytesByFile.set(this.currentFile, (this.bytesByFile.get(this.currentFile) ?? 0) + n);
  }
  private tryReserve(n: number): boolean {
    if (this.bytes + n > this.remaining) return false;
    this.bytes += n;
    this.bytesByFile.set(this.currentFile, (this.bytesByFile.get(this.currentFile) ?? 0) + n);
    return true;
  }
  private roiKey(fileId: string, roiId: string) {
    return fileId + '\0' + roiId;
  }
  private recordSample(
    s: Shard,
    r: Region,
    n: number,
    time: number,
    positive: boolean,
    thumbnail?: Blob,
  ) {
    if (!positive) {
      const open = s.active.get(r.id);
      if (open) open.closedByNegative = true;
      s.active.delete(r.id);
      return;
    }
    let span = s.active.get(r.id);
    if (!span) {
      this.reserve(768 + 2 * (thumbnail?.size ?? 0));
      span = {
        id: [this.taskId, s.fileId, r.id, n].join('-'),
        roiId: r.id,
        roiName: r.name,
        number: r.number,
        fileId: s.fileId,
        fileName: s.name,
        first: n,
        last: n,
        shardFrom: s.from,
        shardTo: s.to,
        start: time,
        end: time,
        targets: [],
        motionMetrics: [],
        thumbnail,
        evidenceTime: time,
      };
      this.spans.push(span);
      s.active.set(r.id, span);
      if (thumbnail) {
        const key = this.roiKey(s.fileId, r.id);
        let list = this.thumbnailsByKey.get(key);
        if (!list) {
          list = [];
          this.thumbnailsByKey.set(key, list);
        }
        list.push({n, time, image: thumbnail});
      }
    }
    span.last = n;
    span.end = time;
    span.recognitionIncomplete = true;
    this.spanVersion++;
  }
  apply(m: Checkpoint) {
    const s = this.shards.get(m.shardId);
    if (!s || this.taskId !== m.taskId || m.sequence <= s.sequence) return false;
    this.currentFile = s.fileId;
    if (m.type === 'jitter_event') {
      if (m.event.fileId !== s.fileId) return false;
      let entries = this.jitterEvents.get(s.fileId);
      if (!entries) {
        entries = new Map();
        this.jitterEvents.set(s.fileId, entries);
      }
      const prev = entries.get(m.event.id);
      if (!prev) this.reserve(768);
      const oldSize = prev?.event.thumbnail?.size ?? 0;
      const newSize = m.event.thumbnail?.size ?? 0;
      if (newSize > oldSize) this.reserve(2 * (newSize - oldSize));
      entries.set(m.event.id, {event: m.event, closed: m.closed});
      this.spanVersion++;
    } else if (m.type === 'motion') {
      if (m.n !== s.last + 1) return false;
      if (s.pending.size) return false;
      if (s.last < s.from) s.start = m.time;
      s.last = m.n;
      s.end = m.time;
      if (!m.extended && m.n < s.to) {
        s.fullLast = m.n;
        s.fullEnd = m.time;
      }
      s.pending = new Set(m.pending ?? []);
      const scope =
        m.extended && m.activeRois
          ? this.regions.filter((r) => m.activeRois!.includes(r.id))
          : this.regions;
      for (const r of scope) {
        if (!s.pending.has(r.id))
          this.recordSample(s, r, m.n, m.time, m.positive.includes(r.id), m.thumbnail);
      }
      if (m.observations) {
        for (const [roiId, obs] of Object.entries(m.observations)) {
          const key = this.roiKey(s.fileId, roiId);
          let map = this.observationsByKey.get(key);
          if (!map) {
            map = new Map();
            this.observationsByKey.set(key, map);
          }
          if (!map.has(obs.n) && this.tryReserve(160 + (obs.blobs?.length ?? 0) * 48)) {
            map.set(obs.n, obs);
          }
        }
      }
    } else if (m.type === 'thumbnail') {
      const time = m.time ?? s.end;
      const starts = m.roiIds
        .map((id) => s.active.get(id))
        .filter((span) => span?.first === m.n && !span.thumbnail);
      if (starts.length) {
        this.reserve(m.image.size * 2 * starts.length);
        for (const span of starts) span!.thumbnail = m.image;
      }
      // Record per-ROI timestamped thumbnail for multi-object & jitter event alignment.
      const extraCost = starts.length ? 0 : m.image.size * 2;
      if (extraCost === 0 || this.tryReserve(extraCost)) {
        for (const roiId of m.roiIds) {
          const key = this.roiKey(s.fileId, roiId);
          let list = this.thumbnailsByKey.get(key);
          if (!list) {
            list = [];
            this.thumbnailsByKey.set(key, list);
          }
          if (list.length < 120) list.push({n: m.n, time, image: m.image});
        }
      }
    } else if (m.type === 'classified') {
      // Attach ByteTrack Stage-2 low-confidence targets to the frame observation regardless of
      // whether high-confidence targets passed on this frame.
      if (m.lowTargets?.length) {
        const key = this.roiKey(s.fileId, m.roiId);
        let map = this.observationsByKey.get(key);
        if (!map) {
          map = new Map();
          this.observationsByKey.set(key, map);
        }
        const existing = map.get(m.n);
        if (existing && this.tryReserve(m.lowTargets.length * 160)) {
          existing.lowTargets = m.lowTargets;
          existing.lowMetrics = m.lowMetrics;
        }
      }
      if (s.pending.has(m.roiId)) {
        if (m.n !== s.last) return false;
        s.pending.delete(m.roiId);
        const region = this.regions.find((r) => r.id === m.roiId)!;
        this.recordSample(s, region, m.n, s.end, !!m.targets.length);
        if (!m.targets.length) {
          s.sequence = m.sequence;
          return true;
        }
      }
      const span = s.active.get(m.roiId);
      if (!span || span.last !== m.n || !span.recognitionIncomplete) return false;
      this.reserve(
        m.targets.reduce(
          (sum, t) => sum + 416 + 4 * t.label.length + (t.colors?.length ?? 0) * 64,
          0,
        ),
      );
      for (let k = 0; k < m.targets.length; k++) {
        span.targets.push(m.targets[k]);
        span.motionMetrics!.push(m.motionMetrics?.[k]);
      }
      span.recognitionIncomplete = false;
    }
    s.sequence = m.sequence;
    return true;
  }
  count(minimum: number) {
    if (
      this.cachedCount &&
      this.cachedCount.version === this.spanVersion &&
      this.cachedCount.minimum === minimum
    ) {
      return this.cachedCount.value;
    }
    const value =
      confirmedCount(this.spans, minimum) +
      [...this.jitterEvents.values()].reduce((n, rows) => n + rows.size, 0);
    this.cachedCount = {version: this.spanVersion, minimum, value};
    return value;
  }
  coverage(): Coverage[] {
    const all = [...this.shards.values()]
      .filter((s) => s.fullLast >= s.from)
      .sort((a, b) => a.fileId.localeCompare(b.fileId) || a.from - b.from);
    const merged: Coverage[] = [];
    for (const s of all) {
      const p = merged.at(-1);
      if (p && p.fileId === s.fileId && p.last + 1 >= s.from) {
        if (s.fullLast > p.last) {
          p.last = s.fullLast;
          p.end = s.fullEnd;
        }
      } else {
        merged.push({
          fileId: s.fileId,
          first: s.from,
          last: s.fullLast,
          start: s.start,
          end: s.fullEnd,
        });
      }
    }
    return merged;
  }
  finish(
    minimum: number,
    partial: boolean,
    counts: Map<string, number>,
    failed: Set<string> = new Set(),
    deviceJobs?: TrackRoiInput[],
  ): MotionEvent[] {
    const coverage = this.coverage();
    const unresolved = new Set(
      [...this.shards.values()].flatMap((s) =>
        [...s.pending].map((roi) => JSON.stringify([s.fileId, roi, s.last])),
      ),
    );
    const known = (file: string, roi: string, i: number) =>
      coverage.some((c) => c.fileId === file && c.first <= i && i <= c.last) &&
      !unresolved.has(JSON.stringify([file, roi, i]));
    const spans = this.spans
      .filter((s) => partial || !failed.has(s.fileId))
      .map((s) => ({
        ...s,
        truncatedStart: partial && s.first > 0 && !known(s.fileId, s.roiId, s.first - 1),
        truncatedEnd:
          partial &&
          !s.closedByNegative &&
          s.last + 1 < (counts.get(s.fileId) ?? Infinity) &&
          !known(s.fileId, s.roiId, s.last + 1),
      }));
    const conditionalRoiIds = new Set(this.regions.filter(hasConditions).map((r) => r.id));

    const obsMap = new Map<string, RoiFrameObservation[]>();
    for (const [k, byN] of this.observationsByKey) {
      const fileId = k.split('\0')[0];
      if (!partial && failed.has(fileId)) continue;
      obsMap.set(k, [...byN.values()]);
    }
    const thumbMap = new Map<string, FrameThumbnail[]>();
    for (const [k, list] of this.thumbnailsByKey) {
      const fileId = k.split('\0')[0];
      if (!partial && failed.has(fileId)) continue;
      thumbMap.set(k, list);
    }

    const events = mergeSpans(spans, minimum, {
      deviceJobs,
      conditionalRoiIds,
      taskId: this.taskId,
      regions: this.regions,
      params: this.params,
      observationsByKey: obsMap,
      thumbnailsByKey: thumbMap,
      fileMeta: this.fileMeta,
      fileNamesById: this.fileNamesById,
    });
    for (const [fileId, rows] of this.jitterEvents) {
      if (!partial && failed.has(fileId)) continue;
      for (const {event, closed} of rows.values())
        events.push({
          ...event,
          ...this.fileMeta?.get(fileId),
          truncatedEnd: event.truncatedEnd || (partial && !closed) || undefined,
        });
    }
    return events.sort(
      (a, b) =>
        a.fileName.localeCompare(b.fileName) ||
        a.start - b.start ||
        a.number - b.number ||
        (a.trackId ?? a.id).localeCompare(b.trackId ?? b.id),
    );
  }
}
