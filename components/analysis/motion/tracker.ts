import type {
  FrameThumbnail,
  InferenceSource,
  MotionEvent,
  Rect,
  Region,
  RoiFrameObservation,
  Target,
} from '../../contracts/types';
import type {EffectiveRoiParams} from '../../../analyzer/common/parameters';
import {category} from '../detection/adapters/categories.ts';
import type {NightVehicleEpisode, NightVehicleResult} from './night-vehicle.ts';
import {filterStationaryTracks, rectIoU, type MotionEvidence} from './stability.ts';

const BIG_COST = 1e6;

/**
 * Exact O(n^3) Kuhn-Munkres (Hungarian) minimum-cost bipartite assignment.
 * Deterministic and dependency-free; returns matched (row, col) pairs below `maxCost`.
 */
export function hungarianAssign(
  costMatrix: number[][],
  maxCost: number,
): [number, number][] {
  const rows = costMatrix.length;
  if (!rows) return [];
  const cols = costMatrix[0].length;
  if (!cols) return [];

  const n = Math.max(rows, cols);
  // 1-indexed potentials u[0..n], v[0..n], matching p[0..n], way[0..n]
  const u = new Float64Array(n + 1);
  const v = new Float64Array(n + 1);
  const p = new Int32Array(n + 1);
  const way = new Int32Array(n + 1);
  const minv = new Float64Array(n + 1);
  const used = new Uint8Array(n + 1);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    minv.fill(Infinity);
    used.fill(0);
    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= n; j++) {
        if (used[j]) continue;
        const c =
          i0 <= rows && j <= cols ? costMatrix[i0 - 1][j - 1] : BIG_COST * 0.5;
        const cur = c - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const pairs: [number, number][] = [];
  for (let j = 1; j <= cols; j++) {
    const r = p[j] - 1;
    const c = j - 1;
    if (r >= 0 && r < rows && costMatrix[r][c] <= maxCost) {
      pairs.push([r, c]);
    }
  }
  return pairs.sort((a, b) => a[0] - b[0]);
}

interface KalmanState {
  cx: number;
  cy: number;
  w: number;
  h: number;
  vx: number;
  vy: number;
  vw: number;
  vh: number;
  lastTime: number;
}

function createKalman(box: Rect, time: number): KalmanState {
  return {
    cx: box.x + box.w * 0.5,
    cy: box.y + box.h * 0.5,
    w: Math.max(0.004, box.w),
    h: Math.max(0.004, box.h),
    vx: 0,
    vy: 0,
    vw: 0,
    vh: 0,
    lastTime: time,
  };
}

function predictKalman(k: KalmanState, time: number, coasting: boolean): Rect {
  const dt = Math.max(0, Math.min(3.5, time - k.lastTime));
  if (dt > 0) {
    const damp = coasting ? Math.exp(-0.55 * dt) : 1;
    const cx = Math.max(0, Math.min(1, k.cx + k.vx * dt * damp));
    const cy = Math.max(0, Math.min(1, k.cy + k.vy * dt * damp));
    const w = Math.max(0.004, Math.min(1, k.w + k.vw * dt * 0.4 * damp));
    const h = Math.max(0.004, Math.min(1, k.h + k.vh * dt * 0.4 * damp));
    return {
      x: Math.max(0, Math.min(1 - w, cx - w * 0.5)),
      y: Math.max(0, Math.min(1 - h, cy - h * 0.5)),
      w,
      h,
    };
  }
  return {
    x: Math.max(0, Math.min(1 - k.w, k.cx - k.w * 0.5)),
    y: Math.max(0, Math.min(1 - k.h, k.cy - k.h * 0.5)),
    w: k.w,
    h: k.h,
  };
}

