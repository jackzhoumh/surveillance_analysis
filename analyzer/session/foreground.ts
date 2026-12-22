type Presentation = {
  due: number;
  slow: boolean;
  floor: number;
  starting?: boolean;
  decodeBound?: boolean;
};
let feedback: ((sample: Presentation) => void) | undefined;
const idleRates = new Map<string, number>();
let profile = '',
  started = 0,
  frames = 0,
  lastPts = NaN;

function decoderNeedsTheCore(key: string, sourceRate: number, refreshHz: number) {
  if ((navigator.hardwareConcurrency || 1) > 1 || sourceRate < refreshHz * 0.9) return false;
  const idle = idleRates.get(key);
  return idle === undefined || idle < Math.min(refreshHz, sourceRate) * 0.985;
}

function playbackFloor(sourceRate: number, refreshHz: number) {
  if (sourceRate >= 2 * refreshHz) return 2;
  return sourceRate >= refreshHz * 0.9 ? 1 : 0;
}

/** Admission happens at Play / speed change, before the decoder competes with a batch. */
export function playbackRequested(key: string, sourceRate: number, refreshHz: number) {
  if (document.hidden || !feedback) return;
  feedback({
    due: performance.now() + Math.max(50, 1500 / Math.max(0.1, sourceRate)),
    slow: false,
    floor: playbackFloor(sourceRate, refreshHz),
    starting: true,
    decodeBound: decoderNeedsTheCore(key, sourceRate, refreshHz),
  });
}

/** Keep no-analysis baselines local to this tab and decoder. No decoded pixels are retained. */
export function playbackStopped() {
  profile = '';
  frames = 0;
  lastPts = NaN;
  feedback?.({due: 0, slow: false, floor: 0});
}

export function picturePresented(key: string, pts: number, sourceRate: number, refreshHz: number) {
  if (document.hidden || pts === lastPts) return;
  const now = performance.now();
  if (key !== profile) {
    profile = key;
    started = now;
    frames = 0;
  }
  lastPts = pts;
  const target = Math.min(idleRates.get(key) ?? refreshHz, sourceRate);
  let slow = false;
  if (++frames > 1 && now - started >= 800) {
    const hz = ((frames - 1) * 1000) / (now - started);
    if (!feedback) {
      const previous = idleRates.get(key);
      idleRates.set(key, previous ? previous * 0.6 + hz * 0.4 : hz);
      if (idleRates.size > 256) idleRates.delete(idleRates.keys().next().value!);
    } else slow = hz < target * 0.985;
    frames = 1;
    started = now;
  }
  const frameMs = 1000 / Math.max(0.1, target);
  feedback?.({
    due: now + Math.max(1.45 * frameMs, frameMs + 14),
    slow,
    floor: playbackFloor(sourceRate, refreshHz),
    decodeBound: decoderNeedsTheCore(key, sourceRate, refreshHz),
  });
}
/** Only active foreground presentation influences batch pressure. Native scrolling stays native. */
export function observeForeground(signal: (level: number, reason: string) => void) {
  let level = 0,
    healthy = 0,
    busy = false,
    reason = '',
    lastFrame = 0,
    frame = 0;
  let nextCheck = performance.now() + 500;
  let inputAt = 0,
    lastInteraction = -Infinity,
    playbackDeadline = 0,
    inputUntil = 0,
    intentUntil = 0;
  const pressure = (why: string) => {
    busy = true;
    reason = why;
  };
  const input = (e: Event) => {
    const now = performance.now();
    const behind = now - e.timeStamp > 30 || (lastFrame > 0 && now - lastFrame > 40);
    const repeated = now - lastInteraction < 450;
    lastInteraction = now;
    inputUntil = now + 180;
    if (behind || repeated || level >= 2) {
      resumeAfter = Math.max(resumeAfter, now + 180);
      setLevel(3, 'input');
    } else setLevel(Math.max(2, level), 'input');
    if (!inputAt) inputAt = e.timeStamp;
  };
  const anticipate = (e: Event) => {
    if (document.hidden || !(e.target instanceof Element)) return;
    const control = e.target.closest('button,input,select,[role=tab],[role=slider]');
    if (
      !control ||
      (e instanceof PointerEvent &&
        e.relatedTarget instanceof Node &&
        control.contains(e.relatedTarget))
    )
      return;
    intentUntil = performance.now() + 140;
    setLevel(Math.max(1, level), 'input-ready');
  };
  let floor = 0,
    decodeBound = false,
    resumeAfter = 0;
  function setLevel(next: number, why: string) {
    if (next === level) return;
    level = next;
    healthy = 0;
    signal(level, level ? why : '');
  }
  feedback = ({due, slow, floor: required, starting, decodeBound: constrained = false}) => {
    const now = performance.now();
    floor = required;
    decodeBound = constrained;
    if (!due) {
      resumeAfter = 0;
    } else if (decodeBound) {
      setLevel(3, 'playback-capacity');
    } else if (starting && floor === 2) {
      // Drain in-flight media/compute work before the first high-rate seek.
      resumeAfter = now + 650;
      setLevel(3, 'playback-start');
    } else if (floor && (slow || (playbackDeadline && now > playbackDeadline + 16))) {
      // One missed presentation deadline can already span several source frames.
      // Keep the decoder clear for a full throughput sample before probing again.
      resumeAfter = now + 1600;
      setLevel(3, 'playback');
    } else if (floor > level) {
      setLevel(floor, 'playback-demand');
    }
    if (due && (slow || (playbackDeadline && now > playbackDeadline))) pressure('playback');
    playbackDeadline = due;
  };
  const tick = (now: number) => {
    if (!document.hidden) {
      if ((playbackDeadline || now - lastInteraction < 500) && lastFrame && now - lastFrame > 55)
        pressure('render');
      if (inputAt && now - inputAt > 65) pressure('input');
      if (playbackDeadline && now > playbackDeadline) pressure('playback');
    }
    lastFrame = now;
    inputAt = 0;
    if (now >= nextCheck) {
      healthy = busy ? 0 : healthy + 1;
      const minimum = Math.max(floor, now < inputUntil ? 2 : now < intentUntil ? 1 : 0);
      const next =
        decodeBound || now < resumeAfter
          ? 3
          : busy
            ? Math.min(3, level + 1)
            : healthy >= 2
              ? Math.max(minimum, level - 1)
              : level;
      setLevel(next, reason);
      busy = false;
      nextCheck = now + 500;
    }
    frame = requestAnimationFrame(tick);
  };
  const visible = () => {
    lastFrame = 0;
    playbackDeadline = 0;
    floor = 0;
    resumeAfter = 0;
    decodeBound = false;
    inputAt = 0;
    inputUntil = intentUntil = 0;
    busy = false;
    healthy = 0;
    level = 0;
    signal(0, '');
  };
  const events = ['pointerdown', 'keydown', 'wheel', 'touchstart'];
  for (const name of events) addEventListener(name, input, {capture: true, passive: true});
  for (const name of ['pointerover', 'focusin'])
    addEventListener(name, anticipate, {capture: true, passive: true});
  document.addEventListener('visibilitychange', visible);
  frame = requestAnimationFrame(tick);
  return () => {
    cancelAnimationFrame(frame);
    for (const name of events) removeEventListener(name, input, true);
    for (const name of ['pointerover', 'focusin']) removeEventListener(name, anticipate, true);
    feedback = undefined;
    document.removeEventListener('visibilitychange', visible);
  };
}
