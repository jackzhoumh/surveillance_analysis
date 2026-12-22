import {projectCompanion, upstreamSource} from '../../components/model_store/distribution';
import React, {memo, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import {Button, Segmented, Select, Table} from 'antd';
import type {ColumnsType} from 'antd/es/table';
import type {ModelGroup, ModelSortMode, ModelSpec} from '../../components/contracts/types';
import {BUILTIN, CATALOG, MODEL_GROUPS} from '../../components/analysis/detection/models/catalog';
import {recommendationPages} from '../../components/model_store/directory';
import {pickVariantForSort, sortModelGroups} from '../../components/model_store/catalog-sort';
import {estimateCardCapacity, visiblePriorityKeys} from '../../components/model_store/priority';
import {modelGroupCopy} from '../common/model-metadata';
import {
  estimateModelResources,
  formatModelEstimateTooltip,
  loadLevelLabel,
  type ModelResourceEstimate,
} from '../common/resources';
import {useI18n} from '../common/i18n';

const ESTIMATE_CACHE = new Map<string, ModelResourceEstimate>();

function cachedEstimate(m: ModelSpec): ModelResourceEstimate {
  let est = ESTIMATE_CACHE.get(m.id);
  if (!est) {
    est = estimateModelResources(m);
    ESTIMATE_CACHE.set(m.id, est);
  }
  return est;
}

function formatMB(bytes?: number) {
  return ((bytes ?? 0) / 1e6).toFixed(2) + ' MB';
}

function quantTag(m: ModelSpec) {
  return (
    m.quantization ?? (m.id.includes('int8') ? 'int8' : m.id.includes('fp16') ? 'fp16' : 'fp32')
  ).toUpperCase();
}

function formatMs(ms?: number) {
  if (ms === undefined || !Number.isFinite(ms)) return '—';
  return ms >= 10 ? Math.round(ms) + ' ms' : ms.toFixed(2) + ' ms';
}

export const Recommendations = memo(function Recommendations({
  open,
  active,
  busy,
  local,
  modelChecking,
  pairAvailable,
  downloadPair,
  onPriorityChange,
  use,
  save,
  disk,
}: {
  open: boolean;
  pairAvailable: (m: ModelSpec) => boolean;
  downloadPair: (m: ModelSpec) => boolean;
  active: ModelSpec;
  busy: boolean;
  local: (m: ModelSpec) => boolean;
  modelChecking: (m: ModelSpec) => boolean;
  onPriorityChange?: (keys: string[]) => void;
  use: (m: ModelSpec) => void;
  save: (m: ModelSpec) => void;
  disk: (m: ModelSpec) => void;
}) {
  const {locale, t} = useI18n();
  const el = useRef<HTMLDivElement>(null);
  const tableWrapRef = useRef<HTMLDivElement>(null);
  const [sortMode, setSortMode] = useState<ModelSortMode>('recommended');
  const [viewMode, setViewMode] = useState<'cards' | 'table'>('cards');
  const [manualVariant, setManualVariant] = useState<Record<string, string>>({});
  const [capacity, setCapacity] = useState(() =>
    typeof window !== 'undefined' ? estimateCardCapacity(window.innerWidth, window.innerHeight) : 4,
  );
  const [anchor, setAnchor] = useState(MODEL_GROUPS[0].group);
  const [tableRange, setTableRange] = useState<[number, number]>([0, 10]);

  const sortedGroups = useMemo(() => sortModelGroups(MODEL_GROUPS, sortMode), [sortMode]);

  useLayoutEffect(() => {
    if (!open || viewMode !== 'cards' || !el.current) return;
    const list = el.current;
    let lastWidth = list.clientWidth;
    let maxBlock = 0;
    const measure = () => {
      const cards = Array.from(list.children) as HTMLElement[];
      if (!cards.length) return;
      // Card heights depend on width; restart the running maximum when the width changes.
      if (Math.abs(list.clientWidth - lastWidth) > 24) {
        lastWidth = list.clientWidth;
        maxBlock = 0;
      }
      // Use the tallest card ever seen at this width so paging cannot feed back into capacity.
      maxBlock = Math.max(maxBlock, ...cards.map((c) => c.offsetHeight + 8));
      if (maxBlock <= 8) return;
      const cols = getComputedStyle(list).gridTemplateColumns.split(/\s+/).length;
      const avail = Math.max(220, Math.min(window.innerHeight * 0.84, 860) - 235);
      const next =
        list.clientWidth < 475
          ? 2
          : Math.min(10, Math.max(2, cols * Math.max(1, Math.floor(avail / maxBlock))));
      setCapacity((prev) => (prev === next ? prev : next));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    measureRef.current = measure;
    window.addEventListener('resize', measure);
    measure();
    return () => {
      measureRef.current = () => {};
      window.removeEventListener('resize', measure);
      observer.disconnect();
    };
  }, [open, viewMode, sortMode]);

  useEffect(() => {
    if (!open || viewMode !== 'table' || !tableWrapRef.current) return;
    const body = tableWrapRef.current.querySelector('.ant-table-body') as HTMLElement | null;
    if (!body) return;
    const updateRange = () => {
      const rowHeight = 104;
      const start = Math.max(0, Math.floor(body.scrollTop / rowHeight) - 1);
      const count = Math.max(8, Math.ceil((body.clientHeight || 440) / rowHeight) + 3);
      const end = Math.min(sortedGroups.length, start + count);
      setTableRange((prev) => (prev[0] === start && prev[1] === end ? prev : [start, end]));
    };
    updateRange();
    body.addEventListener('scroll', updateRange, {passive: true});
    return () => body.removeEventListener('scroll', updateRange);
  }, [open, viewMode, sortedGroups.length]);

  useEffect(() => {
    if (!open || busy) return;
    const activeGroup = MODEL_GROUPS.find((g) => g.variants.some((v) => v.id === active.id));
    if (activeGroup) {
      setAnchor(activeGroup.group);
      setManualVariant((prev) => ({...prev, [activeGroup.group]: active.id}));
    } else {
      setAnchor(MODEL_GROUPS[0].group);
    }
  }, [open, active.id, busy]);

  function onSortChange(next: ModelSortMode) {
    setSortMode(next);
    setManualVariant({});
    setTableRange([0, 10]);
    const nextSorted = sortModelGroups(MODEL_GROUPS, next);
    if (nextSorted.length) setAnchor(nextSorted[0].group);
  }

  function resolveVariant(group: ModelGroup): ModelSpec {
    return pickVariantForSort(group, sortMode, active.id, manualVariant[group.group]);
  }

  const pages = useMemo(
    () => recommendationPages(sortedGroups, capacity),
    [sortedGroups, capacity],
  );
  const page = Math.max(
    0,
    pages.findIndex((rows) => rows.some((g) => g.group === anchor)),
  );
  const pageSignature = pages[page]?.map((g) => g.group).join('|') ?? '';
  const measureRef = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    // Re-measure after each page change; the running maximum keeps capacity from oscillating.
    measureRef.current();
  }, [pageSignature]);

  const priorityKeys = useMemo(
    () =>
      visiblePriorityKeys({
        sortedGroups,
        pages,
        page,
        viewMode,
        sortMode,
        activeId: active.id,
        manualVariant,
        tableVisibleRange: tableRange,
      }),
    [sortedGroups, pages, page, viewMode, sortMode, active.id, manualVariant, tableRange],
  );

  useEffect(() => {
    if (open) onPriorityChange?.(priorityKeys);
  }, [open, priorityKeys, onPriorityChange]);

  function renderQuantPills(group: ModelGroup, selected: ModelSpec) {
    return (
      <div className="model-quants" role="group" aria-label={t.modelQuantAria}>
        {group.variants.map((v) => {
          const isSelected = v.id === selected.id;
          const isActive = v.id === active.id;
          const isReady = local(v);
          const isVerifying = !isReady && modelChecking(v);
          return (
            <button
              key={v.id}
              type="button"
              className={
                'quant-pill' +
                (isSelected ? ' selected' : '') +
                (isActive ? ' in-use' : '') +
                (isReady ? ' ready' : '') +
                (isVerifying ? ' checking' : '')
              }
              aria-pressed={isSelected}
              data-tip={t.tips.modelQuant}
              onClick={() => {
                setAnchor(group.group);
                setManualVariant((prev) => ({...prev, [group.group]: v.id}));
              }}
            >
              <span>{quantTag(v)}</span>
              <span className="quant-size">{formatMB(v.byteLength)}</span>
              {isReady && <i className="quant-dot" aria-hidden="true" />}
              {isVerifying && <i className="quant-dot pending" aria-hidden="true" />}
            </button>
          );
        })}
      </div>
    );
  }

  function sourceLinks(m: ModelSpec) {
    const onnx = upstreamSource(m);
    const lite = projectCompanion(m);
    return (
      <>
        {onnx && (
          <a
            className="model-badge"
            href={onnx}
            target="_blank"
            rel="noopener noreferrer"
            data-tip={t.modelSourceNotice}
          >
            {t.modelSource}
          </a>
        )}
        {lite && (
          <a
            className="model-badge"
            href={lite}
            target="_blank"
            rel="noopener noreferrer"
            data-tip={t.tips.litePair}
          >
            TFLite · {t.modelConverted}
          </a>
        )}
      </>
    );
  }

  function renderActions(group: ModelGroup, m: ModelSpec) {
    const isLocal = local(m);
    const isChecking = modelChecking(m);
    const inUse = active.id === m.id && (Boolean(active.liteBytes) || !pairAvailable(m));
    const primaryLabel = inUse
      ? t.modelInUse
      : isChecking
        ? t.modelVerifying
        : downloadPair(m)
          ? t.modelDownloadUse
          : isLocal
            ? t.modelEnable
            : t.modelDownloadUse;
    return (
      <div className="model-actions">
        <Button
          size="small"
          type={active.id === m.id || (isLocal && !isChecking) ? 'primary' : 'default'}
          autoInsertSpace={false}
          loading={!inUse && isChecking}
          data-hint="model"
          data-tip={isLocal ? t.tips.modelUse : t.modelSourceNotice}
          disabled={busy || inUse || isChecking}
          onClick={() => {
            setAnchor(group.group);
            use(m);
          }}
        >
          {primaryLabel}
        </Button>
        {!isLocal && (
          <Button
            size="small"
            data-tip={t.tips.modelFromDisk}
            disabled={busy}
            onClick={() => {
              setAnchor(group.group);
              disk(m);
            }}
          >
            {t.modelFromDisk}
          </Button>
        )}
        <Button
          size="small"
          data-tip={t.tips.modelSaveDir}
          disabled={busy || (isChecking && !isLocal)}
          onClick={() => {
            setAnchor(group.group);
            save(m);
          }}
        >
          {t.modelSaveDir}
        </Button>
      </div>
    );
  }

  const tableColumns: ColumnsType<ModelGroup> = useMemo(
    () => [
      {
        title: t.modelColModel,
        key: 'model',
        width: 168,
        fixed: 'left',
        render: (_: unknown, g: ModelGroup) => {
          const m = resolveVariant(g);
          return (
            <div className="tbl-model-cell">
              <strong>{m.name}</strong>
              {m.liteRt && (
                <small data-tip={t.tips.litePair}>
                  LiteRT / WebGPU · {(m.liteRt.byteLength / 1048576).toFixed(1)} MiB
                </small>
              )}
              <small>
                {m.id === BUILTIN.id ? t.modelBuiltinTag : t.modelRecommendedTag} · {m.size}×
                {m.size}
              </small>
              {sourceLinks(m)}
              {renderQuantPills(g, m)}
            </div>
          );
        },
      },
      {
        title: t.modelColFamily,
        key: 'family',
        width: 84,
        render: (_: unknown, g: ModelGroup) => (
          <div className="tbl-family-cell">
            <span className="model-badge">{g.family}</span>
            <small>{g.license}</small>
          </div>
        ),
      },
      {
        title: t.modelColArch,
        key: 'arch',
        width: 156,
        render: (_: unknown, g: ModelGroup) => (
          <span className="tbl-text">{modelGroupCopy(g.group, locale).architecture}</span>
        ),
      },
      {
        title: t.modelColSize,
        key: 'size',
        width: 114,
        render: (_: unknown, g: ModelGroup) => (
          <div className="tbl-size-cell">
            {g.variants.map((v) => (
              <div key={v.id}>
                <b>{quantTag(v)}</b> {formatMB(v.byteLength)}
              </div>
            ))}
            <small>
              {g.paramsM}
              {t.modelParamsUnit}
            </small>
          </div>
        ),
      },
      {
        title: t.modelColAccuracy,
        key: 'accuracy',
        width: 82,
        render: (_: unknown, g: ModelGroup) => {
          const m = resolveVariant(g);
          return (
            <div className="tbl-num-cell">
              <strong>{(m.map50_95 ?? g.map50_95).toFixed(1)}%</strong>
              {m.map50_95 !== g.map50_95 && <small>FP {g.map50_95.toFixed(1)}%</small>}
            </div>
          );
        },
      },
      {
        title: t.modelColFlops,
        key: 'flops',
        width: 68,
        render: (_: unknown, g: ModelGroup) => <span className="tbl-num-cell">{g.gflops} G</span>,
      },
      {
        title: t.modelColLatency,
        key: 'latency',
        width: 134,
        render: (_: unknown, g: ModelGroup) => {
          const m = resolveVariant(g);
          return (
            <div className="tbl-latency-cell">
              <div>CPU ~{formatMs(m.cpuLatencyMs)}</div>
              <div>GPU {formatMs(m.gpuLatencyMs)}</div>
              <span className={'webgpu-tag ' + (m.webgpuSupported ? 'ok' : 'fallback')}>
                {m.webgpuSupported ? t.modelWebgpuNative : t.modelWebgpuFallback}
              </span>
            </div>
          );
        },
      },
      {
        title: t.modelColPositioning,
        key: 'positioning',
        width: 128,
        render: (_: unknown, g: ModelGroup) => (
          <span className="tbl-text">{modelGroupCopy(g.group, locale).positioning}</span>
        ),
      },
      {
        title: t.modelColHighlights,
        key: 'highlights',
        width: 172,
        render: (_: unknown, g: ModelGroup) => (
          <span className="tbl-text">{modelGroupCopy(g.group, locale).highlights}</span>
        ),
      },
      {
        title: t.modelColActions,
        key: 'actions',
        width: 108,
        fixed: 'right',
        render: (_: unknown, g: ModelGroup) => renderActions(g, resolveVariant(g)),
      },
    ],
    [
      locale,
      t,
      sortMode,
      manualVariant,
      active.id,
      active.liteBytes,
      busy,
      modelChecking,
      local,
      pairAvailable,
      downloadPair,
    ],
  );

  return (
    <>
      <div className="model-toolbar">
        <div className="model-sort-control" data-tip={t.tips.modelSort}>
          <span>{t.modelSortLabel}</span>
          <Select<ModelSortMode>
            size="small"
            aria-label={t.modelSortAria}
            value={sortMode}
            onChange={onSortChange}
            popupMatchSelectWidth={false}
            options={[
              {value: 'recommended', label: t.modelSortRecommended},
              {value: 'accuracy', label: t.modelSortAccuracy},
              {value: 'size', label: t.modelSortSize},
              {value: 'cpu_fast', label: t.modelSortCpuFast},
              {value: 'gpu_fast', label: t.modelSortGpuFast},
            ]}
          />
        </div>
        <span className="model-toolbar-note">{t.modelTargetCoverage}</span>
        <div className="model-view-switch" data-tip={t.tips.modelView}>
          <Segmented
            size="small"
            aria-label={t.modelViewAria}
            value={viewMode}
            onChange={(v) => setViewMode(v as 'cards' | 'table')}
            options={[
              {value: 'cards', label: t.modelViewCards},
              {value: 'table', label: t.modelViewTable},
            ]}
          />
        </div>
      </div>

      {viewMode === 'cards' ? (
        <>
          <div className="model-list" ref={el}>
            {pages[page].map((group) => {
              const m = resolveVariant(group);
              const copy = modelGroupCopy(group.group, locale);
              const est = cachedEstimate(m);
              const tip = [
                formatModelEstimateTooltip(m.name, est, locale),
                `${t.modelFieldFamily}: ${group.family} · ${t.modelFieldArch}: ${copy.architecture}`,
                `${t.modelFieldPositioning}: ${copy.positioning}`,
                `${t.modelFieldHighlights}: ${copy.highlights}`,
              ].join('\n');
              const isGroupActive = group.variants.some((v) => v.id === active.id);
              return (
                <div
                  className={'model-row ' + (isGroupActive ? 'active' : '')}
                  key={group.group}
                  data-group={group.group}
                  data-tip={tip}
                >
                  <div className="model-meta">
                    <div className="model-head">
                      <strong>{m.name}</strong>
                      <div className="model-badges">
                        {m.liteRt && (
                          <span className="model-badge litert" data-tip={t.tips.litePair}>
                            LiteRT / WebGPU · {(m.liteRt.byteLength / 1048576).toFixed(1)} MiB
                          </span>
                        )}
                        <span className="model-badge family">{group.family}</span>
                        <span className="model-badge">{m.license}</span>
                        {sourceLinks(m)}
                        <span className="model-badge">
                          {m.id === BUILTIN.id ? t.modelBuiltinTag : t.modelRecommendedTag}
                        </span>
                      </div>
                    </div>
                    <div className="model-quant-row">
                      {renderQuantPills(group, m)}
                      <small className="model-params">
                        {group.paramsM}
                        {t.modelParamsUnit} · {m.size}×{m.size}
                      </small>
                    </div>
                    <div className="model-arch">
                      <b>{t.modelFieldArch}</b>
                      <span>{copy.architecture}</span>
                    </div>
                    <div className="model-kpis">
                      <span>
                        {t.modelFieldAccuracy} <b>{(m.map50_95 ?? group.map50_95).toFixed(1)}%</b>
                      </span>
                      <span>
                        {t.modelFieldFlops} <b>{group.gflops}G</b>
                      </span>
                      <span>
                        CPU <b>~{formatMs(m.cpuLatencyMs)}</b>
                      </span>
                      <span>
                        GPU <b>{formatMs(m.gpuLatencyMs)}</b>
                      </span>
                      <span className={'webgpu-tag ' + (m.webgpuSupported ? 'ok' : 'fallback')}>
                        {m.webgpuSupported ? t.modelWebgpuNative : t.modelWebgpuFallback}
                      </span>
                    </div>
                    <div className="model-desc">
                      <div className="model-role">
                        <b>{t.modelFieldPositioning}</b>
                        <span>{copy.positioning}</span>
                      </div>
                      <div className="model-highlights">
                        <b>{t.modelFieldHighlights}</b>
                        <span>{copy.highlights}</span>
                      </div>
                    </div>
                    <div className="model-est">
                      <span>CPU {loadLevelLabel(est.cpuLevel, locale)}</span>
                      <span>
                        RAM ~{est.ramMinMiB}–{est.ramMaxMiB}M
                      </span>
                      <span>GPU {loadLevelLabel(est.gpuLevel, locale)}</span>
                      <span>
                        VRAM {est.webgpuSupported ? `~${est.vramMinMiB}–${est.vramMaxMiB}M` : '~0M'}
                      </span>
                    </div>
                  </div>
                  {renderActions(group, m)}
                </div>
              );
            })}
          </div>
          {pages.length > 1 && (
            <nav className="model-pages" aria-label={t.modelPagesAria}>
              <Button
                size="small"
                disabled={!page}
                data-tip={t.prevModels}
                onClick={() => setAnchor(pages[page - 1][0].group)}
              >
                {t.prevModels}
              </Button>
              <span>
                {t.modelPagesInfo(page + 1, pages.length, sortedGroups.length, CATALOG.length)}
              </span>
              <Button
                size="small"
                disabled={page === pages.length - 1}
                data-tip={t.nextModels}
                onClick={() => setAnchor(pages[page + 1][0].group)}
              >
                {t.nextModels}
              </Button>
            </nav>
          )}
        </>
      ) : (
        <div className="model-table-wrap" ref={tableWrapRef}>
          <Table<ModelGroup>
            size="small"
            rowKey="group"
            dataSource={sortedGroups}
            columns={tableColumns}
            pagination={false}
            scroll={{x: 1214, y: 460}}
            onRow={(g) =>
              g.variants.some((v) => v.id === active.id)
                ? ({'data-active': '1'} as React.HTMLAttributes<HTMLTableRowElement>)
                : {}
            }
          />
        </div>
      )}
    </>
  );
});
