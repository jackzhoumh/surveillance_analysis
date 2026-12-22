export interface ReadoutClock {
  subscribe(listener: () => void): () => void;
  getSnapshot(): number;
}

/** Canvas frames and readouts notify only their own consumers, independently of the workbench. */
export function playbackClock() {
  let value = 0;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next: number) {
      if (next === value) return;
      value = next;
      for (const listener of listeners) listener();
    },
  };
}
