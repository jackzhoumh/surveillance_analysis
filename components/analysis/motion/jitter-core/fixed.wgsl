// Integer arithmetic shared with the scalar WASM target. Wide values use (low, high) words.
const ONE: i32 = 4096;
const PX: i32 = 256;
fn mulWide(a: u32, b: u32) -> vec2u {
  let al = a & 65535u;
  let bl = b & 65535u;
  let ah = a >> 16u;
  let bh = b >> 16u;
  let p = al * bl;
  let q = ah * bl + (p >> 16u);
  let r = al * bh + (q & 65535u);
  return vec2u((r << 16u) | (p & 65535u), ah * bh + (q >> 16u) + (r >> 16u));
}
fn plusWide(a: vec2u, b: vec2u) -> vec2u {
  let lo = a.x + b.x;
  return vec2u(lo, a.y + b.y + u32(lo < a.x));
}
fn minusWide(a: vec2u, b: vec2u) -> vec2u { return vec2u(a.x - b.x, a.y - b.y - u32(a.x < b.x)); }
fn signedProduct(a: i32, b: i32) -> vec2u {
  let p = mulWide(u32(a), u32(b));
  return vec2u(p.x, p.y - select(0u, u32(b), a < 0) - select(0u, u32(a), b < 0));
}
fn q31Round(a: vec2u) -> i32 {
  let p = plusWide(a, vec2u(1073741824u, 0u));
  return i32((p.y << 1u) | (p.x >> 31u));
}
fn root32(value: i32) -> i32 {
  let n = u32(max(value, 0));
  if (n < 2u) {
    return i32(n);
  }
  var root = 1u << ((33u - countLeadingZeros(n)) / 2u);
  var next = (root + n / root) / 2u;
  while (next < root) {
    root = next;
    next = (root + n / root) / 2u;
  }
  return i32(root);
}
// Fractional division avoids a potentially overflowing numerator << bits.
fn quotient(a: i32, b: i32, bits: i32) -> i32 {
  if (b == 0) {
    return 0;
  }
  let den = u32(abs(b));
  if (u32(abs(a)) / den > (2147483647u >> u32(bits))) {
    return select(2147483647, -2147483647, (a < 0) != (b < 0));
  }
  var rem = u32(abs(a)) % den;
  var result = u32(abs(a)) / den;
  var pending = u32(bits);
  let room = max(1u, countLeadingZeros(den));
  while (pending > 0u) {
    let step = min(pending, room);
    let numerator = rem << step;
    result = (result << step) + numerator / den;
    rem = numerator % den;
    pending -= step;
  }
  if (rem >= den - rem) {
    result += 1u;
  }
  return select(i32(result), -i32(result), (a < 0) != (b < 0));
}
fn hypotPx(x: i32, y: i32) -> i32 {
  let sh = u32(max(0, 18 - i32(countLeadingZeros(u32(max(abs(x), abs(y)))))));
  let a = x >> sh;
  let b = y >> sh;
  return root32(a * a + b * b) << sh;
}
fn inner(x: i32, y: i32) -> bool {
  return x >= m[IX] && y >= m[IY] && x < m[IX] + m[IW] && y < m[IY] + m[IH];
}
fn pop(i: i32) -> i32 { return m[W] * m[H]; }
fn fitPixel(v: i32, gain: i32, bias: i32) -> i32 {
  return clamp((v * gain + bias + 128) >> 8u, 0, 255);
}
fn colorPlane(color: i32, channel: i32) -> i32 {
  return (color >> u32(channel * 8)) & 255;
}
fn colorDistance(a: i32, b: i32) -> i32 {
  return max(abs(colorPlane(a, 0) - colorPlane(b, 0)),
             max(abs(colorPlane(a, 1) - colorPlane(b, 1)),
                 abs(colorPlane(a, 2) - colorPlane(b, 2))));
}
fn prepareInput(i: i32) {
  if (i >= pop(0)) {
    return;
  }
  // OpenCV's 14-bit RGB to JPEG YCrCb coefficients. Keep the decoder's
  // luma in the low byte and derive chroma from the same sampled RGB pixel.
  let input = m[m[INPUT] + i];
  let r = colorPlane(input, 1);
  let g = colorPlane(input, 2);
  let b = colorPlane(input, 3);
  let y = (4899 * r + 9617 * g + 1868 * b + 8192) >> 14u;
  let cr = clamp(128 + ((11682 * (r - y) + 8192) >> 14u), 0, 255);
  let cb = clamp(128 + ((9241 * (b - y) + 8192) >> 14u), 0, 255);
  m[m[CUR] + i] = colorPlane(input, 0) | (cr << 8u) | (cb << 16u);
}
fn nativeX(x: i32) -> i32 { return x / m[W] * m[SRC_W] + (x % m[W]) * m[SRC_W] / m[W]; }
fn nativeY(y: i32) -> i32 { return y / m[H] * m[SRC_H] + (y % m[H]) * m[SRC_H] / m[H]; }
fn isDue(lo: i32, hi: i32, durationLo: i32, durationHi: i32) -> bool {
  let delta = minusWide(vec2u(u32(m[PTS_LO]), u32(m[PTS_HI])), vec2u(u32(lo), u32(hi)));
  return delta.y > u32(durationHi) || (delta.y == u32(durationHi) && delta.x >= u32(durationLo));
}
