import type {LogEntry} from '../contracts/types';
import type {LogStorageLocation} from './store.ts';
import {formatDurationMs, type LogLocale} from './warnings.ts';

export interface LogExportMeta {
  scope: 'filtered' | 'all';
  totalInStore: number;
  storageLocation: LogStorageLocation;
  exportedAt?: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

export function formatWallClock(timestamp: number): string {
  const d = new Date(timestamp);
  return (
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`
  );
}

export function formatShortClock(timestamp: number): string {
  const d = new Date(timestamp);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
}

export function formatLogsAsJson(
  entries: readonly LogEntry[],
  locale: LogLocale,
  meta: LogExportMeta,
): string {
  const exportedAt = meta.exportedAt ?? new Date().toISOString();
  const ordered = entries.slice().sort((a, b) => a.timestamp - b.timestamp || a.seq - b.seq);
  let actions = 0,
    states = 0,
    warnings = 0,
    errors = 0;
  for (const e of ordered) {
    if (e.level === 'action') actions++;
    else if (e.level === 'state') states++;
    else if (e.level === 'warn') warnings++;
    else if (e.level === 'error') errors++;
  }
  const warningRows = ordered
    .filter((e) => e.level === 'warn' || e.level === 'error')
    .map((e) => ({
      timestamp: e.isoTime,
      level: e.level,
      category: e.category,
      event: e.event,
      durationMs: e.durationMs ?? null,
      fromState: e.fromState ?? null,
      toState: e.toState ?? null,
      warning: locale === 'en-US' ? (e.warningEn ?? e.messageEn) : (e.warningZh ?? e.messageZh),
      guidance: locale === 'en-US' ? (e.guidanceEn ?? null) : (e.guidanceZh ?? null),
      taskId: e.taskId ?? null,
      fileId: e.fileId ?? null,
      shardId: e.shardId ?? null,
    }));

  return JSON.stringify(
    {
      schema: 1,
      exportedAt,
      locale,
      scope: meta.scope,
      storageLocation: meta.storageLocation,
      summary: {
        exported: ordered.length,
        totalInStore: meta.totalInStore,
        actions,
        states,
        warnings,
        errors,
      },
      warnings: warningRows,
      entries: ordered.map((e) => ({
        ...e,
        message: locale === 'en-US' ? e.messageEn : e.messageZh,
        warning: locale === 'en-US' ? (e.warningEn ?? null) : (e.warningZh ?? null),
        guidance: locale === 'en-US' ? (e.guidanceEn ?? null) : (e.guidanceZh ?? null),
      })),
    },
    null,
    2,
  );
}

export function formatLogsAsText(
  entries: readonly LogEntry[],
  locale: LogLocale,
  meta: LogExportMeta,
): string {
  const en = locale === 'en-US';
  const exportedAt = meta.exportedAt ?? new Date().toISOString();
  const ordered = entries.slice().sort((a, b) => a.timestamp - b.timestamp || a.seq - b.seq);
  const warnings = ordered.filter((e) => e.level === 'warn' || e.level === 'error');
  const lines: string[] = [];

  lines.push(
    en
      ? '=== Surveillance Analysis Workbench Runtime Log ==='
      : '=== 镜序监控视频分析工作台运行日志 ===',
  );
  lines.push(
    en
      ? `Exported: ${exportedAt} | Scope: ${meta.scope} (${ordered.length}/${meta.totalInStore}) | Warnings/Errors: ${warnings.length} | Storage: ${meta.storageLocation}`
      : `导出时间：${exportedAt} | 范围：${meta.scope === 'all' ? '全部日志' : '当前筛选'}（${ordered.length}/${meta.totalInStore}）| 警示/错误：${warnings.length} | 存储：${meta.storageLocation}`,
  );
  lines.push('');

  if (warnings.length) {
    lines.push(
      en
        ? '--- Runtime Switch / GPU Fallback Warnings & Errors ---'
        : '--- Runtime 切换 / GPU 回退警示与错误汇总 ---',
    );
    for (const w of warnings) {
      const dur = w.durationMs !== undefined ? ` [${formatDurationMs(w.durationMs, locale)}]` : '';
      const text = en ? (w.warningEn ?? w.messageEn) : (w.warningZh ?? w.messageZh);
      const guide = en ? w.guidanceEn : w.guidanceZh;
      lines.push(`[${formatWallClock(w.timestamp)}] [${w.level.toUpperCase()}]${dur} ${text}`);
      if (guide) lines.push(`  -> ${guide}`);
    }
    lines.push('');
  }

  lines.push(en ? '--- Chronological Log Entries ---' : '--- 全量时序日志 ---');
  for (const e of ordered) {
    const levelTag = e.level.toUpperCase().padEnd(6, ' ');
    const durTag =
      e.durationMs !== undefined
        ? en
          ? ` | dur=${formatDurationMs(e.durationMs, locale)}`
          : ` | 耗时=${formatDurationMs(e.durationMs, locale)}`
        : '';
    const stateTag =
      e.fromState !== undefined && e.toState !== undefined
        ? ` | ${e.fromState} -> ${e.toState}`
        : '';
    const refs = [
      e.taskId ? `task=${e.taskId.slice(0, 8)}` : '',
      e.fileId ? `file=${e.fileId.slice(0, 8)}` : '',
      e.shardId ? `shard=${e.shardId}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    const refTag = refs ? ` | ${refs}` : '';
    const msg = en ? e.messageEn : e.messageZh;
    lines.push(
      `[${formatWallClock(e.timestamp)}] [${levelTag}] [${e.category}] (${e.event}${durTag}${stateTag}${refTag}) ${msg}`,
    );
    const warnText = en ? e.warningEn : e.warningZh;
    if (warnText) lines.push(`  ! ${warnText}`);
    const guideText = en ? e.guidanceEn : e.guidanceZh;
    if (guideText) lines.push(`  > ${guideText}`);
    if (e.meta && Object.keys(e.meta).length) {
      lines.push(`  meta=${JSON.stringify(e.meta)}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

export function downloadLogs(
  entries: readonly LogEntry[],
  format: 'json' | 'log',
  locale: LogLocale,
  meta: LogExportMeta,
): {filename: string; bytes: number} {
  const now = new Date();
  const stamp =
    `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-` +
    `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
  const filename = `surveillance-logs-${stamp}.${format}`;
  const content =
    format === 'json'
      ? formatLogsAsJson(entries, locale, meta)
      : formatLogsAsText(entries, locale, meta);
  const blob = new Blob([content], {
    type: format === 'json' ? 'application/json;charset=utf-8' : 'text/plain;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return {filename, bytes: blob.size};
}
