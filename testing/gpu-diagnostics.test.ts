import assert from 'node:assert/strict';
import test from 'node:test';
import {DEFAULT_PARAMS, defaultParams} from '../config/defaults.ts';
import {
  clearAdapterBenchmarkCache,
  measureAdapterScores,
} from '../components/analysis/motion/adapter-benchmarks.ts';
import {
  waitForGpu,
  compareAdapterOptions,
  discoverAdapters,
  MotionComputer,
  probeAdapter,
  resolveSelectedAdapters,
  sanitizeDiagnosticDetail,
} from '../components/analysis/motion/webgpu.ts';
import {parameterErrors} from '../analyzer/common/parameters.ts';
import {allocate, estimateGpuMinimumBudgetMiB} from '../analyzer/common/resources.ts';
import {
  formatGpuDiagnosticSummary,
  formatWebcodecsDecodeStatus,
  gpuGuidance,
  gpuHeadline,
  gpuShortLabel,
  gpuStatusKind,
  mergeGpuDiagnostic,
  pickPrimaryGpuDiagnostic,
} from '../analyzer/common/gpu-diagnostics.ts';
import type {
  GpuDiagnostic,
  GpuReasonCode,
  GpuAdapterOption,
  ModelSpec,
  Recording,
} from '../components/contracts/types.ts';

function withGlobals(
  overrides: Partial<{isSecureContext: boolean; navigator: unknown}>,
  fn: () => Promise<void> | void,
) {
  const savedSecure = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext');
  const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  if ('isSecureContext' in overrides) {
    Object.defineProperty(globalThis, 'isSecureContext', {
      value: overrides.isSecureContext,
      configurable: true,
      writable: true,
    });
  }
  if ('navigator' in overrides) {
    Object.defineProperty(globalThis, 'navigator', {
      value: overrides.navigator,
      configurable: true,
      writable: true,
    });
  }
  const restore = () => {
    if (savedSecure) Object.defineProperty(globalThis, 'isSecureContext', savedSecure);
    else delete (globalThis as any).isSecureContext;
    if (savedNav) Object.defineProperty(globalThis, 'navigator', savedNav);
    else delete (globalThis as any).navigator;
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<void>).finally === 'function') {
      return (out as Promise<void>).finally(restore);
    }
    restore();
  } catch (e) {
    restore();
    throw e;
  }
}

test('probeAdapter distinguishes insecure_context, api_unsupported, no_adapter, fallback order, and software adapters', async () => {
  await withGlobals({isSecureContext: false, navigator: {}}, async () => {
    const res = await probeAdapter();
    assert.equal(res.adapter, null);
    assert.equal(res.diagnostic.code, 'insecure_context');
  });

  await withGlobals({isSecureContext: true, navigator: {}}, async () => {
    const res = await probeAdapter();
    assert.equal(res.adapter, null);
    assert.equal(res.diagnostic.code, 'api_unsupported');
  });

  const seenOpts: unknown[] = [];
  await withGlobals(
    {
      isSecureContext: true,
      navigator: {
        gpu: {
          async requestAdapter(opt?: unknown) {
            seenOpts.push(opt);
            if ((opt as any)?.featureLevel === 'compatibility') {
              return {
                info: {vendor: 'nvidia', architecture: 'blackwell', isFallbackAdapter: false},
              };
            }
            return null;
          },
        },
      },
    },
    async () => {
      const res = await probeAdapter();
      assert.ok(res.adapter);
      assert.equal(res.diagnostic.code, 'ready');
      assert.equal(res.diagnostic.adapter, 'nvidia / blackwell');
      assert.deepEqual(seenOpts, [
        {powerPreference: 'high-performance'},
        undefined,
        {featureLevel: 'compatibility'},
      ]);
    },
  );

  await withGlobals(
    {
      isSecureContext: true,
      navigator: {
        gpu: {
          async requestAdapter() {
            return {
              info: {vendor: 'google', architecture: 'swiftshader', isFallbackAdapter: true},
            };
          },
        },
      },
    },
    async () => {
      const res = await probeAdapter();
      assert.ok(res.adapter);
      assert.equal(res.diagnostic.code, 'software_adapter');
    },
  );

  await withGlobals(
    {
      isSecureContext: true,
      navigator: {
        gpu: {
          async requestAdapter() {
            return null;
          },
        },
      },
    },
    async () => {
      const res = await probeAdapter();
      assert.equal(res.adapter, null);
      assert.equal(res.diagnostic.code, 'no_adapter');
    },
  );
});

