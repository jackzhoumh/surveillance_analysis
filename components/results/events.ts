import {csvFormatRows} from 'd3-dsv';
import {wallTime} from '../../base/time.ts';
import {DEFAULT_PARAMS} from '../../config/defaults.ts';
import {resolveRoiParams} from '../../analyzer/common/parameters.ts';
import {detectNightLightVehicles} from '../analysis/motion/night-vehicle.ts';
import {filterStationaryTracks, type MotionEvidence} from '../analysis/motion/stability.ts';
import {trackRoiEvents, type TrackRoiInput, type PureMotionSpanRef} from '../analysis/motion/tracker.ts';
import type {
  FrameThumbnail,
  MotionEvent,
  Params,
  Region,
  RoiFrameObservation,
  Snapshot,
  Span,
  SpanRange,
  Target,
} from '../contracts/types';

export interface FileMeta {
  fileBytes?: number;
  relativePath?: string;
  camera?: string;
}

export interface MergeOptions {
  deviceJobs?: TrackRoiInput[];
  conditionalRoiIds?: Set<string>;
  taskId?: string;
  regions?: Region[];
  params?: Params;
  observationsByKey?: Map<string, RoiFrameObservation[]>;
  thumbnailsByKey?: Map<string, FrameThumbnail[]>;
  fileMeta?: Map<string, FileMeta>;
  fileNamesById?: Map<string, string>;
}

export function attachSpanStatus(event: MotionEvent, spans: PureMotionSpanRef[]) {
  const covering = spans.filter(s => s.start <= event.end + 1e-4 && s.end >= event.start - 1e-4);
  if (covering.length) {
    event.truncatedStart = covering.some(s => s.truncatedStart);
    event.truncatedEnd = covering.some(s => s.truncatedEnd);
    event.recognitionIncomplete = covering.some(s => s.recognitionIncomplete);
  }
  return event;
}

function stitchAdjacentSpans(spans: Span[]): Span[] {
  const ordered = spans
    .slice()
    .sort(
      (a, b) =>
        a.fileId.localeCompare(b.fileId) ||
        a.roiId.localeCompare(b.roiId) ||
        a.first - b.first ||
        (a.shardFrom ?? a.first) - (b.shardFrom ?? b.first),
    );
  const merged: Span[] = [];
  for (const span of ordered) {
    const prev = merged.at(-1);
    if (
      prev &&
      prev.fileId === span.fileId &&
      prev.roiId === span.roiId &&
      prev.last + 1 >= span.first
    ) {
      if (span.first > prev.last) {
        prev.end = span.end;
        prev.truncatedEnd = span.truncatedEnd;
        prev.closedByNegative = span.closedByNegative;
        prev.recognitionIncomplete = !!(prev.recognitionIncomplete || span.recognitionIncomplete);
        prev.last = span.last;
        for (let k = 0; k < span.targets.length; k++) {
          prev.targets.push(span.targets[k]);
          if (prev.motionMetrics || span.motionMetrics) {
            prev.motionMetrics ??= Array(prev.targets.length - 1).fill(undefined);
            prev.motionMetrics.push(span.motionMetrics?.[k]);
          }
        }
      } else if (span.last > prev.last) {
        // Dynamic right-extension overlap: preceding shard's continuous crossing span
        // supersedes [span.first, prev.last]; stitch continuation frames past prev.last.
        const cutoffFrame = prev.last;
        const cutoffTime = prev.end;
        prev.end = span.end;
        prev.truncatedEnd = span.truncatedEnd;
        prev.closedByNegative = span.closedByNegative;
        prev.recognitionIncomplete = !!(prev.recognitionIncomplete || span.recognitionIncomplete);
        prev.last = span.last;
        for (let k = 0; k < span.targets.length; k++) {
          const t = span.targets[k];
          const m = span.motionMetrics?.[k];
          const isAfter = m?.n !== undefined ? m.n > cutoffFrame : t.time > cutoffTime + 1e-7;
          if (!isAfter) continue;
          prev.targets.push(t);
          if (prev.motionMetrics || span.motionMetrics) {
            prev.motionMetrics ??= Array(prev.targets.length - 1).fill(undefined);
            prev.motionMetrics.push(m);
          }
        }
      } else if (span.last === prev.last && prev.truncatedEnd && !span.truncatedEnd) {
        prev.truncatedEnd = false;
        prev.closedByNegative = span.closedByNegative;
      }
      if (!prev.thumbnail && span.thumbnail) {
        prev.thumbnail = span.thumbnail;
        prev.evidenceTime = span.evidenceTime;
      }
    } else {
      merged.push({
        ...span,
        targets: span.targets.slice(),
        motionMetrics: span.motionMetrics ? span.motionMetrics.slice() : undefined,
      });
    }
  }
  return merged;
}

