import {
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import {createWorker} from '../../base/assets';
import {DEFAULT_JITTER_PARAMS} from '../../config/defaults';
import {jitterContextBounds} from '../../components/analysis/motion/jitter';
import type {Region} from '../../components/contracts/types';

function geometry(r: Region) {
  return [r.x, r.y, r.w, r.h].join('/');
}

/** Snapshot the presented image once per committed rectangle, including standard
 * regions that the user switches to jitter after continuing playback. */
export function useJitterFeatures(
  regions: Region[],
  setRegions: Dispatch<SetStateAction<Region[]>>,
  canvas: RefObject<HTMLCanvasElement | null>,
  ready: boolean,
) {
  const moving = useRef(new Set<string>());
  const jobs = useRef(new Map<string, {key: string; revision: number}>());
  const worker = useRef<Worker | null>(null);
  const serial = useRef(0);
  const [failed, setFailed] = useState(new Set<string>());

  function change(next: Region, dragging = false) {
    if (dragging) moving.current.add(next.id);
    else moving.current.delete(next.id);
    if (failed.has(next.id))
      setFailed((prev) => {
        const updated = new Set(prev);
        updated.delete(next.id);
        return updated;
      });
    setRegions((rows) =>
      rows.map((r) =>
        r.id !== next.id
          ? r
          : {
              ...next,
              jitterFeatures: geometry(r) === geometry(next) ? r.jitterFeatures : undefined,
            },
      ),
    );
  }

  useLayoutEffect(
    () => () => {
      worker.current?.terminate();
      worker.current = null;
      jobs.current.clear();
    },
    [],
  );

  useLayoutEffect(() => {
    const active = jobs.current;
    for (const id of moving.current)
      if (!regions.some((r) => r.id === id)) moving.current.delete(id);
    for (const [id, job] of active) {
      if (!regions.some((r) => r.id === id && !r.jitterFeatures && geometry(r) === job.key))
        active.delete(id);
    }
    function releaseIfIdle() {
      if (active.size) return;
      worker.current?.terminate();
      worker.current = null;
    }
    function startWorker() {
      const instance = createWorker('coordinator', ['jitter']);
      worker.current = instance;
      instance.onerror = () => {
        if (worker.current !== instance) return;
        const ids = [...active.keys()];
        setFailed((prev) => new Set([...prev, ...ids]));
        active.clear();
        releaseIfIdle();
      };
      instance.onmessage = ({data}) => {
        const job = active.get(data.id);
        if (worker.current !== instance || !job || job.revision !== data.revision) return;
        active.delete(data.id);
        if (data.error) setFailed((prev) => new Set(prev).add(data.id));
        else
          setRegions((rows) =>
            rows.map((row) =>
              row.id === data.id && geometry(row) === job.key && !row.jitterFeatures
                ? {...row, jitterFeatures: data.features}
                : row,
            ),
          );
        releaseIfIdle();
      };
      return instance;
    }
    const missing = regions.filter(
      (r) =>
        !r.jitterFeatures && !active.has(r.id) && !moving.current.has(r.id) && !failed.has(r.id),
    );
    releaseIfIdle();
    const source = canvas.current;
    if (!ready || !source || !missing.length) return;
    const capture = () => {
      if (source.dataset.pts === undefined) return;
      observer.disconnect();
      for (const r of missing) {
        const bounds = jitterContextBounds(
          source.width,
          source.height,
          r,
          r.params?.haloMarginRatio ?? DEFAULT_JITTER_PARAMS.haloMarginRatio,
        );
        let bitmap: ImageBitmap | undefined;
        try {
          const surface = new OffscreenCanvas(bounds.ctxW, bounds.ctxH);
          const ctx = surface.getContext('2d')!;
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(
            source,
            bounds.srcX,
            bounds.srcY,
            bounds.srcW,
            bounds.srcH,
            0,
            0,
            bounds.ctxW,
            bounds.ctxH,
          );
          bitmap = surface.transferToImageBitmap();
          const revision = ++serial.current;
          active.set(r.id, {revision, key: geometry(r)});
          (worker.current ?? startWorker()).postMessage(
            {type: 'features', bitmap, bounds, id: r.id, revision},
            [bitmap],
          );
        } catch {
          bitmap?.close();
          active.delete(r.id);
          setFailed((prev) => new Set(prev).add(r.id));
          releaseIfIdle();
        }
      }
    };
    const observer = new MutationObserver(capture);
    observer.observe(source, {attributes: true, attributeFilter: ['data-pts']});
    capture();
    return () => observer.disconnect();
  }, [regions, ready, failed, canvas, setRegions]);
  return {change, failed};
}
