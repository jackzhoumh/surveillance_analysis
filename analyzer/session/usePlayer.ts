import {playbackClock} from './playback-clock';
import {picturePresented, playbackRequested, playbackStopped} from './foreground';
import {createWorker} from '../../base/assets';
import {useEffect, useRef, useState} from 'react';
import {clamp, lastAt} from '../../base/time';
import type {DecodeMode, Recording, RuntimeTransition} from '../../components/contracts/types';
import {logs} from '../../components/logging/store';

export interface Jump {
  id: string;
  time: number;
  play: boolean;
}

export function usePlayer(
  record: Recording | undefined,
  mode: DecodeMode,
  initialRate: number,
  pending?: {current: Jump | null},
  boundary?: {current: (over: number) => boolean},
) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const source = useRef(record);
  source.current = record;
  const worker = useRef<Worker | null>(null),
    owner = useRef('');
  const [timeStore] = useState(playbackClock),
    [shownStore] = useState(playbackClock),
    [rate, setRateState] = useState(initialRate);
  const [playing, setPlaying] = useState(false),
    [path, setPath] = useState(''),
    [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const clock = useRef({at: 0, stamp: 0, rate: initialRate, playing: false});
  const cursor = useRef(0);
  const refreshPeriod = useRef(1000 / 60);
  function reservePlayback() {
    const item = source.current;
    if (item?.info)
      playbackRequested(
        item.id + '/' + path + '/' + clock.current.rate,
        (item.info.fps || 10) * clock.current.rate,
        1000 / refreshPeriod.current,
      );
  }
  const channel = useRef({
    ready: false,
    busy: 0,
    inFlight: new Set<number>(),
    sequence: 0,
    latestSeek: 0,
    lastTarget: -Infinity,
  });
  const pendingSeekLog = useRef<{id: number; target: number; startedAt: number} | null>(null);

  function now() {
    const c = clock.current;
    return c.at + (c.playing ? ((performance.now() - c.stamp) / 1000) * c.rate : 0);
  }
  function anchor(t: number) {
    clock.current.at = t;
    clock.current.stamp = performance.now();
    cursor.current = t;
    timeStore.set(t);
  }
  function request(t: number, seek: boolean, cancel = seek) {
    const r = source.current,
      ch = channel.current;
    if (!r?.info || !worker.current || !ch.ready) return;
    const frames = r.times;
    const target = frames?.length
      ? frames[
          Math.max(
            0,
            lastAt(frames, t, (x) => x),
          )
        ]
      : Math.min(t, Math.max(0, r.info.duration - 1 / (r.info.fps || 25)));
    if (!seek && !cancel && (ch.inFlight.size >= 2 || target === ch.lastTarget)) return;
    if (seek || cancel) ch.inFlight.clear();
    const id = ++ch.sequence;
    ch.busy = id;
    ch.inFlight.add(id);
    ch.lastTarget = target;
    if (seek || cancel) {
      ch.latestSeek = id;
      pendingSeekLog.current = {id, target, startedAt: performance.now()};
    }
    worker.current.postMessage({type: 'position', time: target, seek, cancel, id});
  }
  function seek(t: number, force = true) {
    const end = source.current?.info?.duration ?? 0;
    const v = clamp(t, 0, end);
    playbackStopped();
    anchor(v);
    request(v, force, true);
  }
  function pause(silent = false) {
    const wasPlaying = clock.current.playing;
    const at = clamp(now(), 0, source.current?.info?.duration ?? 0);
    playbackStopped();
    clock.current.playing = false;
    setPlaying(false);
    anchor(at);
    if (wasPlaying && !silent) {
      logs().record({
        level: 'state',
        category: 'playback',
        event: 'playback.pause',
        messageZh: `暂停播放（${at.toFixed(2)} s）`,
        messageEn: `Playback paused (${at.toFixed(2)} s)`,
        fromState: 'playing',
        toState: 'paused',
        fileId: source.current?.id,
        meta: {timeSec: Math.round(at * 100) / 100, rate: clock.current.rate},
      });
    }
  }
  function toggle() {
    if (!channel.current.ready) return;
    if (clock.current.playing) {
      pause();
      return;
    }
    if (now() >= (source.current?.info?.duration ?? 0) - 0.0001) seek(0);
    clock.current.stamp = performance.now();
    clock.current.playing = true;
    reservePlayback();
    setPlaying(true);
    logs().record({
      level: 'action',
      category: 'playback',
      event: 'playback.play',
      messageZh: `开始播放（${clock.current.at.toFixed(2)} s · ${clock.current.rate}×）`,
      messageEn: `Started playback (${clock.current.at.toFixed(2)} s · ${clock.current.rate}x)`,
      fromState: 'paused',
      toState: 'playing',
      fileId: source.current?.id,
      meta: {timeSec: Math.round(clock.current.at * 100) / 100, rate: clock.current.rate},
    });
  }
  function setRate(v: number) {
    const prev = clock.current.rate;
    playbackStopped();
    anchor(now());
    clock.current.rate = v;
    if (clock.current.playing) reservePlayback();
    setRateState(v);
    if (prev !== v) {
      logs().record({
        level: 'action',
        category: 'playback',
        event: 'playback.rate',
        messageZh: `切换播放倍速：${prev}× → ${v}×`,
        messageEn: `Changed playback speed: ${prev}x -> ${v}x`,
        fromState: `${prev}×`,
        toState: `${v}×`,
        fileId: source.current?.id,
      });
    }
  }
  function step(direction: number, key = false, count = 1) {
    const r = source.current;
    if (!r?.info) return;
    const stride = Math.max(1, Math.round(count));
    const wasPlaying = clock.current.playing;
    if (wasPlaying) pause();
    const base = wasPlaying ? clock.current.at : cursor.current;
    const list = key ? r.keys?.map((k) => k.time) : r.times;
    if (!list?.length) {
      const dt = (direction * stride) / (r.info.fps || 10);
      seek(base + dt, direction < 0 || key);
      return;
    }
    const i = lastAt(list, base + (direction < 0 ? -1e-5 : 1e-5), (t) => t);
    const targetIndex = clamp(direction > 0 ? i + stride : i - (stride - 1), 0, list.length - 1);
    seek(list[targetIndex], direction < 0 || key);
  }

  useEffect(() => {
    playbackStopped();
    clock.current.playing = false;
    anchor(0);
    setPlaying(false);
    shownStore.set(0);
    setReady(false);
    setError('');
    setPath('');
    const ch = {
      ready: false,
      busy: 0,
      inFlight: new Set<number>(),
      sequence: 0,
      latestSeek: 0,
      lastTarget: -Infinity,
    };
    channel.current = ch;
    const c = canvas.current?.getContext('2d');
    if (c) {
      c.clearRect(0, 0, c.canvas.width, c.canvas.height);
      delete c.canvas.dataset.pts;
      delete c.canvas.dataset.serial;
    }
    if (!record?.info) return;
    const openStartedAt = performance.now();
    pendingSeekLog.current = null;
    const w = createWorker('playback', ['codec']);
    worker.current = w;
    owner.current = record.id;
    const failure = (message: string) => {
      w.terminate();
      if (worker.current === w) worker.current = null;
      setError(message);
      ch.busy = 0;
      ch.ready = false;
      setReady(false);
      pause(true);
      logs().record({
        level: 'error',
        category: 'playback',
        event: 'playback.error',
        messageZh: `播放解码失败：${record.relativePath || record.file.name} · ${message}`,
        messageEn: `Playback decode failed: ${record.relativePath || record.file.name} · ${message}`,
        durationMs: performance.now() - openStartedAt,
        fileId: record.id,
        meta: {fileName: record.file.name, mode, error: message},
      });
    };
    w.onerror = (e) => failure(e.message);
    w.onmessage = ({data: d}) => {
      if (worker.current !== w || source.current?.id !== record.id) {
        d.videoFrame?.close();
        d.bitmap?.close();
        return;
      }
      if (d.type === 'runtime_event') {
        if (Array.isArray(d.transitions)) {
          for (const t of d.transitions as RuntimeTransition[]) {
            logs().recordTransition({...t, fileId: record.id});
          }
        }
        return;
      }
      if (d.type === 'ready') {
        ch.ready = true;
        setReady(true);
        setPath(d.path);
        const openMs = d.openDurationMs ?? performance.now() - openStartedAt;
        logs().record({
          level: 'state',
          category: 'playback',
          event: 'playback.decoder_ready',
          messageZh: `播放解码器就绪：${record.relativePath || record.file.name}（${d.path}）`,
          messageEn: `Playback decoder ready: ${record.relativePath || record.file.name} (${d.path})`,
          durationMs: openMs,
          fromState: 'loading',
          toState: d.path,
          fileId: record.id,
          meta: {fileName: record.file.name, mode, path: d.path},
        });
        if (Array.isArray(d.transitions)) {
          for (const t of d.transitions as RuntimeTransition[]) {
            logs().recordTransition({...t, fileId: record.id});
          }
        }
        const jump = pending?.current;
        if (jump?.id === record.id) {
          pending!.current = null;
          anchor(jump.time);
          clock.current.playing = jump.play;
          setPlaying(jump.play);
        }
        request(now(), true);
      } else if (d.type === 'frame') {
        try {
          if (d.id >= ch.latestSeek && canvas.current) {
            const surface = canvas.current;
            const image: VideoFrame | ImageBitmap = d.videoFrame ?? d.bitmap;
            const width = d.videoFrame?.displayWidth ?? d.bitmap.width;
            const height = d.videoFrame?.displayHeight ?? d.bitmap.height;
            if (surface.width !== width) surface.width = width;
            if (surface.height !== height) surface.height = height;
            try {
              surface.getContext('2d')!.drawImage(image, 0, 0);
            } catch (err) {
              if (!d.videoFrame) throw err;
              w.postMessage({type: 'bitmapOnly'});
              request(d.time, true, true);
              return;
            }
            surface.dataset.pts = String(d.time);
            surface.dataset.queuePeak = String(d.queuePeak);
            surface.dataset.serial = String(Number(surface.dataset.serial ?? 0) + 1);
            if (clock.current.playing) {
              const fps = source.current?.info?.fps || 10;
              picturePresented(
                record.id + '/' + d.path + '/' + clock.current.rate,
                d.time,
                fps * clock.current.rate,
                1000 / refreshMs,
              );
            }
            shownStore.set(d.time);
            if (!clock.current.playing && ch.busy === d.id) cursor.current = d.time;
            setPath(d.path);
            if (pendingSeekLog.current && d.id >= pendingSeekLog.current.id) {
              const sk = pendingSeekLog.current;
              pendingSeekLog.current = null;
              logs().record({
                level: 'state',
                category: 'playback',
                event: 'playback.seek_frame',
                messageZh: `定位出帧完成：${d.time.toFixed(3)} s（${d.path}）`,
                messageEn: `Seek frame decoded: ${d.time.toFixed(3)} s (${d.path})`,
                durationMs: performance.now() - sk.startedAt,
                fileId: record.id,
                meta: {
                  targetSec: Math.round(sk.target * 1000) / 1000,
                  shownSec: Math.round(d.time * 1000) / 1000,
                  path: d.path,
                },
              });
            }
          }
        } finally {
          d.videoFrame?.close();
          d.bitmap?.close();
          ch.inFlight.delete(d.id);
          if (ch.busy === d.id) ch.busy = 0;
        }
      } else if (d.type === 'idle') {
        ch.inFlight.delete(d.id);
        if (ch.busy === d.id) ch.busy = 0;
      } else if (d.type === 'error') failure(d.message);
    };
    w.postMessage({type: 'open', file: record.file, info: record.info, keys: record.keys, mode});
    let lastRaf = 0,
      refreshMs = 1000 / 60;
    let frame = 0,
      lastUpdate = 0;
    const tick = (stamp: number) => {
      const gap = stamp - lastRaf;
      if (gap >= 4 && gap <= 25) refreshMs = 0.95 * refreshMs + 0.05 * gap;
      refreshPeriod.current = refreshMs;
      lastRaf = stamp;
      if (clock.current.playing) {
        const duration = source.current?.info?.duration ?? 0,
          t = Math.min(duration, now());
        cursor.current = t;
        if (stamp - lastUpdate >= 35) {
          timeStore.set(t);
          lastUpdate = stamp;
        }
        request(t, false);
        if (t >= duration) {
          const over = now() - duration;
          pause(true);
          const continued = boundary?.current(over);
          if (!continued) {
            logs().record({
              level: 'state',
              category: 'playback',
              event: 'playback.ended',
              messageZh: `播放到达末尾（${duration.toFixed(2)} s）`,
              messageEn: `Playback reached end (${duration.toFixed(2)} s)`,
              fromState: 'playing',
              toState: 'ended',
              fileId: source.current?.id,
            });
          }
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      playbackStopped();
      cancelAnimationFrame(frame);
      w.terminate();
      worker.current = null;
    };
  }, [record?.id, !!record?.info, mode]);
  useEffect(() => {
    if (record?.keys) worker.current?.postMessage({type: 'keys', keys: record.keys});
  }, [record?.keys]);

  return {
    canvas,
    timeStore,
    shownStore,
    get time() {
      return timeStore.getSnapshot();
    },
    get shown() {
      return shownStore.getSnapshot();
    },
    playing,
    rate,
    ready: ready && owner.current === record?.id,
    path,
    error,
    cursor: () => (clock.current.playing ? now() : cursor.current),
    seek,
    step,
    toggle,
    pause,
    setRate,
  };
}
