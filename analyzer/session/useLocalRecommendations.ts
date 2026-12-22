import {useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject} from 'react';
import {BUILTIN, CATALOG} from '../../components/analysis/detection/models/catalog';
import {defaultConcurrency} from '../../config/defaults';
import type {ModelSpec} from '../../components/contracts/types';
import {createHashPool} from '../../components/model_store/transfer';
import {
  assetKeyForModel,
  buildCatalogSizeIndex,
  pickNextCandidate,
  type PendingModelCandidate,
} from '../../components/model_store/priority';
import type {useModelDirectory} from './useModelDirectory';

// Directory copies are reopened by relative path. Individually selected files belong to this tab.
export type LocalRecommendation = string | File;
type Directory = ReturnType<typeof useModelDirectory>;

interface CachedPathEntry {
  size: number;
  lastModified: number;
  assetKey?: string;
  error?: string;
}

const CATALOG_INDEX = buildCatalogSizeIndex(CATALOG);
const SESSION_DIR_CACHE = new WeakMap<object, Map<string, CachedPathEntry>>();

function cacheForOwner(owner: object): Map<string, CachedPathEntry> {
  let map = SESSION_DIR_CACHE.get(owner);
  if (!map) {
    map = new Map();
    SESSION_DIR_CACHE.set(owner, map);
  }
  return map;
}

function fileBasename(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash >= 0 ? path.slice(slash + 1) : path;
}

