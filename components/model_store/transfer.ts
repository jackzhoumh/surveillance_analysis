import {createWorker} from '../../base/assets';
import {safePart} from './limits';
import {bytes} from '../../base/time';
type Part = {blob: Blob; digest: string};

export interface HashPool {
  digest(file: Blob, signal: AbortSignal): Promise<string>;
  close(): void;
}

/**
 * Reusable pool of persistent download/hash workers that avoid per-file worker startup overhead
 * while computing SHA-256 digests off the main thread.
 */
export function createHashPool(maxWorkers = 2): HashPool {
  const cap = Math.max(1, Math.floor(maxWorkers));
  interface Slot {
    worker: Worker;
    busy: boolean;
    task?: {
      id: number;
      resolve: (digest: string) => void;
      reject: (err: Error) => void;
      cleanup: () => void;
    };
  }
  const slots: Slot[] = [];
  const waiting: Array<{
    file: Blob;
    signal: AbortSignal;
    resolve: (digest: string) => void;
    reject: (err: Error) => void;
    onAbort: () => void;
  }> = [];
  let closed = false;
  let nextId = 1;

  function releaseSlot(slot: Slot) {
    slot.busy = false;
    slot.task = undefined;
    pump();
  }

  function spawnSlot(): Slot {
    const worker = createWorker('download');
    const slot: Slot = {worker, busy: false};
    worker.onmessage = ({data}) => {
      const task = slot.task;
      if (!task || data?.id !== task.id) return;
      task.cleanup();
      if (data.type === 'hash-done') task.resolve(data.digest);
      else task.reject(new Error(data?.message || '模型哈希校验失败'));
      releaseSlot(slot);
    };
    worker.onerror = (e) => {
      const task = slot.task;
      const idx = slots.indexOf(slot);
      if (idx >= 0) slots.splice(idx, 1);
      worker.terminate();
      if (task) {
        task.cleanup();
        task.reject(new Error(e.message || '模型哈希工作线程异常'));
      }
      pump();
    };
    slots.push(slot);
    return slot;
  }

  function runOnSlot(
    slot: Slot,
    item: {
      file: Blob;
      signal: AbortSignal;
      resolve: (digest: string) => void;
      reject: (err: Error) => void;
    },
  ) {
    if (closed || item.signal.aborted) {
      item.reject(new Error('已取消模型传输'));
      return;
    }
    const id = nextId++;
    slot.busy = true;
    const onAbort = () => {
      const task = slot.task;
      if (!task || task.id !== id) return;
      task.cleanup();
      const idx = slots.indexOf(slot);
      if (idx >= 0) slots.splice(idx, 1);
      slot.worker.terminate();
      task.reject(new Error('已取消模型传输'));
      pump();
    };
    item.signal.addEventListener('abort', onAbort, {once: true});
    slot.task = {
      id,
      resolve: item.resolve,
      reject: item.reject,
      cleanup: () => item.signal.removeEventListener('abort', onAbort),
    };
    slot.worker.postMessage({type: 'hash', id, file: item.file});
  }

  function pump() {
    if (closed) return;
    while (waiting.length) {
      let slot = slots.find((s) => !s.busy);
      if (!slot && slots.length < cap) slot = spawnSlot();
      if (!slot) return;
      const item = waiting.shift()!;
      item.signal.removeEventListener('abort', item.onAbort);
      if (item.signal.aborted) {
        item.reject(new Error('已取消模型传输'));
        continue;
      }
      runOnSlot(slot, item);
    }
  }

  return {
    digest(file: Blob, signal: AbortSignal): Promise<string> {
      if (closed || signal.aborted) return Promise.reject(new Error('已取消模型传输'));
      return new Promise<string>((resolve, reject) => {
        const entry = {
          file,
          signal,
          resolve,
          reject,
          onAbort: () => {
            const idx = waiting.indexOf(entry);
            if (idx >= 0) waiting.splice(idx, 1);
            reject(new Error('已取消模型传输'));
          },
        };
        signal.addEventListener('abort', entry.onAbort, {once: true});
        waiting.push(entry);
        pump();
      });
    },
    close() {
      if (closed) return;
      closed = true;
      for (const item of waiting.splice(0, waiting.length)) {
        item.signal.removeEventListener('abort', item.onAbort);
        item.reject(new Error('已取消模型传输'));
      }
      for (const slot of slots.splice(0, slots.length)) {
        if (slot.task) {
          slot.task.cleanup();
          slot.task.reject(new Error('已取消模型传输'));
        }
        slot.worker.terminate();
      }
    },
  };
}

