// Event ABI: state, first/last sample, peak sample, peak/residual Q8, turns,
// impact, contact, serial, and the covered displacement trace bounds.
fn publishEvent(status: i32) {
  let out = m[OUT] + m[OUT_SLOT] * 13;
  m[out] = status;
  m[out + 1] = m[START];
  m[out + 2] = m[LAST_HIT];
  m[out + 3] = m[PEAK_FRAME];
  m[out + 4] = m[PEAK];
  m[out + 5] = m[RESIDUAL];
  m[out + 6] = m[TURN_PROVEN];
  m[out + 7] = m[KIND];
  m[out + 8] = m[CONTACT];
  m[out + 9] = m[SERIAL];
  m[out + 10] = m[TRACE_FIRST];
  m[out + 11] = m[FRAME];
  let den = max(1280, m[IMPACT] * 18);
  let cap = (370 * den + 3499) / 3500;
  m[out + 12] = min(990, 620 + (min(m[PEAK], cap) * 3500 + den / 2) / den);
}
fn closeEpisode() {
  if (m[CONFIRMED] != 0) {
    publishEvent(2);
  }
  m[EP_OPEN] = 0;
  m[CONFIRMED] = 0;
  m[RUN_START] = -1;
  m[WAIT_CLEAR] = 0;
  m[OCCLUDED] = 0;
  m[QUIET_COUNT] = 0;
  m[REBASE] = 1;
}

// A turn needs an excursion and a return of at least THRESH on the same axis.
// Track extrema online so provisional events can be published only after confirmation.
fn axisTurn(axis: i32, position: i32, seed: i32, restart: bool) -> bool {
  let at = m[TURN_STATE] + 3 * axis;
  if (restart) {
    m[at] = 0;
    m[at + 1] = seed;
    m[at + 2] = seed;
  }
  let direction = m[at];
  let low = min(m[at + 1], position);
  let high = max(m[at + 2], position);
  let threshold = m[THRESH];
  m[at + 1] = low;
  m[at + 2] = high;
  if (direction > 0) {
    return high - position >= threshold;
  }
  if (direction < 0) {
    return position - low >= threshold;
  }
  if (position - low >= threshold) {
    m[at] = 1;
  } else if (high - position >= threshold) {
    m[at] = -1;
  }
  return false;
}

