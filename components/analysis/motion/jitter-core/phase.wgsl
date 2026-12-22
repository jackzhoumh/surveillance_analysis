// KISS FFT Q31, radix-2/4 butterflies, BSD-3-Clause. See third_party/kissfft/COPYING.
fn fftInput(i: i32) {
  let nf = m[FW] * m[FH];
  if (i >= nf) {
    return;
  }
  let x = i % m[FW];
  let y = i / m[FW];
  for (var s = 0; s < 3; s++) {
    let j = m[FFT] + 2 * (s * nf + i);
    var v = 0;
    if (x < m[IW] && y < m[IH]) {
      var base = m[CUR];
      if (s == 1) {
        base = m[NORM_P];
      }
      if (s == 2) {
        base = m[NORM_R];
      }
      let pixel = m[base + (y + m[IY]) * m[W] + x + m[IX]];
      v = (colorPlane(pixel, m[CHANNEL]) - 128) * m[m[WINDOW] + y * m[IW] + x] * 256;
    }
    m[j] = v;
    m[j + 1] = 0;
  }
}
fn normalizedComplex(a: vec2i, b: vec2i) -> vec2i {
  if (a.x == b.x && a.y == b.y) {
    return vec2i(select(0, 536870912, (a.x | a.y) != 0), 0);
  }
  let sa = u32(max(0, 19 - i32(countLeadingZeros(u32(max(abs(a.x), abs(a.y)))))));
  let sb = u32(max(0, 19 - i32(countLeadingZeros(u32(max(abs(b.x), abs(b.y)))))));
  let ar = a.x >> sa;
  let ai = a.y >> sa;
  let br = b.x >> sb;
  let bi = b.y >> sb;
  let rx = ar * br + ai * bi;
  let ry = ai * br - ar * bi;
  let sh = u32(max(0, 17 - i32(countLeadingZeros(u32(max(abs(rx), abs(ry)))))));
  let x = rx >> sh;
  let y = ry >> sh;
  if (y == 0) {
    return vec2i(select(select(-536870912, 536870912, x > 0), 0, x == 0), 0);
  }
  if (x == 0) {
    return vec2i(0, select(-536870912, 536870912, y > 0));
  }
  let length = root32(x * x + y * y);
  if (length == 0) {
    return vec2i(0, 0);
  }
  return vec2i(quotient(x, length, 29), quotient(y, length, 29));
}
fn crossPower(i: i32) {
  let nf = m[FW] * m[FH];
  if (i >= nf) {
    return;
  }
  let j = m[FFT] + 2 * i;
  let a = vec2i(m[j], m[j + 1]);
  for (var s = 1; s <= 2; s++) {
    let off = j + 2 * s * nf;
    let p = normalizedComplex(a, vec2i(m[off], m[off + 1]));
    m[off] = p.x;
    m[off + 1] = p.y;
  }
}
fn rowPeaks(i: i32) {
  let h = m[FH];
  let w = m[FW];
  if (i >= h * 2) {
    return;
  }
  let row = m[FFT] + 2 * ((1 + i / h) * w * h + (i % h) * w);
  var peak = 0;
  for (var x = 1; x < w; x++) {
    if (m[row + 2 * x] > m[row + 2 * peak]) {
      peak = x;
    }
  }
  m[m[ROW_PEAK] + i] = peak;
}
fn centroids(i: i32) {
  let w = m[FW];
  let h = m[FH];
  let nf = w * h;
  for (var s = 0; s < 2; s++) {
    let base = m[FFT] + 2 * (s + 1) * nf;
    var peak = 0;
    for (var y = 0; y < h; y++) {
      let j = y * w + m[m[ROW_PEAK] + s * h + y];
      if (m[base + 2 * j] > m[base + 2 * peak]) {
        peak = j;
      }
    }
    if (m[base + 2 * peak] <= 0) {
      if (s == 0) {
        m[DX] = 0;
        m[DY] = 0;
        m[SHIFT] = 0;
        m[RESPONSE] = 0;
      } else {
        m[REF_DX] = 0;
        m[REF_DY] = 0;
        m[REF_SHIFT] = 0;
        m[REF_RESPONSE] = 0;
      }
      continue;
    }
    let px = peak % w;
    let py = peak / w;
    let cx = select(px, px - w, px >= w / 2);
    let cy = select(py, py - h, py >= h / 2);
    let sh = u32(max(0, 14 - i32(countLeadingZeros(u32(m[base + 2 * peak])))));
    var sum = 0;
    var sx = 0;
    var sy = 0;
    for (var dy = -2; dy <= 2; dy++) {
      for (var dx = -2; dx <= 2; dx++) {
        if (cx + dx < -w / 2 || cx + dx >= w / 2 || cy + dy < -h / 2 || cy + dy >= h / 2) {
          continue;
        }
        let p = ((py + dy + h) % h) * w + (px + dx + w) % w;
        let weight = m[base + 2 * p] >> sh;
        sum += weight;
        sx += dx * weight;
        sy += dy * weight;
      }
    }
    let x = cx * PX + clamp(quotient(sx, max(1, sum), 8), -2 * PX, 2 * PX);
    let y = cy * PX + clamp(quotient(sy, max(1, sum), 8), -2 * PX, 2 * PX);
    if (s == 0) {
      m[DX] = x;
      m[DY] = y;
      m[SHIFT] = hypotPx(nativeX(x), nativeY(y));
      m[RESPONSE] = clamp(sum >> u32(max(0, 17 - i32(sh))), 0, ONE);
    } else {
      m[REF_RESPONSE] = clamp(sum >> u32(max(0, 17 - i32(sh))), 0, ONE);
      m[REF_DX] = nativeX(x);
      m[REF_DY] = nativeY(y);
      m[REF_SHIFT] = hypotPx(m[REF_DX], m[REF_DY]);
    }
  }
}
