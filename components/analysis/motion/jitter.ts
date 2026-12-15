import type {Rect} from '../../contracts/types';

export interface JitterContextBounds {
  srcX: number;
  srcY: number;
  srcW: number;
  srcH: number;
  ctxW: number;
  ctxH: number;
  inX: number;
  inY: number;
  inW: number;
  inH: number;
  scale: number;
}

/** Compute normalized outer guard-ring rectangle around a small ROI (for UI preview & debug). */
export function haloRectNormalized(roi: Rect, haloMarginRatio = 0.45): Rect {
  const padX = Math.max(0.01, roi.w * haloMarginRatio);
  const padY = Math.max(0.01, roi.h * haloMarginRatio);
  const x0 = Math.max(0, roi.x - padX);
  const y0 = Math.max(0, roi.y - padY);
  const x1 = Math.min(1, roi.x + roi.w + padX);
  const y1 = Math.min(1, roi.y + roi.h + padY);
  return {x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0)};
}

/**
 * Compute native-resolution extraction bounds for a small ROI + outer occlusion guard ring.
 * Keeps 1:1 native pixels whenever the expanded box fits within `maxSide` (default 320px).
 */
export function jitterContextBounds(
  fullW: number,
  fullH: number,
  roi: Rect,
  haloMarginRatio = 0.45,
  maxSide = 320,
): JitterContextBounds {
  const fw = Math.max(8, Math.round(fullW));
  const fh = Math.max(8, Math.round(fullH));
  const rx0 = Math.max(0, Math.min(fw - 4, Math.floor(roi.x * fw)));
  const ry0 = Math.max(0, Math.min(fh - 4, Math.floor(roi.y * fh)));
  const rx1 = Math.max(rx0 + 4, Math.min(fw, Math.ceil((roi.x + roi.w) * fw)));
  const ry1 = Math.max(ry0 + 4, Math.min(fh, Math.ceil((roi.y + roi.h) * fh)));
  const rw = rx1 - rx0;
  const rh = ry1 - ry0;

  const padX = Math.max(6, Math.round(rw * haloMarginRatio));
  const padY = Math.max(6, Math.round(rh * haloMarginRatio));
  const srcX = Math.max(0, rx0 - padX);
  const srcY = Math.max(0, ry0 - padY);
  const srcX1 = Math.min(fw, rx1 + padX);
  const srcY1 = Math.min(fh, ry1 + padY);
  const srcW = Math.max(8, srcX1 - srcX);
  const srcH = Math.max(8, srcY1 - srcY);

  const scale = Math.min(1, maxSide / Math.max(srcW, srcH));
  const ctxW = Math.max(8, Math.min(maxSide, Math.round(srcW * scale)));
  const ctxH = Math.max(8, Math.min(maxSide, Math.round(srcH * scale)));
  const sx = ctxW / srcW;
  const sy = ctxH / srcH;

  const inX = Math.max(0, Math.min(ctxW - 6, Math.round((rx0 - srcX) * sx)));
  const inY = Math.max(0, Math.min(ctxH - 6, Math.round((ry0 - srcY) * sy)));
  const inW = Math.max(6, Math.min(ctxW - inX, Math.round(rw * sx)));
  const inH = Math.max(6, Math.min(ctxH - inY, Math.round(rh * sy)));

  return {srcX, srcY, srcW, srcH, ctxW, ctxH, inX, inY, inW, inH, scale};
}
