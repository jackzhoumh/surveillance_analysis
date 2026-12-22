import type {JitterRoute} from '../contracts/types';
import {csvParse} from 'd3-dsv';
import {z} from 'zod';
import {DEFAULT_PARAMS, restoreParams} from '../../config/defaults.ts';
import {normalizeRegions} from '../../analyzer/common/regions.ts';
import type {MotionEvent, Recording, Region, Snapshot, TargetSource} from '../contracts/types';

import {readReport, type EventReport} from './report.ts';
import {MAX_IMPORT_BYTES} from './report-codec.ts';
export {MAX_IMPORT_BYTES};

const SAFE_THUMBNAIL_DATA_URL_RE = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=\r\n]+)$/;

const unitNum = z.number().finite().min(0).max(1);

const colorItemSchema = z.object({
  name: z.string().min(1).max(32),
  share: z.number().finite().min(0).max(1),
});

const targetSourceSchema = z.enum([
  'detector',
  'detector-lowconf',
  'night-light-motion',
  'dark-motion',
  'pixel-jitter',
  'pixel-impact',
]);

const inferenceSourceSchema = z.enum([
  'detector',
  'night-light-motion',
  'dark-motion',
  'pixel-jitter',
  'pixel-impact',
  'pure-motion',
]);

const targetSchema = z.object({
  x: unitNum,
  y: unitNum,
  w: unitNum,
  h: unitNum,
  label: z.string().min(1).max(128),
  confidence: z.number().finite().min(0).max(1),
  time: z.number().finite().min(0),
  colors: z.array(colorItemSchema).optional(),
  trackId: z.string().max(128).optional(),
  source: targetSourceSchema.optional(),
  colorUncertain: z.boolean().optional(),
});

const jitterMetricsSchema = z.object({
  kind: z.enum(['jitter', 'impact']),
  peakShiftPx: z.number().finite().min(0),
  residualShiftPx: z.number().finite().min(0),
  oscillationCount: z.number().int().min(0),
  haloGuarded: z.boolean(),
  contactDetected: z.boolean().optional(),
});

const jsonEventSchema = z
  .object({
    id: z.string().min(1).max(256),
    fileId: z.string().min(1).max(256),
    fileName: z.string().min(1).max(512),
    roiId: z.string().min(1).max(128),
    roiName: z.string().min(1).max(128),
    number: z.number().int().min(1).max(99),
    start: z.number().finite().min(0),
    end: z.number().finite().min(0),
    targets: z.array(targetSchema).default([]),
    thumbnail: z.string().nullable().optional(),
    evidenceTime: z.number().finite().min(0).optional(),
    truncatedStart: z.boolean().optional(),
    truncatedEnd: z.boolean().optional(),
    recognitionIncomplete: z.boolean().optional(),
    trackId: z.string().max(128).optional(),
    inferenceSource: inferenceSourceSchema.optional(),
    evidenceReasons: z.array(z.string().max(64)).optional(),
    jitterMetrics: jitterMetricsSchema.optional(),
    fileBytes: z.number().int().min(0).optional(),
    relativePath: z.string().max(1024).optional(),
    camera: z.string().max(128).optional(),
  })
  .refine((e) => e.end + 1e-7 >= e.start, {message: '事件结束时刻不能早于开始时刻'});

const jsonInputFileSchema = z.object({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(512),
  bytes: z.number().int().min(0).default(0),
  relativePath: z.string().max(1024).optional(),
  camera: z.string().max(128).optional(),
  info: z.any().optional(),
  error: z.string().optional(),
});

