import {projectCompanion, upstreamSource} from '../../components/model_store/distribution';
import {Recommendations} from './Recommendations';
import {settings} from '../../components/settings/cache';
import {useSetting} from '../common/useSetting';
import type {useModelDirectory} from '../session/useModelDirectory';
import {
  useLocalRecommendations,
  type LocalRecommendation,
} from '../session/useLocalRecommendations';
import {directoryFile} from '../../components/model_store/directory';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {Button, Input, InputNumber, Modal, Select} from 'antd';
import {unpack} from '../../base/assets';
import {BUILTIN, CATALOG, COCO} from '../../components/analysis/detection/models/catalog';
import {
  MODEL_LIMIT,
  checkBytes,
  hasTfliteHeader,
  safePart,
} from '../../components/model_store/limits';
import {clearLegacyModels} from '../../components/model_store/storage';
import type {ModelSpec, Params, Profile} from '../../components/contracts/types';
import {discoverAdapters, resolveSelectedAdapters} from '../../components/analysis/motion/webgpu';
import {readPart, writeParts} from '../../components/model_store/transfer';
import {newInference} from '../session/task';
import {
  estimateModelResources,
  formatModelEstimateTooltip,
  loadLevelLabel,
} from '../common/resources';
import {useI18n} from '../common/i18n';
import {liteRtReasonLabel} from '../common/gpu-diagnostics';
import {logs} from '../../components/logging/store';

type Companion = {path: string; source: File | string; digest?: string};
type Remembered = Omit<ModelSpec, 'bytes' | 'extras' | 'liteBytes'> & {
  parts: {path: string; digest: string}[];
};

function publicSource(address: string) {
  const url = new URL(address);
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return url.href;
}

