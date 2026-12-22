// Each channel and comparison has three bits: changed, salient, and changed at a peak.
const SPATIAL_WORDS: i32 = 18;

fn contrastAt(base: i32, x: i32, y: i32, channel: i32) -> i32 {
  let w = m[W];
  let i = base + y * w + x;
  let c = colorPlane(m[i], channel);
  let l = colorPlane(m[i - i32(x > m[IX])], channel);
  let r = colorPlane(m[i + i32(x + 1 < m[IX] + m[IW])], channel);
  let t = colorPlane(m[i - w * i32(y > m[IY])], channel);
  let b = colorPlane(m[i + w * i32(y + 1 < m[IY] + m[IH])], channel);
  return max(c, max(max(l, r), max(t, b))) - min(c, min(min(l, r), min(t, b)));
}

// Pack the maximum Y/Cr/Cb contrast of each of the three images into one word.
// This stage finishes before any neighbour is read by spatialPixels.
fn featureScores(i: i32) {
  let w = m[IW];
  if (i >= w * m[IH]) {
    return;
  }
  let x = m[IX] + i % w;
  let y = m[IY] + i / w;
  var scores = 0;
  for (var k = 0; k < 3; k++) {
    let base = select(m[CUR], select(m[NORM_P], m[NORM_R], k == 2), k != 0);
    let score = max(contrastAt(base, x, y, 0),
                    max(contrastAt(base, x, y, 1), contrastAt(base, x, y, 2)));
    scores |= score << u32(k * 8);
  }
  m[m[FEATURE_SCORES] + i] = scores;
}

// Equal neighbourhood maxima prefer the first pixel in raster order.
fn localPeak(i: i32, k: i32) -> i32 {
  let w = m[IW];
  let x = i % w;
  let y = i / w;
  let base = m[FEATURE_SCORES];
  let value = colorPlane(m[base + i], k);
  if (value == 0) {
    return 0;
  }
  for (var row = max(0, y - 1); row <= min(y + 1, m[IH] - 1); row++) {
    for (var col = max(0, x - 1); col <= min(x + 1, w - 1); col++) {
      let j = row * w + col;
      let other = colorPlane(m[base + j], k);
      if (other > value || (other == value && j < i)) {
        return 0;
      }
    }
  }
  return value;
}

fn spatialPixels(i: i32) {
  let w = m[IW];
  if (i >= w * m[IH]) {
    return;
  }
  let x = m[IX] + i % w;
  let y = m[IY] + i / w;
  let at = y * m[W] + x;
  let current = m[m[CUR] + at];
  let previous = m[m[NORM_P] + at];
  let reference = m[m[NORM_R] + at];
  let diff = m[DIFF];
  let peak = localPeak(i, 0);
  let atPreviousPeak = peak >= diff || localPeak(i, 1) >= diff;
  let atReferencePeak = peak >= diff || localPeak(i, 2) >= diff;
  // High byte used only for the ROI selection histogram. No per-frame readback.
  var evidence = peak << 20u;
  for (var channel = 0; channel < 3; channel++) {
    let c = colorPlane(current, channel);
    let dp = abs(c - colorPlane(previous, channel));
    let dr = abs(c - colorPlane(reference, channel));
    if (max(dp, dr) < diff) {
      continue;
    }
    let strong = contrastAt(m[CUR], x, y, channel) >= diff;
    let bits = u32(channel * 6);
    if (dp >= diff) {
      let salient = strong || contrastAt(m[NORM_P], x, y, channel) >= diff;
      evidence |= (1 | (i32(salient) << 1u) | (i32(atPreviousPeak) << 2u)) << bits;
    }
    if (dr >= diff) {
      let salient = strong || contrastAt(m[NORM_R], x, y, channel) >= diff;
      evidence |= (1 | (i32(salient) << 1u) | (i32(atReferencePeak) << 2u)) << (bits + 3u);
    }
  }
  m[m[SPATIAL] + i] = evidence;
}