test('MotionComputer preserves pre-flight reasons and classifies initialization failures without swallowing them', async () => {
  const m1 = new MotionComputer(32, 32);
  await m1.initialize(false, {code: 'budget_exceeded', requiredMiB: 512, limitMiB: 384});
  assert.equal(m1.backend, 'CPU');
  assert.equal(m1.diagnostic.code, 'budget_exceeded');
  assert.equal(m1.diagnostic.requiredMiB, 512);

  await withGlobals(
    {
      isSecureContext: true,
      navigator: {
        gpu: {
          async requestAdapter() {
            return {
              info: {vendor: 'nvidia', architecture: 'blackwell', isFallbackAdapter: false},
              async requestDevice() {
                const syntheticPath = ['', 'home', 'demo', 'secret', 'file.ts'].join('/');
                throw new Error(`Failed at ${syntheticPath}: device unavailable`);
              },
            };
          },
        },
      },
    },
    async () => {
      const m2 = new MotionComputer(32, 32);
      await m2.initialize(true);
      assert.equal(m2.backend, 'CPU');
      assert.equal(m2.diagnostic.code, 'init_failed');
      assert.ok(m2.diagnostic.detail);
      assert.doesNotMatch(m2.diagnostic.detail!, /secret\/file\.ts/);
    },
  );
});

test('sanitizeDiagnosticDetail strips local file paths and bounds length', () => {
  const unixUri = ['file://', 'home', 'demo', 'private', 'video.mp4'].join('/');
  const winPath = ['C:', 'Users', 'demo', 'a.onnx'].join('\\');
  const sanitized = sanitizeDiagnosticDetail(new Error(`Error loading ${unixUri} and ${winPath}`));
  assert.ok(sanitized);
  assert.doesNotMatch(sanitized!, /private\/video\.mp4|a\.onnx/);
  assert.match(sanitized!, /\[local\]/);
  const longText = sanitizeDiagnosticDetail('x'.repeat(250));
  assert.ok(longText && longText.length <= 140);
});

test('allocate records structured gpuReason for CPU-only mode and tight memory budgets', () => {
  const files = [
    {
      info: {width: 640, height: 360, duration: 8, fps: 10},
      keys: [{time: 0, pos: 0}],
      times: Float64Array.from({length: 80}, (_, i) => i * 0.1),
    },
  ] as Recording[];
  const model = {size: 416, byteLength: 1031424} as ModelSpec;

  const autoUnlimited = allocate(files, model, {...DEFAULT_PARAMS, maxMemoryMiB: 0});
  assert.equal(autoUnlimited.gpu, true);
  assert.equal(autoUnlimited.gpuReason, undefined);

  const cpuOnly = allocate(files, model, {...DEFAULT_PARAMS, accelerator: 'cpu'});
  assert.equal(cpuOnly.gpu, false);
  assert.deepEqual(cpuOnly.gpuReason, {code: 'disabled_by_user'});

  const floorMiB = estimateGpuMinimumBudgetMiB(files, model, DEFAULT_PARAMS);
  assert.ok(floorMiB > 256);
  const tight = allocate(files, model, {...DEFAULT_PARAMS, maxMemoryMiB: floorMiB - 32});
  assert.equal(tight.gpu, false);
  assert.equal(tight.gpuReason?.code, 'budget_exceeded');
  assert.equal(tight.gpuReason?.requiredMiB, floorMiB);
  assert.equal(tight.gpuReason?.limitMiB, floorMiB - 32);

  const enough = allocate(files, model, {...DEFAULT_PARAMS, maxMemoryMiB: floorMiB});
  assert.equal(enough.gpu, true);
  assert.equal(enough.gpuReason, undefined);
});

