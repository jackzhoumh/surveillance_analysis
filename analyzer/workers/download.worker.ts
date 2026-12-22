import {sha256} from '@noble/hashes/sha2.js';
import {bytesToHex} from '@noble/hashes/utils.js';
import {checkBytes, MODEL_LIMIT} from '../../components/model_store/limits';

const FAST_CRYPTO_LIMIT = 256 * 1024 * 1024;

async function hashBlobFast(blob: Blob): Promise<string> {
  if (globalThis.crypto?.subtle && blob.size > 0 && blob.size <= FAST_CRYPTO_LIMIT) {
    const buf = await blob.arrayBuffer();
    const raw = await crypto.subtle.digest('SHA-256', buf);
    return bytesToHex(new Uint8Array(raw));
  }
  const hash = sha256.create();
  const reader = blob.stream().getReader();
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      hash.update(value);
    }
  } finally {
    reader.releaseLock();
  }
  return bytesToHex(hash.digest());
}

function modelURL(source: string) {
  const url = new URL(source);
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  )
    throw Error('请输入 HTTPS 或本机模型地址');
  return url;
}
async function* download(
  source: string,
  expected: number | undefined,
  previous: number,
  limit: number,
  setTotal: (v: number) => void,
) {
  const url = modelURL(source);
  let offset = 0;
  do {
    const ranged = !!expected && expected > 32_000_000;
    const end = expected ? Math.min(expected, offset + 8 * 1024 * 1024) - 1 : 0;
    const response = await fetch(url, {
      mode: 'cors',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      headers: ranged ? {Range: 'bytes=' + offset + '-' + end} : undefined,
    });
    if (!response.ok || !response.body) throw Error('下载失败 · HTTP ' + response.status);
    const range = response.headers.get('Content-Range');
    if (offset && response.status !== 206) throw Error('服务器未能续传模型，请重试或选择本地模型');
    if (response.status === 206 && !ranged) throw Error('模型分段响应范围错误');
    if (response.status === 206 && range) {
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
      if (!m || Number(m[1]) !== offset || Number(m[2]) !== end || Number(m[3]) !== expected)
        throw Error('模型分段响应范围错误');
    }
    const length =
      expected ??
      (!response.headers.get('Content-Encoding')
        ? Number(response.headers.get('Content-Length'))
        : 0);
    if (length) {
      checkBytes(previous, length, limit);
      setTotal(length);
    }
    const reader = response.body.getReader(),
      start = offset;
    try {
      for (;;) {
        const {done, value} = await reader.read();
        if (done) break;
        offset += value.byteLength;
        if (expected && offset > expected) throw Error('推荐模型长度与清单不符');
        yield value;
      }
    } finally {
      reader.releaseLock();
    }
    if (start === offset) throw Error('模型传输未返回数据');
    // Some cross-origin hosts do not expose Content-Range to the browser.
    if (response.status === 206 && offset !== end + 1) throw Error('模型分段长度不符');
    if (!ranged) break;
  } while (expected && offset < expected);
}
self.onmessage = async ({data}) => {
  if (data?.type === 'hash') {
    const id = data.id;
    try {
      const file = data.file as Blob | undefined;
      if (!file || !file.size) throw Error('模型文件为空');
      const digest = await hashBlobFast(file);
      self.postMessage({type: 'hash-done', id, digest});
    } catch (e) {
      self.postMessage({type: 'hash-error', id, message: String((e as Error).message)});
    }
    return;
  }
  try {
    const limit = data.limit ?? MODEL_LIMIT,
      previous = data.previous ?? 0;
    let blob: Blob | undefined = data.file,
      total = blob?.size ?? data.expectedBytes ?? 0,
      loaded = 0,
      last = 0;
    if (total) checkBytes(previous, total, limit);
    let digest = '';
    if (blob && globalThis.crypto?.subtle && blob.size > 0 && blob.size <= FAST_CRYPTO_LIMIT) {
      checkBytes(previous, blob.size, limit);
      loaded = blob.size;
      digest = await hashBlobFast(blob);
    } else {
      const hash = sha256.create();
      function consume(bytes: Uint8Array) {
        checkBytes(previous + loaded, bytes.length, limit);
        loaded += bytes.length;
        hash.update(bytes);
        if (performance.now() - last > 90) {
          self.postMessage({type: 'progress', loaded, total});
          last = performance.now();
        }
      }
      if (blob) {
        const reader = blob.stream().getReader();
        try {
          for (;;) {
            const {done, value} = await reader.read();
            if (done) break;
            consume(value);
          }
        } finally {
          reader.releaseLock();
        }
      } else {
        const chunks = download(data.url, data.expectedBytes, previous, limit, (t) => {
          total = t;
        });
        const stream = new ReadableStream({
          async pull(controller) {
            try {
              const chunk = await chunks.next();
              if (chunk.done) controller.close();
              else {
                consume(chunk.value as Uint8Array);
                controller.enqueue(chunk.value);
              }
            } catch (e) {
              controller.error(e);
            }
          },
          cancel: async () => {
            await chunks.return(undefined);
          },
        });
        blob = await new Response(stream).blob();
      }
      digest = bytesToHex(hash.digest());
    }
    if (!loaded) throw Error('模型文件为空');
    if (data.expected && data.expected !== digest) throw Error('模型 SHA-256 与发布清单不符');
    if (data.expectedBytes && loaded !== data.expectedBytes) throw Error('推荐模型长度与清单不符');
    self.postMessage({type: 'complete', blob, digest});
  } catch (e) {
    const msg = String((e as Error).message);
    self.postMessage({
      type: 'error',
      message: /fetch|network|load failed/i.test(msg)
        ? '模型下载失败，请检查网络和来源的 CORS 权限，或改用本地文件。'
        : msg,
    });
  }
};