const jitterAttemptSchema = z.object({
  stageMs: z.record(z.string().max(64), z.number().finite().nonnegative()).optional(),
  uploadedBytes: z.number().int().nonnegative().optional(),
  textureBytes: z.number().int().nonnegative().optional(),
  verifiedFrames: z.number().int().nonnegative(),
  grayMismatchFrames: z.number().int().nonnegative().optional(),
  firstGrayMismatchSample: z.number().int().nonnegative().optional(),
  inputCheckMs: z.number().finite().nonnegative(),
  readbackBytes: z.number().int().nonnegative(),
  peakVramBytes: z.number().int().nonnegative(),
});
const routeSchema = jitterAttemptSchema.extend({
  version: z.string().min(1).max(80),
  backend: z.enum(['cpu', 'webgpu']),
  decoder: z
    .enum(['ffmpeg-wasm', 'webcodecs-hardware-preferred', 'webcodecs-browser-selected'])
    .optional(),
  fallback: z.string().max(1024).optional(),
  gpuAttempt: jitterAttemptSchema.optional(),
});
const nonnegative = z.number().finite().nonnegative();
const batchSummarySchema = z.object({
  cpuLimit: nonnegative.int().optional(),
  peakCpuPermits: nonnegative.int().optional(),
  foregroundLevel: z.number().int().min(0).max(3).optional(),
  foregroundReason: z.string().max(64).optional(),
  foregroundWaitMs: nonnegative.optional(),
  foregroundThrottleMs: nonnegative.optional(),
  stageTimes: z.record(z.string().min(1).max(80), nonnegative).optional(),
  workByDevice: z
    .record(
      z.string().min(1).max(256),
      z.object({
        units: nonnegative.int(),
        samples: nonnegative.int(),
        elapsedMs: nonnegative,
        firstStartMs: nonnegative.optional(),
        lastFinishMs: nonnegative.optional(),
      }),
    )
    .optional(),
});
const jsonExportSchema = z.object({
  schema: z.literal(3),
  resources: batchSummarySchema
    .extend({
      jitterFiles: z.record(z.string().max(256), routeSchema).optional(),
      jitterRegions: z
        .record(z.string().max(256), z.record(z.string().max(256), routeSchema))
        .optional(),
    })
    .optional(),
  scope: z.string().optional(),
  status: z.string().optional(),
  partial: z.boolean().optional(),
  errors: z.record(z.string(), z.string()).optional(),
  coverage: z.array(z.any()).optional(),
  snapshot: z.object({
    id: z.string().min(1),
    created: z.string().default(() => new Date().toISOString()),
    files: z.array(z.string()).default([]),
    inputs: z.array(jsonInputFileSchema).default([]),
    regions: z.array(z.any()).default([]),
    params: z.any().optional(),
    model: z
      .looseObject({
        id: z.string().optional(),
        name: z.string().optional(),
        digest: z.string().optional(),
      })
      .optional(),
    mode: z.enum(['auto', 'software']).default('auto'),
  }),
  events: z.array(jsonEventSchema),
});

export interface ImportedResultsPayload {
  batchSummary?: z.infer<typeof batchSummarySchema>;
  jitterFiles?: Record<string, JitterRoute>;
  jitterRegions?: Record<string, Record<string, JitterRoute>>;
  format: 'html' | 'json' | 'csv';
  provenance?: Pick<
    EventReport,
    'resources' | 'backends' | 'coverage' | 'diagnostics' | 'snapshot' | 'errors'
  >;
  fileName: string;
  snapshot: Snapshot;
  events: MotionEvent[];
  errors: Record<string, string>;
  status: string;
  partial: boolean;
  restorableRegions: Region[];
}

export interface EventVideoMatch {
  matched: boolean;
  recording?: Recording;
  matchMethod?: 'fileId' | 'relativePath+bytes' | 'fileName+bytes' | 'relativePath' | 'fileName';
}

export interface EventVideoMatchSummary {
  byEventId: Map<string, EventVideoMatch>;
  matchedEventCount: number;
  missingEventCount: number;
  matchedFileCount: number;
  missingFileCount: number;
  missingFileNames: string[];
  /** Events whose fileId is remapped to the live loaded Recording.id (for Timeline & VideoDeck). */
  linkedEvents: MotionEvent[];
}