export function mergeSpans(spans: Span[], minimum: number, options?: MergeOptions): MotionEvent[] {
  const merged = stitchAdjacentSpans(spans);

  // Legacy path (used by synthetic span-only unit tests calling mergeSpans(parts, min) directly):
  const hasEnhancedContext = Boolean(
    options?.regions?.length ||
      options?.observationsByKey?.size,
  );
  if (!hasEnhancedContext) {
    const conditionalRoiIds = options?.conditionalRoiIds;
    const finalized: MotionEvent[] = [];
    for (const s of merged) {
      let targets = s.targets;
      let start = s.start;
      let end = s.end;
      if (targets.length >= 2 && s.motionMetrics?.some((m) => m !== undefined)) {
        const filtered = filterStationaryTracks(targets, s.motionMetrics);
        if (conditionalRoiIds?.has(s.roiId)) {
          if (!filtered.length) continue;
          targets = filtered;
          start = filtered[0].time;
          end = filtered[filtered.length - 1].time;
        } else {
          targets = filtered;
        }
      }
      if (end - start + 1e-7 < minimum) continue;
      const {
        shardFrom: _sf,
        shardTo: _st,
        closedByNegative: _cn,
        motionMetrics: _mm,
        observations: _obs,
        thumbnails: _th,
        ...clean
      } = s;
      finalized.push({...clean, start, end, targets});
    }
    return finalized.sort(
      (a, b) => a.fileName.localeCompare(b.fileName) || a.start - b.start || a.number - b.number,
    );
  }

  // Enhanced deterministic post-stitch pipeline:
  // Per (fileId, roiId), apply per-ROI parameters, micro_jitter evaluation,
  // nighttime headlight+motion vehicle inference, and ByteTrack multi-object tracking.
  const globalParams: Params = options?.params
    ? {...options.params, minimum}
    : {...DEFAULT_PARAMS, minimum};
  const regionById = new Map((options?.regions ?? []).map((r) => [r.id, r]));
  const conditionalRoiIds = options?.conditionalRoiIds ?? new Set<string>();
  const taskId = options?.taskId ?? 'task';

  const groupKeys = new Set<string>();
  const spansByKey = new Map<string, Span[]>();
  for (const s of merged) {
    const key = s.fileId + '\0' + s.roiId;
    groupKeys.add(key);
    let list = spansByKey.get(key);
    if (!list) {
      list = [];
      spansByKey.set(key, list);
    }
    list.push(s);
  }
  for (const k of options?.observationsByKey?.keys() ?? []) groupKeys.add(k);

  const finalized: MotionEvent[] = [];

  for (const key of groupKeys) {
    const sep = key.indexOf('\0');
    const fileId = key.slice(0, sep);
    const roiId = key.slice(sep + 1);
    const roiSpans = spansByKey.get(key) ?? [];
    const roi =
      regionById.get(roiId) ??
      (roiSpans[0]
        ? {
            id: roiId,
            number: roiSpans[0].number,
            name: roiSpans[0].roiName,
            enabled: true,
            x: 0,
            y: 0,
            w: 1,
            h: 1,
          }
        : undefined);
    if (!roi) continue;

    const eff = resolveRoiParams(roi, globalParams);
    const fileName =
      roiSpans[0]?.fileName ?? options?.fileNamesById?.get(fileId) ?? fileId;
    const fmeta = options?.fileMeta?.get(fileId);

    const thumbs: FrameThumbnail[] = [];
    const extThumbs = options?.thumbnailsByKey?.get(key);
    if (extThumbs?.length) {
      for (const th of extThumbs) thumbs.push(th);
    }
    for (const s of roiSpans) {
      if (s.thumbnail) {
        thumbs.push({n: s.first, time: s.evidenceTime ?? s.start, image: s.thumbnail});
      }
      if (s.thumbnails?.length) {
        for (const th of s.thumbnails) thumbs.push(th);
      }
    }

    if (eff.detectionMode === 'micro_jitter') continue; // Device-confirmed events are journaled separately.

    // Standard ROI: gather targets, metrics, observations, and pure-motion spans.
    const allTargets: Target[] = [];
    const allMetrics: (MotionEvidence | undefined)[] = [];
    for (const s of roiSpans) {
      for (let i = 0; i < s.targets.length; i++) {
        allTargets.push(s.targets[i]);
        allMetrics.push(s.motionMetrics?.[i]);
      }
    }
    const observations = [
      ...(options?.observationsByKey?.get(key) ?? []),
      ...roiSpans.flatMap((s) => s.observations ?? []),
    ];

    const nightResult = !options?.deviceJobs && observations.length
      ? detectNightLightVehicles({
          observations,
          existingTargets: allTargets,
          roi,
          params: eff,
        })
      : undefined;

    const input: TrackRoiInput = {
      fileId,
      fileName,
      taskId,
      roi,
      params: eff,
      conditional: conditionalRoiIds.has(roiId),
      targets: allTargets,
      motionMetrics: allMetrics,
      observations,
      nightResult,
      pureMotionSpans: roiSpans.map((s) => ({
        first: s.first,
        last: s.last,
        start: s.start,
        end: s.end,
        truncatedStart: s.truncatedStart,
        truncatedEnd: s.truncatedEnd,
        recognitionIncomplete: s.recognitionIncomplete,
      })),
      thumbnails: thumbs,
      meta: fmeta,
    };
    if(options?.deviceJobs) {
      options.deviceJobs.push(input);
      continue;
    }
    const tracked = trackRoiEvents(input);

    // Attach exact per-span truncation & incomplete flags from covering stitched spans.
    for (const ev of tracked) {
      finalized.push(attachSpanStatus(ev,roiSpans));
    }
  }

  return finalized.sort(
    (a, b) =>
      a.fileName.localeCompare(b.fileName) ||
      a.start - b.start ||
      a.number - b.number ||
      (a.trackId ?? a.id).localeCompare(b.trackId ?? b.id),
  );
}

