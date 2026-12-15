import {markStage} from '../../base/performance';
import {settings, readAppearance} from '../../components/settings/cache';
import {preferences} from '../../components/settings/preferences';
import {asset, openKey, validated, type Envelope} from '../../components/security/envelope.ts';
import {expandAsset} from '../../components/security/expand.ts';
import {
  digest512,
  MASK,
  originalDOM,
  policy,
  readAnchor,
  SHELLS,
  type Host,
  type Shell,
} from '../../components/security/document.ts';
import {passwordManager} from '../../components/security/manager.ts';
import {scope, type AssetMap} from '../../base/assets';
declare const __HOST_BASE64__: string;
declare const __CHECKS__: Shell[];
const host: Host = JSON.parse(
  new TextDecoder().decode(Uint8Array.from(atob(__HOST_BASE64__), (c) => c.charCodeAt(0))),
);
function capture() {
  const integrity = document.querySelectorAll<HTMLMetaElement>('meta[name=release-sha512]'),
    doctype = document.doctype;
  if (
    integrity.length !== 1 ||
    doctype?.name !== 'html' ||
    doctype.publicId ||
    doctype.systemId ||
    document.firstChild !== doctype ||
    document.childNodes.length !== 2
  )
    throw Error('页面边界或完整性摘要槽无效');
  const meta = integrity[0],
    anchor = meta.content,
    hashes = readAnchor(anchor);
  const stamp = document.querySelector<HTMLMetaElement>('meta[name=release-script]')?.content;
  if (!stamp || !/^[A-Za-z0-9+/]{43}=$/.test(stamp)) throw Error('启动脚本标识无效');
  const watch = document.querySelector<HTMLMetaElement>('meta[name=release-watch]')?.content;
  if (!watch || !/^[A-Za-z0-9+/]{43}=$/.test(watch)) throw Error('启动监测脚本标识无效');
  const csp = policy(stamp, watch),
    [first, second] = Array.from(document.head.childNodes);
  const shell: Shell | undefined =
    second instanceof HTMLMetaElement && second.outerHTML === csp
      ? 'full'
      : second?.nodeType === Node.COMMENT_NODE &&
          second.nodeValue === ' [sanitized: meta CSP removed] '
        ? 'kdocs'
        : first instanceof HTMLMetaElement &&
            first.httpEquiv.toLowerCase() === 'content-security-policy' &&
            first.content === host.policy
          ? 'feishu'
          : undefined;
  if (!shell || !__CHECKS__.includes(shell)) throw Error('当前页面结构未获本版本允许');
  const packets = document.querySelectorAll('#sealed-release'),
    packet = packets[0]?.textContent;
  if (packets.length !== 1 || !packet) throw Error('发布数据缺失');
  const help = document.getElementById('startup-help'),
    wasOpen = help?.getAttribute('open') === '';
  let snapshot: string;
  try {
    meta.content = MASK;
    if (wasOpen) help!.removeAttribute('open');
    snapshot = document.documentElement.outerHTML;
    if (shell === 'feishu') {
      const firstMeta = first as HTMLMetaElement,
        sorted = document.createElement('meta');
      for (const k of firstMeta.getAttributeNames().sort())
        sorted.setAttribute(k, firstMeta.getAttribute(k)!);
      snapshot = snapshot.replace(firstMeta.outerHTML, () => sorted.outerHTML);
    }
  } finally {
    meta.content = anchor;
    if (wasOpen) help!.setAttribute('open', '');
  }
  return {snapshot, anchor, csp, packet, expected: hashes[SHELLS.indexOf(shell)], shell};
}
async function theme() {
  const {theme} = preferences(await readAppearance());
  const media = matchMedia('(prefers-color-scheme: light)');
  const apply = () => {
    document.documentElement.dataset.theme =
      theme === 'day' || (theme === 'system' && media.matches) ? 'day' : 'night';
  };
  apply();
  media.addEventListener('change', apply);
  return () => media.removeEventListener('change', apply);
}
function waitForKey(envelope: Envelope, status: HTMLElement) {
  if (!envelope.locked) return openKey(envelope, '');
  const form = document.getElementById('unlock') as HTMLFormElement,
    field = document.getElementById('startup-password') as HTMLInputElement,
    error = document.getElementById('startup-error')!,
    button = form.querySelector('button')!;
  form.hidden = false;
  status.textContent = '此文件已设置启动密码。';
  field.focus();
  return new Promise<CryptoKey>((resolve) => {
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (button.disabled) return;
      button.disabled = true;
      error.textContent = '';
      try {
        const key = await openKey(envelope, field.value);
        field.value = '';
        form.hidden = true;
        form.onsubmit = null;
        resolve(key);
      } catch (e) {
        error.textContent = (e as Error).message;
        field.select();
        field.focus();
      } finally {
        button.disabled = false;
      }
    };
  });
}
declare const __WORKER_BOOT__: string;
async function boot() {
  const status = document.getElementById('startup-status')!;
  const captured = capture();
  const verifyAt = performance.now();
  status.textContent = '正在校验页面完整性…';
  if ((await digest512(captured.snapshot)) !== captured.expected)
    throw Error('完整性校验失败，请核对发布者提供的整文件 SHA-512');
  const full = originalDOM(captured.snapshot, captured.shell, host, captured.csp);
  const envelope = validated(JSON.parse(captured.packet));
  const manager = passwordManager(envelope, full, captured.anchor, host, captured.csp);
  // All future copies are derived from the verified template. Drop the large startup DOM snapshots.
  captured.snapshot = '';
  captured.packet = '';
  document.getElementById('sealed-release')!.remove();
  markStage('startup.integrity', verifyAt);
  const unlockAt=performance.now();
  const stopTheme = await theme();
  const key = await waitForKey(envelope, status);
  stopTheme();
  markStage('startup.unlock',unlockAt);
  const storageAt=performance.now();
  await settings().ready();
  markStage('startup.preferences',storageAt);
  const parts: AssetMap = {};
  for (const p of envelope.parts)
    Object.defineProperty(parts, p.name, {
      configurable: true,
      enumerable: true,
      get() {
        const item = asset(envelope, p, key);
        Object.defineProperty(parts, p.name, {value: item, enumerable: true});
        return item;
      },
    });
  scope.__deskAssets = parts;
  scope.__deskProtection = manager;
  const urls: string[] = [],
    sources = new Map<string, Promise<string>>();
  const scriptURL = (blob: Blob) => {
    const url = URL.createObjectURL(new Blob([blob], {type: 'text/javascript'}));
    urls.push(url);
    return url;
  };
  const scripts = new Map<string, Promise<Blob>>();
  scope.__deskWorkerBlob = (kind) => {
    if (!scripts.has(kind))
      scripts.set(
        kind,
        expandAsset(parts['worker-' + kind]).catch((e) => {
          scripts.delete(kind);
          throw e;
        }),
      );
    return scripts.get(kind)!;
  };
  scope.__deskWorkerSource = (kind) => {
    if (!sources.has(kind))
      sources.set(
        kind,
        scope.__deskWorkerBlob!(kind)
          .then(scriptURL)
          .catch((e) => {
            sources.delete(kind);
            throw e;
          }),
      );
    return sources.get(kind)!;
  };
  const starter = new Blob([__WORKER_BOOT__]);
  scope.__deskWorkers = Object.fromEntries(
    ['index', 'playback', 'download', 'inference', 'coordinator'].map((k) => [k, scriptURL(starter)]),
  );
  addEventListener(
    'pagehide',
    (e) => {
      if (!e.persisted) urls.forEach(URL.revokeObjectURL);
    },
    {once: true},
  );
  status.textContent = '正在解密工作台…';
  const assetsAt = performance.now();
  const [css, js] = await Promise.all([expandAsset(parts.styles), expandAsset(parts.main)]);
  markStage('startup.workspaceAssets',assetsAt);
  const style = document.createElement('style');
  style.textContent = await css.text();
  document.head.append(style);
  const entry = document.createElement('script');
  entry.src = scriptURL(js);
  await new Promise<void>((resolve, reject) => {
    entry.onload = () => resolve();
    entry.onerror = () => reject(Error('浏览器阻止了工作台脚本'));
    document.body.append(entry);
  });
  entry.remove();
}
const start = () =>
  void boot().catch((e) => {
    const el =
      document.getElementById('startup-error') ??
      document.body.appendChild(document.createElement('p'));
    el.setAttribute('role', 'alert');
    el.textContent = (e as Error).message;
    const status = document.getElementById('startup-status');
    if (status) status.textContent = '无法打开此工作台';
  });
if (document.readyState === 'loading')
  document.addEventListener('DOMContentLoaded', start, {once: true});
else start();
