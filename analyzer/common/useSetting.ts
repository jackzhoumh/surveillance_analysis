import {useSyncExternalStore, type SetStateAction} from 'react';
import {settings} from '../../components/settings/cache';
export function useSetting<T>(key: string, fallback: T): [T, (v: SetStateAction<T>) => void] {
  const store = settings();
  useSyncExternalStore(store.subscribe, store.snapshot);
  return [
    store.get(key, fallback),
    (action) => {
      const old = store.get(key, fallback);
      store.set(key, typeof action === 'function' ? (action as (o: T) => T)(old) : action);
    },
  ];
}