export function confirmedCount(ranges: SpanRange[], minimum: number) {
  const ordered = ranges
    .slice()
    .sort((a, b) =>
      a.fileId < b.fileId
        ? -1
        : a.fileId > b.fileId
          ? 1
          : a.roiId < b.roiId
            ? -1
            : a.roiId > b.roiId
              ? 1
              : a.first - b.first,
    );
  let count = 0,
    active: SpanRange | undefined;
  for (const next of ordered) {
    if (
      active &&
      active.fileId === next.fileId &&
      active.roiId === next.roiId &&
      active.last + 1 >= next.first
    ) {
      if (next.last > active.last) {
        active.last = next.last;
        active.end = next.end;
      }
    } else {
      if (active && active.end - active.start + 1e-7 >= minimum) count++;
      active = {...next};
    }
  }
  return count + (active && active.end - active.start + 1e-7 >= minimum ? 1 : 0);
}
export const eventLabels = (e: MotionEvent) => [...new Set(e.targets.map((t) => t.label))];

export const EXPORT_CSV_HEADERS = [
  'task_id',
  'event_id',
  'file_id',
  'file_name',
  'roi',
  'start_s',
  'end_s',
  'duration_s',
  'wall_start',
  'wall_end',
  'thumbnail_time_s',
  'classes',
  'confidence',
  'detections_json',
  'model_sha256',
  'task_status',
  'partial',
  'truncated_start',
  'truncated_end',
  'recognition_incomplete',
  'target_types',
  'target_colors',
  'observed_colors',
  'camera',
  'relative_path',
  'track_id',
  'inference_source',
  'evidence_reasons',
  'jitter_metrics_json',
  'file_bytes',
  'roi_id',
  'roi_number',
  'jitter_route_json',
] as const;

export function buildExportCsvText(
  events: MotionEvent[],
  snapshot: Snapshot,
  outcome: {status: string; partial: boolean;resources?: unknown} = {status: 'done', partial: false},
): string {
  const files = new Map(snapshot.inputs.map((f) => [f.id, f]));
  const regions = new Map(snapshot.regions.map((r) => [r.id, r]));
  const sources = new Map(snapshot.inputs.map((f) => [f.id, f.info?.wall ?? null]));
  const rows: string[][] = [
    [...EXPORT_CSV_HEADERS],
    ...events.map((e) => {
      const inputFile = files.get(e.fileId);
      const region = regions.get(e.roiId);
      return [
        snapshot.id,
        e.id,
        e.fileId,
        e.fileName,
        e.roiName,
        String(e.start),
        String(e.end),
        String(e.end - e.start),
        sources.get(e.fileId) != null ? wallTime(sources.get(e.fileId)!, e.start) : '',
        sources.get(e.fileId) != null ? wallTime(sources.get(e.fileId)!, e.end) : '',
        e.evidenceTime != null ? String(e.evidenceTime) : '',
        eventLabels(e).join('|'),
        e.targets.length
          ? String(e.targets.reduce((max, t) => Math.max(max, t.confidence), 0))
          : '',
        JSON.stringify(e.targets),
        snapshot.model.digest,
        outcome.status,
        String(outcome.partial),
        String(!!e.truncatedStart),
        String(!!e.truncatedEnd),
        String(!!e.recognitionIncomplete),
        JSON.stringify(region?.targetTypes ?? []),
        JSON.stringify(region?.targetColors ?? []),
        [
          ...new Set(
            e.targets.flatMap((t) => (t.colors?.length ? t.colors.map((c) => c.name) : ['未知'])),
          ),
        ].join('|'),
        e.camera ?? inputFile?.camera ?? '',
        e.relativePath ?? inputFile?.relativePath ?? '',
        e.trackId ?? '',
        e.inferenceSource ?? '',
        (e.evidenceReasons ?? []).join('|'),
        e.jitterMetrics ? JSON.stringify(e.jitterMetrics) : '',
        String(e.fileBytes ?? inputFile?.bytes ?? ''),
        e.roiId,
        String(e.number),
        JSON.stringify((outcome.resources as {jitterRegions?:Record<string,Record<string,unknown>>})?.jitterRegions?.[e.fileId]?.[e.roiId] ?? (outcome.resources as {jitterFiles?:Record<string,unknown>})?.jitterFiles?.[e.fileId]) ?? '',
      ];
    }),
  ];
  return '\uFEFF' + csvFormatRows(rows);
}
