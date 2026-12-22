import {clamp, fileWallTime, lastAt} from '../../base/time.ts';
import type {Recording, MotionEvent} from '../../components/contracts/types';
export interface Clip {
  record: Recording;
  start: number;
  end: number;
  input: number;
}
export function cameraKey(name: string, path: string, id: string) {
  const stamp = name.match(/20\d{12}(?!\d)/);
  const prefix =
    stamp && fileWallTime(name) !== null
      ? name.slice(0, stamp.index).replace(/[\s_.-]+$/g, '')
      : '';
  const parents = path.split('/').slice(0, -1);
  return prefix || parents.join('/') || '单文件 · ' + name + ' · ' + id.slice(0, 6);
}
export function clipsFor(files: Recording[], camera: string | undefined) {
  const items = files
    .filter((f) => f.camera === camera && f.info && f.info.duration > 0 && !f.error)
    .sort(
      (a, b) =>
        (a.info!.wall ?? Infinity) - (b.info!.wall ?? Infinity) ||
        (a.relativePath ?? a.file.name).localeCompare(b.relativePath ?? b.file.name, 'zh-CN', {
          numeric: true,
        }) ||
        a.id.localeCompare(b.id),
    );
  const clips: Clip[] = [];
  let length = 0,
    covered = -Infinity;
  for (const record of items) {
    const {wall, duration} = record.info!,
      first = wall === null ? 0 : Math.max(0, (covered - wall) / 1000);
    if (wall !== null) covered = Math.max(covered, wall + duration * 1000);
    if (first >= duration - 1e-7) continue;
    clips.push({record, input: first, start: length, end: length + duration - first});
    length += duration - first;
  }
  return clips;
}
export function locate(clips: Clip[], time: number) {
  if (!clips.length) return null;
  const t = clamp(time, 0, clips.at(-1)!.end),
    clip =
      clips[
        Math.max(
          0,
          lastAt(clips, t, (v) => v.start),
        )
      ];
  return {clip, local: clip.input + t - clip.start};
}
export function atWall(clips: Clip[], ms: number) {
  for (const c of clips) {
    const wall = c.record.info!.wall;
    if (wall === null) continue;
    const t = (ms - wall) / 1000;
    if (t >= c.input && t < c.record.info!.duration) return c.start + t - c.input;
  }
  return null;
}
export function plotEvents(
  events: MotionEvent[],
  files: Recording[],
  clips: Clip[],
  camera?: string,
) {
  const byId = new Map(files.filter((r) => r.camera === camera).map((r) => [r.id, r]));
  const segments = new Map(clips.map((c) => [c.record.id, c]));
  return events.flatMap((e) => {
    const r = byId.get(e.fileId);
    if (!r?.info) return [];
    const c = segments.get(r.id);
    const pos = (t: number) =>
      c && t >= c.input
        ? c.start + t - c.input
        : r.info!.wall != null
          ? atWall(clips, r.info!.wall + t * 1000)
          : null;
    const start = pos(e.start),
      end = pos(e.end);
    return start === null || end === null ? [] : [{...e, start, end}];
  });
}
