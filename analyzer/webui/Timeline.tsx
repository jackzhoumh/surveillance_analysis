import type {Clip} from '../../media/playlist/groups';
import {useSetting} from '../common/useSetting';
import React, {memo, useSyncExternalStore, useMemo, useState, useLayoutEffect, useRef} from 'react';
import {intervalMarks} from '../../components/results/intervals';
import {Bar} from '@ant-design/plots';
import {Button, Segmented, Slider} from 'antd';
import type {MotionEvent, Recording} from '../../components/contracts/types';
import {REGION_COLORS} from '../../config/defaults';
import {clamp, clockTime, wallTime} from '../../base/time';
import {useI18n} from '../common/i18n';
import {Icon} from '../../ui/Icon';
import {logs} from '../../components/logging/store';

const RAILS = ['R1', 'R2', 'R3', 'R4', 'R5'];

const Intervals = memo(function Intervals({
  events,
  lo,
  hi,
  width,
  light,
}: {
  events: MotionEvent[];
  lo: number;
  hi: number;
  width: number;
  light?: boolean;
}) {
  const options = useMemo(
    () => ({
      data: intervalMarks(events, lo, hi, width),
      xField: 'roi',
      yField: 'range',
      colorField: 'roi',
      scale: {
        x: {domain: RAILS},
        y: {domain: [lo, hi], nice: false},
        color: {domain: RAILS, range: REGION_COLORS},
      },
      axis: false,
      legend: false,
      tooltip: false,
      animate: false,
      animation: false,
      padding: 0,
      margin: 0,
      inset: 0,
      autoFit: true,
      height: 80,
      theme: {type: light ? 'classic' : 'classicDark', view: {viewFill: 'transparent'}},
      style: {radius: 2},
      interaction: {tooltip: false},
    }),
    [events, lo, hi, width, light],
  );
  return options.data.length ? (
    <div className="chart-marks">
      <Bar {...(options as any)} />
    </div>
  ) : null;
});

const noClockSubscription = () => () => {};

