import createModule from '../decoders/native/codec.mjs';
import {heap, unpack} from '../../base/assets';
let compiled: Promise<WebAssembly.Module> | undefined;
import {fileWallTime} from '../../base/time';
import {probe} from '../formats/probe';
import type {MediaInfo} from '../../components/contracts/types';

export async function openNative(file: File, known?: MediaInfo) {
  const format = known ?? (await probe(file));
  const wasm = await (compiled ??= unpack('codec').then((b) =>
    WebAssembly.compileStreaming(new Response(b, {headers: {'Content-Type': 'application/wasm'}})),
  ));
  const m = await createModule({
    locateFile: () => 'embedded-codec',
    wasmMemory: heap((globalThis as any).__deskCodecHeap, 16),
    instantiateWasm(
      imports: WebAssembly.Imports,
      ready: (i: WebAssembly.Instance, m: WebAssembly.Module) => void,
    ) {
      const instance = new WebAssembly.Instance(wasm, imports);
      ready(instance, wasm);
      return instance.exports;
    },
  });
  m.file = file;
  const check = (result: number) => {
    if (result < 0) throw new Error(m.UTF8ToString(m._media_error()) || '媒体解码失败');
    return result;
  };
  try {
    check(m._media_open(format.kind));
  } catch (error) {
    m._media_close();
    throw error;
  }
  const offset = m._media_audio_offset();
  const info: MediaInfo = known ?? {
    ...format,
    codec: m.UTF8ToString(m._media_codec()),
    audio: m.UTF8ToString(m._media_audio()),
    profile: m._media_profile(),
    level: m._media_level(),
    width: m._media_width(),
    height: m._media_height(),
    duration: m._media_duration(),
    fps: m._media_fps(),
    audioOffset: Number.isFinite(offset) ? offset : null,
    origin: m._media_origin(),
    timeBase: m._media_timebase(),
    wall: fileWallTime(file.name),
  };
  if (!info.width || !info.height || info.width * info.height > 33554432) {
    m._media_close();
    throw new Error('视频尺寸缺失或超过解码容量');
  }
  return {
    m,
    info,
    check,
    close() {
      m._media_close();
      m.file = null;
    },
  };
}
export type NativeMedia = Awaited<ReturnType<typeof openNative>>;