test('GPU diagnostic prioritization and bilingual formatting cover every reason code accurately', () => {
  const allCodes: GpuReasonCode[] = [
    'ready',
    'software_adapter',
    'disabled_by_user',
    'insecure_context',
    'api_unsupported',
    'no_adapter',
    'budget_exceeded',
    'operator_fallback',
    'device_lost',
    'init_failed',
  ];
  for (const code of allCodes) {
    const diag: GpuDiagnostic = {
      code,
      adapter: code === 'ready' ? 'nvidia / blackwell' : undefined,
      webglHardware: code === 'no_adapter',
      webglRenderer: code === 'no_adapter' ? 'ANGLE (NVIDIA RTX 5060)' : undefined,
      requiredMiB: code === 'budget_exceeded' ? 420 : undefined,
      limitMiB: code === 'budget_exceeded' ? 384 : undefined,
    };
    for (const locale of ['zh-CN', 'en-US'] as const) {
      assert.ok(gpuShortLabel(diag, locale, {isLinux: true, browserHint: 'edge'}).length > 0);
      assert.ok(gpuHeadline(diag, locale, {isLinux: true, browserHint: 'edge'}).length > 0);
      assert.ok(gpuGuidance(diag, locale, {isLinux: true, browserHint: 'edge'}).length > 0);
    }
  }

  assert.equal(gpuStatusKind({code: 'ready'}), 'ok');
  assert.equal(gpuStatusKind({code: 'disabled_by_user'}), 'off');
  assert.equal(gpuStatusKind({code: 'no_adapter'}), 'warn');

  // Linux Edge hardware WebGL + no WebGPU adapter points directly to Vulkan flag.
  const noAdapterLinux: GpuDiagnostic = {
    code: 'no_adapter',
    webglHardware: true,
    webglRenderer: 'ANGLE (NVIDIA RTX 5060)',
  };
  assert.equal(
    gpuShortLabel(noAdapterLinux, 'zh-CN', {isLinux: true, browserHint: 'edge'}),
    '未启 Vulkan',
  );
  assert.match(
    gpuGuidance(noAdapterLinux, 'zh-CN', {isLinux: true, browserHint: 'edge'}),
    /edge:\/\/flags\/#enable-vulkan/,
  );
  assert.match(
    gpuGuidance({code: 'api_unsupported'}, 'en-US', {isLinux: true, browserHint: 'firefox'}),
    /dom\.webgpu\.enabled/,
  );

  // Priority prefers runtime failure / fallback over ready.
  const picked = pickPrimaryGpuDiagnostic({code: 'ready'}, {code: 'operator_fallback'});
  assert.equal(picked?.code, 'operator_fallback');
  assert.equal(mergeGpuDiagnostic({code: 'ready'}, {code: 'device_lost'})?.code, 'device_lost');

  const summary = formatGpuDiagnosticSummary(
    {
      motion: {code: 'ready', adapter: 'nvidia / blackwell'},
      inference: {code: 'operator_fallback'},
    },
    'zh-CN',
    {isLinux: true, browserHint: 'edge'},
  );
  assert.ok(summary.some((l) => l.includes('运动：')));
  assert.ok(summary.some((l) => l.includes('识别：')));

  assert.match(formatWebcodecsDecodeStatus('software_only', true, 'zh-CN'), /VA-API|软解/);
  assert.match(formatWebcodecsDecodeStatus('supported', true, 'en-US'), /available/);
});

test('LiteRT selection keeps searching after a software or unidentified adapter', async () => {
  const software = {info: {vendor: 'google', description: 'SwiftShader', isFallbackAdapter: true}};
  const unknown = {info: {}};
  const physical = {info: {vendor: 'intel', architecture: 'xe', isFallbackAdapter: false}};
  const adapters = [software, unknown, physical];
  await withGlobals(
    {isSecureContext: true, navigator: {gpu: {requestAdapter: async () => adapters.shift()}}},
    async () => {
      const chosen = await probeAdapter(true);
      assert.equal(chosen.adapter, physical);
      assert.equal(chosen.diagnostic.code, 'ready');
    },
  );
});

