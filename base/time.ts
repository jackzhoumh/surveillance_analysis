export function clockTime(seconds: number, fraction = true): string {
  const ms = Math.max(0, Math.round(seconds * 1000)) || 0;
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    pad(Math.floor(ms / 3600000)) +
    ':' +
    pad(Math.floor(ms / 60000) % 60) +
    ':' +
    pad(Math.floor(ms / 1000) % 60) +
    (fraction ? '.' + String(ms % 1000).padStart(3, '0') : '')
  );
}
export function parseTime(text: string): number | null {
  if (!/^(?:\d+:){0,2}\d+(?:\.\d{1,6})?$/.test(text.trim())) return null;
  const pieces = text.trim().split(':').map(Number);
  if (pieces.slice(1).some((v) => v >= 60)) return null;
  return pieces.reduce((t, v) => t * 60 + v, 0);
}
// UTC arithmetic preserves the camera's civil time without assigning a timezone.
export function fileWallTime(name: string): number | null {
  const m = name.match(/(?:^|\D)(20\d{2})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(?!\d)/);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  const t = Date.UTC(y, mo - 1, d, h, mi, s);
  return wallTime(t, 0).replace(/\D/g, '').slice(0, 14) === m.slice(1).join('') ? t : null;
}
export function wallTime(base: number | null, offset: number): string {
  return base === null
    ? '未知'
    : new Date(base + Math.round(offset * 1000)).toISOString().replace('T', ' ').slice(0, 23);
}
export function bytes(n: number): string {
  if (n < 1024) return n + ' B';
  const power = Math.min(3, Math.floor(Math.log(n) / Math.log(1024)));
  return (n / 1024 ** power).toFixed(power === 3 ? 2 : 1) + ' ' + ['B', 'KiB', 'MiB', 'GiB'][power];
}
export function lastAt<T>(items: ArrayLike<T>, target: number, time: (item: T) => number): number {
  let lo = 0,
    hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (time(items[mid]) <= target + 1e-7) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}
export const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
