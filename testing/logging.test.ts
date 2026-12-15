import test from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeLogStore, sanitizeMeta} from '../components/logging/store.ts';
import {
  buildRuntimeTransition,
  formatDurationMs,
  sanitizeLogText,
  transitionDedupeKey,
} from '../components/logging/warnings.ts';
import {formatLogsAsJson, formatLogsAsText} from '../components/logging/export.ts';
import {MotionComputer} from '../components/analysis/motion/webgpu.ts';
import type {Region} from '../components/contracts/types';

function createMemoryIdb(opts: {failOpen?: boolean; failWrite?: boolean} = {}) {
  const tables = new Map<string, Map<string, any>>();
  const factory: any = {
    open(name: string) {
      const req: any = {};
      if (opts.failOpen) {
        queueMicrotask(() => {
          req.error = new Error('IDB blocked');
          req.onerror?.();
        });
        return req;
      }
      let storeMap = tables.get(name);
      const needsUpgrade = !storeMap;
      if (!storeMap) {
        storeMap = new Map();
        tables.set(name, storeMap);
      }
      const db: any = {
        objectStoreNames: {
          contains: (s: string) => s === 'entries' && !needsUpgrade,
        },
        createObjectStore: () => ({}),
        close: () => {},
        transaction(_storeName: string, mode: string) {
          const tx: any = {error: null};
          let pendingReq: any = null;
          tx.abort = () => {
            tx.onabort?.();
          };
          tx.objectStore = () => ({
            getAll() {
              const r: any = {result: [...storeMap!.values()].map((v) => structuredClone(v))};
              pendingReq = r;
              return r;
            },
            clear() {
              storeMap!.clear();
            },
            delete(k: string) {
              storeMap!.delete(k);
            },
            put(v: any) {
              if (opts.failWrite && mode === 'readwrite') {
                throw new Error('QuotaExceededError');
              }
              storeMap!.set(v.id, structuredClone(v));
            },
          });
          queueMicrotask(() => {
            if (opts.failWrite && mode === 'readwrite') {
              tx.error = new Error('QuotaExceededError');
              tx.onabort?.();
              return;
            }
            if (pendingReq?.onsuccess) pendingReq.onsuccess();
            tx.oncomplete?.();
          });
          return tx;
        },
      };
      req.result = db;
      queueMicrotask(() => {
        if (needsUpgrade) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
  return {factory: factory as IDBFactory, tables};
}

test('RuntimeLogStore records actions, state transitions, spans with durations, and sanitizes sensitive fields', () => {
  const store = new RuntimeLogStore({disablePersistence: true});
  let notifications = 0;
  const unsub = store.subscribe(() => notifications++);

  const sampleMacPath = ['', 'Users', 'tester', 'private', 'file.mp4'].join('/');
  const sampleLinuxPath = ['', 'home', 'demo', 'data.mp4'].join('/');
  const span = store.startSpan({
    level: 'action',
    category: 'files',
    event: 'files.import.folder',
    messageZh: '扫描文件夹',
    messageEn: 'Scan folder',
    meta: {
      fileName: 'clip_01.mp4',
      password: 'super-secret-password',
      authToken: 'tok-123',
      detail: 'error at ' + sampleMacPath,
    },
  });
  const entry = span.end({
    durationMs: 42.36,
    fromState: 'idle',
    toState: 'indexed',
  });
  unsub();

  assert.equal(notifications, 1);
  assert.equal(entry.durationMs, 42.4);
  assert.equal(entry.fromState, 'idle');
  assert.equal(entry.toState, 'indexed');
  assert.equal(entry.meta?.fileName, 'clip_01.mp4');
  assert.equal(entry.meta?.password, undefined);
  assert.equal(entry.meta?.authToken, undefined);
  assert.equal(entry.meta?.detail, 'error at [local]');
  assert.equal(sanitizeMeta({secretKey: 'abc', count: 3})?.secretKey, undefined);
  assert.equal(sanitizeLogText('failed in ' + sampleLinuxPath), 'failed in [local]');
});

test('RuntimeLogStore evicts oldest normal entries while retaining runtime warnings up to capacity', () => {
  const store = new RuntimeLogStore({
    disablePersistence: true,
    maxEntries: 25,
    maxWarnings: 10,
  });

  const warn = buildRuntimeTransition({
    domain: 'inference',
    kind: 'gpu_to_cpu',
    phase: 'runtime',
    fromRuntime: 'WebGPU / ORT',
    toRuntime: 'CPU / WASM（GPU 回退）',
    fromDevice: 'gpu',
    toDevice: 'cpu',
    reasonCode: 'device_lost',
    durationMs: 31.2,
    modelName: 'NanoDet-Plus',
  });
  store.recordTransition(warn);

  for (let i = 0; i < 40; i++) {
    store.record({
      level: 'action',
      category: 'ui',
      event: 'ui.click',
      messageZh: `点击 ${i}`,
      messageEn: `Click ${i}`,
    });
  }

  const snap = store.getSnapshot();
  assert.equal(snap.entries.length, 25);
  assert.equal(snap.warningCount, 1);
  assert.ok(snap.entries.some((e) => e.level === 'warn' && e.warningZh?.includes('警示：')));
});

test('RuntimeLogStore persists to IndexedDB, restores across instances, clears cleanly, and degrades gracefully on IDB errors', async () => {
  const idb = createMemoryIdb();
  const s1 = new RuntimeLogStore({indexedDB: idb.factory, flushDelayMs: 0});
  await s1.ready();
  assert.equal(s1.getSnapshot().storageLocation, 'IndexedDB');

  s1.record({
    level: 'action',
    category: 'playback',
    event: 'playback.play',
    messageZh: '开始播放',
    messageEn: 'Started playback',
    durationMs: 12.5,
  });
  await s1.flushNow();

  const s2 = new RuntimeLogStore({indexedDB: idb.factory, flushDelayMs: 0});
  await s2.ready();
  assert.equal(s2.getSnapshot().entries.length, 1);
  assert.equal(s2.getSnapshot().entries[0].event, 'playback.play');
  assert.equal(s2.getSnapshot().entries[0].durationMs, 12.5);

  await s2.clear();
  assert.equal(s2.getSnapshot().entries.length, 0);

  const s3 = new RuntimeLogStore({indexedDB: idb.factory, flushDelayMs: 0});
  await s3.ready();
  assert.equal(s3.getSnapshot().entries.length, 0);

  // Blocked IndexedDB must degrade independently to in-memory without throwing.
  const blocked = createMemoryIdb({failOpen: true});
  const s4 = new RuntimeLogStore({indexedDB: blocked.factory, flushDelayMs: 0});
  await s4.ready();
  assert.equal(s4.getSnapshot().storageLocation, '页面内存');
  assert.ok(s4.getSnapshot().warningCount >= 1);
  s4.record({
    level: 'action',
    category: 'ui',
    event: 'ui.theme.change',
    messageZh: '切换主题',
    messageEn: 'Changed theme',
  });
  assert.ok(s4.getSnapshot().entries.some((e) => e.event === 'ui.theme.change'));
  s1.close();
  s2.close();
  s3.close();
  s4.close();
});

test('buildRuntimeTransition generates bilingual warnings and guidance for all runtime switches and GPU fallbacks', () => {
  const cases = [
    buildRuntimeTransition({
      domain: 'inference',
      kind: 'runtime_switch',
      phase: 'init',
      fromRuntime: 'WebGPU / LiteRT',
      toRuntime: 'WebGPU / ORT',
      fromDevice: 'gpu',
      toDevice: 'gpu',
      reasonCode: 'operator_fallback',
      durationMs: 85.4,
      modelName: 'YOLOv10n',
    }),
    buildRuntimeTransition({
      domain: 'inference',
      kind: 'runtime_and_gpu',
      phase: 'runtime',
      fromRuntime: 'WebGPU / LiteRT',
      toRuntime: 'CPU / WASM',
      fromDevice: 'gpu',
      toDevice: 'cpu',
      reasonCode: 'device_lost',
      durationMs: 120.0,
      modelName: 'YOLOv10n',
    }),
    buildRuntimeTransition({
      domain: 'inference',
      kind: 'gpu_to_cpu',
      phase: 'init',
      fromRuntime: 'WebGPU / ORT',
      toRuntime: 'CPU / WASM',
      fromDevice: 'gpu',
      toDevice: 'cpu',
      reasonCode: 'shader_f16_unsupported',
      durationMs: 18.2,
    }),
    buildRuntimeTransition({
      domain: 'motion',
      kind: 'software_gpu',
      phase: 'init',
      fromRuntime: 'WebGPU (Hardware)',
      toRuntime: 'WebGPU（软件适配器）',
      reasonCode: 'software_adapter',
      adapter: 'SwiftShader',
      durationMs: 15.1,
    }),
    buildRuntimeTransition({
      domain: 'opencv',
      kind: 'opencv_fallback',
      phase: 'runtime',
      fromRuntime: 'OpenCV WASM',
      toRuntime: '纯结构校验',
      reasonCode: 'opencv_oom',
    }),
    buildRuntimeTransition({
      domain: 'decoder',
      kind: 'decoder_fallback',
      phase: 'runtime',
      fromRuntime: 'libmedia / WebCodecs',
      toRuntime: 'FFmpeg WASM',
      fromDevice: 'gpu',
      toDevice: 'cpu',
      reasonCode: 'webcodecs_decode_error',
      durationMs: 44.7,
    }),
    buildRuntimeTransition({
      domain: 'storage',
      kind: 'storage_fallback',
      phase: 'init',
      fromRuntime: 'IndexedDB',
      toRuntime: '标签页缓存',
      reasonCode: 'idb_unavailable',
    }),
  ];

  for (const c of cases) {
    assert.ok(c.warningZh.startsWith('警示：'), c.warningZh);
    assert.ok(c.warningEn.startsWith('Warning: '), c.warningEn);
    assert.ok(c.guidanceZh && c.guidanceZh.length > 5);
    assert.ok(c.guidanceEn && c.guidanceEn.length > 5);
  }
  assert.equal(formatDurationMs(8.34, 'zh-CN'), '8.3 ms');
  assert.equal(formatDurationMs(1250, 'en-US'), '1.25 s');
  assert.equal(
    transitionDedupeKey(cases[0]),
    'inference|runtime_switch|WebGPU / LiteRT|WebGPU / ORT|operator_fallback',
  );
});

test('MotionComputer produces zero transitions during steady-state normal frames and emits exactly one fallback warning when GPU is unavailable', async () => {
  const region: Region = {id: 'r1', number: 1, name: 'R1', enabled: true, x: 0, y: 0, w: 1, h: 1};
  const frameA = new Uint8ClampedArray(16 * 16 * 4);
  const frameB = new Uint8ClampedArray(16 * 16 * 4).fill(200);

  // Explicit CPU mode (user-chosen) emits zero fallback transitions.
  const cpuMotion = new MotionComputer(16, 16);
  await cpuMotion.initialize(false, {code: 'disabled_by_user'});
  assert.equal(cpuMotion.consumeTransitions(), undefined);
  for (let i = 0; i < 10; i++) {
    await cpuMotion.compare(frameA, frameB, [region], 55);
    assert.equal(cpuMotion.consumeTransitions(), undefined);
  }

  // Auto GPU requested when WebGPU API is absent emits exactly 1 gpu_to_cpu transition on init, then 0 during normal frames.
  const autoMotion = new MotionComputer(16, 16);
  await autoMotion.initialize(true);
  const initTransitions = autoMotion.consumeTransitions();
  assert.equal(initTransitions?.length, 1);
  assert.equal(initTransitions![0].kind, 'gpu_to_cpu');
  assert.ok(initTransitions![0].warningZh.includes('GPU'));
  for (let i = 0; i < 10; i++) {
    await autoMotion.compare(frameA, frameB, [region], 55);
    assert.equal(autoMotion.consumeTransitions(), undefined);
  }
});

test('formatLogsAsJson and formatLogsAsText include summaries, warning highlights, and durations', () => {
  const store = new RuntimeLogStore({disablePersistence: true});
  store.record({
    level: 'action',
    category: 'task',
    event: 'task.start',
    messageZh: '启动批量检测',
    messageEn: 'Started batch detection',
    taskId: 'task-001',
  });
  store.recordTransition(
    buildRuntimeTransition({
      domain: 'inference',
      kind: 'gpu_to_cpu',
      phase: 'runtime',
      fromRuntime: 'WebGPU / ORT',
      toRuntime: 'CPU / WASM（GPU 回退）',
      fromDevice: 'gpu',
      toDevice: 'cpu',
      reasonCode: 'device_lost',
      durationMs: 65.4,
      taskId: 'task-001',
      modelName: 'NanoDet-Plus',
    }),
  );

  const entries = store.getSnapshot().entries;
  const meta = {
    scope: 'all' as const,
    totalInStore: entries.length,
    storageLocation: 'IndexedDB' as const,
    exportedAt: '2026-12-09T15:00:00.000Z',
  };

  const json = JSON.parse(formatLogsAsJson(entries, 'zh-CN', meta));
  assert.equal(json.schema, 1);
  assert.equal(json.summary.exported, 2);
  assert.equal(json.summary.warnings, 1);
  assert.equal(json.summary.actions, 1);
  assert.equal(json.warnings.length, 1);
  assert.ok(json.warnings[0].warning.includes('警示：'));
  assert.equal(json.warnings[0].durationMs, 65.4);

  const textZh = formatLogsAsText(entries, 'zh-CN', meta);
  assert.ok(textZh.includes('Runtime 切换 / GPU 回退警示与错误汇总'));
  assert.ok(textZh.includes('警示：'));
  assert.ok(textZh.includes('65 ms') || textZh.includes('65.4 ms'));

  const textEn = formatLogsAsText(entries, 'en-US', meta);
  assert.ok(textEn.includes('Runtime Switch / GPU Fallback Warnings & Errors'));
  assert.ok(textEn.includes('Warning: '));
});
