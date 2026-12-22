export const MODEL_LIMIT = 1_000_000_000;
export function checkBytes(previous: number, additional: number, limit = MODEL_LIMIT) {
  const total = previous + additional;
  if (
    !Number.isSafeInteger(previous) ||
    previous < 0 ||
    !Number.isSafeInteger(additional) ||
    additional < 0 ||
    !Number.isSafeInteger(total) ||
    total >= limit
  )
    throw new Error(
      limit === MODEL_LIMIT ? '自定义模型主文件与外置权重合计必须小于 1 GB' : '模型大小无效',
    );
  return total;
}
export function safePart(path: string) {
  const parts = path.split('/');
  if (!path || parts.some((p) => !p || p === '.' || p === '..' || /[\\:\u0000-\u001f]/.test(p)))
    throw new Error('权重文件路径无效');
  return parts;
}

/** TFLite FlatBuffers start with a little-endian root table offset followed by the file identifier. */
export async function hasTfliteHeader(file: Blob) {
  if (file.size < 12) return false;
  const data = new DataView(await file.slice(0, 8).arrayBuffer());
  const root = data.getUint32(0, true);
  return (
    data.getUint32(4, false) === 0x54464c33 && root >= 8 && root % 4 === 0 && root + 4 <= file.size
  );
}
