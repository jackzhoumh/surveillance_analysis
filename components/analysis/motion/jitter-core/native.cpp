#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cstring>
extern "C" {
#include "_kiss_fft_guts.h"
}

using i32 = int32_t;
using u32 = uint32_t;
using std::clamp;
using std::max;
using std::min;
struct vec2i {
  i32 x, y;
};
struct vec2u {
  u32 x, y;
};
template <class T>
static T select(T a, T b, bool cond) {
  return cond ? b : a;
}
static u32 countLeadingZeros(u32 n) { return n ? __builtin_clz(n) : 32; }

struct Plan {
  int width, height;
  kiss_fft_cfg x[2], y[2];
};
static i32* m;
static i32* labels;
static Plan* plan;
static i32 labelLoad(i32 i) { return labels[i]; }
static void labelStore(i32 i, i32 v) { labels[i] = v; }
static i32 labelMin(i32 i, i32 v) {
  int p = labels[i];
  labels[i] = min(p, v);
  return p;
}
static void addTurn();
#include "shared.inc"
static void addTurn() { ++labels[2 * blockCount() + m[NFRAMES]]; }

static void transform(i32 index, bool col, bool inverse) {
  int w = plan->width, h = plan->height, len = col ? h : w, lines = col ? w : h;
  int image = index / lines + (inverse ? 1 : 0);
  int line = image * w * h + (col ? index % lines : (index % lines) * w),
      stride = col ? w : 1;
  auto* src =
      reinterpret_cast<kiss_fft_cpx*>(m + m[col ? FFT_TMP : FFT]) + line;
  auto* dst =
      reinterpret_cast<kiss_fft_cpx*>(m + m[col ? FFT : FFT_TMP]) + line;
  kiss_fft_cpx tmp[512];
  kiss_fft_stride(col ? plan->y[inverse] : plan->x[inverse], src, tmp, stride);
  for (int j = 0; j < len; j++) dst[j * stride] = tmp[j];
}
static void forwardRows(i32 i) { transform(i, false, false); }
static void forwardCols(i32 i) { transform(i, true, false); }
static void inverseRows(i32 i) { transform(i, false, true); }
static void inverseCols(i32 i) { transform(i, true, true); }

extern "C" {
Plan* create_plan(i32* words) {
  m = words;
  auto* p = static_cast<Plan*>(calloc(1, sizeof(Plan)));
  if (!p) return nullptr;
  p->width = m[FW];
  p->height = m[FH];
  for (int axis = 0; axis < 2; axis++) {
    int n = axis ? p->height : p->width;
    int* table = m + m[axis ? TWY : TWX];
    auto* configs = axis ? p->y : p->x;
    for (int inverse = 0; inverse <= 1; inverse++) {
      configs[inverse] = kiss_fft_alloc(n, inverse, nullptr, nullptr);
      if (!configs[inverse]) {
        for (int j = 0; j < 2; j++) {
          free(p->x[j]);
          free(p->y[j]);
        }
        free(p);
        return nullptr;
      }
      memcpy(table + n + 2 * n * inverse, configs[inverse]->twiddles,
             n * sizeof(kiss_fft_cpx));
    }
    for (int j = 0; j < n; j++) {
      int k = j, idx = 0, stride = 1;
      for (const int* f = configs[0]->factors;; f += 2) {
        idx += k / f[1] * stride;
        k %= f[1];
        stride *= f[0];
        if (f[1] == 1) break;
      }
      table[j] = idx;
    }
  }
  // OpenCV's separable square-root Hann window. Generate once in WASM for both
  // devices.
  for (int y = 0; y < m[IH]; y++)
    for (int x = 0; x < m[IW]; x++) {
      double wx = 0.5 - 0.5 * cos(6.2831853071795864769 * x / (m[IW] - 1));
      double wy = 0.5 - 0.5 * cos(6.2831853071795864769 * y / (m[IH] - 1));
      m[m[WINDOW] + y * m[IW] + x] = int(floor(32767 * sqrt(wx * wy) + 0.5));
    }
  return p;
}
void free_plan(Plan* p) {
  if (p) {
    for (int j = 0; j < 2; j++) {
      free(p->x[j]);
      free(p->y[j]);
    }
    free(p);
  }
}
void run_stage(Plan* p, i32* words, i32* label_words, i32 stage, i32 count) {
  plan = p;
  m = words;
  labels = label_words;
  switch (stage) {
#include "dispatch.inc"
  }
}
}
