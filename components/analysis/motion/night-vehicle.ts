import type {
  Rect,
  Region,
  RoiFrameObservation,
  Target,
} from '../../contracts/types';
import type {EffectiveRoiParams} from '../../../analyzer/common/parameters';
import {category} from '../detection/adapters/categories.ts';
import {matchesTargetWithOptions} from './target-colors.ts';

export interface NightVehicleEpisode {
  start: number;
  end: number;
  peakTime: number;
  sawMotion: boolean;
  sawRedim: boolean;
  peakLumaDelta: number;
  box: Rect;
  reasons: string[];
  targets: Target[];
}

export interface NightVehicleResult {
  targets: Target[];
  episodes: NightVehicleEpisode[];
}

function insetRoiBox(roi: Rect): Rect {
  const mx = roi.w * 0.08;
  const my = roi.h * 0.08;
  return {
    x: roi.x + mx,
    y: roi.y + my,
    w: Math.max(0.02, roi.w - 2 * mx),
    h: Math.max(0.02, roi.h - 2 * my),
  };
}

/**
 * Deterministic nighttime headlight-illumination + motion joint motor-vehicle detector.
 * Operates on frame-deduplicated RoiFrameObservation streams (shard-invariant).
 *
 * Confirms motor-vehicle passage when:
 *  - Path A: road/ROI environment is illuminated by broad-spectrum headlights, followed by
 *    localized motion / dark-body foreground / AE dark-body dip.
 *  - Path B: road/ROI environment is illuminated by headlights (0.25s..25s) and then re-dims
 *    back toward ambient baseline.
 *
 * Saturated synthetic neon flashes (high meanSat, zero whiteBrightRatio) and permanent
 * streetlight turn-ons (>25s steady light with no motion) are rejected.
 */
