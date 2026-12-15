import {useSetting} from '../common/useSetting';
import React, {useEffect, useMemo, useRef, useState} from 'react';
import {Button, Select} from 'antd';
import {saveEvents} from '../session/event-files';
import {terminalStatus} from '../session/task-state';
import type {ExportScope} from '../../components/results/report';
import {eventLabels} from '../../components/results/events';
import type {EventVideoMatchSummary} from '../../components/results/import';
import {category as targetCategory} from '../../components/analysis/detection/adapters/categories';
import {clockTime} from '../../base/time';
import type {MotionEvent} from '../../components/contracts/types';
import type {TaskState} from '../session/task';
import {displayCategory, displayColor, useI18n} from '../common/i18n';
import {Icon} from '../../ui/Icon';
import {logs} from '../../components/logging/store';

function Thumbnail({blob, alt}: {blob?: Blob; alt: string}) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!blob) return;
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob]);
  return url ? <img src={url} alt={alt} /> : <Icon name="video" />;
}

export function Results({
  task,
  select,
  selection,
  clear,
  videoMatches,
  onImport,
  onRestoreRegions,
  canRestoreRegions,
  busy,
}: {
  task: TaskState | null;
  select: (e: MotionEvent) => void;
  selection: string;
  clear: () => void;
  videoMatches?: EventVideoMatchSummary;
  onImport?: (file: File, signal: AbortSignal) => Promise<void>;
  onRestoreRegions?: () => void;
  canRestoreRegions?: boolean;
  busy?: boolean;
}) {
  const {locale, t} = useI18n();
  const [savedFile, setFile] = useSetting('results.file', ''),
    [savedRoi, setRoi] = useSetting('results.roi', ''),
    [category, setCategory] = useSetting('results.category', ''),
    [sort, setSort] = useSetting('results.sort', 'time'),
    [page, setPage] = useState(0);
  const [operation, setOperation] = useState<ExportScope | 'import' | null>(null),
    [exportStatus, setExportStatus] = useState<
      {kind: 'done'; fmt: string} | {kind: 'err'; msg: string} | {kind: 'note'; msg: string} | null
    >(null);
  const importInput = useRef<HTMLInputElement>(null);
  const sep = locale === 'en-US' ? ', ' : '、';
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    setExportStatus(null);
    setOperation(null);
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [task?.snapshot, busy]);
  const all = task?.events ?? [];
  const displayFiles = new Map(
    task?.snapshot.inputs.map((r) => [r.id, r.relativePath || r.name]) ?? [],
  );
  const sources = new Map(
    task?.snapshot.inputs.map((r) => [r.id, JSON.stringify([r.relativePath ?? r.name, r.bytes])]) ??
      [],
  );
  const file = Array.from(sources).find(([, key]) => key === savedFile)?.[0] ?? '';
  const roi = task?.snapshot.regions.some((r) => r.id === savedRoi) ? savedRoi : '';

  const list = useMemo(
    () =>
      all
        .filter(
          (e) =>
            (!file || e.fileId === file) &&
            (!roi || e.roiId === roi) &&
            (!category ||
              (category === '__pending__'
                ? !!e.recognitionIncomplete
                : category === '__none__'
                  ? !e.targets.length && !e.recognitionIncomplete
                  : eventLabels(e).some(
                      (label) => label === category || targetCategory(label) === category,
                    ))),
        )
        .sort((a, b) => {
          let primary = 0;
          switch (sort) {
            case 'duration':
              primary = b.end - b.start - (a.end - a.start);
              break;
            case 'confidence':
              primary = confidence(b) - confidence(a);
              break;
            case 'file':
              primary = a.fileName.localeCompare(b.fileName);
              break;
            case 'roi':
              primary = a.number - b.number || a.roiName.localeCompare(b.roiName);
              break;
            case 'category':
              primary = eventLabels(a)
                .sort()
                .join(',')
                .localeCompare(eventLabels(b).sort().join(','));
              break;
          }
          return (
            primary ||
            a.start - b.start ||
            a.fileName.localeCompare(b.fileName) ||
            a.number - b.number ||
            a.id.localeCompare(b.id)
          );
        }),
    [all, file, roi, category, sort],
  );
  useEffect(() => {
    setPage(0);
  }, [file, roi, category, task?.snapshot.id, sort]);

  function confidence(e: MotionEvent) {
    return e.targets.reduce((m, target) => Math.max(m, target.confidence), 0);
  }
  const unique = (key: 'fileId' | 'roiId', label: 'fileName' | 'roiName') =>
    [
      ...new Map(
        all.map((e) => [
          e[key],
          key === 'fileId' ? (displayFiles.get(e.fileId) ?? e[label]) : e[label],
        ]),
      ).entries(),
    ].map(([value, label]) => ({
      value,
      label,
    }));
  const classes = [
    ...new Set(all.flatMap((e) => eventLabels(e).flatMap((l) => [targetCategory(l), l]))),
  ].sort();
  const byRegion = useMemo(() => {
    const rows = new Map<string, {name: string; count: number}>();
    for (const e of list) {
      const value = rows.get(e.roiId) ?? {name: e.roiName, count: 0};
      value.count++;
      rows.set(e.roiId, value);
    }
    return [...rows.entries()];
  }, [list]);

  const ready = !!task && !busy && terminalStatus(task.status) && !operation;
  async function runFile(action: ExportScope | 'import', file?: File) {
    if (pending.current || busy) return;
    const rows = action === 'all' ? all : list;
    if (action !== 'import' && (!ready || !rows.length)) return;
    const controller = new AbortController();
    pending.current = controller;
    setOperation(action);
    setExportStatus(null);
    const span =
      action === 'import'
        ? null
        : logs().startSpan({
            level: 'action',
            category: 'task',
            event: 'results.export',
            messageZh: '导出事件 HTML',
            messageEn: 'Export events as HTML',
            taskId: task?.snapshot.id,
          });
    try {
      if (action === 'import') {
        if (onImport && file) await onImport(file, controller.signal);
        return;
      }
      if (!task) return;
      const size = await saveEvents(
        {
          scope: action,
          events: rows,
          status: task.status,
          partial: task.partial,
          ...(task.imported?.provenance ?? {
            snapshot: task.snapshot,
            errors: Object.fromEntries(
              task.files.filter((f) => f.error).map((f) => [f.id, f.error!]),
            ),
            coverage: task.coverage,
            backends: task.backends,
            resources: {
              ...task.resources,
              peakThreads: task.peakThreads,
              peakLanes: task.peakLanes,
              accounted: task.accounted,
              telemetry: task.telemetry,
              gpuDiagnostics: task.gpuDiagnostics,
              runtimeWarnings: task.warnings,
            },
            diagnostics: {
              phase: task.phase,
              elapsed: task.elapsed,
              files: task.files,
              faults: task.faults,
              deviceAffinity: task.deviceAffinity,
              gpuIslandStats: task.gpuIslandStats,
            },
          }),
        },
        locale,
        controller.signal,
      );
      if (!controller.signal.aborted) setExportStatus({kind: 'done', fmt: 'HTML'});
      span?.end({
        messageZh:
          '导出事件完成（HTML · ' +
          rows.length +
          ' 条 · ' +
          (action === 'all' ? '全部' : '当前筛选') +
          '）',
        messageEn: 'Exported events (HTML, ' + rows.length + ' items, ' + action + ')',
        meta: {format: 'html', scope: action, count: rows.length, bytes: size},
      });
    } catch (error) {
      if (!controller.signal.aborted) {
        const msg = String((error as Error)?.message ?? error);
        setExportStatus({
          kind: 'err',
          msg: action === 'import' ? t.importFailed(msg) : t.exportFailed(msg),
        });
        span?.end({
          level: 'error',
          messageZh: '导出事件失败 · ' + msg,
          messageEn: 'Event export failed · ' + msg,
        });
      } else span?.end({messageZh: '已取消事件导出', messageEn: 'Event export cancelled'});
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setOperation(null);
      }
    }
  }

  return (
    <section>
      <div className="section-label">
        <h3>{t.resultsTitle}</h3>
        <span>{t.eventsListCount(list.length)}</span>
      </div>
      <div className="result-actions">
        {onImport && (
          <>
            <input
              ref={importInput}
              type="file"
              accept=".html,.htm,.json,.csv,text/html,application/json,text/csv"
              aria-label={t.importResultsAria}
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) void runFile('import', file);
              }}
            />
            <Button
              size="small"
              aria-label={t.importResultsBtn}
              loading={operation === 'import' && {delay: 150}}
              disabled={busy || !!operation}
              data-tip={t.tips.importResults}
              onClick={() => importInput.current?.click()}
            >
              {t.importResultsBtn}
            </Button>
          </>
        )}
        <Button
          size="small"
          data-tip={t.tips.clearResultFilters}
          onClick={() => {
            setFile('');
            setRoi('');
            setCategory('');
            setSort('time');
            logs().record({
              level: 'action',
              category: 'task',
              event: 'results.filter.clear',
              messageZh: '清空检测结果筛选条件与排序',
              messageEn: 'Cleared detection result filters and sort',
              taskId: task?.snapshot.id,
            });
          }}
        >
          {t.clearFilters}
        </Button>
        <div className="event-actions">
          <Button
            size="small"
            disabled={!task}
            data-tip={t.tips.clearEvents}
            onClick={() => {
              pending.current?.abort();
              setExportStatus(null);
              clear();
            }}
          >
            {task?.status === 'running' ? t.cancelAndClear : t.clearEvents}
          </Button>
          <Button
            size="small"
            data-tip={t.tips.exportAll}
            disabled={!ready || !all.length}
            aria-label={t.exportAll}
            loading={operation === 'all' && {delay: 150}}
            onClick={() => void runFile('all')}
          >
            {t.exportAll}
          </Button>
        </div>
      </div>
      {exportStatus && (
        <small role="status" className="event-file-status">
          {exportStatus.kind === 'done' ? t.exportDone(exportStatus.fmt) : exportStatus.msg}
        </small>
      )}
      {(task?.imported || (videoMatches && videoMatches.missingEventCount > 0)) && (
        <div className="import-status-banner" role="status">
          <div className="import-status-text">
            {task?.imported && (
              <b>{t.importedBannerTitle(task.imported.sourceFormat, task.imported.fileName)}</b>
            )}
            {videoMatches && (
              <small>
                {t.importedMatchSummary(
                  videoMatches.matchedEventCount,
                  videoMatches.missingEventCount,
                )}
              </small>
            )}
          </div>
          {canRestoreRegions && onRestoreRegions && (
            <Button
              size="small"
              data-tip={t.tips.restoreSnapshotRois}
              onClick={() => {
                onRestoreRegions();
                setExportStatus({
                  kind: 'note',
                  msg: t.restoreSnapshotRoisDone(task?.snapshot.regions.length ?? 0),
                });
              }}
            >
              {t.restoreSnapshotRoisBtn}
            </Button>
          )}
        </div>
      )}
      <div className="filters">
        <div data-tip={t.tips.filterFile}>
          <Select
            size="small"
            aria-label={t.filterByFileAria}
            value={file}
            onChange={(v) => {
              setFile(sources.get(v) ?? '');
              logs().record({
                level: 'action',
                category: 'task',
                event: 'results.filter',
                messageZh: `按文件筛选事件：${v ? (displayFiles.get(v) ?? v) : '全部文件'}`,
                messageEn: `Filtered events by file: ${v ? (displayFiles.get(v) ?? v) : 'all'}`,
                taskId: task?.snapshot.id,
                fileId: v || undefined,
              });
            }}
            options={[{value: '', label: t.allFiles}, ...unique('fileId', 'fileName')]}
          />
        </div>
        <div data-tip={t.tips.filterRoi}>
          <Select
            size="small"
            aria-label={t.filterByRoiAria}
            value={roi}
            onChange={(v) => {
              setRoi(v);
              logs().record({
                level: 'action',
                category: 'task',
                event: 'results.filter',
                messageZh: `按区域筛选事件：${v || '全部区域'}`,
                messageEn: `Filtered events by ROI: ${v || 'all'}`,
                taskId: task?.snapshot.id,
                roiId: v || undefined,
              });
            }}
            options={[{value: '', label: t.allRegions}, ...unique('roiId', 'roiName')]}
          />
        </div>
        <div data-tip={t.tips.filterCategory}>
          <Select
            size="small"
            aria-label={t.filterByCategoryAria}
            value={category}
            onChange={(v) => {
              setCategory(v);
              logs().record({
                level: 'action',
                category: 'task',
                event: 'results.filter',
                messageZh: `按类别筛选事件：${v || '全部类别'}`,
                messageEn: `Filtered events by category: ${v || 'all'}`,
                taskId: task?.snapshot.id,
              });
            }}
            options={[
              {value: '', label: t.allCategories},
              {value: '__pending__', label: t.catPending},
              {value: '__none__', label: t.catNone},
              ...classes.map((value) => ({value, label: displayCategory(value, locale)})),
            ]}
          />
        </div>
        <div data-tip={t.tips.sortResults}>
          <Select
            size="small"
            aria-label={t.sortAria}
            value={sort}
            onChange={(v) => {
              setSort(v);
              logs().record({
                level: 'action',
                category: 'task',
                event: 'results.sort',
                messageZh: `切换事件排序：${v}`,
                messageEn: `Changed event sort order: ${v}`,
                taskId: task?.snapshot.id,
              });
            }}
            options={[
              {value: 'time', label: t.sortTime},
              {value: 'file', label: t.sortFile},
              {value: 'roi', label: t.sortRoi},
              {value: 'category', label: t.sortCategory},
              {value: 'duration', label: t.sortDuration},
              {value: 'confidence', label: t.sortConfidence},
            ]}
          />
        </div>
      </div>
      {byRegion.length > 0 && (
        <details className="event-stats">
          <summary data-tip={t.regionStatsSummary}>{t.regionStatsSummary}</summary>
          {byRegion.map(([id, row]) => (
            <button key={id} data-tip={t.tips.filterRoi} onClick={() => setRoi(id)}>
              <span>{row.name}</span>
              <progress value={row.count} max={list.length} />
              <b>{row.count}</b>
            </button>
          ))}
        </details>
      )}
      {!list.length && (
        <div className="small-empty">
          <Icon name="list" size={26} />
          <strong>
            {!task
              ? t.emptyWaitAnalysis
              : task.status === 'running'
                ? t.emptyAnalyzing
                : all.length
                  ? t.emptyNoMatch
                  : t.emptyNoEvents}
          </strong>
        </div>
      )}
      {list.slice(page * 16, page * 16 + 16).map((e) => {
        const match = videoMatches?.byEventId.get(e.id);
        const missingVideo = Boolean(match && !match.matched);
        const sourceTag =
          e.inferenceSource === 'pixel-impact'
            ? t.sourcePixelImpact
            : e.inferenceSource === 'pixel-jitter'
              ? t.sourcePixelJitter
              : e.inferenceSource === 'night-light-motion'
                ? t.sourceNightVehicle
                : e.inferenceSource === 'dark-motion'
                  ? t.sourceDarkMotion
                  : '';
        const hasUncertainColor = e.targets.some((tg) => tg.colorUncertain);
        return (
          <button
            key={e.id}
            className={
              'event-row ' +
              (selection === e.id ? 'active ' : '') +
              (missingVideo ? 'missing-video' : '')
            }
            aria-disabled={missingVideo || undefined}
            data-hint="results"
            onClick={() => {
              if (missingVideo) {
                setExportStatus({kind: 'note', msg: t.missingVideoClickNotice(e.fileName)});
                return;
              }
              select(e);
            }}
          >
            <Thumbnail blob={e.thumbnail} alt={t.thumbAlt} />
            <span>
              <b>
                {e.roiName} · {clockTime(e.start)}
              </b>
              <small>{displayFiles.get(e.fileId) ?? e.fileName}</small>
              {(missingVideo || sourceTag) && (
                <small className="event-badges">
                  {missingVideo && (
                    <span className="event-missing-badge">
                      <Icon name="alert" size={11} /> {t.missingVideoBadge}
                    </span>
                  )}
                  {sourceTag && <span className="event-source-badge">{sourceTag}</span>}
                  {hasUncertainColor && (
                    <span className="event-source-badge">{t.sourceColorUncertain}</span>
                  )}
                  {e.jitterMetrics?.haloGuarded && (
                    <span className="event-source-badge">{t.sourceHaloGuarded}</span>
                  )}
                </small>
              )}
              {e.jitterMetrics && (
                <small>
                  {t.jitterShiftDetail(
                    e.jitterMetrics.peakShiftPx,
                    e.jitterMetrics.residualShiftPx,
                    e.jitterMetrics.oscillationCount,
                  )}
                </small>
              )}
              {!!e.targets.length && !e.jitterMetrics && (
                <small>
                  {t.observedColorPrefix} ·{' '}
                  {[
                    ...new Set(
                      e.targets.flatMap((target) =>
                        target.colors?.length
                          ? target.colors.map((c) => displayColor(c.name, locale))
                          : [t.unknownShort],
                      ),
                    ),
                  ].join(sep)}
                </small>
              )}
              {task?.snapshot.regions
                .filter(
                  (r) => r.id === e.roiId && (r.targetTypes?.length || r.targetColors?.length),
                )
                .map((r) => (
                  <small key={r.id}>
                    {t.conditionPrefix} ·{' '}
                    {[
                      ...(r.targetTypes ?? []).map((v) => {
                        const raw = v.split(':').slice(1).join(':');
                        return v.startsWith('group:') ? displayCategory(raw, locale) : raw;
                      }),
                      ...(r.targetColors ?? []).map((c) => displayColor(c, locale)),
                    ].join(sep)}
                  </small>
                ))}
              {(e.truncatedStart || e.truncatedEnd) && (
                <small>{task?.status === 'cancelled' ? t.truncatedCancel : t.truncatedRange}</small>
              )}
              {e.recognitionIncomplete && <small>{t.recogIncomplete}</small>}
              <small>
                {clockTime(e.end)} · {(e.end - e.start).toFixed(2)} s
              </small>
              <small>
                {eventLabels(e).join(sep) ||
                  (e.recognitionIncomplete ? t.recogIncomplete : t.noClassDetected)}
                {e.targets.length ? ' · ' + Math.round(confidence(e) * 100) + '%' : ''}
              </small>
            </span>
          </button>
        );
      })}
      {list.length > 16 && (
        <div className="pair">
          <Button size="small" disabled={!page} onClick={() => setPage((v) => v - 1)}>
            {t.prevPage}
          </Button>
          <span>
            {page + 1}/{Math.ceil(list.length / 16)}
          </span>
          <Button
            size="small"
            disabled={(page + 1) * 16 >= list.length}
            onClick={() => setPage((v) => v + 1)}
          >
            {t.nextPage}
          </Button>
        </div>
      )}
      <div className="event-filtered-export">
        <Button
          size="small"
          data-tip={t.tips.exportFiltered}
          disabled={!ready || !list.length}
          aria-label={t.exportFiltered}
          loading={operation === 'filtered' && {delay: 150}}
          onClick={() => void runFile('filtered')}
        >
          {t.exportFiltered}
        </Button>
      </div>
    </section>
  );
}
