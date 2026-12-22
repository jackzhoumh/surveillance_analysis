import {unpack} from '../base/assets';
import React, {useEffect, useRef, useState} from 'react';
import {Button, Input, Modal, Select, Tooltip} from 'antd';
import {helpFor, type Topic} from '../analyzer/common/help';
import {useI18n} from '../analyzer/common/i18n';

export function Help({
  topic,
  close,
  restore,
}: {
  topic: Topic | null;
  close: () => void;
  restore: () => void;
}) {
  const {locale, t} = useI18n();
  const catalog = helpFor(locale);
  const [search, setSearch] = useState(''),
    [active, setActive] = useState<Topic>('files');
  useEffect(() => {
    if (topic) {
      setActive(topic);
      setSearch('');
    }
  }, [topic]);
  const all = (Object.entries(catalog) as [Topic, readonly [string, string]][]).filter(([, v]) =>
    v.join(' ').toLowerCase().includes(search.trim().toLowerCase()),
  );
  const item = all.find(([k]) => k === active) ?? all[0];
  return (
    <Modal
      open={!!topic}
      onCancel={close}
      afterClose={restore}
      focusable={{focusTriggerAfterClose: false}}
      title={t.helpTitle}
      footer={null}
      width={760}
    >
      <Input.Search
        aria-label={t.helpSearchAria}
        placeholder={t.helpSearchPlaceholder}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <div className="help-layout">
        <nav>
          {all.map(([k, v]) => (
            <button
              className={item?.[0] === k ? 'selected' : ''}
              key={k}
              onClick={() => setActive(k)}
            >
              {v[0]}
            </button>
          ))}
        </nav>
        <article>
          <Select
            className="help-select"
            aria-label={t.helpSectionAria}
            value={item?.[0]}
            options={all.map(([value, v]) => ({value, label: v[0]}))}
            onChange={setActive}
          />
          {item ? (
            <>
              <h3>{item[1][0]}</h3>
              <p>{item[1][1]}</p>
            </>
          ) : (
            <p>{t.helpNoMatch}</p>
          )}
        </article>
      </div>
      <div className="help-footer">
        <Button
          size="small"
          data-tip={t.helpLicenses}
          onClick={async () => {
            const b = await unpack('notices');
            const url = URL.createObjectURL(b),
              a = document.createElement('a');
            a.href = url;
            a.download = 'THIRD-PARTY.txt';
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          }}
        >
          {t.helpLicenses}
        </Button>
      </div>
    </Modal>
  );
}

const CONTROL_SELECTOR = [
  '[data-tip]',
  'button',
  'a[href]',
  'select',
  'textarea',
  'summary',
  '[role="combobox"]',
  '[role="slider"]',
  '[role="switch"]',
  '[role="tab"]',
  '[role="radio"]',
  '.ant-select',
  '.ant-slider',
  '.ant-input-number',
  'input',
  '[data-hint]',
].join(',');

function labelledText(el: HTMLElement): string {
  const ids = el.getAttribute('aria-labelledby');
  if (!ids) return '';
  return ids
    .trim()
    .split(/\s+/)
    .map((id) => document.getElementById(id)?.textContent?.trim() ?? '')
    .filter(Boolean)
    .join(' ');
}

