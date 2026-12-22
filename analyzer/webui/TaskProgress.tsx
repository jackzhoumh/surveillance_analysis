import type {JitterRoute} from '../../components/contracts/types';
import {liteRtReasonLabel} from '../common/gpu-diagnostics';
import React, {useId, useRef, useSyncExternalStore} from 'react';
import {Button, Progress} from 'antd';
import {clockTime} from '../../base/time';
import {Icon} from '../../ui/Icon';
import {displayBackend, useI18n} from '../common/i18n';
import {
  formatGpuDiagnosticSummary,
  gpuShortLabel,
  pickPrimaryGpuDiagnostic,
} from '../common/gpu-diagnostics';
import type {LiveTaskStore, TaskFault, TaskState} from '../session/task';
import {displayPercent, terminalStatus} from '../session/task-state';

const noopSubscribe = () => () => {};
const nullSnapshot = () => null;
const TAP_SLOP_PX = 8;
const MIN_PANEL_DRAG_PX = 24;

function TaskPanelHandle({
  collapsed,
  detailsId,
  onChange,
}: {
  collapsed: boolean;
  detailsId: string;
  onChange: (collapsed: boolean) => void;
}) {
  const {t} = useI18n();
  const start = useRef<{id: number; x: number; y: number} | null>(null);
  const suppressPointerClick = useRef(false);

  function cancelDrag() {
    start.current = null;
    suppressPointerClick.current = true;
  }

  return (
    <button
      type="button"
      className="task-panel-handle"
      aria-expanded={!collapsed}
      aria-controls={detailsId}
      aria-label={collapsed ? t.expandTaskDetails : t.collapseTaskDetails}
      data-hint="taskPanel"
      onPointerDown={(e) => {
        if (!e.isPrimary) {
          cancelDrag();
          return;
        }
        if (e.button !== 0) return;
        start.current = {id: e.pointerId, x: e.clientX, y: e.clientY};
        suppressPointerClick.current = false;
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const point = start.current;
        if (
          point?.id === e.pointerId &&
          Math.hypot(e.clientX - point.x, e.clientY - point.y) > TAP_SLOP_PX
        )
          suppressPointerClick.current = true;
      }}
      onPointerUp={(e) => {
        const point = start.current;
        if (point?.id !== e.pointerId) return;
        start.current = null;
        const dx = e.clientX - point.x;
        const dy = e.clientY - point.y;
        const verticalDrag = Math.abs(dy) >= MIN_PANEL_DRAG_PX && Math.abs(dy) > Math.abs(dx);
        const touchTap =
          e.pointerType === 'touch' &&
          !suppressPointerClick.current &&
          Math.hypot(dx, dy) <= TAP_SLOP_PX;
        if (verticalDrag || touchTap) {
          // A touch browser can omit the click just after the edge moves. Going through
          // the button also lets the shared long-press hint consume the activation.
          suppressPointerClick.current = true;
          if (touchTap || dy > 0 !== collapsed) e.currentTarget.click();
        }
      }}
      onPointerCancel={cancelDrag}
      onLostPointerCapture={(e) => {
        if (start.current?.id === e.pointerId) cancelDrag();
      }}
      onClick={(e) => {
        // A gesture can also generate a compatibility click. Keyboard and click() use detail zero.
        if (e.detail === 0 || !suppressPointerClick.current) onChange(!collapsed);
      }}
    >
      <Icon name={collapsed ? 'up' : 'down'} size={16} />
    </button>
  );
}