function updateKalman(k: KalmanState, box: Rect, time: number): void {
  const dt = Math.max(0.04, Math.min(3.5, time - k.lastTime));
  const pred = predictKalman(k, time, false);
  const pcx = pred.x + pred.w * 0.5;
  const pcy = pred.y + pred.h * 0.5;
  const mcx = box.x + box.w * 0.5;
  const mcy = box.y + box.h * 0.5;
  const mw = Math.max(0.004, box.w);
  const mh = Math.max(0.004, box.h);

  const alpha = 0.68;
  const beta = 0.35;
  const rx = mcx - pcx;
  const ry = mcy - pcy;
  const rw = mw - pred.w;
  const rh = mh - pred.h;

  k.cx = pcx + alpha * rx;
  k.cy = pcy + alpha * ry;
  k.w = Math.max(0.004, Math.min(1, pred.w + alpha * rw));
  k.h = Math.max(0.004, Math.min(1, pred.h + alpha * rh));
  const clampV = (v: number) => Math.max(-2.5, Math.min(2.5, v));
  k.vx = clampV(k.vx + (beta * rx) / dt);
  k.vy = clampV(k.vy + (beta * ry) / dt);
  k.vw = clampV(k.vw + (beta * 0.5 * rw) / dt);
  k.vh = clampV(k.vh + (beta * 0.5 * rh) / dt);
  k.lastTime = time;
}

interface TrackItem {
  target: Target;
  metric?: MotionEvidence;
}

interface Track {
  seq: number;
  trackId: string;
  classGroup: string;
  labelCounts: Map<string, number>;
  kf: KalmanState;
  lastBox: Rect;
  lastHitTime: number;
  lostSince: number | null;
  items: TrackItem[];
  hasDetector: boolean;
  hasLowBridge: boolean;
  hasNightLight: boolean;
  hasDarkMotion: boolean;
  nightReasons: Set<string>;
}

interface DormantAnchor {
  track: Track;
  box: Rect;
  vx: number;
  vy: number;
  endTime: number;
  classGroup: string;
  quietFramesSinceClose: number;
}

export interface PureMotionSpanRef {
  first: number;
  last: number;
  start: number;
  end: number;
  truncatedStart?: boolean;
  truncatedEnd?: boolean;
  recognitionIncomplete?: boolean;
}

export interface TrackRoiInput {
  fileId: string;
  fileName: string;
  taskId: string;
  roi: Region;
  params: EffectiveRoiParams;
  conditional: boolean;
  targets: Target[];
  motionMetrics?: (MotionEvidence | undefined)[];
  observations?: RoiFrameObservation[];
  nightResult?: NightVehicleResult;
  pureMotionSpans?: PureMotionSpanRef[];
  thumbnails?: FrameThumbnail[];
  meta?: {
    fileBytes?: number;
    relativePath?: string;
    camera?: string;
    truncatedStart?: boolean;
    truncatedEnd?: boolean;
    recognitionIncomplete?: boolean;
  };
}

export function closestThumbnail(
  thumbnails: FrameThumbnail[] | undefined,
  targetTime: number,
): FrameThumbnail | undefined {
  if (!thumbnails?.length) return undefined;
  let best = thumbnails[0];
  let bestDist = Math.abs(best.time - targetTime);
  for (let i = 1; i < thumbnails.length; i++) {
    const d = Math.abs(thumbnails[i].time - targetTime);
    if (d < bestDist) {
      bestDist = d;
      best = thumbnails[i];
    }
  }
  return best;
}

