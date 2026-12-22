import {safePart} from './limits.ts';
export async function directoryFile(
  root: FileSystemDirectoryHandle,
  path: string,
): Promise<File | undefined> {
  try {
    const parts = safePart(path);
    let parent = root;
    for (const sub of parts.slice(0, -1)) parent = await parent.getDirectoryHandle(sub);
    return await (await parent.getFileHandle(parts.at(-1)!)).getFile();
  } catch (e) {
    if ((e as Error).name === 'NotFoundError') return;
    throw e;
  }
}
export async function directoryPaths(
  root: FileSystemDirectoryHandle,
  signal?: AbortSignal,
): Promise<string[]> {
  const paths: string[] = [];
  async function walk(dir: any, prefix: string) {
    for await (const [name, handle] of dir.entries()) {
      signal?.throwIfAborted();
      if (handle.kind === 'directory') await walk(handle, prefix + name + '/');
      else paths.push(prefix + name);
    }
  }
  await walk(root, '');
  return paths.sort((a, b) => a.localeCompare(b, 'zh-CN', {numeric: true}));
}
export function recommendationPages<T>(items: T[], capacity: number): T[][] {
  const n = Math.min(10, Math.max(2, Math.floor(capacity)));
  const pages: T[][] = [];
  for (let i = 0; i < items.length;) {
    const size = items.length - i === n + 1 && n > 2 ? n - 1 : n;
    pages.push(items.slice(i, i + size));
    i += size;
  }
  return pages;
}
