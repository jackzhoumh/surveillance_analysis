import {cameraKey} from '../../media/playlist/groups';
import type {LocalFile} from '../../media/io/import-files';
import {createWorker} from '../../base/assets';
import {useEffect, useRef, useState} from 'react';
import type {Recording} from '../../components/contracts/types';
import {logs} from '../../components/logging/store';

export function useFiles() {
  const [files, setFiles] = useState<Recording[]>([]),
    [active, setActive] = useState('');
  const workers = useRef(new Map<string, Worker>());
  const pending = useRef<Recording[]>([]);
  const patch = (id: string, value: Partial<Recording>) =>
    setFiles((rows) => rows.map((r) => (r.id === id ? {...r, ...value} : r)));

  function pump() {
    while (workers.current.size < 2 && pending.current.length) {
      const item = pending.current.shift()!,
        id = item.id;
      const startedAt = performance.now();
      const label = item.relativePath || item.file.name;
      const w = createWorker('index', ['codec']);
      workers.current.set(id, w);
      const done = () => {
        workers.current.delete(id);
        w.terminate();
        pump();
      };
      w.onerror = (e) => {
        logs().record({
          level: 'error',
          category: 'files',
          event: 'files.index.error',
          messageZh: `录像索引异常：${label} · ${e.message}`,
          messageEn: `Video indexing error: ${label} · ${e.message}`,
          durationMs: performance.now() - startedAt,
          fileId: id,
          meta: {fileName: item.file.name, relativePath: item.relativePath},
        });
        patch(id, {error: e.message});
        done();
      };
      w.onmessage = ({data: d}) => {
        if (d.type === 'metadata') {
          logs().record({
            level: 'state',
            category: 'files',
            event: 'files.probed',
            messageZh: `格式探测完成：${label}（${d.info.container} / ${String(d.info.codec).toUpperCase()} ${d.info.width}×${d.info.height} @ ${d.info.fps}fps）`,
            messageEn: `Format probed: ${label} (${d.info.container} / ${String(d.info.codec).toUpperCase()} ${d.info.width}x${d.info.height} @ ${d.info.fps}fps)`,
            durationMs: performance.now() - startedAt,
            fromState: 'queued',
            toState: 'probed',
            fileId: id,
            meta: {
              fileName: item.file.name,
              relativePath: item.relativePath,
              container: d.info.container,
              codec: d.info.codec,
              width: d.info.width,
              height: d.info.height,
              fps: d.info.fps,
              audio: d.info.audio || 'none',
            },
          });
          patch(id, {info: d.info});
        }
        if (d.type === 'indexProgress') patch(id, {progress: d.progress});
        if (d.type === 'indexed') {
          logs().record({
            level: 'state',
            category: 'files',
            event: 'files.indexed',
            messageZh: `关键帧索引完成：${label}（${d.keys.length} 个关键帧，时长 ${d.duration.toFixed(2)} s）`,
            messageEn: `Keyframe index ready: ${label} (${d.keys.length} keyframes, ${d.duration.toFixed(2)} s)`,
            durationMs: performance.now() - startedAt,
            fromState: 'probed',
            toState: 'ready',
            fileId: id,
            meta: {
              fileName: item.file.name,
              relativePath: item.relativePath,
              keyframes: d.keys.length,
              durationSec: Math.round(d.duration * 100) / 100,
            },
          });
          setFiles((rows) =>
            rows.map((r) =>
              r.id === id
                ? {
                    ...r,
                    keys: d.keys,
                    times: d.times,
                    progress: 1,
                    info: r.info ? {...r.info, duration: d.duration} : r.info,
                  }
                : r,
            ),
          );
          done();
        }
        if (d.type === 'error') {
          logs().record({
            level: 'error',
            category: 'files',
            event: 'files.index.error',
            messageZh: `录像解析失败：${label} · ${d.message}`,
            messageEn: `Video parsing failed: ${label} · ${d.message}`,
            durationMs: performance.now() - startedAt,
            fileId: id,
            meta: {fileName: item.file.name, relativePath: item.relativePath, error: d.message},
          });
          patch(id, {error: d.message});
          done();
        }
      };
      w.postMessage({file: item.file});
    }
  }
  function add(input: File[] | FileList | LocalFile[]) {
    const added = Array.from(input as ArrayLike<File | LocalFile>).map((item) => {
      const file = 'file' in item ? item.file : item,
        relativePath = 'path' in item ? item.path : file.webkitRelativePath || file.name,
        id = crypto.randomUUID();
      return {id, file, relativePath, camera: cameraKey(file.name, relativePath, id), progress: 0};
    });
    if (!added.length) return;
    const totalBytes = added.reduce((s, r) => s + r.file.size, 0);
    logs().record({
      level: 'action',
      category: 'files',
      event: 'files.add',
      messageZh: `导入 ${added.length} 个录像文件（共 ${(totalBytes / 1048576).toFixed(1)} MiB）`,
      messageEn: `Imported ${added.length} recording file(s) (${(totalBytes / 1048576).toFixed(1)} MiB total)`,
      fileId: added.length === 1 ? added[0].id : undefined,
      meta: {
        count: added.length,
        totalBytes,
        fileName: added.length === 1 ? added[0].file.name : undefined,
      },
    });
    setFiles((old) => [...old, ...added]);
    setActive((v) => v || added[0].id);
    for (const item of added) pending.current.push(item);
    pump();
  }
  function remove(id: string) {
    workers.current.get(id)?.terminate();
    workers.current.delete(id);
    pending.current = pending.current.filter((r) => r.id !== id);
    setFiles((old) => {
      const target = old.find((r) => r.id === id);
      if (target) {
        logs().record({
          level: 'action',
          category: 'files',
          event: 'files.remove',
          messageZh: `移除录像：${target.relativePath || target.file.name}`,
          messageEn: `Removed video: ${target.relativePath || target.file.name}`,
          fileId: id,
          meta: {fileName: target.file.name},
        });
      }
      const rest = old.filter((r) => r.id !== id);
      setActive((curr) => (curr === id ? (rest[0]?.id ?? '') : curr));
      return rest;
    });
    pump();
  }
  function clear() {
    pending.current = [];
    for (const w of workers.current.values()) w.terminate();
    workers.current.clear();
    setFiles((old) => {
      if (old.length) {
        logs().record({
          level: 'action',
          category: 'files',
          event: 'files.clear',
          messageZh: `清空全部录像（${old.length} 个）`,
          messageEn: `Cleared all recordings (${old.length})`,
          meta: {count: old.length},
        });
      }
      return [];
    });
    setActive('');
  }
  function restore(r: Recording) {
    setFiles((rows) => (rows.some((x) => x.id === r.id) ? rows : [...rows, r]));
    setActive(r.id);
  }
  useEffect(
    () => () => {
      for (const w of workers.current.values()) w.terminate();
      pending.current = [];
    },
    [],
  );
  return {
    files,
    record: files.find((r) => r.id === active),
    active,
    setActive,
    add,
    remove,
    clear,
    restore,
  };
}