export function useLocalRecommendations(
  open: boolean,
  folder: Directory,
  locale: 'zh-CN' | 'en-US' = 'zh-CN',
  priorityRef?: MutableRefObject<string[]>,
  preferredPathRef?: MutableRefObject<string>,
) {
  const en = locale === 'en-US';
  const verified = useRef(new WeakMap<File, ModelSpec>());
  const [individual, setIndividual] = useState(new Map<string, File>());
  const [reading, setReading] = useState(false),
    [selectionNote, setSelectionNote] = useState('');
  const selectionScan = useRef<AbortController | null>(null);
  const selections = useRef<{files: File[]; announce: boolean}[]>([]);
  useEffect(
    () => () => {
      selectionScan.current?.abort();
      selections.current = [];
    },
    [],
  );

  function remember(model: ModelSpec, file: File) {
    const lite = /\.tflite$/i.test(file.name);
    verified.current.set(file, model);
    setIndividual((prev) => new Map(prev).set(assetKeyForModel(model.id, lite), file));
  }

  async function identifyWithPool(
    file: File,
    pool: ReturnType<typeof createHashPool>,
    signal: AbortSignal,
  ): Promise<ModelSpec | undefined> {
    const known = verified.current.get(file);
    if (known) return known;
    const lite = /\.tflite$/i.test(file.name);
    const candidates = (lite ? CATALOG_INDEX.liteBySize : CATALOG_INDEX.onnxBySize).get(file.size);
    if (candidates?.length) {
      const digest = await pool.digest(file, signal);
      const model = candidates.find((m) => (lite ? m.liteRt?.digest : m.digest) === digest);
      if (model) {
        verified.current.set(file, model);
        return model;
      }
    }
    const knownNames = lite ? CATALOG_INDEX.knownLiteNames : CATALOG_INDEX.knownOnnxNames;
    if (knownNames.has(file.name)) throw Error('文件大小或 SHA-256 与推荐清单不符');
    return undefined;
  }

  async function register(files: File[], announce = true) {
    selections.current.push({files, announce});
    if (selectionScan.current) return;
    const scan = new AbortController();
    selectionScan.current = scan;
    const pool = createHashPool(Math.min(2, defaultConcurrency()));
    setReading(true);
    setSelectionNote('');
    try {
      while (selections.current.length) {
        const selection = selections.current.shift()!;
        const notes: string[] = [];
        const matched = new Set<string>();
        for (const file of selection.files.filter((f) => /\.(onnx|tflite)$/i.test(f.name))) {
          try {
            const model = await identifyWithPool(file, pool, scan.signal);
            if (scan.signal.aborted) return;
            if (model) {
              remember(model, file);
              matched.add(model.id);
            }
          } catch (error) {
            if (scan.signal.aborted) return;
            notes.push(file.name + ' · ' + (error as Error).message);
          }
        }
        if (selection.announce || matched.size) {
          const onlyLite =
            selection.files.length > 0 && selection.files.every((f) => /\.tflite$/i.test(f.name));
          if (matched.size)
            notes.unshift(
              en
                ? `Matched ${matched.size} local recommended model(s)`
                : `已匹配 ${matched.size} 个本地推荐模型`,
            );
          else if (onlyLite)
            notes.unshift(
              en
                ? 'Select the corresponding ONNX graph alongside this TFLite file in custom models.'
                : '请在自定义模型中同时选择此 TFLite 和对应的 ONNX 主图',
            );
          else
            notes.unshift(
              en
                ? 'No recommendation matched. Use the custom model form to import.'
                : '未匹配到推荐模型，可在外部模型配置中导入',
            );
        }
        setSelectionNote(notes.join('。'));
      }
    } finally {
      pool.close();
      selectionScan.current = null;
      if (!scan.signal.aborted) setReading(false);
    }
  }

  const [revision, setRevision] = useState(0);
  const owner = folder.handle ?? folder.files;
  const [directory, setDirectory] = useState<{
    owner: typeof owner;
    revision: number;
    paths: string[];
    matches: Map<string, string>;
    byAssetKey: Map<string, string>;
    pendingKeys: Set<string>;
    pendingPaths: Set<string>;
    listing: boolean;
    checking: boolean;
    totalCandidates: number;
    doneCandidates: number;
    note: string;
  }>();

  useEffect(() => {
    if (!open || (!folder.handle && !folder.files.size)) {
      setDirectory((prior) => (prior?.owner === owner ? prior : undefined));
      return;
    }
    const scan = new AbortController();
    const cache = cacheForOwner(owner);
    const pool = createHashPool(Math.min(2, defaultConcurrency()));
    const state = {
      owner,
      revision,
      paths: [] as string[],
      matches: new Map<string, string>(),
      byAssetKey: new Map<string, string>(),
      pendingKeys: new Set<string>(),
      pendingPaths: new Set<string>(),
      listing: true,
      checking: true,
      totalCandidates: 0,
      doneCandidates: 0,
      note: '',
    };
    let publishTimer: number | null = null;

    function emitNow() {
      if (publishTimer !== null) {
        clearTimeout(publishTimer);
        publishTimer = null;
      }
      if (scan.signal.aborted) return;
      setDirectory({
        ...state,
        matches: new Map(state.matches),
        byAssetKey: new Map(state.byAssetKey),
        pendingKeys: new Set(state.pendingKeys),
        pendingPaths: new Set(state.pendingPaths),
      });
    }

    function emitThrottled() {
      if (scan.signal.aborted || publishTimer !== null) return;
      publishTimer = window.setTimeout(() => {
        publishTimer = null;
        emitNow();
      }, 120);
    }

    // Seed immediately with previously cached directory matches if reopening the same directory.
    if (cache.size) {
      for (const [path, entry] of cache) {
        if (entry.assetKey) {
          state.matches.set(path, entry.assetKey);
          if (!state.byAssetKey.has(entry.assetKey)) state.byAssetKey.set(entry.assetKey, path);
        }
      }
    }
    emitNow();

    void (async () => {
      if (folder.handle && !(await folder.access('read', false))) {
        state.listing = false;
        state.note = '读取模型文件夹需要重新授权或重新选择';
        return;
      }
      state.paths = await folder.paths(scan.signal);
      scan.signal.throwIfAborted();

      const presentSet = new Set(state.paths);
      for (const cachedPath of [...cache.keys()]) {
        if (!presentSet.has(cachedPath)) cache.delete(cachedPath);
      }

      const modelPaths = state.paths.filter((p) => /\.(onnx|tflite)$/i.test(p));
      const notes: string[] = [];
      const pending: PendingModelCandidate[] = [];

      // Phase 1: Bounded concurrent O(1) stat (size + lastModified) & instant cache/size classification.
      state.matches.clear();
      state.byAssetKey.clear();
      const STAT_BATCH = 16;
      for (let i = 0; i < modelPaths.length; i += STAT_BATCH) {
        scan.signal.throwIfAborted();
        const slice = modelPaths.slice(i, i + STAT_BATCH);
        const files = await Promise.all(
          slice.map(async (path) => {
            try {
              const file = await folder.file(path);
              return {path, file};
            } catch (error) {
              return {path, error: error as Error};
            }
          }),
        );
        scan.signal.throwIfAborted();
        for (const item of files) {
          if ('error' in item && item.error) {
            notes.push(item.path + ' · ' + item.error.message);
            continue;
          }
          const file = item.file;
          if (!file) {
            notes.push(item.path + ' · 文件已移走');
            continue;
          }
          const cached = cache.get(item.path);
          if (cached && cached.size === file.size && cached.lastModified === file.lastModified) {
            if (cached.assetKey) {
              state.matches.set(item.path, cached.assetKey);
              if (!state.byAssetKey.has(cached.assetKey)) {
                state.byAssetKey.set(cached.assetKey, item.path);
              }
            } else if (cached.error) {
              notes.push(item.path + ' · ' + cached.error);
            }
            continue;
          }
          const lite = /\.tflite$/i.test(file.name);
          const known = verified.current.get(file);
          if (known) {
            const key = assetKeyForModel(known.id, lite);
            cache.set(item.path, {size: file.size, lastModified: file.lastModified, assetKey: key});
            state.matches.set(item.path, key);
            if (!state.byAssetKey.has(key)) state.byAssetKey.set(key, item.path);
            continue;
          }
          const candidates = (lite ? CATALOG_INDEX.liteBySize : CATALOG_INDEX.onnxBySize).get(
            file.size,
          );
          if (candidates?.length) {
            const candidateKeys = candidates.map((m) => assetKeyForModel(m.id, lite));
            pending.push({
              path: item.path,
              file,
              lite,
              size: file.size,
              lastModified: file.lastModified,
              candidateKeys,
              candidates,
            });
            state.pendingPaths.add(item.path);
            for (const k of candidateKeys) state.pendingKeys.add(k);
          } else {
            const baseName = fileBasename(item.path);
            const knownNames = lite ? CATALOG_INDEX.knownLiteNames : CATALOG_INDEX.knownOnnxNames;
            if (knownNames.has(baseName)) {
              const errMsg = '文件大小或 SHA-256 与推荐清单不符';
              cache.set(item.path, {
                size: file.size,
                lastModified: file.lastModified,
                error: errMsg,
              });
              notes.push(item.path + ' · ' + errMsg);
            } else {
              cache.set(item.path, {size: file.size, lastModified: file.lastModified});
            }
          }
        }
      }

      state.listing = false;
      state.totalCandidates = pending.length;
      state.doneCandidates = 0;
      state.note = notes.join('。');
      // Immediately publish Phase 1: all non-candidate & cached models become interactive right now!
      emitNow();

      if (!pending.length) return;

      // Phase 2: Dynamic visible-first priority verification with reusable fast-hash workers.
      const recomputePendingKeys = () => {
        state.pendingKeys.clear();
        for (const p of pending) {
          for (const k of p.candidateKeys) state.pendingKeys.add(k);
        }
        for (const p of inflight) {
          for (const k of p.candidateKeys) state.pendingKeys.add(k);
        }
      };

      const inflight = new Set<PendingModelCandidate>();
      const workerCount = Math.min(2, defaultConcurrency(), pending.length);

      const runWorker = async () => {
        while (!scan.signal.aborted) {
          const priorityKeys = priorityRef?.current ?? [];
          const preferredPath = preferredPathRef?.current || undefined;
          const idx = pickNextCandidate(pending, priorityKeys, preferredPath);
          if (idx < 0) return;
          const job = pending.splice(idx, 1)[0];
          inflight.add(job);
          let matchedKey: string | undefined;
          try {
            const digest = await pool.digest(job.file, scan.signal);
            scan.signal.throwIfAborted();
            const model = job.candidates.find(
              (m) => (job.lite ? m.liteRt?.digest : m.digest) === digest,
            );
            if (model) {
              verified.current.set(job.file, model);
              matchedKey = assetKeyForModel(model.id, job.lite);
              cache.set(job.path, {
                size: job.size,
                lastModified: job.lastModified,
                assetKey: matchedKey,
              });
              state.matches.set(job.path, matchedKey);
              if (!state.byAssetKey.has(matchedKey)) state.byAssetKey.set(matchedKey, job.path);
            } else {
              const baseName = fileBasename(job.path);
              const knownNames = job.lite
                ? CATALOG_INDEX.knownLiteNames
                : CATALOG_INDEX.knownOnnxNames;
              if (knownNames.has(baseName)) {
                const errMsg = '文件大小或 SHA-256 与推荐清单不符';
                cache.set(job.path, {size: job.size, lastModified: job.lastModified, error: errMsg});
                notes.push(job.path + ' · ' + errMsg);
              } else {
                cache.set(job.path, {size: job.size, lastModified: job.lastModified});
              }
            }
          } catch (e) {
            if (scan.signal.aborted) return;
            notes.push(job.path + ' · ' + (e as Error).message);
          } finally {
            inflight.delete(job);
            state.pendingPaths.delete(job.path);
            state.doneCandidates++;
            recomputePendingKeys();
            state.note = notes.join('。');
            // Immediate publish for visible/preferred models so buttons flip without delay;
            // throttle off-screen background updates to avoid excessive re-renders.
            const livePriority = priorityRef?.current ?? [];
            const topVisible = livePriority.slice(0, 24);
            const isPriorityHit =
              (preferredPathRef?.current && job.path === preferredPathRef.current) ||
              job.candidateKeys.some((k) => topVisible.includes(k));
            if (isPriorityHit || state.doneCandidates >= state.totalCandidates) emitNow();
            else emitThrottled();
          }
        }
      };

      await Promise.all(Array.from({length: workerCount}, () => runWorker()));
    })()
      .catch(() => {
        if (!scan.signal.aborted) state.note = '无法读取模型文件夹，请重新选择或授权';
      })
      .finally(() => {
        pool.close();
        state.listing = false;
        state.checking = false;
        state.pendingKeys.clear();
        state.pendingPaths.clear();
        emitNow();
      });

    return () => {
      scan.abort();
      if (publishTimer !== null) clearTimeout(publishTimer);
      pool.close();
    };
  }, [open, owner, revision, folder.needsPermission]);

  const current =
    directory?.owner === owner && directory.revision === revision ? directory : undefined;
  const hasDirectory = Boolean(folder.handle || folder.files.size);
  const directoryChecking = hasDirectory && (!current || current.checking);
  const directoryListing = hasDirectory && (!current || current.listing);

  const lookup = useCallback(
    (id: string): LocalRecommendation | undefined => {
      if (current) {
        const hit = current.byAssetKey.get(id);
        if (hit !== undefined) return hit;
      }
      return individual.get(id);
    },
    [current, individual],
  );

  const isModelChecking = useCallback(
    (m: ModelSpec): boolean => {
      if (reading) return true;
      if (!hasDirectory) return false;
      if (directoryListing) {
        const mainReady = m.id === BUILTIN.id || Boolean(current?.byAssetKey.has(m.id));
        const pairReady = !m.liteRt || Boolean(current?.byAssetKey.has('lite:' + m.id));
        return !(mainReady && pairReady);
      }
      if (!current?.checking) return false;
      if (m.id !== BUILTIN.id && current.pendingKeys.has(m.id)) return true;
      if (m.liteRt && current.pendingKeys.has('lite:' + m.id)) return true;
      return false;
    },
    [reading, hasDirectory, directoryListing, current],
  );

  const isPathChecking = useCallback(
    (path: string): boolean => {
      if (!path) return false;
      if (reading) return true;
      if (!hasDirectory) return false;
      if (directoryListing) return true;
      return Boolean(current?.pendingPaths.has(path));
    },
    [reading, hasDirectory, directoryListing, current],
  );

  const refresh = useCallback(() => {
    setRevision((v) => v + 1);
  }, []);

  const forget = useCallback(
    (id: string, copy: LocalRecommendation) => {
      if (typeof copy === 'string') {
        const file = folder.files.get(copy);
        if (file) verified.current.delete(file);
        SESSION_DIR_CACHE.get(owner)?.delete(copy);
        refresh();
      } else {
        verified.current.delete(copy);
        setIndividual((prev) => {
          if (prev.get(id) !== copy) return prev;
          const next = new Map(prev);
          next.delete(id);
          return next;
        });
      }
    },
    [folder.files, owner, refresh],
  );

  const progress = useMemo(
    () => ({
      listing: directoryListing,
      done: current?.doneCandidates ?? 0,
      total: current?.totalCandidates ?? 0,
      matched: current?.matches.size ?? 0,
    }),
    [directoryListing, current],
  );

  return {
    paths: current?.paths ?? [],
    modelAt: (path: string) => current?.matches.get(path),
    lookup,
    register,
    remember,
    forget,
    refresh,
    checking: reading || directoryChecking,
    isModelChecking,
    isPathChecking,
    progress,
    note: [selectionNote, current?.note].filter(Boolean).join('。'),
  };
}
