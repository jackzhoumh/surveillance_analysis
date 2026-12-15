import {DisplayTargets} from '../../components/results/display-targets';
import React, {
  useEffect,
  useLayoutEffect,
  useMemo,
  useSyncExternalStore,
  useRef,
  useState,
} from 'react';
import {Button, Input, InputNumber, Select} from 'antd';
import type {MotionEvent, Recording, Rect, Region} from '../../components/contracts/types';
import type {StepMode} from '../../components/settings/preferences';
import {DEFAULT_JITTER_PARAMS, RATES} from '../../config/defaults';
import {haloRectNormalized} from '../../components/analysis/motion/jitter';
import {clockTime, clamp, parseTime} from '../../base/time';
import {displayColor, useI18n} from '../common/i18n';
import {Icon} from '../../ui/Icon';
import {RegionBox} from './Regions';
import type {useGroupPlayer} from '../session/useGroupPlayer';
import {logs} from '../../components/logging/store';

type Player = ReturnType<typeof useGroupPlayer>;

const noClockSubscription = () => () => {};
function ClockReadout({clock}: {clock: Player['timelineClock']}) {
  const time = useSyncExternalStore(clock.subscribe, clock.getSnapshot);
  return <b>{clockTime(time)}</b>;
}

function formatStepSec(v: number): string {
  return String(Number(v.toFixed(2)));
}

