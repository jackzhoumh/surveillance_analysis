import {markStage} from '../../base/performance.ts';
import type {
  LogCategory,
  LogEntry,
  LogLevel,
  LogMetaValue,
  RuntimeTransition,
} from '../contracts/types';
import {roundMs, sanitizeLogText} from './warnings.ts';

const DEFAULT_DB = 'surveillance-logs-v1';
const DEFAULT_STORE = 'entries';
const DEFAULT_MAX_ENTRIES = 2000;
const DEFAULT_MAX_WARNINGS = 500;
const DEFAULT_FLUSH_MS = 350;

const SENSITIVE_KEY_RE = /pass|pwd|secret|token|credential|auth/i;
const RAW_ALLOW_KEYS = new Set([
  'fileName',
  'relativePath',
  'camera',
  'modelName',
  'roiName',
  'directoryName',
  'fromRuntime',
  'toRuntime',
]);

export type LogStorageLocation = 'IndexedDB' | '页面内存';

export interface LogSnapshot {
  entries: readonly LogEntry[];
  warningCount: number;
  errorCount: number;
  storageLocation: LogStorageLocation;
  ready: boolean;
  version: number;
  sessionId: string;
}

export interface LogInput {
  level: LogLevel;
  category: LogCategory;
  event: string;
  messageZh: string;
  messageEn: string;
  warningZh?: string;
  warningEn?: string;
  guidanceZh?: string;
  guidanceEn?: string;
  durationMs?: number;
  fromState?: string;
  toState?: string;
  taskId?: string;
  fileId?: string;
  shardId?: string;
  roiId?: string;
  modelId?: string;
  meta?: Record<string, LogMetaValue>;
  timestamp?: number;
}

export interface LogSpan {
  readonly startedAt: number;
  elapsedMs: () => number;
  end: (patch?: Partial<LogInput>) => LogEntry;
}

export interface LogStoreOptions {
  dbName?: string;
  maxEntries?: number;
  maxWarnings?: number;
  flushDelayMs?: number;
  disablePersistence?: boolean;
  indexedDB?: IDBFactory | null;
}

function makeUuid(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    /* Fallback below. */
  }
  return 'log-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function monotonicNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function sanitizeMeta(
  meta?: Record<string, LogMetaValue>,
): Record<string, LogMetaValue> | undefined {
  if (!meta) return undefined;
  const out: Record<string, LogMetaValue> = {};
  let count = 0;
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined) continue;
    if (SENSITIVE_KEY_RE.test(k)) continue;
    if (typeof v === 'string') {
      if (RAW_ALLOW_KEYS.has(k)) {
        const cleaned = v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
        if (cleaned) {
          out[k] = cleaned.length > 220 ? cleaned.slice(0, 217) + '...' : cleaned;
          count++;
        }
      } else {
        const cleaned = sanitizeLogText(v, 220);
        if (cleaned !== undefined) {
          out[k] = cleaned;
          count++;
        }
      }
    } else if (typeof v === 'number') {
      if (Number.isFinite(v)) {
        out[k] = v;
        count++;
      }
    } else if (typeof v === 'boolean' || v === null) {
      out[k] = v;
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

function isValidEntry(v: unknown): v is LogEntry {
  if (!v || typeof v !== 'object') return false;
  const e = v as Partial<LogEntry>;
  return (
    typeof e.id === 'string' &&
    typeof e.timestamp === 'number' &&
    Number.isFinite(e.timestamp) &&
    typeof e.level === 'string' &&
    typeof e.category === 'string' &&
    typeof e.event === 'string' &&
    typeof e.messageZh === 'string' &&
    typeof e.messageEn === 'string'
  );
}

function openLogDb(factory: IDBFactory, dbName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try {
      req = factory.open(dbName, 1);
    } catch (e) {
      reject(e);
      return;
    }
    let expired = false;
    const fail = () => {
      expired = true;
      clearTimeout(timer);
      reject(new Error('日志数据库不可用'));
    };
    const timer = setTimeout(fail, 1500);
    req.onupgradeneeded = () => {
      if (expired) {
        req.transaction?.abort();
        return;
      }
      const db = req.result;
      if (!db.objectStoreNames.contains(DEFAULT_STORE)) {
        db.createObjectStore(DEFAULT_STORE, {keyPath: 'id'});
      }
    };
    req.onsuccess = () => {
      clearTimeout(timer);
      if (expired) req.result.close();
      else resolve(req.result);
    };
    req.onerror = req.onblocked = fail;
  });
}

