import { bucketStart } from "../time.js";
import type { DataCompleteness, FootprintBar, FootprintCell } from "../types.js";

const COMPLETENESS_RANK: Readonly<Record<DataCompleteness, number>> = {
  complete: 0,
  provisional: 1,
  partial: 2,
};

function worstCompleteness(
  current: DataCompleteness | undefined,
  incoming: DataCompleteness | undefined,
): DataCompleteness | undefined {
  if (current === undefined) return incoming;
  if (incoming === undefined) return current;
  return COMPLETENESS_RANK[incoming] > COMPLETENESS_RANK[current] ? incoming : current;
}

function mergeCellInto(target: FootprintCell, incoming: FootprintCell): void {
  target.buyVol += incoming.buyVol;
  target.sellVol += incoming.sellVol;
  if (target.count !== undefined || incoming.count !== undefined) {
    target.count = (target.count ?? 0) + (incoming.count ?? 0);
  }
  if (target.buyCount !== undefined || incoming.buyCount !== undefined) {
    target.buyCount = (target.buyCount ?? 0) + (incoming.buyCount ?? 0);
  }
  if (target.sellCount !== undefined || incoming.sellCount !== undefined) {
    target.sellCount = (target.sellCount ?? 0) + (incoming.sellCount ?? 0);
  }
  if (target.liquidationBuyVol !== undefined || incoming.liquidationBuyVol !== undefined) {
    target.liquidationBuyVol = (target.liquidationBuyVol ?? 0) + (incoming.liquidationBuyVol ?? 0);
  }
  if (target.liquidationSellVol !== undefined || incoming.liquidationSellVol !== undefined) {
    target.liquidationSellVol = (target.liquidationSellVol ?? 0) + (incoming.liquidationSellVol ?? 0);
  }
}

function cloneCell(cell: FootprintCell): FootprintCell {
  const copy: FootprintCell = {
    priceBin: cell.priceBin,
    buyVol: cell.buyVol,
    sellVol: cell.sellVol,
  };
  if (cell.count !== undefined) copy.count = cell.count;
  if (cell.buyCount !== undefined) copy.buyCount = cell.buyCount;
  if (cell.sellCount !== undefined) copy.sellCount = cell.sellCount;
  if (cell.liquidationBuyVol !== undefined) copy.liquidationBuyVol = cell.liquidationBuyVol;
  if (cell.liquidationSellVol !== undefined) copy.liquidationSellVol = cell.liquidationSellVol;
  return copy;
}

export interface AggregateFootprintBarsOptions {
  baseIntervalMs?: number;
  coverageComplete?: boolean;
  onBucketBaseCounts?: (counts: Map<number, number>) => void;
}

const SOURCE_BIT_HISTORY = 1;
const SOURCE_BIT_LIVE = 2;
const SOURCE_BIT_RECOVERY = 4;

function sourceBit(src: "history" | "live" | "recovery"): number {
  if (src === "history") return SOURCE_BIT_HISTORY;
  if (src === "live") return SOURCE_BIT_LIVE;
  return SOURCE_BIT_RECOVERY;
}

function decodeSourceMask(mask: number): ("history" | "live" | "recovery")[] {
  const out: ("history" | "live" | "recovery")[] = [];
  if (mask & SOURCE_BIT_HISTORY) out.push("history");
  if (mask & SOURCE_BIT_LIVE) out.push("live");
  if (mask & SOURCE_BIT_RECOVERY) out.push("recovery");
  return out;
}

interface BucketAccumulator {
  barCount: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  delta: number;
  count: number;
  hasLiqBuy: boolean;
  liqBuy: number;
  hasLiqSell: boolean;
  liqSell: number;
  deltaBySize: number[] | undefined;
  hasRef: boolean;
  completeness: DataCompleteness | undefined;
  hasSources: boolean;
  sourceMask: number;
  maxUpdatedAt: number | undefined;
  cells: Map<number, FootprintCell>;
  lastCellBin: number;
  cellsSorted: boolean;
}

