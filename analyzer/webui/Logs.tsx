import React, {useEffect, useMemo, useState, useSyncExternalStore} from 'react';
import {Button, Input, Select} from 'antd';
import type {LogCategory, LogEntry} from '../../components/contracts/types';
import {logs} from '../../components/logging/store';
import {downloadLogs, formatShortClock} from '../../components/logging/export';
import {formatDurationMs} from '../../components/logging/warnings';
import {displayStorageLocation, useI18n} from '../common/i18n';
import {Icon} from '../../ui/Icon';

const PAGE_SIZE = 30;

export function Logs({
  warningsOnly,
  setWarningsOnly,
}: {
  warningsOnly: boolean;
  setWarningsOnly: (v: boolean) => void;
}) {
  const {locale, t} = useI18n();
  const en = locale === 'en-US';
  const store = logs();
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [levelFilter, setLevelFilter] = useState<'all' | 'warn_err' | 'state' | 'action'>('all');
  const [categoryFilter, setCategoryFilter] = useState<'all' | LogCategory>('all');
  const [query, setQuery] = useState('');
  const [exportScope, setExportScope] = useState<'filtered' | 'all'>('filtered');
  const [page, setPage] = useState(0);
  const [exportStatus, setExportStatus] = useState<
    {kind: 'done'; fmt: string; count: number} | {kind: 'err'; msg: string} | null
  >(null);

  const effectiveLevel = warningsOnly ? 'warn_err' : levelFilter;
  const warnTotal = snap.warningCount + snap.errorCount;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const out: LogEntry[] = [];
    // Display newest entries first for live inspection; export sorts chronologically.
    for (let i = snap.entries.length - 1; i >= 0; i--) {
      const e = snap.entries[i];
      if (effectiveLevel === 'warn_err' && e.level !== 'warn' && e.level !== 'error') continue;
      if (effectiveLevel === 'state' && e.level !== 'state') continue;
      if (effectiveLevel === 'action' && e.level !== 'action') continue;
      if (categoryFilter !== 'all' && e.category !== categoryFilter) continue;
      if (q) {
        const hay = [
          en ? e.messageEn : e.messageZh,
          en ? e.warningEn : e.warningZh,
          en ? e.guidanceEn : e.guidanceZh,
          e.event,
          e.fromState,
          e.toState,
          e.taskId,
          e.fileId,
          e.shardId,
          e.meta ? JSON.stringify(e.meta) : '',
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) continue;
      }
      out.push(e);
    }
    return out;
  }, [snap.entries, effectiveLevel, categoryFilter, query, en]);

  useEffect(() => {
    setPage(0);
  }, [effectiveLevel, categoryFilter, query]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const visible = filtered.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const categoryLabels: Record<LogCategory, string> = {
    runtime: t.logsCatRuntime,
    task: t.logsCatTask,
    model: t.logsCatModel,
    playback: t.logsCatPlayback,
    files: t.logsCatFiles,
    roi: t.logsCatRoi,
    params: t.logsCatParams,
    ui: t.logsCatUi,
  };

  function levelBadge(level: LogEntry['level']): {label: string; icon: string; cls: string} {
    switch (level) {
      case 'warn':
        return {label: t.logsBadgeWarn, icon: 'alert', cls: 'log-lvl-warn'};
      case 'error':
        return {label: t.logsBadgeError, icon: 'alert', cls: 'log-lvl-error'};
      case 'state':
        return {label: t.logsBadgeState, icon: 'layers', cls: 'log-lvl-state'};
      default:
        return {label: t.logsBadgeAction, icon: 'check', cls: 'log-lvl-action'};
    }
  }

  function handleDownload(fmt: 'json' | 'log') {
    const t0 = performance.now();
    const target = exportScope === 'all' ? snap.entries : filtered;
    setExportStatus(null);
    try {
      const info = downloadLogs(target, fmt, locale, {
        scope: exportScope,
        totalInStore: snap.entries.length,
        storageLocation: snap.storageLocation,
      });
      const label = fmt.toUpperCase();
      setExportStatus({kind: 'done', fmt: label, count: target.length});
      store.record({
        level: 'action',
        category: 'ui',
        event: 'logs.export',
        messageZh: `下载运行日志（${label}，${target.length} 条，${(info.bytes / 1024).toFixed(1)} KiB）`,
        messageEn: `Downloaded runtime logs (${label}, ${target.length} entries, ${(info.bytes / 1024).toFixed(1)} KiB)`,
        durationMs: performance.now() - t0,
        meta: {format: fmt, scope: exportScope, count: target.length, bytes: info.bytes},
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setExportStatus({kind: 'err', msg});
    }
  }

  return (
    <section className="logs-panel">
      <div className="section-label">
        <h3>{t.logsTitle}</h3>
        <span>{t.logsSummary(snap.entries.length, warnTotal)}</span>
      </div>
      <div className="log-toolbar">
        <Button
          size="small"
          type={warningsOnly ? 'primary' : 'default'}
          className={warnTotal > 0 && !warningsOnly ? 'log-warn-toggle-active' : undefined}
          icon={<Icon name="alert" size={13} />}
          data-tip={t.tips.logsWarningsOnly}
          onClick={() => setWarningsOnly(!warningsOnly)}
        >
          {t.logsWarningsOnly(warnTotal)}
        </Button>
        <Button
          size="small"
          danger
          disabled={!snap.entries.length}
          data-tip={t.tips.logsClear}
          onClick={() => {
            setExportStatus(null);
            setWarningsOnly(false);
            void store.clear();
          }}
        >
          {t.logsClear}
        </Button>
      </div>
      <div className="filters">
        <div data-tip={t.tips.logsFilterLevel}>
          <Select
            size="small"
            aria-label={t.logsFilterLevelAria}
            value={effectiveLevel}
            onChange={(v) => {
              setWarningsOnly(v === 'warn_err');
              setLevelFilter(v);
            }}
            options={[
              {value: 'all', label: t.logsLevelAll},
              {value: 'warn_err', label: t.logsLevelWarnErr},
              {value: 'state', label: t.logsLevelState},
              {value: 'action', label: t.logsLevelAction},
            ]}
          />
        </div>
        <div data-tip={t.tips.logsFilterCategory}>
          <Select
            size="small"
            aria-label={t.logsFilterCategoryAria}
            value={categoryFilter}
            onChange={setCategoryFilter}
            options={[
              {value: 'all', label: t.logsCatAll},
              {value: 'runtime', label: t.logsCatRuntime},
              {value: 'task', label: t.logsCatTask},
              {value: 'model', label: t.logsCatModel},
              {value: 'playback', label: t.logsCatPlayback},
              {value: 'files', label: t.logsCatFiles},
              {value: 'roi', label: t.logsCatRoi},
              {value: 'params', label: t.logsCatParams},
              {value: 'ui', label: t.logsCatUi},
            ]}
          />
        </div>
      </div>
      <div className="log-search" data-tip={t.tips.logsSearch}>
        <Input
          size="small"
          allowClear
          aria-label={t.logsSearchAria}
          placeholder={t.logsSearchPlaceholder}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <div className="export log-export-bar">
        <div data-tip={t.tips.logsExportScope}>
          <Select
            size="small"
            aria-label={t.logsExportScopeAria}
            value={exportScope}
            onChange={setExportScope}
            options={[
              {value: 'filtered', label: t.logsExportFiltered},
              {value: 'all', label: t.logsExportAll},
            ]}
          />
        </div>
        <Button
          size="small"
          disabled={!snap.entries.length || (exportScope === 'filtered' && !filtered.length)}
          data-tip={t.tips.logsExportText}
          icon={<Icon name="save" size={13} />}
          onClick={() => handleDownload('log')}
        >
          LOG
        </Button>
        <Button
          size="small"
          disabled={!snap.entries.length || (exportScope === 'filtered' && !filtered.length)}
          data-tip={t.tips.logsExportJson}
          icon={<Icon name="save" size={13} />}
          onClick={() => handleDownload('json')}
        >
          JSON
        </Button>
      </div>
      {exportStatus && (
        <small role="status">
          {exportStatus.kind === 'done'
            ? t.logsExportDone(exportStatus.fmt, exportStatus.count)
            : t.logsExportFailed(exportStatus.msg)}
        </small>
      )}
      <small className="log-storage-meta">
        {t.logsStorageLabel(displayStorageLocation(snap.storageLocation, locale))} ·{' '}
        {filtered.length}/{snap.entries.length}
      </small>
      {!visible.length ? (
        <div className="small-empty">
          <Icon name="list" size={24} />
          <strong>{snap.entries.length ? t.logsEmptyFilter : t.logsEmptyAll}</strong>
        </div>
      ) : (
        <div className="log-list" role="log" aria-live="polite" aria-relevant="additions">
          {visible.map((e) => {
            const badge = levelBadge(e.level);
            const msg = en ? e.messageEn : e.messageZh;
            const warnText = en ? e.warningEn : e.warningZh;
            const guideText = en ? e.guidanceEn : e.guidanceZh;
            const durText = formatDurationMs(e.durationMs, locale);
            const hasDetails = Boolean(
              e.fromState || e.toState || e.taskId || e.fileId || e.shardId || e.meta,
            );
            return (
              <article key={e.id} className={'log-row ' + badge.cls}>
                <div className="log-row-head">
                  <span className={'log-badge ' + badge.cls}>
                    <Icon name={badge.icon} size={11} />
                    {badge.label}
                  </span>
                  <span className="log-cat">{categoryLabels[e.category]}</span>
                  <time className="log-time" dateTime={e.isoTime}>
                    {formatShortClock(e.timestamp)}
                  </time>
                  {durText && <span className="log-dur">{durText}</span>}
                </div>
                <p className="log-msg">{msg}</p>
                {warnText && (
                  <div className="log-warn-callout" role="note">
                    <Icon name="alert" size={13} />
                    <div>
                      <p>{warnText}</p>
                      {guideText && <small>{guideText}</small>}
                    </div>
                  </div>
                )}
                {hasDetails && (
                  <details className="log-details">
                    <summary>{t.logsDetailsToggle}</summary>
                    <small>{e.event}</small>
                    {e.fromState !== undefined && e.toState !== undefined && (
                      <small>
                        {e.fromState} → {e.toState}
                      </small>
                    )}
                    {e.taskId && <small>task: {e.taskId}</small>}
                    {e.fileId && <small>file: {e.fileId}</small>}
                    {e.shardId && <small>shard: {e.shardId}</small>}
                    {e.meta && <small>{JSON.stringify(e.meta)}</small>}
                  </details>
                )}
              </article>
            );
          })}
        </div>
      )}
      {filtered.length > PAGE_SIZE && (
        <div className="pair">
          <Button
            size="small"
            disabled={!safePage}
            onClick={() => setPage((v) => Math.max(0, v - 1))}
          >
            {t.prevPage}
          </Button>
          <span>
            {safePage + 1}/{pageCount}
          </span>
          <Button
            size="small"
            disabled={safePage + 1 >= pageCount}
            onClick={() => setPage((v) => Math.min(pageCount - 1, v + 1))}
          >
            {t.nextPage}
          </Button>
        </div>
      )}
    </section>
  );
}