function decodeSafeThumbnail(dataUrl: string | null | undefined): Blob | undefined {
  if (!dataUrl) return undefined;
  const m = SAFE_THUMBNAIL_DATA_URL_RE.exec(dataUrl.trim());
  if (!m) return undefined;
  const mime = `image/${m[1]}`;
  const b64 = m[2].replace(/[\r\n]/g, '');
  if (b64.length > 2 * 1024 * 1024) return undefined;
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], {type: mime});
  } catch {
    return undefined;
  }
}

function parseBool(v: string | undefined): boolean {
  if (!v) return false;
  const s = v.trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes';
}

function parseFiniteNum(v: string | undefined): number | undefined {
  if (v == null || !v.trim()) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function parseJsonSafe<T>(raw: string | undefined, schema: z.ZodType<T>): T | undefined {
  if (!raw || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw);
    const checked = schema.safeParse(parsed);
    return checked.success ? checked.data : undefined;
  } catch {
    return undefined;
  }
}

/** Parse and validate exported JSON (schema v3) text into an ImportedResultsPayload. */
export function parseImportedJsonText(
  text: string,
  fileName = 'imported.json',
): ImportedResultsPayload {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('JSON 解析失败，请确认文件为本工具导出的运动侦测结果 JSON');
  }
  return parseDocument(raw, fileName);
}

function parseDocument(
  raw: unknown,
  fileName: string,
  images?: Blob[],
  imageRefs?: (number | null)[],
): ImportedResultsPayload {
  const parsed = jsonExportSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path?.length ? issue.path.join('.') + ': ' : '';
    throw new Error(`结果文件格式校验失败（${path}${issue?.message ?? '结构不合法'}）`);
  }
  const doc = parsed.data;
  const original = raw as EventReport;
  const restorableRegions = normalizeRegions(doc.snapshot.regions);
  // Older reports counted every changed pixel equally and defaulted to 10%.
  for (const region of restorableRegions) {
    if (
      region.params?.detectionMode === 'micro_jitter' &&
      region.params.nonFeatureWeight === undefined
    ) {
      region.params.nonFeatureWeight = 1;
      region.params.minChangedPixelPercent ??= 10;
    }
  }
  const inputById = new Map(doc.snapshot.inputs.map((f) => [f.id, f]));

  // Preserve false, zero and empty values in the original records across round trips.
  const events: MotionEvent[] = doc.events.map(({thumbnail, ...event}, index) => {
    const input = inputById.get(event.fileId);
    const ref = imageRefs?.[index];
    const image = ref != null ? images![ref] : decodeSafeThumbnail(thumbnail);
    return {
      ...event,
      fileBytes: event.fileBytes ?? input?.bytes,
      relativePath: event.relativePath ?? input?.relativePath,
      camera: event.camera ?? input?.camera,
      ...(image ? {thumbnail: image} : {}),
    } as MotionEvent;
  });

  const snapshot: Snapshot = {
    id: doc.snapshot.id,
    created: doc.snapshot.created,
    files: doc.snapshot.files.length
      ? doc.snapshot.files
      : [...new Set(events.map((e) => e.fileId))],
    inputs: doc.snapshot.inputs.length
      ? doc.snapshot.inputs
      : [...new Map(events.map((e) => [e.fileId, e])).values()].map((e) => ({
          id: e.fileId,
          name: e.fileName,
          bytes: e.fileBytes ?? 0,
          relativePath: e.relativePath,
          camera: e.camera,
        })),
    regions: restorableRegions,
    params: restoreParams(doc.snapshot.params),
    model: (doc.snapshot.model as Snapshot['model'] | undefined) ?? {
      id: 'imported',
      name: '导入结果快照',
      profile: 'nanodet',
      size: 416,
      labels: [],
      digest: '',
      source: 'imported',
      license: '',
    },
    mode: doc.snapshot.mode,
  };

  return {
    format: images ? 'html' : 'json',
    // Preserve the original diagnostics on re-export. The UI uses only the validated subset.
    provenance: {
      snapshot: images ? original.snapshot : snapshot,
      errors: doc.errors ?? {},
      resources: original.resources,
      backends: original.backends,
      coverage: doc.coverage ?? [],
      diagnostics: original.diagnostics,
    },
    batchSummary: doc.resources ? batchSummarySchema.parse(doc.resources) : undefined,
    jitterFiles: doc.resources?.jitterFiles,
    jitterRegions: doc.resources?.jitterRegions,
    fileName,
    snapshot,
    events,
    errors: doc.errors ?? {},
    status: doc.status ?? 'done',
    partial: Boolean(doc.partial),
    restorableRegions,
  };
}

