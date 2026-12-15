// Browser-only FFmpeg I/O. Each dedicated worker owns one independent instance.
#include <emscripten.h>
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/imgutils.h>
#include <libavutil/mem.h>
#include <libswscale/swscale.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#define API EMSCRIPTEN_KEEPALIVE
#define UNKNOWN (-1.0)
static AVFormatContext *format;
static AVIOContext *io;
static AVCodecContext *decoder;
static AVPacket *packet;
static AVFrame *frame;
static struct SwsContext *rgb_scale, *gray_scale;
static uint8_t *pixels;
static unsigned int pixels_size;
static int video, audio, ended, draining, wrapped;
static int64_t origin, cursor;
static double time_hint;
static char error_text[256];

EM_JS(double, file_size, (), { return Module.file.size; });
EM_JS(int, read_file, (double at, uint8_t *dest, int count), {
  const file = Module.file;
  if (at >= file.size) return 0;
  const n = Math.min(count, file.size - at);
  if (!Module.chunk || at < Module.chunkStart || at + n > Module.chunkStart + Module.chunk.length) {
    Module.reader ??= new FileReaderSync();
    Module.chunkStart = at;
    Module.chunk = new Uint8Array(Module.reader.readAsArrayBuffer(
        file.slice(at, Math.min(file.size, at + Math.max(n, 1048576)))));
  }
  HEAPU8.set(Module.chunk.subarray(at - Module.chunkStart, at - Module.chunkStart + n), dest);
  return n;
});
static int read_packet(void *unused, uint8_t *dest, int count) {
  int n = read_file((double)cursor, dest, count);
  cursor += n;
  return n ? n : AVERROR_EOF;
}
static int64_t seek_file(void *unused, int64_t offset, int whence) {
  if (whence & AVSEEK_SIZE) return (int64_t)file_size();
  whence &= ~AVSEEK_FORCE;
  if (whence == SEEK_CUR) offset += cursor;
  if (whence == SEEK_END) offset += (int64_t)file_size();
  if (offset < 0 || offset > (int64_t)file_size()) return AVERROR(EINVAL);
  return cursor = offset;
}
static int fail(int code, const char *operation) {
  char detail[128];
  av_strerror(code, detail, sizeof(detail));
  snprintf(error_text, sizeof(error_text), "%s (%s)", operation, detail);
  return code;
}
API const char *media_error(void) { return error_text; }