fn classify(i: i32) {
  if (m[REUSE_SAMPLE] == 0) {
    flowSummary();
    m[DX] = nativeX(m[DX]);
    m[DY] = nativeY(m[DY]);
  }
  let n = m[FRAME];
  let out = m[OUT] + m[OUT_SLOT] * 13;
  m[out] = 0;
  let t = m[TRACE] + 3 * n;
  m[t] = m[REF_DX];
  m[t + 1] = m[REF_DY];
  m[t + 2] = i32(m[REF_RESPONSE] >= 205);
  let jitter = m[THRESH];
  let impact = m[IMPACT];
  let phaseShift = select(0, m[SHIFT], m[RESPONSE] >= 205);
  let flowReliable = m[LK_RATIO] >= 820 && m[LK_MED] >= jitter;
  let flowShift = select(0, max(m[LK_MED], m[LK_P90] * 85 / 100), flowReliable);
  let d = max(phaseShift, flowShift);
  let localChange = m[LOCAL_RESIDUAL] >= max(6, m[DIFF]/2);
  let refMotion = m[REF_SUPPORT] != 0 && m[REF_SHIFT] >= jitter && m[REF_RESPONSE] >= 205 &&
                  (m[DIFF_ENERGY] > 1 || (localChange && m[REF_Z] < 3973));
  // Spatial support includes narrow, high-contrast edges. Morphological
  // opening is used for the occluder, where a connected area is needed.
  let moving = m[PREV_SUPPORT] != 0 && d >= jitter;
  // A structural difference can extend a geometrically supported deformation.
  // It cannot start an episode from photometric change alone.
  let deform = m[REF_SUPPORT] != 0 && (moving || refMotion || m[RUN_START] >= 0) &&
               m[REF_Z] < 3441 && m[DIFF_ENERGY] >= m[DIFF] / 2;
  let connected = m[GUARD] != 0 && m[HALO_ACTIVE] >= 164 && m[CONNECTED] >= 2048;
  let covered = connected || (m[OCCLUDED] != 0 && m[HALO_REF] >= 143);
  let rebased = m[REBASE] != 0;
  m[APPROVE_REF] = 0;
  m[REBASE] = 0;
  if (m[INITIALIZED] == 0) {
    m[INITIALIZED] = 1;
    m[RUN_START] = -1;
    return;
  }
  if (covered) {
    m[t + 2] = 0;
    m[OCCLUDED] = 1;
    m[WAIT_CLEAR] = 1;
    m[RUN_START] = -1;
    m[QUIET_COUNT] = 0;
    return;
  }
  var positive = m[LIGHT_ONLY] == 0 && (moving || refMotion || deform);
  let afterCovering = m[WAIT_CLEAR] != 0;
  if (afterCovering) {
    // Leaving edges alone have large adjacent-frame displacement. Require persistent reference
    // evidence.
    positive = m[LIGHT_ONLY] == 0 && (refMotion || deform);
    if (positive) {
      m[CONTACT] = 1;
    } else {
      m[WAIT_CLEAR] = 0;
      m[OCCLUDED] = 0;
      if (m[EP_OPEN] == 0) {
        m[CONTACT] = 0;
      }
    }
  }
  if (positive) {
    if (m[EP_OPEN] == 0) {
      m[EP_OPEN] = 1;
      m[CONFIRMED] = 0;
      m[RUN_START] = -1;
      m[SERIAL]++;
      m[KIND] = 0;
      m[PEAK] = 0;
    }
    let startRun = m[RUN_START] < 0;
    let channelChanged = m[CHANNEL_CHANGED] != 0 && m[REUSE_SAMPLE] == 0;
    let previousValid = n > 0 && !rebased && !afterCovering && m[t - 1] != 0;
    if (startRun) {
      m[RUN_START] = n;
      m[RUN_LO] = m[PTS_LO];
      m[RUN_HI] = m[PTS_HI];
      m[QUIET_COUNT] = 0;
      if (m[CONFIRMED] == 0) {
        m[START] = n;
        m[TRACE_FIRST] = n - i32(previousValid && !channelChanged);
        m[TURN_PROVEN] = 0;
        m[PEAK] = 0;
        m[PEAK_FRAME] = n;
        m[KIND] = 0;
      }
    }
    if (m[TURN_PROVEN] == 0 && m[t + 2] != 0) {
      var seed = vec2i(m[REF_DX], m[REF_DY]);
      if (startRun && previousValid) {
        if (!channelChanged) {
          seed = vec2i(m[t - 3], m[t - 2]);
        } else if (moving && m[RESPONSE] >= 205) {
          // When acquiring a chroma channel, infer the preceding position from
          // the current reference and adjacent estimates in that same channel.
          seed = vec2i(m[REF_DX] - m[DX], m[REF_DY] - m[DY]);
        }
      }
      let restart = startRun || !previousValid;
      let xTurn = axisTurn(0, m[REF_DX], seed.x, restart);
      let yTurn = axisTurn(1, m[REF_DY], seed.y, restart);
      m[TURN_PROVEN] = i32(xTurn || yTurn);
    }
    m[LAST_HIT] = n;
    m[HIT_LO] = m[PTS_LO];
    m[HIT_HI] = m[PTS_HI];
    let magnitude = max(select(0, d, moving && !afterCovering),
                        select(0, m[REF_SHIFT], refMotion || deform));
    if (magnitude > m[PEAK]) {
      m[PEAK] = magnitude;
      m[PEAK_FRAME] = n;
    }
    m[RESIDUAL] = m[REF_SHIFT];
    if (m[CONTACT] != 0 || m[PEAK] >= impact || (deform && m[REF_Z] < 3195 && m[ALIGN_Z] < 3441)) {
      m[KIND] = 1;
    }
    if ((m[KIND] != 0 || m[TURN_PROVEN] != 0) &&
        isDue(m[RUN_LO], m[RUN_HI], m[MIN_LO], m[MIN_HI])) {
      m[CONFIRMED] = 1;
    }
    if (moving) {
      m[QUIET_COUNT] = 0;
    } else {
      if (m[QUIET_COUNT] == 0) {
        m[QUIET_LO] = m[PTS_LO];
        m[QUIET_HI] = m[PTS_HI];
      }
      m[QUIET_COUNT]++;
    }
    if (m[CONFIRMED] != 0) {
      publishEvent(1);
      // A settled permanent displacement closes once and becomes the new geometric baseline.
      if (m[QUIET_COUNT] >= 3 && (refMotion || deform)) {
        closeEpisode();
        m[CONTACT] = 0;
      }
    } else if (m[KIND] == 0 && m[TURN_PROVEN] == 0 && m[QUIET_COUNT] > 0 &&
               isDue(m[QUIET_LO], m[QUIET_HI], m[COOL_LO], m[COOL_HI])) {
      // A small one-way step must release the reference once the object settles.
      closeEpisode();
      m[CONTACT] = 0;
    }
  } else {
    m[RUN_START] = -1;
    if (m[EP_OPEN] != 0) {
      m[RESIDUAL] = m[REF_SHIFT];
      if (isDue(m[HIT_LO], m[HIT_HI], m[COOL_LO], m[COOL_HI])) {
        closeEpisode();
        m[CONTACT] = 0;
      }
    } else {
      m[APPROVE_REF] = i32(!moving && !refMotion);
      m[CONTACT] = 0;
    }
  }
}
// Summaries of completed 32-frame blocks. They let prominence searches skip
// long sub-threshold noise runs in logarithmically sized, gap-free intervals.
fn indexTraceBlock(n: i32) {
  if (n % 32 != 31) {
    return;
  }
  let trace = m[TRACE];
  let tree = m[STACK];
  var node = m[LEAF_BASE] + n / 32;
  let at = tree + 5 * node;
  m[at] = 2147483647;
  m[at + 1] = -2147483647;
  m[at + 2] = 2147483647;
  m[at + 3] = -2147483647;
  m[at + 4] = 1;
  for (var j = n - 31; j <= n; j++) {
    let p = trace + 3 * j;
    m[at] = min(m[at], m[p]);
    m[at + 1] = max(m[at + 1], m[p]);
    m[at + 2] = min(m[at + 2], m[p + 1]);
    m[at + 3] = max(m[at + 3], m[p + 1]);
    m[at + 4] &= m[p + 2];
  }
  while (node > 1 && (node & 1) != 0) {
    node = node / 2;
    let dst = tree + 5 * node;
    let left = tree + 10 * node;
    for (var axis = 0; axis < 4; axis += 2) {
      m[dst + axis] = min(m[left + axis], m[left + 5 + axis]);
      m[dst + axis + 1] = max(m[left + axis + 1], m[left + 6 + axis]);
    }
    m[dst + 4] = m[left + 4] & m[left + 9];
  }
}
fn skipInterior(j
                : i32, bound
                : i32, dir
                : i32, axis
                : i32, sign
                : i32, peak
                : i32, low
                : i32) -> i32 {
  if ((dir > 0 && (j & 31) != 0) || (dir < 0 && (j & 31) != 31)) {
    return 0;
  }
  let remaining = abs(bound - j) + 1;
  if (remaining < 32) {
    return 0;
  }
  var node = m[LEAF_BASE] + j / 32;
  var span = 32;
  while (node > 1 && span <= remaining / 2 && (node & 1) == i32(dir < 0)) {
    node = node / 2;
    span *= 2;
  }
  while (span >= 32) {
    let at = m[STACK] + 5 * node;
    let lo = m[at + 2 * axis];
    let hi = m[at + 2 * axis + 1];
    let mn = select(-hi, lo, sign > 0);
    let mx = select(-lo, hi, sign > 0);
    if (m[at + 4] != 0 && mn > low && mx <= peak) {
      return span;
    }
    node = node * 2 + i32(dir < 0);
    span = span / 2;
  }
  return 0;
}
fn supportedSide(start
                 : i32, bound
                 : i32, dir
                 : i32, axis
                 : i32, sign
                 : i32, peak
                 : i32, low
                 : i32) -> bool {
  var j = start;
  while ((j - bound) * dir <= 0) {
    let skip = skipInterior(j, bound, dir, axis, sign, peak, low);
    if (skip > 0) {
      j += dir * skip;
      continue;
    }
    let at = m[TRACE] + 3 * j;
    let value = sign * m[at + axis];
    if (m[at + 2] == 0 || value > peak) {
      return false;
    }
    if (value <= low) {
      return true;
    }
    j += dir;
  }
  return false;
}
fn advanceReference(i: i32) {
  if (i == 0) {
    indexTraceBlock(m[FRAME]);
    let unchanged = select(m[APPROVE_REF] == 0 || m[MAX_REF_CHANGE] <= 12, m[MAX_REF_CHANGE] == 0,
                           m[REBASE] != 0);
    let canReselect = m[EP_OPEN] != 0 && m[RUN_START] < 0 && m[CONFIRMED] == 0;
    m[CACHE_NEXT] = i32(unchanged && m[SAME_PREVIOUS] != 0 && !canReselect);
  }
  if (i >= pop(0)) {
    return;
  }
  let c = m[m[CUR] + i];
  m[m[PREV] + i] = c;
  if (m[REBASE] != 0) {
    m[m[REF] + i] = c;
  } else if (m[APPROVE_REF] != 0) {
    let r = m[m[REF] + i];
    var updated = 0;
    for (var channel = 0; channel < 3; channel++) {
      let value = (24 * colorPlane(r, channel) + colorPlane(c, channel) + 12) / 25;
      updated |= value << u32(channel * 8);
    }
    m[m[REF] + i] = updated;
  }
}
// SciPy find_peaks with prominence >= the configured displacement threshold.
// Only plateau starts scan their right boundary. Endpoints and coverage gaps cannot supply a
// neighbour.
fn findTurns(k: i32) {
  let first = m[READ_FIRST];
  let last = m[READ_LAST];
  let i = first + k;
  if (i <= first || i >= last) {
    return;
  }
  let trace = m[TRACE];
  if (m[trace + 3 * i + 2] == 0 || m[trace + 3 * (i - 1) + 2] == 0) {
    return;
  }
  for (var axis = 0; axis < 2; axis++) {
    for (var sign = -1; sign <= 1; sign += 2) {
      let peak = sign * m[trace + 3 * i + axis];
      if (sign * m[trace + 3 * (i - 1) + axis] >= peak) {
        continue;
      }
      var end = i;
      while (end < last && m[trace + 3 * (end + 1) + 2] != 0 &&
             sign * m[trace + 3 * (end + 1) + axis] == peak) {
        let skip = skipInterior(end + 1, last, 1, axis, sign, peak, peak - 1);
        end += max(1, skip);
      }
      if (end == last || m[trace + 3 * (end + 1) + 2] == 0 ||
          sign * m[trace + 3 * (end + 1) + axis] >= peak) {
        continue;
      }
      let low = peak - m[THRESH];
      if (!supportedSide(i - 1, first, -1, axis, sign, peak, low)) {
        continue;
      }
      let right = supportedSide(end + 1, last, 1, axis, sign, peak, low);
      if (right) {
        labelStore(2 * blockCount() + (i + (end - i) / 2) - first, 1);
      }
    }
  }
}
fn sumTurns(k: i32) {
  if (k > m[READ_LAST] - m[READ_FIRST]) {
    return;
  }
  let pos = 2 * blockCount() + k;
  if (labelLoad(pos) != 0) {
    addTurn();
    labelStore(pos, 0);
  }
}
fn finishState(i: i32) {
  m[m[OUT] + m[OUT_SLOT] * 13] = 0;
  if (m[CONFIRMED] != 0) {
    publishEvent(2);
  }
}