test('GPU scores are reused, shared by concurrent probes, and refreshed at 30 days', async (t) => {
  clearAdapterBenchmarkCache();
  let now = Date.UTC(2026, 0, 1);
  t.mock.method(Date, 'now', () => now);
  let runs = 0;
  const ids = ['fast', 'slow'];
  const measure = async (id: string) => {
    runs++;
    return id === 'fast' ? 112 : 100;
  };
  const probe = (environment = 'hardware-a', refresh = false) =>
    measureAdapterScores(environment, ids, measure, refresh);
  const expected = new Map([['fast', 112], ['slow', 100]]);
  assert.deepEqual(await Promise.all([probe(), probe()]), [expected, expected]);
  assert.equal(runs, 2);
  now += 30 * 24 * 60 * 60 * 1000 - 1;
  assert.deepEqual(await probe(), expected);
  assert.equal(runs, 2);
  now++;
  assert.deepEqual(await probe(), expected);
  assert.equal(runs, 4);
  assert.deepEqual(await probe('hardware-a', true), expected);
  assert.equal(runs, 6);
  assert.deepEqual(await probe('hardware-b'), expected);
  assert.equal(runs, 8);
  clearAdapterBenchmarkCache();
});

test('clearing the GPU score cache prevents an in-flight measurement from repopulating it', async () => {
  clearAdapterBenchmarkCache();
  let finish!: (score: number) => void;
  const measurement = new Promise<number>((resolve) => { finish = resolve; });
  const pending = measureAdapterScores('hardware-a', ['gpu'], () => measurement);
  clearAdapterBenchmarkCache();
  finish(100);
  assert.equal((await pending).size, 0);
  const next = await measureAdapterScores('hardware-a', ['gpu'], async () => 112);
  assert.equal(next.get('gpu'), 112);
  clearAdapterBenchmarkCache();
});

test('a selected GPU target cannot silently bind a different card', async () => {
  const other = {info: {vendor: 'intel', architecture: 'xe'}};
  const target: GpuAdapterOption = {
    id: 'nvidia|blackwell|hw',
    label: 'NVIDIA',
    rank: 0,
    hasF16: false,
    software: false,
    tier: 'high-performance',
    requestOptions: {powerPreference: 'high-performance'},
  };
  await withGlobals(
    {isSecureContext: true, navigator: {gpu: {requestAdapter: async () => other}}},
    async () => {
      const unavailable = await probeAdapter(false, target);
      assert.equal(unavailable.adapter, null);
      assert.equal(unavailable.diagnostic.code, 'no_adapter');
      assert.equal((await probeAdapter()).adapter, other);
    },
  );
});