/**
 * Deterministically aggregates base-timeframe `FootprintBar` entries into
 * `targetIntervalMs` buckets aligned via `bucketStart`.
 *
 * Bars are sorted ascending by `startTime` before folding so input order never
 * affects OHLC, cell contents, or completeness.
 */
export function aggregateFootprintBars(
  baseBars: readonly FootprintBar[],
  targetIntervalMs: number,
  options?: AggregateFootprintBarsOptions,
): FootprintBar[] {
  if (!Number.isFinite(targetIntervalMs) || targetIntervalMs <= 0) {
    throw new RangeError("targetIntervalMs must be a positive finite number");
  }
  if (
    options?.baseIntervalMs !== undefined
    && (!Number.isFinite(options.baseIntervalMs) || options.baseIntervalMs <= 0)
  ) {
    throw new RangeError("baseIntervalMs must be a positive finite number");
  }
  if (baseBars.length === 0) {
    options?.onBucketBaseCounts?.(new Map());
    return [];
  }

  // Only copy + sort when input is not already non-decreasing by startTime.
  let alreadyOrdered = true;
  for (let i = 1; i < baseBars.length; i++) {
    if (baseBars[i]!.startTime < baseBars[i - 1]!.startTime) {
      alreadyOrdered = false;
      break;
    }
  }
  const ordered = alreadyOrdered ? baseBars : [...baseBars].sort((a, b) => a.startTime - b.startTime);

  const buckets = new Map<number, BucketAccumulator>();
  for (let bi = 0; bi < ordered.length; bi++) {
    const bar = ordered[bi]!;
    const start = bucketStart(bar.startTime, targetIntervalMs);
    let acc = buckets.get(start);
    if (!acc) {
      acc = {
        barCount: 0,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: 0,
        delta: 0,
        count: 0,
        hasLiqBuy: false,
        liqBuy: 0,
        hasLiqSell: false,
        liqSell: 0,
        deltaBySize: undefined,
        hasRef: false,
        completeness: undefined,
        hasSources: false,
        sourceMask: 0,
        maxUpdatedAt: undefined,
        cells: new Map<number, FootprintCell>(),
        lastCellBin: Number.NEGATIVE_INFINITY,
        cellsSorted: true,
      };
      buckets.set(start, acc);
    }
    acc.barCount++;
    if (bar.high > acc.high) acc.high = bar.high;
    if (bar.low < acc.low) acc.low = bar.low;
    acc.close = bar.close;
    acc.volume += bar.volume;
    acc.delta += bar.delta;
    acc.count += bar.count;
    if (bar.liquidationBuyVol !== undefined) {
      acc.hasLiqBuy = true;
      acc.liqBuy += bar.liquidationBuyVol;
    }
    if (bar.liquidationSellVol !== undefined) {
      acc.hasLiqSell = true;
      acc.liqSell += bar.liquidationSellVol;
    }
    if (bar.deltaBySize && bar.deltaBySize.length > 0) {
      const incomingSize = bar.deltaBySize;
      if (!acc.deltaBySize) {
        acc.deltaBySize = incomingSize.slice();
      } else {
        if (incomingSize.length > acc.deltaBySize.length) {
          const prevLen = acc.deltaBySize.length;
          acc.deltaBySize.length = incomingSize.length;
          for (let i = prevLen; i < incomingSize.length; i++) acc.deltaBySize[i] = 0;
        }
        for (let i = 0; i < incomingSize.length; i++) {
          acc.deltaBySize[i]! += incomingSize[i]!;
        }
      }
    }
    if (bar.hasRef) acc.hasRef = true;
    acc.completeness = worstCompleteness(acc.completeness, bar.completeness);
    if (bar.sources) {
      acc.hasSources = true;
      for (let i = 0; i < bar.sources.length; i++) {
        acc.sourceMask |= sourceBit(bar.sources[i]!);
      }
    }
    if (bar.updatedAt !== undefined) {
      acc.maxUpdatedAt = acc.maxUpdatedAt === undefined ? bar.updatedAt : Math.max(acc.maxUpdatedAt, bar.updatedAt);
    }
    for (const [priceBin, cell] of bar.cells) {
      const existing = acc.cells.get(priceBin);
      if (!existing) {
        if (acc.cellsSorted && priceBin < acc.lastCellBin) acc.cellsSorted = false;
        acc.lastCellBin = priceBin;
        acc.cells.set(priceBin, cloneCell(cell));
      } else {
        mergeCellInto(existing, cell);
      }
    }
  }

  const bucketBaseCounts = options?.onBucketBaseCounts ? new Map<number, number>() : null;
  const result: FootprintBar[] = [];

  // `ordered` is sorted ascending by startTime and `bucketStart` is monotone non-decreasing,
  // so `buckets` insertion order is already ascending.
  for (const [start, acc] of buckets) {
    bucketBaseCounts?.set(start, acc.barCount);
    let completeness = acc.completeness;
    if (options?.coverageComplete === false) {
      completeness = worstCompleteness(completeness, "partial");
    }

    let cells = acc.cells;
    if (!acc.cellsSorted) {
      const sortedKeys = [...acc.cells.keys()].sort((a, b) => a - b);
      cells = new Map<number, FootprintCell>();
      for (let i = 0; i < sortedKeys.length; i++) {
        const key = sortedKeys[i]!;
        cells.set(key, acc.cells.get(key)!);
      }
    }

    const aggregated: FootprintBar = {
      startTime: start,
      open: acc.open,
      high: acc.high,
      low: acc.low,
      close: acc.close,
      volume: acc.volume,
      delta: acc.delta,
      count: acc.count,
      cells,
      hasRef: acc.hasRef,
    };
    if (acc.hasLiqBuy) aggregated.liquidationBuyVol = acc.liqBuy;
    if (acc.hasLiqSell) aggregated.liquidationSellVol = acc.liqSell;
    if (acc.deltaBySize) aggregated.deltaBySize = acc.deltaBySize;
    if (completeness !== undefined) aggregated.completeness = completeness;
    if (acc.hasSources) aggregated.sources = decodeSourceMask(acc.sourceMask);
    if (acc.maxUpdatedAt !== undefined) aggregated.updatedAt = acc.maxUpdatedAt;

    result.push(aggregated);
  }

  if (bucketBaseCounts) options?.onBucketBaseCounts?.(bucketBaseCounts);
  return result;
}