function pairCost(
  tr: Track,
  det: Target,
  time: number,
  stage: 'high' | 'low',
): number {
  const detGroup = det.source === 'dark-motion' ? 'dark-motion' : category(det.label);
  const groupCompatible =
    tr.classGroup === detGroup ||
    (tr.classGroup === 'dark-motion' && stage === 'high') ||
    (detGroup === 'dark-motion' && !tr.hasDetector);
  if (!groupCompatible) return BIG_COST;

  const pred = predictKalman(tr.kf, time, tr.lostSince !== null);
  const predArea = Math.max(1e-6, pred.w * pred.h);
  const detArea = Math.max(1e-6, det.w * det.h);
  const areaRatio = detArea / predArea;
  const minScale = tr.hasNightLight || det.source === 'night-light-motion' ? 0.15 : 0.3;
  const maxScale = tr.hasNightLight || det.source === 'night-light-motion' ? 6.5 : 3.3;
  if (areaRatio < minScale || areaRatio > maxScale) return BIG_COST;

  const iou = Math.max(rectIoU(pred, det), rectIoU(tr.lastBox, det) * 0.92);
  const pcx = pred.x + pred.w * 0.5;
  const pcy = pred.y + pred.h * 0.5;
  const dcx = det.x + det.w * 0.5;
  const dcy = det.y + det.h * 0.5;
  const diag = Math.max(0.025, Math.hypot(pred.w, pred.h));
  const distNorm = Math.hypot(dcx - pcx, dcy - pcy) / diag;
  const gapSec = Math.max(0, time - tr.lastHitTime);

  // Direction-reversal guard: prevents a new consecutive object entering behind an exited
  // fast-moving object from collapsing into the previous object's track.
  const speed = Math.hypot(tr.kf.vx, tr.kf.vy);
  if (speed >= 0.06 && gapSec >= 0.45 && iou < 0.08) {
    const lcx = tr.lastBox.x + tr.lastBox.w * 0.5;
    const lcy = tr.lastBox.y + tr.lastBox.h * 0.5;
    const dot = (dcx - lcx) * tr.kf.vx + (dcy - lcy) * tr.kf.vy;
    if (dot < -0.02) return BIG_COST;
  }

  if (stage === 'high') {
    const allowed =
      iou >= 0.1 ||
      (distNorm <= 0.85 && gapSec <= 1.25) ||
      ((det.source === 'night-light-motion' || tr.hasNightLight) &&
        gapSec <= 2.5 &&
        (iou >= 0.04 || distNorm <= 1.1));
    if (!allowed) return BIG_COST;
  } else {
    const allowed = iou >= 0.18 || (distNorm <= 0.55 && gapSec <= 1.2);
    if (!allowed) return BIG_COST;
  }

  const iouCost = 1 - iou;
  const distCost = Math.min(1, distNorm / 1.15);
  return iou >= 0.05 ? 0.65 * iouCost + 0.35 * distCost : 0.35 * iouCost + 0.65 * distCost;
}

function canReattachDormant(
  anchor: DormantAnchor,
  det: Target,
  time: number,
  roi: Region,
): boolean {
  const detGroup = det.source === 'dark-motion' ? 'dark-motion' : category(det.label);
  if (anchor.classGroup !== detGroup) return false;
  const gap = time - anchor.endTime;
  if (gap < 0 || gap > 12.0) return false;

  const iou = rectIoU(anchor.box, det);
  const aArea = Math.max(1e-6, anchor.box.w * anchor.box.h);
  const dArea = Math.max(1e-6, det.w * det.h);
  const scaleRatio = dArea / aArea;
  if (scaleRatio < 0.62 || scaleRatio > 1.62) return false;

  const speed = Math.hypot(anchor.vx, anchor.vy);
  const acx = anchor.box.x + anchor.box.w * 0.5;
  const acy = anchor.box.y + anchor.box.h * 0.5;
  const dcx = det.x + det.w * 0.5;
  const dcy = det.y + det.h * 0.5;
  if (speed >= 0.05) {
    const dot = (dcx - acx) * anchor.vx + (dcy - acy) * anchor.vy;
    if (dot < -0.015) return false;
  }

  // If the ROI was completely empty/quiet for >= 2 frames and the previous object was moving
  // through the ROI (or fills >65% of the ROI width), treat the returning detection as a NEW
  // consecutive object rather than a lingering target.
  const fillsRoi = anchor.box.w >= roi.w * 0.65 && anchor.box.h >= roi.h * 0.65;
  if (anchor.quietFramesSinceClose >= 2 && (speed >= 0.045 || fillsRoi)) {
    return false;
  }

  // Short flicker / brief pause re-attachment (<= 4.5s)
  if (gap <= 4.5 && iou >= 0.55) return true;
  // Stationary lingering target (<= 12s) pinned in the same spot with low velocity
  if (gap <= 12.0 && iou >= 0.65 && speed < 0.045 && anchor.quietFramesSinceClose < 2) {
    return true;
  }
  return false;
}

export interface FramePacket {
    time: number;
    frameOrder: number;
    highDets: {target: Target; metric?: MotionEvidence}[];
    lowDets: {target: Target; metric?: MotionEvidence}[];
    obs?: RoiFrameObservation;
  }


