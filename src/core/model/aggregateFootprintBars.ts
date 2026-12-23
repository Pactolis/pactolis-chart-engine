import { bucketStart } from "../time.js";
import type { DataCompleteness, FootprintBar, FootprintCell } from "../types.js";

const COMPLETENESS_RANK: Readonly<Record<DataCompleteness, number>> = {
  complete: 0,
  provisional: 1,
  partial: 2,
};

const SOURCE_ORDER: readonly ("history" | "live" | "recovery")[] = ["history", "live", "recovery"];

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

  const ordered = [...baseBars].sort((a, b) => a.startTime - b.startTime);
  const groups = new Map<number, FootprintBar[]>();
  for (const bar of ordered) {
    const start = bucketStart(bar.startTime, targetIntervalMs);
    let group = groups.get(start);
    if (!group) {
      group = [];
      groups.set(start, group);
    }
    group.push(bar);
  }

  const sortedBuckets = [...groups.keys()].sort((a, b) => a - b);
  const bucketBaseCounts = options?.onBucketBaseCounts ? new Map<number, number>() : null;
  const result: FootprintBar[] = [];

  for (const start of sortedBuckets) {
    const group = groups.get(start)!;
    bucketBaseCounts?.set(start, group.length);
    const first = group[0]!;
    const last = group[group.length - 1]!;

    let high = first.high;
    let low = first.low;
    let volume = 0;
    let delta = 0;
    let count = 0;
    let hasLiqBuy = false;
    let liqBuy = 0;
    let hasLiqSell = false;
    let liqSell = 0;
    let deltaBySizeLen = 0;
    let hasRef = false;
    let completeness: DataCompleteness | undefined;
    const sourceSet = new Set<"history" | "live" | "recovery">();
    let hasSources = false;
    let maxUpdatedAt: number | undefined;
    const rawCells = new Map<number, FootprintCell>();

    for (const bar of group) {
      if (bar.high > high) high = bar.high;
      if (bar.low < low) low = bar.low;
      volume += bar.volume;
      delta += bar.delta;
      count += bar.count;
      if (bar.liquidationBuyVol !== undefined) {
        hasLiqBuy = true;
        liqBuy += bar.liquidationBuyVol;
      }
      if (bar.liquidationSellVol !== undefined) {
        hasLiqSell = true;
        liqSell += bar.liquidationSellVol;
      }
      if (bar.deltaBySize && bar.deltaBySize.length > deltaBySizeLen) {
        deltaBySizeLen = bar.deltaBySize.length;
      }
      if (bar.hasRef) hasRef = true;
      completeness = worstCompleteness(completeness, bar.completeness);
      if (bar.sources) {
        hasSources = true;
        for (const src of bar.sources) sourceSet.add(src);
      }
      if (bar.updatedAt !== undefined) {
        maxUpdatedAt = maxUpdatedAt === undefined ? bar.updatedAt : Math.max(maxUpdatedAt, bar.updatedAt);
      }
      for (const [priceBin, cell] of bar.cells) {
        const existing = rawCells.get(priceBin);
        if (!existing) {
          rawCells.set(priceBin, cloneCell(cell));
        } else {
          mergeCellInto(existing, cell);
        }
      }
    }

    if (options?.coverageComplete === false) {
      completeness = worstCompleteness(completeness, "partial");
    }

    const sortedCellKeys = [...rawCells.keys()].sort((a, b) => a - b);
    const cells = new Map<number, FootprintCell>();
    for (const priceBin of sortedCellKeys) {
      cells.set(priceBin, rawCells.get(priceBin)!);
    }

    let deltaBySize: number[] | undefined;
    if (deltaBySizeLen > 0) {
      deltaBySize = new Array<number>(deltaBySizeLen).fill(0);
      for (const bar of group) {
        if (!bar.deltaBySize) continue;
        for (let i = 0; i < bar.deltaBySize.length; i++) {
          deltaBySize[i]! += bar.deltaBySize[i]!;
        }
      }
    }

    const aggregated: FootprintBar = {
      startTime: start,
      open: first.open,
      high,
      low,
      close: last.close,
      volume,
      delta,
      count,
      cells,
      hasRef,
    };
    if (hasLiqBuy) aggregated.liquidationBuyVol = liqBuy;
    if (hasLiqSell) aggregated.liquidationSellVol = liqSell;
    if (deltaBySize) aggregated.deltaBySize = deltaBySize;
    if (completeness !== undefined) aggregated.completeness = completeness;
    if (hasSources) {
      aggregated.sources = SOURCE_ORDER.filter((src) => sourceSet.has(src));
    }
    if (maxUpdatedAt !== undefined) aggregated.updatedAt = maxUpdatedAt;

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
