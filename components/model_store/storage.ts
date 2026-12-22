/** We only migrate the application's own legacy model store. User files are untouched. */
let clearing: Promise<void> | undefined;
export function clearLegacyModels(): Promise<void> {
  if (!globalThis.indexedDB) return Promise.resolve();
  if (!clearing)
    clearing = new Promise<void>((resolve, reject) => {
      const deletion = indexedDB.deleteDatabase('surveillance-models-v1');
      deletion.onsuccess = () => resolve();
      deletion.onblocked = () =>
        reject(new Error('请关闭正在使用旧模型缓存的其他工作台页面后重试'));
      deletion.onerror = () => {
        if (deletion.error?.name === 'SecurityError') resolve();
        else reject(deletion.error);
      };
    }).catch((e) => {
      clearing = undefined;
      if (e?.name === 'SecurityError' || e?.name === 'InvalidStateError') return;
      throw e;
    });
  return clearing;
}

/** Clean up this workbench's previous static-site cache only at its original origin. */
export async function retireStaticCache() {
  if (!/^https?:$/.test(location.protocol) || !globalThis.caches) return;
  const base = new URL('.', document.baseURI),
    owned: string[] = [];
  for (const name of await caches.keys()) {
    if (!/^surveillance-[a-f0-9]{20}$/.test(name)) continue;
    const store = await caches.open(name);
    const urls = await store.keys();
    if (urls.some((r) => r.url === new URL('runtime/ort/engine.wasm', base).href)) owned.push(name);
  }
  if (!owned.length) return;
  if ('serviceWorker' in navigator)
    for (const registration of await navigator.serviceWorker.getRegistrations()) {
      if (
        registration.scope === base.href &&
        registration.active?.scriptURL === new URL('sw.js', base).href
      )
        await registration.unregister();
    }
  await Promise.all(owned.map((name) => caches.delete(name)));
}