/** Parse and validate exported CSV text (via d3-dsv) into an ImportedResultsPayload. */
export function parseImportedCsvText(
  text: string,
  fileName = 'imported.csv',
): ImportedResultsPayload {
  const clean = text.replace(/^\uFEFF/, '');
  const rows = csvParse(clean);
  const cols = new Set(rows.columns);
  const required = ['event_id', 'file_id', 'file_name', 'roi', 'start_s', 'end_s'];
  for (const col of required) {
    if (!cols.has(col)) {
      throw new Error(`CSV 缺少必需列：${col}`);
    }
  }

  let taskId = 'imported-' + Date.now();
  let modelDigest = '';
  let status = 'done';
  let partial = false;
  const jitterFiles: Record<string, JitterRoute> = Object.create(null);
  const jitterRegions: Record<string, Record<string, JitterRoute>> = Object.create(null);
  const inputsById = new Map<
    string,
    {id: string; name: string; bytes: number; relativePath?: string; camera?: string}
  >();
  const roiOrder = new Map<string, number>();
  const events: MotionEvent[] = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const id = (r.event_id ?? '').trim();
    const fileId = (r.file_id ?? '').trim();
    const fName = (r.file_name ?? '').trim();
    const roiName = (r.roi ?? '').trim();
    const start = parseFiniteNum(r.start_s);
    const end = parseFiniteNum(r.end_s);
    if (!id || !fileId || !fName || !roiName || start === undefined || end === undefined) {
      throw new Error(`CSV 第 ${i + 2} 行缺少关键字段或时间戳无效`);
    }
    if (start < 0 || end + 1e-7 < start) {
      throw new Error(`CSV 第 ${i + 2} 行事件起止时间无效`);
    }
    if (r.task_id?.trim()) taskId = r.task_id.trim();
    if (r.model_sha256?.trim()) modelDigest = r.model_sha256.trim();
    if (r.task_status?.trim()) status = r.task_status.trim();
    if (parseBool(r.partial)) partial = true;

    const roiId = (r.roi_id ?? '').trim() || `imported-roi-${roiName}`;
    let num = parseFiniteNum(r.roi_number);
    if (num === undefined || num < 1 || num > 99) {
      if (!roiOrder.has(roiId)) roiOrder.set(roiId, roiOrder.size + 1);
      num = roiOrder.get(roiId)!;
    }

    const targets = parseJsonSafe(r.detections_json, z.array(targetSchema)) ?? [];
    const route = parseJsonSafe(r.jitter_route_json, routeSchema);
    if (route) {
      const byRoi: Record<string, JitterRoute> = (jitterRegions[fileId] ??= Object.create(null));
      byRoi[roiId] = route;
      if (Object.values(byRoi).every((r) => r.backend === route.backend))
        jitterFiles[fileId] = route;
      else delete jitterFiles[fileId];
    }
    const jitterMetrics = parseJsonSafe(r.jitter_metrics_json, jitterMetricsSchema);
    const infSrcCheck = inferenceSourceSchema.safeParse((r.inference_source ?? '').trim());
    const reasons = (r.evidence_reasons ?? '')
      .split('|')
      .map((s) => s.trim())
      .filter(Boolean);
    const fileBytes = parseFiniteNum(r.file_bytes);
    const relativePath = (r.relative_path ?? '').trim() || undefined;
    const camera = (r.camera ?? '').trim() || undefined;
    const evidenceTime = parseFiniteNum(r.thumbnail_time_s);

    if (!inputsById.has(fileId)) {
      inputsById.set(fileId, {
        id: fileId,
        name: fName,
        bytes: fileBytes !== undefined && fileBytes >= 0 ? Math.round(fileBytes) : 0,
        relativePath,
        camera,
      });
    }

    events.push({
      id,
      fileId,
      fileName: fName,
      roiId,
      roiName,
      number: Math.round(num),
      start,
      end,
      targets: targets.map((t) => ({
        ...t,
        source: t.source as TargetSource | undefined,
      })),
      ...(evidenceTime !== undefined ? {evidenceTime} : {}),
      ...(parseBool(r.truncated_start) ? {truncatedStart: true} : {}),
      ...(parseBool(r.truncated_end) ? {truncatedEnd: true} : {}),
      ...(parseBool(r.recognition_incomplete) ? {recognitionIncomplete: true} : {}),
      ...(r.track_id?.trim() ? {trackId: r.track_id.trim()} : {}),
      ...(infSrcCheck.success ? {inferenceSource: infSrcCheck.data} : {}),
      ...(reasons.length ? {evidenceReasons: reasons} : {}),
      ...(jitterMetrics ? {jitterMetrics} : {}),
      ...(fileBytes !== undefined ? {fileBytes: Math.round(fileBytes)} : {}),
      ...(relativePath ? {relativePath} : {}),
      ...(camera ? {camera} : {}),
    });
  }

  const snapshot: Snapshot = {
    id: taskId,
    created: new Date().toISOString(),
    files: [...inputsById.keys()],
    inputs: [...inputsById.values()],
    regions: [],
    params: {...DEFAULT_PARAMS},
    model: {
      id: 'imported-csv',
      name: 'CSV 导入快照',
      profile: 'nanodet',
      size: 416,
      labels: [],
      digest: modelDigest,
      source: 'imported',
      license: '',
    },
    mode: 'auto',
  };

  return {
    format: 'csv',
    jitterFiles,
    jitterRegions,
    fileName,
    snapshot,
    events,
    errors: {},
    status,
    partial,
    restorableRegions: [],
  };
}