function readAllFromDb(db: IDBDatabase): Promise<LogEntry[]> {
  return new Promise((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(DEFAULT_STORE, 'readonly');
    } catch (e) {
      reject(e);
      return;
    }
    const timer = setTimeout(() => {
      try {
        tx.abort();
      } catch {
        /* Ignore abort error. */
      }
      reject(new Error('日志读取超时'));
    }, 2000);
    const req = tx.objectStore(DEFAULT_STORE).getAll();
    tx.oncomplete = () => {
      clearTimeout(timer);
      const rows = Array.isArray(req.result) ? req.result.filter(isValidEntry) : [];
      resolve(rows);
    };
    tx.onabort = tx.onerror = () => {
      clearTimeout(timer);
      reject(tx.error ?? new Error('日志读取中断'));
    };
  });
}

function commitBatchToDb(
  db: IDBDatabase,
  adds: LogEntry[],
  deletes: string[],
  wipeFirst: boolean,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(DEFAULT_STORE, 'readwrite');
    } catch (e) {
      reject(e);
      return;
    }
    const timer = setTimeout(() => {
      try {
        tx.abort();
      } catch {
        /* Ignore abort error. */
      }
      reject(new Error('日志写入超时'));
    }, 2000);
    tx.oncomplete = () => {
      clearTimeout(timer);
      resolve();
    };
    tx.onabort = tx.onerror = () => {
      clearTimeout(timer);
      reject(tx.error ?? new Error('日志写入失败'));
    };
    const store = tx.objectStore(DEFAULT_STORE);
    if (wipeFirst) store.clear();
    for (const id of deletes) store.delete(id);
    for (const entry of adds) store.put(entry);
  });
}

export class RuntimeLogStore {
  private readonly dbName: string;
  private readonly maxEntries: number;
  private readonly maxWarnings: number;
  private readonly flushDelayMs: number;
  private readonly disablePersistence: boolean;
  private readonly idbFactory: IDBFactory | null;

  private readonly sessionStart = monotonicNow();
  private readonly sessionId = makeUuid();
  private entries: LogEntry[] = [];
  private seq = 0;
  private version = 0;
  private generation = 0;
  private storageLocation: LogStorageLocation = '页面内存';
  private isReady = false;
  private persistenceDegraded = false;
  private readyWork?: Promise<void>;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private pendingAdds = new Map<string, LogEntry>();
  private pendingDeletes = new Set<string>();
  private pendingWipe = false;
  private ioQueue: Promise<void> = Promise.resolve();
  private listeners = new Set<() => void>();
  private broadcast?: BroadcastChannel;
  private cachedSnapshot: LogSnapshot;

