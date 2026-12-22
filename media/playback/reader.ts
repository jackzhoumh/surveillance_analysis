import {lastAt} from '../../base/time';
import type {
  DecodeMode,
  DeviceDomain,
  KeyPoint,
  MediaInfo,
  RuntimeTransition,
} from '../../components/contracts/types';
import {
  buildRuntimeTransition,
  roundMs,
  sanitizeLogText,
} from '../../components/logging/warnings.ts';
import {openNative, type NativeMedia} from '../io/native';
declare const __LOCAL_LIBMEDIA__: boolean;
type PacketInput = Awaited<ReturnType<typeof import('../formats/libmedia').openPackets>>;
export interface Picture {
  time: number;
  readonly frame?: VideoFrame;
  readGray?(): Uint8Array;
  /** A borrowed view expires on the next pixel conversion or decode. */
  readRgba?(width: number, height: number, copy?: boolean): Uint8ClampedArray | null;
  draw(ctx: OffscreenCanvasRenderingContext2D, width: number, height: number): void;
  close(): void;
}
export class FrameReader {
  private native!: NativeMedia;
  private packets?: PacketInput;
  private decoder?: VideoDecoder;
  private config?: VideoDecoderConfig;
  private queue: VideoFrame[] = [];
  private decoderError?: Error;
  private exhausted = false;
  private needsKey = true;
  private current = -Infinity;
  queuePeak = 0;
  openDurationMs = 0;
  private lastKey = -1;
  private transitions: RuntimeTransition[] = [];
  path = 'FFmpeg WASM';
  private constructor(
    readonly info: MediaInfo,
    private keys: KeyPoint[],
  ) {}
  consumeTransitions(): RuntimeTransition[] | undefined {
    if (!this.transitions.length) return undefined;
    return this.transitions.splice(0, this.transitions.length);
  }
  static async open(
    file: File,
    info: MediaInfo,
    keys: KeyPoint[],
    mode: DecodeMode,
    options?: {deviceDomain?: DeviceDomain},
  ) {
    const openStart = performance.now();
    const self = new FrameReader(info, keys);
    self.native = await openNative(file, info);
    try {
      let webcodecsAttempted = false;
      try {
        if (mode === 'auto' && info.codec === 'h264') {
          webcodecsAttempted = true;
          if (typeof VideoDecoder !== 'undefined') {
            const m = self.native.m,
              ptr = m._media_extra(),
              n = m._media_extra_size();
            const extra = m.HEAPU8.slice(ptr, ptr + n) as Uint8Array<ArrayBuffer>;
            let profile = m._media_profile() & 255,
              constraint = 0,
              level = m._media_level();
            if (extra[0] === 1) [profile, constraint, level] = extra.subarray(1, 4);
            else
              for (let i = 0; i + 4 < extra.length; i++)
                if (extra[i] === 1 && (extra[i + 1] & 31) === 7) {
                  [profile, constraint, level] = extra.subarray(i + 2, i + 5);
                  break;
                }
            const hex = (v: number) => v.toString(16).padStart(2, '0');
            const config: VideoDecoderConfig = {
              codec: 'avc1.' + [profile, constraint, level].map(hex).join(''),
              codedWidth: info.width,
              codedHeight: info.height,
              optimizeForLatency: true,
            };
            if (extra[0] === 1) config.description = extra;
            const preferred: VideoDecoderConfig = {
              ...config,
              hardwareAcceleration:
                options?.deviceDomain === 'cpu' ? 'prefer-software' : 'prefer-hardware',
            };
            if ((await VideoDecoder.isConfigSupported(preferred)).supported)
              config.hardwareAcceleration = preferred.hardwareAcceleration;
            if ((await VideoDecoder.isConfigSupported(config)).supported) {
              self.config = config;
              if (__LOCAL_LIBMEDIA__) {
                const tDemux = performance.now();
                try {
                  Object.assign(globalThis, {
                    CHEAP_DISABLE_THREAD: true,
                    ...((globalThis as any).__deskCodecHeap ? {CHEAP_HEAP_MAXIMUM: 512} : {}),
                  });
                  const {openPackets} = await import('../formats/libmedia');
                  self.packets = await openPackets(file, info);
                } catch (e) {
                  /* The FFmpeg demuxer covers vendor variations. */
                  self.transitions.push(
                    buildRuntimeTransition({
                      domain: 'decoder',
                      kind: 'runtime_switch',
                      phase: 'init',
                      fromRuntime: 'libmedia / WebCodecs',
                      toRuntime: 'FFmpeg / WebCodecs',
                      reasonCode: 'libmedia_demux_fallback',
                      reasonDetail: sanitizeLogText(e),
                      durationMs: performance.now() - tDemux,
                    }),
                  );
                }
              }
              self.resetDecoder();
              self.path = (self.packets ? 'libmedia' : 'FFmpeg') + ' / WebCodecs';
            } else {
              self.transitions.push(
                buildRuntimeTransition({
                  domain: 'decoder',
                  kind: 'decoder_fallback',
                  phase: 'init',
                  fromRuntime: 'WebCodecs',
                  toRuntime: 'FFmpeg WASM',
                  fromDevice: 'gpu',
                  toDevice: 'cpu',
                  reasonCode: 'webcodecs_unsupported',
                  durationMs: performance.now() - openStart,
                }),
              );
            }
          } else {
            self.transitions.push(
              buildRuntimeTransition({
                domain: 'decoder',
                kind: 'decoder_fallback',
                phase: 'init',
                fromRuntime: 'WebCodecs',
                toRuntime: 'FFmpeg WASM',
                fromDevice: 'gpu',
                toDevice: 'cpu',
                reasonCode: 'webcodecs_unsupported',
                durationMs: performance.now() - openStart,
              }),
            );
          }
        }
      } catch (err) {
        self.fallback();
        if (webcodecsAttempted) {
          self.transitions.push(
            buildRuntimeTransition({
              domain: 'decoder',
              kind: 'decoder_fallback',
              phase: 'init',
              fromRuntime: 'WebCodecs',
              toRuntime: 'FFmpeg WASM',
              fromDevice: 'gpu',
              toDevice: 'cpu',
              reasonCode: 'webcodecs_init_fallback',
              reasonDetail: sanitizeLogText(err),
              durationMs: performance.now() - openStart,
            }),
          );
        }
      }
      if (!self.decoder) self.native.check(self.native.m._media_soft());
      self.openDurationMs = roundMs(performance.now() - openStart);
      return self;
    } catch (error) {
      self.close();
      throw error;
    }
  }
  get decodeContract():
    'ffmpeg-wasm' | 'webcodecs-hardware-preferred' | 'webcodecs-browser-selected' {
    if (!this.decoder) return 'ffmpeg-wasm';
    return this.config?.hardwareAcceleration === 'prefer-hardware'
      ? 'webcodecs-hardware-preferred'
      : 'webcodecs-browser-selected';
  }
  get keyframes() {
    return this.keys;
  }
  get heapBytes() {
    return this.native?.m?.HEAPU8?.byteLength ?? 0;
  }
  updateKeys(keys: KeyPoint[]) {
    this.keys = keys;
  }
  private resetDecoder() {
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.queue.splice(0).forEach((f) => f.close());
    this.decoderError = undefined;
    this.decoder = new VideoDecoder({
      output: (f) => {
        this.queue.push(f);
        this.queuePeak = Math.max(this.queuePeak, this.queue.length);
      },
      error: (e) => {
        this.decoderError = e;
      },
    });
    this.decoder.configure(this.config!);
    this.needsKey = true;
    this.exhausted = false;
  }
  private fallback() {
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = undefined;
    this.queue.splice(0).forEach((f) => f.close());
    this.packets?.close();
    this.packets = undefined;
    this.native.check(this.native.m._media_soft());
    this.path = 'FFmpeg WASM';
  }
  async seek(target: number) {
    const keyIndex = lastAt(this.keys, target, (k) => k.time);
    const key = keyIndex < 0 ? null : this.keys[keyIndex];

    const pos = key?.pos ?? (target < 0.001 && this.info.kind === 1 ? this.info.offset : -1);
    const at = key?.time ?? target;
    if (this.decoder) this.resetDecoder();
    if (this.packets) {
      const tSeek = performance.now();
      try {
        await this.packets.seek(key ?? {time: at, pos: Math.max(this.info.offset, pos)});
      } catch (e) {
        this.packets.close();
        this.packets = undefined;
        this.path = 'FFmpeg / WebCodecs';
        this.transitions.push(
          buildRuntimeTransition({
            domain: 'decoder',
            kind: 'runtime_switch',
            phase: 'runtime',
            fromRuntime: 'libmedia / WebCodecs',
            toRuntime: 'FFmpeg / WebCodecs',
            reasonCode: 'libmedia_seek_fallback',
            reasonDetail: sanitizeLogText(e),
            durationMs: performance.now() - tSeek,
          }),
        );
      }
    }
    if (!this.packets) this.native.check(this.native.m._media_seek(at, pos));
    this.lastKey = keyIndex;
    this.current = -Infinity;
    this.exhausted = false;
    this.needsKey = true;
  }
  private async packet() {
    if (this.packets) {
      const p = await this.packets.next();
      if (!p) return null;
      let t = p.raw - this.info.origin * this.info.timeBase;
      if (this.info.kind !== 2) {
        const wrap = 8589934592 * this.info.timeBase;
        t -= Math.round((t - (Number.isFinite(this.current) ? this.current : 0)) / wrap) * wrap;
      }
      return {time: t, key: p.key, data: p.data};
    }
    const {m, check} = this.native;
    if (!check(m._media_packet())) return null;
    const start = m._packet_data();
    return {
      time: m._packet_time(),
      key: !!m._packet_key(),
      data: m.HEAPU8.subarray(start, start + m._packet_size()),
    };
  }
  private async next(): Promise<Picture | null> {
    if (!this.decoder) {
      const {m, check} = this.native;
      if (!check(m._media_frame())) return null;
      this.queuePeak = Math.max(this.queuePeak, 1);
      return {
        time: m._frame_time(),
        close() {},
        readGray: () => {
          const {width, height} = this.info;
          const ptr = m._frame_pixels(width, height, 1);
          if (!ptr) throw Error('FFmpeg gray plane allocation failed');
          return m.HEAPU8.subarray(ptr, ptr + width * height);
        },
        readRgba: (w, h, copy = true) => {
          const ptr = m._frame_pixels(w, h, 0);
          if (!ptr) return null;
          const view = new Uint8ClampedArray(m.HEAPU8.buffer, ptr, w * h * 4);
          return copy ? view.slice() : view;
        },
        draw: (ctx, w, h) => {
          const ptr = m._frame_pixels(w, h, 0);
          if (!ptr) throw new Error('帧渲染内存不足');
          const rgba = new Uint8ClampedArray(m.HEAPU8.buffer, ptr, w * h * 4);
          ctx.putImageData(new ImageData(rgba, w, h), 0, 0);
        },
      };
    }
    let fed = 0;
    const deadline = performance.now() + 5000;
    while (!this.queue.length && !this.exhausted) {
      if (performance.now() > deadline) throw new Error('平台解码器长时间未输出画面');
      if (this.decoderError) throw this.decoderError;
      if (this.decoder.decodeQueueSize >= 8) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        continue;
      }
      const p = await this.packet();
      if (!p) {
        await this.decoder.flush();
        this.exhausted = true;
        break;
      }
      if (this.needsKey && !p.key) continue;
      this.needsKey = false;
      this.decoder.decode(
        new EncodedVideoChunk({
          type: p.key ? 'key' : 'delta',
          timestamp: Math.round(p.time * 1e6),
          data: p.data,
        }),
      );
      this.queuePeak = Math.max(this.queuePeak, this.decoder.decodeQueueSize);
      if (++fed >= 8) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        fed = 0;
      }
    }
    if (this.decoderError) throw this.decoderError;
    const f = this.queue.shift();
    if (!f) return null;
    return {
      time: f.timestamp / 1e6,
      frame: f,
      draw: (ctx, w, h) => ctx.drawImage(f, 0, 0, w, h),
      close: () => f.close(),
    };
  }
  async at(target: number, forceSeek = false, obsolete = () => false): Promise<Picture | null> {
    const i = lastAt(this.keys, target, (k) => k.time);
    if (
      forceSeek ||
      !Number.isFinite(this.current) ||
      target + 0.00001 < this.current ||
      (i > this.lastKey && this.keys[i]?.time > this.current + 0.3)
    )
      await this.seek(target);
    let count = 0;
    try {
      while (!obsolete()) {
        const pic = await this.next();
        if (!pic) return null;
        this.current = pic.time;
        if (pic.time >= target - 0.00002) {
          this.lastKey = i;
          return pic;
        }
        pic.close();
        if (++count % 12 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
      }
      return null;
    } catch (e) {
      if (!this.decoder) throw e;
      const tFall = performance.now();
      const prevPath = this.path;
      this.fallback();
      await this.seek(target);
      this.transitions.push(
        buildRuntimeTransition({
          domain: 'decoder',
          kind: 'decoder_fallback',
          phase: 'runtime',
          fromRuntime: prevPath,
          toRuntime: this.path,
          fromDevice: 'gpu',
          toDevice: 'cpu',
          reasonCode: 'webcodecs_decode_error',
          reasonDetail: sanitizeLogText(e),
          durationMs: performance.now() - tFall,
        }),
      );
      return this.at(target, false, obsolete);
    }
  }
  close() {
    if (this.decoder?.state !== 'closed') this.decoder?.close();
    this.queue.splice(0).forEach((f) => f.close());
    this.packets?.close();
    this.native.close();
  }
}
