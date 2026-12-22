/** Canonical document serialization is shared by publishing and local password changes. */
import {sha512} from '@noble/hashes/sha2.js';
import {hex} from './envelope.ts';
export const SHELLS = ['full', 'feishu', 'kdocs'] as const;
export type Shell = (typeof SHELLS)[number];
export type Host = {head: string; print: string};
export const MASK = 'v4:::';
export const DOCTYPE = '<!doctype html>';
const root = '<html lang="zh-CN"><head>',
  charset = '<meta charset="utf-8">';
const kdocs = '<!-- [sanitized: meta CSP removed] -->';
const boundary = '</head><body>';
const packetTag = '<script type="application/json" id="sealed-release">';
const meta = (value: string) => '<meta name="release-sha512" content="' + value + '">';
export function policy(hash: string, watchHash: string) {
  return (
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'sha256-' +
    hash +
    "' 'sha256-" +
    watchHash +
    "' blob: 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; media-src blob: data:; worker-src blob:; connect-src blob: data: https: http:; base-uri 'none'; object-src 'none'\">"
  );
}
export async function digest512(text: string | ArrayBuffer) {
  const data = typeof text === 'string' ? new TextEncoder().encode(text) : new Uint8Array(text);
  return globalThis.crypto?.subtle
    ? hex(await crypto.subtle.digest('SHA-512', data.buffer as ArrayBuffer))
    : hex(sha512(data).buffer as ArrayBuffer);
}
export function readAnchor(v: string) {
  const [version, ...hashes] = v.split(':');
  if (
    version !== 'v4' ||
    hashes.length !== 3 ||
    hashes.some((h) => !/^[0-9a-f]{128}$/.test(h)) ||
    new Set(hashes).size !== 3
  )
    throw Error('完整性摘要槽无效');
  return hashes;
}
function switchPrefix(source: string, from: string, to: string) {
  if (!source.startsWith(from)) throw Error('页面头部结构与发布模板不符');
  return to + source.slice(from.length);
}
export function shellDOM(full: string, shell: Shell, host: Host, csp: string) {
  if (shell === 'full') return full;
  const prefix = root + charset + csp;
  if (shell === 'kdocs') return switchPrefix(full, prefix, root + charset + kdocs);
  return switchPrefix(full, prefix, root + host.head + charset).replace(
    boundary,
    () => '</head>' + host.print + '<body>',
  );
}
export function originalDOM(snapshot: string, shell: Shell, host: Host, csp: string) {
  const prefix = root + charset + csp;
  if (shell === 'full') return switchPrefix(snapshot, prefix, prefix);
  if (shell === 'kdocs') return switchPrefix(snapshot, root + charset + kdocs, prefix);
  const between = '</head>' + host.print + '<body>';
  if (!snapshot.includes(between)) throw Error('预览打印样式不匹配');
  return switchPrefix(snapshot, root + host.head + charset, prefix).replace(between, boundary);
}
export function templateOf(masked: string) {
  const start = masked.indexOf(packetTag),
    end = masked.indexOf('</script>', start + packetTag.length);
  if (start < 0 || end < 0 || !masked.includes(meta(MASK))) throw Error('缺少发布数据或摘要');
  const before = masked.slice(0, start + packetTag.length),
    after = masked.slice(end);
  return (json: string) => before + json + after;
}
export async function sealDocument(masked: string, host: Host, csp: string) {
  if (!masked.includes(meta(MASK))) throw Error('发布模板缺少完整性摘要槽');
  const hashes = [];
  for (const shell of SHELLS) hashes.push(await digest512(shellDOM(masked, shell, host, csp)));
  const anchor = ['v4', ...hashes].join(':');
  return DOCTYPE + masked.replace(meta(MASK), () => meta(anchor));
}
export function anchorSource(masked: string, anchor: string) {
  return DOCTYPE + masked.replace(meta(MASK), () => meta(anchor));
}
