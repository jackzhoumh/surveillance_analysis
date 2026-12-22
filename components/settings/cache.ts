/** Structured settings are committed with per-writer receipts and a reset generation. */
const DATABASE = 'surveillance-settings-v2',
  TAB = 'surv:v2:tab';
type Values = Record<string, any>;
interface State {
  epoch: string;
  values: Values;
  receipts: Record<string, number>;
}
interface Edit {
  key: string;
  field?: string;
  remove?: boolean;
  value: any;
  writer: string;
  revision: number;
}
const empty = (epoch = 'initial'): State => ({epoch, values: {}, receipts: {}});
const object = (v: any) => v !== null && typeof v === 'object' && !Array.isArray(v);
function valid(s: any): s is State {
  return object(s) && typeof s.epoch === 'string' && object(s.values) && object(s.receipts);
}
function apply(base: State, edits: Edit[]): State {
  const s = {...base, values: {...base.values}, receipts: {...base.receipts}};
  for (const e of edits) {
    if (
      ['__proto__', 'constructor', 'prototype'].includes(e.key) ||
      typeof e.writer !== 'string' ||
      !Number.isSafeInteger(e.revision)
    )
      continue;
    if (e.revision <= (s.receipts[e.writer] ?? 0)) continue;
    if (e.field === undefined) s.values[e.key] = e.value;
    else {
      const group = {...s.values[e.key]};
      if (e.remove) delete group[e.field];
      else
        Object.defineProperty(group, e.field, {
          value: e.value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      s.values[e.key] = group;
    }
    s.receipts[e.writer] = e.revision;
  }
  return s;
}
function legacy() {
  const values: Values = {};
  for (const k of ['preferences', 'params', 'regions'])
    try {
      const raw = localStorage.getItem('surv:v1:' + k);
      if (raw !== null) values[k] = JSON.parse(raw);
    } catch {}
  return values;
}
function openDB(create = true): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DATABASE, 1);
    let expired = false;
    const fail = () => {
      expired = true;
      clearTimeout(timer);
      reject(Error('设置数据库不可用'));
    };
    const timer = setTimeout(fail, 1500);
    r.onupgradeneeded = () => {
      if (expired || !create) r.transaction?.abort();
      else r.result.createObjectStore('settings');
    };
    r.onsuccess = () => {
      clearTimeout(timer);
      if (expired) r.result.close();
      else resolve(r.result);
    };
    r.onerror = r.onblocked = fail;
  });
}
function transaction(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  visit: (state: State | undefined, handle: any, store: IDBObjectStore) => void,
) {
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction('settings', mode),
      store = tx.objectStore('settings');
    const timer = setTimeout(() => {
      try {
        tx.abort();
      } catch {}
      reject(Error('设置事务超时'));
    }, 2000);
    tx.onabort = () => {
      clearTimeout(timer);
      reject(tx.error ?? Error('设置事务中断'));
    };
    tx.oncomplete = () => {
      clearTimeout(timer);
      resolve();
    };
    const state = store.get('state'),
      dir = store.get('directory');
    dir.onsuccess = () => {
      try {
        visit(valid(state.result) ? state.result : undefined, dir.result, store);
      } catch {
        tx.abort();
      }
    };
  });
}
/** The password gate reads a separate appearance projection and never opens a model handle. */
export async function readAppearance(): Promise<unknown> {
  let tab: any, previous: unknown;
  try {
    tab = JSON.parse(sessionStorage.getItem(TAB) ?? 'null');
  } catch {}
  try {
    previous = JSON.parse(localStorage.getItem('surv:v1:preferences') ?? 'null');
  } catch {}
  const base = valid(tab?.base) ? tab.base : undefined;
  const edits: Edit[] = Array.isArray(tab?.edits)
    ? tab.edits.filter((v: any) => v?.key === 'preferences')
    : [];
  const local = base
    ? apply(
        {
          epoch: base.epoch,
          values: {preferences: base.values.preferences},
          receipts: base.receipts,
        },
        edits,
      ).values.preferences
    : previous;
  let db: IDBDatabase | undefined;
  try {
    db = await openDB(false);
    const projection = await new Promise<State | undefined>((resolve, reject) => {
      const tx = db!.transaction('settings', 'readonly'),
        r = tx.objectStore('settings').get('appearance');
      const timer = setTimeout(() => {
        try {
          tx.abort();
        } catch {}
        reject(Error('外观读取超时'));
      }, 2000);
      tx.oncomplete = () => {
        clearTimeout(timer);
        resolve(valid(r.result) ? r.result : undefined);
      };
      tx.onabort = () => {
        clearTimeout(timer);
        reject(tx.error);
      };
    });
    if (!projection || tab?.resetFrom === projection.epoch) return local;
    return base?.epoch === projection.epoch
      ? apply(projection, edits).values.preferences
      : projection.values.preferences;
  } catch {
    return local;
  } finally {
    db?.close();
  }
}
export class SettingsStore {
  private base: State = empty();
  private migrated: Values = {};
  private edits: Edit[] = [];
  private resetFrom?: string;
  private listeners = new Set<() => void>();
  private queue: Promise<void> = Promise.resolve();
  private revision = 0;
  private writer = crypto.randomUUID();
  private generation = 0;
  private broadcast?: BroadcastChannel;
  private handleEdit?: {epoch: string; handle: FileSystemDirectoryHandle | null};
  private readyWork?: Promise<void>;
  directory?: FileSystemDirectoryHandle;
  location: 'IndexedDB' | '标签页缓存' | '页面内存' = '页面内存';
  lastFlushMs = 0;
  lastFlushError?: string;
  values: Values = {};
  tick = 0;
  get epoch() {
    return this.base.epoch;
  }
  get version() {
    return this.tick;
  }
  subscribe = (f: () => void) => {
    this.listeners.add(f);
    return () => {
      this.listeners.delete(f);
    };
  };
  snapshot = () => this.tick;
  private publish() {
    this.values = apply(this.base, this.edits).values;
    this.tick++;
    for (const fn of this.listeners) fn();
  }
  private tab(keep: boolean) {
    try {
      if (keep)
        sessionStorage.setItem(
          TAB,
          JSON.stringify({base: this.base, edits: this.edits, resetFrom: this.resetFrom}),
        );
      else sessionStorage.removeItem(TAB);
      return true;
    } catch {
      return false;
    }
  }
  ready() {
    if (!this.readyWork) {
      this.migrated = legacy();
      this.base.values = this.migrated;
      try {
        const t = JSON.parse(sessionStorage.getItem(TAB) ?? 'null');
        if (valid(t?.base)) {
          this.base = t.base;
          this.edits = Array.isArray(t.edits)
            ? t.edits.filter(
                (e: any) =>
                  typeof e.key === 'string' &&
                  typeof e.writer === 'string' &&
                  Number.isSafeInteger(e.revision),
              )
            : [];
          this.resetFrom = t.resetFrom;
        }
      } catch {}
      try {
        this.broadcast = new BroadcastChannel(DATABASE);
        this.broadcast.onmessage = ({data}) => {
          if (data?.reset && data.reset !== this.epoch) {
            this.clearLocal(data.reset);
            this.schedule();
          }
        };
      } catch {}
      window.addEventListener('pagehide', () => {
        if (this.edits.length || this.resetFrom) this.tab(true);
      });
      this.publish();
      this.readyWork = this.schedule();
    }
    return this.readyWork;
  }
  get<T>(key: string, fallback: T): T {
    if (!Object.hasOwn(this.values, key)) return fallback;
    const v = this.values[key];
    if (v == null) return fallback;
    if (
      fallback != null &&
      (typeof v !== typeof fallback || Array.isArray(v) !== Array.isArray(fallback))
    )
      return fallback;
    if (typeof v === 'number' && !Number.isFinite(v)) return fallback;
    return v as T;
  }
  private batching = false;
  /** Commit field-level edits made by one Apply action in a single transaction. */
  batch(edit: () => void) {
    if (this.batching) return edit();
    const revision = this.revision;
    this.batching = true;
    try {
      edit();
    } finally {
      this.batching = false;
      if (revision !== this.revision) this.commitEdits();
    }
  }
  set<T>(key: string, value: T, before?: T) {
    const old = before === undefined ? this.values[key] : before;
    if (JSON.stringify(old) === JSON.stringify(value)) return;
    const fields =
      (key === 'preferences' || key === 'params') && object(old) && object(value)
        ? [...new Set([...Object.keys(value), ...Object.keys(old)])].filter(
            (k) => JSON.stringify((value as any)[k]) !== JSON.stringify(old[k]),
          )
        : undefined;
    const add = (v: any, field?: string) =>
      this.edits.push({
        key,
        field,
        remove: field !== undefined && !Object.hasOwn(value as object, field),
        value: structuredClone(v),
        writer: this.writer,
        revision: ++this.revision,
      });
    if (fields) for (const f of fields) add((value as any)[f], f);
    else add(value);
    if (!this.batching) this.commitEdits();
  }
  private commitEdits() {
    this.publish();
    this.tab(true);
    void this.schedule();
  }
  setDirectory(handle: FileSystemDirectoryHandle | null, name = handle?.name ?? '') {
    this.directory = handle ?? undefined;
    this.handleEdit = {epoch: this.epoch, handle};
    this.set('directoryName', name);
    this.publish();
    return this.schedule();
  }
  private clearLocal(epoch: string) {
    this.migrated = {};
    this.generation++;
    this.resetFrom = this.resetFrom ?? this.epoch;
    this.base = empty(epoch);
    this.edits = [];
    this.directory = undefined;
    this.handleEdit = {epoch, handle: null};
    for (const k of ['preferences', 'params', 'regions', 'model'])
      try {
        localStorage.removeItem('surv:v1:' + k);
      } catch {}
    this.tab(true);
    this.publish();
  }
  reset() {
    this.clearLocal(crypto.randomUUID());
    this.broadcast?.postMessage({reset: this.epoch});
    return this.schedule();
  }
  private schedule() {
    const result = this.queue.then(() => this.flush());
    this.queue = result.catch(() => {});
    return result;
  }
  private async flush() {
    const generation = this.generation,
      local = this.base,
      edits = this.edits.slice(),
      reset = this.resetFrom,
      handleEdit = this.handleEdit;
    let db: IDBDatabase | undefined,
      resolved = local,
      handle = this.directory,
      foreign = false;
    const merge = (raw: State | undefined, stored: any) => {
      foreign = !!raw && raw.epoch !== local.epoch && raw.epoch !== reset;
      const baseline =
        raw?.epoch === 'initial' ? {...raw, values: {...this.migrated, ...raw.values}} : raw;
      resolved = foreign ? raw! : apply(reset ? local : (baseline ?? local), edits);
      handle =
        !foreign && handleEdit
          ? (handleEdit.handle ?? undefined)
          : stored?.epoch === resolved.epoch
            ? stored.handle
            : undefined;
    };
    const flushStart =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    let location: typeof this.location = 'IndexedDB';
    let idbFailure: unknown;
    try {
      db = await openDB();
      if (generation !== this.generation) return;
      await transaction(db, 'readwrite', (raw, stored, store) => {
        if (generation !== this.generation) return;
        merge(raw, stored);
        store.put(resolved, 'state');
        store.put(
          {
            epoch: resolved.epoch,
            receipts: resolved.receipts,
            values: {preferences: resolved.values.preferences},
          },
          'appearance',
        );
        if (!foreign && handleEdit) {
          if (handleEdit.handle) store.put(handleEdit, 'directory');
          else store.delete('directory');
        }
      });
      if (generation !== this.generation) return;
      this.resetFrom = undefined;
      if (handleEdit === this.handleEdit) this.handleEdit = undefined;
      this.edits = foreign
        ? []
        : this.edits.filter((e) => e.revision > (resolved.receipts[e.writer] ?? 0));
    } catch (err) {
      idbFailure = err;
      if (generation !== this.generation) return;
      if (db)
        try {
          await transaction(db, 'readonly', (raw, stored) => merge(raw, stored));
        } catch {}
      if (generation !== this.generation) return;
      if (foreign) {
        this.resetFrom = undefined;
        this.handleEdit = undefined;
        this.edits = [];
      }
      this.base = resolved;
      location = this.tab(true) ? '标签页缓存' : '页面内存';
    } finally {
      db?.close();
    }
    if (generation !== this.generation) return;
    this.base = resolved;
    if (this.handleEdit === undefined || this.handleEdit === handleEdit) this.directory = handle;
    this.location = location;
    this.lastFlushMs =
      (typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now()) - flushStart;
    this.lastFlushError =
      idbFailure instanceof Error
        ? idbFailure.message
        : idbFailure != null
          ? String(idbFailure)
          : undefined;
    if (location === 'IndexedDB') this.tab(!!this.edits.length || !!this.resetFrom);
    this.publish();
  }
}
export function settings(): SettingsStore {
  const scope = globalThis as typeof globalThis & {__deskSettings?: SettingsStore};
  return (scope.__deskSettings ??= new SettingsStore());
}