/** Inspect by content. Never attach or navigate to a user-supplied document. */
export async function importResultsFile(file: File): Promise<ImportedResultsPayload> {
  if (file.size <= 0) throw new Error('所选结果文件为空');
  if (file.size > MAX_IMPORT_BYTES) {
    throw new Error('结果文件超过 100 MiB 上限，无法导入');
  }
  const text = await file.text();
  const trimmed = text.replace(/^\uFEFF/, '').trimStart();
  if (/^<!doctype html>/i.test(trimmed) || /\.html?$/i.test(file.name)) {
    if (typeof DecompressionStream === 'undefined')
      throw Error('当前浏览器不支持原生 Gzip 解压 / Gzip is unavailable');
    const {doc, images} = await readReport(trimmed);
    const refs = doc.events.map((event: {thumbnail?: number | null}) => {
      const ref = event.thumbnail;
      delete event.thumbnail;
      return ref;
    });
    return parseDocument(doc, file.name, images, refs);
  }
  const isJson = file.name.toLowerCase().endsWith('.json') || trimmed.startsWith('{');
  return isJson ? parseImportedJsonText(text, file.name) : parseImportedCsvText(text, file.name);
}

/**
 * Reactively match imported (or existing) MotionEvents against currently loaded Recordings.
 * Matching priority:
 *  1. Exact fileId
 *  2. relativePath + file size (bytes)
 *  3. fileName + file size (bytes)
 *  4. relativePath
 *  5. fileName (preferring matching duration if snapshot info is available)
 */
