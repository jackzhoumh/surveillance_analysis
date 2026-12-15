// Thin Emscripten C++ bridge for trimmed OpenCV (core + imgproc + video).
// Each analysis worker owns an isolated instance with preallocated buffers.
#include <emscripten.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <vector>
#include <opencv2/core.hpp>
#include <opencv2/imgproc.hpp>
#include <opencv2/video/background_segm.hpp>
#include <opencv2/video/tracking.hpp>

#define API EMSCRIPTEN_KEEPALIVE

namespace {

constexpr int kMaxEnhanceSide = 640;
constexpr int kMaxEnhancePixels = kMaxEnhanceSide * kMaxEnhanceSide;
constexpr int kMaxJitterSide = 320;
constexpr int kMaxJitterPixels = kMaxJitterSide * kMaxJitterSide;

struct MotionContext {
  int width = 0;
  int height = 0;
  int flow_width = 0;
  int flow_height = 0;
  int history = 50;
  double var_threshold = 25.0;
  double shadow_threshold = 0.55;

  cv::Ptr<cv::BackgroundSubtractorMOG2> mog2;
  cv::Mat rgba;
  cv::Mat rgb;
  cv::Mat fg_raw;
  cv::Mat fg_bin;
  cv::Mat fg_tmp;
  cv::Mat fg_out;
  cv::Mat dark_bin;
  cv::Mat dark_tmp;
  cv::Mat dark_out;
  cv::Mat kernel_open;
  cv::Mat kernel_close;

  cv::Mat prev_luma;
  cv::Mat cur_luma;
  cv::Mat prev_small;
  cv::Mat cur_small;
  cv::Mat flow;

  // Lazy low-light enhancement scratch buffers.
  std::vector<uint8_t> enhance_buf;
  cv::Ptr<cv::CLAHE> clahe;
  double clahe_clip = -1.0;

  // Lazy native-res small-ROI jitter/impact + outer-halo occlusion buffers.
  std::vector<uint8_t> jitter_prev_buf;
  std::vector<uint8_t> jitter_cur_buf;
  std::vector<uint8_t> jitter_ref_buf;
  cv::Mat hann;
  int hann_w = 0;
  int hann_h = 0;
  float jitter_out[16] = {0};
};

void ResetMog2(MotionContext* ctx) {
  ctx->mog2 = cv::createBackgroundSubtractorMOG2(ctx->history, ctx->var_threshold, true);
  ctx->mog2->setShadowValue(127);
  ctx->mog2->setShadowThreshold(ctx->shadow_threshold);
}

float ComputePatchZncc(const cv::Mat& a, const cv::Mat& b, int shift_x, int shift_y) {
  const int w = a.cols;
  const int h = a.rows;
  const int x0 = std::max(0, -shift_x);
  const int y0 = std::max(0, -shift_y);
  const int x1 = std::min(w, w - shift_x);
  const int y1 = std::min(h, h - shift_y);
  if (x1 <= x0 || y1 <= y0) return 0.0f;

  double sa = 0.0, sb = 0.0, saa = 0.0, sbb = 0.0, sab = 0.0, sad = 0.0;
  int n = 0;
  for (int y = y0; y < y1; ++y) {
    const uint8_t* pa = a.ptr<uint8_t>(y);
    const uint8_t* pb = b.ptr<uint8_t>(y + shift_y);
    for (int x = x0; x < x1; ++x) {
      const double va = pa[x];
      const double vb = pb[x + shift_x];
      sa += va;
      sb += vb;
      saa += va * va;
      sbb += vb * vb;
      sab += va * vb;
      sad += std::abs(va - vb);
      ++n;
    }
  }
  if (!n) return 1.0f;
  const double va = std::max(0.0, saa - (sa * sa) / n);
  const double vb = std::max(0.0, sbb - (sb * sb) / n);
  const double den = std::sqrt(va * vb);
  if (den < 1e-3) return (sad / n) < 5.0 ? 1.0f : 0.0f;
  const double cov = sab - (sa * sb) / n;
  return static_cast<float>(std::clamp(cov / den, -1.0, 1.0));
}

}  // namespace

