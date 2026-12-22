import {encode, decode} from '@alttiri/base85';
import {sha256} from '@noble/hashes/sha2.js';
import {bytesToHex} from '@noble/hashes/utils.js';
import type {MotionEvent, Snapshot} from '../contracts/types';
import {
  ALPHABET,
  check85,
  decode64,
  inflateReport,
  imageMime,
  MAX_IMPORT_BYTES,
  REPORT_MARKER,
  type Encoding,
  type ImageEntry,
} from './report-codec.ts';

export type ExportScope = 'all' | 'filtered';
export interface EventReport {
  scope: ExportScope;
  snapshot: Snapshot;
  events: MotionEvent[];
  status: string;
  partial: boolean;
  errors: Record<string, string>;
  coverage: unknown[];
  backends?: unknown;
  resources?: unknown;
  diagnostics?: unknown;
}
export type ReportTemplates = Record<Encoding, {script: string; hash: string}> & {style: string};

function encode64(bytes: Uint8Array) {
  const blocks = [];
  // All non-final slices must contain a multiple of three bytes.
  for (let i = 0; i < bytes.length; i += 24576)
    blocks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 24576))));
  return blocks.join('');
}

async function pack({events, ...report}: EventReport) {
  if (!events.length) throw Error('No events / 没有可导出的事件');
  const images: ImageEntry[] = [];
  const pictures: Blob[] = [];
  const keys = new Map<string, number>();
  const byBlob = new Map<Blob, number>();
  const files = new Map(report.snapshot.inputs.map((f) => [f.id, f]));
  const rows = [];
  let total = 0;
  for (const {thumbnail, ...row} of events) {
    let ref = thumbnail && byBlob.get(thumbnail);
    if (thumbnail && ref === undefined) {
      const data = new Uint8Array(await thumbnail.arrayBuffer());
      if (!thumbnail.type || imageMime(data) !== thumbnail.type || data.length > 1572864)
        throw Error('Invalid thumbnail / 缩略图无效');
      const key = bytesToHex(sha256(data));
      ref = keys.get(key);
      if (ref === undefined) {
        ref = images.length;
        keys.set(key, ref);
        images.push([thumbnail.type, thumbnail.size]);
        pictures.push(thumbnail);
        total += thumbnail.size;
      }
      byBlob.set(thumbnail, ref);
    }
    const file = files.get(row.fileId);
    rows.push({
      ...row,
      fileBytes: row.fileBytes ?? file?.bytes,
      relativePath: row.relativePath ?? file?.relativePath,
      camera: row.camera ?? file?.camera,
      duration: row.end - row.start,
      thumbnail: ref ?? null,
    });
  }
  const metadata = JSON.stringify({
    schema: 3,
    htmlVersion: 1,
    exportedAt: new Date().toISOString(),
    ...report,
    events: rows,
    images,
  });
  const source = new Blob([metadata, '\n', ...pictures]);
  if (total > MAX_IMPORT_BYTES || source.size > MAX_IMPORT_BYTES)
    throw Error(
      'Report exceeds 100 MiB. Export a filtered subset. / 数据超过 100 MiB，请按筛选范围分批导出',
    );
  const compressed = source.stream().pipeThrough(new CompressionStream('gzip'));
  return {size: source.size, bytes: new Uint8Array(await new Response(compressed).arrayBuffer())};
}

export async function createReport(input: EventReport, templates: ReportTemplates, locale: string) {
  if (typeof CompressionStream === 'undefined')
    throw Error('This browser lacks native Gzip / 当前浏览器不支持原生 Gzip 压缩');
  const {size, bytes} = await pack(input);
  const overhead = (key: Encoding) => new Blob([templates[key].script]).size;
  const codec =
    overhead('b85') + Math.ceil((bytes.length * 5) / 4) <
    overhead('b64') + Math.ceil(bytes.length / 3) * 4
      ? 'b85'
      : 'b64';
  const text = codec === 'b85' ? encode(bytes, ALPHABET) : encode64(bytes);
  const {hash, script} = templates[codec];
  const en = locale === 'en-US';
  const title = en ? 'Event report' : '监控事件报告';
  const support = en
    ? 'Open in a browser with JavaScript and Gzip support.'
    : '请在支持 JavaScript 和 Gzip 的浏览器中打开报告。';
  const result = new Blob(
    [
      '<!doctype html><html lang="',
      en ? 'en-US' : 'zh-CN',
      '"><head><meta charset="utf-8">',
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'sha256-',
      hash,
      "'; style-src 'unsafe-inline'; img-src blob: data:; base-uri 'none'; form-action 'none'\">",
      '<meta name="viewport" content="width=device-width,initial-scale=1"><title>',
      title,
      '</title><style>',
      templates.style,
      '</style></head><body><main><h1>',
      title,
      '</h1><p id="state" role="status">',
      support,
      '</p></main>',
      REPORT_MARKER,
      codec,
      '" data-size="',
      String(size),
      '">',
      text,
      '</script><script>',
      script,
      '</script></body></html>',
    ],
    {type: 'text/html;charset=utf-8'},
  );
  if (result.size > MAX_IMPORT_BYTES)
    throw Error('HTML exceeds 100 MiB / HTML 超过 100 MiB，请按筛选范围分批导出');
  return result;
}

/** Only read the inert data block. Never render or execute user-supplied HTML. */
export async function readReport(text: string) {
  const start = text.indexOf(REPORT_MARKER);
  if (start < 0 || text.indexOf(REPORT_MARKER, start + 1) >= 0)
    throw Error('未找到唯一的事件数据块 / Invalid event report');
  const pos = start + REPORT_MARKER.length;
  const header = /^(b64|b85)" data-size="([0-9]{1,9})">/.exec(text.slice(pos, pos + 48));
  const end = text.indexOf('</script>', pos);
  if (!header || end < 0 || !text.trimEnd().endsWith('</body></html>'))
    throw Error('事件报告已损坏 / Invalid event report');
  const data = text.slice(pos + header[0].length, end);
  if (header[1] === 'b85') check85(data);
  return inflateReport(
    header[1] === 'b85' ? decode(data, ALPHABET) : decode64(data),
    Number(header[2]),
  );
}