export function VideoDeck({
  record,
  player: p,
  regions,
  reviewing,
  selected,
  select,
  change,
  draw,
  finish,
  open,
  openFolder,
  events,
  overlay,
  setOverlay,
  resetView,
  stepMode,
  setStepMode,
  jumpStep,
  setJumpStep,
  onFrameStep,
  sound,
  setSound,
  deckRef,
}: {
  record?: Recording;
  player: Player;
  regions: Region[];
  reviewing: boolean;
  selected: string;
  select: (id: string) => void;
  change: (r: Region, dragging?: boolean) => void;
  draw: boolean;
  finish: (r: Rect, durationMs?: number) => void;
  open: () => void;
  openFolder: () => void;
  events: MotionEvent[];
  overlay: boolean;
  setOverlay: (v: boolean) => void;
  resetView: () => void;
  stepMode: StepMode;
  setStepMode: (m: StepMode) => void;
  jumpStep: number;
  setJumpStep: (s: number) => void;
  onFrameStep: (dir: -1 | 1) => void;
  sound: boolean;
  setSound: (v: boolean | ((o: boolean) => boolean)) => void;
  deckRef: React.RefObject<HTMLElement | null>;
}) {
  const {locale, t} = useI18n();
  // Result filters, the detection snapshot and the editable ROI selection are independent.
  const visibleRegions = reviewing ? regions.filter(r => r.enabled && r.id === selected) : regions;
  const reviewId = reviewing ? visibleRegions[0]?.id ?? '' : undefined;
  const followPresentation = sound || (overlay && reviewId !== '' && events.length > 0);
  const shown = useSyncExternalStore(
    followPresentation ? p.shownStore.subscribe : noClockSubscription,
    followPresentation ? p.shownStore.getSnapshot : () => 0,
  );
  const host = useRef<HTMLDivElement>(null),
    picture = useRef<HTMLDivElement>(null);
  const [dims, setDims] = useState({w: 0, h: 0}),
    [rect, setRect] = useState<Rect | null>(null),
    start = useRef<{x: number; y: number; at: number} | null>(null);
  const [input, setInput] = useState(''),
    [jumpError, setJumpError] = useState(''),
    [soundError, setSoundError] = useState(false);
  const audio = useRef<HTMLAudioElement>(null),
    info = record?.info;

  useLayoutEffect(() => {
    if (!host.current) return;
    const el = host.current;
    const resize = () => {
      const w = el.clientWidth,
        h = el.clientHeight,
        aspect = info ? info.width / info.height : 16 / 9;
      if (w <= 0 || h <= 0) return;
      const width = Math.min(w, h * aspect);
      setDims({w: width, h: width / aspect});
    };
    resize();
    const obs = new ResizeObserver(resize);
    obs.observe(el);
    return () => obs.disconnect();
  }, [info?.width, info?.height]);

  useEffect(() => {
    setSoundError(false);
    setRect(null);
    setJumpError('');
    start.current = null;
    if (info?.kind !== 2 || !record || !audio.current) return;
    const el = audio.current,
      url = URL.createObjectURL(record.file);
    el.src = url;
    return () => {
      el.pause();
      el.removeAttribute('src');
      el.load();
      URL.revokeObjectURL(url);
    };
  }, [record?.id, info?.kind]);

  useEffect(() => {
    const el = audio.current;
    if (!el) return;
    if (!p.playing || !sound || p.rate > 2 || info?.kind !== 2) {
      el.pause();
      return;
    }
    el.playbackRate = p.rate;
    if (Math.abs(el.currentTime - p.localTime) > 0.25) el.currentTime = p.localTime;
    void el.play().catch(() => setSoundError(true));
  }, [p.playing, sound, p.rate, shown, record?.id, Math.floor(p.localTime)]);

  const point = (e: React.PointerEvent) => {
    const r = picture.current!.getBoundingClientRect();
    return {
      x: clamp((e.clientX - r.left) / r.width, 0, 1),
      y: clamp((e.clientY - r.top) / r.height, 0, 1),
    };
  };
  const box = (a: {x: number; y: number}, b: {x: number; y: number}): Rect => ({
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x),
    h: Math.abs(a.y - b.y),
  });

  function jump() {
    const raw = input.trim();
    let target = parseTime(raw);
    if (/^\d{4}-/.test(raw)) {
      const stamp = Date.parse(raw.replace(' ', 'T') + 'Z');
      target = Number.isFinite(stamp) ? p.fromWall(stamp) : null;
    }
    if (target === null || !info || target > p.duration || target < 0) {
      setJumpError(t.jumpErrRange);
      return;
    }
    setJumpError('');
    logs().record({
      level: 'action',
      category: 'playback',
      event: 'playback.jump_input',
      messageZh: `输入时刻跳转至 ${target.toFixed(2)} s（输入：${raw}）`,
      messageEn: `Jumped to ${target.toFixed(2)} s via timestamp input (${raw})`,
      fileId: record?.id,
      meta: {targetSec: Math.round(target * 100) / 100, input: raw},
    });
    p.seek(target);
    setInput('');
  }

  const tolerance = Math.max(0.000002, info?.timeBase ?? 0);
  const targetIndex = useMemo(
    () => overlay && reviewId !== '' ? new DisplayTargets(events, record?.id, reviewId) : undefined,
    [events, record?.id, overlay, reviewId],
  );
  const hits = targetIndex?.at(shown, tolerance) ?? [];
  const audioAvailable = !!info?.audio && info.kind === 2 && !soundError;
  const rateIdx = Math.max(0, RATES.indexOf(p.rate));
  const stepText = formatStepSec(jumpStep);

  return (
    <section ref={deckRef} className="video-card">
      <header className="card-head">
        <div>
          <Icon name="video" size={15} />
          <h2>{record?.file.name ?? t.previewTitle}</h2>
        </div>
        <div className="subtle">
          <span className={'lamp ' + (p.ready ? 'on' : '')} />
          {p.error
            ? t.statusDecodeErr
            : p.ready
              ? p.playing
                ? t.statusPlaying
                : t.statusReady
              : record
                ? t.statusLoading
                : t.statusWaiting}
        </div>
      </header>
      <div
        ref={host}
        tabIndex={-1}
        className={'screen ' + (draw ? 'drawing' : '')}
        onPointerDown={(e) => {
          if (
            !(e.target as HTMLElement).closest(
              'button,input,select,a,[role="combobox"],[role="slider"]',
            )
          ) {
            host.current?.focus({preventScroll: true});
          }
        }}
      >
        {!record && (
          <div className="empty-view">
            <div className="aperture">
              <Icon name="scan" size={40} />
            </div>
            <h2>{t.emptyTitle}</h2>
            <p>{t.emptySubtitle}</p>
            <div className="import-actions">
              <Button
                type="primary"
                icon={<Icon name="open" size={15} />}
                data-hint="files"
                data-tip={t.tips.importFiles}
                onClick={open}
              >
                {t.importBtn}
              </Button>
              <Button
                icon={<Icon name="folder" size={15} />}
                data-hint="files"
                data-tip={t.tips.importFolder}
                onClick={openFolder}
              >
                {t.folderBtn}
              </Button>
            </div>
            <small>MPEG-PS · MP4 / MOV · MPEG-TS</small>
          </div>
        )}
        {record && !info && (
          <div className="screen-message" role="status">
            {record.error ?? t.probingFormat}
          </div>
        )}
        {p.error && (
          <div className="screen-message" role="alert">
            {p.error}
          </div>
        )}
        <div
          ref={picture}
          className="picture"
          style={{width: dims.w, height: dims.h, visibility: info ? 'visible' : 'hidden'}}
          onPointerDown={(e) => {
            if (!draw) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            const pt = point(e);
            start.current = {...pt, at: performance.now()};
            setRect(box(pt, pt));
          }}
          onPointerMove={(e) => {
            if (draw && start.current) setRect(box(start.current, point(e)));
          }}
          onPointerUp={(e) => {
            if (!start.current) return;
            const r = box(start.current, point(e));
            const drawMs = performance.now() - start.current.at;
            start.current = null;
            setRect(null);
            if (r.w >= 0.005 && r.h >= 0.005) finish(r, drawMs);
          }}
          onPointerCancel={() => {
            start.current = null;
            setRect(null);
          }}
        >
          <canvas aria-label={t.videoCanvasAria} ref={p.canvas} />
          {visibleRegions
            .filter(
              (r) =>
                r.id === selected &&
                r.params?.detectionMode === 'micro_jitter' &&
                r.params?.occlusionGuard !== false,
            )
            .map((r) => {
              const halo = haloRectNormalized(
                r,
                r.params?.haloMarginRatio ?? DEFAULT_JITTER_PARAMS.haloMarginRatio,
              );
              return (
                <div
                  key={'halo-' + r.id}
                  className="roi-halo-box"
                  aria-hidden="true"
                  style={{
                    left: halo.x * 100 + '%',
                    top: halo.y * 100 + '%',
                    width: halo.w * 100 + '%',
                    height: halo.h * 100 + '%',
                  }}
                />
              );
            })}
          {visibleRegions.map((r) => (
            <RegionBox
              key={r.id}
              r={r}
              selected={selected === r.id}
              select={() => select(r.id)}
              change={change}
            />
          ))}
          {rect && (
            <div
              className="new-box"
              style={{
                left: rect.x * 100 + '%',
                top: rect.y * 100 + '%',
                width: rect.w * 100 + '%',
                height: rect.h * 100 + '%',
              }}
            />
          )}
          {hits.map((hit, i) => (
            <div
              key={i}
              className="target-box"
              style={{
                left: hit.x * 100 + '%',
                top: hit.y * 100 + '%',
                width: hit.w * 100 + '%',
                height: hit.h * 100 + '%',
              }}
            >
              <span>
                {hit.source === 'pixel-impact'
                  ? t.sourcePixelImpact
                  : hit.source === 'pixel-jitter'
                    ? t.sourcePixelJitter
                    : hit.label}{' '}
                {Math.round(100 * hit.confidence)}%{' '}
                {hit.source === 'night-light-motion'
                  ? t.sourceNightVehicle
                  : hit.source === 'pixel-impact' || hit.source === 'pixel-jitter'
                    ? ''
                    : hit.colors?.map((c) => displayColor(c.name, locale)).join('·') ||
                      t.colorUnknown}
              </span>
            </div>
          ))}
        </div>
        {draw && <span className="draw-note">{t.drawHint}</span>}
      </div>
      <div className="transport">
        <div className="transport-line">
          <button
            className="icon-btn skip"
            aria-label={t.skipBackAria(stepText)}
            data-tip={t.tips.skipBack(stepText)}
            disabled={!p.ready}
            onClick={() => {
              logs().record({
                level: 'action',
                category: 'playback',
                event: 'playback.skip',
                messageZh: `快退 ${stepText}s`,
                messageEn: `Skipped back ${stepText}s`,
                fileId: record?.id,
              });
              p.seek(p.time - jumpStep);
            }}
          >
            −{stepText}s
          </button>
          <button
            aria-label={t.prevKeyAria}
            data-tip={t.tips.prevKey}
            disabled={!p.ready}
            onClick={() => p.step(-1, true)}
            className="icon-btn"
          >
            <Icon name="back" size={16} />
          </button>
          <button
            aria-label={t.prevFrameAria}
            data-tip={t.tips.prevFrame}
            disabled={!p.ready}
            onClick={() => onFrameStep(-1)}
            className="icon-btn"
          >
            <Icon name="prev" size={16} />
          </button>
          <button
            className="play-btn"
            data-hint="player"
            data-tip={t.tips.playBtn}
            aria-label={p.playing ? t.pauseAria : t.playAria}
            disabled={!p.ready}
            onClick={p.toggle}
          >
            <Icon name={p.playing ? 'pause' : 'play'} size={15} />
          </button>
          <button
            aria-label={t.nextFrameAria}
            data-tip={t.tips.nextFrame}
            disabled={!p.ready}
            onClick={() => onFrameStep(1)}
            className="icon-btn"
          >
            <Icon name="next" size={16} />
          </button>
          <button
            aria-label={t.nextKeyAria}
            data-tip={t.tips.nextKey}
            disabled={!p.ready}
            onClick={() => p.step(1, true)}
            className="icon-btn"
          >
            <Icon name="forward" size={16} />
          </button>
          <button
            className="icon-btn skip"
            aria-label={t.skipFwdAria(stepText)}
            data-tip={t.tips.skipFwd(stepText)}
            disabled={!p.ready}
            onClick={() => {
              logs().record({
                level: 'action',
                category: 'playback',
                event: 'playback.skip',
                messageZh: `快进 ${stepText}s`,
                messageEn: `Skipped forward ${stepText}s`,
                fileId: record?.id,
              });
              p.seek(p.time + jumpStep);
            }}
          >
            +{stepText}s
          </button>
          <span className="counter">
            <ClockReadout clock={p.timelineClock} />
            <em> / {clockTime(p.duration, false)}</em>
          </span>
        </div>
        <div className="transport-line transport-right">
          <div className="rate-group">
            <button
              className="icon-btn small"
              aria-label={t.slowerAria}
              data-tip={t.tips.rateDown}
              disabled={rateIdx <= 0}
              onClick={() => p.setRate(RATES[Math.max(0, rateIdx - 1)])}
            >
              −
            </button>
            <div data-tip={t.tips.rateSelect}>
              <Select
                size="small"
                aria-label={t.rateAria}
                popupMatchSelectWidth={86}
                value={p.rate}
                onChange={p.setRate}
                options={RATES.map((value) => ({value, label: value + '×'}))}
              />
            </div>
            <button
              className="icon-btn small"
              aria-label={t.fasterAria}
              data-tip={t.tips.rateUp}
              disabled={rateIdx >= RATES.length - 1}
              onClick={() => p.setRate(RATES[Math.min(RATES.length - 1, rateIdx + 1)])}
            >
              +
            </button>
          </div>
          <button
            className="text-btn"
            data-tip={t.tips.resetPlayback}
            onClick={() => {
              resetView();
              setSound(false);
            }}
          >
            {t.resetPlayback}
          </button>
          <button
            className="icon-btn"
            aria-label={sound ? t.audioOffAria : t.audioOnAria}
            data-tip={t.tips.audioToggle}
            disabled={!audioAvailable}
            onClick={() =>
              setSound((v) => {
                logs().record({
                  level: 'action',
                  category: 'playback',
                  event: 'playback.audio',
                  messageZh: !v ? '开启回放音轨' : '静音回放音轨',
                  messageEn: !v ? 'Enabled playback audio' : 'Muted playback audio',
                  fileId: record?.id,
                });
                return !v;
              })
            }
          >
            <Icon name={sound && p.rate <= 2 ? 'speaker' : 'audio'} size={16} />
          </button>
          <button
            className="icon-btn"
            aria-label={t.fullscreenAria}
            data-tip={t.tips.fullscreen}
            onClick={() => {
              const enter = !document.fullscreenElement;
              logs().record({
                level: 'action',
                category: 'playback',
                event: 'playback.fullscreen',
                messageZh: enter ? '进入画布全屏' : '退出画布全屏',
                messageEn: enter ? 'Entered canvas fullscreen' : 'Exited canvas fullscreen',
              });
              if (document.fullscreenElement) void document.exitFullscreen();
              else void deckRef.current?.requestFullscreen();
            }}
          >
            <Icon name="full" size={16} />
          </button>
        </div>
      </div>
      <div className="seek-row">
        <span className="decoder-badge" data-tip={t.tips.decoderPath}>
          {info ? p.path || t.decoderPreparing : t.decoderReadyWait}
        </span>
        <div className="seek-tools">
          <div className="step-controls">
            <div data-tip={t.tips.stepMode}>
              <Select
                size="small"
                aria-label={t.stepModeAria}
                popupMatchSelectWidth={124}
                value={stepMode}
                onChange={setStepMode}
                options={[
                  {value: 'unscaled', label: t.stepUnscaled},
                  {value: 'scaled', label: t.stepScaled},
                  {value: 'fixed', label: t.stepFixed},
                ]}
              />
            </div>
            <div className="jump-step-input" data-tip={t.tips.jumpStepInput}>
              <InputNumber
                size="small"
                aria-label={t.jumpStepShortAria}
                min={0.1}
                max={3600}
                step={0.5}
                value={jumpStep}
                onChange={(v) => {
                  if (v !== null && Number.isFinite(v) && v >= 0.1 && v <= 3600)
                    setJumpStep(Number(v));
                }}
              />
              <span>s</span>
            </div>
          </div>
          <button
            className={'text-btn ' + (overlay ? 'active' : '')}
            aria-pressed={overlay}
            data-tip={t.tips.overlayToggle}
            onClick={() => {
              const next = !overlay;
              setOverlay(next);
              logs().record({
                level: 'action',
                category: 'playback',
                event: 'playback.overlay',
                messageZh: next ? '开启识别框叠加显示' : '关闭识别框叠加显示',
                messageEn: next
                  ? 'Enabled detection box overlay'
                  : 'Disabled detection box overlay',
                fromState: String(overlay),
                toState: String(next),
              });
            }}
          >
            {t.overlayLabel(overlay)}
          </button>
          <div className="jump-group">
            <Input
              size="small"
              aria-label={t.jumpInputAria}
              data-tip={t.tips.jumpInput}
              placeholder="HH:MM:SS.mmm"
              disabled={!info}
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                if (jumpError) setJumpError('');
              }}
              onPressEnter={jump}
            />
            <button className="text-btn" disabled={!info} data-tip={t.tips.jumpBtn} onClick={jump}>
              {t.jumpBtn}
            </button>
          </div>
        </div>
        {jumpError && (
          <span className="jump-error" role="alert">
            {jumpError}
          </span>
        )}
      </div>
      <audio ref={audio} onError={() => setSoundError(true)} />
    </section>
  );
}