test('discoverAdapters ranks strongest discrete GPU first even when iGPU exposes larger limits, and resolveSelectedAdapters handles all/strongest/custom/fallback', async () => {
  clearAdapterBenchmarkCache();
  const nvidia = {
    info: {vendor: 'nvidia', architecture: 'blackwell', isFallbackAdapter: false},
    limits: {maxStorageBufferBindingSize: 2147483644, maxComputeInvocationsPerWorkgroup: 1024},
    features: new Set(['subgroups']),
  };
  const intel = {
    info: {vendor: 'intel', architecture: 'gen-12lp', isFallbackAdapter: false},
    limits: {maxStorageBufferBindingSize: 4294967292, maxComputeInvocationsPerWorkgroup: 1024},
    features: new Set(['subgroups', 'shader-f16', 'timestamp-query']),
  };
  await withGlobals(
    {
      isSecureContext: true,
      navigator: {
        gpu: {
          async requestAdapter(opt?: any) {
            if (opt?.powerPreference === 'low-power') return intel;
            return nvidia;
          },
        },
      },
    },
    async () => {
      const res = await discoverAdapters({benchmark: false});
      assert.equal(res.diagnostic.code, 'ready');
      assert.equal(res.adapters.length, 2);
      assert.equal(res.adapters[0].vendor, 'nvidia');
      assert.equal(res.adapters[0].rank, 0);
      assert.equal(res.adapters[0].hasF16, false);
      assert.equal(res.adapters[1].vendor, 'intel');
      assert.equal(res.adapters[1].rank, 1);
      assert.equal(res.adapters[1].hasF16, true);

      // Default 'all' loads both GPUs ordered strongest-first.
      const all = resolveSelectedAdapters(res.adapters, 'all');
      assert.deepEqual(
        all.adapters.map((a) => a.vendor),
        ['nvidia', 'intel'],
      );
      assert.equal(all.fallbackUsed, false);

      // 'strongest' picks rank #0 only.
      const best = resolveSelectedAdapters(res.adapters, 'strongest');
      assert.deepEqual(
        best.adapters.map((a) => a.vendor),
        ['nvidia'],
      );

      // Explicit single GPU switches cleanly to Intel.
      const onlyIntel = resolveSelectedAdapters(res.adapters, [res.adapters[1].id]);
      assert.deepEqual(
        onlyIntel.adapters.map((a) => a.vendor),
        ['intel'],
      );

      // Missing saved GPU ID automatically falls back to strongest available GPU.
      const stale = resolveSelectedAdapters(res.adapters, ['amd|rdna3|hw']);
      assert.equal(stale.fallbackUsed, true);
      assert.deepEqual(
        stale.adapters.map((a) => a.vendor),
        ['nvidia'],
      );

      // allocate() admits both GPUs under default 'all' with ample threads & memory,
      // while keeping strongest GPU only under tight thread or memory caps.
      const files = [
        {
          info: {width: 640, height: 360, duration: 60, fps: 10},
          keys: [{time: 0, pos: 0}],
          times: Float64Array.from({length: 600}, (_, i) => i * 0.1),
        },
      ] as Recording[];
      const model = {size: 416, byteLength: 1031424} as ModelSpec;
      const dual = allocate(files, model, {...DEFAULT_PARAMS,maxCpuCores:4}, {cpuCores:24,gpuAdapters:res.adapters});
      assert.equal(dual.cpuLimit,4);
      assert.equal(dual.uiReservedThreads,1);
      assert.deepEqual(dual.loadedGpus?.map(g=>g.vendor),['nvidia','intel']);
      const single=allocate(files,model,{...DEFAULT_PARAMS,gpuSelection:[res.adapters[1].id]},{cpuCores:24,gpuAdapters:res.adapters});
      assert.deepEqual(single.loadedGpus?.map(g=>g.vendor),['intel']);
      const measured = res.adapters
        .map((opt) => ({opt: {...opt, score: opt.vendor === 'intel' ? 112 : 100}}))
        .sort(compareAdapterOptions)
        .map(({opt}, rank) => ({...opt, rank}));
      const strongest = resolveSelectedAdapters(measured, 'strongest');
      assert.deepEqual(strongest.adapters.map((a) => a.score), [112]);
      assert.deepEqual(strongest.candidates.map((a) => a.score), [112, 100]);
      assert.deepEqual(resolveSelectedAdapters(measured, [measured[1].id]).candidates.map((a) => a.score), [100]);
      const strongestPlan=allocate(files,model,{...DEFAULT_PARAMS,gpuSelection:'strongest'},{cpuCores:24,gpuAdapters:measured});
      assert.deepEqual(strongestPlan.loadedGpus?.map(g=>g.score),[112]);
      assert.equal(Object.keys(parameterErrors(DEFAULT_PARAMS)).length,0);
      assert.ok(parameterErrors({...DEFAULT_PARAMS,prioritySpeedRatio:0.99}).prioritySpeedRatio);
      assert.ok(parameterErrors({...DEFAULT_PARAMS,maxCpuCores:-1}).maxCpuCores);
      assert.ok(parameterErrors({...DEFAULT_PARAMS, gpuSelection: []}).gpuSelection);
      assert.ok(parameterErrors({...DEFAULT_PARAMS, gpuSelection: 'invalid' as any}).gpuSelection);
    },
  );
});

test('aborted discovery frees a later device and never holds a new probe behind it', async () => {
  const controller=new AbortController();
  let finish!:(v:number)=>void;
  let freed=0;
  const pending=new Promise<number>(resolve=>{finish=resolve});
  const first=waitForGpu(pending,controller.signal,v=>{freed=v});
  controller.abort();
  await assert.rejects(first,{name:'AbortError'});
  finish(1);
  await Promise.resolve();
  assert.equal(freed,1);
  const old=new AbortController();
  let submit!:(v:number)=>void;
  const stale=measureAdapterScores('stalled-card',['a'],()=>new Promise(resolve=>{submit=resolve}),true,old.signal);
  old.abort();
  const refreshed=await measureAdapterScores('stalled-card',['a'],async()=>22,true);
  submit(33);
  assert.equal((await stale).size,0);
  assert.equal(refreshed.get('a'),22);
  assert.equal((await measureAdapterScores('stalled-card',['a'],async()=>11)).get('a'),22);
});
