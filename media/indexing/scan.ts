import {openNative} from '../io/native';
import type {KeyPoint} from '../../components/contracts/types';
export async function scan(file: File, notify: (msg: object, transfer?: Transferable[]) => void) {
  const source = await openNative(file);
  const {m, info, check} = source;
  try {
    notify({type: 'metadata', info});
    const keys: KeyPoint[] = [];
    const times: number[] = [];
    let end = 0,
      last = performance.now();
    for (;;) {
      const ret = check(m._media_packet());
      if (!ret) break;
      const t = m._packet_time(),
        pos = m._packet_pos();
      if (t < -0.00001 || !Number.isFinite(t)) continue;
      times.push(t);
      if (m._packet_key() && pos >= 0) keys.push({time: t, pos});
      end = Math.max(end, t + (m._packet_duration() || 1 / (info.fps || 25)));
      if (times.length % 512 === 0 && performance.now() - last > 120) {
        notify({type: 'indexProgress', progress: Math.min(0.999, m._media_position() / file.size)});
        last = performance.now();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    if (!times.length || !keys.length) throw new Error('录像缺少有效视频帧或随机访问点');
    const packed = Float64Array.from(times).sort();
    keys.sort((a, b) => a.time - b.time);
    notify({type: 'indexed', keys, times: packed, duration: end}, [packed.buffer]);
  } finally {
    source.close();
  }
}