export function orderedTrackFrames(input: TrackRoiInput): FramePacket[] {
  const {targets,motionMetrics,observations,nightResult}=input;
  const frames = new Map<number, FramePacket>();
  const timeKey = (t: number) => Math.round(t * 10000);

  const getFrame = (time: number, order?: number): FramePacket => {
    const k = timeKey(time);
    let pkt = frames.get(k);
    if (!pkt) {
      pkt = {
        time,
        frameOrder: order ?? k,
        highDets: [],
        lowDets: [],
      };
      frames.set(k, pkt);
    } else if (order !== undefined && order < pkt.frameOrder) {
      pkt.frameOrder = order;
    }
    return pkt;
  };

  // 1. Insert deduplicated observations and their low-conf targets.
  const obsByN = new Map<number, RoiFrameObservation>();
  if (observations?.length) {
    for (const o of observations) {
      if (!obsByN.has(o.n)) obsByN.set(o.n, o);
    }
    for (const o of obsByN.values()) {
      const pkt = getFrame(o.time, o.n);
      pkt.obs = o;
      if (o.lowTargets?.length) {
        for (let i = 0; i < o.lowTargets.length; i++) {
          pkt.lowDets.push({
            target: {...o.lowTargets[i], source: o.lowTargets[i].source ?? 'detector-lowconf'},
            metric: o.lowMetrics?.[i],
          });
        }
      }
    }
  }

  // 2. Insert high-conf detector targets (deduplicated against exact duplicates across shard overlaps).
  const seenDetKeys = new Set<string>();
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    const m = motionMetrics?.[i];
    const dedupKey = `${timeKey(t.time)}:${t.label}:${Math.round(t.x * 1000)}:${Math.round(t.y * 1000)}:${Math.round(t.w * 1000)}:${Math.round(t.h * 1000)}`;
    if (seenDetKeys.has(dedupKey)) continue;
    seenDetKeys.add(dedupKey);
    const pkt = getFrame(t.time, m?.n);
    pkt.highDets.push({
      target: {...t, source: t.source ?? 'detector'},
      metric: m,
    });
  }

  // 3. Insert nighttime headlight-inferred motor-vehicle targets.
  if (nightResult?.targets.length) {
    for (const nt of nightResult.targets) {
      const pkt = getFrame(nt.time);
      pkt.highDets.push({target: nt});
    }
  }

  return [...frames.values()].sort(
    (a, b) => a.time - b.time || a.frameOrder - b.frameOrder,
  );

}

/**
 * Deterministic ByteTrack-style multi-object tracker (Kalman + Hungarian two-stage association)
 * producing one independent MotionEvent per physical target trajectory.
 *
 * Guarantees:
 * - Same target flickering / briefly occluded / pausing in place -> ONE event (no duplicate alerts).
 * - Multiple simultaneous or consecutive same-type objects -> SEPARATE events (no collapsing).
 * - Operates on chronologically deduplicated post-stitch streams -> shard-count invariant.
 */
