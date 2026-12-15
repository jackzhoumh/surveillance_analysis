import type {ModelGroup, ModelSortMode, ModelSpec} from '../contracts/types.ts';
import {pickVariantForSort} from './catalog-sort.ts';

export interface CatalogSizeIndex {
  onnxBySize: Map<number, ModelSpec[]>;
  liteBySize: Map<number, ModelSpec[]>;
  knownOnnxNames: Set<string>;
  knownLiteNames: Set<string>;
}

export interface PendingModelCandidate {
  path: string;
  file: File;
  lite: boolean;
  size: number;
  lastModified: number;
  candidateKeys: string[];
  candidates: ModelSpec[];
}

export function assetKeyForModel(modelId: string, lite: boolean): string {
  return lite ? 'lite:' + modelId : modelId;
}

export function buildCatalogSizeIndex(catalog: readonly ModelSpec[]): CatalogSizeIndex {
  const onnxBySize = new Map<number, ModelSpec[]>();
  const liteBySize = new Map<number, ModelSpec[]>();
  const knownOnnxNames = new Set<string>();
  const knownLiteNames = new Set<string>();
  for (const m of catalog) {
    if (m.byteLength !== undefined) {
      const list = onnxBySize.get(m.byteLength);
      if (list) list.push(m);
      else onnxBySize.set(m.byteLength, [m]);
    }
    if (m.filename) knownOnnxNames.add(m.filename);
    if (m.liteRt) {
      const list = liteBySize.get(m.liteRt.byteLength);
      if (list) list.push(m);
      else liteBySize.set(m.liteRt.byteLength, [m]);
      knownLiteNames.add(m.liteRt.filename);
    }
  }
  return {onnxBySize, liteBySize, knownOnnxNames, knownLiteNames};
}

/**
 * Compute an initial card capacity synchronously from viewport dimensions so the first modal paint
 * matches ResizeObserver's settled count without flashing or jumping pages.
 */
export function estimateCardCapacity(viewportWidth: number, viewportHeight: number): number {
  const modalInnerWidth = Math.min(1260, viewportWidth * 0.96) - 48;
  if (modalInnerWidth < 475) return 2;
  const cols = modalInnerWidth >= 932 ? 2 : 1;
  const availableHeight = Math.max(220, Math.min(viewportHeight * 0.82, 840) - 250);
  const estimatedRowHeight = 205;
  return Math.min(10, Math.max(2, cols * Math.max(1, Math.floor(availableHeight / estimatedRowHeight))));
}

/**
 * Build an ordered priority list of asset keys (`model.id` and `lite:${model.id}`) reflecting what
 * is currently displayed in the Models UI so visible cards/rows verify first.
 *
 * Tier 0: Currently visible models' active selected variant + its LiteRT companion.
 * Tier 1: Currently visible models' other quantization variants + their LiteRT companions.
 * Tier 2: Adjacent page's active selected variants + their LiteRT companions.
 * Tier 3: Remaining models in current sort order.
 */
export function visiblePriorityKeys(input: {
  sortedGroups: readonly ModelGroup[];
  pages: readonly (readonly ModelGroup[])[];
  page: number;
  viewMode: 'cards' | 'table';
  sortMode: ModelSortMode;
  activeId?: string;
  manualVariant?: Readonly<Record<string, string>>;
  tableVisibleRange?: readonly [number, number];
}): string[] {
  const {sortedGroups, pages, page, viewMode, sortMode, activeId, manualVariant, tableVisibleRange} =
    input;
  const keys: string[] = [];
  const seen = new Set<string>();
  const pushModel = (m: ModelSpec) => {
    if (!seen.has(m.id)) {
      seen.add(m.id);
      keys.push(m.id);
    }
    if (m.liteRt) {
      const lk = 'lite:' + m.id;
      if (!seen.has(lk)) {
        seen.add(lk);
        keys.push(lk);
      }
    }
  };
  const selectedOf = (g: ModelGroup) =>
    pickVariantForSort(g, sortMode, activeId, manualVariant?.[g.group]);

  const visibleGroups: readonly ModelGroup[] =
    viewMode === 'cards'
      ? (pages[page] ?? [])
      : sortedGroups.slice(
          Math.max(0, tableVisibleRange?.[0] ?? 0),
          Math.min(sortedGroups.length, tableVisibleRange?.[1] ?? 10),
        );

  // Tier 0: visible groups' selected variants + companions.
  for (const g of visibleGroups) pushModel(selectedOf(g));
  // Tier 1: visible groups' alternate quantizations + companions.
  for (const g of visibleGroups) {
    for (const v of g.variants) pushModel(v);
  }
  // Tier 2: adjacent pages' selected variants (cards) or next visible rows (table).
  if (viewMode === 'cards') {
    for (const adj of [pages[page + 1], pages[page - 1]]) {
      if (!adj) continue;
      for (const g of adj) pushModel(selectedOf(g));
    }
  } else {
    const end = Math.min(sortedGroups.length, tableVisibleRange?.[1] ?? 10);
    for (const g of sortedGroups.slice(end, Math.min(sortedGroups.length, end + 8))) {
      pushModel(selectedOf(g));
    }
  }
  // Tier 3: remaining catalog groups in current sort order.
  for (const g of sortedGroups) {
    pushModel(selectedOf(g));
    for (const v of g.variants) pushModel(v);
  }
  return keys;
}

/**
 * Pick the highest-priority pending candidate file dynamically before each hash slot.
 * Priority: explicitly selected dropdown path > lowest priority rank among candidateKeys > smaller file size.
 */
export function pickNextCandidate<T extends Pick<PendingModelCandidate, 'path' | 'size' | 'candidateKeys'>>(
  pending: readonly T[],
  priorityKeys: readonly string[],
  preferredPath?: string,
): number {
  if (!pending.length) return -1;
  const rankMap = new Map<string, number>();
  for (let i = 0; i < priorityKeys.length; i++) rankMap.set(priorityKeys[i], i);

  let bestIdx = 0;
  let bestScore = Infinity;
  let bestSize = Infinity;

  for (let i = 0; i < pending.length; i++) {
    const item = pending[i];
    if (preferredPath && item.path === preferredPath) return i;
    let rank = Number.MAX_SAFE_INTEGER;
    for (const k of item.candidateKeys) {
      const r = rankMap.get(k);
      if (r !== undefined && r < rank) rank = r;
    }
    if (rank < bestScore || (rank === bestScore && item.size < bestSize)) {
      bestIdx = i;
      bestScore = rank;
      bestSize = item.size;
    }
  }
  return bestIdx;
}
