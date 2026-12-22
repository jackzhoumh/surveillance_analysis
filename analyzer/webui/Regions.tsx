import React, {useEffect, useRef} from 'react';
import interact from 'interactjs';
import {Button, Input, InputNumber, Select, Switch} from 'antd';
import type {
  NightEnhanceMode,
  Params,
  Rect,
  Region,
  RoiDetectionMode,
  RoiParams,
} from '../../components/contracts/types';
import {
  DEFAULT_JITTER_PARAMS,
  DEFAULT_PARAMS,
  REGION_COLORS,
  REGION_DASHES,
} from '../../config/defaults';
import {clamp} from '../../base/time';
import {hasCustomRoiParams, regionParameterErrors, resolveRoiParams} from '../common/parameters';
import {useI18n} from '../common/i18n';
import {Icon} from '../../ui/Icon';
import {RegionFilters} from './RegionFilters';
import {logs} from '../../components/logging/store';

type Props = {
  regions: Region[];
  selected: string;
  select: (id: string) => void;
  change: (r: Region, dragging?: boolean) => void;
  remove: (id: string) => void;
};

export function RegionBox({
  r,
  selected,
  select,
  change,
}: {
  r: Region;
  selected: boolean;
  select: () => void;
  change: (r: Region, dragging?: boolean) => void;
}) {
  const {t} = useI18n();
  const ref = useRef<HTMLDivElement>(null),
    state = useRef({r, change});
  state.current = {r, change};
  useEffect(() => {
    const el = ref.current!;
    let dragStart = 0;
    let resizeStart = 0;
    const box = interact(el)
      .draggable({
        ignoreFrom: '.handle',
        listeners: {
          start: () => {
            dragStart = performance.now();
          },
          move: (e) => {
            const {r, change} = state.current,
              host = el.parentElement!.getBoundingClientRect();
            const next = {
              ...r,
              x: clamp(r.x + e.dx / host.width, 0, 1 - r.w),
              y: clamp(r.y + e.dy / host.height, 0, 1 - r.h),
            };
            state.current.r = next;
            change(next, true);
          },
          end: () => {
            const cur = state.current.r;
            state.current.change(cur);
            logs().record({
              level: 'action',
              category: 'roi',
              event: 'roi.move',
              messageZh: `拖动调整区域 R${cur.number}（${cur.name}）位置`,
              messageEn: `Moved region R${cur.number} (${cur.name})`,
              durationMs: dragStart ? performance.now() - dragStart : undefined,
              roiId: cur.id,
              meta: {
                roiName: cur.name,
                x: Math.round(cur.x * 1000) / 10,
                y: Math.round(cur.y * 1000) / 10,
              },
            });
            dragStart = 0;
          },
        },
      })
      .resizable({
        edges: {left: '.left', right: '.right', top: '.top', bottom: '.bottom'},
        listeners: {
          start: () => {
            resizeStart = performance.now();
          },
          move: (e) => {
            const {r, change} = state.current,
              host = el.parentElement!.getBoundingClientRect(),
              d = e.deltaRect;
            const x = clamp(r.x + d.left / host.width, 0, r.x + r.w - 0.005),
              y = clamp(r.y + d.top / host.height, 0, r.y + r.h - 0.005);
            const right = clamp(r.x + r.w + d.right / host.width, x + 0.005, 1),
              bottom = clamp(r.y + r.h + d.bottom / host.height, y + 0.005, 1);
            const next = {...r, x, y, w: right - x, h: bottom - y};
            state.current.r = next;
            change(next, true);
          },
          end: () => {
            const cur = state.current.r;
            state.current.change(cur);
            logs().record({
              level: 'action',
              category: 'roi',
              event: 'roi.resize',
              messageZh: `缩放区域 R${cur.number}（${cur.name}）边界`,
              messageEn: `Resized region R${cur.number} (${cur.name})`,
              durationMs: resizeStart ? performance.now() - resizeStart : undefined,
              roiId: cur.id,
              meta: {
                roiName: cur.name,
                w: Math.round(cur.w * 1000) / 10,
                h: Math.round(cur.h * 1000) / 10,
              },
            });
            resizeStart = 0;
          },
        },
      });
    return () => box.unset();
  }, [r.id]);
  const color = REGION_COLORS[r.number - 1];
  return (
    <div
      ref={ref}
      tabIndex={0}
      role="button"
      aria-label={t.selectRegionAria(r.name)}
      data-tip={t.tips.roiRow}
      onFocus={select}
      onPointerDown={select}
      className={'roi-box ' + (selected ? 'chosen' : '')}
      style={{
        left: r.x * 100 + '%',
        top: r.y * 100 + '%',
        width: r.w * 100 + '%',
        height: r.h * 100 + '%',
        color,
        opacity: r.enabled ? 1 : 0.45,
      }}
    >
      <svg width="100%" height="100%" overflow="visible">
        <rect
          width="100%"
          height="100%"
          fill={color + '0c'}
          stroke={color}
          strokeWidth="2"
          strokeDasharray={REGION_DASHES[r.number - 1]}
        />
      </svg>
      <span className="roi-tag" style={{background: color}}>
        R{r.number} · {r.name}
      </span>
      {selected &&
        ['left top', 'right top', 'left bottom', 'right bottom'].map((c) => (
          <i key={c} className={'handle ' + c} />
        ))}
    </div>
  );
}