function completenessPriority(value: DataCompleteness | undefined): number {
  return value === undefined ? 3 : COMPLETENESS_RANK[value];
}

export function shouldReplaceDedupedBar(existing: FootprintBar, incoming: FootprintBar): boolean {
  const existingUpdated = existing.updatedAt;
  const incomingUpdated = incoming.updatedAt;
  const hasExisting = typeof existingUpdated === "number" && Number.isFinite(existingUpdated);
  const hasIncoming = typeof incomingUpdated === "number" && Number.isFinite(incomingUpdated);
  if (hasExisting && hasIncoming && existingUpdated !== incomingUpdated) {
    return incomingUpdated > existingUpdated;
  }
  if (hasIncoming && !hasExisting) return true;
  if (hasExisting && !hasIncoming) return false;

  const existingRank = completenessPriority(existing.completeness);
  const incomingRank = completenessPriority(incoming.completeness);
  if (existingRank !== incomingRank) {
    return incomingRank < existingRank;
  }
  return true;
}

/**
 * Deduplicates base bars by `startTime` (preferring newer `updatedAt`, then better
 * `completeness`, then latest occurrence) before aggregating into `targetIntervalMs`
 * buckets. Prevents stale overlapping history batches from overwriting newer bars.
 */
export function dedupeAndAggregateFootprintBars(
  baseBars: readonly FootprintBar[],
  targetIntervalMs: number,
  options?: AggregateFootprintBarsOptions,
): FootprintBar[] {
  if (baseBars.length === 0) {
    options?.onBucketBaseCounts?.(new Map());
    return [];
  }
  const byStart = new Map<number, FootprintBar>();
  for (const bar of baseBars) {
    const existing = byStart.get(bar.startTime);
    if (!existing || shouldReplaceDedupedBar(existing, bar)) {
      byStart.set(bar.startTime, bar);
    }
  }
  return aggregateFootprintBars([...byStart.values()], targetIntervalMs, options);
}
