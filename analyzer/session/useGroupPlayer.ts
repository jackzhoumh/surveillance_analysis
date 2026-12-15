import {useSetting} from '../common/useSetting';
import {RATES} from '../../config/defaults';
import {useEffect, useMemo, useRef} from 'react';
import {clamp, lastAt} from '../../base/time';
import {atWall, clipsFor, locate} from '../../media/playlist/groups';
import type {useFiles} from './useFiles';
import {usePlayer, type Jump} from './usePlayer';
import type {DecodeMode, Recording} from '../../components/contracts/types';
import {logs} from '../../components/logging/store';

export function useGroupPlayer(
  data: ReturnType<typeof useFiles>,
  mode: DecodeMode,
  rate: number,
  joined: boolean,
) {
  const r = data.record,
    pending = useRef<Jump | null>(null);
  const clips = useMemo(
    () => (joined ? clipsFor(data.files, r?.camera) : []),
    [data.files, r?.camera, joined],
  );
  const index = clips.findIndex((c) => c.record.id === r?.id),
    c = clips[index];
  const boundary = useRef<(over: number) => boolean>(() => false);
  const [savedRate, saveRate] = useSetting('play.rate', rate);
  const raw = usePlayer(r, mode, RATES.includes(savedRate) ? savedRate : rate, pending, boundary);
  const waiting = useRef<string | null>(null);
  const duration = c ? clips.at(-1)!.end : (r?.info?.duration ?? 0);

  function local(record: Recording, t: number, play = raw.playing || !!pending.current?.play) {
    waiting.current = null;
    pending.current = {id: record.id, time: t, play};
    if (record.id === r?.id && raw.ready) {
      pending.current = null;
      if (!play) raw.pause();
      raw.seek(t);
    } else data.setActive(record.id);
  }
  function seek(t: number, play = raw.playing || !!pending.current?.play) {
    const hit = joined && locate(clips, t);
    if (hit) local(hit.clip.record, hit.local, play);
    else if (r) local(r, t, play);
  }
  boundary.current = (over) => {
    if (!c) return false;
    if (index + 1 >= clips.length) {
      if (data.files.some((f) => f.camera === r?.camera && !f.error && !f.keys))
        waiting.current = c.record.id;
      return false;
    }
    const hit = locate(clips, c.end + Math.max(0, over))!;
    logs().record({
      level: 'state',
      category: 'playback',
      event: 'playback.clip_switch',
      messageZh: `拼接播放自动切至下一片段：${hit.clip.record.relativePath || hit.clip.record.file.name}`,
      messageEn: `Stitched playback advanced to next clip: ${hit.clip.record.relativePath || hit.clip.record.file.name}`,
      fromState: c.record.file.name,
      toState: hit.clip.record.file.name,
      fileId: hit.clip.record.id,
    });
    local(hit.clip.record, hit.local, true);
    return true;
  };
  useEffect(() => {
    if (!joined || !r?.info) {
      waiting.current = null;
      return;
    }
    if (waiting.current === r.id && index >= 0 && index + 1 < clips.length) {
      const n = clips[index + 1];
      local(n.record, n.input, true);
      return;
    }
    if (!raw.ready || pending.current || !clips.length) return;
    if (!c) {
      const hit = r.info.wall == null ? null : atWall(clips, r.info.wall);
      const h = locate(clips, hit ?? 0)!;
      local(h.clip.record, h.local, false);
    } else if (raw.time < c.input - 1e-6) raw.seek(c.input);
  }, [r?.id, c?.input, raw.ready, clips, joined]);

  function step(direction: number, key = false, count = 1) {
    const stride = Math.max(1, Math.round(count));
    logs().record({
      level: 'action',
      category: 'playback',
      event: key ? 'playback.step_keyframe' : 'playback.step_frame',
      messageZh: `${direction > 0 ? '前进' : '后退'} ${stride} ${key ? '个关键帧' : '帧'}`,
      messageEn: `Stepped ${direction > 0 ? 'forward' : 'backward'} ${stride} ${key ? 'keyframe(s)' : 'frame(s)'}`,
      fileId: r?.id,
      meta: {direction, key, stride},
    });
    if (!c) {
      raw.step(direction, key, stride);
      return;
    }
    const list = key ? r?.keys?.map((k) => k.time) : r?.times;
    const base = raw.cursor();
    if (!list?.length) {
      raw.pause();
      seek(c.start + base - c.input + (direction * stride) / (r?.info?.fps || 10), false);
      return;
    }
    let firstValid = 0;
    while (firstValid < list.length && list[firstValid] < c.input - 1e-7) firstValid++;
    const i = lastAt(list, base + (direction < 0 ? -1e-5 : 1e-5), (t) => t);
    const targetIdx = direction > 0 ? i + stride : i - (stride - 1);
    if (targetIdx >= firstValid && targetIdx < list.length) {
      raw.step(direction, key, stride);
      return;
    }
    raw.pause();
    let remaining = direction > 0 ? targetIdx - (list.length - 1) : firstValid - targetIdx;
    let lastReachable: {record: Recording; at: number} | null = null;
    for (let j = index + direction; j >= 0 && j < clips.length; j += direction) {
      const next = clips[j],
        steps = key ? next.record.keys?.map((k) => k.time) : next.record.times;
      if (!steps?.length) {
        if (!key) {
          local(next.record, next.input, false);
          return;
        }
        continue;
      }
      let startValid = 0;
      while (startValid < steps.length && steps[startValid] < next.input - 1e-7) startValid++;
      const avail = steps.length - startValid;
      if (avail <= 0) continue;
      if (remaining <= avail) {
        const at =
          direction > 0 ? steps[startValid + remaining - 1] : steps[steps.length - remaining];
        local(next.record, at, false);
        return;
      }
      remaining -= avail;
      lastReachable = {
        record: next.record,
        at: direction > 0 ? steps[steps.length - 1] : steps[startValid],
      };
    }
    if (lastReachable) local(lastReachable.record, lastReachable.at, false);
    else if (list.length && firstValid < list.length)
      raw.seek(direction > 0 ? list[list.length - 1] : list[firstValid]);
  }

  const timelineClock = useMemo(
    () => ({
      subscribe: raw.timeStore.subscribe,
      getSnapshot: () =>
        c
          ? clamp(c.start + raw.timeStore.getSnapshot() - c.input, 0, duration)
          : raw.timeStore.getSnapshot(),
    }),
    [raw.timeStore, c, duration],
  );
  return {
    ...raw,
    seek,
    step,
    local,
    clips,
    duration,
    setRate: (v: number) => {
      raw.setRate(v);
      saveRate(v);
    },
    pause: () => {
      waiting.current = null;
      raw.pause();
    },
    timelineClock,
    get localTime() {
      return raw.time;
    },
    get shown() {
      return raw.shown;
    },
    get time() {
      return timelineClock.getSnapshot();
    },
    toggle: () => {
      waiting.current = null;
      if (c && index === clips.length - 1 && raw.time >= r!.info!.duration - 1e-4 && index > 0) {
        local(clips[0].record, clips[0].input, true);
      } else raw.toggle();
    },
    wallAt: (t: number) => {
      const hit = joined && locate(clips, t);
      const w = hit ? hit.clip.record.info!.wall : r?.info?.wall;
      return w == null ? null : w + (hit ? hit.local : t) * 1000;
    },
    fromWall: (t: number) =>
      joined && clips.length
        ? atWall(clips, t)
        : r?.info?.wall != null
          ? (t - r.info.wall) / 1000
          : null,
  };
}