// One delegated timer covers native controls, Ant controls, disabled controls and changing rows.
export function Hints({delay}: {delay: number}) {
  const {locale} = useI18n();
  const [tip, setTip] = useState<{
    text: string;
    x: number;
    y: number;
    placement: 'top' | 'bottom';
  } | null>(null);
  const occupied = useRef(false);

  useEffect(() => {
    const catalog = helpFor(locale);
    let current: HTMLElement | null = null,
      timer = 0,
      longTimer = 0,
      startX = 0,
      startY = 0,
      press = false,
      consumed = false,
      touchId = -1,
      keyboardNav = false;

    const matchEl = (el: HTMLElement | null): HTMLElement | null => {
      if (!el || !el.closest) return null;
      return (
        el.closest<HTMLElement>('label:has(input[type="checkbox"],input[type="radio"])') ??
        el.closest<HTMLElement>('.ant-segmented-item') ??
        el.closest<HTMLElement>(CONTROL_SELECTOR)
      );
    };

    const target = (e: Event): HTMLElement | null => {
      const raw = e.target as HTMLElement | null;
      // Disabled buttons/inputs may not dispatch pointerover directly in Chromium; check hit stack first.
      if (e instanceof PointerEvent && (e.clientX || e.clientY)) {
        const disabledHit = document
          .elementsFromPoint(e.clientX, e.clientY)
          .find(
            (n): n is HTMLElement =>
              n instanceof HTMLElement &&
              n.matches('button:disabled,input:disabled,select:disabled,textarea:disabled'),
          );
        if (disabledHit) return matchEl(disabledHit) ?? disabledHit;
      }
      return matchEl(raw);
    };

    const clearTimers = () => {
      clearTimeout(timer);
      clearTimeout(longTimer);
    };
    function hide() {
      clearTimers();
      current = null;
      setTip(null);
      occupied.current = false;
    }
    function resolveText(el: HTMLElement): string {
      const directTip = el.dataset.tip || el.closest<HTMLElement>('[data-tip]')?.dataset.tip;
      if (directTip) return directTip;
      const key = (el.dataset.hint ?? el.closest<HTMLElement>('[data-hint]')?.dataset.hint) as
        Topic | undefined;
      if (key && catalog[key]?.[1]) return catalog[key][1];
      return (
        el.getAttribute('aria-label') ||
        labelledText(el) ||
        el.closest('label')?.textContent?.trim() ||
        el.textContent?.trim() ||
        ''
      );
    }
    function show(el: HTMLElement) {
      const text = resolveText(el);
      if (!text) return;
      const r = el.getBoundingClientRect();
      if (!r.width && !r.height) return;
      const preferTop = r.bottom > innerHeight - 145 && r.top > 120;
      const placement: 'top' | 'bottom' = preferTop ? 'top' : 'bottom';
      setTip({
        text,
        placement,
        x: Math.min(innerWidth - 175, Math.max(175, r.left + r.width / 2)),
        y: preferTop ? Math.max(8, r.top - 6) : Math.min(innerHeight - 12, r.bottom + 6),
      });
      occupied.current = true;
    }
    function armHover(el: HTMLElement | null) {
      // Hybrid browsers may retarget the idle mouse when a touch tooltip appears.
      if (press) return;
      if (el?.closest('.ant-select-open')) {
        hide();
        return;
      }
      if (el === current) return;
      hide();
      if (el) {
        current = el;
        if (delay === 0) show(el);
        else timer = window.setTimeout(() => show(el), delay * 1000 + 1);
      }
    }
    function hover(e: PointerEvent) {
      if (e.pointerType === 'touch') return;
      armHover(target(e));
    }
    function pointerMoveHover(e: PointerEvent) {
      if (e.pointerType === 'touch') {
        if (press && Math.hypot(e.clientX - startX, e.clientY - startY) > 8) {
          press = false;
          hide();
        }
        return;
      }
      if (!e.clientX && !e.clientY) return;
      const el = target(e);
      if (el !== current && (!current || !current.contains(e.target as Node))) armHover(el);
    }
    function leave(e: PointerEvent) {
      if (e.pointerType === 'touch' || press) return;
      if (current && !current.contains(e.relatedTarget as Node)) hide();
    }
    function down(e: PointerEvent) {
      keyboardNav = false;
      if (e.pointerType !== 'touch') {
        hide();
        return;
      }
      if (press) {
        press = false;
        hide();
        return;
      }
      const el = target(e);
      hide();
      consumed = false;
      if (!el) return;
      press = true;
      touchId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      current = el;
      if (delay === 0) show(el);
      longTimer = window.setTimeout(
        () => {
          if (press) {
            show(el);
            consumed = true;
          }
        },
        (delay || 1) * 1000 + 1,
      );
    }
    function up(e: PointerEvent) {
      if (e.pointerId === touchId) {
        press = false;
        clearTimers();
        if (!consumed) hide();
      }
    }
    function click(e: MouseEvent) {
      if (consumed) {
        e.preventDefault();
        e.stopImmediatePropagation();
        consumed = false;
      }
    }
    function cancel() {
      press = false;
      consumed = false;
      hide();
    }
    function focus(e: FocusEvent) {
      if (!keyboardNav) return;
      const el = target(e);
      if (el && !el.closest('.ant-select-open') && el.matches(':focus-visible')) {
        hide();
        current = el;
        show(el);
      }
    }
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape' && occupied.current) {
        e.preventDefault();
        e.stopImmediatePropagation();
        hide();
        return;
      }
      if (e.key === 'Tab' || e.key.startsWith('Arrow')) keyboardNav = true;
    }
    const listeners: [string, EventListener][] = [
      ['pointerover', hover as EventListener],
      ['pointerout', leave as EventListener],
      ['pointerdown', down as EventListener],
      ['pointerup', up as EventListener],
      ['pointermove', pointerMoveHover as EventListener],
      ['pointercancel', cancel],
      ['scroll', cancel],
      ['focusin', focus as EventListener],
      ['focusout', hide],
      ['keydown', key as EventListener],
      ['click', click as EventListener],
    ];
    listeners.forEach(([n, f]) => document.addEventListener(n, f, true));
    return () => {
      clearTimers();
      listeners.forEach(([n, f]) => document.removeEventListener(n, f, true));
    };
  }, [delay, locale]);

  return tip ? (
    <Tooltip
      open
      title={<span className="hint-text">{tip.text}</span>}
      placement={tip.placement}
      arrow={false}
      zIndex={1300}
      styles={{root: {pointerEvents: 'none'}}}
    >
      <span
        style={{
          position: 'fixed',
          left: tip.x,
          top: tip.y,
          width: 1,
          height: 1,
          display: 'block',
          pointerEvents: 'none',
          zIndex: 1300,
        }}
      />
    </Tooltip>
  ) : null;
}