extern "C" {

API MotionContext* cv_motion_create(int width, int height, int history, int var_thresh_x10,
                                    int shadow_thresh_x100) {
  if (width <= 0 || height <= 0 || width > 2048 || height > 2048) return nullptr;
  auto* ctx = new MotionContext();
  ctx->width = width;
  ctx->height = height;
  ctx->flow_width = std::max(1, width / 2);
  ctx->flow_height = std::max(1, height / 2);
  ctx->history = std::max(5, history);
  ctx->var_threshold = std::max(4.0, static_cast<double>(var_thresh_x10) / 10.0);
  ctx->shadow_threshold =
      std::clamp(static_cast<double>(shadow_thresh_x100) / 100.0, 0.1, 0.95);

  ctx->rgba.create(height, width, CV_8UC4);
  ctx->rgb.create(height, width, CV_8UC3);
  ctx->fg_raw.create(height, width, CV_8UC1);
  ctx->fg_bin.create(height, width, CV_8UC1);
  ctx->fg_tmp.create(height, width, CV_8UC1);
  ctx->fg_out.create(height, width, CV_8UC1);
  ctx->dark_bin.create(height, width, CV_8UC1);
  ctx->dark_tmp.create(height, width, CV_8UC1);
  ctx->dark_out.create(height, width, CV_8UC1);
  ctx->kernel_open = cv::getStructuringElement(cv::MORPH_ELLIPSE, cv::Size(3, 3));
  ctx->kernel_close = cv::getStructuringElement(cv::MORPH_ELLIPSE, cv::Size(5, 5));

  ctx->prev_luma.create(height, width, CV_8UC1);
  ctx->cur_luma.create(height, width, CV_8UC1);
  ctx->prev_small.create(ctx->flow_height, ctx->flow_width, CV_8UC1);
  ctx->cur_small.create(ctx->flow_height, ctx->flow_width, CV_8UC1);
  ctx->flow.create(ctx->flow_height, ctx->flow_width, CV_32FC2);
  ctx->flow.setTo(cv::Scalar(0.0f, 0.0f));

  ResetMog2(ctx);
  return ctx;
}

API void cv_motion_reset(MotionContext* ctx) {
  if (!ctx) return;
  ResetMog2(ctx);
}

API void cv_motion_destroy(MotionContext* ctx) { delete ctx; }

API uint8_t* cv_motion_rgba_ptr(MotionContext* ctx) { return ctx ? ctx->rgba.data : nullptr; }

API uint8_t* cv_motion_fg_ptr(MotionContext* ctx) { return ctx ? ctx->fg_out.data : nullptr; }

API uint8_t* cv_motion_dark_fg_ptr(MotionContext* ctx) {
  return ctx ? ctx->dark_out.data : nullptr;
}

API uint8_t* cv_motion_prev_luma_ptr(MotionContext* ctx) {
  return ctx ? ctx->prev_luma.data : nullptr;
}

API uint8_t* cv_motion_cur_luma_ptr(MotionContext* ctx) {
  return ctx ? ctx->cur_luma.data : nullptr;
}

API float* cv_motion_flow_ptr(MotionContext* ctx) {
  return ctx ? reinterpret_cast<float*>(ctx->flow.data) : nullptr;
}

API int cv_motion_flow_width(MotionContext* ctx) { return ctx ? ctx->flow_width : 0; }

API int cv_motion_flow_height(MotionContext* ctx) { return ctx ? ctx->flow_height : 0; }

API void cv_motion_warmup(MotionContext* ctx, int learning_rate_x1000) {
  if (!ctx) return;
  cv::cvtColor(ctx->rgba, ctx->rgb, cv::COLOR_RGBA2RGB);
  const double lr =
      learning_rate_x1000 < 0 ? -1.0 : static_cast<double>(learning_rate_x1000) / 1000.0;
  ctx->mog2->apply(ctx->rgb, ctx->fg_raw, lr);
}

API int cv_motion_apply(MotionContext* ctx, int learning_rate_x1000) {
  if (!ctx) return 0;
  cv::cvtColor(ctx->rgba, ctx->rgb, cv::COLOR_RGBA2RGB);
  const double lr =
      learning_rate_x1000 < 0 ? -1.0 : static_cast<double>(learning_rate_x1000) / 1000.0;
  ctx->mog2->apply(ctx->rgb, ctx->fg_raw, lr);

  // Dual-channel foreground extraction:
  // 1) fg_out: strict foreground (255) only.
  // 2) dark_out: dark solid moving bodies that MOG2 misclassified as shadow (127)
  //    because black vehicles/clothing have low saturation & darker luma than asphalt.
  const int n = ctx->width * ctx->height;
  const uint8_t* src = ctx->fg_raw.data;
  const uint8_t* rgba = ctx->rgba.data;
  uint8_t* bin = ctx->fg_bin.data;
  uint8_t* dbin = ctx->dark_bin.data;
  for (int i = 0; i < n; ++i) {
    const uint8_t v = src[i];
    bin[i] = v == 255 ? 255 : 0;
    if (v == 127) {
      const int j = i * 4;
      const int luma = (77 * rgba[j] + 150 * rgba[j + 1] + 29 * rgba[j + 2]) >> 8;
      dbin[i] = luma < 72 ? 255 : 0;
    } else {
      dbin[i] = 0;
    }
  }

  if (ctx->width >= 8 && ctx->height >= 8) {
    cv::morphologyEx(ctx->fg_bin, ctx->fg_tmp, cv::MORPH_OPEN, ctx->kernel_open);
    cv::morphologyEx(ctx->fg_tmp, ctx->fg_out, cv::MORPH_CLOSE, ctx->kernel_close);
    cv::morphologyEx(ctx->dark_bin, ctx->dark_tmp, cv::MORPH_OPEN, ctx->kernel_open);
    cv::morphologyEx(ctx->dark_tmp, ctx->dark_out, cv::MORPH_CLOSE, ctx->kernel_close);
  } else {
    std::memcpy(ctx->fg_out.data, ctx->fg_bin.data, static_cast<size_t>(n));
    std::memcpy(ctx->dark_out.data, ctx->dark_bin.data, static_cast<size_t>(n));
  }

  uint8_t* out = ctx->fg_out.data;
  uint8_t* dout = ctx->dark_out.data;
  int count = 0;
  for (int i = 0; i < n; ++i) {
    const uint8_t bit = out[i] ? 1 : 0;
    out[i] = bit;
    dout[i] = dout[i] ? 1 : 0;
    count += bit;
  }
  return count;
}

API int cv_motion_flow(MotionContext* ctx) {
  if (!ctx) return 0;
  if (ctx->flow_width < 8 || ctx->flow_height < 8) {
    ctx->flow.setTo(cv::Scalar(0.0f, 0.0f));
    return 0;
  }
  cv::resize(ctx->prev_luma, ctx->prev_small, cv::Size(ctx->flow_width, ctx->flow_height), 0, 0,
             cv::INTER_AREA);
  cv::resize(ctx->cur_luma, ctx->cur_small, cv::Size(ctx->flow_width, ctx->flow_height), 0, 0,
             cv::INTER_AREA);
  cv::calcOpticalFlowFarneback(ctx->prev_small, ctx->cur_small, ctx->flow, 0.5, 2, 11, 2, 5, 1.1,
                               0);
  return 1;
}

API uint8_t* cv_motion_enhance_ptr(MotionContext* ctx, int width, int height) {
  if (!ctx || width <= 0 || height <= 0 || width * height > kMaxEnhancePixels) return nullptr;
  const size_t need = static_cast<size_t>(width) * static_cast<size_t>(height) * 4;
  if (ctx->enhance_buf.size() < need) ctx->enhance_buf.resize(need);
  return ctx->enhance_buf.data();
}

API int cv_motion_enhance_rgba(MotionContext* ctx, int width, int height, int gamma_x100,
                               int clip_x10) {
  if (!ctx || width <= 0 || height <= 0 || width * height > kMaxEnhancePixels) return 0;
  const size_t need = static_cast<size_t>(width) * static_cast<size_t>(height) * 4;
  if (ctx->enhance_buf.size() < need) return 0;

  cv::Mat rgba(height, width, CV_8UC4, ctx->enhance_buf.data());
  cv::Mat rgb, ycrcb;
  cv::cvtColor(rgba, rgb, cv::COLOR_RGBA2RGB);
  cv::cvtColor(rgb, ycrcb, cv::COLOR_RGB2YCrCb);

  std::vector<cv::Mat> ch;
  cv::split(ycrcb, ch);

  const double gamma = std::clamp(static_cast<double>(gamma_x100) / 100.0, 0.8, 3.0);
  if (std::abs(gamma - 1.0) > 0.02) {
    cv::Mat lut(1, 256, CV_8U);
    uint8_t* p = lut.ptr<uint8_t>();
    const double inv_g = 1.0 / gamma;
    for (int i = 0; i < 256; ++i) {
      p[i] = static_cast<uint8_t>(std::clamp(std::round(std::pow(i / 255.0, inv_g) * 255.0),
                                             0.0, 255.0));
    }
    cv::LUT(ch[0], lut, ch[0]);
  }

  const double clip = std::clamp(static_cast<double>(clip_x10) / 10.0, 0.5, 6.0);
  if (width >= 16 && height >= 16) {
    if (!ctx->clahe || std::abs(ctx->clahe_clip - clip) > 0.05) {
      ctx->clahe = cv::createCLAHE(clip, cv::Size(8, 8));
      ctx->clahe_clip = clip;
    }
    cv::Mat enh_y;
    ctx->clahe->apply(ch[0], enh_y);
    ch[0] = enh_y;
  }

  cv::merge(ch, ycrcb);
  cv::cvtColor(ycrcb, rgb, cv::COLOR_YCrCb2RGB);
  cv::cvtColor(rgb, rgba, cv::COLOR_RGB2RGBA);
  return 1;
}

API uint8_t* cv_jitter_prev_ptr(MotionContext* ctx, int size) {
  if (!ctx || size <= 0 || size > kMaxJitterPixels) return nullptr;
  if (static_cast<int>(ctx->jitter_prev_buf.size()) < size) ctx->jitter_prev_buf.resize(size);
  return ctx->jitter_prev_buf.data();
}

API uint8_t* cv_jitter_cur_ptr(MotionContext* ctx, int size) {
  if (!ctx || size <= 0 || size > kMaxJitterPixels) return nullptr;
  if (static_cast<int>(ctx->jitter_cur_buf.size()) < size) ctx->jitter_cur_buf.resize(size);
  return ctx->jitter_cur_buf.data();
}

API uint8_t* cv_jitter_ref_ptr(MotionContext* ctx, int size) {
  if (!ctx || size <= 0 || size > kMaxJitterPixels) return nullptr;
  if (static_cast<int>(ctx->jitter_ref_buf.size()) < size) ctx->jitter_ref_buf.resize(size);
  return ctx->jitter_ref_buf.data();
}

API float* cv_jitter_out_ptr(MotionContext* ctx) { return ctx ? ctx->jitter_out : nullptr; }

API int cv_jitter_measure(MotionContext* ctx, int ctx_w, int ctx_h, int in_x, int in_y, int in_w,
                          int in_h, int diff_thresh) {
  if (!ctx || ctx_w < 8 || ctx_h < 8 || ctx_w * ctx_h > kMaxJitterPixels) return 0;
  if (in_x < 0 || in_y < 0 || in_w < 6 || in_h < 6 || in_x + in_w > ctx_w || in_y + in_h > ctx_h)
    return 0;
  const int total = ctx_w * ctx_h;
  if (static_cast<int>(ctx->jitter_prev_buf.size()) < total ||
      static_cast<int>(ctx->jitter_cur_buf.size()) < total ||
      static_cast<int>(ctx->jitter_ref_buf.size()) < total) {
    return 0;
  }

  cv::Mat prev_ctx(ctx_h, ctx_w, CV_8UC1, ctx->jitter_prev_buf.data());
  cv::Mat cur_ctx(ctx_h, ctx_w, CV_8UC1, ctx->jitter_cur_buf.data());
  cv::Mat ref_ctx(ctx_h, ctx_w, CV_8UC1, ctx->jitter_ref_buf.data());

  const cv::Rect inner_rect(in_x, in_y, in_w, in_h);
  cv::Mat prev_in = prev_ctx(inner_rect);
  cv::Mat cur_in = cur_ctx(inner_rect);
  cv::Mat ref_in = ref_ctx(inner_rect);

  // 1. Sub-pixel rigid shift via OpenCV FFT Phase Correlation with Hann window.
  if (ctx->hann_w != in_w || ctx->hann_h != in_h) {
    cv::createHanningWindow(ctx->hann, cv::Size(in_w, in_h), CV_32F);
    ctx->hann_w = in_w;
    ctx->hann_h = in_h;
  }
  cv::Mat prev_f, cur_f, ref_f;
  prev_in.convertTo(prev_f, CV_32F);
  cur_in.convertTo(cur_f, CV_32F);
  ref_in.convertTo(ref_f, CV_32F);

  double phase_resp = 0.0;
  const cv::Point2d pc = cv::phaseCorrelate(prev_f, cur_f, ctx->hann, &phase_resp);
  const float dx = static_cast<float>(pc.x);
  const float dy = static_cast<float>(pc.y);
  const float shift_px = std::hypot(dx, dy);

  double ref_resp = 0.0;
  const cv::Point2d rpc = cv::phaseCorrelate(ref_f, cur_f, ctx->hann, &ref_resp);
  const float ref_shift_px = static_cast<float>(std::hypot(rpc.x, rpc.y));

  // 2. Sparse corner tracking via OpenCV Shi-Tomasi (cornerMinEigenVal) + Pyramidal Lucas-Kanade.
  std::vector<cv::Point2f> pts_prev;
  {
    cv::Mat eig, dilated;
    cv::cornerMinEigenVal(prev_in, eig, 3, 3);
    double min_val = 0.0, max_val = 0.0;
    cv::minMaxLoc(eig, &min_val, &max_val);
    if (max_val > 1e-6) {
      cv::dilate(eig, dilated, cv::Mat());
      const float thresh = static_cast<float>(max_val * 0.03);
      struct Cand {
        float score;
        int x;
        int y;
      };
      std::vector<Cand> cands;
      for (int y = 2; y < in_h - 2; ++y) {
        const float* ep = eig.ptr<float>(y);
        const float* dp = dilated.ptr<float>(y);
        for (int x = 2; x < in_w - 2; ++x) {
          const float v = ep[x];
          if (v >= thresh && v == dp[x]) cands.push_back({v, x, y});
        }
      }
      std::sort(cands.begin(), cands.end(),
                [](const Cand& a, const Cand& b) { return a.score > b.score; });
      const float min_d2 = static_cast<float>(std::pow(std::max(3.0, std::min(in_w, in_h) / 10.0), 2));
      for (const auto& c : cands) {
        bool far = true;
        for (const auto& p : pts_prev) {
          const float dxp = p.x - c.x;
          const float dyp = p.y - c.y;
          if (dxp * dxp + dyp * dyp < min_d2) {
            far = false;
            break;
          }
        }
        if (far) {
          pts_prev.emplace_back(static_cast<float>(c.x), static_cast<float>(c.y));
          if (pts_prev.size() >= 32) break;
        }
      }
    }
  }
  float lk_shift_px = shift_px;
  float lk_p90_px = shift_px;
  float lk_inlier_ratio = static_cast<float>(std::clamp(phase_resp, 0.0, 1.0));
  if (pts_prev.size() >= 4) {
    std::vector<cv::Point2f> pts_cur, pts_back;
    std::vector<uint8_t> st_fwd, st_bwd;
    std::vector<float> err_fwd, err_bwd;
    const int win = std::clamp(((std::min(in_w, in_h) / 3) | 1), 7, 15);
    const cv::TermCriteria crit(cv::TermCriteria::EPS | cv::TermCriteria::COUNT, 12, 0.03);
    cv::calcOpticalFlowPyrLK(prev_in, cur_in, pts_prev, pts_cur, st_fwd, err_fwd,
                             cv::Size(win, win), 2, crit);
    cv::calcOpticalFlowPyrLK(cur_in, prev_in, pts_cur, pts_back, st_bwd, err_bwd,
                             cv::Size(win, win), 2, crit);
    std::vector<float> mags;
    mags.reserve(pts_prev.size());
    int good = 0;
    for (size_t i = 0; i < pts_prev.size(); ++i) {
      if (!st_fwd[i] || !st_bwd[i]) continue;
      const float fb = std::hypot(pts_prev[i].x - pts_back[i].x, pts_prev[i].y - pts_back[i].y);
      if (fb > 1.25f) continue;
      ++good;
      mags.push_back(std::hypot(pts_cur[i].x - pts_prev[i].x, pts_cur[i].y - pts_prev[i].y));
    }
    lk_inlier_ratio = static_cast<float>(good) / static_cast<float>(pts_prev.size());
    if (!mags.empty()) {
      std::sort(mags.begin(), mags.end());
      lk_shift_px = mags[mags.size() / 2];
      lk_p90_px = mags[std::min(mags.size() - 1, (mags.size() * 9) / 10)];
    } else {
      lk_shift_px = 0.0f;
      lk_p90_px = 0.0f;
    }
  }

  // 3. Reference ZNCC and shift-aligned ZNCC.
  const float ref_zncc = ComputePatchZncc(ref_in, cur_in, 0, 0);
  const int sx = std::clamp(static_cast<int>(std::lround(dx)), -in_w / 3, in_w / 3);
  const int sy = std::clamp(static_cast<int>(std::lround(dy)), -in_h / 3, in_h / 3);
  const float aligned_zncc = ComputePatchZncc(prev_in, cur_in, sx, sy);

  // 4. Outer guard ring (halo) + boundary-crossing connected-component occlusion check.
  double prev_in_sum = 0.0, cur_in_sum = 0.0, prev_halo_sum = 0.0, cur_halo_sum = 0.0;
  int in_cnt = 0, halo_cnt = 0;
  for (int y = 0; y < ctx_h; ++y) {
    const uint8_t* pp = prev_ctx.ptr<uint8_t>(y);
    const uint8_t* cp = cur_ctx.ptr<uint8_t>(y);
    const bool y_in = (y >= in_y && y < in_y + in_h);
    for (int x = 0; x < ctx_w; ++x) {
      if (y_in && x >= in_x && x < in_x + in_w) {
        prev_in_sum += pp[x];
        cur_in_sum += cp[x];
        ++in_cnt;
      } else {
        prev_halo_sum += pp[x];
        cur_halo_sum += cp[x];
        ++halo_cnt;
      }
    }
  }
  const double prev_ctx_mean = (prev_in_sum + prev_halo_sum) / std::max(1, in_cnt + halo_cnt);
  const double cur_ctx_mean = (cur_in_sum + cur_halo_sum) / std::max(1, in_cnt + halo_cnt);
  const float inner_luma_delta =
      static_cast<float>((cur_in_sum - prev_in_sum) / std::max(1, in_cnt));
  const float halo_luma_delta =
      halo_cnt > 0 ? static_cast<float>((cur_halo_sum - prev_halo_sum) / halo_cnt) : 0.0f;

  // Illumination-compensated difference mask for occlusion connectivity.
  const double global_shift = cur_ctx_mean - prev_ctx_mean;
  const int thr = std::clamp(diff_thresh, 6, 48);
  cv::Mat chg(ctx_h, ctx_w, CV_8UC1);
  for (int y = 0; y < ctx_h; ++y) {
    const uint8_t* pp = prev_ctx.ptr<uint8_t>(y);
    const uint8_t* cp = cur_ctx.ptr<uint8_t>(y);
    uint8_t* mp = chg.ptr<uint8_t>(y);
    for (int x = 0; x < ctx_w; ++x) {
      const double d = std::abs((static_cast<double>(cp[x]) - global_shift) - pp[x]);
      mp[x] = d >= thr ? 255 : 0;
    }
  }
  cv::Mat chg_clean;
  cv::morphologyEx(chg, chg_clean, cv::MORPH_OPEN, ctx->kernel_open);

  cv::Mat labels, stats, centroids;
  const int n_comp = cv::connectedComponentsWithStats(chg_clean, labels, stats, centroids, 8, CV_32S);
  std::vector<uint8_t> touches_halo(static_cast<size_t>(std::max(1, n_comp)), 0);
  int halo_active = 0;
  int inner_active = 0;
  for (int y = 0; y < ctx_h; ++y) {
    const int* lp = labels.ptr<int>(y);
    const bool y_in = (y >= in_y && y < in_y + in_h);
    for (int x = 0; x < ctx_w; ++x) {
      const int cid = lp[x];
      if (cid <= 0) continue;
      if (y_in && x >= in_x && x < in_x + in_w) {
        ++inner_active;
      } else {
        ++halo_active;
        touches_halo[static_cast<size_t>(cid)] = 1;
      }
    }
  }
  int connected_inner = 0;
  if (inner_active > 0) {
    for (int y = in_y; y < in_y + in_h; ++y) {
      const int* lp = labels.ptr<int>(y);
      for (int x = in_x; x < in_x + in_w; ++x) {
        const int cid = lp[x];
        if (cid > 0 && touches_halo[static_cast<size_t>(cid)]) ++connected_inner;
      }
    }
  }

  ctx->jitter_out[0] = dx;
  ctx->jitter_out[1] = dy;
  ctx->jitter_out[2] = shift_px;
  ctx->jitter_out[3] = static_cast<float>(std::clamp(phase_resp, 0.0, 1.0));
  ctx->jitter_out[4] = lk_shift_px;
  ctx->jitter_out[5] = lk_p90_px;
  ctx->jitter_out[6] = lk_inlier_ratio;
  ctx->jitter_out[7] = ref_shift_px;
  ctx->jitter_out[8] = ref_zncc;
  ctx->jitter_out[9] = aligned_zncc;
  ctx->jitter_out[10] = static_cast<float>(inner_active) / static_cast<float>(std::max(1, in_cnt));
  ctx->jitter_out[11] =
      halo_cnt > 0 ? static_cast<float>(halo_active) / static_cast<float>(halo_cnt) : 0.0f;
  ctx->jitter_out[12] =
      inner_active > 0 ? static_cast<float>(connected_inner) / static_cast<float>(inner_active) : 0.0f;
  ctx->jitter_out[13] = inner_luma_delta;
  ctx->jitter_out[14] = halo_luma_delta;
  ctx->jitter_out[15] = static_cast<float>(std::clamp(ref_resp, 0.0, 1.0));
  return 1;
}

}  // extern "C"