export function Models({
  open,
  close,
  active,
  acceleration,
  beforeSwitch,
  select,
  finishSwitch,
  running,
  directory: folder,
  report,
  abortRef,
}: {
  open: boolean;
  close: () => void;
  active: ModelSpec;
  acceleration: Pick<Params, 'accelerator' | 'disableLiteRt' | 'gpuSelection'>;
  beforeSwitch: () => Promise<void>;
  select: (model: ModelSpec) => void;
  finishSwitch: () => void;
  running: boolean;
  directory: ReturnType<typeof useModelDirectory>;
  report: (s: string) => void;
  abortRef: React.MutableRefObject<(() => void) | null>;
}) {
  const {locale, t} = useI18n();
  const en = locale === 'en-US';
  const [litePath, setLitePath] = useState('');
  const [liteUrl, setLiteUrl] = useState('');
  const [profile, setProfile] = useSetting<Profile>('custom.profile', 'yolo-class'),
    [size, setSize] = useSetting('custom.size', 640),
    [labels, setLabels] = useSetting('custom.labels', ''),
    [name, setName] = useSetting('custom.name', ''),
    [digest, setDigest] = useSetting('custom.digest', '');
  const [url, setUrl] = useState(settings().get('custom.url', '')),
    [extraUrls, setExtraUrls] = useState(settings().get('custom.extras', ''));
  const [color, setColor] = useSetting<'rgb' | 'bgr'>('custom.color', 'rgb'),
    [layout, setLayout] = useSetting<'nchw' | 'nhwc'>('custom.layout', 'nchw'),
    [normalized, setNormalized] = useSetting('custom.normalized', false),
    [boxOrder, setBoxOrder] = useSetting<'xyxy' | 'yxyx'>('custom.boxOrder', 'xyxy');
  const [scaling, setScaling] = useSetting('custom.scale', ''),
    [meanText, setMeanText] = useSetting('custom.mean', ''),
    [stdText, setStdText] = useSetting('custom.std', '');
  const priorityKeysRef = useRef<string[]>([]),
    preferredPathRef = useRef('');
  const catalog = useLocalRecommendations(open, folder, locale, priorityKeysRef, preferredPathRef),
    paths = catalog.paths;
  const [primary, setPrimary] = useState(''),
    [companions, setCompanions] = useState<string[]>([]);
  preferredPathRef.current = primary;
  const handlePriorityChange = useCallback((keys: string[]) => {
    priorityKeysRef.current = keys;
  }, []);
  const [files, setFiles] = useState<File[]>([]),
    [msg, setMsg] = useState(''),
    [pairStatus, setPairStatus] = useState(''),
    [busy, setBusy] = useState(false),
    [custom, setCustom] = useState(false);
  const [links, setLinks] = useState<{name: string; url: string}[]>([]);
  const ctrl = useRef<AbortController | null>(null),
    pick = useRef<HTMLInputElement>(null),
    pickModel = useRef<ModelSpec | null>(null);

  useEffect(() => () => ctrl.current?.abort(), []);
  useEffect(() => () => links.forEach((l) => URL.revokeObjectURL(l.url)), [links]);
  useEffect(() => {
    if (!open) setLinks([]);
  }, [open]);

  const customEstimate = useMemo(() => {
    const totalBytes = files
      .filter((f) => !/\.(json|txt)$/i.test(f.name))
      .reduce((sum, f) => sum + f.size, 0);
    return estimateModelResources({
      id: 'custom',
      profile,
      size: Number.isFinite(size) && size >= 16 ? size : 640,
      byteLength: totalBytes,
    });
  }, [files, profile, size]);

  function customSpec(source: File | string): ModelSpec {
    const names = labels.trim().startsWith('[')
      ? JSON.parse(labels)
      : labels.trim()
        ? labels
            .split(/[,，\n]/)
            .map((s) => s.trim())
            .filter(Boolean)
        : COCO;
    if (
      !Array.isArray(names) ||
      !names.length ||
      names.some((n) => typeof n !== 'string') ||
      !names.some((n) => n.trim().length > 0)
    )
      throw new Error('类别表无效');
    const triplet = (v: string) => {
      if (!v.trim()) return;
      const values = v.split(',').map(Number);
      if (values.length !== 3 || values.some((n) => !Number.isFinite(n)))
        throw new Error('均值和标准差需要三个有限数字');
      return values;
    };
    const spec: ModelSpec = {
      id: crypto.randomUUID(),
      name: name.trim() || (typeof source === 'string' ? '外部 ONNX' : source.name),
      profile,
      size,
      labels: names,
      source: typeof source === 'string' ? publicSource(source) : source.name,
      license: '用户提供',
      digest: digest.trim().toLowerCase(),
      color,
      layout,
      normalizedBoxes: normalized,
      boxOrder,
      scale: scaling.trim() ? Number(scaling) : profile === 'yolox' ? 1 : undefined,
      mean: triplet(meanText) ?? (profile === 'nanodet' ? BUILTIN.mean : undefined),
      std: triplet(stdText) ?? (profile === 'nanodet' ? BUILTIN.std : undefined),
    };
    if (
      spec.std?.some((n) => n === 0) ||
      (spec.scale !== undefined && !Number.isFinite(spec.scale))
    )
      throw new Error('预处理参数无效');
    return spec;
  }

  const alive = useRef(true),
    intent = useRef(0),
    inTask = useRef(running);
  inTask.current = running;
  useEffect(() => {
    alive.current = true;
    abortRef.current = () => {
      intent.current++;
      ctrl.current?.abort();
    };
    return () => {
      alive.current = false;
      intent.current++;
      ctrl.current?.abort();
      abortRef.current = null;
    };
  }, []);

  async function perform(
    candidate?: ModelSpec,
    sourceOverride?: File | string,
    saveOnly = false,
    options: {
      mainPath?: string;
      liteFile?: File;
      downloadPair?: boolean;
      companions?: Companion[];
      local?: boolean;
      restore?: boolean;
      copy?: LocalRecommendation;
    } = {},
  ) {
    if (ctrl.current) return;
    intent.current++;
    const performStart = performance.now();
    const targetName =
      candidate?.name ?? (sourceOverride instanceof File ? sourceOverride.name : '自定义模型');
    logs().record({
      level: options.restore ? 'state' : 'action',
      category: 'model',
      event: saveOnly
        ? 'model.save.start'
        : options.restore
          ? 'model.restore.start'
          : 'model.switch.start',
      messageZh: `${saveOnly ? '开始保存模型' : options.restore ? '恢复上次模型' : '开始切换模型'}：${targetName}`,
      messageEn: `${saveOnly ? 'Started saving model' : options.restore ? 'Restoring previous model' : 'Started switching model'}: ${targetName}`,
      modelId: candidate?.id,
      meta: {modelName: targetName, saveOnly},
    });
    const controller = new AbortController();
    ctrl.current = controller;
    setBusy(true);
    setLinks([]);
    setPairStatus('');
    setMsg('准备模型…');
    let tester: ReturnType<typeof newInference> | undefined,
      switched = false;
    try {
      const registered = CATALOG.find(
        (m) => m.id === candidate?.id && m.digest === candidate.digest,
      );
      const limit = saveOnly || registered ? Infinity : MODEL_LIMIT;
      let dir = folder.handle,
        writable = false;
      if (
        saveOnly &&
        !dir &&
        typeof (window as any).showDirectoryPicker === 'function' &&
        !folder.files.size
      ) {
        try {
          dir = await (window as any).showDirectoryPicker({mode: 'readwrite'});
          controller.signal.throwIfAborted();
          await settings().setDirectory(dir!);
          writable = true;
        } catch (e) {
          if ((e as Error).name === 'AbortError') throw e;
        }
      } else if (
        dir &&
        !options.restore &&
        !options.local &&
        (saveOnly || (!options.copy && !(sourceOverride instanceof File)))
      ) {
        writable = await folder.access('readwrite', true);
      }
      let verified: Awaited<ReturnType<typeof readPart>> | undefined;
      if (options.copy !== undefined) {
        const copy = options.copy;
        try {
          if (typeof copy === 'string') {
            if (folder.handle && !(await folder.access('read', false)))
              throw Error('模型目录读取权限已失效');
            sourceOverride = await folder.file(copy);
            if (!sourceOverride) throw Error('模型目录中找不到 ' + copy);
            if (!saveOnly) options = {...options, local: true, mainPath: copy};
          } else sourceOverride = copy;
          verified = await readPart(
            sourceOverride,
            registered!.digest,
            0,
            Infinity,
            controller.signal,
            setMsg,
            registered!.byteLength,
          );
        } catch (e) {
          if (controller.signal.aborted) throw e;
          catalog.forget(candidate!.id, copy);
          throw Error((e as Error).message + '，请重新选择模型文件或文件夹');
        }
      }
      const primaryFiles = files.filter((f) => /\.onnx$/i.test(f.name));
      if (!candidate && !sourceOverride && primaryFiles.length > 1)
        throw Error(en ? 'Select one primary ONNX file' : '请选择一份 ONNX 主图');
      const local = primaryFiles[0];
      const retained = saveOnly && candidate?.digest === active.digest ? active.bytes : undefined;
      const embedded = candidate?.id === BUILTIN.id && !sourceOverride;
      const remote =
        registered && !options.restore && !options.local ? upstreamSource(registered) : undefined;
      const source = retained ?? sourceOverride ?? remote ?? (candidate ? undefined : local);
      if (!source)
        throw Error(
          en ? 'Select the matching ONNX fallback model.' : '请选择配套的 ONNX 主模型以支持回退',
        );
      const spec = {...(candidate ?? customSpec(source as File | string))};
      spec.filename =
        options.mainPath ??
        spec.filename ??
        (source instanceof File ? source.name : local?.name) ??
        (typeof source === 'string'
          ? new URL(source).pathname.split('/').findLast((s) => /\.onnx$/i.test(s))
          : null) ??
        'model.onnx';
      safePart(spec.filename);
      let firstSource: Blob | string = source,
        directoryHit = false;
      if (
        spec.digest &&
        !registered &&
        !sourceOverride &&
        !retained &&
        !embedded &&
        dir &&
        (await folder.access('read', !options.restore))
      ) {
        const f = await directoryFile(dir, spec.filename);
        if (f) {
          firstSource = f;
          directoryHit = true;
        }
      }
      const labelFile =
        !candidate && !options.local && files.find((f) => /\.(json|txt)$/i.test(f.name));
      if (labelFile && !labels.trim()) {
        const txt = (await labelFile.text()).trim();
        spec.labels = txt.startsWith('[')
          ? JSON.parse(txt)
          : txt
              .split(/[,，\n]/)
              .map((s) => s.trim())
              .filter(Boolean);
      }
      if (
        !Array.isArray(spec.labels) ||
        !spec.labels.length ||
        spec.labels.some((n) => typeof n !== 'string') ||
        !spec.labels.some((n) => n.trim().length > 0)
      )
        throw Error('类别表无效');
      const entries: Companion[] = [...(options.companions ?? [])];
      if (!candidate && !options.local) {
        for (const f of files.filter(
          (f) => f !== local && f !== labelFile && !/\.tflite$/i.test(f.name),
        ))
          entries.push({path: f.webkitRelativePath || f.name, source: f});
        if (typeof source === 'string' && extraUrls.trim())
          for (const [path, v] of Object.entries(JSON.parse(extraUrls))) {
            if (typeof v !== 'string') throw Error('外置权重地址无效');
            entries.push({path, source: v});
          }
      }
      let known = checkBytes(
        0,
        typeof firstSource === 'string' ? (registered?.byteLength ?? 0) : firstSource.size,
        limit,
      );
      for (const e of entries)
        if (typeof e.source !== 'string') known = checkBytes(known, e.source.size, limit);
      if (!saveOnly) {
        switched = true;
        await beforeSwitch();
        await clearLegacyModels();
      }
      controller.signal.throwIfAborted();
      const first =
        verified ??
        (await readPart(
          embedded ? await unpack('builtin') : firstSource,
          spec.digest,
          0,
          limit,
          controller.signal,
          setMsg,
          registered?.byteLength,
        ));
      if (registered && first.blob.size !== registered.byteLength)
        throw Error('推荐模型文件长度与清单不符');
      if (
        registered &&
        sourceOverride instanceof File &&
        !options.local &&
        !saveOnly &&
        !options.copy
      )
        catalog.remember(registered, sourceOverride);
      spec.bytes = first.blob;
      spec.digest = first.digest;
      spec.extras = retained ? [...(active.extras ?? [])] : [];
      let total = spec.extras.reduce((s, v) => checkBytes(s, v.data.size, limit), first.blob.size);
      for (const e of entries) {
        safePart(e.path);
        if (spec.extras.some((x) => x.path === e.path)) throw Error('外置权重路径重复');
        const part = await readPart(
          e.source,
          e.digest ?? '',
          total,
          limit,
          controller.signal,
          setMsg,
        );
        total = checkBytes(total, part.blob.size, limit);
        spec.extras.push({path: e.path, data: part.blob, digest: part.digest});
      }
      spec.byteLength = total;
      const base = spec.filename.includes('/')
        ? spec.filename.slice(0, spec.filename.lastIndexOf('/') + 1)
        : '';
      let pairNote = '';
      let pairPath = spec.liteRt?.filename;
      const selectedLite =
        !candidate && !options.local ? files.filter((f) => /\.tflite$/i.test(f.name)) : [];
      const preferLite = acceleration.accelerator !== 'cpu' && !acceleration.disableLiteRt;
      try {
        if (selectedLite.length > 1)
          throw Error(en ? 'Select one TFLite companion' : '请为同一 ONNX 选择一份 TFLite');
        const copy = registered && catalog.lookup('lite:' + registered.id);
        let pairFile: Blob | string | undefined = options.liteFile ?? selectedLite[0];
        if (!pairFile && copy) {
          pairFile = typeof copy === 'string' ? await folder.file(copy) : copy;
          if (typeof copy === 'string') pairPath = copy;
        }
        if (!pairFile && spec.liteRt && folder.handle && (await folder.access('read', false))) {
          pairFile = await directoryFile(folder.handle, spec.liteRt.filename);
        }
        if (
          !pairFile &&
          !candidate &&
          typeof sourceOverride === 'string' &&
          (saveOnly || preferLite) &&
          liteUrl.trim()
        )
          pairFile = liteUrl.trim();
        if (!pairFile && active.digest === spec.digest) pairFile = active.liteBytes;
        // Only an explicit catalog download may request a companion. Selecting or
        // restoring an existing local file never silently contacts an upstream.
        if (!pairFile && options.downloadPair && registered && !options.restore && !options.local)
          pairFile = projectCompanion(registered);
        if (pairFile) {
          const verifiedLite = await readPart(
            pairFile,
            spec.liteRt?.digest ?? '',
            0,
            saveOnly || registered ? Infinity : MODEL_LIMIT,
            controller.signal,
            setMsg,
            spec.liteRt?.byteLength,
          );
          if (!(await hasTfliteHeader(verifiedLite.blob)))
            throw Error(en ? 'Invalid TFLite header' : 'TFLite 文件头无效');
          pairPath =
            pairPath ??
            (pairFile instanceof File
              ? pairFile.webkitRelativePath || pairFile.name
              : 'model.tflite');
          safePart(pairPath);
          spec.liteRt = {
            ...spec.liteRt,
            filename: pairPath,
            digest: verifiedLite.digest,
            byteLength: verifiedLite.blob.size,
            onnxDigest: spec.digest,
          };
          spec.liteBytes = verifiedLite.blob;
        } else if (spec.liteRt)
          pairNote = en
            ? 'TFLite companion is unavailable. ONNX is ready.'
            : '当前未取得配套 TFLite，可使用 ONNX';
      } catch (e) {
        controller.signal.throwIfAborted();
        pairNote = (en ? 'TFLite unavailable · ' : 'TFLite 不可用 · ') + (e as Error).message;
        spec.liteBytes = undefined;
      }
      const parts = [
        {path: spec.filename, blob: first.blob, digest: first.digest},
        ...spec.extras.map((e) => ({path: base + e.path, blob: e.data, digest: e.digest})),
        ...(spec.liteBytes
          ? [{path: spec.liteRt!.filename, blob: spec.liteBytes, digest: spec.liteRt!.digest}]
          : []),
      ];
      let written = false;
      if (new Set(parts.map((p) => p.path)).size !== parts.length)
        throw Error('主文件与外置权重路径重复');
      if (
        writable &&
        !options.local &&
        !options.restore &&
        (saveOnly ||
          (!embedded && typeof source === 'string' && !sourceOverride) ||
          (!embedded && typeof sourceOverride === 'string'))
      ) {
        const missing = [];
        for (const item of parts) {
          if (directoryHit && item.path === spec.filename) continue;
          const f = await directoryFile(dir!, item.path);
          if (!f) {
            missing.push(item);
            continue;
          }
          try {
            await readPart(f, item.digest, 0, Infinity, controller.signal, setMsg);
          } catch {
            throw Error('目标文件已存在且摘要不符 · ' + item.path);
          }
        }
        if (missing.length) {
          await writeParts(dir, missing, controller.signal);
          catalog.refresh();
        }
        written = true;
      }
      controller.signal.throwIfAborted();
      if (saveOnly) {
        setPairStatus(pairNote);
        if (written) setMsg('已保存到所选目录');
        else {
          setLinks(parts.map((p) => ({name: p.path, url: URL.createObjectURL(p.blob)})));
          setMsg('请选择文件另存位置');
        }
        logs().record({
          level: 'state',
          category: 'model',
          event: 'model.save.done',
          messageZh: `模型保存就绪：${spec.name}（${written ? '已写入本地目录' : '生成浏览器下载链接'}）`,
          messageEn: `Model save ready: ${spec.name} (${written ? 'written to directory' : 'browser download links'})`,
          durationMs: performance.now() - performStart,
          modelId: spec.id,
          meta: {modelName: spec.name, written, parts: parts.length},
        });
      } else {
        setMsg('正在验证模型输入与输出…');
        const tValidate = performance.now();
        const gpu =
          acceleration.accelerator !== 'cpu' && acceleration.accelerator !== 'cpu_preferred';
        const selection = gpu
          ? resolveSelectedAdapters(
              (await discoverAdapters({signal: controller.signal})).adapters,
              acceleration.gpuSelection,
            )
          : undefined;
        controller.signal.throwIfAborted();
        const preferredGpu = selection?.adapters[0];
        tester = newInference(spec, {
          gpu,
          strictGpu: acceleration.accelerator === 'gpu',
          disableLiteRt: acceleration.disableLiteRt,
          heapBytes: 0,
          gpuBytes: 0,
          wasmThreads: 1,
          gpuAdapter: preferredGpu,
          gpuCandidates: preferredGpu && !preferredGpu.software ? selection?.candidates : undefined,
        });
        const cancel = () => tester?.close();
        controller.signal.addEventListener('abort', cancel, {once: true});
        let validatedBackend = '';
        try {
          const ready = await tester.ready;
          validatedBackend = ready.backend;
          spec.liteValidated = ready.validatedPair;
          if (ready.transitions?.length) {
            for (const tr of ready.transitions) {
              logs().recordTransition({...tr, phase: 'validation', modelName: spec.name});
            }
          }
          if (spec.liteBytes && ready.diagnostic?.liteRtReason)
            pairNote =
              ready.backend + ' · ' + liteRtReasonLabel(ready.diagnostic.liteRtReason, locale);
          logs().record({
            level: 'state',
            category: 'model',
            event: 'model.validated',
            messageZh: `模型试运行验证通过：${spec.name}（${ready.backend}）`,
            messageEn: `Model trial validation passed: ${spec.name} (${ready.backend})`,
            durationMs: performance.now() - tValidate,
            modelId: spec.id,
            toState: ready.backend,
            meta: {
              modelName: spec.name,
              backend: ready.backend,
              gpuAdapter: ready.gpuAdapter?.label,
            },
          });
          controller.signal.throwIfAborted();
        } finally {
          controller.signal.removeEventListener('abort', cancel);
        }
        select(embedded && !spec.liteBytes ? BUILTIN : spec);
        const {bytes: _bytes, liteBytes: _lite, extras: _extras, ...descriptor} = spec;
        settings().set(
          'lastModel',
          embedded && !spec.liteBytes
            ? null
            : {...descriptor, parts: spec.extras.map((e) => ({path: e.path, digest: e.digest}))},
        );
        setFiles([]);
        setPairStatus(pairNote);
        const sourceTag = embedded
          ? '随页内置'
          : directoryHit || written || options.local
            ? '本地目录'
            : '仅本次会话';
        setMsg('模型已启用 · ' + sourceTag);
        logs().record({
          level: 'state',
          category: 'model',
          event: 'model.active',
          messageZh: `已启用模型：${spec.name}（${validatedBackend || 'ready'} · ${sourceTag}）`,
          messageEn: `Activated model: ${spec.name} (${validatedBackend || 'ready'})`,
          durationMs: performance.now() - performStart,
          fromState: active.name,
          toState: spec.name,
          modelId: spec.id,
          meta: {modelName: spec.name, backend: validatedBackend, byteLength: spec.byteLength},
        });
        if (sourceOverride instanceof File && !options.local)
          folder.setMessage('要记住此文件的存放位置，请选择其所在文件夹');
        if (
          dir &&
          !writable &&
          !options.restore &&
          !options.local &&
          !embedded &&
          !directoryHit &&
          !(sourceOverride instanceof File)
        )
          report('模型已加载到内存，目录写入需要重新授权');
      }
    } catch (e) {
      const aborted = controller.signal.aborted;
      const why = aborted ? '已取消模型传输' : String((e as Error).message);
      logs().record({
        level: aborted ? 'state' : 'error',
        category: 'model',
        event: aborted ? 'model.cancelled' : 'model.error',
        messageZh: `${why}（${targetName}）${switched ? ' · 已恢复内置模型' : ''}`,
        messageEn: `${aborted ? 'Cancelled model transfer' : 'Model load failed'} (${targetName}): ${why}`,
        durationMs: performance.now() - performStart,
        modelId: candidate?.id,
        meta: {modelName: targetName, switched},
      });
      if (alive.current) {
        setMsg(why + (switched ? ' · 已恢复内置模型' : ''));
        if (options.restore) report(why + ' · 当前使用内置模型');
      }
    } finally {
      tester?.close();
      if (alive.current) {
        if (switched) finishSwitch();
        setBusy(false);
      }
      ctrl.current = null;
    }
  }

  async function loadDirectory(path: string, stored?: Remembered) {
    const seq = ++intent.current;
    try {
      const f = await folder.file(path);
      if (!f) throw Error('模型目录中找不到 ' + path);
      const known = CATALOG.find((m) =>
        stored
          ? m.digest === stored.digest && (m.id === stored.id || m.filename === f.name)
          : m.id === catalog.modelAt(path) || m.filename === f.name,
      );
      const base = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
      const entries: Companion[] = [];
      const companionPath = stored?.liteRt?.filename ?? litePath;
      const liteFile = companionPath ? await folder.file(companionPath) : undefined;
      for (const part of stored?.parts ??
        (known ? [] : companions)
          .filter((v) => v !== path)
          .map((v) => ({path: v.startsWith(base) ? v.slice(base.length) : v, digest: ''}))) {
        const extra = await folder.file(base + part.path);
        if (!extra) throw Error('外置权重缺失 · ' + part.path);
        entries.push({...part, source: extra});
      }
      if (seq !== intent.current || !alive.current || (stored && inTask.current)) return;
      await perform(known ?? stored, f, false, {
        local: true,
        mainPath: path,
        companions: entries,
        liteFile,
        restore: !!stored,
      });
    } catch (e) {
      if (alive.current) {
        setMsg((e as Error).message);
        if (stored) report('上次模型需要重新选择或授权，当前使用内置模型');
      }
    }
  }

  useEffect(() => {
    const last = settings().get<Remembered | null>('lastModel', null);
    if (!last?.filename) return;
    const seq = intent.current;
    void (async () => {
      if (folder.handle && (await folder.access('read', false))) {
        if (alive.current && seq === intent.current) {
          if (last.digest === BUILTIN.digest && last.liteRt) {
            const liteFile = await folder.file(last.liteRt.filename);
            if (liteFile && seq === intent.current)
              await perform(BUILTIN, undefined, false, {restore: true, local: true, liteFile});
          } else await loadDirectory(last.filename!, last);
        }
      } else if (alive.current) report('上次模型需要从本地目录重新授权或选择，当前使用内置模型');
    })().catch(() => report('模型目录暂不可读，当前使用内置模型'));
  }, []);

  useEffect(() => {
    setPrimary('');
    setLitePath('');
    setCompanions([]);
  }, [open, folder.handle, folder.files]);

  function chooseModelFiles(model: ModelSpec | null) {
    pickModel.current = model;
    if (pick.current) {
      pick.current.multiple = !model;
      pick.current.click();
    }
  }

  function useRecommendation(m: ModelSpec, saveOnly = false) {
    const copy = m.id === BUILTIN.id ? undefined : catalog.lookup(m.id);
    return perform(m, undefined, saveOnly, {
      copy,
      downloadPair: !copy && !isLocalModel(m) && (saveOnly || shouldDownloadPair(m)),
    });
  }

  const isLocalModel = useCallback(
    (m: ModelSpec) => m.id === BUILTIN.id || catalog.lookup(m.id) !== undefined,
    [catalog.lookup],
  );
  const isPairAvailable = useCallback(
    (m: ModelSpec) => Boolean(catalog.lookup('lite:' + m.id)),
    [catalog.lookup],
  );
  const shouldDownloadPair = useCallback(
    (m: ModelSpec) =>
      Boolean(
        !isLocalModel(m) &&
        projectCompanion(m) &&
        !catalog.lookup('lite:' + m.id) &&
        !acceleration.disableLiteRt &&
        acceleration.accelerator !== 'cpu',
      ),
    [catalog.lookup, isLocalModel, acceleration.disableLiteRt, acceleration.accelerator],
  );
  const hasDirectory = Boolean(folder.handle || folder.files.size);
  const dirStatusText = catalog.checking
    ? catalog.progress.total > 0
      ? t.checkingCatalogProgress(catalog.progress.done, catalog.progress.total)
      : t.checkingCatalog
    : hasDirectory && catalog.progress.matched > 0
      ? t.localReadySummary(catalog.progress.matched)
      : '';

  return (
    <Modal
      open={open}
      centered
      title={t.modelsTitle}
      footer={null}
      onCancel={close}
      width="min(1260px, 96vw)"
      styles={{
        body: {
          maxHeight: 'min(84vh, 860px)',
          overflowY: 'auto',
          scrollbarGutter: 'stable',
          paddingRight: 4,
        },
      }}
    >
      {open && (
        <div className="model-modal-body">
          <div className="model-intro-row">
            <p className="muted">{t.modelsIntro(active.name)}</p>
            {dirStatusText && (
              <span
                role="status"
                aria-live="polite"
                className={'model-dir-status ' + (catalog.checking ? 'scanning' : 'ready')}
              >
                {dirStatusText}
              </span>
            )}
          </div>
          <div className="model-directory">
            <div className="model-dir-head">
              <span>
                {t.modelsDirPrefix} · {folder.name || t.modelsDirMemory}
              </span>
              <div className="model-dir-btns">
                <Button
                  size="small"
                  disabled={busy}
                  data-hint="model"
                  data-tip={t.tips.modelFromDisk}
                  onClick={() => chooseModelFiles(null)}
                >
                  {t.chooseModelFiles}
                </Button>
                <Button
                  size="small"
                  disabled={busy}
                  data-tip={t.tips.modelDirChoose}
                  onClick={folder.choose}
                >
                  {t.chooseModelDir}
                </Button>
                {folder.needsPermission && (
                  <Button size="small" disabled={busy} onClick={folder.authorize}>
                    {t.reauthModelDir}
                  </Button>
                )}
                {active.id !== BUILTIN.id && (
                  <>
                    <Button
                      size="small"
                      disabled={busy}
                      data-tip={t.tips.modelSaveDir}
                      onClick={() => perform(active, undefined, true)}
                    >
                      {t.saveCurrentModel}
                    </Button>
                    <Button size="small" disabled={busy} onClick={() => perform(BUILTIN)}>
                      {t.restoreBuiltin}
                    </Button>
                  </>
                )}
                {folder.name && (
                  <Button
                    size="small"
                    disabled={busy}
                    data-tip={t.tips.modelDirClear}
                    onClick={folder.clear}
                  >
                    {t.clearModelDir}
                  </Button>
                )}
              </div>
            </div>
            {folder.message && <small>{folder.message}</small>}
            {catalog.note && (
              <small role="status" className="muted">
                {catalog.note}
              </small>
            )}
            {paths.some((p) => /\.onnx$/i.test(p)) && (
              <div className="model-dir-picker">
                <Select
                  size="small"
                  placeholder={t.dirModelPlaceholder}
                  aria-label={t.dirModelAria}
                  value={primary || undefined}
                  onChange={(v) => {
                    setPrimary(v);
                    setLitePath('');
                    setCompanions([]);
                  }}
                  options={paths.filter((p) => /\.onnx$/i.test(p)).map((value) => ({value}))}
                />
                {primary &&
                  !catalog.modelAt(primary) &&
                  paths.some((p) => /\.tflite$/i.test(p)) && (
                    <Select
                      allowClear
                      size="small"
                      aria-label={en ? 'Optional TFLite companion' : '可选 TFLite 配套模型'}
                      placeholder={en ? 'Optional TFLite companion' : '可选 TFLite 配套模型'}
                      value={litePath || undefined}
                      onChange={(v) => setLitePath(v ?? '')}
                      options={paths.filter((p) => /\.tflite$/i.test(p)).map((value) => ({value}))}
                    />
                  )}
                {primary &&
                  !catalog.modelAt(primary) &&
                  !CATALOG.some((m) => m.filename === primary.split('/').at(-1)) && (
                    <Select
                      size="small"
                      mode="multiple"
                      aria-label={t.dirExtrasAria}
                      placeholder={t.dirExtrasPlaceholder}
                      value={companions}
                      onChange={setCompanions}
                      options={paths
                        .filter(
                          (p) =>
                            !/\.(onnx|tflite)$/i.test(p) &&
                            p.startsWith(primary.slice(0, primary.lastIndexOf('/') + 1)),
                        )
                        .map((value) => ({value}))}
                    />
                  )}
                <Button
                  size="small"
                  disabled={!primary || busy || catalog.isPathChecking(primary)}
                  onClick={() => loadDirectory(primary)}
                >
                  {t.loadSelectedModel}
                </Button>
              </div>
            )}
          </div>
          <Recommendations
            open={open}
            active={active}
            busy={busy}
            local={isLocalModel}
            pairAvailable={isPairAvailable}
            downloadPair={shouldDownloadPair}
            modelChecking={catalog.isModelChecking}
            onPriorityChange={handlePriorityChange}
            use={(m) => useRecommendation(m)}
            save={(m) => useRecommendation(m, true)}
            disk={chooseModelFiles}
          />
          <input
            type="file"
            accept=".onnx,.tflite"
            ref={pick}
            hidden
            aria-label={t.dirModelFileAria}
            onChange={(e) => {
              const selected = Array.from(e.target.files ?? []);
              if (selected.length) {
                if (pickModel.current && !/\.tflite$/i.test(selected[0].name))
                  void perform(pickModel.current, selected[0]);
                else void catalog.register(selected);
              }
              e.target.value = '';
            }}
          />
          <Button type="link" size="small" onClick={() => setCustom(!custom)}>
            {custom ? t.toggleCustomHide : t.toggleCustomShow}
          </Button>
          {custom && (
            <div className="model-form">
              <div
                className="custom-est-bar"
                data-tip={formatModelEstimateTooltip(
                  name.trim() || t.estCustomPrefix,
                  customEstimate,
                  locale,
                )}
              >
                <strong>{t.estCustomPrefix}:</strong>
                <span>CPU {loadLevelLabel(customEstimate.cpuLevel, locale)}</span>
                <span>
                  RAM ~{customEstimate.ramMinMiB}–{customEstimate.ramMaxMiB} MiB
                </span>
                <span>GPU {loadLevelLabel(customEstimate.gpuLevel, locale)}</span>
                <span>
                  VRAM{' '}
                  {customEstimate.webgpuSupported
                    ? `~${customEstimate.vramMinMiB}–${customEstimate.vramMaxMiB} MiB`
                    : '~0 MiB'}
                </span>
              </div>
              <label>
                {t.customName}
                <Input value={name} onChange={(e) => setName(e.target.value)} />
              </label>
              <label>
                {t.customProfile}
                <Select
                  value={profile}
                  onChange={(v) => {
                    setProfile(v);
                    setSize(v === 'nanodet' ? 416 : 640);
                  }}
                  options={[
                    'nanodet',
                    'yolo-class',
                    'yolo-objectness',
                    'nms',
                    'split',
                    'yolox',
                    'rtdetr',
                  ].map((value, i) => ({
                    value,
                    label: t.customProfiles[i],
                  }))}
                />
              </label>
              <label>
                {t.customSize}
                <InputNumber
                  min={16}
                  max={2048}
                  value={size}
                  onChange={(v) => setSize(Number(v))}
                />
              </label>
              <label>
                {t.customLabels}
                <Input.TextArea
                  placeholder={t.customLabelsPlaceholder}
                  value={labels}
                  onChange={(e) => setLabels(e.target.value)}
                />
              </label>
              <details>
                <summary>{t.customPreprocess}</summary>
                <label>
                  {t.customColor}
                  <Select
                    value={color}
                    onChange={setColor}
                    options={['rgb', 'bgr'].map((value) => ({value}))}
                  />
                </label>
                <label>
                  {t.customLayout}
                  <Select
                    value={layout}
                    onChange={setLayout}
                    options={['nchw', 'nhwc'].map((value) => ({value}))}
                  />
                </label>
                <label>
                  {t.customBoxOrder}
                  <Select
                    value={boxOrder}
                    onChange={setBoxOrder}
                    options={['xyxy', 'yxyx'].map((value) => ({value}))}
                  />
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={normalized}
                    onChange={(e) => setNormalized(e.target.checked)}
                  />{' '}
                  {t.customNormalized}
                </label>
                <label>
                  {t.customScale}
                  <Input value={scaling} onChange={(e) => setScaling(e.target.value)} />
                </label>
                <label>
                  {t.customMean}
                  <Input value={meanText} onChange={(e) => setMeanText(e.target.value)} />
                </label>
                <label>
                  {t.customStd}
                  <Input value={stdText} onChange={(e) => setStdText(e.target.value)} />
                </label>
                <label>
                  {t.customDigest}
                  <Input value={digest} onChange={(e) => setDigest(e.target.value)} />
                </label>
              </details>
              <label>
                {t.customFiles}
                <input
                  type="file"
                  multiple
                  onChange={(e) => {
                    const selected = Array.from(e.target.files ?? []);
                    setFiles(selected);
                    void catalog.register(selected, false);
                    e.target.value = '';
                  }}
                />
              </label>
              <small>
                {en
                  ? 'Select one ONNX graph, its external weights, and optionally the matching TFLite graph.'
                  : '可同时选择 ONNX 主图、ONNX 外置权重和一份同模型的 TFLite。'}
              </small>
              {files.length > 0 && (
                <small>{t.customSelected(files.map((f) => f.name).join('、'))}</small>
              )}
              <Button disabled={busy} onClick={() => perform()}>
                {t.customImportBtn}
              </Button>
              <label>
                {t.customUrl}
                <Input
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  onBlur={() => {
                    try {
                      settings().set('custom.url', url ? publicSource(url) : '');
                    } catch {}
                  }}
                  placeholder="https://…/model.onnx"
                />
              </label>
              <label>
                {en ? 'Optional TFLite model URL' : '可选 TFLite 配套模型网址'}
                <Input value={liteUrl} onChange={(e) => setLiteUrl(e.target.value)} />
              </label>
              <label>
                {t.customExtraUrls}
                <Input
                  value={extraUrls}
                  onChange={(e) => setExtraUrls(e.target.value)}
                  onBlur={() => {
                    try {
                      settings().set(
                        'custom.extras',
                        extraUrls
                          ? JSON.stringify(
                              Object.fromEntries(
                                Object.entries(JSON.parse(extraUrls)).map(([k, v]) => [
                                  k,
                                  publicSource(String(v)),
                                ]),
                              ),
                            )
                          : '',
                      );
                    } catch {}
                  }}
                  placeholder='{"model.data":"https://…/model.data"}'
                />
              </label>
              <div className="pair">
                <Button
                  disabled={busy || !url.trim()}
                  onClick={() => perform(undefined, url.trim())}
                >
                  {t.modelDownloadUse}
                </Button>
                <Button
                  disabled={busy || (!url.trim() && !files.length)}
                  onClick={() => perform(undefined, url.trim() || undefined, true)}
                >
                  {t.modelSaveDir}
                </Button>
              </div>
            </div>
          )}
          {running && <small>{t.customParallelNote}</small>}
          {msg && (
            <p role="status" className="feedback">
              {msg}{' '}
              {busy && (
                <Button size="small" onClick={() => ctrl.current?.abort()}>
                  {t.cancelBtn}
                </Button>
              )}
            </p>
          )}
          {pairStatus && <small role="status">{pairStatus}</small>}
          {links.map((l) => (
            <a key={l.url} href={l.url} download={l.name.split('/').pop()}>
              {t.saveAsPrefix + l.name}{' '}
            </a>
          ))}
        </div>
      )}
    </Modal>
  );
}
