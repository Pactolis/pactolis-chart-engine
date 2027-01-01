// Policy helpers for app-provided orderbook heatmap history markets, replay bounds, and bar provenance.
import { isOrderbookHeatmapHistoryMarket } from "../../core/orderbookHeatmap/settings.js";
import type {
  CanonicalHeatmapTailBar,
  OrderbookHeatmapBar,
  OrderbookHeatmapHistoryPredicate,
  OrderbookHeatmapStoredResolutionKind,
  OrderbookHeatmapStoredResolutionProvenance,
} from "./heatmapContracts.js";

/**
 * Resolves whether stored heatmap history fetching applies to `market`.
 * Falls back identically to `isOrderbookHeatmapHistoryMarket` when no predicate is provided.
 */
export function hasOrderbookHeatmapHistoryForMarket(
  market: string | null | undefined,
  predicate?: OrderbookHeatmapHistoryPredicate,
): boolean {
  if (!market) return false;
  if (predicate) return predicate(market) === true;
  return isOrderbookHeatmapHistoryMarket(market);
}

/**
 * Trims a deferred-replay bar map to at most `maxEntries`, dropping the entries furthest
 * in the future so upcoming bars nearest `replayTime` are always retained. Returns evicted timestamps.
 */
export function trimDeferredReplayBars<V>(map: Map<number, V>, maxEntries: number): number[] {
  if (map.size <= maxEntries) return [];
  const times = Array.from(map.keys()).sort((a, b) => b - a);
  const removeCount = map.size - maxEntries;
  const evicted = times.slice(0, removeCount);
  for (let i = 0; i < removeCount; i++) {
    map.delete(evicted[i]);
  }
  return evicted;
}

/** Removes and returns every entry in `map` with timestamp strictly less than `upperExclusive`. */
export function takeDueDeferredBars<V>(map: Map<number, V>, upperExclusive: number): V[] {
  const due: V[] = [];
  for (const [t, value] of map) {
    if (t >= upperExclusive) continue;
    map.delete(t);
    due.push(value);
  }
  return due;
}

/**
 * Sanitizes incoming history bars without filling missing/gap minutes as zero liquidity:
 * - Drops invalid/non-finite timestamps.
 * - Drops bars strictly at or after `replayTime` when replay is active (returned separately if needed).
 * - Deduplicates same-minute entries keeping the latest bar so overlapping reads never double-count.
 */
export function sanitizeHeatmapHistoryBars(
  bars: readonly OrderbookHeatmapBar[],
  replayActive: boolean,
  replayTime: number | null,
  fallbackUpperExclusive?: number,
): { allowed: OrderbookHeatmapBar[]; deferred: OrderbookHeatmapBar[] } {
  const byTime = new Map<number, OrderbookHeatmapBar>();
  const deferredByTime = new Map<number, OrderbookHeatmapBar>();
  const upperExclusive = replayActive
    ? (typeof replayTime === "number" && Number.isFinite(replayTime)
      ? replayTime
      : (fallbackUpperExclusive !== undefined && Number.isFinite(fallbackUpperExclusive)
        ? fallbackUpperExclusive
        : null))
    : null;

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    if (!bar || typeof bar.t !== "number" || !Number.isFinite(bar.t)) continue;
    if (upperExclusive !== null && bar.t >= upperExclusive) {
      deferredByTime.set(bar.t, bar);
      byTime.delete(bar.t);
      continue;
    }
    byTime.set(bar.t, bar);
  }

  return {
    allowed: Array.from(byTime.values()),
    deferred: Array.from(deferredByTime.values()),
  };
}

export interface HeatmapBarProvenanceInput {
  readonly source: "raw-live" | "canonical-tail" | "worker-chunk" | "rest-chunk";
  readonly bucketStep: number;
}

/** Computes stored bar resolution provenance and live-tail raw-copy RAM budget accounting. */
export function computeHeatmapResolutionProvenance(
  bars: ReadonlyMap<number, OrderbookHeatmapBar>,
  rawLiveBars: ReadonlyMap<number, OrderbookHeatmapBar>,
  barProvenance: ReadonlyMap<number, HeatmapBarProvenanceInput>,
  canonicalTailBars: ReadonlyMap<number, CanonicalHeatmapTailBar>,
  liveBarTimes: ReadonlySet<number>,
  maxLiveTailCells: number,
): OrderbookHeatmapStoredResolutionProvenance {
  let rawLiveCount = 0;
  let canonicalTailCount = 0;
  let workerChunkCount = 0;
  let restChunkCount = 0;
  let nonRawBars = 0;
  let coarsestNonRawStep: number | null = null;
  let barsCells = 0;
  let rawLiveCells = 0;

  for (const [t, bar] of bars) {
    barsCells += bar.cells.length;
    if (rawLiveBars.has(t)) {
      rawLiveCount++;
      continue;
    }
    nonRawBars++;
    const prov = barProvenance.get(t);
    const source = prov?.source ?? (canonicalTailBars.has(t) ? "canonical-tail" : "worker-chunk");
    const step = source === "canonical-tail" ? 25 : (prov && prov.bucketStep > 0 ? prov.bucketStep : null);
    if (source === "canonical-tail") canonicalTailCount++;
    else if (source === "rest-chunk") restChunkCount++;
    else workerChunkCount++;
    if (step !== null && (coarsestNonRawStep === null || step > coarsestNonRawStep)) {
      coarsestNonRawStep = step;
    }
  }

  for (const rawBar of rawLiveBars.values()) {
    rawLiveCells += rawBar.cells.length;
  }

  let totalLiveBudgetCells = rawLiveCells;
  for (const barTime of liveBarTimes) {
    const bar = bars.get(barTime);
    if (bar) totalLiveBudgetCells += bar.cells.length;
  }

  let kind: OrderbookHeatmapStoredResolutionKind;
  if (bars.size === 0 && rawLiveBars.size === 0) kind = "empty";
  else if (nonRawBars === 0) kind = "raw-lossless";
  else if (rawLiveCount > 0 || (canonicalTailCount > 0 && (workerChunkCount > 0 || restChunkCount > 0))) kind = "mixed";
  else if (canonicalTailCount > 0) kind = "canonical-25";
  else kind = "stored-bucketed";

  return {
    kind,
    losslessRebucket: nonRawBars === 0,
    hasNonRawBars: nonRawBars > 0,
    storedBucketStep: coarsestNonRawStep,
    totalBars: bars.size,
    rawLiveBars: rawLiveCount,
    canonicalTailBars: canonicalTailCount,
    workerChunkBars: workerChunkCount,
    restChunkBars: restChunkCount,
    nonRawBars,
    rawLiveCells,
    barsCells,
    totalLiveBudgetCells,
    maxLiveTailCells,
    rawEstimatedBytes: rawLiveBars.size * 64 + rawLiveCells * 48,
  };
}
