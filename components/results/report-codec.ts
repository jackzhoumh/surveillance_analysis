/** Shared by the offline reader and the workbench. Never interpret a report as markup on import. */
export const MAX_IMPORT_BYTES = 100 * 1024 * 1024;
export const REPORT_MARKER = '<script id="event-data" type="application/octet-stream" data-codec="';
// Z85 with the three HTML delimiters (& < >) replaced by _ ~ |.
export const ALPHABET =
  '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-:+=^!/*?_()[]{}@%$#~|';
export type Encoding = 'b64' | 'b85';
export type ImageEntry = [string, number];

export function decode64(text: string) {
  if (text.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw Error('Base64');
  const bytes = new Uint8Array(
    (text.length / 4) * 3 - (text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0),
  );
  for (let i = 0; i < text.length; i += 65536) {
    const slice = atob(text.slice(i, i + 65536));
    const offset = (i / 4) * 3;
    for (let j = 0; j < slice.length; j++) bytes[offset + j] = slice.charCodeAt(j);
  }
  return bytes;
}

export function check85(text: string) {
  if (!text.length || text.length % 5 === 1 || /[^0-9a-zA-Z.:+=^!/*?_()[\]{}@%$#~|\-]/.test(text))
    throw Error('Base85');
}

export function imageMime(bytes: Uint8Array) {
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((x, i) => bytes[i] === x)) return 'image/png';
  if (
    String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' &&
    String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP'
  )
    return 'image/webp';
  return '';
}

/** The first line is the complete event document. The following bytes are unique images. */
export async function inflateReport(packed: Uint8Array<ArrayBufferLike>, size: number) {
  if (
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > MAX_IMPORT_BYTES ||
    packed.length > MAX_IMPORT_BYTES
  )
    throw Error('Report size / 报告超过 100 MiB 上限或长度无效');
  const stream = new Blob([packed as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let total = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > size) {
      await reader.cancel();
      throw Error('Invalid expanded size / 解压长度超限');
    }
    parts.push(value as Uint8Array<ArrayBuffer>);
  }
  if (total !== size) throw Error('Truncated / 报告已截断');
  const binary = new Blob(parts);
  let end = 0;
  for (const chunk of parts) {
    const lf = chunk.indexOf(10);
    if (lf >= 0) {
      end += lf;
      break;
    }
    end += chunk.length;
  }
  if (!end || end >= size) throw Error('Invalid report header / 报告头无效');
  const doc = JSON.parse(
    new TextDecoder('utf-8', {fatal: true}).decode(await binary.slice(0, end).arrayBuffer()),
  );
  if (
    doc?.schema !== 3 ||
    doc.htmlVersion !== 1 ||
    !Array.isArray(doc.images) ||
    !Array.isArray(doc.events) ||
    doc.images.length > doc.events.length
  )
    throw Error('Invalid report / 报告格式无效');
  let pos = end + 1;
  const images: Blob[] = [];
  const bytes = new Uint8Array(await binary.slice(pos).arrayBuffer());
  const first = pos;
  for (const [mime, length] of doc.images as ImageEntry[]) {
    if (
      !Number.isSafeInteger(length) ||
      length < 3 ||
      length > 1572864 ||
      pos + length > size ||
      !mime ||
      mime !== imageMime(bytes.subarray(pos - first, pos - first + length))
    )
      throw Error('Invalid thumbnail / 缩略图无效');
    images.push(binary.slice(pos, pos + length, mime));
    pos += length;
  }
  if (
    pos !== size ||
    doc.events.some(
      (e: {thumbnail?: number}) =>
        e.thumbnail != null &&
        (!Number.isInteger(e.thumbnail) || e.thumbnail < 0 || e.thumbnail >= images.length),
    )
  )
    throw Error('Invalid image index / 缩略图索引无效');
  return {doc, images};
}
