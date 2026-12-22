import {probe, UnrecognizedMedia} from '../formats/probe.ts';

export type LocalFile = {file: File; path: string};
export type ImportResult = {files: LocalFile[]; issues: string[]};

function issue(path: string, error: unknown) {
  const reasons: Record<string, string> = {
    NotAllowedError: '读取权限不足',
    SecurityError: '浏览器限制读取此项',
    NotFoundError: '文件或文件夹已移走',
    NotReadableError: '文件不可读或已更改',
    EncodingError: '浏览器无法读取此拖放条目',
  };
  return path + ' · ' + (reasons[(error as Error)?.name] || '无法读取文件或文件夹');
}

export async function playableFiles(
  items: LocalFile[],
  signal: AbortSignal,
): Promise<ImportResult> {
  const files: LocalFile[] = [],
    issues: string[] = [];
  let index = 0;
  async function scan() {
    while (index < items.length) {
      signal.throwIfAborted();
      const item = items[index++];
      try {
        // Keep damaged recordings visible in the indexer's per-file diagnostics.
        if (!/\.(mp4|m4v|mov|ts|mts|m2ts|ps|mpg|mpeg|vob|dav)$/i.test(item.file.name))
          await probe(item.file);
        files.push(item);
      } catch (error) {
        if (!(error instanceof UnrecognizedMedia)) issues.push(issue(item.path, error));
      }
    }
  }
  await Promise.all(Array.from({length: Math.min(3, items.length)}, scan));
  signal.throwIfAborted();
  files.sort((a, b) => a.path.localeCompare(b.path, 'zh-CN', {numeric: true}));
  return {files, issues};
}

type DropNode = FileSystemEntry | FileSystemHandle;
type HandleItem = DataTransferItem & {
  getAsFileSystemHandle?: () => Promise<FileSystemHandle | null>;
};

function isDirectory(node: DropNode) {
  return 'kind' in node ? node.kind === 'directory' : node.isDirectory;
}

async function* children(node: DropNode): AsyncGenerator<DropNode> {
  if ('kind' in node) {
    yield* (node as FileSystemDirectoryHandle).values();
  } else {
    const reader = (node as FileSystemDirectoryEntry).createReader();
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
        reader.readEntries(resolve, reject),
      );
      if (!batch.length) return;
      yield* batch;
    }
  }
}

function nodeFile(node: DropNode) {
  return 'kind' in node
    ? (node as FileSystemFileHandle).getFile()
    : new Promise<File>((resolve, reject) => (node as FileSystemFileEntry).file(resolve, reject));
}

// Capture every representation during the drop event, while the drag data store is readable.
function capture<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

export async function droppedFiles(
  transfer: DataTransfer,
  signal: AbortSignal,
): Promise<ImportResult> {
  const fallback = Array.from(transfer.files ?? []);
  const items = Array.from(transfer.items ?? []).filter((item) => item.kind === 'file');
  const sources = items.map((item: HandleItem, index) => ({
    file:
      capture(() => item.getAsFile()) ??
      (items.length === fallback.length ? fallback[index] : null),
    entry: capture(() => item.webkitGetAsEntry?.()),
    handle: capture(() => item.getAsFileSystemHandle?.())?.catch(() => null),
  }));
  const loose = (file: File) => ({file, path: file.webkitRelativePath || file.name});
  if (!sources.length) return {files: fallback.map(loose), issues: []};

  const result: ImportResult = {files: [], issues: []};
  for (const [index, source] of sources.entries()) {
    const {entry, file} = source;
    const handle = file && entry?.isFile ? null : await source.handle;
    signal.throwIfAborted();
    const node = handle ?? entry;
    if (file && (!node || !isDirectory(node))) {
      result.files.push(loose(file));
      continue;
    }
    if (!node) {
      result.issues.push('拖入的第 ' + (index + 1) + ' 项 · 浏览器未提供可读取的文件');
      continue;
    }
    // A directory placeholder can itself look like a File. Only admit its descendants.
    const found = new Map<string, LocalFile>(),
      errors = new Map<string, string>();
    async function walk(current: DropNode, path: string) {
      signal.throwIfAborted();
      if (found.has(path)) return;
      try {
        if (isDirectory(current)) {
          for await (const child of children(current)) await walk(child, path + '/' + child.name);
        } else {
          found.set(path, {file: await nodeFile(current), path});
        }
        errors.delete(path);
      } catch (error) {
        signal.throwIfAborted();
        if (!errors.has(path)) errors.set(path, issue(path, error));
      }
    }
    await walk(node, node.name);
    if (errors.size && handle && entry) await walk(entry, entry.name);
    for (const message of errors.values()) result.issues.push(message);
    const collected = [...found.values()];
    if (isDirectory(node)) {
      const folder = await playableFiles(collected, signal);
      result.files = result.files.concat(folder.files);
      result.issues = result.issues.concat(folder.issues);
    } else result.files = result.files.concat(collected);
  }
  signal.throwIfAborted();
  return result;
}
