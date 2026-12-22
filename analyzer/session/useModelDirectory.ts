import {useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {settings} from '../../components/settings/cache';
import {directoryFile, directoryPaths} from '../../components/model_store/directory';
import {logs} from '../../components/logging/store';
export function useModelDirectory() {
  const store = settings();
  useSyncExternalStore(store.subscribe, store.snapshot);
  const [files, setFiles] = useState<Map<string, File>>(new Map()),
    [message, setMessage] = useState('');
  const folderInput = useRef<HTMLInputElement>(null),
    generation = useRef(0);
  const name = store.get('directoryName', ''),
    handle = store.directory;
  const [needsPermission, setNeedsPermission] = useState(false);
  useEffect(() => {
    let live = true;
    const dir = handle as any;
    if (dir?.queryPermission)
      void dir
        .queryPermission({mode: 'readwrite'})
        .then((v: string) => {
          if (live) setNeedsPermission(v !== 'granted');
        })
        .catch(() => {
          if (live) setNeedsPermission(true);
        });
    else setNeedsPermission(false);
    return () => {
      live = false;
    };
  }, [handle]);
  async function authorize() {
    const span = logs().startSpan({
      level: 'action',
      category: 'model',
      event: 'model.dir.authorize',
      messageZh: '重新授权模型目录',
      messageEn: 'Reauthorized model directory',
    });
    try {
      const ok = await access('readwrite', true);
      setNeedsPermission(!ok);
      setMessage(ok ? '目录已授权' : '未获得目录写入权限，可重新选择或另存');
      span.end({
        messageZh: ok ? '模型目录重新授权成功' : '模型目录未获得写入权限',
        messageEn: ok
          ? 'Model directory reauthorization granted'
          : 'Model directory write permission denied',
        meta: {granted: ok, directoryName: name},
      });
    } catch {
      setMessage('请重新选择模型目录');
      span.end({
        level: 'error',
        messageZh: '模型目录重新授权失败',
        messageEn: 'Model directory reauthorization failed',
      });
    }
  }
  async function choose() {
    const pick = (window as any).showDirectoryPicker;
    if (!pick) {
      folderInput.current?.click();
      return;
    }
    const span = logs().startSpan({
      level: 'action',
      category: 'model',
      event: 'model.dir.choose',
      messageZh: '选择模型目录',
      messageEn: 'Choose model directory',
    });
    const seq = ++generation.current,
      epoch = store.epoch;
    try {
      const h = await pick({mode: 'readwrite', id: 'surveillance-models'});
      if (seq !== generation.current || epoch !== store.epoch) return;
      setFiles(new Map());
      await store.setDirectory(h);
      setMessage('已选择模型目录 · ' + h.name);
      span.end({
        messageZh: `已选择模型目录：${h.name}`,
        messageEn: `Selected model directory: ${h.name}`,
        meta: {directoryName: h.name},
      });
    } catch (e) {
      if ((e as Error).name === 'AbortError') {
        span.end({
          messageZh: '已取消选择模型目录',
          messageEn: 'Cancelled model directory selection',
        });
      } else {
        setMessage('目录授权不可用，可选择只读文件夹或使用浏览器另存');
        span.end({
          level: 'warn',
          messageZh: '模型目录授权不可用',
          messageEn: 'Model directory picker unavailable',
        });
      }
    }
  }
  function readonly(list: FileList) {
    if (!list.length) return;
    generation.current++;
    const collection = new Map<string, File>();
    for (const f of list) {
      const parts = f.webkitRelativePath.split('/');
      collection.set(parts.slice(1).join('/') || f.name, f);
    }
    const dirName = list[0].webkitRelativePath.split('/')[0];
    setFiles(collection);
    void store.setDirectory(null, dirName);
    setMessage('只读目录 · 保存时使用本地下载');
    logs().record({
      level: 'action',
      category: 'model',
      event: 'model.dir.readonly',
      messageZh: `加载只读模型目录：${dirName}（${collection.size} 个文件）`,
      messageEn: `Loaded read-only model directory: ${dirName} (${collection.size} file(s))`,
      meta: {directoryName: dirName, count: collection.size},
    });
  }
  function clear() {
    generation.current++;
    setFiles(new Map());
    void store.setDirectory(null);
    setMessage('');
    logs().record({
      level: 'action',
      category: 'model',
      event: 'model.dir.clear',
      messageZh: '清除已绑定的模型目录',
      messageEn: 'Cleared bound model directory',
      meta: {directoryName: name || undefined},
    });
  }
  async function access(mode: 'read' | 'readwrite', prompt: boolean) {
    const dir = store.directory as any;
    if (!dir) return false;
    if (!dir.queryPermission) return true;
    if ((await dir.queryPermission({mode})) === 'granted') return true;
    const granted =
      prompt &&
      typeof dir.requestPermission === 'function' &&
      (await dir.requestPermission({mode})) === 'granted';
    if (!granted && store.directory === dir) setNeedsPermission(true);
    return granted;
  }
  return {
    name,
    handle,
    files,
    message,
    needsPermission,
    authorize,
    setMessage,
    folderInput,
    choose,
    clear,
    readonly,
    access,
    paths: (signal?: AbortSignal) =>
      handle ? directoryPaths(handle, signal) : Promise.resolve([...files.keys()]),
    file: (path: string) =>
      handle ? directoryFile(handle, path) : Promise.resolve(files.get(path)),
  };
}