export function matchImportedEvents(
  events: MotionEvent[],
  snapshot: Snapshot | undefined,
  loadedFiles: Recording[],
): EventVideoMatchSummary {
  const readyFirst = loadedFiles
    .slice()
    .sort((a, b) => Number(Boolean(a.error)) - Number(Boolean(b.error)));
  const byId = new Map<string, Recording>();
  const byRelPath = new Map<string, Recording[]>();
  const byName = new Map<string, Recording[]>();

  for (const r of readyFirst) {
    byId.set(r.id, r);
    if (r.relativePath) {
      const list = byRelPath.get(r.relativePath) ?? [];
      list.push(r);
      byRelPath.set(r.relativePath, list);
    }
    const nlist = byName.get(r.file.name) ?? [];
    nlist.push(r);
    byName.set(r.file.name, nlist);
  }

  const inputById = new Map((snapshot?.inputs ?? []).map((f) => [f.id, f]));
  const byEventId = new Map<string, EventVideoMatch>();
  const matchedFileKeys = new Set<string>();
  const missingFileKeys = new Map<string, string>();
  const linkedEvents: MotionEvent[] = [];
  let matchedEventCount = 0;
  let missingEventCount = 0;

  const pickCandidate = (
    cands: Recording[] | undefined,
    bytes?: number,
    duration?: number,
  ): {rec: Recording; exactBytes: boolean} | undefined => {
    if (!cands?.length) return undefined;
    if (bytes && bytes > 0) {
      const exact = cands.find((c) => c.file.size === bytes);
      if (exact) return {rec: exact, exactBytes: true};
    }
    if (duration !== undefined && Number.isFinite(duration)) {
      const durMatch = cands.find((c) => c.info && Math.abs(c.info.duration - duration) <= 0.25);
      if (durMatch) return {rec: durMatch, exactBytes: false};
    }
    return {rec: cands[0], exactBytes: false};
  };

  for (const ev of events) {
    const inp = inputById.get(ev.fileId);
    const relPath = ev.relativePath ?? inp?.relativePath;
    const bytes = ev.fileBytes ?? inp?.bytes;
    const snapDur = inp?.info?.duration;

    let match: EventVideoMatch = {matched: false};
    const exactId = byId.get(ev.fileId);
    if (exactId) {
      match = {matched: true, recording: exactId, matchMethod: 'fileId'};
    } else if (relPath) {
      const hit = pickCandidate(byRelPath.get(relPath), bytes, snapDur);
      if (hit) {
        match = {
          matched: true,
          recording: hit.rec,
          matchMethod: hit.exactBytes ? 'relativePath+bytes' : 'relativePath',
        };
      }
    }
    if (!match.matched) {
      const hit = pickCandidate(byName.get(ev.fileName), bytes, snapDur);
      if (hit) {
        match = {
          matched: true,
          recording: hit.rec,
          matchMethod: hit.exactBytes ? 'fileName+bytes' : 'fileName',
        };
      }
    }

    byEventId.set(ev.id, match);
    const fileKey = relPath || ev.fileName || ev.fileId;
    if (match.matched && match.recording) {
      matchedEventCount++;
      matchedFileKeys.add(match.recording.id);
      linkedEvents.push(
        match.recording.id === ev.fileId ? ev : {...ev, fileId: match.recording.id},
      );
    } else {
      missingEventCount++;
      if (!missingFileKeys.has(fileKey)) missingFileKeys.set(fileKey, ev.fileName);
    }
  }

  return {
    byEventId,
    matchedEventCount,
    missingEventCount,
    matchedFileCount: matchedFileKeys.size,
    missingFileCount: missingFileKeys.size,
    missingFileNames: [...missingFileKeys.values()],
    linkedEvents,
  };
}
