// Shi–Tomasi minimum eigenvalue and coarse-to-fine, bidirectional Lucas–Kanade.
// Pixel positions are Q8. Pyramid borders and all tie breaks are explicit.
fn levelSize(n: i32, l: i32) -> i32 { return (n + (1 << u32(l)) - 1) >> u32(l); }
fn levelBase(base: i32, l: i32) -> i32 {
  var off = base;
  for (var k = 0; k < l; k++) {
    off += levelSize(m[IW], k) * levelSize(m[IH], k);
  }
  return off;
}
fn gaussian(k: i32) -> i32 { return select(select(1, 4, abs(k) == 1), 6, k == 0); }
fn downsample(i: i32, l: i32) {
  let w = levelSize(m[IW], l);
  let h = levelSize(m[IH], l);
  if (i >= w * h) {
    return;
  }
  let pw = levelSize(m[IW], l - 1);
  let ph = levelSize(m[IH], l - 1);
  for (var f = 0; f < 2; f++) {
    let pyramid = select(m[PYR_P], m[PYR_C], f == 1);
    let base = levelBase(pyramid, l - 1);
    var sum = 0;
    for (var y = -2; y <= 2; y++) {
      for (var x = -2; x <= 2; x++) {
        sum += gaussian(y) * gaussian(x) * pxAt(base, 2 * (i % w) + x, 2 * (i / w) + y, pw, ph);
      }
    }
    m[levelBase(pyramid, l) + i] = (sum + 128) >> 8u;
  }
}
fn pyramid1(i: i32) { downsample(i, 1); }
fn pyramid2(i: i32) { downsample(i, 2); }
fn grad(base: i32, x: i32, y: i32, w: i32, h: i32) -> vec2i {
  let gx = 3 * (pxAt(base, x + 1, y - 1, w, h) - pxAt(base, x - 1, y - 1, w, h)) +
           10 * (pxAt(base, x + 1, y, w, h) - pxAt(base, x - 1, y, w, h)) +
           3 * (pxAt(base, x + 1, y + 1, w, h) - pxAt(base, x - 1, y + 1, w, h));
  let gy = 3 * (pxAt(base, x - 1, y + 1, w, h) - pxAt(base, x - 1, y - 1, w, h)) +
           10 * (pxAt(base, x, y + 1, w, h) - pxAt(base, x, y - 1, w, h)) +
           3 * (pxAt(base, x + 1, y + 1, w, h) - pxAt(base, x + 1, y - 1, w, h));
  return vec2i(gx / 32, gy / 32);
}
fn cornerScore(i: i32) {
  let w = m[IW];
  let h = m[IH];
  if (i >= w * h) {
    return;
  }
  let x = i % w;
  let y = i / w;
  let out = m[CORNER] + i;
  m[out] = 0;
  if (x < 2 || y < 2 || x >= w - 2 || y >= h - 2) {
    return;
  }
  var a = 0;
  var b = 0;
  var c = 0;
  for (var j = -1; j <= 1; j++) {
    for (var k = -1; k <= 1; k++) {
      let g = grad(m[PYR_P], x + k, y + j, w, h);
      a += g.x * g.x;
      b += g.x * g.y;
      c += g.y * g.y;
    }
  }
  let sh = u32(max(0, 18 - i32(countLeadingZeros(u32(a + c)))));
  let d = (a - c) >> sh;
  let e = (b * 2) >> sh;
  m[out] = max(0, a + c - (root32(d * d + e * e) << sh));
}
// Keep all local maxima in each tile. The global merge below therefore has
// the same winners as sorting the full image by score and raster index.
fn tileCorner(t: i32) {
  let w = m[IW];
  let h = m[IH];
  let tw = (w + 7) / 8;
  if (t >= tw * ((h + 7) / 8)) {
    return;
  }
  let table = m[TILES] + 66 * t;
  var count = 0;
  for (var y = (t / tw) * 8; y < min(h, (t / tw + 1) * 8); y++) {
    for (var x = (t % tw) * 8; x < min(w, (t % tw + 1) * 8); x++) {
      let p = y * w + x;
      let score = m[m[CORNER] + p];
      if (score <= 0) {
        continue;
      }
      var local = true;
      for (var j = -1; j <= 1; j++) {
        for (var k = -1; k <= 1; k++) {
          if (pxAt(m[CORNER], x + k, y + j, w, h) > score) {
            local = false;
          }
        }
      }
      if (!local) {
        continue;
      }
      var j = count;
      while (j > 0 && m[m[CORNER] + m[table + 1 + j]] < score) {
        m[table + 2 + j] = m[table + 1 + j];
        j--;
      }
      m[table + 2 + j] = p;
      count++;
    }
  }
  m[table] = count;
  m[table + 1] = 0;
}
fn chooseCorners(i: i32) {
  let w = m[IW];
  let nt = ((w + 7) / 8) * ((m[IH] + 7) / 8);
  let sep = max(3, min(w, m[IH]) / 10);
  var cutoff = 1;
  var count = 0;
  for (var k = 0; k < 32; k++) {
    var best = -1;
    var bestScore = 0;
    var chosen = 0;
    for (var t = 0; t < nt; t++) {
      let table = m[TILES] + 66 * t;
      var j = m[table + 1];
      while (j < m[table]) {
        let p = m[table + 2 + j];
        let score = m[m[CORNER] + p];
        if (score < cutoff) {
          j = m[table];
          break;
        }
        var nearby = false;
        for (var a = 0; a < k; a++) {
          let q = m[m[POINTS] + 1 + a];
          let x = p % w - q % w;
          let y = p / w - q / w;
          if (x * x + y * y < sep * sep) {
            nearby = true;
            break;
          }
        }
        if (!nearby) {
          if (score > bestScore || (score == bestScore && p < best)) {
            best = p;
            bestScore = score;
            chosen = table;
          }
          break;
        }
        j++;
      }
      m[table + 1] = j;
    }
    if (best < 0) {
      break;
    }
    if (k == 0) {
      cutoff = max(1, (bestScore * 3 + 99) / 100);
    }
    m[m[POINTS] + 1 + k] = best;
    m[chosen + 1]++;
    count++;
  }
  m[m[POINTS]] = count;
}
fn bilinear(base: i32, qx: i32, qy: i32, w: i32, h: i32) -> i32 {
  let x = qx >> 8u;
  let y = qy >> 8u;
  let u = qx & 255;
  let v = qy & 255;
  if (u == 0 && v == 0) {
    return pxAt(base, x, y, w, h);
  }
  let a = pxAt(base, x, y, w, h) * (256 - u) + pxAt(base, x + 1, y, w, h) * u;
  let b = pxAt(base, x, y + 1, w, h) * (256 - u) + pxAt(base, x + 1, y + 1, w, h) * u;
  return ((256 - v) * a + v * b + 32768) >> 16u;
}
fn track(base0: i32, base1: i32, point: vec2i) -> vec2i {
  var dx = 0;
  var dy = 0;
  let rad = clamp((min(m[IW], m[IH]) / 3) / 2, 3, 7);
  for (var level = 2; level >= 0; level--) {
    let w = levelSize(m[IW], level);
    let h = levelSize(m[IH], level);
    if (w < 7 || h < 7) {
      continue;
    }
    dx *= 2;
    dy *= 2;
    let src = levelBase(base0, level);
    let dst = levelBase(base1, level);
    let x = point.x >> u32(level);
    let y = point.y >> u32(level);
    var templ: array<i32, 225>;
    var gradX: array<i32, 225>;
    var gradY: array<i32, 225>;
    var aa = 0;
    var bb = 0;
    var cc = 0;
    var ix = 0;
    for (var j = -rad; j <= rad; j++) {
      for (var k = -rad; k <= rad; k++) {
        let u = x + k * PX;
        let v = y + j * PX;
        let gx = (bilinear(src, u + PX, v, w, h) - bilinear(src, u - PX, v, w, h)) / 2;
        let gy = (bilinear(src, u, v + PX, w, h) - bilinear(src, u, v - PX, w, h)) / 2;
        templ[ix] = bilinear(src, u, v, w, h);
        gradX[ix] = gx;
        gradY[ix] = gy;
        ix++;
        aa += gx * gx;
        bb += gx * gy;
        cc += gy * gy;
      }
    }
    for (var iteration = 0; iteration < 12; iteration++) {
      var a = aa;
      var b = bb;
      var c = cc;
      var ex = 0;
      var ey = 0;
      ix = 0;
      for (var j = -rad; j <= rad; j++) {
        for (var k = -rad; k <= rad; k++) {
          let err = templ[ix] - bilinear(dst, x + k * PX + dx, y + j * PX + dy, w, h);
          ex += err * gradX[ix];
          ey += err * gradY[ix];
          ix++;
        }
      }
      let largest = max(max(a, c), max(abs(ex), abs(ey)));
      let sh = u32(max(0, 18 - i32(countLeadingZeros(u32(largest)))));
      a = a >> sh;
      b = b >> sh;
      c = c >> sh;
      ex = ex >> sh;
      ey = ey >> sh;
      let det = a * c - b * b;
      if (det <= 1) {
        if (level == 0) {
          return vec2i(999999, 999999);
        }
        break;
      }
      let ux = clamp(quotient(ex * c - ey * b, det, 8), -3 * PX, 3 * PX);
      let uy = clamp(quotient(ey * a - ex * b, det, 8), -3 * PX, 3 * PX);
      dx += ux;
      dy += uy;
      if (abs(ux) + abs(uy) <= 8) {
        break;
      }
    }
  }
  return vec2i(dx, dy);
}
fn trackPoint(k: i32) {
  if (k >= 32) {
    return;
  }
  m[m[FLOW] + k] = -1;
  if (k >= m[m[POINTS]] || m[m[POINTS]] < 4) {
    return;
  }
  let pos = m[m[POINTS] + 1 + k];
  let p = vec2i((pos % m[IW]) * PX, (pos / m[IW]) * PX);
  let f = track(m[PYR_P], m[PYR_C], p);
  if (f.x == 999999) {
    return;
  }
  let back = track(m[PYR_C], m[PYR_P], vec2i(p.x + f.x, p.y + f.y));
  if (back.x == 999999 || hypotPx(f.x + back.x, f.y + back.y) > 320) {
    return;
  }
  m[m[FLOW] + k] = hypotPx(nativeX(f.x), nativeY(f.y));
}
fn flowSummary() {
  var sorted: array<i32, 32>;
  var count = 0;
  for (var k = 0; k < 32; k++) {
    let v = m[m[FLOW] + k];
    if (v < 0) {
      continue;
    }
    var j = count;
    while (j > 0 && sorted[j - 1] > v) {
      sorted[j] = sorted[j - 1];
      j--;
    }
    sorted[j] = v;
    count++;
  }
  m[LK_MED] = 0;
  m[LK_P90] = 0;
  m[LK_RATIO] = 0;
  if (count > 0) {
    m[LK_MED] = sorted[count / 2];
    m[LK_P90] = sorted[min(count - 1, count * 9 / 10)];
    m[LK_RATIO] = quotient(count, max(1, m[m[POINTS]]), 12);
  }
}