export function readPart(
  source: Blob | string,
  expected: string,
  previous: number,
  limit: number,
  signal: AbortSignal,
  progress: (s: string) => void,
  expectedBytes?: number,
): Promise<Part> {
  return new Promise((res, rej) => {
    const w = createWorker('download');
    const stop = () => {
      w.terminate();
      signal.removeEventListener('abort', cancel);
    };
    const cancel = () => {
      stop();
      rej(new Error('已取消模型传输'));
    };
    if (signal.aborted) {
      cancel();
      return;
    }
    signal.addEventListener('abort', cancel, {once: true});
    w.onerror = (e) => {
      stop();
      rej(new Error(e.message));
    };
    w.onmessage = ({data}) => {
      if (data.type === 'progress') {
        progress(
          '已读取 ' +
            bytes(previous + data.loaded) +
            (data.total ? ' · ' + Math.floor((data.loaded / data.total) * 100) + '%' : ''),
        );
        return;
      }
      stop();
      if (data.type === 'complete') res(data);
      else rej(new Error(data.message));
    };
    w.postMessage({
      ...(typeof source === 'string' ? {url: source} : {file: source}),
      expected,
      previous,
      limit,
      expectedBytes,
    });
  });
}
async function writeMissing(
  directory: any,
  items: {path: string; blob: Blob}[],
  signal: AbortSignal,
) {
  // Inspect all names before writing. Existing files belong to the user.
  for (const item of items) {
    let parent = directory;
    const parts = safePart(item.path);
    for (const sub of parts.slice(0, -1))
      parent = await parent.getDirectoryHandle(sub, {create: true});
    try {
      const existing = await parent.getFileHandle(parts.at(-1));
      if (existing) throw new Error('目标文件已存在 · ' + item.path);
    } catch (e) {
      if ((e as Error).name !== 'NotFoundError') throw e;
    }
  }
  const created: {parent: any; name: string}[] = [];
  try {
    for (const item of items) {
      signal.throwIfAborted();
      let parent = directory;
      const path = safePart(item.path);
      for (const sub of path.slice(0, -1))
        parent = await parent.getDirectoryHandle(sub, {create: true});
      const name = path.at(-1)!;
      try {
        await parent.getFileHandle(name);
        throw Error('目标文件已存在 · ' + item.path);
      } catch (e) {
        if ((e as Error).name !== 'NotFoundError') throw e;
      }
      const file = await parent.getFileHandle(name, {create: true});
      if ((await file.getFile()).size) throw Error('目标文件正在由其他操作写入 · ' + item.path);
      created.push({parent, name});
      const writer = await file.createWritable({mode: 'exclusive'});
      await item.blob.stream().pipeTo(writer, {signal});
    }
  } catch (e) {
    await Promise.allSettled(created.map((f) => f.parent.removeEntry(f.name)));
    throw e;
  }
}

export async function writeParts(
  directory: FileSystemDirectoryHandle,
  items: {path: string; blob: Blob}[],
  signal: AbortSignal,
) {
  if (!items.length) return;
  const write = () => writeMissing(directory, items, signal);
  if (navigator.locks)
    await navigator.locks.request('surveillance-model-write/' + directory.name, {signal}, write);
  else await write();
}