export function trackRoiEvents(input: TrackRoiInput): MotionEvent[] {
  const {
    fileId,
    fileName,
    taskId,
    roi,
    params,
    conditional,
    targets,
    motionMetrics,
    observations,
    nightResult,
    pureMotionSpans,
    thumbnails,
    meta,
  } = input;

  const orderedFrames = orderedTrackFrames(input);
  const nightEpisodes: NightVehicleEpisode[] = nightResult?.episodes ?? [];

  let nextTrackSeq = 0;
  const activeTracks: Track[] = [];
  const closedTracks: Track[] = [];
  const dormantAnchors: DormantAnchor[] = [];

  const attachToTrack = (tr: Track, det: Target, metric?: MotionEvidence, isLow = false) => {
    updateKalman(tr.kf, det, det.time);
    tr.lastBox = {x: det.x, y: det.y, w: det.w, h: det.h};
    tr.lastHitTime = det.time;
    tr.lostSince = null;
    if (tr.classGroup === 'dark-motion' && det.source !== 'dark-motion') {
      tr.classGroup = category(det.label);
    }
    tr.labelCounts.set(det.label, (tr.labelCounts.get(det.label) ?? 0) + 1);
    if (det.source === 'night-light-motion') {
      tr.hasNightLight = true;
      for (const ep of nightEpisodes) {
        if (det.time >= ep.start - 0.1 && det.time <= ep.end + 0.1) {
          for (const r of ep.reasons) tr.nightReasons.add(r);
        }
      }
    } else if (det.source === 'dark-motion') {
      tr.hasDarkMotion = true;
    } else if (isLow || det.source === 'detector-lowconf') {
      tr.hasLowBridge = true;
    } else {
      tr.hasDetector = true;
    }
    tr.items.push({target: det, metric});
  };

  const spawnTrack = (det: Target, metric?: MotionEvidence): Track => {
    const seq = ++nextTrackSeq;
    const trackId = `${fileId}:${roi.id}:t${seq}`;
    const tr: Track = {
      seq,
      trackId,
      classGroup: det.source === 'dark-motion' ? 'dark-motion' : category(det.label),
      labelCounts: new Map([[det.label, 1]]),
      kf: createKalman(det, det.time),
      lastBox: {x: det.x, y: det.y, w: det.w, h: det.h},
      lastHitTime: det.time,
      lostSince: null,
      items: [{target: det, metric}],
      hasDetector: !det.source || det.source === 'detector',
      hasLowBridge: det.source === 'detector-lowconf',
      hasNightLight: det.source === 'night-light-motion',
      hasDarkMotion: det.source === 'dark-motion',
      nightReasons: new Set(),
    };
    if (det.source === 'night-light-motion') {
      for (const ep of nightEpisodes) {
        if (det.time >= ep.start - 0.1 && det.time <= ep.end + 0.1) {
          for (const r of ep.reasons) tr.nightReasons.add(r);
        }
      }
    }
    return tr;
  };

  for (const f of orderedFrames) {
    const matchedTracks = new Set<number>();
    const matchedHigh = new Set<number>();

    // Stage 1: High-confidence detections (detector + night-light-motion) -> active & coasting tracks
    if (activeTracks.length && f.highDets.length) {
      const cost: number[][] = activeTracks.map((tr) =>
        f.highDets.map((d) => pairCost(tr, d.target, f.time, 'high')),
      );
      const pairs = hungarianAssign(cost, 0.86);
      for (const [ti, di] of pairs) {
        matchedTracks.add(ti);
        matchedHigh.add(di);
        attachToTrack(activeTracks[ti], f.highDets[di].target, f.highDets[di].metric, false);
      }
    }

    // Stage 2: ByteTrack low-confidence association for unmatched active/coasting tracks
    if (f.lowDets.length) {
      const remTrackIdx: number[] = [];
      for (let i = 0; i < activeTracks.length; i++) {
        if (!matchedTracks.has(i)) remTrackIdx.push(i);
      }
      if (remTrackIdx.length) {
        const cost: number[][] = remTrackIdx.map((ti) =>
          f.lowDets.map((d) => pairCost(activeTracks[ti], d.target, f.time, 'low')),
        );
        const pairs = hungarianAssign(cost, 0.72);
        for (const [rIdx, di] of pairs) {
          const ti = remTrackIdx[rIdx];
          matchedTracks.add(ti);
          attachToTrack(activeTracks[ti], f.lowDets[di].target, f.lowDets[di].metric, true);
        }
      }
    }

    // Stage 3: Unmatched high-conf detections -> dormant anchor re-attach OR new independent track
    for (let di = 0; di < f.highDets.length; di++) {
      if (matchedHigh.has(di)) continue;
      const {target, metric} = f.highDets[di];
      let bestAnchorIdx = -1;
      let bestIoU = 0;
      for (let ai = 0; ai < dormantAnchors.length; ai++) {
        if (!canReattachDormant(dormantAnchors[ai], target, f.time, roi)) continue;
        const ov = rectIoU(dormantAnchors[ai].box, target);
        if (ov > bestIoU) {
          bestIoU = ov;
          bestAnchorIdx = ai;
        }
      }
      if (bestAnchorIdx >= 0) {
        const anchor = dormantAnchors.splice(bestAnchorIdx, 1)[0];
        const closedIdx = closedTracks.indexOf(anchor.track);
        if (closedIdx >= 0) closedTracks.splice(closedIdx, 1);
        attachToTrack(anchor.track, target, metric, false);
        matchedTracks.add(activeTracks.length);
        activeTracks.push(anchor.track);
      } else {
        const tr = spawnTrack(target, metric);
        matchedTracks.add(activeTracks.length);
        activeTracks.push(tr);
      }
    }

    // Stage 4: High-recall dark-body motion blob tracking when neural detector missed dark objects
    if (
      !conditional &&
      f.obs &&
      f.obs.darkFgRatio >= 0.08 &&
      f.obs.blobs?.length
    ) {
      const matchedBoxes = activeTracks
        .filter((_, idx) => matchedTracks.has(idx))
        .map((tr) => tr.lastBox);
      const darkDets: Target[] = [];
      for (const blob of f.obs.blobs) {
        if (blob.w * blob.h < roi.w * roi.h * 0.015) continue;
        if (matchedBoxes.some((mb) => rectIoU(mb, blob) >= 0.2)) continue;
        darkDets.push({
          x: blob.x,
          y: blob.y,
          w: blob.w,
          h: blob.h,
          label: 'dark_object',
          confidence: Math.min(0.75, Math.round((0.45 + f.obs.darkFgRatio) * 1000) / 1000),
          time: f.time,
          source: 'dark-motion',
          colorUncertain: true,
        });
      }
      if (darkDets.length) {
        const darkTrackIdx: number[] = [];
        for (let i = 0; i < activeTracks.length; i++) {
          if (!matchedTracks.has(i) && activeTracks[i].classGroup === 'dark-motion') {
            darkTrackIdx.push(i);
          }
        }
        const matchedDark = new Set<number>();
        if (darkTrackIdx.length) {
          const cost = darkTrackIdx.map((ti) =>
            darkDets.map((d) => pairCost(activeTracks[ti], d, f.time, 'high')),
          );
          for (const [rIdx, di] of hungarianAssign(cost, 0.85)) {
            const ti = darkTrackIdx[rIdx];
            matchedTracks.add(ti);
            matchedDark.add(di);
            attachToTrack(activeTracks[ti], darkDets[di], undefined, false);
          }
        }
        for (let di = 0; di < darkDets.length; di++) {
          if (matchedDark.has(di)) continue;
          const tr = spawnTrack(darkDets[di]);
          matchedTracks.add(activeTracks.length);
          activeTracks.push(tr);
        }
      }
    }

    // Update lost state & retire expired tracks into dormantAnchors
    const stillActive: Track[] = [];
    for (let i = 0; i < activeTracks.length; i++) {
      const tr = activeTracks[i];
      if (!matchedTracks.has(i)) {
        tr.lostSince ??= f.time;
        const maxLost = tr.hasNightLight ? 3.0 : 2.5;
        if (f.time - tr.lostSince > maxLost) {
          closedTracks.push(tr);
          dormantAnchors.push({
            track: tr,
            box: tr.lastBox,
            vx: tr.kf.vx,
            vy: tr.kf.vy,
            endTime: tr.lastHitTime,
            classGroup: tr.classGroup,
            quietFramesSinceClose: 0,
          });
          continue;
        }
      }
      stillActive.push(tr);
    }
    activeTracks.length = 0;
    for (const tr of stillActive) activeTracks.push(tr);

    // Track quiet frames for dormant anchors and prune expired (>12s)
    const isQuietFrame =
      f.highDets.length === 0 &&
      f.lowDets.length === 0 &&
      (!f.obs || (f.obs.rawMotionRatio < 0.008 && f.obs.darkFgRatio < 0.015));
    for (let ai = dormantAnchors.length - 1; ai >= 0; ai--) {
      if (f.time - dormantAnchors[ai].endTime > 12.0) {
        dormantAnchors.splice(ai, 1);
      } else if (isQuietFrame) {
        dormantAnchors[ai].quietFramesSinceClose++;
      }
    }
  }

  for (const tr of activeTracks) closedTracks.push(tr);

  // Convert finalized tracks into independent MotionEvents.
  const events: MotionEvent[] = [];
  const minimum = Math.max(0, params.minimum);

  for (const tr of closedTracks) {
    let items = tr.items.slice().sort((a, b) => a.target.time - b.target.time);
    // Run parked/stationary track suppression on standard neural detector tracks
    // (exempting headlight-inferred passes & dark-motion rescue).
    if (
      tr.hasDetector &&
      !tr.hasNightLight &&
      items.length >= 2 &&
      items.some((x) => x.metric !== undefined)
    ) {
      const keptTargets = filterStationaryTracks(
        items.map((x) => x.target),
        items.map((x) => x.metric),
      );
      if (!keptTargets.length) continue;
      const keptSet = new Set(keptTargets);
      items = items.filter((x) => keptSet.has(x.target));
    }

    if (!items.length) continue;
    const start = items[0].target.time;
    const end = items[items.length - 1].target.time;
    if (end - start + 1e-7 < minimum) continue;

    // Pick peak-confidence (or entry) timestamp for thumbnail alignment
    let peakItem = items[0];
    for (let i = 1; i < items.length; i++) {
      if (items[i].target.confidence > peakItem.target.confidence) peakItem = items[i];
    }
    const thumb = closestThumbnail(thumbnails, start) ?? closestThumbnail(thumbnails, peakItem.target.time);

    let inferenceSource: InferenceSource = 'detector';
    if (!tr.hasDetector && tr.hasNightLight) inferenceSource = 'night-light-motion';
    else if (!tr.hasDetector && tr.hasDarkMotion) inferenceSource = 'dark-motion';

    const reasons: string[] = [];
    if (tr.hasDetector) reasons.push('detector');
    if (tr.hasLowBridge) reasons.push('low_conf_bridge');
    if (tr.hasNightLight) {
      for (const r of tr.nightReasons) reasons.push(r);
      if (!tr.nightReasons.size) reasons.push('headlight_illumination');
    }
    if (tr.hasDarkMotion) reasons.push('dark_body_motion');

    const stampedTargets: Target[] = items.map((x) => ({
      ...x.target,
      trackId: tr.trackId,
    }));

    events.push({
      id: `${taskId}-${fileId}-${roi.id}-t${tr.seq}-${Math.round(start * 1000)}`,
      fileId,
      fileName,
      roiId: roi.id,
      roiName: roi.name,
      number: roi.number,
      start,
      end,
      targets: stampedTargets,
      thumbnail: thumb?.image,
      evidenceTime: thumb?.time ?? start,
      truncatedStart: meta?.truncatedStart,
      truncatedEnd: meta?.truncatedEnd,
      recognitionIncomplete: meta?.recognitionIncomplete,
      trackId: tr.trackId,
      inferenceSource,
      evidenceReasons: reasons,
      fileBytes: meta?.fileBytes,
      relativePath: meta?.relativePath,
      camera: meta?.camera,
    });
  }

  // Pure-motion fallback for unconditional ROIs: preserve motion spans that had 0 tracked targets
  // (e.g., synthetic moving shapes or objects outside the loaded model's label set).
  if (!conditional && pureMotionSpans?.length) {
    let pmSeq = 0;
    for (const sp of pureMotionSpans) {
      if (sp.end - sp.start + 1e-7 < minimum) continue;
      const covered = events.some((e) => e.start <= sp.end + 0.05 && e.end >= sp.start - 0.05);
      if (covered) continue;
      const thumb = closestThumbnail(thumbnails, sp.start);
      pmSeq++;
      events.push({
        id: `${taskId}-${fileId}-${roi.id}-m${pmSeq}-${sp.first}`,
        fileId,
        fileName,
        roiId: roi.id,
        roiName: roi.name,
        number: roi.number,
        start: sp.start,
        end: sp.end,
        targets: [],
        thumbnail: thumb?.image,
        evidenceTime: thumb?.time ?? sp.start,
        truncatedStart: sp.truncatedStart,
        truncatedEnd: sp.truncatedEnd,
        recognitionIncomplete: sp.recognitionIncomplete,
        inferenceSource: 'pure-motion',
        evidenceReasons: ['pixel_motion'],
        fileBytes: meta?.fileBytes,
        relativePath: meta?.relativePath,
        camera: meta?.camera,
      });
    }
  }

  return events.sort(
    (a, b) => a.start - b.start || a.end - b.end || (a.trackId ?? a.id).localeCompare(b.trackId ?? b.id),
  );
}
