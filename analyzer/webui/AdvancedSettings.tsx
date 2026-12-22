import {useEffect, useLayoutEffect, useState, useMemo, useRef} from 'react';
import {Button, Checkbox, InputNumber, Modal, Select} from 'antd';
import {Icon} from '../../ui/Icon';
import {cpuBudget, detectCpuCores, RATES} from '../../config/defaults';
import {settings as repository} from '../../components/settings/cache';
import type {Preferences} from '../../components/settings/preferences';
import type {
  GpuDiagnostic,
  GpuEnvironmentReport,
  GpuSelection,
  Params,
} from '../../components/contracts/types';
import {
  probeGpuEnvironment,
  resolveSelectedAdapters,
} from '../../components/analysis/motion/webgpu';
import {logs} from '../../components/logging/store';
import {parameterErrors} from '../common/parameters';
import {displayStorageLocation, useI18n} from '../common/i18n';
import type {useModelDirectory} from '../session/useModelDirectory';
import {PasswordSettings} from './PasswordSettings';
import {
  formatGpuRelativeSpeed,
  formatWebcodecsDecodeStatus,
  gpuGuidance,
  gpuHeadline,
  gpuStatusKind,
  gpuTierLabel,
} from '../common/gpu-diagnostics';

export function AdvancedSettings({
  settings,
  params,
  prefs,
  folder,
  minGpuBudgetMiB,
  close,
  reset,
  help,
  apply,
}: {
  settings: boolean;
  params: Params;
  prefs: Preferences;
  folder: ReturnType<typeof useModelDirectory>;
  minGpuBudgetMiB: number;
  close: () => void;
  reset: () => void;
  help: (el: HTMLElement) => void;
  apply: (p: Params, prefs: Preferences) => void;
}) {
  const {locale, t} = useI18n();
  const hostCores = detectCpuCores();
  const store = repository();
  const [editPrefs, setEditPrefs] = useState(prefs);
  const [editLimits, setEditLimits] = useState<{
    maxCpuCores: number;
    maxMemoryMiB: number;
    accelerator: Params['accelerator'];
    disableLiteRt: boolean;
    prioritySpeedRatio: number;
    gpuSelection: GpuSelection;
  }>({
    maxCpuCores: params.maxCpuCores,
    maxMemoryMiB: params.maxMemoryMiB,
    accelerator: params.accelerator,
    disableLiteRt: params.disableLiteRt === true,
    prioritySpeedRatio: params.prioritySpeedRatio,
    gpuSelection: params.gpuSelection ?? 'all',
  });
  const [gpuEnv, setGpuEnv] = useState<GpuEnvironmentReport | null>(null);
  const [gpuProbing, setGpuProbing] = useState(false);
  const probe = useRef<AbortController | null>(null);
  const [probeError, setProbeError] = useState(false);
  const form = useRef<HTMLDivElement>(null);
  const compositionEnded = useRef(-Infinity);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (settings && !wasOpen.current) {
      setEditPrefs(prefs);
      setEditLimits({
        maxCpuCores: params.maxCpuCores,
        maxMemoryMiB: params.maxMemoryMiB,
        accelerator: params.accelerator,
        disableLiteRt: params.disableLiteRt === true,
        prioritySpeedRatio: params.prioritySpeedRatio,
        gpuSelection: params.gpuSelection ?? 'all',
      });
    }
    wasOpen.current = settings;
  }, [settings, prefs, params]);

  async function refreshGpuEnv(manual = false) {
    if (probe.current) return;
    const controller = new AbortController();
    probe.current = controller;
    setProbeError(false);
    setGpuProbing(true);
    const epoch = store.epoch;
    const span = logs().startSpan({
      level: manual ? 'action' : 'state',
      category: 'runtime',
      event: manual ? 'gpu.probe.manual' : 'gpu.probe',
      messageZh: '探测本机 WebGPU 与视频硬解环境',
      messageEn: 'Probing local WebGPU and video decode environment',
    });
    try {
      const report = await probeGpuEnvironment(manual, controller.signal);
      if (controller.signal.aborted || store.epoch !== epoch) return;
      setProbeError(report.webgpu.detail === 'gpu_probe_timeout');
      setGpuEnv(report);
      const phys = report.adapters.filter((a) => !a.software);
      span.end({
        level: 'state',
        messageZh: phys.length
          ? `GPU 环境探测完成：${phys.length} 张物理 GPU（${phys.map((a) => a.label).join('、')}），WebCodecs 硬解：${report.webcodecsHwDecode}`
          : `GPU 环境探测完成：无物理 GPU（${report.webgpu.code}），WebCodecs 硬解：${report.webcodecsHwDecode}`,
        messageEn: phys.length
          ? `GPU environment probed: ${phys.length} physical GPU(s) (${phys.map((a) => a.label).join(', ')}), WebCodecs HW decode: ${report.webcodecsHwDecode}`
          : `GPU environment probed: no physical GPU (${report.webgpu.code}), WebCodecs HW decode: ${report.webcodecsHwDecode}`,
        meta: {
          physicalGpus: phys.length,
          webgpuCode: report.webgpu.code,
          webcodecsHwDecode: report.webcodecsHwDecode,
        },
      });
    } catch (e) {
      if (controller.signal.aborted || store.epoch !== epoch) return;
      setProbeError(true);
      span.end({
        level: 'error',
        messageZh: `GPU 环境探测失败：${(e as Error).message}`,
        messageEn: `GPU environment probe failed: ${(e as Error).message}`,
      });
    } finally {
      if (probe.current === controller) {
        probe.current = null;
        setGpuProbing(false);
      }
    }
  }

  const enabled = settings && editLimits.accelerator !== 'cpu';
  useEffect(() => {
    if (enabled) void refreshGpuEnv();
    else {
      setGpuProbing(false);
      setProbeError(false);
    }
    return () => {
      probe.current?.abort();
      probe.current = null;
    };
  }, [enabled]);

  // Settings live validation errors
  const editLimitErrors = parameterErrors({...params, ...editLimits}, undefined, locale);
  const delayError = !Number.isFinite(editPrefs.delay) || editPrefs.delay < 0 ? t.delayErr : '';
  const jumpStepError =
    !Number.isFinite(editPrefs.jumpStep) || editPrefs.jumpStep < 0.1 || editPrefs.jumpStep > 3600
      ? t.jumpStepErr
      : '';

  const settingsGpuDiag: GpuDiagnostic | undefined =
    editLimits.accelerator === 'cpu'
      ? {code: 'disabled_by_user'}
      : Number.isFinite(editLimits.maxMemoryMiB) &&
          editLimits.maxMemoryMiB > 0 &&
          editLimits.maxMemoryMiB < minGpuBudgetMiB
        ? {
            code: 'budget_exceeded',
            requiredMiB: minGpuBudgetMiB,
            limitMiB: Math.floor(editLimits.maxMemoryMiB),
          }
        : gpuEnv?.webgpu;
  const settingsGpuCtx = gpuEnv
    ? {isLinux: gpuEnv.isLinux, browserHint: gpuEnv.browserHint}
    : undefined;
  const settingsGpuKind = gpuStatusKind(settingsGpuDiag);
  const settingsGpuGuidance = gpuGuidance(settingsGpuDiag, locale, settingsGpuCtx);
  const physicalAdapters = useMemo(
    () => (gpuEnv?.adapters ?? []).filter((a) => !a.software),
    [gpuEnv],
  );
  const resolvedEditGpus = useMemo(
    () => resolveSelectedAdapters(gpuEnv?.adapters ?? [], editLimits.gpuSelection),
    [gpuEnv, editLimits.gpuSelection],
  );
  const gpuSelectValue =
    editLimits.gpuSelection === 'all'
      ? '__all__'
      : editLimits.gpuSelection === 'strongest'
        ? '__strongest__'
        : Array.isArray(editLimits.gpuSelection) &&
            editLimits.gpuSelection.length === 1 &&
            physicalAdapters.some((a) => a.id === editLimits.gpuSelection[0])
          ? 'gpu:' + editLimits.gpuSelection[0]
          : '__custom__';
  const gpuSelectOptions = [
    {value: '__all__', label: t.gpuSelectAll(physicalAdapters.length)},
    {value: '__strongest__', label: t.gpuSelectStrongest},
    ...physicalAdapters.map((a) => ({
      value: 'gpu:' + a.id,
      label: t.gpuSelectOnly(a.label, a.rank, physicalAdapters.length > 1),
    })),
    ...(gpuSelectValue === '__custom__'
      ? [
          {
            value: '__custom__',
            label: t.gpuSelectCustom(
              Array.isArray(editLimits.gpuSelection) ? editLimits.gpuSelection.length : 1,
            ),
          },
        ]
      : []),
  ];
  const checkedGpuIds = new Set(
    resolvedEditGpus.fallbackUsed ? [] : resolvedEditGpus.adapters.map((a) => a.id),
  );
  function toggleGpuAdapter(id: string, checked: boolean) {
    const orderedIds = physicalAdapters.map((a) => a.id);
    const nextIds = orderedIds.filter((gid) => (gid === id ? checked : checkedGpuIds.has(gid)));
    if (!nextIds.length) return;
    setEditLimits({
      ...editLimits,
      gpuSelection: nextIds.length === orderedIds.length ? 'all' : nextIds,
    });
  }

  return (
    <Modal
      title={t.settingsTitle}
      open={settings}
      centered
      styles={{body: {maxHeight: 'min(70vh, 660px)', overflowY: 'auto', paddingRight: 4}}}
      onCancel={close}
      okText={t.settingsOk}
      cancelText={t.cancelBtn}
      onOk={() => {
        const next = {...params, ...editLimits};
        if (
          delayError ||
          jumpStepError ||
          Object.keys(editLimitErrors).some(
            (k) =>
              k === 'maxCpuCores' ||
              k === 'maxMemoryMiB' ||
              k === 'prioritySpeedRatio' ||
              k === 'accelerator' ||
              k === 'disableLiteRt' ||
              k === 'gpuSelection',
          )
        ) {
          const invalid = form.current?.querySelector<HTMLElement>('input[aria-invalid=true]');
          invalid?.scrollIntoView({block: 'center'});
          invalid?.focus({preventScroll: true});
          return;
        }
        const mergedPrefs: Preferences = {
          ...editPrefs,
          theme: prefs.theme,
          lang: prefs.lang,
        };
        const changes: Record<string, string | number | boolean> = {};
        if (mergedPrefs.mode !== prefs.mode) changes.decodeMode = mergedPrefs.mode;
        if (mergedPrefs.rate !== prefs.rate) changes.defaultRate = mergedPrefs.rate;
        if (mergedPrefs.jumpStep !== prefs.jumpStep) changes.jumpStep = mergedPrefs.jumpStep;
        if (mergedPrefs.delay !== prefs.delay) changes.hoverDelay = mergedPrefs.delay;
        if (next.accelerator !== params.accelerator) changes.accelerator = next.accelerator;
        if (next.disableLiteRt !== params.disableLiteRt)
          changes.disableLiteRt = Boolean(next.disableLiteRt);
        if (next.prioritySpeedRatio !== params.prioritySpeedRatio)
          changes.prioritySpeedRatio = next.prioritySpeedRatio;
        if (next.maxCpuCores !== params.maxCpuCores) changes.maxCpuCores = next.maxCpuCores;
        if (next.maxMemoryMiB !== params.maxMemoryMiB) changes.maxMemoryMiB = next.maxMemoryMiB;
        if (JSON.stringify(next.gpuSelection) !== JSON.stringify(params.gpuSelection))
          changes.gpuSelection = Array.isArray(next.gpuSelection)
            ? next.gpuSelection.join(',')
            : String(next.gpuSelection ?? 'all');
        apply(next, mergedPrefs);
        logs().record({
          level: 'action',
          category: 'params',
          event: 'settings.apply',
          messageZh: Object.keys(changes).length
            ? `应用并保存高级配置：${Object.entries(changes)
                .map(([k, v]) => `${k}=${v}`)
                .join('，')}`
            : '确认高级配置（无项变更）',
          messageEn: Object.keys(changes).length
            ? `Applied Advanced Settings: ${Object.entries(changes)
                .map(([k, v]) => `${k}=${v}`)
                .join(', ')}`
            : 'Confirmed Advanced Settings (no changes)',
          meta: changes,
        });
      }}
    >
      <div
        className="settings-form"
        ref={form}
        onCompositionEnd={() => {
          compositionEnded.current = performance.now();
        }}
        onKeyDown={(e) => {
          // An exiting Select portal can remain at the top of the Escape stack.
          // Keep the portal's IME guard and leave visible popups to their own handlers.
          if (
            e.key !== 'Escape' ||
            e.defaultPrevented ||
            e.nativeEvent.isComposing ||
            performance.now() - compositionEnded.current < 200 ||
            !(e.target instanceof HTMLInputElement) ||
            !e.currentTarget.contains(e.target) ||
            e.target.role !== 'spinbutton' ||
            e.currentTarget.querySelector('[aria-expanded="true"]')
          )
            return;
          e.preventDefault();
          e.stopPropagation();
          close();
        }}
      >
        <label data-tip={t.tips.decodeMode}>
          <span>{t.decodeModeLabel}</span>
          <Select
            value={editPrefs.mode}
            onChange={(mode) => setEditPrefs({...editPrefs, mode})}
            options={[
              {value: 'auto', label: t.decodeAuto},
              {value: 'software', label: t.decodeSoftware},
            ]}
          />
        </label>
        <label data-tip={t.tips.defaultRate}>
          <span>{t.defaultRateLabel}</span>
          <Select
            aria-label={t.defaultRateLabel}
            value={editPrefs.rate}
            onChange={(rate) => setEditPrefs({...editPrefs, rate})}
            options={RATES.map((value) => ({value, label: value + '×'}))}
          />
        </label>
        <label data-tip={t.tips.jumpStepInput}>
          <span>{t.jumpStepLabel}</span>
          <div className="field-control">
            <InputNumber
              aria-label={t.jumpStepAria}
              changeOnBlur={false}
              aria-invalid={!!jumpStepError}
              status={jumpStepError ? 'error' : undefined}
              aria-valuemin={0.1}
              aria-valuemax={3600}
              step={0.5}
              value={Number.isFinite(editPrefs.jumpStep) ? editPrefs.jumpStep : null}
              onChange={(v) => setEditPrefs({...editPrefs, jumpStep: v ?? NaN})}
            />
            {jumpStepError && <small className="error">{jumpStepError}</small>}
          </div>
        </label>
        <label data-tip={t.tips.accelerator}>
          <span>{t.acceleratorLabel}</span>
          <Select
            aria-label={t.acceleratorLabel}
            value={editLimits.accelerator}
            onChange={(accelerator) => setEditLimits({...editLimits, accelerator})}
            options={[
              {value: 'hybrid', label: t.accelHybrid},
              {value: 'gpu', label: t.accelOnlyGpu},
              {value: 'cpu', label: t.accelCpu},
            ]}
          />
        </label>
        <label data-tip={t.tips.gpuSelection}>
          <span>{t.gpuSelectionLabel}</span>
          <Select
            aria-label={t.gpuSelectionAria}
            disabled={editLimits.accelerator === 'cpu'}
            value={gpuSelectValue}
            onChange={(v) => {
              if (v === '__all__') setEditLimits({...editLimits, gpuSelection: 'all'});
              else if (v === '__strongest__')
                setEditLimits({...editLimits, gpuSelection: 'strongest'});
              else if (v.startsWith('gpu:'))
                setEditLimits({...editLimits, gpuSelection: [v.slice(4)]});
            }}
            options={gpuSelectOptions}
          />
        </label>
        <div data-tip={t.tips.disableLiteRt}>
          <Checkbox
            checked={editLimits.disableLiteRt}
            onChange={(e) => setEditLimits({...editLimits, disableLiteRt: e.target.checked})}
          >
            {t.disableLiteRt}
          </Checkbox>
        </div>
        <section
          className="gpu-diag-card"
          aria-label={t.gpuDiagTitle}
          aria-live="polite"
          data-tip={t.tips.gpuDiagCard}
        >
          <div className="gpu-diag-head">
            <div className="gpu-diag-title">
              <Icon
                name={
                  settingsGpuKind === 'ok' ? 'check' : settingsGpuKind === 'warn' ? 'alert' : 'cpu'
                }
                size={14}
              />
              <b>{t.gpuDiagTitle}</b>
              {settingsGpuDiag && (
                <span
                  className={
                    'gpu-diag-pill ' +
                    (settingsGpuKind === 'ok'
                      ? 'gpu-diag-ok'
                      : settingsGpuKind === 'warn'
                        ? 'gpu-diag-warn'
                        : 'gpu-diag-off')
                  }
                >
                  {settingsGpuKind === 'ok'
                    ? t.gpuDiagStatusOk
                    : settingsGpuKind === 'warn'
                      ? t.gpuDiagStatusWarn
                      : t.gpuDiagStatusOff}
                </span>
              )}
            </div>
            <Button
              size="small"
              icon={<Icon name="refresh" size={12} />}
              loading={gpuProbing}
              disabled={!enabled}
              data-tip={t.tips.gpuDiagRecheck}
              onClick={() => void refreshGpuEnv(true)}
            >
              {t.gpuDiagRecheck}
            </Button>
          </div>
          {probeError && (
            <small role="alert" className="error">
              {t.gpuProbeError}
            </small>
          )}
          {gpuProbing && !gpuEnv ? (
            <small className="gpu-diag-meta">{t.gpuDiagChecking}</small>
          ) : (
            <>
              <p className="gpu-diag-headline">
                {gpuHeadline(settingsGpuDiag, locale, settingsGpuCtx)}
              </p>
              {settingsGpuGuidance && (
                <small className="gpu-diag-guide">{settingsGpuGuidance}</small>
              )}
              {gpuEnv &&
                settingsGpuDiag &&
                (settingsGpuDiag.code === 'disabled_by_user' ||
                  settingsGpuDiag.code === 'budget_exceeded') && (
                  <small className="gpu-diag-meta">
                    {t.gpuDiagProbePrefix}
                    {gpuHeadline(gpuEnv.webgpu, locale, settingsGpuCtx)}
                  </small>
                )}
              {gpuEnv && physicalAdapters.length > 1 && editLimits.accelerator !== 'cpu' && (
                <div className="gpu-adapter-list" role="group" aria-label={t.gpuListAria}>
                  <small className="gpu-diag-meta">
                    {t.gpuListHeading(physicalAdapters.length)}
                  </small>
                  {physicalAdapters.map((a) => {
                    const isChecked = checkedGpuIds.has(a.id);
                    const isLastChecked = isChecked && checkedGpuIds.size <= 1;
                    const speed = formatGpuRelativeSpeed(a, physicalAdapters);
                    return (
                      <div
                        key={a.id}
                        className="gpu-adapter-row"
                        data-gpu-id={a.id}
                        data-tip={isLastChecked ? t.gpuMinOneNote : t.tips.gpuSelection}
                      >
                        <Checkbox
                          checked={isChecked}
                          disabled={isLastChecked}
                          onChange={(e) => toggleGpuAdapter(a.id, e.target.checked)}
                        >
                          <span className="gpu-adapter-name">
                            #{a.rank + 1} {a.label}
                          </span>
                        </Checkbox>
                        <span className="gpu-adapter-badges">
                          {a.rank === 0 && (
                            <span className="gpu-diag-pill gpu-diag-ok">{t.gpuStrongestBadge}</span>
                          )}
                          <span className="gpu-diag-pill gpu-diag-off">
                            {gpuTierLabel(a.tier, locale)}
                          </span>
                          {a.hasF16 && <span className="gpu-diag-pill gpu-diag-off">FP16</span>}
                          {speed && <span className="gpu-diag-pill gpu-diag-off">{speed}</span>}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
              {gpuEnv && physicalAdapters.length === 1 && editLimits.accelerator !== 'cpu' && (
                <>
                  <small className="gpu-diag-meta">
                    {t.gpuSingleDetected(physicalAdapters[0].label)}
                  </small>
                  {gpuEnv.isWindows &&
                    (gpuEnv.browserHint === 'edge' || gpuEnv.browserHint === 'chromium') && (
                      <small className="gpu-diag-guide">{t.gpuWindowsPreference}</small>
                    )}
                </>
              )}
              {editLimits.accelerator !== 'cpu' && resolvedEditGpus.fallbackUsed && (
                <small className="gpu-diag-guide">{t.gpuFallbackNotice}</small>
              )}
              {gpuEnv && (
                <small className="gpu-diag-meta">
                  {formatWebcodecsDecodeStatus(gpuEnv.webcodecsHwDecode, gpuEnv.isLinux, locale)}
                </small>
              )}
            </>
          )}
        </section>
        <label data-tip={t.tips.speedRatio}>
          <span>{t.speedRatio}</span>
          <div className="field-control">
            <InputNumber
              aria-label={t.speedRatio}
              changeOnBlur={false}
              aria-valuemin={1}
              step={0.05}
              status={editLimitErrors.prioritySpeedRatio ? 'error' : undefined}
              aria-invalid={!!editLimitErrors.prioritySpeedRatio}
              value={
                Number.isFinite(editLimits.prioritySpeedRatio)
                  ? editLimits.prioritySpeedRatio
                  : null
              }
              onChange={(v) => setEditLimits({...editLimits, prioritySpeedRatio: v ?? NaN})}
            />
            {editLimitErrors.prioritySpeedRatio && (
              <small className="error">{editLimitErrors.prioritySpeedRatio}</small>
            )}
          </div>
        </label>
        <label
          data-tip={
            t.tips.maxCpuCores +
            ' ' +
            t.cpuBudgetNote(hostCores, cpuBudget(editLimits.maxCpuCores, hostCores))
          }
        >
          <span>{t.maxCpuCoresLabel}</span>
          <div className="field-control">
            <InputNumber
              aria-label={t.maxCpuCoresAria}
              changeOnBlur={false}
              aria-invalid={!!editLimitErrors.maxCpuCores}
              status={editLimitErrors.maxCpuCores ? 'error' : undefined}
              aria-valuemin={0}
              placeholder={locale === 'en-US' ? 'Automatic' : '自动'}
              value={editLimits.maxCpuCores !== 0 ? editLimits.maxCpuCores : null}
              onChange={(v) => setEditLimits({...editLimits, maxCpuCores: v ?? 0})}
            />
            {editLimitErrors.maxCpuCores && (
              <small className="error">{editLimitErrors.maxCpuCores}</small>
            )}
          </div>
        </label>
        <label data-tip={t.tips.maxMemory + ' ' + t.budgetNote}>
          <span>{t.maxMemoryLabel}</span>
          <div className="field-control">
            <InputNumber
              aria-label={t.maxMemoryAria}
              changeOnBlur={false}
              aria-invalid={!!editLimitErrors.maxMemoryMiB}
              status={editLimitErrors.maxMemoryMiB ? 'error' : undefined}
              aria-valuemin={0}
              value={Number.isFinite(editLimits.maxMemoryMiB) ? editLimits.maxMemoryMiB : null}
              onChange={(v) => setEditLimits({...editLimits, maxMemoryMiB: v ?? 0})}
            />
            {editLimitErrors.maxMemoryMiB && (
              <small className="error">{editLimitErrors.maxMemoryMiB}</small>
            )}
          </div>
        </label>
        <label data-tip={t.tips.hoverDelay}>
          <span>{t.delayLabel}</span>
          <div className="field-control">
            <InputNumber
              aria-label={t.delayAria}
              aria-invalid={!!delayError}
              status={delayError ? 'error' : undefined}
              aria-valuemin={0}
              step={0.1}
              changeOnBlur={false}
              value={Number.isFinite(editPrefs.delay) ? editPrefs.delay : null}
              onChange={(v) => setEditPrefs({...editPrefs, delay: v ?? NaN})}
            />
            {delayError && <small className="error">{delayError}</small>}
          </div>
        </label>
        <div className="directory-settings">
          <b>{t.modelDirTitle}</b>
          <span>
            {folder.name || t.modelDirUnset}
            {folder.name && !folder.handle && !folder.files.size ? t.modelDirNeedReselect : ''}
          </span>
          <div className="directory-actions">
            <Button size="small" data-tip={t.tips.modelDirChoose} onClick={folder.choose}>
              {t.chooseModelDir}
            </Button>
            {folder.needsPermission && (
              <Button size="small" onClick={folder.authorize}>
                {t.reauthModelDir}
              </Button>
            )}
            {folder.name && (
              <Button size="small" data-tip={t.tips.modelDirClear} onClick={folder.clear}>
                {t.clearModelDir}
              </Button>
            )}
            <Button
              size="small"
              type="text"
              data-tip={t.tips.modelDirReadonly}
              onClick={() => folder.folderInput.current?.click()}
            >
              {t.chooseReadonlyDir}
            </Button>
          </div>
          {folder.message && <small>{folder.message}</small>}
        </div>
        <small className="settings-note">
          {t.cacheLocationPrefix} · {displayStorageLocation(store.location, locale)} ·{' '}
          {store.location === 'IndexedDB'
            ? t.cacheScopeIdb
            : store.location === '标签页缓存'
              ? t.cacheScopeTab
              : t.cacheScopeMem}
        </small>
        <div className="settings-footer-actions">
          <Button danger data-tip={t.tips.resetAll} onClick={reset}>
            {t.resetAllBtn}
          </Button>
          <PasswordSettings visible={settings} />
          <Button type="link" data-tip={t.tips.helpBtn} onClick={(e) => help(e.currentTarget)}>
            {t.helpBtn}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