fn spatialLine(out: i32, length: i32, start: i32, stride: i32) {
  var totals: array<i32, 18>;
  for (var i = 0; i < length; i++) {
    let evidence = m[start + i * stride];
    if ((evidence & 262143) == 0) {
      continue;
    }
    for (var k = 0; k < SPATIAL_WORDS; k++) {
      totals[k] += (evidence >> u32(k)) & 1;
    }
  }
  for (var k = 0; k < SPATIAL_WORDS; k++) {
    m[out + k] = totals[k];
  }
}

fn spatialRows(y: i32) {
  if (y < m[IH]) {
    spatialLine(m[SPATIAL_ROWS] + y * SPATIAL_WORDS, m[IW], m[SPATIAL] + y * m[IW], 1);
  }
}

fn spatialColumns(x: i32) {
  if (x < m[IW]) {
    spatialLine(m[SPATIAL_COLS] + x * SPATIAL_WORDS, m[IH], m[SPATIAL] + x, m[IW]);
  }
}

fn spreadAlong(base: i32, length: i32, changed: i32, salient: i32) -> bool {
  let band = (length + 1) / 2;
  var inBand = 0;
  var inBandSalient = 0;
  for (var i = 0; i < length; i++) {
    let at = base + SPATIAL_WORDS * i;
    inBand += m[at];
    inBandSalient += m[at + 1];
    if (i >= band) {
      inBand -= m[at - SPATIAL_WORDS * band];
      inBandSalient -= m[at - SPATIAL_WORDS * band + 1];
    }
    if (i >= band - 1 && (5 * inBand > 4 * changed || 5 * inBandSalient > 4 * salient)) {
      return false;
    }
  }
  return true;
}

fn spatialScore(k: i32) -> i32 {
  let rows = m[SPATIAL_ROWS] + k;
  var changed = 0;
  var salient = 0;
  var peaks = 0;
  for (var i = 0; i < m[IH]; i++) {
    let at = rows + i * SPATIAL_WORDS;
    changed += m[at];
    salient += m[at + 1];
    peaks += m[at + 2];
  }
  let units = peaks * 100 + (changed - peaks) * m[NON_FEATURE_WEIGHT];
  if (units < m[MIN_CHANGED_UNITS] ||
      salient < 2 || 10 * salient < changed) {
    return 0;
  }
  let spread = spreadAlong(rows, m[IH], changed, salient) ||
               spreadAlong(m[SPATIAL_COLS] + k, m[IW], changed, salient);
  return select(0, salient, spread);
}

fn selectChannel(i: i32) {
  var previous: array<i32, 3>;
  var reference: array<i32, 3>;
  var channel = 0;
  var best = 0;
  for (var k = 0; k < 3; k++) {
    previous[k] = spatialScore(6 * k);
    reference[k] = spatialScore(6 * k + 3);
    let score = max(previous[k], reference[k]);
    if (score > best) {
      best = score;
      channel = k;
    }
  }
  // A confirmed episode keeps its displacement trace in one channel through closure.
  channel = select(channel, m[CHANNEL], m[CONFIRMED] != 0 || m[RUN_START] >= 0);
  m[CHANNEL_CHANGED] = i32(channel != m[CHANNEL]);
  m[CHANNEL] = channel;
  m[PREV_SUPPORT] = i32(previous[channel] > 0);
  m[REF_SUPPORT] = i32(reference[channel] > 0);
}

fn prepareFlow(i: i32) {
  let w = m[IW];
  if (i >= w * m[IH]) {
    return;
  }
  let at = (m[IY] + i / w) * m[W] + m[IX] + i % w;
  let channel = m[CHANNEL];
  m[m[PYR_P] + i] = colorPlane(m[m[NORM_P] + at], channel);
  m[m[PYR_C] + i] = colorPlane(m[m[CUR] + at], channel);
}