export function RegionPanel({
  labels,
  regions,
  selected,
  select,
  change,
  remove,
  add,
  draw,
  clear,
  drawing,
  globalParams = DEFAULT_PARAMS,
  featureFailures,
  longest,
}: Props & {
  labels: string[];
  add: () => void;
  draw: () => void;
  clear: () => void;
  drawing: boolean;
  globalParams?: Params;
  featureFailures?: Set<string>;
  longest?: number;
}) {
  const {locale, t} = useI18n();
  const r = regions.find((v) => v.id === selected);
  const nameBeforeFocus = useRef('');
  const roiErrors = r ? regionParameterErrors(r, longest, locale) : {};
  const eff = r ? resolveRoiParams(r, globalParams) : undefined;
  const manual = r?.params?.minChangedPixelPercent;
  const suggested = r?.jitterFeatures
    ? resolveRoiParams(
        {...r, params: {...r.params, minChangedPixelPercent: undefined}},
        globalParams,
      )
    : undefined;
  const automatic = suggested?.minChangedPixelPercent;
  const counts = suggested?.automaticCoverage;
  const isJitter = eff?.detectionMode === 'micro_jitter';

  function updateRoiParams(region: Region, patch: Partial<RoiParams>) {
    const merged: RoiParams = {...(region.params ?? {}), ...patch};
    for (const k of Object.keys(merged) as (keyof RoiParams)[]) {
      if (merged[k] === undefined) delete merged[k];
    }
    if (merged.detectionMode === 'standard') delete merged.detectionMode;
    const cleaned = Object.keys(merged).length ? merged : undefined;
    change({...region, params: cleaned});
  }
  return (
    <section>
      <div className="section-label">
        <h3>{t.regionsTitle}</h3>
        <span>{regions.length} / 5</span>
      </div>
      <div className="pair">
        <Button
          size="small"
          data-hint="roi"
          data-tip={t.tips.roiDraw}
          disabled={regions.length >= 5}
          onClick={draw}
          icon={<Icon name="roi" size={14} />}
        >
          {drawing ? t.cancelDraw : t.drawRoi}
        </Button>
        <Button
          size="small"
          data-tip={t.tips.roiAddCenter}
          disabled={regions.length >= 5}
          onClick={add}
          icon={<Icon name="plus" size={14} />}
        >
          {t.addCenter}
        </Button>
      </div>
      {regions.length === 5 && <small className="limit-note">{t.roiLimitReached}</small>}
      {regions.map((v) => (
        <div className={'region-row ' + (v.id === selected ? 'active' : '')} key={v.id}>
          <button
            className="plain"
            aria-pressed={v.id === selected}
            data-tip={t.tips.roiRow}
            onClick={() => select(v.id)}
          >
            <b style={{color: REGION_COLORS[v.number - 1]}}>R{v.number}</b> {v.name}
          </button>
          {(v.params?.detectionMode === 'micro_jitter' || hasCustomRoiParams(v)) && (
            <span className="roi-mode-badge">
              {v.params?.detectionMode === 'micro_jitter'
                ? t.roiModeJitterTag
                : t.roiParamsCustomTag}
            </span>
          )}
          <Switch
            size="small"
            aria-label={t.enableRegionAria(v.name)}
            data-tip={t.tips.roiEnable}
            checked={v.enabled}
            onChange={(enabled) => {
              change({...v, enabled});
              logs().record({
                level: 'action',
                category: 'roi',
                event: 'roi.enable',
                messageZh: `${enabled ? '启用' : '停用'}区域 R${v.number}（${v.name}）`,
                messageEn: `${enabled ? 'Enabled' : 'Disabled'} region R${v.number} (${v.name})`,
                fromState: v.enabled ? 'enabled' : 'disabled',
                toState: enabled ? 'enabled' : 'disabled',
                roiId: v.id,
              });
            }}
          />
          <button
            className="icon-btn"
            aria-label={t.deleteRegionAria(v.name)}
            data-tip={t.tips.roiDelete}
            onClick={() => remove(v.id)}
          >
            <Icon name="trash" size={14} />
          </button>
        </div>
      ))}
      <RegionFilters key={r?.id} region={r} labels={labels} change={change} />
      {r && (
        <div className="region-editor">
          <label data-tip={t.tips.roiName}>
            {t.regionNameLabel}
            <Input
              size="small"
              aria-label={t.regionNameLabel}
              value={r.name}
              onFocus={() => {
                nameBeforeFocus.current = r.name;
              }}
              onChange={(e) => change({...r, name: e.target.value})}
              onBlur={() => {
                const finalName = r.name.trim() || t.regionDefaultName(r.number);
                if (!r.name.trim()) change({...r, name: finalName});
                if (finalName !== nameBeforeFocus.current) {
                  logs().record({
                    level: 'action',
                    category: 'roi',
                    event: 'roi.rename',
                    messageZh: `重命名区域 R${r.number}：${nameBeforeFocus.current} → ${finalName}`,
                    messageEn: `Renamed region R${r.number}: ${nameBeforeFocus.current} -> ${finalName}`,
                    fromState: nameBeforeFocus.current,
                    toState: finalName,
                    roiId: r.id,
                  });
                }
              }}
            />
          </label>
          <div className="coords">
            {(['x', 'y', 'w', 'h'] as (keyof Rect)[]).map((k, i) => (
              <label key={k} data-tip={t.tips.roiCoord}>
                {t.coordLabels[i]}
                <InputNumber
                  size="small"
                  aria-label={t.coordArias[i]}
                  value={+(r[k] * 100).toFixed(2)}
                  min={i < 2 ? 0 : 0.5}
                  max={
                    (k === 'x' ? 1 - r.w : k === 'y' ? 1 - r.h : k === 'w' ? 1 - r.x : 1 - r.y) *
                    100
                  }
                  step={0.5}
                  onChange={(v) => {
                    if (v !== null) {
                      const max =
                        k === 'x' ? 1 - r.w : k === 'y' ? 1 - r.h : k === 'w' ? 1 - r.x : 1 - r.y;
                      change({...r, [k]: clamp(Number(v) / 100, i < 2 ? 0 : 0.005, max)});
                    }
                  }}
                />
              </label>
            ))}
          </div>
          <details className="roi-params-box" open={hasCustomRoiParams(r)}>
            <summary data-tip={t.tips.roiParamOverride}>
              <span>{t.roiParamsSummary}</span>
              {hasCustomRoiParams(r) && (
                <span className="roi-mode-badge">
                  {isJitter ? t.roiModeJitterTag : t.roiParamsCustomTag}
                </span>
              )}
            </summary>
            <div className="roi-params-body">
              <label className="field full-span" data-tip={t.tips.roiModeSelect}>
                {t.roiModeLabel}
                <Select
                  size="small"
                  aria-label={t.roiModeLabel}
                  value={eff?.detectionMode ?? 'standard'}
                  onChange={(val: RoiDetectionMode) => {
                    updateRoiParams(r, {detectionMode: val});
                    logs().record({
                      level: 'action',
                      category: 'roi',
                      event: 'roi.mode.change',
                      messageZh: `切换区域 R${r.number}（${r.name}）检测模式：${val}`,
                      messageEn: `Changed region R${r.number} (${r.name}) detection mode: ${val}`,
                      roiId: r.id,
                      toState: val,
                    });
                  }}
                  options={[
                    {value: 'standard', label: t.roiModeStandard},
                    {value: 'micro_jitter', label: t.roiModeJitter},
                  ]}
                />
              </label>
              {isJitter && <small className="roi-params-note">{t.roiJitterSkipModelNote}</small>}
              <div className="form-grid">
                <label className="field" data-tip={t.tips.roiParamOverride}>
                  {t.paramMinimum}
                  <InputNumber
                    size="small"
                    aria-label={`${r.name} ${t.paramMinimum}`}
                    status={roiErrors.minimum ? 'error' : undefined}
                    min={0}
                    max={longest ?? Number.MAX_SAFE_INTEGER}
                    step={0.1}
                    value={r.params?.minimum ?? null}
                    placeholder={`${t.roiInheritGlobal} (${globalParams.minimum})`}
                    onChange={(v) =>
                      updateRoiParams(r, {minimum: v === null ? undefined : Number(v)})
                    }
                  />
                  {roiErrors.minimum && <small className="error">{roiErrors.minimum}</small>}
                </label>
                <label className="field" data-tip={t.tips.roiParamOverride}>
                  {t.paramSensitivity}
                  <InputNumber
                    size="small"
                    aria-label={`${r.name} ${t.paramSensitivity}`}
                    status={roiErrors.sensitivity ? 'error' : undefined}
                    min={0}
                    max={100}
                    step={1}
                    value={r.params?.sensitivity ?? null}
                    placeholder={`${t.roiInheritGlobal} (${globalParams.sensitivity})`}
                    onChange={(v) =>
                      updateRoiParams(r, {sensitivity: v === null ? undefined : Number(v)})
                    }
                  />
                  {roiErrors.sensitivity && (
                    <small className="error">{roiErrors.sensitivity}</small>
                  )}
                </label>
                {!isJitter ? (
                  <>
                    <label className="field" data-tip={t.tips.roiParamOverride}>
                      {t.paramConfidence}
                      <InputNumber
                        size="small"
                        aria-label={`${r.name} ${t.paramConfidence}`}
                        status={roiErrors.confidence ? 'error' : undefined}
                        min={0}
                        max={1}
                        step={0.05}
                        value={r.params?.confidence ?? null}
                        placeholder={`${t.roiInheritGlobal} (${globalParams.confidence})`}
                        onChange={(v) =>
                          updateRoiParams(r, {confidence: v === null ? undefined : Number(v)})
                        }
                      />
                      {roiErrors.confidence && (
                        <small className="error">{roiErrors.confidence}</small>
                      )}
                    </label>
                    <label className="field" data-tip={t.tips.paramNightEnhance}>
                      {t.paramNightEnhance}
                      <Select
                        size="small"
                        aria-label={`${r.name} ${t.paramNightEnhance}`}
                        value={r.params?.nightEnhance ?? '__inherit__'}
                        onChange={(v) =>
                          updateRoiParams(r, {
                            nightEnhance: v === '__inherit__' ? undefined : (v as NightEnhanceMode),
                          })
                        }
                        options={[
                          {value: '__inherit__', label: t.roiInheritGlobal},
                          {value: 'auto', label: t.nightEnhanceAuto},
                          {value: 'on', label: t.nightEnhanceOn},
                          {value: 'off', label: t.nightEnhanceOff},
                        ]}
                      />
                    </label>
                  </>
                ) : (
                  <>
                    <label className="field" data-hint="jitterCoverage">
                      {t.roiMinChangedPixelsLabel}
                      <InputNumber
                        size="small"
                        aria-label={t.roiMinChangedPixelsLabel}
                        status={roiErrors.minChangedPixelPercent ? 'error' : undefined}
                        aria-invalid={!!roiErrors.minChangedPixelPercent}
                        aria-valuemin={1}
                        aria-valuemax={100}
                        formatter={(v, info) =>
                          info.userTyping || v == null || roiErrors.minChangedPixelPercent
                            ? info.input
                            : Number(v).toFixed(1)
                        }
                        step={0.1}
                        value={manual ?? (automatic == null ? null : Number(automatic.toFixed(1)))}
                        placeholder={t.roiAutomatic}
                        changeOnBlur={false}
                        onChange={(v) =>
                          updateRoiParams(r, {
                            minChangedPixelPercent: v === null ? undefined : Number(v),
                          })
                        }
                      />
                      <small className="subtle">
                        {automatic === undefined
                          ? featureFailures?.has(r.id)
                            ? t.roiFeaturesError
                            : t.roiFeaturesPending
                          : manual === undefined && counts
                            ? t.roiAutomatic +
                              ' · ' +
                              t.roiPeakShare(((100 * counts.features) / counts.pixels).toFixed(1))
                            : t.roiManual + ' · ' + t.roiAutoValue(automatic.toFixed(1))}
                      </small>
                      {roiErrors.minChangedPixelPercent && (
                        <small className="error">{roiErrors.minChangedPixelPercent}</small>
                      )}
                    </label>
                    <label className="field" data-hint="jitterWeight">
                      {t.roiNonFeatureWeight}
                      <InputNumber
                        size="small"
                        aria-label={t.roiNonFeatureWeight}
                        aria-invalid={!!roiErrors.nonFeatureWeight}
                        aria-valuemin={0}
                        aria-valuemax={1}
                        status={roiErrors.nonFeatureWeight ? 'error' : undefined}
                        step={0.01}
                        changeOnBlur={false}
                        value={r.params?.nonFeatureWeight ?? DEFAULT_JITTER_PARAMS.nonFeatureWeight}
                        onChange={(v) =>
                          updateRoiParams(r, {nonFeatureWeight: v === null ? undefined : Number(v)})
                        }
                      />
                      <small className="subtle">{t.roiFeatureWeight}</small>
                      {roiErrors.nonFeatureWeight && (
                        <small className="error">{roiErrors.nonFeatureWeight}</small>
                      )}
                    </label>
                    <label className="field" data-tip={t.tips.roiJitterThreshold}>
                      {t.roiJitterThreshLabel}
                      <InputNumber
                        size="small"
                        aria-label={t.roiJitterThreshLabel}
                        status={roiErrors.jitterThresholdPx ? 'error' : undefined}
                        min={0.1}
                        max={20}
                        step={0.1}
                        value={r.params?.jitterThresholdPx ?? null}
                        placeholder={String(DEFAULT_JITTER_PARAMS.jitterThresholdPx)}
                        onChange={(v) =>
                          updateRoiParams(r, {
                            jitterThresholdPx: v === null ? undefined : Number(v),
                          })
                        }
                      />
                      {roiErrors.jitterThresholdPx && (
                        <small className="error">{roiErrors.jitterThresholdPx}</small>
                      )}
                    </label>
                    <label className="field" data-tip={t.tips.roiImpactThreshold}>
                      {t.roiImpactThreshLabel}
                      <InputNumber
                        size="small"
                        aria-label={t.roiImpactThreshLabel}
                        status={roiErrors.impactThresholdPx ? 'error' : undefined}
                        min={0.3}
                        max={50}
                        step={0.1}
                        value={r.params?.impactThresholdPx ?? null}
                        placeholder={String(DEFAULT_JITTER_PARAMS.impactThresholdPx)}
                        onChange={(v) =>
                          updateRoiParams(r, {
                            impactThresholdPx: v === null ? undefined : Number(v),
                          })
                        }
                      />
                      {roiErrors.impactThresholdPx && (
                        <small className="error">{roiErrors.impactThresholdPx}</small>
                      )}
                    </label>
                    <label className="field" data-tip={t.tips.roiHaloMargin}>
                      {t.roiHaloMarginLabel}
                      <InputNumber
                        size="small"
                        aria-label={t.roiHaloMarginLabel}
                        status={roiErrors.haloMarginRatio ? 'error' : undefined}
                        min={0.15}
                        max={2}
                        step={0.05}
                        value={r.params?.haloMarginRatio ?? null}
                        placeholder={String(DEFAULT_JITTER_PARAMS.haloMarginRatio)}
                        onChange={(v) =>
                          updateRoiParams(r, {
                            haloMarginRatio: v === null ? undefined : Number(v),
                          })
                        }
                      />
                      {roiErrors.haloMarginRatio && (
                        <small className="error">{roiErrors.haloMarginRatio}</small>
                      )}
                    </label>
                    <div className="field roi-switch-field" data-tip={t.tips.roiOcclusionGuard}>
                      <span>{t.roiOcclusionGuardLabel}</span>
                      <Switch
                        size="small"
                        aria-label={t.roiOcclusionGuardLabel}
                        checked={r.params?.occlusionGuard ?? DEFAULT_JITTER_PARAMS.occlusionGuard}
                        onChange={(checked) => updateRoiParams(r, {occlusionGuard: checked})}
                      />
                    </div>
                  </>
                )}
              </div>
              {hasCustomRoiParams(r) && (
                <Button
                  size="small"
                  type="text"
                  data-tip={t.tips.roiResetParams}
                  onClick={() => change({...r, params: undefined})}
                >
                  {t.roiResetParams}
                </Button>
              )}
            </div>
          </details>
        </div>
      )}
      {regions.length > 0 && (
        <Button size="small" type="text" danger data-tip={t.tips.roiClear} onClick={clear}>
          {t.clearRegions}
        </Button>
      )}
    </section>
  );
}