export function detectNightLightVehicles(input: {
  observations: RoiFrameObservation[];
  existingTargets: Target[];
  roi: Region;
  params: EffectiveRoiParams;
}): NightVehicleResult {
  const {observations, existingTargets, roi, params} = input;
  if (!observations.length || params.nightEnhance === 'off') {
    return {targets: [], episodes: []};
  }

  // Verify ROI filter permits motor vehicles (honoring high-recall color-uncertain policy).
  if (
    !matchesTargetWithOptions(roi, 'car', [], {
      colorUncertain: true,
      recallMode: params.recallMode,
    })
  ) {
    return {targets: [], episodes: []};
  }

  // Deduplicate by frame index `n` and order chronologically.
  const byFrame = new Map<number, RoiFrameObservation>();
  for (const o of observations) {
    if (!byFrame.has(o.n)) byFrame.set(o.n, o);
  }
  const ordered = [...byFrame.values()].sort((a, b) => a.n - b.n || a.time - b.time);
  if (ordered.length < 2) return {targets: [], episodes: []};

  const vehicleTimes = existingTargets
    .filter((t) => category(t.label) === '机动车')
    .map((t) => t.time);

  const fallbackBox = insetRoiBox(roi);

  let ambientMean = ordered[0].meanLuma;
  let ambientWhite = ordered[0].whiteBrightRatio;
  let ambientQuad: [number, number, number, number] = [...ordered[0].quadLuma];
  let prevTime = ordered[0].time;

  interface ActiveLight {
    start: number;
    end: number;
    onsetTime: number;
    peakTime: number;
    peakMeanDelta: number;
    peakWhiteDelta: number;
    firstBrightQuad: number;
    hasSpatialShift: boolean;
    sawMotion: boolean;
    sawRedim: boolean;
    motionStartTime: number | null;
    lastActiveTime: number;
    bestBox: Rect;
    bestBoxArea: number;
    frameBoxes: {time: number; box: Rect}[];
  }

  let active: ActiveLight | null = null;
  const episodes: NightVehicleEpisode[] = [];
  const emittedTargets: Target[] = [];

  const commitEpisode = (ep: ActiveLight, sawRedim: boolean) => {
    const dur = ep.end - ep.start;
    if (dur > 25 && !ep.sawMotion) return;

    const qualified = ep.sawMotion || (sawRedim && dur >= 0.2 &&
        (ep.hasSpatialShift || ep.peakMeanDelta >= 9 || ep.peakWhiteDelta >= 0.04));

    if (!qualified) return;

    // If real detector already found a motor vehicle overlapping this window, do not duplicate.
    const alreadyCovered = vehicleTimes.some((t) => t >= ep.start - 0.6 && t <= ep.end + 0.6);
    if (alreadyCovered) return;

    const reasons = ['headlight_illumination'];
    if (ep.sawMotion) reasons.push('object_motion');
    if (sawRedim) reasons.push('illumination_redim');

    const conf = Math.min(
      0.88,
      Math.round(
        ((ep.sawMotion ? 0.68 : 0.58) + Math.min(0.18, ep.peakMeanDelta / 120)) * 1000,
      ) / 1000,
    );

    const frameList = ep.frameBoxes.length
      ? ep.frameBoxes
      : [{time: ep.start, box: ep.bestBox}];

    // Emit clean per-frame synthetic vehicle observations across the episode so ByteTrack
    // forms a single continuous vehicle track with exact [start, end] duration.
    const targets: Target[] = [];
    for (const f of frameList) {
      targets.push({
        x: f.box.x,
        y: f.box.y,
        w: f.box.w,
        h: f.box.h,
        label: 'car',
        confidence: conf,
        time: f.time,
        source: 'night-light-motion',
        colorUncertain: true,
      });
    }
    if (targets[targets.length - 1].time < ep.end - 1e-4) {
      targets.push({
        x: ep.bestBox.x,
        y: ep.bestBox.y,
        w: ep.bestBox.w,
        h: ep.bestBox.h,
        label: 'car',
        confidence: conf,
        time: ep.end,
        source: 'night-light-motion',
        colorUncertain: true,
      });
    }

    episodes.push({
      start: ep.start,
      end: ep.end,
      peakTime: ep.peakTime,
      sawMotion: ep.sawMotion,
      sawRedim,
      peakLumaDelta: Math.round(ep.peakMeanDelta * 10) / 10,
      box: ep.bestBox,
      reasons,
      targets,
    });
    for (const t of targets) emittedTargets.push(t);
  };

  for (let i = 0; i < ordered.length; i++) {
    const obs = ordered[i];
    const dt = obs.time - prevTime;
    prevTime = obs.time;

    // Reset baseline across large coverage gaps (e.g. cancelled shards).
    if (dt > 6.0) {
      if (active) {
        if (active.sawMotion) commitEpisode(active, false);
        active = null;
      }
      ambientMean = obs.meanLuma;
      ambientWhite = obs.whiteBrightRatio;
      ambientQuad = [...obs.quadLuma];
      continue;
    }

    if(obs.weatherOnly && !active) {
      ambientMean=obs.meanLuma;ambientWhite=obs.whiteBrightRatio;ambientQuad=[...obs.quadLuma];
      continue;
    }
    const meanDelta = obs.meanLuma - ambientMean;
    const whiteDelta = obs.whiteBrightRatio - ambientWhite;
    let maxQuadDelta = -999;
    let minQuadDelta = 999;
    let maxQuadIdx = 0;
    let activeQuads = 0;
    for (let q = 0; q < 4; q++) {
      const qd = obs.quadLuma[q] - ambientQuad[q];
      if (qd >= 5) activeQuads++;
      if (qd > maxQuadDelta) {
        maxQuadDelta = qd;
        maxQuadIdx = q;
      }
      if (qd < minQuadDelta) minQuadDelta = qd;
    }

    // Broad-spectrum headlight chromaticity check: rejects saturated neon red/blue flashes
    // and single-quadrant synthetic white sprites on pure #000 backgrounds.
    const headlightChroma =
      obs.meanSat <= 0.65 &&
      !(ambientMean < 2 && activeQuads <= 1 && whiteDelta < 0.06) &&
      (whiteDelta >= 0.02 || (obs.meanSat <= 0.48 && (meanDelta >= 7 || maxQuadDelta >= 13)));

    const isNightScene = params.nightEnhance === 'on' || ambientMean < 145;
    const illuminationRise =
      isNightScene &&
      headlightChroma &&
      (meanDelta >= 7 || maxQuadDelta >= 13 || whiteDelta >= 0.035);

    const hasMotionSignal =
      obs.rawMotionRatio >= 0.018 ||
      obs.darkFgRatio >= 0.08 ||
      (obs.lowTargets && obs.lowTargets.some((t) => category(t.label) === '机动车')) ||
      // Camera AE dip caused by dark vehicle body entering after headlight glare
      (ambientMean - obs.meanLuma >= 15 && obs.darkRatio >= 0.22);

    if (!active) {
      if (illuminationRise) {
        const b = fallbackBox;
        active = {
          start: obs.time,
          end: obs.time,
          onsetTime: obs.time,
          peakTime: obs.time,
          peakMeanDelta: Math.max(meanDelta, maxQuadDelta * 0.6),
          peakWhiteDelta: Math.max(0, whiteDelta),
          firstBrightQuad: maxQuadIdx,
          hasSpatialShift: maxQuadDelta - minQuadDelta >= 8,
          sawMotion: hasMotionSignal,
          sawRedim: false,
          motionStartTime: hasMotionSignal ? obs.time : null,
          lastActiveTime: obs.time,
          bestBox: b,
          bestBoxArea: b.w * b.h,
          frameBoxes: [{time: obs.time, box: b}],
        };
      } else {
        // Slowly adapt ambient baseline only on quiet frames.
        const quiet =
          obs.rawMotionRatio < 0.015 &&
          obs.darkFgRatio < 0.04 &&
          Math.abs(meanDelta) < 6;
        const alpha = quiet ? 0.08 : 0.015;
        ambientMean = ambientMean * (1 - alpha) + obs.meanLuma * alpha;
        ambientWhite = ambientWhite * (1 - alpha) + obs.whiteBrightRatio * alpha;
        for (let q = 0; q < 4; q++) {
          ambientQuad[q] = ambientQuad[q] * (1 - alpha) + obs.quadLuma[q] * alpha;
        }
      }
      continue;
    }

    // Active headlight illumination / vehicle pass state.
    const elapsed = obs.time - active.onsetTime;
    const effDelta = Math.max(meanDelta, maxQuadDelta * 0.6);
    if (effDelta > active.peakMeanDelta) {
      active.peakMeanDelta = effDelta;
      active.peakTime = obs.time;
    }
    if (whiteDelta > active.peakWhiteDelta) active.peakWhiteDelta = whiteDelta;
    if (maxQuadIdx !== active.firstBrightQuad || maxQuadDelta - minQuadDelta >= 8) {
      active.hasSpatialShift = true;
    }

    if (hasMotionSignal && elapsed <= 12) {
      active.sawMotion = true;
      if (active.motionStartTime === null) active.motionStartTime = obs.time;
      active.lastActiveTime = obs.time;
      active.end = obs.time;
      active.frameBoxes.push({time: obs.time, box: fallbackBox});
    }

    const stillBright =
      meanDelta >= 4.5 || maxQuadDelta >= 9 || whiteDelta >= 0.022;
    const redimmed =
      !stillBright &&
      (meanDelta <= 3.5 || effDelta <= active.peakMeanDelta * 0.45);
    const aeDarkDip = ambientMean - obs.meanLuma >= 15 && obs.darkRatio >= 0.22;

    if (stillBright) {
      active.end = obs.time;
      active.lastActiveTime = obs.time;
      if (!hasMotionSignal) {
        active.frameBoxes.push({time: obs.time, box: fallbackBox});
      }
      // Permanent lighting change (>25s steady light with no motion): absorb into baseline.
      if (elapsed > 25 && !active.sawMotion) {
        ambientMean = obs.meanLuma;
        ambientWhite = obs.whiteBrightRatio;
        ambientQuad = [...obs.quadLuma];
        active = null;
      }
      continue;
    }

    if (aeDarkDip || hasMotionSignal) {
      // Dark vehicle body passing right after headlights illuminated the road.
      active.sawMotion = true;
      active.sawRedim = true;
      active.end = obs.time;
      active.lastActiveTime = obs.time;
      active.frameBoxes.push({time: obs.time, box: fallbackBox});
      continue;
    }

    if (redimmed) {
      active.sawRedim = true;
      active.end = obs.time;
      // Wait briefly (up to 1.5s) after re-dimming in case dark vehicle trails right behind lights,
      // or finalize immediately if quiet for >= 0.8s (or if no motion and quick re-dim).
      if (obs.time - active.lastActiveTime >= 0.8 || !active.sawMotion) {
        commitEpisode(active, true);
        active = null;
      }
    }
  }

  if (active) {
    commitEpisode(active, active.sawRedim);
  }

  return {targets: emittedTargets, episodes};
}
