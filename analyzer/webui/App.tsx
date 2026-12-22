import {useJitterFeatures} from '../session/useJitterFeatures';
import {settings as repository} from '../../components/settings/cache';
import {
  preferences as normalizePreferences,
  defaults,
  type Locale,
  type Preferences,
  type StepMode,
  type ThemeMode,
} from '../../components/settings/preferences';
import {useSetting} from '../common/useSetting';
import {useModelDirectory} from '../session/useModelDirectory';
import {useGroupPlayer} from '../session/useGroupPlayer';
import {clipsFor, plotEvents} from '../../media/playlist/groups';
import {
  playableFiles,
  droppedFiles,
  type ImportResult,
  type LocalFile,
} from '../../media/io/import-files';
import {AdvancedSettings} from './AdvancedSettings';
import React, {useEffect, useRef, useState, useSyncExternalStore, useMemo} from 'react';
import {Button, ConfigProvider, InputNumber, Modal, Select, theme} from 'antd';
import zhCN from 'antd/locale/zh_CN';
import enUS from 'antd/locale/en_US';
import {Files} from './Files';
import {TaskProgress} from './TaskProgress';
import {
  defaultParams,
  detectCpuCores,
  isLegacyAnalysisMode,
  restoreWorkbenchParams,
  RATES,
} from '../../config/defaults';
import {
  type MotionEvent,
  type NightEnhanceMode,
  type Params,
  type Recording,
  type Rect,
  type Region,
} from '../../components/contracts/types';
import {openEvents} from '../session/event-files';
import {matchImportedEvents} from '../../components/results/import';
import {BUILTIN} from '../../components/analysis/detection/models/catalog';
import {clearAdapterBenchmarkCache} from '../../components/analysis/motion/webgpu';
import {clearLegacyModels, retireStaticCache} from '../../components/model_store/storage';
import {useFiles} from '../session/useFiles';
import {parameterErrors, regionParameterErrors, snapshotRegion} from '../common/parameters';
import {nextSelectedAfterRemove, analysisRegions, resolveSelectedRegion} from '../common/regions';
import {
  estimateGpuMinimumBudgetMiB,
  estimateModelResources,
  formatModelEstimateTooltip,
} from '../common/resources';
import {startWorkerTask} from '../session/batch-client';
import {emptyTask, terminalStatus} from '../session/task-state';
import {createLiveTaskStore, type TaskState} from '../session/task';
import {I18nContext, MESSAGES, setDocumentLocale} from '../common/i18n';
import {Icon} from '../../ui/Icon';
import {Hints, Help} from '../../ui/Help';
import type {Topic} from '../common/help';
import {VideoDeck} from './VideoDeck';
import {Timeline} from './Timeline';
import {RegionPanel} from './Regions';
import {Models} from './Models';
import {Results} from './Results';
import {Logs} from './Logs';
import {logs} from '../../components/logging/store';
import {buildRuntimeTransition, sanitizeLogText} from '../../components/logging/warnings';
import './workbench.css';

const emptyEvents: MotionEvent[] = [];

function LogTabBadge() {
  const store = logs();
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const count = snap.warningCount + snap.errorCount;
  if (!count) return null;
  return (
    <span className="tab-warn-badge" aria-hidden="true">
      {count > 99 ? '99+' : count}
    </span>
  );
}

const buttonStyle = {autoInsertSpace:false};

/** Mount on first visit. React retains the controls and releases hidden effects. */
function RetainedTab({visible, children}: {visible: boolean; children: React.ReactNode}) {
  const visited = useRef(false);
  React.useLayoutEffect(() => {
    if (visible) visited.current = true;
  }, [visible]);
  if (!visible && !visited.current) return null;
  return <React.Activity mode={visible ? 'visible' : 'hidden'}><div>{children}</div></React.Activity>;
}

export function App() {
  const store = repository();
  useSyncExternalStore(store.subscribe, store.snapshot);
  return <Workbench key={store.epoch} />;
}

