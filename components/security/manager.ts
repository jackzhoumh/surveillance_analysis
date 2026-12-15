import {
  asset,
  decryptPart,
  newEnvelope,
  openKey,
  sealPart,
  validated,
  type Envelope,
} from './envelope.ts';
import {anchorSource, digest512, sealDocument, templateOf, type Host} from './document.ts';
export type ReleaseManager = ReturnType<typeof passwordManager>;
interface WritableHandle {
  getFile(): Promise<File>;
  createWritable(options?: any): Promise<FileSystemWritableFileStream>;
}
export function passwordManager(
  initial: Envelope,
  masked: string,
  anchor: string,
  host: Host,
  csp: string,
) {
  let current = initial,
    originalDigest: Promise<string> | undefined,
    busy = false;
  const template = templateOf(masked);
  function sourceDigest() {
    return (originalDigest ??= digest512(anchorSource(template(JSON.stringify(current)), anchor)));
  }
  async function verifyTarget(handle: WritableHandle, expected: string) {
    if ((await digest512(await (await handle.getFile()).arrayBuffer())) !== expected)
      throw Error('所选文件与当前打开的发布版本不一致，原文件已保留');
  }
  return {
    get locked() {
      return current.locked;
    },
    async save(
      oldPassword: string,
      newPassword: string,
      handle: WritableHandle | undefined,
      signal: AbortSignal,
      update: (s: string) => void,
    ) {
      if (busy) throw Error('正在保存启动密码');
      busy = true;
      try {
        const before = handle ? await sourceDigest() : undefined;
        if (handle) await verifyTarget(handle, before!);
        update('正在验证当前启动密码');
        const oldKey = await openKey(current, oldPassword);
        signal.throwIfAborted();
        const {header, key} = await newEnvelope(newPassword,current.version);
        for (const p of current.parts) {
          signal.throwIfAborted();
          update('正在重新加密 ' + (header.parts.length + 1) + ' / ' + current.parts.length);
          const clear = await decryptPart(asset(current, p, oldKey));
          try {
            await sealPart(header, key, {name: p.name, bytes: p.bytes, codec: p.codec}, clear);
          } finally {
            clear.fill(0);
          }
        }
        // Open the generated credentials and authenticate every output before an existing file is touched.
        const checkKey = await openKey(validated(header), newPassword);
        for (const part of header.parts) {
          signal.throwIfAborted();
          (await decryptPart(asset(header, part, checkKey))).fill(0);
        }
        update('正在复核完整 HTML');
        const dom = template(JSON.stringify(header));
        const html = await sealDocument(dom, host, csp);
        const blob = new Blob([html], {type: 'text/html;charset=utf-8'}),
          sha512 = await digest512(html);
        signal.throwIfAborted();
        if (handle) {
          await verifyTarget(handle, before!);
          const stream = await handle.createWritable({keepExistingData: false, mode: 'exclusive'});
          try {
            await stream.write(blob);
            signal.throwIfAborted();
            await verifyTarget(handle, before!);
            signal.throwIfAborted();
            await stream.close();
          } catch (e) {
            await stream.abort().catch(() => {});
            throw e;
          }
          current = header;
          anchor = html.match(/<meta name="release-sha512" content="([^"]+)">/)![1];
          originalDigest = Promise.resolve(sha512);
        }
        return {blob, sha512};
      } finally {
        busy = false;
      }
    },
  };
}
