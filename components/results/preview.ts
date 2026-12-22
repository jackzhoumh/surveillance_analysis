// Standalone report reader. Bundle only the decoder used by the selected envelope.
import {decode} from '@alttiri/base85';
import {ALPHABET, check85, decode64, inflateReport} from './report-codec.ts';
import {clockTime, wallTime} from '../../base/time.ts';

declare const __USE_85__: boolean;
const en = document.documentElement.lang === 'en-US';
const tr = (zh: string, english: string) => (en ? english : zh);
const main = document.querySelector('main')!;
const status = document.getElementById('state')!;

function add<T extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: T, value?: unknown) {
  const node = document.createElement(tag);
  if (value != null) node.textContent = String(value);
  parent.append(node);
  return node;
}
function details(parent: HTMLElement, label: string, record: unknown) {
  const section = add(parent, 'details');
  add(section, 'summary', label);
  section.ontoggle = () => {
    if (section.open && section.childElementCount === 1)
      add(section, 'pre', JSON.stringify(record, null, 2));
  };
}

async function openReport() {
  if (typeof DecompressionStream === 'undefined') return;
  status.textContent = tr('正在解压事件…', 'Opening events…');
  const packet = document.getElementById('event-data')!;
  const source = packet.textContent!;
  packet.remove();
  if (__USE_85__) check85(source);
  const {doc, images} = await inflateReport(
    __USE_85__ ? decode(source, ALPHABET) : decode64(source),
    Number(packet.dataset.size),
  );
  const {events, images: _images, ...meta} = doc;
  const {snapshot: s} = meta;
  const files = new Map<string, any>(s.inputs.map((f: any) => [f.id, f]));
  const scope =
    meta.scope === 'all' ? tr('全部事件', 'All events') : tr('当前筛选', 'Filtered events');
  const states: Record<string, string> = {
    done: tr('分析完成', 'Completed'),
    cancelled: tr('已取消', 'Cancelled'),
    failed: tr('分析失败', 'Failed'),
  };
  const sources: Record<string, string> = {
    'pure-motion': tr('运动检测', 'Motion'),
    detector: tr('目标识别', 'Detector'),
    'night-light-motion': tr('车灯联动', 'Headlight inference'),
    'dark-motion': tr('暗色增强', 'Dark enhancement'),
    'pixel-jitter': tr('目标抖动', 'Jitter'),
    'pixel-impact': tr('目标碰撞', 'Impact'),
  };
  status.textContent = [
    scope,
    events.length + tr(' 条', ' events'),
    states[meta.status] || meta.status,
    meta.partial ? tr('部分结果', 'Partial') : '',
  ]
    .filter(Boolean)
    .join(' · ');
  add(
    main,
    'p',
    [
      s.model?.name,
      s.params?.interval > 0
        ? tr('采样间隔 ', 'Interval ') + s.params.interval + ' s'
        : tr('逐帧检测', 'Every frame'),
      tr('最小确认时长 ', 'Min. duration ') + (s.params?.minimum ?? '—') + ' s',
      tr('导出于 ', 'Exported ') + new Date(meta.exportedAt).toLocaleString(en ? 'en-US' : 'zh-CN'),
    ].join(' · '),
  );
  details(main, tr('检测参数、文件与任务详情', 'Parameters, files and task details'), meta);
  const view = add(main, 'dialog');
  const close = add(view, 'button', tr('关闭', 'Close'));
  close.onclick = () => view.close();
  const large = add(view, 'img');
  view.setAttribute('aria-label', tr('放大缩略图', 'Enlarged thumbnail'));
  const urls = new Map<number, string>();
  window.addEventListener('pagehide', (e) => {
    if (!e.persisted) urls.forEach((url) => URL.revokeObjectURL(url));
  });
  const area = add(main, 'section');
  area.tabIndex = 0;
  area.setAttribute('aria-label', scope);
  const table = add(area, 'table');
  const head = add(add(table, 'thead'), 'tr');
  const columns = en
    ? [
        '#',
        'Thumbnail',
        'Recording / ROI',
        'Start – end',
        'Duration',
        'Recorded time',
        'Class / confidence',
        'Colors',
        'Source / details',
      ]
    : [
        '序号',
        '缩略图',
        '录像 / 区域',
        '开始 – 结束',
        '持续时长',
        '录制时间',
        '类别 / 置信度',
        '主色',
        '来源 / 详情',
      ];
  for (const title of columns) add(head, 'th', title).scope = 'col';
  const body = add(table, 'tbody');
  for (let i = 0; i < events.length; i++) {
    const e = events[i],
      file = files.get(e.fileId);
    const row = add(body, 'tr');
    const cell = (text?: unknown) => {
      const td = add(row, 'td', text);
      td.dataset.label = columns[td.cellIndex];
      return td;
    };
    cell(i + 1);
    const ref = e.thumbnail;
    if (ref == null) cell('—');
    else {
      if (!urls.has(ref)) urls.set(ref, URL.createObjectURL(images[ref]));
      const btn = add(cell(), 'button');
      const img = add(btn, 'img');
      img.loading = 'lazy';
      img.alt = tr('查看缩略图 ', 'View thumbnail ') + (i + 1);
      img.src = urls.get(ref)!;
      btn.onclick = () => {
        large.src = img.src;
        large.alt = img.alt;
        view.showModal();
      };
    }
    add(
      cell(e.relativePath || file?.relativePath || e.fileName),
      'b',
      'R' + e.number + ' · ' + e.roiName,
    );
    add(cell(clockTime(e.start)), 'span', clockTime(e.end));
    cell((e.end - e.start).toFixed(3) + ' s');
    const wall = file?.info?.wall;
    if (wall == null) cell('—');
    else add(cell(wallTime(wall, e.start)), 'span', wallTime(wall, e.end));
    const labels = new Map<string, number>(),
      colors = new Set<string>();
    for (const target of e.targets) {
      labels.set(target.label, Math.max(labels.get(target.label) ?? 0, target.confidence));
      for (const color of target.colors ?? []) colors.add(color.name);
    }
    cell([...labels].map(([k, v]) => k + ' ' + (v * 100).toFixed(1) + '%').join(', ') || '—');
    cell([...colors].join(', ') || '—');
    const last = cell(
      [
        sources[e.inferenceSource] || e.inferenceSource,
        e.recognitionIncomplete ? tr('识别未完成', 'Incomplete') : '',
        e.truncatedStart || e.truncatedEnd ? tr('已截断', 'Truncated') : '',
      ]
        .filter(Boolean)
        .join(' · '),
    );
    const j = e.jitterMetrics;
    if (j)
      add(
        last,
        'span',
        tr('峰值 / 残余 / 振荡', 'Peak / residual / oscillations') +
          ' · ' +
          j.peakShiftPx +
          ' px / ' +
          j.residualShiftPx +
          ' px / ' +
          j.oscillationCount,
      );
    details(last, tr('事件与轨迹', 'Event and tracks'), e);
    if (i % 128 === 127) await new Promise((resolve) => setTimeout(resolve, 0));
  }
}
openReport().catch(() => {
  status.textContent = tr(
    '无法解压或读取事件，请检查报告是否完整。',
    'Unable to read events. Check the report for damage.',
  );
});