function Workbench() {
  const store = repository(),
    data = useFiles(),
    rec = data.record,
    folder = useModelDirectory();
  const [prefs, setPrefs] = useState<Preferences>(() =>
      normalizePreferences(store.get('preferences', defaults)),
    ),
    [settings, setSettings] = useState(false);

  const locale: Locale = prefs.lang;
  const t = MESSAGES[locale];

  const [joinPreference, saveJoin] = useSetting('play.joined', true),
    [sourceOnly, setSourceOnly] = useState(false);
  const joined = joinPreference && !sourceOnly,
    player = useGroupPlayer(data, prefs.mode, prefs.rate, joined);

  function setJoined(v: boolean) {
    setSourceOnly(false);
    saveJoin(v);
    logs().record({
      level: 'action',
      category: 'files',
      event: 'files.joined.toggle',
      messageZh: v ? '开启同摄像头时间拼接播放' : '关闭拼接播放（单文件模式）',
      messageEn: v
        ? 'Enabled stitched camera playback'
        : 'Disabled stitched playback (single file)',
      fromState: String(joined),
      toState: String(v),
    });
  }

  function updatePrefs(patch: Partial<Preferences>) {
    setPrefs((prev) => {
      const next = {...prev, ...patch};
      store.set('preferences', next, prev);
      if (patch.theme && patch.theme !== prev.theme) {
        logs().record({
          level: 'action',
          category: 'ui',
          event: 'ui.theme.change',
          messageZh: `切换外观主题：${prev.theme} → ${patch.theme}`,
          messageEn: `Changed appearance theme: ${prev.theme} -> ${patch.theme}`,
          fromState: prev.theme,
          toState: patch.theme,
        });
      }
      if (patch.lang && patch.lang !== prev.lang) {
        logs().record({
          level: 'action',
          category: 'ui',
          event: 'ui.lang.change',
          messageZh: `切换界面语言：${prev.lang} → ${patch.lang}`,
          messageEn: `Changed interface language: ${prev.lang} -> ${patch.lang}`,
          fromState: prev.lang,
          toState: patch.lang,
        });
      }
      if (patch.stepMode && patch.stepMode !== prev.stepMode) {
        logs().record({
          level: 'action',
          category: 'playback',
          event: 'playback.step_mode',
          messageZh: `切换单帧步进模式：${prev.stepMode} → ${patch.stepMode}`,
          messageEn: `Changed frame step mode: ${prev.stepMode} -> ${patch.stepMode}`,
          fromState: prev.stepMode,
          toState: patch.stepMode,
        });
      }
      if (patch.jumpStep !== undefined && patch.jumpStep !== prev.jumpStep) {
        logs().record({
          level: 'action',
          category: 'playback',
          event: 'playback.jump_step',
          messageZh: `调整固定跳转步长：${prev.jumpStep}s → ${patch.jumpStep}s`,
          messageEn: `Changed fixed jump step: ${prev.jumpStep}s -> ${patch.jumpStep}s`,
          fromState: `${prev.jumpStep}s`,
          toState: `${patch.jumpStep}s`,
        });
      }
      return next;
    });
  }

  const hostCores = detectCpuCores();
  const [params, setParams] = useState<Params>(() => {
    const base = defaultParams(hostCores);
    const p: Params = {
      ...restoreWorkbenchParams(store.get('params', {}), hostCores),
      recallMode: 'high_recall',
    };
    if (!store.get('relativeSpeedThreshold', false) && p.prioritySpeedRatio === 1.25)
      p.prioritySpeedRatio = base.prioritySpeedRatio;
    for (const k of Object.keys(parameterErrors(p)) as (keyof Params)[])
      (p as unknown as Record<string, unknown>)[k] = base[k];
    return p;
  });

  useEffect(() => {
    const saved = store.get<Record<string, unknown>>('params', {});
    if (
      isLegacyAnalysisMode(saved.accelerator) ||
      (!Object.hasOwn(saved, 'maxCpuCores') && ('concurrency' in saved || 'maxThreads' in saved)) ||
      (!store.get('relativeSpeedThreshold', false) && saved.prioritySpeedRatio === 1.25)
    ) {
      store.batch(() => {
        store.set<unknown>('params', params, saved);
        store.set('relativeSpeedThreshold', true);
      });
    }
  }, []);
  const [regions, setRegions] = useState<Region[]>(() =>
    analysisRegions(store.get<Region[]>('regions', [])),
  );

  const storedRegions = useRef(regions),
    storedParams = useRef(params),
    loggedParams = useRef(params);
  useEffect(() => {
    if (storedRegions.current !== regions) {
      storedRegions.current = regions;
      store.set('regions', regions);
    }
  }, [regions]);
  useEffect(() => {
    if (storedParams.current !== params && !Object.keys(parameterErrors(params)).length) {
      const prior = storedParams.current;
      storedParams.current = params;
      store.set('params', params, prior);
    }
  }, [params]);
  useEffect(() => {
    if (JSON.stringify(loggedParams.current) === JSON.stringify(params)) return;
    if (Object.keys(parameterErrors(params)).length) return;
    const timer = setTimeout(() => {
      const prev = loggedParams.current;
      const diff: Record<string, string | number | boolean> = {};
      for (const k of [
        'interval',
        'minimum',
        'sensitivity',
        'confidence',
        'nightEnhance',
        'recallMode',
      ] as const) {
        if (prev[k] !== params[k] && params[k] !== undefined) diff[k] = params[k]!;
      }
      loggedParams.current = params;
      if (Object.keys(diff).length) {
        logs().record({
          level: 'action',
          category: 'params',
          event: 'params.update',
          messageZh: `更新运动参数：${Object.entries(diff)
            .map(([k, v]) => `${k}=${v}`)
            .join('，')}`,
          messageEn: `Updated motion params: ${Object.entries(diff)
            .map(([k, v]) => `${k}=${v}`)
            .join(', ')}`,
          meta: diff,
        });
      }
    }, 450);
    return () => clearTimeout(timer);
  }, [params]);

  const [savedSelected, setSelected] = useSetting('view.region', ''),
    selected = resolveSelectedRegion(regions, savedSelected),
    [drawing, setDrawing] = useState(false),
    [overlay, setOverlay] = useSetting('view.overlay', true),
    [sound, setSound] = useSetting('play.sound', false),
    [selection, setSelection] = useState('');
  const [tab, setTab] = useSetting<'files' | 'regions' | 'events' | 'logs'>('view.tab', 'files'),
    [logWarningsOnly, setLogWarningsOnly] = useState(false),
    [sidebar, setSidebar] = useSetting('view.sidebar', true);
  const [help, setHelp] = useState<Topic | null>(null),
    [models, setModels] = useState(false),
    [modelBusy, setModelBusy] = useState(false),
    [model, setModel] = useState(BUILTIN);
  const [startingBatch,setStartingBatch] = useState(false);
  const [task, setTask] = useState<TaskState | null>(null),
    [collapsedTaskId, setCollapsedTaskId] = useState<string | null>(null),
    liveTask = useRef(createLiveTaskStore()),
    activeTask = useRef<ReturnType<typeof startWorkerTask> | null>(null),
    fileSnapshot = useRef<Recording[]>([]);
  const [alert, setAlert] = useState(''),
    [importNotes, setImportNotes] = useState<string[]>([]),
    [drag, setDrag] = useState(false),
    depth = useRef(0),
    upload = useRef<HTMLInputElement>(null);
  const folderUpload = useRef<HTMLInputElement>(null),
    deckRef = useRef<HTMLElement | null>(null),
    imports = useRef(new Set<AbortController>()),
    abortModel = useRef<(() => void) | null>(null),
    resetting = useRef(false),
    mounted = useRef(true),
    halfPace = useRef(false);
  const [askReset, setAskReset] = useState(false);

  function stopImports() {
    for (const c of imports.current) c.abort();
    imports.current.clear();
  }
  function clearFiles() {
    setSourceOnly(false);
    stopImports();
    setImportNotes([]);
    player.pause();
    data.clear();
  }
  async function clearResults() {
    if (task || activeTask.current) {
      logs().record({
        level: 'action',
        category: 'task',
        event: 'results.clear',
        messageZh: '清空本轮检测任务与事件列表',
        messageEn: 'Cleared detection task and event list',
        taskId: task?.snapshot.id,
      });
    }
    await activeTask.current?.cancel();
    activeTask.current = null;
    fileSnapshot.current = [];
    liveTask.current.set(null);
    setTask(null);
    setSelection('');
  }
  async function resetAll() {
    if (resetting.current) return;
    resetting.current = true;
    clearAdapterBenchmarkCache();
    try {
      stopImports();
      abortModel.current?.();
      player.pause();
      await activeTask.current?.cancel();
      activeTask.current = null;
      fileSnapshot.current = [];
      liveTask.current.set(null);
      setTask(null);
      setSelection('');
      data.clear();
      await Promise.all([store.reset(), logs().clear()]);
    } finally {
      if (mounted.current) {
        resetting.current = false;
        setAskReset(false);
      }
    }
  }

  const events = task?.events ?? emptyEvents;
  const videoMatches = useMemo(
    () => (task ? matchImportedEvents(task.events, task.snapshot, data.files) : undefined),
    [task, data.files],
  );
  const linkedEvents = videoMatches?.linkedEvents ?? events;
  const timelineEvents = useMemo(
    () =>
      joined && player.clips.length
        ? plotEvents(linkedEvents, data.files, player.clips, rec?.camera)
        : linkedEvents,
    [linkedEvents, data.files, player.clips, rec?.camera, joined],
  );
  const [darkSystem, setDarkSystem] = useState(
    () => matchMedia('(prefers-color-scheme: dark)').matches,
  );
  const light = prefs.theme === 'day' || (prefs.theme === 'system' && !darkSystem);
  useEffect(() => {
    document.documentElement.dataset.theme = light ? 'day' : 'night';
    document.documentElement.style.colorScheme = light ? 'light' : 'dark';
  }, [light]);

  useEffect(() => {
    setDocumentLocale(locale);
  }, [locale]);

  const reportedStorage = useRef<string | null>(null);
  useEffect(() => {
    mounted.current = true;
    void logs().ready();
    const media = matchMedia('(prefers-color-scheme: dark)'),
      changeTheme = () => setDarkSystem(media.matches);
    media.addEventListener('change', changeTheme);
    void Promise.all([clearLegacyModels(), retireStaticCache()]).catch((e) =>
      setAlert(String(e.message)),
    );
    try {
      localStorage.removeItem('surv:v1:model');
    } catch {}
    return () => {
      mounted.current = false;
      media.removeEventListener('change', changeTheme);
      resetting.current = true;
      stopImports();
      void activeTask.current?.cancel();
    };
  }, []);

  useEffect(() => {
    const loc = store.location;
    if (reportedStorage.current === loc) return;
    const prev = reportedStorage.current;
    reportedStorage.current = loc;
    if (loc !== 'IndexedDB' && (store.lastFlushError || prev === 'IndexedDB')) {
      logs().recordTransition(
        buildRuntimeTransition({
          domain: 'storage',
          kind: 'storage_fallback',
          phase: prev ? 'runtime' : 'init',
          fromRuntime: prev ?? 'IndexedDB',
          toRuntime: loc,
          reasonCode: 'idb_unavailable',
          reasonDetail: sanitizeLogText(store.lastFlushError),
          durationMs: store.lastFlushMs || undefined,
        }),
      );
    } else if (prev !== null || loc === 'IndexedDB') {
      logs().record({
        level: 'state',
        category: 'ui',
        event: 'storage.settings.ready',
        messageZh: `设置存储就绪：${loc}`,
        messageEn: `Settings storage ready: ${loc}`,
        durationMs: store.lastFlushMs || undefined,
        toState: loc,
      });
    }
  }, [store.location, store.version]);

  const helpTrigger = useRef<HTMLElement | null>(null);
  function showHelp(topic: Topic, button: HTMLElement) {
    helpTrigger.current = button;
    setHelp(topic);
    logs().record({
      level: 'action',
      category: 'ui',
      event: 'ui.help.open',
      messageZh: `打开离线帮助（章节：${topic}）`,
      messageEn: `Opened offline help (topic: ${topic})`,
      meta: {topic},
    });
  }

  function stepByMode(dir: -1 | 1, mode: StepMode, repeat = false) {
    if (!player.ready) return;
    if (mode === 'fixed') {
      player.seek(player.time + dir * prefs.jumpStep);
      return;
    }
    if (mode === 'scaled') {
      if (player.rate < 1) {
        if (repeat) {
          halfPace.current = !halfPace.current;
          if (halfPace.current) return;
        } else halfPace.current = false;
        player.step(dir, false, 1);
        return;
      }
      player.step(dir, false, Math.max(1, Math.round(player.rate)));
      return;
    }
    player.step(dir, false, 1);
  }

  function frameStep(dir: -1 | 1, repeat = false) {
    stepByMode(dir, prefs.stepMode === 'scaled' ? 'scaled' : 'unscaled', repeat);
  }

  const current = useRef({
    player,
    help,
    models,
    settings,
    askReset,
    drawing,
    prefs,
    stepByMode,
    frameStep,
    setSound,
    rec,
  });
  current.current = {
    player,
    help,
    models,
    settings,
    askReset,
    drawing,
    prefs,
    stepByMode,
    frameStep,
    setSound,
    rec,
  };

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const c = current.current;
      if (e.key === 'Escape' && c.drawing) {
        e.preventDefault();
        setDrawing(false);
        logs().record({
          level: 'action',
          category: 'roi',
          event: 'roi.draw.cancel',
          messageZh: '按 Esc 取消 ROI 画面框选',
          messageEn: 'Cancelled ROI drawing with Esc',
        });
        return;
      }
      const modalOpen =
        c.help ||
        c.models ||
        c.settings ||
        c.askReset ||
        !!document.querySelector('.ant-modal-wrap:not([style*="display: none"])');
      if (
        modalOpen ||
        e.metaKey ||
        e.altKey ||
        (e.target instanceof HTMLElement &&
          e.target.closest(
            'input,textarea,select,button,[role="combobox"],[role="slider"],[contenteditable]',
          ))
      )
        return;
      const p = c.player;
      const k = e.key;
      const lower = k.toLowerCase();

      // Ctrl + Left/Right: 10x fixed jump (VLC-style long jump without browser Alt+Arrow conflict)
      if (e.ctrlKey) {
        if ((k === 'ArrowLeft' || k === 'ArrowRight') && !e.shiftKey) {
          e.preventDefault();
          if (p.ready) {
            const delta = (k === 'ArrowRight' ? 1 : -1) * c.prefs.jumpStep * 10;
            logs().record({
              level: 'action',
              category: 'playback',
              event: 'playback.skip',
              messageZh: `快捷键长跳转 ${delta > 0 ? '+' : ''}${delta}s`,
              messageEn: `Shortcut long skip ${delta > 0 ? '+' : ''}${delta}s`,
              fileId: c.rec?.id,
            });
            p.seek(p.time + delta);
          }
        }
        return;
      }

      if (k === ' ') {
        e.preventDefault();
        p.toggle();
        return;
      }
      if (lower === 'e') {
        e.preventDefault();
        c.frameStep(e.shiftKey ? -1 : 1, e.repeat);
        return;
      }
      if (k === 'ArrowLeft' || k === 'ArrowRight') {
        e.preventDefault();
        const dir: -1 | 1 = k === 'ArrowRight' ? 1 : -1;
        if (e.shiftKey) {
          if (p.ready) p.seek(p.time + dir * c.prefs.jumpStep);
        } else {
          c.stepByMode(dir, c.prefs.stepMode, e.repeat);
        }
        return;
      }
      if (k === 'ArrowUp' || k === 'ArrowDown' || k === ']' || k === '[') {
        e.preventDefault();
        const delta = k === 'ArrowUp' || k === ']' ? 1 : -1;
        const idx = Math.max(0, RATES.indexOf(p.rate));
        p.setRate(RATES[Math.max(0, Math.min(RATES.length - 1, idx + delta))]);
        return;
      }
      if (k === '=' && !e.shiftKey) {
        e.preventDefault();
        p.setRate(1);
        return;
      }
      if (lower === 'f' && !e.shiftKey) {
        e.preventDefault();
        const enter = !document.fullscreenElement;
        logs().record({
          level: 'action',
          category: 'playback',
          event: 'playback.fullscreen',
          messageZh: enter ? '快捷键进入全屏' : '快捷键退出全屏',
          messageEn: enter ? 'Entered fullscreen via shortcut' : 'Exited fullscreen via shortcut',
        });
        if (document.fullscreenElement) void document.exitFullscreen();
        else void deckRef.current?.requestFullscreen();
        return;
      }
      if (lower === 'm' && !e.shiftKey) {
        e.preventDefault();
        if (c.rec?.info?.audio && c.rec.info.kind === 2) {
          c.setSound((v) => {
            logs().record({
              level: 'action',
              category: 'playback',
              event: 'playback.audio',
              messageZh: !v ? '快捷键开启音轨' : '快捷键静音音轨',
              messageEn: !v ? 'Enabled audio via shortcut' : 'Muted audio via shortcut',
              fileId: c.rec?.id,
            });
            return !v;
          });
        }
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, []);

  async function beforeSwitch() {
    setModelBusy(true);
    if (activeTask.current) await activeTask.current.cancel();
    setModel(BUILTIN);
  }
  function addRegion(
    rect: Rect = {x: 0.32, y: 0.32, w: 0.36, h: 0.36},
    source: 'draw' | 'center' = 'center',
    durationMs?: number,
  ) {
    if (regions.length >= 5) {
      logs().record({
        level: 'state',
        category: 'roi',
        event: 'roi.limit_reached',
        messageZh: '检测区域已达上限（5/5），阻止继续新增',
        messageEn: 'ROI limit reached (5/5); blocked new region',
      });
      return;
    }
    const number = [1, 2, 3, 4, 5].find((n) => !regions.some((r) => r.number === n))!;
    const r = {
      ...rect,
      id: crypto.randomUUID(),
      number,
      name: t.regionDefaultName(number),
      enabled: true,
    };
    setRegions((rows) => [...rows, r]);
    setSelected(r.id);
    setDrawing(false);
    setTab('regions');
    logs().record({
      level: 'action',
      category: 'roi',
      event: source === 'draw' ? 'roi.add.draw' : 'roi.add.center',
      messageZh: `${source === 'draw' ? '框选新增' : '居中添加'}区域 R${r.number}（${r.name}）`,
      messageEn: `${source === 'draw' ? 'Drew' : 'Added centered'} region R${r.number} (${r.name})`,
      durationMs,
      roiId: r.id,
      meta: {
        roiName: r.name,
        number: r.number,
        x: Math.round(r.x * 1000) / 10,
        y: Math.round(r.y * 1000) / 10,
        w: Math.round(r.w * 1000) / 10,
        h: Math.round(r.h * 1000) / 10,
      },
    });
  }
  const {change, failed: featureFailures} = useJitterFeatures(regions, setRegions, player.canvas, player.ready);
  function visit(e: MotionEvent) {
    setSelection(e.id);
    logs().record({
      level: 'action',
      category: 'task',
      event: 'results.event_jump',
      messageZh: `点击事件跳转回放：${e.roiName} · ${e.fileName} @ ${e.start.toFixed(2)}s`,
      messageEn: `Jumped to detected event: ${e.roiName} · ${e.fileName} @ ${e.start.toFixed(2)}s`,
      fileId: e.fileId,
      roiId: e.roiId,
      taskId: task?.snapshot.id,
      meta: {fileName: e.fileName, roiName: e.roiName, startSec: Math.round(e.start * 100) / 100},
    });
    if (matchMedia('(max-width:760px)').matches)
      document.querySelector('.video-card')?.scrollIntoView({block: 'start'});
    if (tab !== 'events') setOverlay(true);
    const original = events.find((row) => row.id === e.id) ?? e;
    const matched = videoMatches?.byEventId.get(original.id);
    const r =
      matched?.recording ??
      data.files.find((f) => f.id === original.fileId) ??
      fileSnapshot.current.find((f) => f.id === original.fileId);
    if (!r) return;
    const group =
      r.camera === rec?.camera
        ? player.clips
        : clipsFor(
            data.files.some((f) => f.id === r.id) ? data.files : [...data.files, r],
            r.camera,
          );
    const segment = group.find((c) => c.record.id === r.id);
    if (joined && (!segment || original.start < segment.input)) setSourceOnly(true);
    if (!data.files.some((f) => f.id === r.id)) data.restore(r);
    player.local(r, original.start, false);
  }

  const ready = data.files.filter((r) => r.keys && !r.error).length,
    busy = startingBatch || task?.status === 'running' || task?.status === 'cancelling',
    enabled = regions.filter((r) => r.enabled).length;
  const durations = data.files.flatMap((f) => (f.info && !f.error ? [f.info.duration] : []));
  const longestDuration = durations.length ? Math.max(...durations) : undefined;
  const issues = parameterErrors(params, longestDuration, locale);
  const regionIssue = regions
    .filter((r) => r.enabled)
    .flatMap((r) =>
      Object.values(regionParameterErrors(r, longestDuration, locale)).map(
        (msg) => `${r.name}: ${msg}`,
      ),
    )[0];
  const pendingFeatures = regions.find((r) => r.enabled && r.params?.detectionMode === 'micro_jitter'
    && r.params.minChangedPixelPercent === undefined && !r.jitterFeatures);
  const error = Object.values(issues)[0] ?? regionIssue ?? (pendingFeatures
    ? (featureFailures.has(pendingFeatures.id) ? t.roiFeaturesError : t.roiFeaturesPending) : '');
  const why =
    (modelBusy ? t.whyModelBusy : '') ||
    error ||
    (!data.files.length
      ? t.whyNoFiles
      : data.files.some((f) => !f.keys && !f.error)
        ? t.whyIndexing
        : !ready
          ? t.whyNoReady
          : !enabled
            ? t.whyNoRegion
            : '');

  function run() {
    if (why || activeTask.current || busy) return;
    setAlert('');
    fileSnapshot.current = data.files.slice();
    setStartingBatch(true);
    try {
      const handle = startWorkerTask(
        data.files,
        regions,
        params,
        model,
        prefs.mode,
        (s) => {
          if (resetting.current) return;
          if (activeTask.current && activeTask.current.snapshot.id !== s.snapshot.id) return;
          setStartingBatch(false);
          liveTask.current.set(s);
          const terminal = terminalStatus(s.status);
          setTask((prev) => {
            if (!prev || prev.snapshot.id !== s.snapshot.id || prev.status !== s.status || terminal)
              return s;
            return prev;
          });
          if (terminal) activeTask.current = null;
        },
        (msg) => { activeTask.current = null; setStartingBatch(false); if (!resetting.current) setAlert(msg); },
      );
      activeTask.current = handle;
    } catch (e) {
      setStartingBatch(false);
      setAlert(String((e as Error).message));
    }
  }

  const changed = useMemo(
    () =>
      Boolean(
        task &&
        (JSON.stringify(task.snapshot.params) !== JSON.stringify(params) ||
          JSON.stringify(task.snapshot.regions) !==
            JSON.stringify(regions.filter(r=>r.enabled).map(r=>snapshotRegion(r, params))) ||
          task.snapshot.model.id !== model.id ||
          JSON.stringify(task.snapshot.files) !== JSON.stringify(data.files.map((f) => f.id))),
      ),
    [task?.snapshot, params, regions, model.id, data.files],
  );

  async function handleImportResults(file: File, signal: AbortSignal) {
    if (busy) return;
    const span = logs().startSpan({
      level: 'action',
      category: 'task',
      event: 'results.import',
      messageZh: `导入运动侦测结果文件：${file.name}`,
      messageEn: `Importing motion detection results: ${file.name}`,
    });
    try {
      const payload = await openEvents(file, signal);
      signal.throwIfAborted();
      if (activeTask.current || resetting.current) {
        span.end({messageZh: '已取消事件导入', messageEn: 'Event import cancelled'});
        return;
      }
      const matchPreview = matchImportedEvents(payload.events, payload.snapshot, data.files);
      const initial = emptyTask(payload.snapshot, hostCores);
      const status =
        payload.status === 'cancelled' || payload.status === 'failed' ? payload.status : 'done';
      const complete = status === 'done' && !payload.partial;
      const importedTask: TaskState = {
        ...initial,
        status,
        phase: status === 'done' && payload.partial ? 'partial' : status,
        files: initial.files.map((f) => ({
          ...f,
          done: complete ? f.duration : 0,
          complete,
          error: payload.errors[f.id] ?? f.error,
        })),
        progress: complete ? 1 : 0,
        count: payload.events.length,
        events: payload.events,
        message: t.importedBannerTitle(payload.format, payload.fileName),
        resources: {
          ...initial.resources,
          jitterFiles: payload.jitterFiles,
          jitterRegions: payload.jitterRegions,
          ...payload.batchSummary,
        },
        partial: payload.partial,
        imported: {
          sourceFormat: payload.format,
          provenance: payload.provenance,
          fileName: payload.fileName,
          importedAt: new Date().toISOString(),
        },
      };
      activeTask.current = null;
      fileSnapshot.current = [];
      liveTask.current.set(importedTask);
      setTask(importedTask);
      setCollapsedTaskId(null);
      setSelection('');
      setTab('events');
      setAlert('');
      span.end({
        messageZh: t.importSuccess(
          payload.events.length,
          matchPreview.matchedEventCount,
          matchPreview.missingEventCount,
        ),
        messageEn: `Imported ${payload.events.length} events (${matchPreview.matchedEventCount} matched, ${matchPreview.missingEventCount} missing video)`,
        meta: {
          format: payload.format,
          total: payload.events.length,
          matched: matchPreview.matchedEventCount,
          missing: matchPreview.missingEventCount,
        },
      });
    } catch (e) {
      if (signal.aborted) {
        span.end({messageZh: '已取消事件导入', messageEn: 'Event import cancelled'});
        return;
      }
      span.end({
        level: 'error',
        messageZh: `导入运动侦测结果失败：${(e as Error).message}`,
        messageEn: `Failed to import detection results: ${(e as Error).message}`,
      });
      throw e;
    }
  }

  function handleRestoreSnapshotRegions() {
    const snapRegions = task?.snapshot.regions;
    if (!snapRegions?.length) return;
    const restored = analysisRegions(snapRegions);
    if (!restored.length) return;
    setRegions(restored);
    setSelected(restored[0].id);
    logs().record({
      level: 'action',
      category: 'roi',
      event: 'roi.restore_snapshot',
      messageZh: `从导入结果快照恢复 ${restored.length} 个检测区域`,
      messageEn: `Restored ${restored.length} ROI region(s) from imported snapshot`,
      meta: {count: restored.length},
    });
  }

  const form = (
    label: string,
    key: Exclude<
      keyof Params,
      | 'disableLiteRt'
      | 'accelerator'
      | 'gpuSelection'
      | 'nightEnhance'
      | 'recallMode'
    >,
    min: number,
    max: number,
    step: number,
    tip: string,
    extraClass = '',
  ) => (
    <label className={'field ' + extraClass} data-hint="motion" data-tip={tip} key={key}>
      {label}
      <InputNumber
        size="small"
        aria-label={label}
        aria-invalid={!!issues[key]}
        aria-describedby={issues[key] ? 'error-' + key : undefined}
        status={issues[key] ? 'error' : undefined}
        min={min}
        max={max}
        step={step}
        value={
          key === 'interval'
            ? params.interval === 0
              ? null
              : Number.isFinite(params.interval)
                ? params.interval
                : null
            : Number.isFinite(params[key])
              ? params[key]
              : null
        }
        placeholder={
          key === 'interval'
            ? rec?.info?.fps
              ? t.paramIntervalPlaceholderFps((1 / rec.info.fps).toFixed(3), rec.info.fps)
              : t.paramIntervalPlaceholderAuto
            : undefined
        }
        onChange={(v) =>
          setParams((s) => ({
            ...s,
            [key]: key === 'interval' && v === null ? 0 : v === null ? NaN : Number(v),
          }))
        }
      />
      {issues[key] && (
        <small className="error" id={'error-' + key}>
          {issues[key]}
        </small>
      )}
    </label>
  );

  function openFiles() {
    upload.current?.click();
  }
  function openFolder() {
    folderUpload.current?.click();
  }
  async function importRecordings(
    read: (signal: AbortSignal) => Promise<ImportResult>,
    source: 'folder' | 'drop' = 'folder',
  ) {
    const c = new AbortController();
    if (!imports.current.size) setImportNotes([]);
    imports.current.add(c);
    const span = logs().startSpan({
      level: 'action',
      category: 'files',
      event: source === 'drop' ? 'files.import.drop' : 'files.import.folder',
      messageZh: source === 'drop' ? '拖放导入录像' : '递归扫描录像文件夹',
      messageEn: source === 'drop' ? 'Drag-and-drop import' : 'Folder recursive video scan',
    });
    try {
      const {files, issues: importIssues} = await read(c.signal);
      c.signal.throwIfAborted();
      if (files.length) add(files);
      if (importIssues.length) setImportNotes((prior) => prior.concat(importIssues));
      else if (!files.length) setImportNotes((prior) => [...prior, t.noPlayableSelected]);
      span.end({
        level: importIssues.length && !files.length ? 'warn' : 'state',
        messageZh: `${source === 'drop' ? '拖放导入' : '文件夹导入'}扫描完成：识别 ${files.length} 个可播录像，提示 ${importIssues.length} 项`,
        messageEn: `${source === 'drop' ? 'Drop' : 'Folder'} scan finished: ${files.length} playable video(s), ${importIssues.length} notice(s)`,
        meta: {playable: files.length, issues: importIssues.length},
      });
    } catch (e) {
      if (!c.signal.aborted) {
        setImportNotes((prior) => [...prior, (e as Error).message]);
        span.end({
          level: 'error',
          messageZh: `录像导入失败：${(e as Error).message}`,
          messageEn: `Recording import failed: ${(e as Error).message}`,
        });
      }
    } finally {
      imports.current.delete(c);
    }
  }
  function add(files: FileList | File[] | LocalFile[]) {
    data.add(files);
    setTab('files');
    setSidebar(true);
  }

  const activeModelEst = useMemo(() => estimateModelResources(model), [model]);
  const activeModelTip = useMemo(
    () =>
      t.tips.modelsBtn + '\n\n' + formatModelEstimateTooltip(model.name, activeModelEst, locale),
    [t.tips.modelsBtn, model.name, activeModelEst, locale],
  );
  const minGpuBudgetMiB = useMemo(
    () => estimateGpuMinimumBudgetMiB(data.files, model, params),
    [data.files, model, params.interval],
  );
  const themeOptions: {value: ThemeMode; label: string; icon: string}[] = [
    {value: 'system', label: t.themeSystem, icon: 'monitor'},
    {value: 'day', label: t.themeDay, icon: 'sun'},
    {value: 'night', label: t.themeNight, icon: 'moon'},
  ];
  const themeIdx = Math.max(
    0,
    themeOptions.findIndex((o) => o.value === prefs.theme),
  );
  const currentTheme = themeOptions[themeIdx];
  const nextTheme = themeOptions[(themeIdx + 1) % themeOptions.length];

  const language=useMemo(()=>({locale,t}),[locale,t]);
  const workbenchTheme=useMemo(()=>({
    algorithm:light?theme.defaultAlgorithm:theme.darkAlgorithm,
    token:{colorPrimary:light?'#087a66':'#60d8be',borderRadius:6,colorBgBase:light?'#ffffff':'#17212a',controlHeight:30},
  }),[light]);
  return (
    <I18nContext.Provider value={language}>
      <ConfigProvider
        locale={locale === 'en-US' ? enUS : zhCN}
        button={buttonStyle}
        theme={workbenchTheme}
      >
        <div
          className={'workbench ' + (light ? 'light' : '')}
          onDragEnter={(e) => {
            if (e.dataTransfer.types.includes('Files')) {
              e.preventDefault();
              depth.current++;
              setDrag(true);
            }
          }}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes('Files')) e.preventDefault();
          }}
          onDragLeave={() => {
            if (--depth.current <= 0) {
              setDrag(false);
              depth.current = 0;
            }
          }}
          onDrop={(e) => {
            setDrag(false);
            depth.current = 0;
            const transfer = e.dataTransfer;
            if (
              !transfer.files?.length &&
              !Array.from(transfer.items ?? []).some((i) => i.kind === 'file')
            )
              return;
            e.preventDefault();
            void importRecordings((signal) => droppedFiles(transfer, signal), 'drop');
          }}
        >
          <header className="topbar">
            <div className="brand-group">
              <div className="brand" data-tip={t.tips.brand}>
                <span className="brand-icon">
                  <Icon name="scan" size={22} />
                </span>
                <h1>{t.brandName}</h1>
                <i />
                <span>{t.brandSub}</span>
              </div>
              <div className="desk-stats">
                <span className="local-status" data-tip={t.tips.localStatus}>
                  <i />
                  {t.localStatus}
                </span>
                <span className="stat-pill">{t.packetsCount(data.files.length)}</span>
                <span className="stat-pill">{t.enabledRegionsCount(enabled)}</span>
              </div>
            </div>
            <div className="top-actions">
              <Button
                type="primary"
                size="small"
                icon={<Icon name="open" size={14} />}
                onClick={openFiles}
                data-hint="files"
                data-tip={t.tips.importFiles}
              >
                {t.importBtn}
              </Button>
              <Button
                size="small"
                icon={<Icon name="folder" size={14} />}
                onClick={openFolder}
                data-hint="files"
                data-tip={t.tips.importFolder}
              >
                {t.folderBtn}
              </Button>
              <button
                type="button"
                className="top-btn"
                aria-label={t.modelsBtn}
                onClick={() => {
                  setModels(true);
                  logs().record({
                    level: 'action',
                    category: 'model',
                    event: 'model.modal.open',
                    messageZh: '打开识别模型管理弹窗',
                    messageEn: 'Opened model management modal',
                    modelId: model.id,
                  });
                }}
                data-hint="model"
                data-tip={activeModelTip}
              >
                <Icon name="model" size={15} />
                <span>{t.modelsBtn}</span>
              </button>
              <button
                type="button"
                className="top-btn"
                aria-label={t.settingsAria}
                data-tip={t.tips.settingsBtn}
                onClick={() => {
                  setSettings(true);
                  logs().record({
                    level: 'action',
                    category: 'ui',
                    event: 'settings.open',
                    messageZh: '打开高级配置弹窗',
                    messageEn: 'Opened Advanced Settings modal',
                  });
                }}
              >
                <Icon name="settings" size={15} />
                <span>{t.settingsBtn}</span>
              </button>
              <button
                type="button"
                className="top-btn"
                aria-label={t.helpAria}
                data-tip={t.tips.helpBtn}
                onClick={(e) => showHelp('files', e.currentTarget)}
              >
                <Icon name="help" size={15} />
                <span>{t.helpBtn}</span>
              </button>
              <button
                type="button"
                aria-label={sidebar ? t.sidebarCollapse : t.sidebarExpand}
                data-tip={t.tips.sidebarToggle}
                className={'icon-btn panel-toggle ' + (sidebar ? 'active' : '')}
                onClick={() =>
                  setSidebar((v) => {
                    logs().record({
                      level: 'action',
                      category: 'ui',
                      event: 'ui.sidebar.toggle',
                      messageZh: v ? '折叠分析侧栏' : '展开分析侧栏',
                      messageEn: v ? 'Collapsed side panel' : 'Expanded side panel',
                      fromState: v ? 'expanded' : 'collapsed',
                      toState: !v ? 'expanded' : 'collapsed',
                    });
                    return !v;
                  })
                }
              >
                <Icon name="panel" size={16} />
              </button>
              <i className="top-sep" aria-hidden="true" />
              <button
                type="button"
                className={'theme-toggle theme-mode-' + prefs.theme}
                aria-label={t.themeToggleAria(currentTheme.label, nextTheme.label)}
                data-theme-mode={prefs.theme}
                data-tip={t.tips.themeToggle(prefs.theme, light)}
                onClick={() => updatePrefs({theme: nextTheme.value})}
              >
                <Icon name={currentTheme.icon} size={16} />
              </button>
              <button
                type="button"
                className="top-btn lang-btn"
                aria-label={t.langSwitch}
                data-tip={t.tips.langSwitch}
                onClick={() => updatePrefs({lang: locale === 'zh-CN' ? 'en-US' : 'zh-CN'})}
              >
                <Icon name="globe" size={15} />
                <span>{t.langButton}</span>
              </button>
            </div>
          </header>
          <input
            type="file"
            ref={upload}
            multiple
            aria-label={t.pickLocalFilesAria}
            hidden
            onChange={(e) => {
              if (e.target.files?.length) {
                setImportNotes([]);
                add(e.target.files);
              }
              e.target.value = '';
            }}
          />
          <input
            type="file"
            ref={(el) => {
              folderUpload.current = el;
              el?.setAttribute('webkitdirectory', '');
            }}
            multiple
            hidden
            aria-label={t.pickFolderAria}
            onChange={(e) => {
              const files = Array.from(e.target.files ?? []).map((file) => ({
                file,
                path: file.webkitRelativePath || file.name,
              }));
              e.target.value = '';
              if (files.length)
                void importRecordings((signal) => playableFiles(files, signal), 'folder');
            }}
          />
          <input
            type="file"
            ref={(el) => {
              folder.folderInput.current = el;
              el?.setAttribute('webkitdirectory', '');
            }}
            multiple
            hidden
            aria-label={t.pickReadonlyModelDirAria}
            onChange={(e) => {
              if (e.target.files) folder.readonly(e.target.files);
              e.target.value = '';
            }}
          />
          <main>
            {(importNotes.length > 0 || alert) && (
              <div className="alert-stack">
                {importNotes.length > 0 && (
                  <div className="alert import-notes" role="alert">
                    <div>
                      <b>{t.importNotesTitle}</b>
                      <ul>
                        {importNotes.map((note, i) => (
                          <li key={i}>{note}</li>
                        ))}
                      </ul>
                      <div className="import-note-actions">
                        <Button size="small" onClick={openFiles}>
                          {t.importBtn}
                        </Button>
                        <Button size="small" onClick={openFolder}>
                          {t.folderBtn}
                        </Button>
                      </div>
                    </div>
                    <button
                      className="icon-btn"
                      aria-label={t.closeImportNotes}
                      data-tip={t.closeImportNotes}
                      onClick={() => setImportNotes([])}
                    >
                      <Icon name="close" size={15} />
                    </button>
                  </div>
                )}
                {alert && (
                  <div className="alert" role="alert">
                    <span>{alert}</span>
                    <button
                      className="icon-btn"
                      aria-label={t.closeAlert}
                      data-tip={t.closeAlert}
                      onClick={() => setAlert('')}
                    >
                      <Icon name="close" size={15} />
                    </button>
                  </div>
                )}
              </div>
            )}
            <div className={'workspace-grid ' + (!sidebar ? 'collapsed' : '')}>
              <div className="visuals">
                <VideoDeck
                  record={rec}
                  player={player}
                  regions={regions}
                  reviewing={tab === 'events'}
                  selected={selected}
                  select={setSelected}
                  change={change}
                  draw={drawing}
                  finish={(r, durationMs) => addRegion(r, 'draw', durationMs)}
                  open={openFiles}
                  openFolder={openFolder}
                  events={linkedEvents}
                  overlay={overlay}
                  setOverlay={setOverlay}
                  stepMode={prefs.stepMode}
                  setStepMode={(stepMode) => updatePrefs({stepMode})}
                  jumpStep={prefs.jumpStep}
                  setJumpStep={(jumpStep) => updatePrefs({jumpStep})}
                  onFrameStep={(dir) => frameStep(dir, false)}
                  sound={sound}
                  setSound={setSound}
                  deckRef={deckRef}
                  resetView={() => {
                    player.pause();
                    player.seek(0, false);
                    player.setRate(prefs.rate);
                    setOverlay(true);
                    logs().record({
                      level: 'action',
                      category: 'playback',
                      event: 'playback.reset_view',
                      messageZh: `复位播控视图（00:00:00 · ${prefs.rate}×）`,
                      messageEn: `Reset playback view (00:00:00 · ${prefs.rate}x)`,
                      fileId: rec?.id,
                    });
                  }}
                />
                <Timeline
                  light={light}
                  key={joined ? rec?.camera : rec?.id}
                  record={rec}
                  clock={player.timelineClock}
                  time={player.time}
                  duration={player.duration}
                  wallAt={player.wallAt}
                  clips={joined ? player.clips : undefined}
                  events={timelineEvents}
                  onSeek={player.seek}
                  onEvent={visit}
                  jumpStep={prefs.jumpStep}
                />
              </div>
              {sidebar && (
                <aside className="side-card">
                  <div className="card-head">
                    <div>
                      <Icon name="settings" size={15} />
                      <h2>{t.sidePanelTitle}</h2>
                    </div>
                    <button
                      className="icon-btn"
                      aria-label={t.paramHelpAria}
                      data-tip={t.tips.helpBtn}
                      onClick={(e) =>
                        showHelp(
                          tab === 'regions'
                            ? 'roi'
                            : tab === 'events'
                              ? 'results'
                              : tab === 'logs'
                                ? 'logs'
                                : 'files',
                          e.currentTarget,
                        )
                      }
                    >
                      <Icon name="help" size={15} />
                    </button>
                  </div>
                  <div className="side-tabs" role="tablist">
                    {(['files', 'regions', 'events', 'logs'] as const).map((key, i) => (
                      <button
                        key={key}
                        role="tab"
                        aria-selected={tab === key}
                        data-tip={
                          [t.tips.tabFiles, t.tips.tabRegions, t.tips.tabEvents, t.tips.tabLogs][i]
                        }
                        onClick={() => {
                          if (key !== tab) {
                            logs().record({
                              level: 'action',
                              category: 'ui',
                              event: 'ui.tab.change',
                              messageZh: `切换侧栏标签：${tab} → ${key}`,
                              messageEn: `Switched sidebar tab: ${tab} -> ${key}`,
                              fromState: tab,
                              toState: key,
                            });
                            setTab(key);
                          }
                        }}
                        className={tab === key ? 'active' : ''}
                      >
                        {[t.tabFiles, t.tabRegions, t.tabEvents, t.tabLogs][i]}
                        {key === 'logs' && <LogTabBadge />}
                      </button>
                    ))}
                  </div>
                  <div className="side-scroll" role="tabpanel">
                    <RetainedTab visible={tab === 'files'}>
                      <Files
                        files={data.files}
                        rec={rec}
                        joined={joined}
                        setJoined={(v) => {
                          setJoined(v);
                          if (v) {
                            const first = clipsFor(data.files, rec?.camera)[0];
                            if (first) player.local(first.record, first.input, false);
                          }
                        }}
                        openFolder={openFolder}
                        clear={clearFiles}
                        activate={(id) => {
                          setSourceOnly(true);
                          data.setActive(id);
                          const f = data.files.find((x) => x.id === id);
                          if (f) {
                            logs().record({
                              level: 'action',
                              category: 'files',
                              event: 'files.select',
                              messageZh: `切换预览单文件：${f.relativePath || f.file.name}`,
                              messageEn: `Selected recording file: ${f.relativePath || f.file.name}`,
                              fileId: id,
                              meta: {fileName: f.file.name},
                            });
                          }
                        }}
                        group={(id) => {
                          const r = data.files.find((f) => f.id === id);
                          if (r) {
                            setJoined(true);
                            logs().record({
                              level: 'action',
                              category: 'files',
                              event: 'files.camera_group',
                              messageZh: `切换摄像头分组：${r.camera ?? r.file.name}`,
                              messageEn: `Switched camera group: ${r.camera ?? r.file.name}`,
                              fileId: r.id,
                              meta: {camera: r.camera},
                            });
                            const c = clipsFor(data.files, r.camera)[0];
                            if (c) player.local(c.record, c.input, false);
                            else data.setActive(r.id);
                          }
                        }}
                        remove={data.remove}
                        open={openFiles}
                      />
                    </RetainedTab>
                    <RetainedTab visible={tab === 'regions'}>
                      <>
                        <RegionPanel
                          labels={model.labels}
                          regions={regions}
                          selected={selected}
                          select={setSelected}
                          change={change}
                          globalParams={params}
                          featureFailures={featureFailures}
                          longest={longestDuration}
                          remove={(id) => {
                            const target = regions.find((r) => r.id === id);
                            const next = nextSelectedAfterRemove(regions, selected, id);
                            setRegions((rs) => rs.filter((r) => r.id !== id));
                            setSelected(next);
                            if (target) {
                              logs().record({
                                level: 'action',
                                category: 'roi',
                                event: 'roi.remove',
                                messageZh: `删除区域 R${target.number}（${target.name}）`,
                                messageEn: `Deleted region R${target.number} (${target.name})`,
                                roiId: id,
                                meta: {roiName: target.name, number: target.number},
                              });
                            }
                          }}
                          add={() => addRegion(undefined, 'center')}
                          clear={() => {
                            const count = regions.length;
                            setRegions([]);
                            setSelected('');
                            setDrawing(false);
                            if (count) {
                              logs().record({
                                level: 'action',
                                category: 'roi',
                                event: 'roi.clear',
                                messageZh: `清空全部检测区域（${count} 个）`,
                                messageEn: `Cleared all ROI regions (${count})`,
                                meta: {count},
                              });
                            }
                          }}
                          drawing={drawing}
                          draw={() => {
                            if (!rec?.info) {
                              setAlert(t.selectVideoFirstForDraw);
                              return;
                            }
                            setDrawing((v) => {
                              logs().record({
                                level: 'action',
                                category: 'roi',
                                event: v ? 'roi.draw.cancel' : 'roi.draw.start',
                                messageZh: v ? '退出画面框选模式' : '进入 ROI 画面框选模式',
                                messageEn: v
                                  ? 'Exited ROI drawing mode'
                                  : 'Entered ROI drawing mode',
                              });
                              return !v;
                            });
                          }}
                        />
                        <div className="section-label divider">
                          <h3>{t.motionParamsTitle}</h3>
                          <div className="section-actions">
                            <Button
                              size="small"
                              data-tip={t.tips.resetParams}
                              onClick={() => {
                                const motion = defaultParams(hostCores);
                                const defaultsCopy = {...params,interval:motion.interval,minimum:motion.minimum,
                                  sensitivity:motion.sensitivity,confidence:motion.confidence,nightEnhance:motion.nightEnhance,recallMode:motion.recallMode};
                                loggedParams.current = defaultsCopy;
                                setParams(defaultsCopy);
                                logs().record({
                                  level: 'action',
                                  category: 'params',
                                  event: 'params.reset',
                                  messageZh: '还原全部运动检测参数为默认值',
                                  messageEn: 'Reset all motion detection parameters to defaults',
                                });
                              }}
                            >
                              {t.resetParamsBtn}
                            </Button>
                            <button
                              className="icon-btn"
                              aria-label={t.motionHelpAria}
                              data-tip={t.tips.helpBtn}
                              onClick={(e) => showHelp('motion', e.currentTarget)}
                            >
                              <Icon name="help" size={14} />
                            </button>
                          </div>
                        </div>
                        <div className="form-grid">
                          {form(t.paramInterval, 'interval', 0, 3600, 0.1, t.tips.paramInterval)}
                          {form(
                            t.paramMinimum,
                            'minimum',
                            0,
                            durations.length ? Math.max(...durations) : Number.MAX_SAFE_INTEGER,
                            0.1,
                            t.tips.paramMinimum,
                          )}
                          {form(
                            t.paramSensitivity,
                            'sensitivity',
                            0,
                            100,
                            1,
                            t.tips.paramSensitivity,
                          )}
                          {form(
                            t.paramConfidence,
                            'confidence',
                            0,
                            1,
                            0.05,
                            t.tips.paramConfidence,
                          )}
                          <label
                            className="field param-select-field"
                            data-hint="motion"
                            data-tip={t.tips.paramNightEnhance}
                          >
                            {t.paramNightEnhance}
                            <Select
                              size="small"
                              aria-label={t.paramNightEnhance}
                              value={params.nightEnhance ?? 'auto'}
                              onChange={(v: NightEnhanceMode) =>
                                setParams((s) => ({...s, nightEnhance: v}))
                              }
                              options={[
                                {value: 'auto', label: t.nightEnhanceAuto},
                                {value: 'on', label: t.nightEnhanceOn},
                                {value: 'off', label: t.nightEnhanceOff},
                              ]}
                            />
                          </label>

                        </div>
                        <button
                          className="model-link"
                          data-hint="model"
                          data-tip={activeModelTip}
                          onClick={() => {
                            setModels(true);
                            logs().record({
                              level: 'action',
                              category: 'model',
                              event: 'model.modal.open',
                              messageZh: '打开识别模型管理弹窗',
                              messageEn: 'Opened model management modal',
                              modelId: model.id,
                            });
                          }}
                        >
                          <Icon name="model" size={15} /> {model.name} <span>{t.changeModel}</span>
                        </button>
                        {error && (
                          <p role="alert" className="error">
                            {error}
                          </p>
                        )}
                      </>
                    </RetainedTab>
                    {tab === 'events' ? (
                      <Results
                        clear={clearResults}
                        task={task}
                        select={visit}
                        selection={selection}
                        videoMatches={videoMatches}
                        onImport={handleImportResults}
                        onRestoreRegions={handleRestoreSnapshotRegions}
                        canRestoreRegions={Boolean(
                          task?.imported && task.snapshot.regions.length > 0,
                        )}
                        busy={busy}
                      />
                    ) : tab === 'logs' ? (
                      <Logs warningsOnly={logWarningsOnly} setWarningsOnly={setLogWarningsOnly} />
                    ) : null}
                  </div>
                  <TaskProgress
                    starting={startingBatch}
                    task={task}
                    store={liveTask.current}
                    collapsedTaskId={collapsedTaskId}
                    onCollapseChange={setCollapsedTaskId}
                    changed={!!changed}
                    why={why}
                    run={run}
                    cancel={() => activeTask.current?.cancel()}
                    onViewWarnings={() => {
                      setLogWarningsOnly(true);
                      setTab('logs');
                      logs().record({
                        level: 'action',
                        category: 'ui',
                        event: 'ui.logs.view_warnings',
                        messageZh: '从任务进度面板跳转到运行日志警示',
                        messageEn: 'Jumped to runtime log warnings from Task Progress',
                        taskId: task?.snapshot.id,
                      });
                    }}
                  />
                </aside>
              )}
            </div>
          </main>
          <footer>
            <span>
              <Icon name="shield" size={13} /> {t.footerLocal}
            </span>
            <span className="footer-shortcuts">
              <Icon name="keyboard" size={13} /> {t.footerShortcuts}
            </span>
            <span>{t.footerPrivacy}</span>
          </footer>
          {drag && (
            <div className="drop-overlay">
              <Icon name="open" size={48} /> {t.dropOverlay}
            </div>
          )}
          <Help
            topic={help}
            close={() => setHelp(null)}
            restore={() => helpTrigger.current?.focus({preventScroll: true})}
          />
          <Hints delay={prefs.delay} />
          <Models
            acceleration={params}
            directory={folder}
            abortRef={abortModel}
            report={setAlert}
            open={models}
            close={() => setModels(false)}
            active={model}
            beforeSwitch={beforeSwitch}
            select={setModel}
            finishSwitch={() => setModelBusy(false)}
            running={busy}
          />
          <Modal
            open={askReset}
            title={t.resetModalTitle}
            okText={t.resetModalOk}
            cancelText={t.cancelBtn}
            onCancel={() => setAskReset(false)}
            onOk={resetAll}
          >
            <p>{t.resetModalBody}</p>
          </Modal>
          <AdvancedSettings
            settings={settings}
            params={params}
            prefs={prefs}
            folder={folder}
            minGpuBudgetMiB={minGpuBudgetMiB}
            close={() => setSettings(false)}
            reset={() => setAskReset(true)}
            help={(el) => showHelp('settings', el)}
            apply={(next, merged) => {
              storedParams.current = loggedParams.current = next;
              setParams(next);
              setPrefs(merged);
              setSettings(false);
              store.batch(() => {
                store.set('params', next, params);
                if (next.prioritySpeedRatio !== params.prioritySpeedRatio)
                  store.set('relativeSpeedThreshold', true);
                store.set('preferences', merged, prefs);
                if (merged.rate !== prefs.rate) player.setRate(merged.rate);
              });
            }}
          />
        </div>
      </ConfigProvider>
    </I18nContext.Provider>
  );
}
