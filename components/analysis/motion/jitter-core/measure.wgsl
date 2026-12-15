// Four by four background tiles. Exclude clipped pixels and the object itself from the exposure
// fit.
fn lightTile(t: i32, channel: i32) -> i32 {
  return m[LIGHT_TILES] + (16 * channel + t) * 8;
}
fn tileStats(t: i32) {
  if (t >= 16) {
    return;
  }
  let x0 = (t % 4) * m[W] / 4;
  let x1 = (t % 4 + 1) * m[W] / 4;
  let y0 = (t / 4) * m[H] / 4;
  let y1 = (t / 4 + 1) * m[H] / 4;
  var same = 1;
  var maxChange = 0;
  var sums: array<i32, 24>;
  for (var y = y0; y < y1; y++) {
    for (var x = x0; x < x1; x++) {
      let j = y * m[W] + x;
      let current = m[m[CUR] + j];
      let previous = m[m[PREV] + j];
      let reference = m[m[REF] + j];
      let outside = !inner(x, y);
      same &= i32(current == previous);
      for (var channel = 0; channel < 3; channel++) {
        let c = colorPlane(current, channel);
        let p = colorPlane(previous, channel);
        let r = colorPlane(reference, channel);
        maxChange = max(maxChange, abs(c - r));
        if (min(c, min(p, r)) < 3 || max(c, max(p, r)) > 252) {
          continue;
        }
        let off = 8 * channel;
        if (outside) {
          sums[off]++;
          sums[off + 1] += c;
          sums[off + 2] += p;
          sums[off + 3] += r;
        }
        if (channel == 0) {
          // Keep the original luma fallback for an ROI with too little visible halo.
          sums[off + 4]++;
          sums[off + 5] += c;
          sums[off + 6] += p;
          sums[off + 7] += r;
        }
      }
    }
  }
  for (var channel = 0; channel < 3; channel++) {
    let out = lightTile(t, channel);
    for (var j = 0; j < 8; j += 4) {
      let count = sums[8 * channel + j];
      m[out + j] = count;
      for (var k = 1; k < 4; k++) {
        m[out + j + k] = sums[8 * channel + j + k] / max(1, count);
      }
    }
  }
  m[m[LIGHT_TILES] + 384 + t] = same;
  m[m[LIGHT_TILES] + 400 + t] = maxChange;
}
// Theil–Sen, joint intercept. Slopes and intercepts stay in Q8; tied abscissae are omitted.
fn exposure(channel: i32, offset: i32, which: i32) -> vec2i {
  var list: array<i32, 120>;
  var n = 0;
  for (var a = 0; a < 16; a++) {
    let t = lightTile(a, channel) + offset;
    if (m[t] < 3) {
      continue;
    }
    for (var b = 0; b < a; b++) {
      let u = lightTile(b, channel) + offset;
      let dx = m[t + which] - m[u + which];
      if (m[u] < 3 || abs(dx) < 4) {
        continue;
      }
      let k = (m[t + 1] - m[u + 1]) * PX / dx;
      var j = n;
      while (j > 0 && list[j - 1] > k) {
        list[j] = list[j - 1];
        j--;
      }
      list[j] = k;
      n++;
    }
  }
  var gain = PX;
  if (n > 0) {
    gain = clamp((list[n / 2] + list[(n - 1) / 2]) / 2, 64, 1024);
  }
  n = 0;
  for (var a = 0; a < 16; a++) {
    let t = lightTile(a, channel) + offset;
    if (m[t] < 3) {
      continue;
    }
    let k = PX * m[t + 1] - gain * m[t + which];
    var j = n;
    while (j > 0 && list[j - 1] > k) {
      list[j] = list[j - 1];
      j--;
    }
    list[j] = k;
    n++;
  }
  if (n == 0) {
    return vec2i(PX, 0);
  }
  return vec2i(gain, (list[n / 2] + list[(n - 1) / 2]) / 2);
}
fn fitLighting(i: i32) {
  var same = 1;
  var maxChange = 0;
  for (var j = 0; j < 16; j++) {
    same &= m[m[LIGHT_TILES] + 384 + j];
    maxChange = max(maxChange, m[m[LIGHT_TILES] + 400 + j]);
  }
  m[SAME_PREVIOUS] = same;
  m[MAX_REF_CHANGE] = maxChange;
  m[REUSE_SAMPLE] = same & m[CACHE_NEXT];
  if (m[REUSE_SAMPLE] != 0) {
    return;
  }
  for (var channel = 0; channel < 3; channel++) {
    var valid = 0;
    for (var j = 0; j < 16; j++) {
      valid += i32(m[lightTile(j, channel)] >= 3);
    }
    var p = vec2i(PX, 0);
    var r = vec2i(PX, 0);
    if (channel == 0 || valid >= 3) {
      let offset = select(0, 4, valid < 3);
      p = exposure(channel, offset, 2);
      r = exposure(channel, offset, 3);
      if (offset != 0) {
        valid = 0;
        for (var j = 0; j < 16; j++) {
          valid += i32(m[lightTile(j, channel) + offset] >= 3);
        }
      }
    }
    let out = m[LIGHT_PARAMS] + 5 * channel;
    m[out] = p.x;
    m[out + 1] = p.y;
    m[out + 2] = r.x;
    m[out + 3] = r.y;
    m[out + 4] = valid;
  }
}
fn fitColor(color: i32, pair: i32) -> i32 {
  var fitted = 0;
  for (var channel = 0; channel < 3; channel++) {
    let params = m[LIGHT_PARAMS] + 5 * channel + 2 * pair;
    let value = fitPixel(colorPlane(color, channel), m[params], m[params + 1]);
    fitted |= value << u32(channel * 8);
  }
  return fitted;
}
fn preparePixels(i: i32) {
  let size = pop(0);
  if (i >= size) {
    return;
  }
  let c = m[m[CUR] + i];
  if (m[INITIALIZED] == 0) {
    m[m[PREV] + i] = c;
    m[m[REF] + i] = c;
  }
  let p = fitColor(m[m[PREV] + i], 0);
  let r = fitColor(m[m[REF] + i], 1);
  m[m[NORM_P] + i] = p;
  m[m[NORM_R] + i] = r;
  m[m[MASK] + i] = i32(colorDistance(c, p) >= m[DIFF]);
}
fn pxAt(base: i32, x: i32, y: i32, w: i32, h: i32) -> i32 {
  return m[base + clamp(y, 0, h - 1) * w + clamp(x, 0, w - 1)];
}
fn morph(i: i32, base: i32, eroding: bool) -> i32 {
  let w = m[W];
  let h = m[H];
  let x = i % w;
  let y = i / w;
  var value = m[base + i];
  // OpenCV's 3x3 MORPH_ELLIPSE is a five-pixel cross. Replicated border does not change min/max.
  let a = pxAt(base, x - 1, y, w, h);
  let b = pxAt(base, x + 1, y, w, h);
  let c = pxAt(base, x, y - 1, w, h);
  let d = pxAt(base, x, y + 1, w, h);
  if (eroding) {
    value = min(value, min(min(a, b), min(c, d)));
  } else {
    value = max(value, max(max(a, b), max(c, d)));
  }
  return value;
}
fn erodeMask(i: i32) {
  if (i < pop(0)) {
    m[m[ERODE] + i] = morph(i, m[MASK], true);
  }
}
fn openMask(i: i32) {
  if (i < pop(0)) {
    m[m[OPENED] + i] = morph(i, m[ERODE], false);
  }
}
fn blockOf(x: i32, y: i32) -> i32 { return (y / 2) * ((m[W] + 1) / 2) + x / 2; }
fn blockCount() -> i32 { return ((m[W] + 1) / 2) * ((m[H] + 1) / 2); }
fn foreground(x: i32, y: i32) -> bool {
  if (x < 0 || y < 0 || x >= m[W] || y >= m[H]) {
    return false;
  }
  return m[m[OPENED] + y * m[W] + x] != 0;
}
// OpenCV BKE InitLabeling: choose the first connected preceding 2x2 block
// as the parent; only the other equivalences require atomic unions.
fn initBlocks(i: i32) {
  if (i >= blockCount()) {
    return;
  }
  let bw = (m[W] + 1) / 2;
  let x = (i % bw) * 2;
  let y = (i / bw) * 2;
  let a = foreground(x, y);
  let b = foreground(x + 1, y);
  let c = foreground(x, y + 1);
  var edges = i32(a && foreground(x - 1, y - 1));
  edges |= i32((a || b) && (foreground(x, y - 1) || foreground(x + 1, y - 1))) << 1u;
  edges |= i32(b && foreground(x + 2, y - 1)) << 2u;
  edges |= i32((a || c) && (foreground(x - 1, y) || foreground(x - 1, y + 1))) << 3u;
  var parent = i;
  if ((edges & 1) != 0) {
    parent = i - bw - 1;
  } else if ((edges & 2) != 0) {
    parent = i - bw;
  } else if ((edges & 4) != 0) {
    parent = i - bw + 1;
  } else if ((edges & 8) != 0) {
    parent = i - 1;
  }
  labelStore(i, parent);
  labelStore(blockCount() + i, 0);
  m[m[ERODE] + i] = edges & (edges - 1);
}
fn representative(i: i32) -> i32 {
  var a = i;
  var b = labelLoad(a);
  while (b < a) {
    a = b;
    b = labelLoad(a);
  }
  return a;
}
fn unite(a0: i32, b0: i32) {
  var a = representative(a0);
  var b = representative(b0);
  while (a != b) {
    let high = max(a, b);
    let low = min(a, b);
    let previous = labelMin(high, low);
    if (previous == high) {
      break;
    }
    a = representative(previous);
    b = representative(low);
  }
}
fn compressBlocks(i: i32) {
  if (i < blockCount()) {
    let root = representative(i);
    labelMin(i, root);
  }
}
fn linkBlocks(i: i32) {
  if (i >= blockCount()) {
    return;
  }
  let edges = m[m[ERODE] + i];
  let bw = (m[W] + 1) / 2;
  if ((edges & 2) != 0) {
    unite(i, i - bw);
  }
  if ((edges & 4) != 0) {
    unite(i, i - bw + 1);
  }
  if ((edges & 8) != 0) {
    unite(i, i - 1);
  }
}
fn markRing(i: i32) {
  if (i >= pop(0) || m[m[OPENED] + i] == 0) {
    return;
  }
  let x = i % m[W];
  let y = i / m[W];
  if (!inner(x, y)) {
    labelStore(blockCount() + representative(blockOf(x, y)), 1);
  }
}
fn measureRows(y: i32) {
  if (y >= m[H]) {
    return;
  }
  let row = m[ROWS] + y * 25;
  for (var j = 0; j < 25; j++) {
    m[row + j] = 0;
  }
  let dx = (m[DX] + 128) >> 8u;
  let dy = (m[DY] + 128) >> 8u;
  let channel = m[CHANNEL];
  for (var x = 0; x < m[W]; x++) {
    let i = y * m[W] + x;
    let current = m[m[CUR] + i];
    let reference = m[m[NORM_R] + i];
    let c = colorPlane(current, channel);
    let p = colorPlane(m[m[PREV] + i], channel);
    let r = colorPlane(reference, channel);
    let changed = m[m[OPENED] + i];
    if (!inner(x, y)) {
      m[row + 23] += i32(colorDistance(current, reference) >= m[DIFF]);
      m[row + 15] += changed;
      m[row + 16] += c - p;
      m[row + 17]++;
      continue;
    }
    m[row + 12] += changed;
    m[row + 13] += c - p;
    m[row + 14]++;
    if (changed != 0) {
      m[row + 18] += labelLoad(blockCount() + representative(blockOf(x, y)));
    }
    let previous = colorPlane(m[m[NORM_P] + i], channel);
    m[row + 24] = max(m[row + 24], max(abs(c - r), abs(c - previous)));
    m[row + 19] += abs(c - r);
    m[row + 20] += abs(c - previous);
    for (var pair = 0; pair < 2; pair++) {
      let ax = x + pair * dx;
      let ay = y + pair * dy;
      if (!inner(ax, ay)) {
        continue;
      }
      let a = select(r, previous, pair == 1);
      let b = colorPlane(m[m[CUR] + ay * m[W] + ax], channel);
      let off = row + pair * 6;
      m[off] += a;
      m[off + 1] += b;
      m[off + 2] += a * a;
      m[off + 3] += b * b;
      m[off + 4] += a * b;
      m[off + 5]++;
      m[row + 21 + pair] += abs(a - b);
    }
  }
}
fn scaledWide(a: vec2u, n: u32) -> vec2u {
  let p = mulWide(a.x, n);
  return vec2u(p.x, p.y + a.y * n);
}
fn shrWide(a: vec2u, s: u32) -> u32 {
  if (s == 0u) {
    return a.x;
  }
  if (s >= 32u) {
    return a.y >> (s - 32u);
  }
  return (a.x >> s) | (a.y << (32u - s));
}
fn zncc(pair: i32) -> i32 {
  var sums: array<vec2u, 6>;
  var sad = 0;
  for (var y = 0; y < m[H]; y++) {
    let row = m[ROWS] + 25 * y;
    for (var k = 0; k < 6; k++) {
      sums[k] = plusWide(sums[k], vec2u(u32(m[row + pair * 6 + k]), 0u));
    }
    sad += m[row + 21 + pair];
  }
  let n = sums[5].x;
  if (n == 0u) {
    return ONE;
  }
  let va = minusWide(scaledWide(sums[2], n), mulWide(sums[0].x, sums[0].x));
  let vb = minusWide(scaledWide(sums[3], n), mulWide(sums[1].x, sums[1].x));
  let cov = minusWide(scaledWide(sums[4], n), mulWide(sums[0].x, sums[1].x));
  let neg = i32(cov.y) < 0;
  var magnitude = cov;
  if (neg) {
    magnitude = minusWide(vec2u(0u, 0u), cov);
  }
  let hi = max(va.y, vb.y);
  let lo = max(va.x, vb.x);
  let bits = select(32u - countLeadingZeros(lo), 64u - countLeadingZeros(hi), hi != 0u);
  let s = u32(max(0, i32(bits) - 15));
  let den = root32(i32(shrWide(va, s) * shrWide(vb, s)));
  if (den == 0) {
    return select(0, ONE, sad < 5 * i32(n));
  }
  let q = min(ONE, quotient(i32(shrWide(magnitude, s)), den, 12));
  return select(q, -q, neg);
}
fn summarize(i: i32) {
  var a: array<i32, 9>;
  for (var y = 0; y < m[H]; y++) {
    for (var j = 0; j < 9; j++) {
      a[j] += m[m[ROWS] + y * 25 + 12 + j];
    }
  }
  var haloRef = 0;
  m[LOCAL_RESIDUAL] = 0;
  for (var y = 0; y < m[H]; y++) {
    haloRef += m[m[ROWS] + 25 * y + 23];
    m[LOCAL_RESIDUAL]=max(m[LOCAL_RESIDUAL],m[m[ROWS]+25*y+24]);
  }
  m[HALO_REF] = quotient(haloRef, max(1, a[5]), 12);
  let ni = max(1, a[2]);
  let nh = max(1, a[5]);
  m[REF_Z] = zncc(0);
  m[ALIGN_Z] = zncc(1);
  m[INNER_ACTIVE] = quotient(a[0], ni, 12);
  m[HALO_ACTIVE] = quotient(a[3], nh, 12);
  m[CONNECTED] = quotient(a[6], max(1, a[0]), 12);
  m[INNER_DELTA] = quotient(a[1], ni, 8);
  m[HALO_DELTA] = quotient(a[4], nh, 8);
  // A slow ramp can be less than one level per frame. Test cumulative, corrected structural
  // residuals.
  m[DIFF_ENERGY] = a[7] / ni;
  let params = m[LIGHT_PARAMS] + 5 * m[CHANNEL];
  m[LIGHT_ONLY] = i32(m[LOCAL_RESIDUAL] <= 6 && m[params + 4] >= 3 && a[7] <= ni * 2 &&
                      a[8] <= ni * 2 && (abs(m[params + 3]) >= PX || abs(m[params + 2] - PX) >= 2));
}