API void media_close(void) {
  avcodec_free_context(&decoder);
  av_frame_free(&frame);
  av_packet_free(&packet);
  avformat_close_input(&format);
  if (io) av_freep(&io->buffer);
  avio_context_free(&io);
  sws_freeContext(rgb_scale); rgb_scale = NULL;
  sws_freeContext(gray_scale); gray_scale = NULL;
  av_freep(&pixels); pixels_size = 0;
  ended = draining = 0; cursor = 0; time_hint = 0;
  EM_ASM({ Module.chunk = null; });
}
API int media_open(int kind) {
  media_close();
  av_log_set_level(AV_LOG_ERROR);
  format = avformat_alloc_context();
  io = avio_alloc_context(av_malloc(65536), 65536, 0, NULL, read_packet, NULL, seek_file);
  if (!format || !io) return fail(AVERROR(ENOMEM), "I/O");
  format->pb = io;
  format->flags |= AVFMT_FLAG_CUSTOM_IO;
  format->probesize = 4 * 1024 * 1024;
  format->max_analyze_duration = 2000000;
  const char *name = kind == 1 ? "mpeg" : kind == 2 ? "mov" : kind == 3 ? "mpegts" : NULL;
  int ret = avformat_open_input(&format, NULL, name ? av_find_input_format(name) : NULL, NULL);
  if (ret < 0) return fail(ret, "open");
  ret = avformat_find_stream_info(format, NULL);
  if (ret < 0) return fail(ret, "stream");
  video = av_find_best_stream(format, AVMEDIA_TYPE_VIDEO, -1, -1, NULL, 0);
  if (video < 0) return fail(video, "video");
  audio = av_find_best_stream(format, AVMEDIA_TYPE_AUDIO, -1, -1, NULL, 0);
  AVStream *s = format->streams[video];
  origin = s->start_time == AV_NOPTS_VALUE ? 0 : s->start_time;
  wrapped = kind == 1 || kind == 3;
  packet = av_packet_alloc();
  frame = av_frame_alloc();
  return packet && frame ? 0 : fail(AVERROR(ENOMEM), "frame");
}
static double seconds(int64_t stamp) {
  if (stamp == AV_NOPTS_VALUE) return UNKNOWN;
  AVStream *s = format->streams[video];
  int64_t ticks = stamp - origin;
  if (wrapped) {
    double near = time_hint / av_q2d(s->time_base);
    ticks -= (int64_t)llround(((double)ticks-near) / 8589934592.) * INT64_C(8589934592);
  }
  return ticks * av_q2d(s->time_base);
}
API int media_width(void) { return format->streams[video]->codecpar->width; }
API int media_height(void) { return format->streams[video]->codecpar->height; }
API int media_profile(void) { return format->streams[video]->codecpar->profile; }
API int media_level(void) { return format->streams[video]->codecpar->level; }
API const char *media_codec(void) { return avcodec_get_name(format->streams[video]->codecpar->codec_id); }
API const char *media_audio(void) { return audio < 0 ? "" : avcodec_get_name(format->streams[audio]->codecpar->codec_id); }
API double media_audio_offset(void) {
  if (audio < 0 || format->streams[audio]->start_time == AV_NOPTS_VALUE) return NAN;
  return format->streams[audio]->start_time * av_q2d(format->streams[audio]->time_base)
         - origin * av_q2d(format->streams[video]->time_base);
}
API double media_origin(void) { return (double)origin; }
API double media_timebase(void) { return av_q2d(format->streams[video]->time_base); }
API double media_duration(void) {
  AVStream *s = format->streams[video];
  return s->duration == AV_NOPTS_VALUE ? 0 : s->duration * av_q2d(s->time_base);
}
API double media_fps(void) {
  AVRational r = av_guess_frame_rate(format, format->streams[video], NULL);
  return r.den ? av_q2d(r) : 0;
}
API uint8_t *media_extra(void) { return format->streams[video]->codecpar->extradata; }
API int media_extra_size(void) { return format->streams[video]->codecpar->extradata_size; }
API int media_packet(void) {
  int ret;
  for (;;) {
    av_packet_unref(packet);
    ret = av_read_frame(format, packet);
    if (ret < 0) {
      ended = 1;
      return ret == AVERROR_EOF ? 0 : fail(ret, "packet");
    }
    if (packet->stream_index == video) {
      double t = seconds(packet->pts);
      if (t >= 0) time_hint = t;
      return 1;
    }
  }
}
API double packet_time(void) { return seconds(packet->pts == AV_NOPTS_VALUE ? packet->dts : packet->pts); }
API double packet_duration(void) { return packet->duration * media_timebase(); }
API double packet_pos(void) { return (double)packet->pos; }
API int packet_key(void) { return !!(packet->flags & AV_PKT_FLAG_KEY); }
API uint8_t *packet_data(void) { return packet->data; }
API int packet_size(void) { return packet->size; }
API double media_position(void) { return (double)avio_tell(io); }
API int media_seek(double target, double byte_offset) {
  int ret;
  if (byte_offset >= 0 && wrapped) {
    ret = av_seek_frame(format, -1, (int64_t)byte_offset, AVSEEK_FLAG_BYTE);
    if (ret < 0 && avio_seek(io, (int64_t)byte_offset, SEEK_SET) >= 0) {
      avformat_flush(format); ret = 0;
    }
  } else {
    int64_t ts = origin + (int64_t)llround(target / media_timebase());
    ret = av_seek_frame(format, video, ts, AVSEEK_FLAG_BACKWARD);
  }
  if (ret < 0) return fail(ret, "seek");
  if (decoder) avcodec_flush_buffers(decoder);
  av_packet_unref(packet); av_frame_unref(frame);
  ended = draining = 0; time_hint = target;
  return 0;
}
API int media_soft(void) {
  if (decoder) return 0;
  AVStream *s = format->streams[video];
  const AVCodec *codec = avcodec_find_decoder(s->codecpar->codec_id);
  if (!codec) return fail(AVERROR_DECODER_NOT_FOUND, "decoder");
  decoder = avcodec_alloc_context3(codec);
  if (!decoder) return fail(AVERROR(ENOMEM), "decoder");
  int ret = avcodec_parameters_to_context(decoder, s->codecpar);
  if (ret >= 0) {
    decoder->pkt_timebase = s->time_base;
    decoder->thread_count = 1;
    ret = avcodec_open2(decoder, codec, NULL);
  }
  return ret < 0 ? fail(ret, "decoder") : 0;
}
API int media_frame(void) {
  av_frame_unref(frame);
  for (;;) {
    int ret = avcodec_receive_frame(decoder, frame);
    if (!ret) return 1;
    if (ret == AVERROR_EOF) return 0;
    if (ret != AVERROR(EAGAIN)) return fail(ret, "decode");
    if (!ended) {
      ret = media_packet();
      if (ret < 0) return ret;
    }
    if (ended && draining) return 0;
    if (ended) draining = 1;
    ret = avcodec_send_packet(decoder, ended ? NULL : packet);
    if (ret < 0 && ret != AVERROR_EOF) return fail(ret, "decode packet");
  }
}
API double frame_time(void) { return seconds(frame->best_effort_timestamp); }
API uint8_t *frame_pixels(int width, int height, int gray) {
  if (width < 1 || height < 1 || width > 8192 || height > 8192) return NULL;
  enum AVPixelFormat dst = gray ? AV_PIX_FMT_GRAY8 : AV_PIX_FMT_RGBA;
  struct SwsContext **scaler = gray ? &gray_scale : &rgb_scale;
  *scaler = sws_getCachedContext(*scaler, frame->width, frame->height, frame->format,
                                width, height, dst, SWS_FAST_BILINEAR, NULL, NULL, NULL);
  int stride[4] = {width * (gray ? 1 : 4), 0, 0, 0};
  av_fast_malloc(&pixels, &pixels_size, (size_t)stride[0] * height + 64);
  if (!*scaler || !pixels) return NULL;
  uint8_t *planes[4] = {pixels, NULL, NULL, NULL};
  if (sws_scale(*scaler, (const uint8_t *const *)frame->data, frame->linesize,
                0, frame->height, planes, stride) <= 0) return NULL;
  return pixels;
}
