fn complexAt(pos: i32) -> vec2i { return vec2i(m[pos], m[pos + 1]); }
fn putComplex(pos: i32, v: vec2i) {
  m[pos] = v.x;
  m[pos + 1] = v.y;
}
fn qMultiply(a: vec2i, b: vec2i) -> vec2i {
  return vec2i(q31Round(minusWide(signedProduct(a.x, b.x), signedProduct(a.y, b.y))),
               q31Round(plusWide(signedProduct(a.x, b.y), signedProduct(a.y, b.x))));
}
fn kissDivide(a: vec2i, radix: i32) -> vec2i {
  let k = 2147483647 / radix;
  return vec2i(q31Round(signedProduct(a.x, k)), q31Round(signedProduct(a.y, k)));
}
// One workgroup owns each transform line. Every butterfly reads the same inputs
// and uses the same rounding as the scalar KissFFT plan. Barriers separate stages.
var<workgroup> cachedLine: u32;
var<workgroup> lineValues: array<vec2i, 512>;
fn transformLine(index: i32, lane: i32, vertical: bool, inverse: bool) {
  if (lane == 0) {
    cachedLine = u32(m[REUSE_SAMPLE]);
  }
  if (workgroupUniformLoad(&cachedLine) != 0u) {
    return;
  }
  let w = m[FW];
  let h = m[FH];
  let len = select(w, h, vertical);
  let lines = select(h, w, vertical);
  let image = index / lines + select(0, 1, inverse);
  let stride = select(1, w, vertical);
  let line = image * w * h + select((index % lines) * w, index % lines, vertical);
  let src = select(m[FFT], m[FFT_TMP], vertical) + 2 * line;
  let dst = select(m[FFT_TMP], m[FFT], vertical) + 2 * line;
  let table = select(m[TWX], m[TWY], vertical);
  let tw = table + len + select(0, 2 * len, inverse);
  for (var j = lane; j < len; j += 64) {
    lineValues[j] = complexAt(src + 2 * m[table + j] * stride);
  }
  workgroupBarrier();
  var part = 1;
  var radix = select(4, 2, ((31u - countLeadingZeros(u32(len))) % 2u) == 1u);
  for (var stage = 0; stage < 5; stage++) {
    let span = part * radix;
    if (part < len) {
      let step = len / span;
      for (var k = lane; k < len / radix; k += 64) {
        let j = k % part;
        let o = (k / part) * span + j;
        let a = kissDivide(lineValues[o], radix);
        let b = qMultiply(kissDivide(lineValues[o + part], radix), complexAt(tw + 2 * j * step));
        if (radix == 2) {
          lineValues[o] = a + b;
          lineValues[o + part] = a - b;
        } else {
          let c = qMultiply(kissDivide(lineValues[o + 2 * part], 4), complexAt(tw + 4 * j * step));
          let e = qMultiply(kissDivide(lineValues[o + 3 * part], 4), complexAt(tw + 6 * j * step));
          let even = a + c;
          let odd = b + e;
          let mid = a - c;
          let dif = b - e;
          let rot = select(vec2i(dif.y, -dif.x), vec2i(-dif.y, dif.x), inverse);
          lineValues[o] = even + odd;
          lineValues[o + 2 * part] = even - odd;
          lineValues[o + part] = mid + rot;
          lineValues[o + 3 * part] = mid - rot;
        }
      }
    }
    workgroupBarrier();
    part = span;
    radix = 4;
  }
  for (var j = lane; j < len; j += 64) {
    putComplex(dst + 2 * j * stride, lineValues[j]);
  }
}