export function Timeline({
  light = false,
  record,
  time: fixedTime,
  clock,
  events,
  onSeek,
  onEvent,
  duration,
  wallAt,
  clips,
  jumpStep = 1,
}: {
  record?: Recording;
  duration?: number;
  wallAt?: (t: number) => number | null;
  clips?: Clip[];
  light?: boolean;
  time: number;
  clock?: import('../session/playback-clock').ReadoutClock;
  events: MotionEvent[];
  onSeek: (t: number) => void;
  onEvent: (e: MotionEvent) => void;
  jumpStep?: number;
}) {
  const time = useSyncExternalStore(
    clock?.subscribe ?? noClockSubscription,
    clock?.getSnapshot ?? (() => fixedTime),
  );
  const {t} = useI18n();
  const axis = useRef<HTMLDivElement>(null),
    scrub = useRef<{startedAt: number; target: number; moved: boolean} | null>(null),
    [width, setWidth] = useState(900);
  useLayoutEffect(() => {
    const el = axis.current!;
    const o = new ResizeObserver(() => setWidth(el.clientWidth));
    o.observe(el);
    return () => o.disconnect();
  }, []);
  const [savedRange, setRange] = useSetting<[number, number]>('timeline.range', [0, 100]),
    [wall, setWall] = useSetting('timeline.wall', false);
  const range =
    savedRange.length === 2 &&
    savedRange.every((v) => Number.isFinite(v) && v >= 0 && v <= 100) &&
    savedRange[1] > savedRange[0]
      ? savedRange
      : [0, 100];
  const dur = duration || record?.info?.duration || 1,
    lo = (dur * range[0]) / 100,
    hi = (dur * range[1]) / 100;
  const visible = useMemo(
    () => (clips?.length ? events : events.filter((e) => e.fileId === record?.id)),
    [events, record?.id, clips],
  );
  const coord = (x: number, el: HTMLElement) => {
    const b = el.getBoundingClientRect();
    return clamp(lo + ((x - b.left) / b.width) * (hi - lo), lo, hi);
  };
  function zoom(f: number) {
    const w = clamp((range[1] - range[0]) * f, Math.min(100, 100 / dur), 100),
      c = clamp((time / dur) * 100, w / 2, 100 - w / 2);
    const next: [number, number] = [c - w / 2, c + w / 2];
    setRange(next);
    logs().record({
      level: 'action',
      category: 'playback',
      event: 'timeline.zoom',
      messageZh: `${f < 1 ? '放大' : '缩小'}时间轴范围（${next[0].toFixed(1)}%–${next[1].toFixed(1)}%）`,
      messageEn: `${f < 1 ? 'Zoomed in' : 'Zoomed out'} timeline (${next[0].toFixed(1)}%–${next[1].toFixed(1)}%)`,
      fileId: record?.id,
    });
  }
  const wallDisabled = clips?.length
    ? !clips.some((c) => c.record.info?.wall != null)
    : record?.info?.wall == null;
  return (
    <section className="timeline-card">
      <header className="card-head">
        <div>
          <Icon name="layers" size={15} />
          <h2>{t.timelineTitle}</h2>
          <span className="subtle">
            {t.eventsCount(visible.length)}
            {visible.some((e) => e.truncatedStart || e.truncatedEnd) ? t.includesTruncated : ''}
          </span>
        </div>
        <div data-tip={t.tips.timelineScale}>
          <Segmented
            aria-label={t.clockScaleAria}
            size="small"
            value={wall ? 'wall' : 'relative'}
            options={[
              {label: t.scaleRelative, value: 'relative'},
              {label: t.scaleWall, value: 'wall', disabled: wallDisabled},
            ]}
            onChange={(v) => {
              const nextWall = v === 'wall';
              setWall(nextWall);
              logs().record({
                level: 'action',
                category: 'playback',
                event: 'timeline.scale',
                messageZh: `切换时间轴刻度：${nextWall ? '录制墙上时间' : '相对播放时长'}`,
                messageEn: `Switched timeline scale: ${nextWall ? 'Wall-Clock' : 'Relative'}`,
                fromState: wall ? 'wall' : 'relative',
                toState: nextWall ? 'wall' : 'relative',
              });
            }}
          />
        </div>
      </header>
      <div className="timeline-content">
        <div className="rail-labels">
          {RAILS.map((r, i) => (
            <span key={r}>
              <i style={{background: REGION_COLORS[i]}} />
              {r}
            </span>
          ))}
        </div>
        <div className="timeline-axis" ref={axis}>
          <div className="ticks">
            {[0, 1, 2, 3, 4].map((i) => (
              <span
                key={i}
                className={i === 0 ? 'tick-start' : i === 4 ? 'tick-end' : 'tick-mid'}
                style={{left: i * 25 + '%'}}
              >
                {record?.info
                  ? wall
                    ? (wallAt
                        ? wallTime(wallAt(lo + ((hi - lo) * i) / 4), 0)
                        : wallTime(record.info.wall, lo + ((hi - lo) * i) / 4)
                      ).replace(/^.* /, '')
                    : clockTime(lo + ((hi - lo) * i) / 4, false)
                  : '—'}
              </span>
            ))}
          </div>
          <div
            className="tracks"
            role="slider"
            aria-label={t.timelineAria}
            aria-valuemin={0}
            aria-valuemax={dur}
            aria-valuenow={time}
            data-hint="clock"
            data-tip={t.tips.timelineTrack}
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                e.preventDefault();
                e.stopPropagation();
                const target = clamp(
                  time + (e.key === 'ArrowRight' ? jumpStep : -jumpStep),
                  0,
                  dur,
                );
                logs().record({
                  level: 'action',
                  category: 'playback',
                  event: 'timeline.key_seek',
                  messageZh: `时间轴方向键跳转至 ${target.toFixed(2)} s`,
                  messageEn: `Timeline arrow seek to ${target.toFixed(2)} s`,
                  fileId: record?.id,
                });
                onSeek(target);
              }
            }}
            onPointerDown={(e) => {
              if (!record?.info) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              const targetTime = coord(e.clientX, e.currentTarget),
                b = e.currentTarget.getBoundingClientRect();
              const row = clamp(Math.floor(((e.clientY - b.top) / b.height) * 5) + 1, 1, 5),
                hit = visible.find(
                  (x) =>
                    x.number === row &&
                    x.start <= targetTime &&
                    x.end + Math.max(0.01, (hi - lo) / b.width) >= targetTime,
                );
              if (hit) {
                scrub.current = null;
                onEvent(hit);
              } else {
                scrub.current = {startedAt: performance.now(), target: targetTime, moved: false};
                onSeek(targetTime);
              }
            }}
            onPointerMove={(e) => {
              if (e.buttons === 1 && e.currentTarget.hasPointerCapture(e.pointerId)) {
                const targetTime = coord(e.clientX, e.currentTarget);
                if (scrub.current) {
                  scrub.current.target = targetTime;
                  scrub.current.moved = true;
                }
                onSeek(targetTime);
              }
            }}
            onPointerUp={() => {
              if (!scrub.current) return;
              const s = scrub.current;
              scrub.current = null;
              logs().record({
                level: 'action',
                category: 'playback',
                event: s.moved ? 'timeline.scrub' : 'timeline.click_seek',
                messageZh: `${s.moved ? '拖拽时间轴定位至' : '点击时间轴跳转至'} ${s.target.toFixed(2)} s`,
                messageEn: `${s.moved ? 'Scrubbed' : 'Clicked'} timeline to ${s.target.toFixed(2)} s`,
                durationMs: s.moved ? performance.now() - s.startedAt : undefined,
                fileId: record?.id,
                meta: {targetSec: Math.round(s.target * 100) / 100},
              });
            }}
            onPointerCancel={() => {
              scrub.current = null;
            }}
          >
            {clips
              ?.filter((c) => c.start > 0 && c.start >= lo && c.start <= hi)
              .map((c) => (
                <i
                  key={c.record.id}
                  className="clip-boundary"
                  aria-label={
                    t.clipBoundaryPrefix + ' · ' + (c.record.relativePath || c.record.file.name)
                  }
                  data-tip={
                    t.clipBoundaryPrefix + ' · ' + (c.record.relativePath || c.record.file.name)
                  }
                  style={{left: (100 * (c.start - lo)) / (hi - lo) + '%'}}
                />
              ))}
            <Intervals light={light} events={visible} lo={lo} hi={hi} width={width} />
            <i
              className="playhead"
              style={{left: clamp(((time - lo) / (hi - lo)) * 100, 0, 100) + '%'}}
            />
          </div>
        </div>
      </div>
      <div className="zoom">
        <span>{t.timeRange}</span>
        <button
          className="icon-btn small"
          aria-label={t.zoomOutAria}
          data-tip={t.tips.timelineZoomOut}
          onClick={() => zoom(2)}
        >
          −
        </button>
        <div className="zoom-slider-wrap" data-tip={t.tips.timelineSlider}>
          <Slider
            range
            step={0.001}
            min={0}
            max={100}
            value={range}
            tooltip={{formatter: (v) => clockTime((dur * (v ?? 0)) / 100, false)}}
            onChange={(r) => {
              if (r[1] - r[0] > 0.0001) setRange(r as [number, number]);
            }}
            onChangeComplete={(r) => {
              if (r[1] - r[0] > 0.0001) {
                logs().record({
                  level: 'action',
                  category: 'playback',
                  event: 'timeline.range',
                  messageZh: `调整时间轴可见区间：${r[0].toFixed(1)}%–${r[1].toFixed(1)}%`,
                  messageEn: `Adjusted timeline range: ${r[0].toFixed(1)}%–${r[1].toFixed(1)}%`,
                  fileId: record?.id,
                });
              }
            }}
          />
        </div>
        <button
          className="icon-btn small"
          aria-label={t.zoomInAria}
          data-tip={t.tips.timelineZoomIn}
          onClick={() => zoom(0.5)}
        >
          +
        </button>
        <Button
          size="small"
          type="text"
          data-tip={t.tips.timelineReset}
          onClick={() => {
            setRange([0, 100]);
            setWall(false);
            logs().record({
              level: 'action',
              category: 'playback',
              event: 'timeline.reset',
              messageZh: '复位时间轴范围（0%–100%）与相对刻度',
              messageEn: 'Reset timeline range (0%–100%) and relative scale',
              fileId: record?.id,
            });
          }}
        >
          {t.resetTimeline}
        </Button>
      </div>
    </section>
  );
}
