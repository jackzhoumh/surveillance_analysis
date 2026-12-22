import React, {useId, useMemo, useState} from 'react';
import {Button, Checkbox, Input} from 'antd';
import {category} from '../../components/analysis/detection/adapters/categories';
import {COLORS} from '../../components/analysis/motion/target-colors';
import type {Region} from '../../components/contracts/types';
import {displayCategory, displayColor, useI18n} from '../common/i18n';
import {logs} from '../../components/logging/store';

const COMMON_TYPES = ['行人', '机动车', '非机动车', '动物'];
const SWATCHES: Record<(typeof COLORS)[number], string> = {
  黑: '#212125',
  白: '#fff',
  灰: '#888',
  红: '#e74845',
  橙: '#e48236',
  黄: '#f6d34c',
  绿: '#4db168',
  青: '#46bdbb',
  蓝: '#5678cf',
  紫: '#a164ba',
  粉: '#ed9dbd',
  棕: '#95623e',
};

export function RegionFilters({
  region,
  labels,
  change,
}: {
  region?: Region;
  labels: string[];
  change: (region: Region) => void;
}) {
  const {locale, t} = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState('');
  const detailsId = useId();
  const hintId = useId();
  const {groups, modelClasses, supported} = useMemo(() => {
    const validLabels = labels.filter(
      (label) => typeof label === 'string' && label.trim().length > 0,
    );
    const categories = new Set(validLabels.map(category));
    const groups = COMMON_TYPES.filter((label) => categories.has(label)).map((label) => ({
      value: 'group:' + label,
      label: displayCategory(label, locale),
    }));
    const modelClasses = [...new Set(validLabels)].map((label) => ({
      value: 'class:' + label,
      label,
    }));
    return {
      groups,
      modelClasses,
      supported: new Set([...groups, ...modelClasses].map((item) => item.value)),
    };
  }, [labels, locale]);
  const selectedTypes = region?.targetTypes ?? [];
  const unavailable = selectedTypes.filter((value) => !supported.has(value));
  const selectedClasses = selectedTypes.filter((value) => value.startsWith('class:')).length;
  const quickTypes =
    groups.length || expanded ? groups : modelClasses.slice(0, COMMON_TYPES.length);
  const search = query.trim().toLowerCase();
  const classes = expanded
    ? modelClasses.filter(({label}) => label.toLowerCase().includes(search))
    : [];

  function checkbox(field: 'targetTypes' | 'targetColors', value: string, label: React.ReactNode) {
    const selected = region?.[field] ?? [];
    return (
      <Checkbox
        key={value}
        value={value}
        checked={selected.includes(value)}
        disabled={!region}
        styles={region ? undefined : {label: {color: 'var(--dim)'}}}
        onChange={(e) => {
          if (!region) return;
          const next = e.target.checked
            ? [...selected, value]
            : selected.filter((item) => item !== value);
          change({
            ...region,
            [field]: next,
          });
          logs().record({
            level: 'action',
            category: 'roi',
            event: field === 'targetTypes' ? 'roi.filter.type' : 'roi.filter.color',
            messageZh: `${e.target.checked ? '勾选' : '取消'}区域 R${region.number} ${field === 'targetTypes' ? '目标类型' : '目标颜色'}：${value}`,
            messageEn: `${e.target.checked ? 'Selected' : 'Unselected'} region R${region.number} ${field === 'targetTypes' ? 'target type' : 'target color'}: ${value}`,
            roiId: region.id,
            meta: {field, value, checked: e.target.checked, count: next.length},
          });
        }}
      >
        {label}
      </Checkbox>
    );
  }

  return (
    <div className="region-filters">
      {!region && (
        <p id={hintId} className="muted">
          {t.selectRegionFirst}
        </p>
      )}
      <fieldset
        data-hint="roiTypes"
        disabled={!region}
        aria-describedby={region ? undefined : hintId}
      >
        <legend>{t.targetTypesLegend}</legend>
        <div className="region-options">
          {quickTypes.map(({value, label}) => checkbox('targetTypes', value, label))}
        </div>
        <Button
          type="link"
          size="small"
          disabled={!region}
          aria-expanded={expanded}
          aria-controls={expanded ? detailsId : undefined}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? t.collapseClasses : t.expandClasses}
          {selectedClasses > 0 && t.selectedClassesCount(selectedClasses)}
        </Button>
        {expanded && (
          <div id={detailsId} className="model-class-picker">
            <Input
              size="small"
              aria-label={t.searchClassesAria}
              placeholder={t.searchClassesAria}
              value={query}
              allowClear
              onChange={(e) => setQuery(e.target.value)}
            />
            <div className="region-options model-class-options">
              {classes.map(({value, label}) => checkbox('targetTypes', value, label))}
            </div>
            {!classes.length && <p className="muted">{t.noMatchingClasses}</p>}
          </div>
        )}
        {unavailable.length > 0 && (
          <div>
            <small>{t.unsupportedTypesNote}</small>
            <div className="region-options">
              {unavailable.map((value) => {
                const raw = value.replace(/^(group|class):/, '');
                return checkbox(
                  'targetTypes',
                  value,
                  value.startsWith('group:') ? displayCategory(raw, locale) : raw,
                );
              })}
            </div>
          </div>
        )}
      </fieldset>
      <fieldset
        data-hint="roiColors"
        disabled={!region}
        aria-describedby={region ? undefined : hintId}
      >
        <legend>{t.targetColorsLegend}</legend>
        <div className="region-options region-color-options">
          {COLORS.map((name) =>
            checkbox(
              'targetColors',
              name,
              <>
                <i
                  aria-hidden="true"
                  className="color-swatch"
                  style={{background: SWATCHES[name]}}
                />
                {displayColor(name, locale)}
              </>,
            ),
          )}
        </div>
      </fieldset>
      <Button
        size="small"
        data-hint="roi"
        data-tip={t.tips.roiClearFilters}
        disabled={!region || (!selectedTypes.length && !region.targetColors?.length)}
        onClick={() => {
          if (!region) return;
          change({...region, targetTypes: [], targetColors: []});
          logs().record({
            level: 'action',
            category: 'roi',
            event: 'roi.filter.clear',
            messageZh: `清除区域 R${region.number}（${region.name}）筛选条件`,
            messageEn: `Cleared filters for region R${region.number} (${region.name})`,
            roiId: region.id,
          });
        }}
      >
        {t.clearRegionConditions}
      </Button>
    </div>
  );
}
