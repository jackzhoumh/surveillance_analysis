import xz from 'xz-decompress';
import {decryptPart, type Asset} from './envelope.ts';

/** Authenticate first, then enforce the signed output size while expanding. */
export async function expandAsset(asset: Asset): Promise<Blob> {
  const blob = new Blob([await decryptPart(asset)]);
  const stream =
    asset.codec === 'gzip'
      ? blob.stream().pipeThrough(new DecompressionStream('gzip'))
      : new xz.XzReadableStream(blob.stream());
  const reader = stream.getReader(),
    chunks: BlobPart[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > asset.bytes) {
        await reader.cancel();
        throw Error('解压大小与发布目录不符');
      }
      chunks.push(value as Uint8Array<ArrayBuffer>);
    }
    if (bytes !== asset.bytes) throw Error('发布资源被截断');
    return new Blob(chunks);
  } finally {
    reader.releaseLock();
  }
}