export function TaskProgress({
  task: propTask,
  starting = false,
  store,
  collapsedTaskId,
  onCollapseChange,
  changed,
  why,
  run,
  cancel,
  onViewWarnings,
}: {
  task: TaskState | null;
  starting?: boolean;
  store?: LiveTaskStore;
  collapsedTaskId: string | null;
  onCollapseChange: (taskId: string | null) => void;
  changed: boolean;
  why: string;
  run: () => void;
  cancel: () => void;
  onViewWarnings?: () => void;
}) {
  const live = useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    store ? store.getSnapshot : nullSnapshot,
  );
  const task = starting ? null : (live ?? propTask);
  const {locale, t} = useI18n();
  const busy = starting || (!!task && !terminalStatus(task.status));
  const percent = displayPercent(task?.progressAtStop ?? task?.progress ?? 0, !busy);
  const faults: TaskFault[] = task?.faults.slice() ?? [];
  const reported = new Set(faults.map((f) => f.fileId));
  for (const file of task?.files ?? []) {
    if (file.error && !reported.has(file.id))
      faults.push({stage: 'preparing', fileId: file.id, detail: file.error});
  }
  const names = new Map<string, string>(task?.files.map((f) => [f.id, f.name] as const));
  const progressStatus =
    faults.length || task?.status === 'failed'
      ? 'exception'
      : task?.status === 'done' && !task.partial
        ? 'success'
        : 'normal';
  const collapsed = !!task && !busy && task.snapshot.id === collapsedTaskId;
  const detailsId = useId();

  function jitterFallback(detail: string) {
    if (locale === 'en-US') return detail;
    if (detail.includes('FFmpeg reference gray'))
      return 'GPU 纹理灰度与 FFmpeg 基准有差异，已用 CPU 重算';
    if (/device.*lost/i.test(detail)) return 'GPU 设备丢失，已用 CPU 重算';
    if (detail.includes('PTS') || detail.includes('geometry'))
      return '解码时刻或图像尺寸与基准不同，已用 CPU 重算';
    if (detail === 'Canonical software decode selected') return '已选择 FFmpeg 软解';
    if (detail === 'no_adapter' || detail === 'software_adapter')
      return '本机未提供可用的物理 WebGPU 适配器';
    if (detail === 'budget_exceeded') return 'GPU 所需内存超过预算';
    return detail;
  }

  function jitterDetails(route: JitterRoute) {
    const en = locale === 'en-US';
    const details = [
      en ? 'Jitter' : '抖动',
      route.backend === 'webgpu' ? 'WebGPU' : 'CPU/WASM',
      route.version,
    ];
    if (route.decoder) details.push(route.decoder);
    if (route.fallback) details.push(en ? 'Fallback' : '回退', jitterFallback(route.fallback));
    const attempt = route.gpuAttempt ?? (route.backend === 'webgpu' ? route : undefined);
    if (attempt) {
      details.push(
        en ? `${attempt.verifiedFrames} matching frames` : `灰度一致 ${attempt.verifiedFrames} 帧`,
      );
      if (attempt.grayMismatchFrames !== undefined) {
        details.push(
          en
            ? `${attempt.grayMismatchFrames} mismatching frames`
            : `灰度差异 ${attempt.grayMismatchFrames} 帧`,
        );
      }
      if (attempt.firstGrayMismatchSample !== undefined) {
        details.push(
          en
            ? `First mismatch at sample ${attempt.firstGrayMismatchSample}`
            : `首个差异采样 ${attempt.firstGrayMismatchSample}`,
        );
      }
      details.push(
        (en ? 'Gray comparison ' : '灰度对照 ') + (attempt.inputCheckMs / 1000).toFixed(2) + ' s',
        (en ? 'Readback ' : '回读 ') + (attempt.readbackBytes / 1024).toFixed(1) + ' KiB',
        (en ? 'Peak VRAM ' : '峰值显存 ') + (attempt.peakVramBytes / 1048576).toFixed(1) + ' MiB',
      );
    }
    return details.join(' · ');
  }

  function heading(s: TaskState): string {
    if (s.imported) return s.message;
    switch (s.phase) {
      case 'preparing':
        return t.taskPrep;
      case 'running':
        return t.taskRunning;
      case 'cancelling':
        return t.taskPreserving;
      case 'finalizing':
        return t.taskFinalizing;
      case 'failed':
        return t.taskFailed;
      case 'done':
        return t.taskDone;
      case 'partial':
        return t.taskPartial;
      case 'cancelled':
        if (faults.length) return t.taskStoppedWithErrors;
        if (!s.files.some((f) => f.shards)) return t.taskStoppedBeforeStart;
        return t.taskCancelled;
      default:
        return s.message;
    }
  }

  const tel = task?.telemetry;
  const ramMiB = tel ? Math.round(tel.ramBytes / 1048576) : 0;
  const peakRamMiB = tel ? Math.round(tel.peakRamBytes / 1048576) : 0;
  const vramMiB = tel ? Math.round(tel.vramBytes / 1048576) : 0;
  const peakVramMiB = tel ? Math.round(tel.peakVramBytes / 1048576) : 0;
  const limitMiB = task?.resources.limit ? Math.floor(task.resources.limit / 1048576) : 0;
  const ramPct = limitMiB
    ? Math.min(100, Math.round((ramMiB / limitMiB) * 100))
    : peakRamMiB
      ? Math.min(100, Math.round((ramMiB / Math.max(256, peakRamMiB)) * 100))
      : 0;
  const vramPct = task?.resources.gpuBytes
    ? Math.min(100, Math.round((vramMiB / Math.max(1, task.resources.gpuBytes / 1048576)) * 100))
    : peakVramMiB
      ? Math.min(100, Math.round((vramMiB / Math.max(128, peakVramMiB)) * 100))
      : 0;
  const primaryDiag = task
    ? pickPrimaryGpuDiagnostic(
        task.gpuDiagnostics?.motion,
        task.gpuDiagnostics?.inference,
        task.resources.gpuReason,
      )
    : undefined;
  const diagLines = task
    ? formatGpuDiagnosticSummary(
        {
          motion: task.gpuDiagnostics?.motion ?? task.resources.gpuReason,
          inference: task.gpuDiagnostics?.inference ?? task.resources.gpuReason,
        },
        locale,
      )
    : [];
  const loadedGpus = task?.resources.loadedGpus ?? [];
  const gpuTipExtra =
    loadedGpus.length > 0
      ? `${t.gpuLoadedLabel} (${loadedGpus.length}): ${loadedGpus.map((g, i) => `#${i + 1} ${g.label}`).join(' · ')}`
      : '';
  const gpuTip = [t.tips.telemetryGpu, gpuTipExtra, ...diagLines].filter(Boolean).join('\n\n');
  const uiThreadTag = task
    ? task.resources.uiReservedThreads > 0
      ? t.uiReservedTag
      : t.uiSingleCoreTag
    : '';
  const gpuOffShort = gpuShortLabel(primaryDiag, locale);
  const gpuWarn =
    !!tel &&
    !tel.gpuActive &&
    !!primaryDiag &&
    primaryDiag.code !== 'disabled_by_user' &&
    primaryDiag.code !== 'ready';

  return (
    <div
      className="task-box"
      data-task-id={task?.snapshot.id}
      data-status={task?.status}
      data-phase={task?.phase}
    >
      {(task || starting) && (
        <>
          {task && !busy && (
            <TaskPanelHandle
              key={task.snapshot.id}
              collapsed={collapsed}
              detailsId={detailsId}
              onChange={(next) => onCollapseChange(next ? task.snapshot.id : null)}
            />
          )}
          <div className="section-label" data-tip={t.taskProgressHelp}>
            <h3 role={starting ? 'status' : undefined}>{task ? heading(task) : t.taskPrep}</h3>
            <span>{percent}%</span>
          </div>
          {!collapsed && (
            <Progress
              key={task?.snapshot.id ?? 'starting'}
              aria-label={t.taskPercent}
              percent={percent}
              status={progressStatus}
              showInfo={false}
              size="small"
            />
          )}
        </>
      )}
      {task && (
        <>
          <div className="progress-text">
            {clockTime(task.elapsed, false)} {t.elapsedSuffix} · {t.eventsCount(task.count)}
            {task.eta !== null && percent < 99.9
              ? ` · ${t.remainingPrefix} ${clockTime(task.eta, false)}`
              : ''}
          </div>
          <div id={detailsId} className="task-details" hidden={collapsed}>
            {tel && (
              <div
                className="telemetry-grid"
                aria-label={busy ? t.telemetryTitle : t.telemetryPeakTitle}
              >
                <div className="telemetry-cell" data-tip={t.tips.telemetryCpu}>
                  <div className="telemetry-top">
                    <span>{t.telemetryCpu}</span>
                    <b>{busy ? `${tel.cpuPercent}%` : `${tel.peakCpuPercent}%`}</b>
                  </div>
                  <div className="telemetry-bar">
                    <i style={{width: (busy ? tel.cpuPercent : tel.peakCpuPercent) + '%'}} />
                  </div>
                  <small>
                    {busy
                      ? t.telemetryThreads(tel.cpuThreads, tel.cpuCores, tel.uiReservedThreads)
                      : `${t.peakLabel} · ${t.telemetryThreads(task.peakThreads, tel.cpuCores, tel.uiReservedThreads)}`}
                  </small>
                </div>
                <div className="telemetry-cell" data-tip={t.tips.telemetryRam}>
                  <div className="telemetry-top">
                    <span>{t.telemetryRam}</span>
                    <b>{busy ? `${ramMiB}M` : `${peakRamMiB}M`}</b>
                  </div>
                  <div className="telemetry-bar">
                    <i style={{width: (busy ? ramPct : peakRamMiB ? 100 : 0) + '%'}} />
                  </div>
                  <small>
                    {limitMiB
                      ? `${t.peakLabel} ${peakRamMiB}/${limitMiB}M`
                      : `${t.peakLabel} ${peakRamMiB} MiB`}
                  </small>
                </div>
                <div className={'telemetry-cell ' + (gpuWarn ? 'gpu-warn' : '')} data-tip={gpuTip}>
                  <div className="telemetry-top">
                    <span>{t.telemetryGpu}</span>
                    <b>{tel.gpuActive ? `${busy ? tel.gpuPercent : tel.peakGpuPercent}%` : '0%'}</b>
                  </div>
                  <div className="telemetry-bar">
                    <i
                      style={{
                        width:
                          (tel.gpuActive ? (busy ? tel.gpuPercent : tel.peakGpuPercent) : 0) + '%',
                      }}
                    />
                  </div>
                  <small>
                    {tel.gpuActive
                      ? busy
                        ? t.telemetrySubmits(tel.gpuSubmitsPerSec)
                        : `${t.peakLabel} ${tel.peakGpuPercent}%`
                      : gpuOffShort}
                  </small>
                </div>
                <div className="telemetry-cell" data-tip={t.tips.telemetryVram}>
                  <div className="telemetry-top">
                    <span>{t.telemetryVram}</span>
                    <b>{busy ? `${vramMiB}M` : `${peakVramMiB}M`}</b>
                  </div>
                  <div className="telemetry-bar">
                    <i style={{width: (busy ? vramPct : peakVramMiB ? 100 : 0) + '%'}} />
                  </div>
                  <small>{`${t.peakLabel} ${peakVramMiB} MiB`}</small>
                </div>
              </div>
            )}
            <small className="task-meta-line">
              {t.shardsLabel} {task.activeLanes}/{task.resources.lanes}/{task.resources.requested} ·{' '}
              {t.batchThreadsLabel} {task.activeThreads}（{t.peakLabel} {task.peakThreads}）
              {task.resources.cpuLimit > 0 && (
                <>
                  {' '}
                  · {locale === 'en-US' ? 'CPU budget' : 'CPU 配额'}{' '}
                  {task.resources.peakCpuPermits ?? 0}/{task.resources.cpuLimit}
                </>
              )}
              {busy && task.resources.foregroundLevel > 0 && (
                <>
                  {' '}
                  · {locale === 'en-US' ? 'Yielding to foreground' : '正在为前台让路'} (
                  {task.resources.foregroundReason})
                </>
              )}
              {task.resources.foregroundWaitMs > 0 && (
                <>
                  {' '}
                  · {locale === 'en-US' ? 'Paused dispatch' : '暂停派发'}{' '}
                  {(task.resources.foregroundWaitMs / 1000).toFixed(2)} s
                </>
              )}
              {uiThreadTag ? ` · ${uiThreadTag}` : ''} · {t.budgetAccountedLabel}{' '}
              {Math.ceil(task.accounted / 1048576)} MiB
              {limitMiB ? ` / ${limitMiB} MiB` : t.unlimitedSuffix}
            </small>
            <small
              className="task-meta-line"
              data-tip={diagLines.length ? diagLines.join('\n') : undefined}
            >
              {task.deviceAffinity && (
                <>
                  {t.deviceAffinityLabel}{' '}
                  {task.deviceAffinity === 'mixed'
                    ? t.accelHybrid
                    : task.deviceAffinity === 'gpu'
                      ? t.deviceAffinityGpu
                      : t.deviceAffinityCpu}{' '}
                  ·{' '}
                </>
              )}
              {t.motionLabel}{' '}
              {task.backends.motion.map((b) => displayBackend(b, locale)).join(' / ') ||
                t.pendingCompute}{' '}
              · {t.inferenceLabel}{' '}
              {task.backends.inference.map((b) => displayBackend(b, locale)).join(' / ') ||
                (task.snapshot.regions.length &&
                task.snapshot.regions.every((r) => r.params?.detectionMode === 'micro_jitter')
                  ? locale === 'en-US'
                    ? 'Not required'
                    : '无需推理'
                  : t.pendingCompute)}
            </small>
            {Object.entries<import('../common/resources').DeviceWork>(
              task.resources.workByDevice ?? {},
            ).map(([device, work]) => (
              <small key={device} className="task-meta-line">
                {device} · {work.samples} {locale === 'en-US' ? 'samples' : '采样点'} ·{' '}
                {(work.elapsedMs / 1000).toFixed(2)} s
              </small>
            ))}
            {!!Object.keys(task.resources.stageTimes ?? {}).length && (
              <details className="task-meta-line">
                <summary>{locale === 'en-US' ? 'Stage timing (ms)' : '阶段耗时（毫秒）'}</summary>
                {Object.entries<number>(task.resources.stageTimes ?? {}).map(([name, ms]) => (
                  <small key={name}>
                    {name} {ms.toFixed(2)} ms{' '}
                  </small>
                ))}
              </details>
            )}
            {loadedGpus.length > 0 && task.resources.gpu && (
              <small className="task-meta-line" data-tip={gpuTip}>
                {t.gpuLoadedLabel}（{loadedGpus.length}）：
                {loadedGpus.map((g, i) => `#${i + 1} ${g.label}`).join(' + ')}
              </small>
            )}
            {task.gpuIslandStats && task.gpuIslandStats.length > 1 && (
              <small className="task-meta-line">
                {t.gpuIslandsLabel}：
                {task.gpuIslandStats
                  .map((s) => t.gpuIslandDetail(s.label, s.lanes, s.throughputX, s.tailCutoffs))
                  .join(' · ')}
              </small>
            )}
            {task.gpuDiagnostics?.inference?.liteRtReason && (
              <small className="task-meta-line">
                ORT Web · {liteRtReasonLabel(task.gpuDiagnostics.inference.liteRtReason, locale)}
              </small>
            )}
            <details>
              <summary data-tip={t.snapshotSummary}>{t.snapshotSummary}</summary>
              <small>{task.snapshot.id}</small>
              {diagLines.length > 0 && (
                <p className="task-gpu-diag">
                  <b>{t.gpuDiagDetailsLabel}</b> · {diagLines.join(' · ')}
                </p>
              )}
              <p>
                {task.snapshot.model.name} · {task.snapshot.regions.length} {t.roiUnit} ·{' '}
                {t.samplePrefix}{' '}
                {task.snapshot.params.interval > 0
                  ? `${task.snapshot.params.interval}s`
                  : t.sampleFrameInterval}{' '}
                · {t.confirmPrefix} {task.snapshot.params.minimum}s
              </p>
              {task.files.map((f) => (
                <p key={f.id}>
                  {f.name}
                  <small>
                    {f.error ??
                      (task.imported && !f.complete
                        ? t.taskCoverageUnknown
                        : clockTime(f.done, false) +
                          ' / ' +
                          clockTime(f.duration, false) +
                          ' · ' +
                          displayPercent(f.done / (f.duration || 1), f.complete) +
                          '% · ' +
                          f.finished +
                          '/' +
                          f.shards +
                          ' ' +
                          t.shardsUnit)}
                  </small>
                  {!task.resources.jitterFiles?.[f.id] &&
                    Object.entries(task.resources.jitterRegions?.[f.id] ?? {}).map(
                      ([roi, route]) => (
                        <small key={roi}>
                          {task.snapshot.regions.find((r) => r.id === roi)?.name ?? roi} ·{' '}
                          {jitterDetails(
                            route as import('../../components/contracts/types').JitterRoute,
                          )}
                        </small>
                      ),
                    )}
                  {task.resources.jitterFiles?.[f.id] && (
                    <small>{jitterDetails(task.resources.jitterFiles[f.id])}</small>
                  )}
                  {!f.error && (
                    <small>
                      {t.usedPrefix} {clockTime(f.elapsed ?? 0, false)}
                      {f.eta !== undefined ? ` · ${t.etaPrefix} ${clockTime(f.eta, false)}` : ''}
                    </small>
                  )}
                  {f.active?.map((c) => (
                    <small key={c.from}>
                      {t.shardPrefix} {clockTime(c.from, false)} ·{' '}
                      {displayPercent(c.progress, false)}%
                    </small>
                  ))}
                </p>
              ))}
            </details>
          </div>
          {(faults.length > 0 || task.warnings.length > 0) && (
            <div
              className="task-runtime-warnings"
              data-faults={faults.length || undefined}
              role="status"
              aria-live="polite"
            >
              <div className="task-runtime-warnings-head">
                <span>
                  <Icon name="alert" size={13} />
                  <b>
                    {[
                      faults.length ? t.taskFaultCount(faults.length) : '',
                      task.warnings.length
                        ? collapsed || faults.length
                          ? t.taskWarningCount(task.warnings.length)
                          : t.taskRuntimeWarnTitle(task.warnings.length)
                        : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </b>
                </span>
                {onViewWarnings && (
                  <button
                    type="button"
                    className="text-btn task-view-logs-btn"
                    data-tip={t.tips.taskViewLogs}
                    onClick={onViewWarnings}
                  >
                    {t.taskViewLogs}
                  </button>
                )}
              </div>
              {!collapsed && (
                <ul>
                  {faults.map((f, i) => (
                    <li key={i}>
                      <b>
                        {[
                          t.taskFaultStages[f.stage],
                          names.get(f.fileId),
                          f.regions?.length ? 'ROI ' + f.regions.join(', ') : '',
                          f.from !== undefined ? t.shardPrefix + ' ' + clockTime(f.from, true) : '',
                          f.device,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </b>
                      <div>{f.timedOut ? t.taskStopTimeout : f.detail}</div>
                    </li>
                  ))}
                  {task.warnings.map((w, i) => (
                    <li key={w.id + '/' + i}>
                      {w.fileId && <b>{names.get(w.fileId)} · </b>}
                      <span>{locale === 'en-US' ? w.warningEn : w.warningZh}</span>
                      {w.occurrences > 1 && (
                        <em className="task-warn-count">{t.taskWarnOccurrences(w.occurrences)}</em>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      )}
      {(!collapsed || changed || why) && (
        <small>
          {changed ? t.draftChangedNote : busy ? t.runningSnapshotNote : why || t.readySnapshotNote}
        </small>
      )}
      {busy ? (
        <Button
          key="cancel"
          danger
          block
          disabled={task?.status === 'cancelling' || task?.phase === 'finalizing'}
          data-tip={t.tips.cancelTask}
          icon={<Icon name="stop" size={15} />}
          onClick={cancel}
        >
          {t.cancelDetection}
        </Button>
      ) : (
        <Button
          key="start"
          type="primary"
          block
          disabled={!!why}
          data-hint="task"
          data-tip={t.tips.startTask}
          icon={<Icon name="scan" size={15} />}
          onClick={run}
        >
          {t.startDetection}
        </Button>
      )}
    </div>
  );
}
