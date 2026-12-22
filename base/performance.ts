const enabled =
  typeof location !== 'undefined' && new URLSearchParams(location.search).has('profile');

/** Local, opt-in spans. The browser benchmark reads them through the User Timing API. */
export function markStage(name: string, started: number) {
  if (!enabled) return;
  performance.measure('desk.' + name, {start: started, end: performance.now()});
}