  constructor(options: LogStoreOptions = {}) {
    this.dbName = options.dbName ?? DEFAULT_DB;
    this.maxEntries = Math.max(20, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.maxWarnings = Math.max(
      10,
      Math.min(this.maxEntries, options.maxWarnings ?? DEFAULT_MAX_WARNINGS),
    );
    this.flushDelayMs = Math.max(0, options.flushDelayMs ?? DEFAULT_FLUSH_MS);
    this.disablePersistence = options.disablePersistence === true;
    this.idbFactory =
      options.indexedDB !== undefined
        ? options.indexedDB
        : typeof indexedDB !== 'undefined'
          ? indexedDB
          : null;
    this.cachedSnapshot = this.buildSnapshot();
  }

  private buildSnapshot(): LogSnapshot {
    let warningCount = 0;
    let errorCount = 0;
    for (const e of this.entries) {
      if (e.level === 'warn') warningCount++;
      else if (e.level === 'error') errorCount++;
    }
    return {
      entries: this.entries,
      warningCount,
      errorCount,
      storageLocation: this.storageLocation,
      ready: this.isReady,
      version: this.version,
      sessionId: this.sessionId,
    };
  }

  private publish() {
    this.entries = this.entries.slice();
    this.version++;
    this.cachedSnapshot = this.buildSnapshot();
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        /* Subscriber failures must never disrupt logging or callers. */
      }
    }
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): LogSnapshot => this.cachedSnapshot;

  private enforceCapacity(): string[] {
    const evicted: string[] = [];
    if (this.entries.length <= this.maxEntries) return evicted;

    let warnCount = 0;
    for (const e of this.entries) {
      if (e.level === 'warn' || e.level === 'error') warnCount++;
    }

    // First cap runaway warnings/errors if they exceed maxWarnings.
    if (warnCount > this.maxWarnings) {
      let dropWarn = warnCount - this.maxWarnings;
      const kept: LogEntry[] = [];
      for (const e of this.entries) {
        if (dropWarn > 0 && (e.level === 'warn' || e.level === 'error')) {
          evicted.push(e.id);
          dropWarn--;
        } else {
          kept.push(e);
        }
      }
      this.entries = kept;
    }

    // Next evict oldest non-warning/non-error entries first to preserve diagnostic warnings.
    if (this.entries.length > this.maxEntries) {
      let excess = this.entries.length - this.maxEntries;
      const kept: LogEntry[] = [];
      for (const e of this.entries) {
        if (excess > 0 && e.level !== 'warn' && e.level !== 'error') {
          evicted.push(e.id);
          excess--;
        } else {
          kept.push(e);
        }
      }
      this.entries = kept;
    }

    // Final hard bound if still over capacity.
    if (this.entries.length > this.maxEntries) {
      const overflow = this.entries.splice(0, this.entries.length - this.maxEntries);
      for (const e of overflow) evicted.push(e.id);
    }

    return evicted;
  }

  private scheduleFlush() {
    if (this.disablePersistence || this.persistenceDegraded || !this.idbFactory) return;
    if (this.flushTimer !== undefined) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flushNow();
    }, this.flushDelayMs);
  }

  private degradePersistence(reason?: unknown) {
    if (this.persistenceDegraded) return;
    this.persistenceDegraded = true;
    this.storageLocation = '页面内存';
    this.pendingAdds.clear();
    this.pendingDeletes.clear();
    this.pendingWipe = false;
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    const detail = sanitizeLogText(reason);
    const ts = Date.now();
    const note: LogEntry = {
      id: makeUuid(),
      seq: ++this.seq,
      sessionId: this.sessionId,
      timestamp: ts,
      isoTime: new Date(ts).toISOString(),
      sinceSessionMs: roundMs(monotonicNow() - this.sessionStart),
      level: 'warn',
      category: 'runtime',
      event: 'runtime.storage.logs_fallback',
      messageZh: '运行日志存储已从 IndexedDB 降级至页面内存',
      messageEn: 'Runtime log storage degraded from IndexedDB to in-memory',
      warningZh:
        '警示：运行日志 IndexedDB 不可用或写入受限，已独立降级至页面内存，仅保留当前会话记录（不影响分析主流程）。' +
        (detail ? `（详情：${detail}）` : ''),
      warningEn:
        'Warning: Runtime log IndexedDB is unavailable or restricted; degraded independently to in-memory storage for this session without affecting analysis.' +
        (detail ? ` (detail: ${detail})` : ''),
      fromState: 'IndexedDB',
      toState: '页面内存',
    };
    this.entries.push(note);
    this.enforceCapacity();
    this.publish();
  }

  ready(): Promise<void> {
    if (this.readyWork) return this.readyWork;
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', () => {
        void this.flushNow();
      });
    }
    if (
      typeof window !== 'undefined' &&
      typeof BroadcastChannel !== 'undefined' &&
      !this.disablePersistence
    ) {
      try {
        this.broadcast = new BroadcastChannel(this.dbName);
        this.broadcast.onmessage = ({data}) => {
          if (data?.clear && data.sessionId !== this.sessionId) {
            this.generation++;
            this.entries = [];
            this.pendingAdds.clear();
            this.pendingDeletes.clear();
            this.pendingWipe = false;
            this.publish();
          }
        };
      } catch {
        /* BroadcastChannel unavailable in restricted environments. */
      }
    }

    if (this.disablePersistence || !this.idbFactory) {
      this.storageLocation = '页面内存';
      this.isReady = true;
      this.publish();
      this.readyWork = Promise.resolve();
      return this.readyWork;
    }

    const gen = this.generation;
    this.readyWork = (async () => {
      let db: IDBDatabase | undefined;
      try {
        db = await openLogDb(this.idbFactory!, this.dbName);
        const persisted = await readAllFromDb(db);
        if (gen !== this.generation) {
          this.storageLocation = 'IndexedDB';
          this.isReady = true;
          this.publish();
          return;
        }
        const byId = new Map<string, LogEntry>();
        for (const row of persisted) byId.set(row.id, row);
        for (const row of this.entries) {
          byId.set(row.id, row);
          this.pendingAdds.set(row.id, row);
        }
        const merged = [...byId.values()].sort(
          (a, b) => a.timestamp - b.timestamp || a.seq - b.seq || a.id.localeCompare(b.id),
        );
        this.entries = merged;
        const evicted = this.enforceCapacity();
        for (const id of evicted) {
          this.pendingAdds.delete(id);
          this.pendingDeletes.add(id);
        }
        this.storageLocation = 'IndexedDB';
        this.isReady = true;
        this.publish();
        if (this.pendingAdds.size || this.pendingDeletes.size || this.pendingWipe) {
          this.scheduleFlush();
        }
      } catch (e) {
        this.isReady = true;
        this.degradePersistence(e);
      } finally {
        db?.close();
      }
    })();

    return this.readyWork;
  }

  record(input: LogInput): LogEntry {
    if (Number.isFinite(input.durationMs) && input.durationMs! >= 0)
      markStage(input.event, Math.max(0,monotonicNow()-input.durationMs!));
    const ts = input.timestamp ?? Date.now();
    const entry: LogEntry = {
      id: makeUuid(),
      seq: ++this.seq,
      sessionId: this.sessionId,
      timestamp: ts,
      isoTime: new Date(ts).toISOString(),
      sinceSessionMs: roundMs(monotonicNow() - this.sessionStart),
      level: input.level,
      category: input.category,
      event: input.event,
      messageZh: input.messageZh,
      messageEn: input.messageEn,
      ...(input.warningZh ? {warningZh: input.warningZh} : {}),
      ...(input.warningEn ? {warningEn: input.warningEn} : {}),
      ...(input.guidanceZh ? {guidanceZh: input.guidanceZh} : {}),
      ...(input.guidanceEn ? {guidanceEn: input.guidanceEn} : {}),
      ...(input.durationMs !== undefined ? {durationMs: roundMs(input.durationMs)} : {}),
      ...(input.fromState !== undefined ? {fromState: input.fromState} : {}),
      ...(input.toState !== undefined ? {toState: input.toState} : {}),
      ...(input.taskId ? {taskId: input.taskId} : {}),
      ...(input.fileId ? {fileId: input.fileId} : {}),
      ...(input.shardId ? {shardId: input.shardId} : {}),
      ...(input.roiId ? {roiId: input.roiId} : {}),
      ...(input.modelId ? {modelId: input.modelId} : {}),
      ...(sanitizeMeta(input.meta) ? {meta: sanitizeMeta(input.meta)} : {}),
    };
    this.entries.push(entry);
    this.pendingAdds.set(entry.id, entry);
    this.pendingDeletes.delete(entry.id);
    const evicted = this.enforceCapacity();
    for (const id of evicted) {
      this.pendingAdds.delete(id);
      this.pendingDeletes.add(id);
    }
    this.publish();
    this.scheduleFlush();
    return entry;
  }

  startSpan(base: Omit<LogInput, 'durationMs'>): LogSpan {
    const startedAt = monotonicNow();
    let settled: LogEntry | undefined;
    return {
      startedAt,
      elapsedMs: () => roundMs(monotonicNow() - startedAt),
      end: (patch) => {
        if (settled) return settled;
        const durationMs = patch?.durationMs ?? roundMs(monotonicNow() - startedAt);
        settled = this.record({
          ...base,
          ...patch,
          meta: patch?.meta ? {...base.meta, ...patch.meta} : base.meta,
          durationMs,
        });
        return settled;
      },
    };
  }

  recordTransition(t: RuntimeTransition): LogEntry {
    return this.record({
      level: 'warn',
      category: 'runtime',
      event: `runtime.${t.domain}.${t.kind}`,
      messageZh: `${t.fromRuntime} → ${t.toRuntime}（${t.reasonCode}）`,
      messageEn: `${t.fromRuntime} -> ${t.toRuntime} (${t.reasonCode})`,
      warningZh: t.warningZh,
      warningEn: t.warningEn,
      guidanceZh: t.guidanceZh,
      guidanceEn: t.guidanceEn,
      durationMs: t.durationMs,
      fromState: t.fromRuntime,
      toState: t.toRuntime,
      taskId: t.taskId,
      fileId: t.fileId,
      shardId: t.shardId,
      timestamp: t.timestamp,
      meta: {
        domain: t.domain,
        kind: t.kind,
        phase: t.phase,
        fromDevice: t.fromDevice,
        toDevice: t.toDevice,
        reasonCode: t.reasonCode,
        reasonDetail: t.reasonDetail,
        adapter: t.adapter,
        modelName: t.modelName,
      },
    });
  }

  flushNow(): Promise<void> {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.disablePersistence || this.persistenceDegraded || !this.idbFactory) {
      return Promise.resolve();
    }
    if (!this.pendingAdds.size && !this.pendingDeletes.size && !this.pendingWipe) {
      return this.ioQueue;
    }
    const gen = this.generation;
    const adds = [...this.pendingAdds.values()];
    const deletes = [...this.pendingDeletes.values()];
    const wipeFirst = this.pendingWipe;
    this.pendingAdds.clear();
    this.pendingDeletes.clear();
    this.pendingWipe = false;

    const task = this.ioQueue.then(async () => {
      if (this.persistenceDegraded) return;
      if (gen !== this.generation && !wipeFirst) return;
      let db: IDBDatabase | undefined;
      try {
        db = await openLogDb(this.idbFactory!, this.dbName);
        if (gen !== this.generation && !wipeFirst) return;
        await commitBatchToDb(db, adds, deletes, wipeFirst);
      } catch (e) {
        if (gen === this.generation) this.degradePersistence(e);
      } finally {
        db?.close();
      }
    });
    this.ioQueue = task.catch(() => {});
    return task;
  }

  async clear(): Promise<void> {
    this.generation++;
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.entries = [];
    this.pendingAdds.clear();
    this.pendingDeletes.clear();
    this.pendingWipe = !this.disablePersistence && !this.persistenceDegraded && !!this.idbFactory;
    this.publish();
    try {
      this.broadcast?.postMessage({clear: true, sessionId: this.sessionId});
    } catch {
      /* Ignore broadcast error. */
    }
    if (this.pendingWipe) await this.flushNow();
  }

  close() {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    try {
      this.broadcast?.close();
    } catch {
      /* Ignore close error. */
    }
    this.broadcast = undefined;
  }
}

export function logs(): RuntimeLogStore {
  const g = globalThis as typeof globalThis & {__deskLogs?: RuntimeLogStore};
  return (g.__deskLogs ??= new RuntimeLogStore());
}
