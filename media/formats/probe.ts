import type {Container} from '../../components/contracts/types';
export class UnrecognizedMedia extends Error {}

export async function probe(
  file: File,
): Promise<{kind: number; container: Container; offset: number}> {
  const data = new Uint8Array(await file.slice(0, 1024 * 1024).arrayBuffer());
  if (data.length < 16) throw new UnrecognizedMedia('文件过短，缺少有效媒体头');
  const signature = String.fromCharCode(...data.subarray(4, 8));
  if (['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip', 'styp'].includes(signature))
    return {kind: 2, container: 'MP4/MOV', offset: 0};
  for (const size of [188, 192, 204])
    for (const offset of [0, 4]) {
      if (data[offset] === 0x47 && data[offset + size] === 0x47 && data[offset + size * 2] === 0x47)
        return {kind: 3, container: 'MPEG-TS', offset: 0};
    }
  for (let i = 0; i + 16 < data.length; i++) {
    if (data[i] || data[i + 1] || data[i + 2] !== 1 || data[i + 3] !== 0xba) continue;
    if ((data[i + 4] & 0xc0) !== 0x40 && (data[i + 4] & 0xf0) !== 0x20) continue;
    for (let j = i + 12; j + 5 < Math.min(data.length, i + 8192); j++) {
      if (!data[j] && !data[j + 1] && data[j + 2] === 1 && data[j + 3] >= 0xbb)
        return {kind: 1, container: 'MPEG-PS', offset: i};
    }
  }
  throw new UnrecognizedMedia('无法识别封装。请选择 MPEG-PS、MP4/MOV 或 MPEG-TS 录像');
}
