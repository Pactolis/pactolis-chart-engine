/** History window loading, explicit reconcile barrier, day patching, cell refill, and live OHLC seed coordinator. */
import { FootprintSeries } from "../../../core/model/footprint.js";
import { dedupeAndAggregateFootprintBars } from "../../../core/model/aggregateFootprintBars.js";
import { barEndTime, bucketEnd, bucketStart } from "../../../core/time.js";
import { selectBaseTimeframe } from "../../../core/timeframes.js";
import { FOOTPRINT_START_TIME, footprintEnabledAt } from "../../../core/footprintPolicy.js";
import { isFootprintSyncAllowed, recordFootprintSupport } from "../../../core/syncAllowlist.js";
import type { AggTrade, FootprintBar } from "../../../core/types.js";
import type { CandleCoverage, EnvelopeMeta } from "../../../core/envelope.js";
import {
  incrementPerformanceCounter,
  isPerformanceTelemetryEnabled,
  recordTelemetryJob,
} from "../../../core/performanceTelemetry.js";
import { snapshotFromSeries, type ChartDataSnapshot, type ChartDataUpdateEvent } from "../../../core/dataUpdateEvent.js";
import { createLoadTrace, logLoadTrace } from "../../../core/loadTrace.js";
import type { PipelineIntegrityReporter } from "../ChartDataPipelinePorts.js";
import type { RepairSnapshotInput } from "../LiveTradeRepairController.js";
import type { HistoryBatch, HistoryQuery } from "../historyContracts.js";
import {
  CELL_CHUNK_BARS,
  FIRST_CELL_CHUNK_BARS,
  HISTORY_MAX_WINDOW_BARS,
  HISTORY_MAX_WINDOW_CELLS,
  historyCellBudgetError,
  INDICATOR_WARMUP_MAX_BARS,
  planHistoryWindows,
  planIndicatorWarmupWindow,
  planTwoPhaseCellWindows,
  splitHistoryCellBudgetWindow,
  splitOversizedHistoryWindow,
} from "../historyWindowPolicy.js";
import { chartDataSource } from "../chartDataSource.js";
import { abortableDelay } from "../abortableDelay.js";
import { anySignal, cleanupAbortSignal, timeoutSignal } from "../../../core/abortSignal.js";
import { carryLiquidations, decimalTradeId, degradedByMismatchOnly, emptyCellMaps, keepsCells, withKeptCells } from "./recentCoverageRepair.js";
import { historyLoadBounds, planFastCandleWindows, type InitialCandlePrefetch } from "./initialCandlePrefetch.js";

export const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const M1_BASE_RETENTION_DAYS = 85;
const FILL_RETRY_COOLDOWN_MS = 5 * 60_000;
const FILL_REFRESH_POLL_MS = 1_500;
const FILL_REFRESH_TIMEOUT_MS = 90_000;
const LIVE_OHLC_REQUEST_TIMEOUT_MS = 20_000;

export interface LoadHistoryOpts {
  from: number;
  to: number;
  targetBars?: number;
  rebuildKlines?: boolean;
  preferCache?: boolean;
  signal?: AbortSignal;
  twoPhase?: boolean;
  /** Keep history newer than this completed-bar end out of the visible series (e.g. replay). */
  maxVisibleBarEnd?: number;
  /** Observe fetched bars without requiring them to be applied to the visible series. */
  onHistoryBars?: (bars: readonly FootprintBar[]) => void;
  /** The opening candle request started while the chart mounted (#547); used when it matches. */
  initialCandles?: InitialCandlePrefetch;
  /**
   * Indicator warm-up bars (CE #541). A two-phase load adds up to this many OHLC-only bars to the
   * left of `from`, within the warm-up budget; footprint cells are never requested for them.
   */
  indicatorWarmupBars?: number;
  /** Warm-up budget in bars; defaults to `INDICATOR_WARMUP_MAX_BARS`. */
  indicatorWarmupMaxBars?: number;
  /**
   * Footprint cell deferral (CE #549). Asked once phase 1 has applied its candles: true stops a
   * two-phase load there and keeps the phase-2 range as "cells not loaded" until
   * `loadDeferredCells` asks for part of it. Absent or false loads phase 2 as before.
   */
  deferFootprintCells?: () => boolean;
}

/** Phase-2 cells a two-phase load skipped (CE #549), waiting for a cell consumer. */
interface DeferredCellState {
  readonly generation: number;
  readonly market: string;
  readonly intervalMs: number;
  readonly fetchIntervalMs: number;
  readonly aggregationFactor: number;
  readonly isAggregated: boolean;
  /** Open bucket of the load: it and later buckets belong to the live stream. */
  readonly bootstrapFrom: number;
  readonly preferCache: boolean;
  readonly maxVisibleBarEnd?: number;
  readonly traceId: string | undefined;
  /** Inclusive millisecond ranges still without cells, oldest first. */
  pending: Array<{ from: number; to: number }>;
  /** Every cell window answered with complete coverage so far. */
  coverageComplete: boolean;
  degraded: boolean;
  /** No deferred load starts before this time after a failure. */
  retryAfter: number;
  /** Consecutive incomplete/degraded attempts per `${chunk.from}:${chunk.to}` chunk. */
  readonly incompleteChunkAttempts: Map<string, number>;
  /** Live trades of the pending bars, oldest first: an answer may not hold them yet (CE #783). */
  trades: AggTrade[];
}

/** Most trades kept for cells that are still to be read; past it the oldest, likeliest to be in the answer, go. */
export const DEFERRED_CELL_TRADE_CAP = 10_000;

/**
 * Watermark for evicted-cell restoration only: `gap`, `degraded`, `error`, or missing status
 * means the returned cells cannot be trusted to hold trades up to `projectionThroughId`, so
 * `runRestoreEvictedCells` falls back to volume matching. History reconcile and deferred-trade
 * planning still read `projectionThroughId` directly so already-applied trades are not
 * double-counted and newer trades are still queued.
 */
function usableFootprintWatermark(coverage: EnvelopeMeta["footprintCoverage"] | undefined): bigint | null {
  if (!coverage) return null;
  if (coverage.status !== "complete" && coverage.status !== "verified" && coverage.status !== "pending") return null;
  return decimalTradeId(coverage.projectionThroughId);
}

/** Pause after a failed deferred cell load before the next demand may ask again. */
const DEFERRED_CELL_RETRY_MS = 5_000;
/** Max consecutive incomplete/degraded attempts for one deferred chunk before abandoning it. */
const MAX_DEFERRED_INCOMPLETE_CHUNK_ATTEMPTS = 3;

/** True when the closed bar of `trade` still waits for its cells. */
function awaitsCells(state: DeferredCellState, trade: AggTrade): boolean {
  const bucket = bucketStart(trade.time, state.intervalMs);
  return bucket < state.bootstrapFrom && state.pending.some((range) => bucket >= range.from && bucket <= range.to);
}

/** Subtract an inclusive range from sorted inclusive ranges. */
function subtractRange(
  ranges: ReadonlyArray<{ from: number; to: number }>,
  from: number,
  to: number,
): Array<{ from: number; to: number }> {
  const next: Array<{ from: number; to: number }> = [];
  for (const range of ranges) {
    if (range.to < from || range.from > to) {
      next.push(range);
      continue;
    }
    if (range.from < from) next.push({ from: range.from, to: from - 1 });
    if (range.to > to) next.push({ from: to + 1, to: range.to });
  }
  return next;
}

/** OHLC-only warm-up history already on the series for one load generation (CE #541). */
interface IndicatorWarmupCoverage {
  generation: number;
  market: string;
  intervalMs: number;
  /** First bucket covered by warm-up fetches. */
  from: number;
  /** Oldest bar of the load the warm-up sits in front of. */
  before: number;
  /** Bars requested so far, after the budget; a short answer still counts, so it is not refetched. */
  bars: number;
}

export interface ExplicitHistoryReconcileState {
  generation: number;
  requestedFrom: number;
  requestedTo: number;
  bootstrapFrom: number;
  trades: AggTrade[];
  applied: Set<AggTrade>;
  deferred: Set<AggTrade>;
  liveAfterBarrier: Set<AggTrade>;
  watermark: bigint | null;
  candleCoverage: CandleCoverage | null;
  retiredWatermarks: Map<number, bigint>;
}

export function candleSnapshotOwnsBucket(
  coverage: CandleCoverage | null,
  market: string,
  bucket: number,
  interval: number,
): boolean {
  if (!coverage || coverage.schemaVersion !== 1 || coverage.source !== "binance-klines") return false;
  if (coverage.instrument !== market || coverage.ownership !== "snapshot" || coverage.status !== "verified") return false;
  if (!Number.isFinite(coverage.snapshotAt) || !Number.isFinite(coverage.closedThrough)) return false;
  if (!Number.isFinite(coverage.requestedFrom) || !Number.isFinite(coverage.requestedTo)) return false;
  const end = bucketEnd(bucket, interval);
  return bucket >= bucketStart(coverage.requestedFrom, interval)
    && bucket <= bucketStart(coverage.requestedTo, interval)
    && end - 1 <= coverage.closedThrough!;
}

function candleSnapshotOwnsRange(
  coverage: CandleCoverage | null | undefined,
  market: string,
  from: number,
  toExclusive: number,
  interval: number,
): boolean {
  if (!coverage || !(toExclusive > from)) return false;
  const lastBucketEnd = bucketEnd(bucketStart(toExclusive - 1, interval), interval);
  const effectiveFrom = Math.max(from, FOOTPRINT_START_TIME);
  return coverage.schemaVersion === 1
    && coverage.source === "binance-klines"
    && coverage.instrument === market
    && coverage.ownership === "snapshot"
    && coverage.status === "verified"
    && Number.isFinite(coverage.requestedFrom)
    && coverage.requestedFrom <= effectiveFrom
    && Number.isFinite(coverage.requestedTo)
    && coverage.requestedTo >= toExclusive - 1
    && Number.isFinite(coverage.snapshotAt)
    && Number.isFinite(coverage.closedThrough)
    && coverage.closedThrough! >= lastBucketEnd - 1;
}

export interface AggregatedBucketClassification {
  readonly candleVerified: boolean;
  /** The response as a whole cannot be trusted: a source fault, dropped bars or an unexplained `degraded`. */
  readonly metaDegraded: boolean;
  readonly missingBase: boolean;
  readonly protectExistingOhlcv: boolean;
  readonly cellsIncomplete: boolean;
}

/**
 * Decides whether one aggregated bucket of a response may replace the bar on the chart and
 * whether its cells are complete. Only a fault of the whole response protects every bucket. The
 * open candle or one mismatched minute also sets a response-wide flag (`provenance` "partial",
 * `degraded` + `mismatchedBars`), but the bars concerned carry their own `completeness`, which the
 * aggregation folds in; for the other buckets such a flag only matters when a base bar is missing.
 */
export function classifyAggregatedBucket(
  meta: EnvelopeMeta | undefined,
  market: string,
  bucket: number,
  intervalMs: number,
  baseCount: number,
  expectedBaseCount: number,
  includeFootprint = true,
  requestTo?: number,
): AggregatedBucketClassification {
  const bucketEndMs = bucketEnd(bucket, intervalMs);
  const isOpenBucket = requestTo !== undefined && bucketEndMs - 1 > requestTo;
  const candleVerified = candleSnapshotOwnsBucket(meta?.candleCoverage ?? null, market, bucket, intervalMs);
  const fc = meta?.footprintCoverage;
  const footprintStatusDegraded = includeFootprint
    && fc !== undefined
    && (fc.status === "degraded" || fc.status === "error");
  const mismatchOnly = degradedByMismatchOnly(meta);
  const metaDegraded = (Boolean(meta?.degraded) && !mismatchOnly)
    || meta?.candleCoverage?.status === "error"
    || (includeFootprint && meta?.footprint?.available === false)
    || (includeFootprint && (meta?.footprint?.droppedBars ?? 0) > 0)
    || footprintStatusDegraded
    || (meta?.provenance?.some((entry) => Boolean(entry.error)) ?? false);
  const flaggedPartial = mismatchOnly
    || (meta?.provenance?.some((entry) => entry.completeness === "partial") ?? false);
  const missingBase = !isOpenBucket && expectedBaseCount > 1 && baseCount < expectedBaseCount;
  const requiredCoveredThrough = isOpenBucket ? requestTo : bucketEndMs - 1;
  // `pending` means the proof stops before the end of the request (the open candle), not that the
  // covered part is in doubt: a bucket inside coveredFrom..coveredThrough is covered.
  const footprintUncovered = includeFootprint && fc !== undefined && !(
    (fc.status === "complete" || fc.status === "verified" || fc.status === "pending")
    && fc.coveredFrom !== null
    && fc.coveredThrough !== null
    && fc.coveredFrom <= bucket
    && fc.coveredThrough >= requiredCoveredThrough
  );
  const protectExistingOhlcv = metaDegraded || (missingBase && (!candleVerified || flaggedPartial));
  const cellsIncomplete = protectExistingOhlcv || footprintUncovered;
  return {
    candleVerified,
    metaDegraded,
    missingBase,
    protectExistingOhlcv,
    cellsIncomplete,
  };
}

/** True when `incoming` brings cells and `existing`'s are only the trades of a load that began without any (CE #778). */
function givesWayToCells(
  existing: FootprintBar,
  incoming: FootprintBar,
  startedEmpty: WeakSet<FootprintBar["cells"]>,
): boolean {
  return incoming.cells.size > 0 && startedEmpty.has(existing.cells);
}

/**
 * The bar a cell read puts in place of `existing`: `incoming`, or its candle around the cells that stay.
 * Only an aggregated read whose bar is `partial` can leave them (CE #766); `prepareAggregatedBars` marks
 * every bucket it cannot prove whole. Cells that give way to such a bar leave it their liquidations, and
 * its start is added to `carried`. `aggregated` is false for reads that apply as they come.
 */
function mergeCellBar(
  existing: FootprintBar | undefined,
  incoming: FootprintBar,
  aggregated: boolean,
  startedEmpty: WeakSet<FootprintBar["cells"]>,
  carried?: Set<number>,
): FootprintBar {
  if (!aggregated || incoming.completeness !== "partial" || !existing || existing.cells.size === 0) return incoming;
  if (keepsCells(existing, incoming) && !givesWayToCells(existing, incoming, startedEmpty)) return withKeptCells(existing, incoming);
  carryLiquidations(existing, incoming);
  carried?.add(incoming.startTime);
  return incoming;
}

export function samePriceStructure(previous: readonly FootprintBar[], next: readonly FootprintBar[]): boolean {
  if (previous.length !== next.length) return false;
  for (let i = 0; i < previous.length; i++) {
    const a = previous[i];
    const b = next[i];
    if (a.startTime !== b.startTime || a.open !== b.open || a.high !== b.high || a.low !== b.low || a.close !== b.close) return false;
  }
  return true;
}

/**
 * Strip every field the repair barrier owns, leaving the candle. `cells`, `deltaBySize`
 * and the bar-level liquidation volumes all accumulate from live trades only under the
 * barrier's `includeCells` gate (see core/model/footprint.ts), so each of them is the
 * trade-id repair snapshot's to supply — `deltaBySize` included, which otherwise feeds
 * size-bucketed CVD a distribution no repair has proven. Returns the bar untouched when
 * there is nothing to strip.
 */
export function candleOnlyBar(bar: FootprintBar): FootprintBar {
  if (
    bar.cells.size === 0
    && bar.deltaBySize === undefined
    && !bar.liquidationBuyVol
    && !bar.liquidationSellVol
  ) return bar;
  return {
    ...bar,
    cells: new Map(),
    deltaBySize: undefined,
    liquidationBuyVol: 0,
    liquidationSellVol: 0,
  };
}

export function lowerBoundByStartTime(bars: readonly FootprintBar[], target: number): number {
  let low = 0;
  let high = bars.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (bars[mid].startTime < target) low = mid + 1;
    else high = mid;
  }
  return low;
}

export interface HistoryLoadHost {
  readonly integrityReporter?: PipelineIntegrityReporter;
  notifyDataDegraded(degraded: boolean, detail: string, mismatchOnly?: boolean): void;
  readonly onHistoryCandlesReady: () => void;
  isDisposed(): boolean;
  getGeneration(): number;
  getMarket(): string;
  getIntervalMs(): number;
  getTimeframe?(): string;
  isBlockingCandleMaintenance(): boolean;
  beginExplicitHistory(range: { from: number; toExclusive: number }): number;
  finishExplicitHistory(token: number): boolean;
  cancelRecentFootprintCoverageRepair(): void;
  reportServerPriceStep(meta: EnvelopeMeta | undefined): void;
  getPendingTrades(): readonly AggTrade[];
  getPendingTradesCount(): number;
  filterPendingTrades(predicate: (trade: AggTrade) => boolean): void;
  enqueuePendingTrades(trades: readonly AggTrade[]): boolean;
  scheduleFlush(): void;
  cancelFlush(): void;
  beforeUpdateKeepsPlan(kind: ChartDataUpdateEvent["kind"], generation: number, owned?: () => boolean): boolean;
  emitUpdate(
    kind: ChartDataUpdateEvent["kind"],
    source: ChartDataUpdateEvent["source"],
    previous?: ChartDataSnapshot,
    metadata?: { priceChanged?: boolean },
  ): void;
  recordLastAppliedTradeTime(time: number): void;
  runPatchDayNow(from: number, toExclusive: number, generation: number): Promise<void>;
}

export class HistoryLoadCoordinator {
  private readonly series: FootprintSeries;
  historyController: AbortController | null = null;
  private indicatorWarmupController: AbortController | null = null;
  private indicatorWarmupCoverage: IndicatorWarmupCoverage | null = null;
  liveOhlcController: AbortController | null = null;
  liveOhlcPromise: Promise<void> | null = null;
  patchDayController: AbortController | null = null;
  patchDayChain: Promise<void> = Promise.resolve();
  readonly patchDayQueued = new Set<number>();
  fillCellsInFlightKey: string | null = null;
  readonly fillCellsAttempted = new Map<number, number>();
  lastPublishedDay: number | null = null;
  fillCellsController: AbortController | null = null;
  fillCellsPending: { from: number; to: number } | null = null;
  explicitHistoryReconcile: ExplicitHistoryReconcileState | null = null;

  activeHistoryTraceId: string | undefined;
  activeHistoryFootprintReceived = false;
  activeHistoryFootprintAvailable = true;
  activeHistoryFootprintCoverageComplete = false;
  activeHistoryCandleSourceGap: { from: number; to: number } | null = null;
  activeHistoryCoverageSeen = false;
  activeHistoryCoverageAllComplete = true;
  activeHistoryFootprintUncoveredFrom = Infinity;
  activeHistoryFootprintDegraded = false;
  activeHistoryFootprintDetail = "";
  activeHistoryErrorDetail = "";
  activeHistoryCandlesOnly = false;
  private deferredCells: DeferredCellState | null = null;
  /** `cells` maps that were empty when the load began or put their candle in: they hold only its live trades (CE #778). */
  private startedEmpty: WeakSet<FootprintBar["cells"]> = new WeakSet();
  private deferredCellsController: AbortController | null = null;
  private deferredCellsPromise: Promise<boolean> | null = null;
  private deferredCellsWanted: { from: number; to: number } | null = null;
  private restoreCellsController: AbortController | null = null;
  private restoreCellsInFlight: Promise<boolean> | null = null;
  private restoreCellsWantedPriority: Array<{ from: number; to: number }> | null = null;
  private restoreCellsWantedBudgeted: Array<{ from: number; to: number }> | null = null;
  private restoreCellsPendingSink: ((bars: readonly FootprintBar[]) => void) | null = null;
  private readonly restoreCellsAttempts = new Map<string, { count: number; retryAfter: number }>();
  private readonly seenRequestRanges = new Set<string>();
  private lastAggregatedPartialDiagAt = 0;

  constructor(private readonly host: HistoryLoadHost, series: FootprintSeries) {
    this.series = series;
  }

  private emitJob(
    phase: "aborted" | "applied",
    generation = this.host.getGeneration(),
  ): void {
    if (!isPerformanceTelemetryEnabled()) return;
    recordTelemetryJob("history", phase, {
      market: this.host.getMarket(),
      timeframe: this.host.getTimeframe?.() ?? String(this.host.getIntervalMs()),
      generation,
      reason: "history",
    });
  }

  private abortIfStale(generation: number, signal: AbortSignal): boolean {
    if (!this.host.isDisposed() && generation === this.host.getGeneration() && !signal.aborted) return false;
    this.emitJob("aborted", generation);
    return true;
  }

  private trackRange(market: string, intervalMs: number, from: number, to: number, includeFootprint: boolean): void {
    incrementPerformanceCounter("pipeline.history.request.total");
    const key = `${market}|${intervalMs}|${from}|${to}|${includeFootprint ? 1 : 0}`;
    if (this.seenRequestRanges.has(key)) {
      incrementPerformanceCounter("pipeline.history.request.repeated_range");
      return;
    }
    if (this.seenRequestRanges.size >= 512) this.seenRequestRanges.delete(this.seenRequestRanges.values().next().value!);
    this.seenRequestRanges.add(key);
  }

  private recordAggregatedPartialKept(
    keptCount: number,
    market: string,
    intervalMs: number,
    traceId = this.activeHistoryTraceId,
  ): void {
    if (keptCount <= 0) return;
    incrementPerformanceCounter("pipeline.history.aggregated_partial_kept", keptCount);
    const now = Date.now();
    if (now - this.lastAggregatedPartialDiagAt >= 60_000) {
      this.lastAggregatedPartialDiagAt = now;
      logLoadTrace(traceId, "pipeline.history.aggregated_partial_kept", {
        kept: keptCount,
        market,
        intervalMs,
      });
    }
  }

  private prepareAggregatedBars(
    receivedBars: readonly FootprintBar[],
    intervalMs: number,
    fetchIntervalMs: number,
    aggregationFactor: number,
    market: string,
    meta: EnvelopeMeta | undefined,
    includeFootprint: boolean,
    requestTo?: number,
  ): {
    bars: FootprintBar[];
    protectedBuckets: Set<number>;
    /** Buckets whose cells the response does not prove whole; includes every protected one. */
    incompleteBuckets: Set<number>;
  } {
    let bucketBaseCounts: Map<number, number> | undefined;
    const aggregated = dedupeAndAggregateFootprintBars(receivedBars, intervalMs, {
      baseIntervalMs: fetchIntervalMs,
      onBucketBaseCounts: (counts) => { bucketBaseCounts = counts; },
    });
    const protectedBuckets = new Set<number>();
    const incompleteBuckets = new Set<number>();
    const bars = aggregated.map((bar) => {
      const baseCount = bucketBaseCounts?.get(bar.startTime) ?? 0;
      const classification = classifyAggregatedBucket(
        meta,
        market,
        bar.startTime,
        intervalMs,
        baseCount,
        aggregationFactor,
        includeFootprint,
        requestTo,
      );
      if (classification.protectExistingOhlcv) protectedBuckets.add(bar.startTime);
      if (classification.cellsIncomplete) {
        incompleteBuckets.add(bar.startTime);
        if (bar.completeness !== "partial") {
          return { ...bar, completeness: "partial" as const };
        }
      }
      return bar;
    });
    return { bars, protectedBuckets, incompleteBuckets };
  }

  /**
   * Fold a response envelope's meta into pipeline state. `reportDegraded` is how a
   * caller says its meta does not speak for the panel's own data: the bookkeeping
   * below (footprint support, published day, server price step) still runs,
   * but the status-bar degraded badge is left alone.
   */
  readonly handleMeta = (meta: EnvelopeMeta | undefined, reportDegraded = true): void => {
    if (meta?.footprint?.available === false) this.activeHistoryFootprintAvailable = false;
    recordFootprintSupport(this.host.getMarket(), meta?.footprint?.allowed);
    const publishedThrough = meta?.footprint?.lastPublishedDay;
    if (typeof publishedThrough === "number" && publishedThrough >= 0) this.lastPublishedDay = publishedThrough;
    this.host.reportServerPriceStep(meta);
    if (!reportDegraded) return;
    if (meta?.degraded) {
      const errorEntries = (meta.provenance ?? []).filter((p): p is typeof p & { error: string } => Boolean(p.error));
      const droppedBars = meta.footprint?.droppedBars ?? 0;
      const reasonCode = meta.footprintCoverage?.reasonCode;
      const footprintParts = errorEntries.map((p) => (p.source && !p.error.includes(p.source) ? `${p.source}: ${p.error}` : p.error));
      if (droppedBars > 0) footprintParts.push(`Footprint dropped ${droppedBars} bars`);
      if (reasonCode && !footprintParts.some((part) => part.includes(reasonCode))) footprintParts.push(`Reason: ${reasonCode}`);
      this.activeHistoryFootprintDetail = footprintParts.join(" · ");
      const provenanceDetail = errorEntries.length > 1
        ? errorEntries.map((p) => (p.source && !p.error.includes(p.source) ? `${p.source}: ${p.error}` : p.error)).join(" · ")
        : errorEntries[0]?.error;
      const detail = provenanceDetail ?? (droppedBars > 0 ? `Footprint dropped ${droppedBars} bars` : (reasonCode ?? ""));
      this.host.notifyDataDegraded(true, detail, degradedByMismatchOnly(meta));
    } else {
      this.host.notifyDataDegraded(false, "");
    }
  };

  handleLiveBootstrapMeta(meta: EnvelopeMeta | undefined): void {
    recordFootprintSupport(this.host.getMarket(), meta?.footprint?.allowed);
    const publishedThrough = meta?.footprint?.lastPublishedDay;
    if (typeof publishedThrough === "number" && publishedThrough >= 0) this.lastPublishedDay = publishedThrough;
    this.host.reportServerPriceStep(meta);
  }

  cancelHistoryLoad(): void {
    if (this.historyController && !this.historyController.signal.aborted) {
      this.emitJob("aborted");
    }
    this.historyController?.abort();
    this.historyController = null;
  }

  cancelPatchDay(): void {
    this.patchDayController?.abort();
    this.patchDayController = null;
    this.resetPatchDayQueue();
  }

  cancelLiveBarOHLCRefresh(): void {
    this.liveOhlcController?.abort();
  }

  abortExplicitHistoryOverflow(): void {
    this.cancelHistoryLoad();
    this.explicitHistoryReconcile = null;
    this.host.integrityReporter?.report("pending", "EXPLICIT_HISTORY_RECONCILE_OVERFLOW");
  }

  markExplicitTradeApplied(trade: AggTrade): void {
    const explicit = this.explicitHistoryReconcile;
    if (explicit?.generation === this.host.getGeneration()) {
      const bucket = bucketStart(trade.time, this.host.getIntervalMs());
      if (bucket >= explicit.requestedFrom && bucket < explicit.bootstrapFrom) explicit.applied.add(trade);
    }
  }

  markRecentCoverageCompleted(from: number): void {
    if (from <= this.activeHistoryFootprintUncoveredFrom && this.activeHistoryCoverageSeen
      && this.activeHistoryFootprintAvailable && !this.activeHistoryFootprintDegraded) {
      this.activeHistoryFootprintCoverageComplete = true;
      this.activeHistoryFootprintDetail = "";
    }
  }

  resetForConfigChange(abortOnly: boolean): void {
    this.clearDeferredCells();
    this.cancelRestoreEvictedCells();
    if (abortOnly) {
      this.cancelHistoryLoad();
      this.cancelIndicatorWarmup();
      this.explicitHistoryReconcile = null;
      this.liveOhlcController?.abort();
      this.liveOhlcController = null;
      this.patchDayController?.abort();
      this.patchDayController = null;
      this.resetPatchDayQueue();
      this.fillCellsController?.abort();
      this.fillCellsController = null;
      this.fillCellsInFlightKey = null;
      this.fillCellsPending = null;
      return;
    }
    this.activeHistoryFootprintDetail = "";
    this.activeHistoryErrorDetail = "";
    this.resetCellFillState();
  }

  resetForPriceStep(): void {
    this.clearDeferredCells();
    this.cancelRestoreEvictedCells();
    this.historyController?.abort();
    this.cancelIndicatorWarmup();
    this.explicitHistoryReconcile = null;
    this.patchDayController?.abort();
    this.patchDayController = null;
    this.resetPatchDayQueue();
    this.activeHistoryFootprintDetail = "";
    this.activeHistoryErrorDetail = "";
    this.resetCellFillState();
  }

  dispose(): void {
    this.clearDeferredCells();
    this.cancelRestoreEvictedCells();
    this.historyController?.abort();
    this.historyController = null;
    this.cancelIndicatorWarmup();
    this.explicitHistoryReconcile = null;
    this.liveOhlcController?.abort();
    this.patchDayController?.abort();
    this.patchDayController = null;
    this.resetPatchDayQueue();
    this.fillCellsController?.abort();
    this.fillCellsController = null;
  }

  private cancelRestoreEvictedCells(): void {
    this.restoreCellsWantedPriority = null;
    this.restoreCellsWantedBudgeted = null;
    this.restoreCellsPendingSink = null;
    this.restoreCellsController?.abort();
    this.restoreCellsController = null;
    this.restoreCellsInFlight = null;
    this.restoreCellsAttempts.clear();
  }

  private queueRestoreRange(from: number, to: number, respectBudget: boolean): void {
    const list = (respectBudget ? this.restoreCellsWantedBudgeted : this.restoreCellsWantedPriority) ?? [];
    let mergedFrom = from;
    let mergedTo = to;
    const next: Array<{ from: number; to: number }> = [];
    for (const entry of list) {
      if (entry.to >= mergedFrom && entry.from <= mergedTo) {
        mergedFrom = Math.min(mergedFrom, entry.from);
        mergedTo = Math.max(mergedTo, entry.to);
      } else {
        next.push(entry);
      }
    }
    next.push({ from: mergedFrom, to: mergedTo });
    if (respectBudget) this.restoreCellsWantedBudgeted = next;
    else this.restoreCellsWantedPriority = next;
  }

  private resetPatchDayQueue(): void {
    this.patchDayQueued.clear();
    this.patchDayChain = Promise.resolve();
  }

  private resetCellFillState(): void {
    this.fillCellsController?.abort();
    this.fillCellsController = null;
    this.fillCellsInFlightKey = null;
    this.fillCellsPending = null;
    this.fillCellsAttempted.clear();
  }

  shouldDeferExplicitHistoryTrade(state: ExplicitHistoryReconcileState, trade: AggTrade): boolean {
    const bucket = bucketStart(trade.time, this.host.getIntervalMs());
    return bucket >= state.requestedFrom
      && bucket <= state.requestedTo
      && bucket < state.bootstrapFrom
      && this.series.get(bucket) === undefined;
  }

  async loadHistory(opts: LoadHistoryOpts): Promise<void> {
    this.host.cancelRecentFootprintCoverageRepair();
    this.cancelIndicatorWarmup();
    const intervalMs = this.host.getIntervalMs();
    const generation = this.host.getGeneration();
    const requestedFrom = bucketStart(opts.from, intervalMs);
    const bootstrapFrom = bucketStart(Date.now(), intervalMs);
    const token = this.host.beginExplicitHistory({ from: requestedFrom, toExclusive: bootstrapFrom });
    const historyReconcile: ExplicitHistoryReconcileState = {
      generation,
      requestedFrom,
      requestedTo: bucketStart(opts.to, intervalMs),
      bootstrapFrom,
      trades: this.host.getPendingTrades().filter((trade) => {
        const bucket = bucketStart(trade.time, intervalMs);
        return bucket >= requestedFrom && bucket < bootstrapFrom;
      }),
      applied: new Set(),
      deferred: new Set(),
      liveAfterBarrier: new Set(),
      watermark: null,
      candleCoverage: null,
      retiredWatermarks: new Map(),
    };
    for (const trade of historyReconcile.trades) {
      if (this.shouldDeferExplicitHistoryTrade(historyReconcile, trade)) historyReconcile.deferred.add(trade);
    }
    if (historyReconcile.deferred.size > 0) {
      this.host.filterPendingTrades((trade) => !historyReconcile.deferred.has(trade));
      if (this.host.getPendingTradesCount() === 0) this.host.cancelFlush();
    }
    this.explicitHistoryReconcile = historyReconcile;
    this.startedEmpty = emptyCellMaps(this.series.listReadonly());
    try {
      await this._loadHistory(opts);
    } catch (error) {
      if (!this.host.isDisposed() && historyReconcile.generation === this.host.getGeneration()) {
        this.activeHistoryErrorDetail = error instanceof Error ? error.message : String(error);
      }
      throw error;
    } finally {
      if (this.explicitHistoryReconcile === historyReconcile) this.explicitHistoryReconcile = null;
      if (historyReconcile.deferred.size > 0 && !this.host.isDisposed() && historyReconcile.generation === this.host.getGeneration()) {
        const deferred = [...historyReconcile.deferred];
        historyReconcile.deferred.clear();
        this.host.enqueuePendingTrades(deferred);
        if (this.host.getPendingTradesCount() > 0) this.host.scheduleFlush();
      }
      if (this.host.finishExplicitHistory(token)) this.historyController = null;
    }
  }

  private async _loadHistory(opts: LoadHistoryOpts): Promise<void> {
    if (this.host.isDisposed()) return;
    this.historyController?.abort();
    const controller = new AbortController();
    this.historyController = controller;
    const generation = this.host.getGeneration();
    const market = this.host.getMarket();
    const intervalMs = this.host.getIntervalMs();
    const bootstrapFrom = this.explicitHistoryReconcile?.generation === generation
      ? this.explicitHistoryReconcile.bootstrapFrom
      : bucketStart(Date.now(), intervalMs);
    const signal = opts.signal ? anySignal([opts.signal, controller.signal]) : controller.signal;
    try {
      await this._loadHistoryWithSignal(opts, generation, market, intervalMs, bootstrapFrom, signal);
    } finally {
      cleanupAbortSignal(signal);
    }
  }

  private async _loadHistoryWithSignal(
    opts: LoadHistoryOpts,
    generation: number,
    market: string,
    intervalMs: number,
    bootstrapFrom: number,
    signal: AbortSignal,
  ): Promise<void> {
    const rebuild = opts.rebuildKlines ?? false;
    const traceId = createLoadTrace(market, intervalMs);
    this.activeHistoryTraceId = traceId;
    // A new load owns the cells again: whatever an earlier load deferred is replaced by it.
    this.clearDeferredCells();
    this.activeHistoryFootprintReceived = false;
    this.activeHistoryFootprintAvailable = true;
    this.activeHistoryFootprintCoverageComplete = false;
    this.activeHistoryCandleSourceGap = null;
    this.activeHistoryCoverageSeen = false;
    this.activeHistoryCoverageAllComplete = true;
    this.activeHistoryFootprintUncoveredFrom = Infinity;
    this.activeHistoryFootprintDegraded = false;
    this.activeHistoryFootprintDetail = "";
    this.activeHistoryErrorDetail = "";
    logLoadTrace(traceId, "pipeline.history.begin", { from: opts.from, to: opts.to, twoPhase: !!opts.twoPhase, rebuild });
    let loadHasDegradedMeta = false;
    let loadDegradedMeta: EnvelopeMeta | undefined;
    const onHistoryMeta = (meta: EnvelopeMeta | undefined, trackCoverage = true): void => {
      // Metadata of a superseded or cancelled load belongs to no one; never let it reach the current one.
      if (this.host.isDisposed() || generation !== this.host.getGeneration() || signal.aborted) return;
      if (meta?.cache?.hit) incrementPerformanceCounter("pipeline.history.cache.hit");
      const state = this.explicitHistoryReconcile;
      if (state && state.generation === generation) {
        state.watermark = decimalTradeId(meta?.footprintCoverage?.projectionThroughId);
        state.candleCoverage = meta?.candleCoverage ?? null;
      }
      const hasError = (value: EnvelopeMeta | undefined): boolean => value?.provenance?.some((entry) => Boolean(entry.error)) ?? false;
      if (meta?.degraded) {
        if (!loadHasDegradedMeta || (!hasError(loadDegradedMeta) && hasError(meta))) loadDegradedMeta = meta;
        loadHasDegradedMeta = true;
      }
      if (trackCoverage) {
        const coverage = meta?.footprintCoverage;
        const coversRequest = coverage !== undefined
          && (coverage.status === "complete" || coverage.status === "verified")
          && coverage.coveredFrom !== null
          && coverage.coveredThrough !== null
          && coverage.coveredFrom <= coverage.requestedFrom
          && coverage.coveredThrough >= coverage.requestedTo;
        this.activeHistoryCoverageSeen = true;
        this.activeHistoryCoverageAllComplete &&= coversRequest;
        if (!coversRequest) {
          const tailOnly = coverage !== undefined && coverage.coveredFrom !== null && coverage.coveredThrough !== null
            && coverage.coveredFrom <= coverage.requestedFrom;
          const uncoveredFrom = tailOnly ? coverage.coveredThrough! + 1 : coverage?.requestedFrom ?? -Infinity;
          this.activeHistoryFootprintUncoveredFrom = Math.min(this.activeHistoryFootprintUncoveredFrom, uncoveredFrom);
        }
      }
      this.handleMeta(loadHasDegradedMeta ? loadDegradedMeta : meta);
    };
    // Direct-candle markets have no footprint to fetch: Phase 1's candles are the whole load.
    const candlesOnly = chartDataSource().isDirectCandleMarket(market);
    this.activeHistoryCandlesOnly = candlesOnly;
    const bounds = historyLoadBounds(opts.from, opts.to, intervalMs);
    const { fetchIntervalMs, aggregationFactor, isAggregated, effectiveFrom, effectiveTo, maxTargetBars } = bounds;
    const requestedToMax = isAggregated ? effectiveTo : opts.to;
    let fastPhaseComplete = false;
    let fastPhaseCoverageComplete = true;
    let fastPhaseOldestBarStart: number | null = null;
    if (opts.twoPhase) {
      let fastPhaseError: unknown;
      try {
        let emittedFast = false;
        const fastWindows = planFastCandleWindows({
          market, intervalMs, bounds,
          priceStep: this.series.config.priceStep, rebuild, preferCache: opts.preferCache,
          onMeta: (meta) => onHistoryMeta(meta, false), signal, traceId,
        });
        for (const [windowIndex, fastWindow] of fastWindows.entries()) {
          this._resetExplicitHistoryWatermark(generation);
          let fastWindowMeta: EnvelopeMeta | undefined;
          this.trackRange(market, fetchIntervalMs, fastWindow.from, fastWindow.to, false);
          const onFastMeta = (meta: EnvelopeMeta | undefined): void => {
            fastWindowMeta = meta;
            fastWindow.onMeta?.(meta);
          };
          const prefetch = windowIndex === 0 ? opts.initialCandles : undefined;
          const prefetched = prefetch?.matches(market, intervalMs, fetchIntervalMs, fastWindow) === true;
          if (prefetched) logLoadTrace(traceId, "pipeline.candles.prefetched", { from: fastWindow.from, to: fastWindow.to });
          const rawFastBars = prefetched
            ? await prefetch!.take(signal, onFastMeta)
            : await chartDataSource().fetchHistory({
              ...fastWindow,
              interval: fetchIntervalMs,
              onMeta: onFastMeta,
            });
          if (this.abortIfStale(generation, signal)) return;
          let fastProtectedBuckets: Set<number> | undefined;
          let fastBars: FootprintBar[];
          if (isAggregated) {
            const prepared = this.prepareAggregatedBars(
              rawFastBars,
              intervalMs,
              fetchIntervalMs,
              aggregationFactor,
              market,
              fastWindowMeta,
              false,
              fastWindow.to,
            );
            fastBars = prepared.bars;
            if (prepared.protectedBuckets.size > 0) fastProtectedBuckets = prepared.protectedBuckets;
          } else {
            fastBars = rawFastBars;
          }
          opts.onHistoryBars?.(fastBars.filter((bar) => bar.startTime <= requestedToMax));
          this._seedOpenBucketFromHistory(fastBars, bootstrapFrom, requestedToMax, opts.maxVisibleBarEnd);
          const replaceTo = Math.min(fastWindow.to, bootstrapFrom);
          if (replaceTo <= fastWindow.from) continue;
          if (!candleSnapshotOwnsRange(fastWindowMeta?.candleCoverage, market, fastWindow.from, replaceTo, intervalMs)) {
            fastPhaseCoverageComplete = false;
          }
          const replaceableBars = fastBars.filter((bar) => bar.startTime < bootstrapFrom
            && this._barWithinVisibleHistoryEnd(bar, intervalMs, opts.maxVisibleBarEnd));
          for (const bar of replaceableBars) {
            if (fastPhaseOldestBarStart === null || bar.startTime < fastPhaseOldestBarStart) {
              fastPhaseOldestBarStart = bar.startTime;
            }
          }
          if (!this._applyExplicitHistorySnapshot(
            fastWindow.from,
            replaceTo,
            replaceableBars,
            generation,
            emittedFast ? "history-patched" : "history-loaded",
            true,
            false,
            fastProtectedBuckets,
          )) return;
          logLoadTrace(traceId, "pipeline.candles.applied", { bars: replaceableBars.length, seriesBars: this.series.length });
          emittedFast = true;
        }
        fastPhaseComplete = true;
      } catch (error) {
        // Phase 2 remains authoritative.
        fastPhaseError = error;
      }
      if (fastPhaseComplete) {
        if (this.host.isDisposed() || generation !== this.host.getGeneration() || signal.aborted) return;
        this.host.onHistoryCandlesReady();
        const warmupBars = opts.indicatorWarmupBars ?? 0;
        if (warmupBars > 0 && fastPhaseOldestBarStart !== null && fastPhaseOldestBarStart - effectiveFrom <= intervalMs) {
          try {
            await this._applyIndicatorWarmupWithinLoad({
              market, intervalMs, fetchIntervalMs, isAggregated, aggregationFactor,
              before: fastPhaseOldestBarStart, warmupBars, maxBars: opts.indicatorWarmupMaxBars,
              generation, signal, traceId, onMeta: (meta) => onHistoryMeta(meta, false),
            });
          } catch {
            // Warm-up is best effort; the load itself is not affected.
            incrementPerformanceCounter("pipeline.history.warmup.error");
          }
          if (this.abortIfStale(generation, signal)) return;
        }
      }
      if (candlesOnly) {
        if (this.abortIfStale(generation, signal)) return;
        if (!fastPhaseComplete) throw fastPhaseError;
        this.activeHistoryFootprintDegraded = loadHasDegradedMeta && this.activeHistoryCandleSourceGap === null;
        this.emitJob("applied", generation);
        logLoadTrace(traceId, "pipeline.history.complete", { seriesBars: this.series.length });
        return;
      }
    }
    if (opts.twoPhase) {
      const phase2FloorRaw = effectiveTo >= FOOTPRINT_START_TIME ? Math.max(effectiveFrom, FOOTPRINT_START_TIME) : effectiveFrom;
      const phase2Floor = isAggregated ? bucketStart(phase2FloorRaw, intervalMs) : phase2FloorRaw;
      const phase2Base: HistoryQuery = {
        markets: [market],
        from: fastPhaseComplete && fastPhaseCoverageComplete && this.activeHistoryCandleSourceGap === null && fastPhaseOldestBarStart !== null
          ? Math.max(phase2Floor, fastPhaseOldestBarStart)
          : phase2Floor,
        to: effectiveTo,
        interval: intervalMs,
        priceStep: this.series.config.priceStep, reference: market,
        rebuild: false, preferCache: opts.preferCache ?? true, candleCoverage: "required", signal, traceId, consumeBatchRecords: 8,
      };
      const firstChunkTargetBars = isAggregated
        ? Math.max(1, Math.floor(FIRST_CELL_CHUNK_BARS / aggregationFactor))
        : FIRST_CELL_CHUNK_BARS;
      const cellChunkTargetBars = isAggregated
        ? Math.max(1, Math.floor(Math.min(CELL_CHUNK_BARS, HISTORY_MAX_WINDOW_BARS) / aggregationFactor))
        : CELL_CHUNK_BARS;
      // CE #549: nothing on the chart reads cells, so phase 1's candles are the whole load for now.
      // Only a complete phase 1 can stand in for phase 2; otherwise phase 2 stays authoritative.
      if (fastPhaseComplete && phase2Base.to >= phase2Base.from && opts.deferFootprintCells?.() === true) {
        if (this.abortIfStale(generation, signal)) return;
        this.deferredCells = {
          generation, market, intervalMs, fetchIntervalMs, aggregationFactor, isAggregated,
          bootstrapFrom,
          preferCache: opts.preferCache ?? true,
          maxVisibleBarEnd: opts.maxVisibleBarEnd,
          traceId,
          pending: [{ from: phase2Base.from, to: phase2Base.to }],
          coverageComplete: true,
          degraded: false,
          retryAfter: 0,
          incompleteChunkAttempts: new Map(),
          trades: [],
        };
        // The load's own trades: its reconcile state ends with it, the cells come later.
        for (const trade of this.explicitHistoryReconcile?.trades ?? []) this.holdDeferredTrade(trade);
        incrementPerformanceCounter("history.cells.deferred");
        this.activeHistoryFootprintDegraded = loadHasDegradedMeta && this.activeHistoryCandleSourceGap === null;
        this.emitJob("applied", generation);
        logLoadTrace(traceId, "pipeline.history.cells_deferred", { from: phase2Base.from, to: phase2Base.to, seriesBars: this.series.length });
        logLoadTrace(traceId, "pipeline.history.complete", { seriesBars: this.series.length });
        return;
      }
      const chunkWindows = planTwoPhaseCellWindows(phase2Base, firstChunkTargetBars, cellChunkTargetBars);
      let chunkIndex = 0;
      while (chunkWindows.length) {
        const chunk = chunkWindows.shift()!;
        let chunkEmitted = false;
        const receivedBars: FootprintBar[] = [];
        const receivedBarCellCounts: number[] = [];
        let receivedCells = 0;
        let windowMeta: EnvelopeMeta | undefined;
        try {
          this._resetExplicitHistoryWatermark(generation);
          this.trackRange(market, fetchIntervalMs, chunk.from, chunk.to, true);
          await chartDataSource().streamHistory({
            ...chunk,
            interval: fetchIntervalMs,
            onMeta: (meta) => { windowMeta = meta; },
          }, async ({ bars, cellCount, barCellCounts }: HistoryBatch) => {
            if (this.host.isDisposed() || generation !== this.host.getGeneration() || signal.aborted) return;
            receivedBars.push(...bars);
            receivedBarCellCounts.push(...(barCellCounts ?? bars.map((bar) => bar.cells.size)));
            receivedCells += cellCount ?? bars.reduce((sum, bar) => sum + bar.cells.size, 0);
          });
        } catch (error) {
          if (this.abortIfStale(generation, signal)) return;
          throw error;
        }
        if (this.abortIfStale(generation, signal)) return;
        const budgetError = historyCellBudgetError(windowMeta);
        if (budgetError) {
          const split = splitHistoryCellBudgetWindow(chunk);
          if (!split) { onHistoryMeta(windowMeta); if (this.host.isDisposed() || generation !== this.host.getGeneration() || signal.aborted) return; throw new Error(budgetError); }
          if (split.older) chunkWindows.unshift(split.older);
          chunkWindows.unshift(split.newest);
          continue;
        }
        if (receivedCells > HISTORY_MAX_WINDOW_CELLS || receivedBars.length > HISTORY_MAX_WINDOW_BARS) {
          const split = splitOversizedHistoryWindow(chunk, receivedBars, receivedBarCellCounts, receivedCells);
          if (split.older) chunkWindows.unshift(split.older);
          chunkWindows.unshift(split.newest);
          continue;
        }
        let phase2ProtectedBuckets: Set<number> | undefined;
        let aggregatedBars: FootprintBar[];
        if (isAggregated) {
          const prepared = this.prepareAggregatedBars(
            receivedBars,
            intervalMs,
            fetchIntervalMs,
            aggregationFactor,
            market,
            windowMeta,
            true,
            chunk.to,
          );
          aggregatedBars = prepared.bars;
          if (prepared.protectedBuckets.size > 0) phase2ProtectedBuckets = prepared.protectedBuckets;
        } else {
          aggregatedBars = receivedBars;
        }
        opts.onHistoryBars?.(aggregatedBars.filter((bar) => bar.startTime <= requestedToMax));
        onHistoryMeta(windowMeta);
        // The meta callback may re-enter (server step correction -> setPriceStep)
        // and restart this load; a superseded stack must not mutate the new epoch.
        if (this.abortIfStale(generation, signal)) return;
        if (aggregatedBars.length) {
          const replaceableBars = aggregatedBars.filter((bar) => bar.startTime < bootstrapFrom
            && this._barWithinVisibleHistoryEnd(bar, intervalMs, opts.maxVisibleBarEnd));
          if (replaceableBars.length) {
            const batchFrom = replaceableBars[0].startTime;
            const batchTo = bucketEnd(replaceableBars[replaceableBars.length - 1]!.startTime, intervalMs);
            const hasAppliedFootprintCells = isAggregated
              ? replaceableBars.some((bar) => !phase2ProtectedBuckets?.has(bar.startTime) && bar.cells.size > 0)
              : receivedCells > 0;
            if (hasAppliedFootprintCells) this.activeHistoryFootprintReceived = true;
            if (!this._applyExplicitHistorySnapshot(
              batchFrom,
              batchTo,
              replaceableBars,
              generation,
              "history-patched",
              false,
              true,
              phase2ProtectedBuckets,
              isAggregated,
            )) return;
            logLoadTrace(traceId, "pipeline.footprint.applied", {
              bars: replaceableBars.length, cells: receivedCells, newestChunk: chunkIndex === 0, seriesBars: this.series.length,
            });
          }
          chunkEmitted = true;
        }
        if (!chunkEmitted) {
          const wipeTo = Math.min(chunk.to, bootstrapFrom);
          if (wipeTo > chunk.from) {
            if (!this._applyExplicitHistorySnapshot(chunk.from, wipeTo, [], generation, "history-patched", false, true)) return;
          }
        }
        chunkIndex++;
      }
      this.activeHistoryFootprintCoverageComplete = this.activeHistoryCoverageSeen
        && this.activeHistoryCoverageAllComplete && this.activeHistoryFootprintAvailable && !loadHasDegradedMeta;
      this.activeHistoryFootprintDegraded = loadHasDegradedMeta && this.activeHistoryCandleSourceGap === null;
      this.emitJob("applied", generation);
      logLoadTrace(traceId, "pipeline.history.complete", { seriesBars: this.series.length });
      return;
    }
    let emitted = false;
    const queue = planHistoryWindows({
      markets: [market], from: effectiveFrom, to: effectiveTo, interval: intervalMs,
      priceStep: this.series.config.priceStep, reference: market,
      rebuild, preferCache: opts.preferCache, candleCoverage: "required", signal, onMeta: onHistoryMeta, traceId, consumeBatchRecords: 8,
    }, maxTargetBars);
    try {
      while (queue.length) {
        if (this.abortIfStale(generation, signal)) return;
        const window = queue.shift()!;
        const receivedBars: FootprintBar[] = [];
        const receivedBarCellCounts: number[] = [];
        let receivedCells = 0;
        let windowMeta: EnvelopeMeta | undefined;
        this._resetExplicitHistoryWatermark(generation);
        this.trackRange(market, fetchIntervalMs, window.from, window.to, true);
        await chartDataSource().streamHistory({
          ...window,
          interval: fetchIntervalMs,
          onMeta: (meta) => { windowMeta = meta; },
        }, async ({ bars, cellCount, barCellCounts }: HistoryBatch) => {
          if (this.host.isDisposed() || generation !== this.host.getGeneration() || signal.aborted) return;
          receivedBars.push(...bars);
          receivedBarCellCounts.push(...(barCellCounts ?? bars.map((bar) => bar.cells.size)));
          receivedCells += cellCount ?? bars.reduce((sum, bar) => sum + bar.cells.size, 0);
        });
        if (this.abortIfStale(generation, signal)) return;
        const budgetError = historyCellBudgetError(windowMeta);
        if (budgetError) {
          const split = splitHistoryCellBudgetWindow(window);
          if (!split) { onHistoryMeta(windowMeta); if (this.host.isDisposed() || generation !== this.host.getGeneration() || signal.aborted) return; throw new Error(budgetError); }
          if (split.older) queue.unshift(split.older);
          queue.unshift(split.newest);
          continue;
        }
        if (receivedCells > HISTORY_MAX_WINDOW_CELLS || receivedBars.length > HISTORY_MAX_WINDOW_BARS) {
          const split = splitOversizedHistoryWindow(window, receivedBars, receivedBarCellCounts, receivedCells);
          if (split.older) queue.unshift(split.older);
          queue.unshift(split.newest);
          continue;
        }
        let singlePhaseProtectedBuckets: Set<number> | undefined;
        let aggregatedBars: FootprintBar[];
        if (isAggregated) {
          const prepared = this.prepareAggregatedBars(
            receivedBars,
            intervalMs,
            fetchIntervalMs,
            aggregationFactor,
            market,
            windowMeta,
            true,
            window.to,
          );
          aggregatedBars = prepared.bars;
          if (prepared.protectedBuckets.size > 0) singlePhaseProtectedBuckets = prepared.protectedBuckets;
        } else {
          aggregatedBars = receivedBars;
        }
        opts.onHistoryBars?.(aggregatedBars.filter((bar) => bar.startTime <= requestedToMax));
        onHistoryMeta(windowMeta);
        if (this.abortIfStale(generation, signal)) return;
        this._seedOpenBucketFromHistory(aggregatedBars, bootstrapFrom, requestedToMax, opts.maxVisibleBarEnd);
        if (!aggregatedBars.length) continue;
        const replaceableBars = aggregatedBars.filter((bar) => bar.startTime < bootstrapFrom
          && this._barWithinVisibleHistoryEnd(bar, intervalMs, opts.maxVisibleBarEnd));
        if (!replaceableBars.length) continue;
        const batchFrom = replaceableBars[0].startTime;
        const batchTo = bucketEnd(replaceableBars[replaceableBars.length - 1]!.startTime, intervalMs);
        if (!this._applyExplicitHistorySnapshot(
          batchFrom,
          batchTo,
          replaceableBars,
          generation,
          emitted ? "history-patched" : "history-loaded",
          false,
          emitted,
          singlePhaseProtectedBuckets,
          isAggregated,
        )) return;
        const hasAppliedFootprintCells = isAggregated
          ? replaceableBars.some((bar) => !singlePhaseProtectedBuckets?.has(bar.startTime) && bar.cells.size > 0)
          : receivedCells > 0;
        if (hasAppliedFootprintCells) this.activeHistoryFootprintReceived = true;
        logLoadTrace(traceId, "pipeline.footprint.applied", { bars: replaceableBars.length, cells: receivedCells, seriesBars: this.series.length });
        emitted = true;
      }
    } catch (error) {
      if (this.abortIfStale(generation, signal)) return;
      throw error;
    }
    if (this.host.isDisposed() || generation !== this.host.getGeneration() || signal.aborted) return;
    if (!emitted) {
      const wipeTo = Math.min(effectiveTo, bootstrapFrom);
      if (wipeTo > effectiveFrom) {
        if (!this._applyExplicitHistorySnapshot(effectiveFrom, wipeTo, [], generation, "history-loaded", false, false)) return;
      }
    }
    this.activeHistoryFootprintCoverageComplete = this.activeHistoryCoverageSeen
      && this.activeHistoryCoverageAllComplete && this.activeHistoryFootprintAvailable && !loadHasDegradedMeta;
    this.activeHistoryFootprintDegraded = loadHasDegradedMeta && this.activeHistoryCandleSourceGap === null;
    this.emitJob("applied", generation);
    logLoadTrace(traceId, "pipeline.history.complete", { seriesBars: this.series.length });
  }

  private _barWithinVisibleHistoryEnd(
    bar: FootprintBar,
    intervalMs: number,
    maxVisibleBarEnd?: number,
  ): boolean {
    return maxVisibleBarEnd === undefined || barEndTime(bar, intervalMs) <= maxVisibleBarEnd;
  }

  private _seedOpenBucketFromHistory(
    bars: readonly FootprintBar[],
    bootstrapFrom: number,
    requestedTo: number,
    maxVisibleBarEnd?: number,
  ): void {
    const openBars = bars.filter((bar) => bar.startTime >= bootstrapFrom
      && bar.startTime <= requestedTo
      && this._barWithinVisibleHistoryEnd(bar, this.host.getIntervalMs(), maxVisibleBarEnd)).map(candleOnlyBar);
    if (openBars.length === 0) return;
    const applied = this.applyLiveBarSeed(openBars, {
      market: this.host.getMarket(),
      intervalMs: this.host.getIntervalMs(),
      from: bootstrapFrom,
      observedAt: Date.now(),
      fillMissingOnly: true,
    });
    if (applied.length > 0) {
      logLoadTrace(this.activeHistoryTraceId, "pipeline.open_bucket.seeded", { buckets: applied.length, source: "history" });
    }
  }

  async refreshLiveBarOHLC(): Promise<void> {
    if (this.host.isDisposed() || this.host.isBlockingCandleMaintenance()) return;
    if (this.liveOhlcPromise) return this.liveOhlcPromise;
    const controller = new AbortController();
    this.liveOhlcController = controller;
    const generation = this.host.getGeneration();
    const market = this.host.getMarket();
    const intervalMs = this.host.getIntervalMs();
    const run = async (): Promise<void> => {
      const baseSpec = selectBaseTimeframe(intervalMs);
      const fetchIntervalMs = baseSpec?.baseMs ?? intervalMs;
      const isAggregated = (baseSpec?.factor ?? 1) > 1;
      const to = Date.now();
      const from = isAggregated ? bucketStart(to - intervalMs * 2, intervalMs) : to - intervalMs * 2;
      const timeoutSig = timeoutSignal(LIVE_OHLC_REQUEST_TIMEOUT_MS);
      const requestSignal = anySignal([controller.signal, timeoutSig]);
      try {
        const rawBars = await chartDataSource().fetchSharedLiveOhlc({
          markets: [market], from, to, interval: fetchIntervalMs,
          priceStep: this.series.config.priceStep, reference: market,
          rebuild: true, includeFootprint: false, purpose: "maintenance",
          signal: requestSignal,
        });
        if (this.host.isDisposed() || controller.signal.aborted || generation !== this.host.getGeneration()) return;
        const bars = isAggregated ? dedupeAndAggregateFootprintBars(rawBars, intervalMs) : rawBars;
        const previous = snapshotFromSeries(this.series);
        const liveStart = bucketStart(Date.now(), intervalMs);
        for (const bar of bars) {
          if (bar.startTime === liveStart && this.series.get(bar.startTime) === undefined) {
            this.series.upsertBar(bar);
            continue;
          }
          this.series.reassertOHLC(bar.startTime, bar.open, bar.high, bar.low);
        }
        this.host.emitUpdate("history-patched", "history", previous);
      } catch {
        // Best effort.
      } finally {
        cleanupAbortSignal(requestSignal);
        cleanupAbortSignal(timeoutSig);
      }
    };
    const promise = run().finally(() => {
      if (this.liveOhlcController === controller) this.liveOhlcController = null;
      if (this.liveOhlcPromise === promise) this.liveOhlcPromise = null;
    });
    this.liveOhlcPromise = promise;
    return promise;
  }

  applyLiveBarSeed(
    bars: readonly FootprintBar[],
    opts: {
      market: string;
      intervalMs: number;
      from: number;
      observedAt: number;
      fillMissingOnly?: boolean;
      generation?: number;
    },
  ): number[] {
    const market = this.host.getMarket();
    const intervalMs = this.host.getIntervalMs();
    if (
      this.host.isDisposed()
      || opts.market !== market
      || opts.intervalMs !== intervalMs
      || (opts.generation !== undefined && opts.generation !== this.host.getGeneration())
    ) {
      return [];
    }
    const liveStart = bucketStart(Date.now(), intervalMs);
    const applicable = bars.filter((bar) => bar.startTime >= opts.from
      && bar.startTime <= liveStart
      && bucketStart(bar.startTime, intervalMs) === bar.startTime
      && !(opts.fillMissingOnly && this.series.get(bar.startTime) !== undefined));
    if (applicable.length === 0) return [];

    const previous = snapshotFromSeries(this.series);
    if (!this.host.beforeUpdateKeepsPlan("history-patched", this.host.getGeneration())) return [];
    const applied: number[] = [];
    const ohlcBefore = new Map<number, [number, number, number, number]>();
    for (const bar of applicable) {
      const existing = this.series.get(bar.startTime);
      if (existing && !ohlcBefore.has(bar.startTime)) {
        ohlcBefore.set(bar.startTime, [existing.open, existing.high, existing.low, existing.close]);
      }
      if (!existing) {
        if (!this.series.upsertBar(bar)) continue;
      } else {
        this.series.reassertOHLC(bar.startTime, bar.open, bar.high, bar.low, {
          close: bar.close,
          preferIncomingClose: opts.observedAt >= (existing.updatedAt ?? 0),
          observedAt: opts.observedAt,
        });
      }
      applied.push(bar.startTime);
    }
    let priceChanged = false;
    for (const startTime of applied) {
      const before = ohlcBefore.get(startTime);
      const after = this.series.get(startTime);
      if (before === undefined || after === undefined
        || after.open !== before[0] || after.high !== before[1]
        || after.low !== before[2] || after.close !== before[3]) {
        priceChanged = true;
        break;
      }
    }
    this.host.emitUpdate("history-patched", "history", previous, { priceChanged });
    return applied;
  }

  async patchDay(dayTs: number): Promise<void> {
    if (this.host.isDisposed()) return;
    const iv = this.host.getIntervalMs();
    const dayStart = bucketStart(dayTs, DAY_MS);
    const from = iv < DAY_MS ? dayStart : bucketStart(dayTs, iv);
    const toExclusive = iv < DAY_MS ? dayStart + DAY_MS : bucketEnd(from, iv);
    if (this.patchDayQueued.has(from)) return this.patchDayChain;
    this.patchDayQueued.add(from);
    const generation = this.host.getGeneration();
    const run = this.patchDayChain
      .then(() => this.host.runPatchDayNow(from, toExclusive, generation))
      .finally(() => { this.patchDayQueued.delete(from); });
    // The caller sees this day's failure; the queue does not, or every later patch would be skipped.
    this.patchDayChain = run.catch(() => undefined);
    return run;
  }

  async _patchDayNow(from: number, toExclusive: number, generation: number): Promise<void> {
    if (this.host.isDisposed() || generation !== this.host.getGeneration()) return;
    const iv = this.host.getIntervalMs();
    const market = this.host.getMarket();
    const baseSpec = selectBaseTimeframe(iv);
    const fetchIntervalMs = baseSpec?.baseMs ?? iv;
    const isAggregated = (baseSpec?.factor ?? 1) > 1;
    const controller = new AbortController();
    this.patchDayController = controller;
    let bars: FootprintBar[];
    let degraded = false;
    let coverage: CandleCoverage | null = null;
    try {
      const rawBars = await chartDataSource().collectHistory({
        markets: [market], from, to: Math.max(from, toExclusive - 1), interval: fetchIntervalMs,
        priceStep: this.series.config.priceStep, reference: market,
        rebuild: iv >= DAY_MS, signal: controller.signal,
        onMeta: (meta) => {
          if (meta?.degraded || meta?.candleCoverage?.status === "error") degraded = true;
          if (meta?.candleCoverage) coverage = meta.candleCoverage;
          this.handleMeta(meta);
        },
      });
      bars = isAggregated ? dedupeAndAggregateFootprintBars(rawBars, iv) : rawBars;
    } catch {
      if (this.patchDayController === controller) this.patchDayController = null;
      return;
    }
    if (this.patchDayController !== controller) return;
    this.patchDayController = null;
    if (this.host.isDisposed() || generation !== this.host.getGeneration() || controller.signal.aborted) return;
    const ordered = this.series.listReadonly();
    const firstInDay = lowerBoundByStartTime(ordered, from);
    const lastInDay = lowerBoundByStartTime(ordered, toExclusive);
    const previousBars = firstInDay < lastInDay ? ordered.slice(firstInDay, lastInDay) : [];
    if (degraded) return;
    const providedStarts = new Set<number>();
    for (const bar of bars) {
      providedStarts.add(bar.startTime);
    }
    const closedTo = Math.min(toExclusive, bucketStart(Date.now(), iv));
    if (bars.length === 0 && previousBars.length > 0
      && !previousBars.some((bar) => candleSnapshotOwnsBucket(coverage, market, bar.startTime, iv))
      && !(closedTo > from && this.host.getPendingTrades().some((trade) => {
        const bucket = bucketStart(trade.time, iv);
        return bucket >= from && bucket < closedTo
          && candleSnapshotOwnsBucket(coverage, market, bucket, iv);
      }))) {
      return;
    }
    const previous = snapshotFromSeries(this.series);
    if (!this.host.beforeUpdateKeepsPlan("history-patched", generation)) return;
    const orderedNow = this.series.listReadonly();
    const firstInDayNow = lowerBoundByStartTime(orderedNow, from);
    const lastInDayNow = lowerBoundByStartTime(orderedNow, toExclusive);
    const currentBars = firstInDayNow < lastInDayNow ? orderedNow.slice(firstInDayNow, lastInDayNow) : [];
    const replacementByStart = new Map<number, FootprintBar>();
    for (const bar of bars) {
      replacementByStart.set(bar.startTime, bar);
    }
    for (const existing of currentBars) {
      if (replacementByStart.has(existing.startTime)) continue;
      if (candleSnapshotOwnsBucket(coverage, market, existing.startTime, iv)) continue;
      replacementByStart.set(existing.startTime, existing);
    }
    const merged = [...replacementByStart.values()].sort((a, b) => a.startTime - b.startTime);
    const priceChanged = !samePriceStructure(currentBars, merged);
    if (closedTo > from && this.host.getPendingTradesCount() > 0) {
      this.host.filterPendingTrades((trade) => {
        const bucket = bucketStart(trade.time, iv);
        if (bucket >= from && bucket < closedTo && !providedStarts.has(bucket)
          && !candleSnapshotOwnsBucket(coverage, market, bucket, iv)) return true;
        return bucket < from || bucket >= closedTo;
      });
    }
    this.series.replaceRange(from, toExclusive, merged);
    this.host.emitUpdate("history-patched", "history", previous, { priceChanged });
  }

  fillMissingCells(from: number, to: number): void {
    if (this.host.isDisposed() || !(to > from)) return;
    if (this.fillCellsInFlightKey !== null) {
      this.fillCellsPending = { from, to };
      return;
    }
    const intervalMs = this.host.getIntervalMs();
    const baseSpec = selectBaseTimeframe(intervalMs);
    const fetchIntervalMs = baseSpec?.baseMs ?? intervalMs;
    const market = this.host.getMarket();
    const dayFrom = bucketStart(from, DAY_MS);
    const todayStart = bucketStart(Date.now(), DAY_MS);
    const publishedThrough = this.lastPublishedDay ?? todayStart - DAY_MS;
    const dayToExclusive = Math.min(bucketEnd(Math.max(from, to - 1), DAY_MS), publishedThrough + DAY_MS);
    if (dayToExclusive <= dayFrom) return;
    let effectiveFrom = dayFrom;
    if (fetchIntervalMs < HOUR_MS) {
      const m1RetentionStart = todayStart - M1_BASE_RETENTION_DAYS * DAY_MS;
      effectiveFrom = Math.max(effectiveFrom, m1RetentionStart);
      if (dayToExclusive <= effectiveFrom) return;
    }
    if (!footprintEnabledAt(effectiveFrom) || !isFootprintSyncAllowed(market)) return;
    const reqFrom = this.firstUnsyncedFillDay(effectiveFrom, dayToExclusive);
    if (reqFrom === null) return;
    const reqTo = Math.min(reqFrom + DAY_MS, dayToExclusive);
    const key = `${reqFrom}-${reqTo}`;
    if (this.fillCellsInFlightKey === key) return;
    this.fillCellsAttempted.set(reqFrom, Date.now());
    this.fillCellsInFlightKey = key;
    const controller = new AbortController();
    this.fillCellsController = controller;
    const generation = this.host.getGeneration();
    void (async () => {
      await chartDataSource().startRefresh([market], fetchIntervalMs, this.series.config.priceStep, market, reqFrom, reqTo, controller.signal);
      await this._awaitRefreshIdle(controller.signal);
      for (let day = reqFrom; day < reqTo; day += DAY_MS) {
        if (this.host.isDisposed() || generation !== this.host.getGeneration() || controller.signal.aborted) return;
        await this.patchDay(day);
      }
    })().catch(() => undefined).finally(() => {
      if (this.fillCellsInFlightKey === key) this.fillCellsInFlightKey = null;
      if (this.fillCellsController === controller) this.fillCellsController = null;
      const pending = this.fillCellsPending ?? { from, to };
      this.fillCellsPending = null;
      if (!this.host.isDisposed() && !controller.signal.aborted && generation === this.host.getGeneration()) {
        this.fillMissingCells(pending.from, pending.to);
      }
    });
  }

  private _fillRetryDue(dayStart: number): boolean {
    const attemptedAt = this.fillCellsAttempted.get(dayStart);
    return attemptedAt === undefined || Date.now() - attemptedAt >= FILL_RETRY_COOLDOWN_MS;
  }

  private firstUnsyncedFillDay(from: number, toExclusive: number): number | null {
    const bars = this.series.listReadonly();
    let barIndex = lowerBoundByStartTime(bars, from);
    for (let dayStart = from; dayStart < toExclusive; dayStart += DAY_MS) {
      const retryDue = this._fillRetryDue(dayStart);
      const dayEnd = dayStart + DAY_MS;
      while (barIndex < bars.length && bars[barIndex].startTime < dayEnd) {
        const bar = bars[barIndex++];
        if (
          retryDue
          && bar.cells.size === 0
          && !this.series.isBarCellsEvicted(bar.startTime)
          && (bar.volume > 0 || bar.count > 0)
        ) return dayStart;
      }
    }
    return null;
  }

  private async _awaitRefreshIdle(signal: AbortSignal): Promise<void> {
    const deadline = Date.now() + FILL_REFRESH_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (this.host.isDisposed() || signal.aborted) return;
      const status = await chartDataSource().fetchRefreshStatus(signal);
      if (status.state !== "running") return;
      if (!(await abortableDelay(FILL_REFRESH_POLL_MS, signal))) return;
    }
  }

  hasUnsyncedBars(from: number, to: number): boolean {
    const bars = this.series.listReadonly();
    for (let i = lowerBoundByStartTime(bars, from); i < bars.length && bars[i].startTime < to; i++) {
      const bar = bars[i];
      if (bar.cells.size === 0 && !this.series.isBarCellsEvicted(bar.startTime) && (bar.volume > 0 || bar.count > 0)) return true;
    }
    return false;
  }

  /**
   * Restores memory-evicted footprint cells for `[from, to]` via normal history reads
   * (`includeFootprint: true`) without triggering upstream `startRefresh`.
   * - Single-flight: never aborts an in-flight restore on pan/zoom; new ranges merge into
   *   `restoreCellsWanted` and run right after the active request settles.
   *   Aborts only on `dispose`, market, interval, or price-step change.
   * - Requests only evicted sub-ranges (`evictedCellRangesIn`)
   * - Bounds retries with cooldown on empty responses or errors (never rejects)
   * - Aggregates base timeframe responses with `prepareAggregatedBars`
   * - Writes cells only (`restoreBarCells`), keeping OHLCV and `endTime` untouched
   */
  restoreEvictedCells(from: number, to: number, options?: { respectBudget?: boolean }): Promise<boolean> {
    if (this.host.isDisposed() || !(to >= from) || this.series.evictedCellBarCount === 0) {
      return Promise.resolve(false);
    }
    if (this.historyController || this.explicitHistoryReconcile) return Promise.resolve(false);
    const respectBudget = options?.respectBudget === true;
    if (this.restoreCellsInFlight) {
      if (this.series.hasEvictedCellsInRange(from, to)) {
        this.queueRestoreRange(from, to, respectBudget);
      }
      return this.restoreCellsInFlight;
    }
    return this.runRestoreEvictedCells([{ from, to }], undefined, respectBudget);
  }

  /**
   * Replay variant: restores memory-evicted cells into `sink` without mutating the series.
   */
  restoreEvictedCellsInto(sink: (bars: readonly FootprintBar[]) => void): Promise<boolean> {
    const len = this.series.length;
    if (this.host.isDisposed() || len === 0 || this.series.evictedCellBarCount === 0) return Promise.resolve(false);
    if (this.restoreCellsInFlight) {
      this.restoreCellsPendingSink = sink;
      return this.restoreCellsInFlight;
    }
    const first = this.series.timeOfIndex(0);
    const last = this.series.timeOfIndex(len - 1);
    return this.runRestoreEvictedCells([{ from: first, to: last }], sink, false);
  }

  private collectEligibleEvictedPieces(
    ranges: ReadonlyArray<{ from: number; to: number }>,
    market: string,
    intervalMs: number,
    priceStep: number,
    now: number,
  ): Array<{ from: number; to: number }> {
    const MAX_RESTORE_ATTEMPTS = 3;
    const seen = new Set<string>();
    const pieces: Array<{ from: number; to: number }> = [];
    for (const r of ranges) {
      if (!(r.to >= r.from)) continue;
      for (const p of this.series.evictedCellRangesIn(r.from, r.to)) {
        const key = `${market}|${intervalMs}|${priceStep}|${p.from}|${p.to}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const prev = this.restoreCellsAttempts.get(key);
        if (prev && (prev.count >= MAX_RESTORE_ATTEMPTS || now < prev.retryAfter)) continue;
        pieces.push(p);
      }
    }
    pieces.sort((a, b) => a.from - b.from);
    return pieces;
  }

  private runRestoreEvictedCells(
    ranges: ReadonlyArray<{ from: number; to: number }>,
    sink: ((bars: readonly FootprintBar[]) => void) | undefined,
    respectBudget: boolean,
  ): Promise<boolean> {
    if (this.host.isDisposed() || this.series.evictedCellBarCount === 0) {
      return Promise.resolve(false);
    }
    if (!sink && (this.historyController || this.explicitHistoryReconcile)) return Promise.resolve(false);

    const market = this.host.getMarket();
    const intervalMs = this.host.getIntervalMs();
    const priceStep = this.series.config.priceStep;
    const generation = this.host.getGeneration();
    const RESTORE_RETRY_COOLDOWN_MS = 15_000;

    const pieces = this.collectEligibleEvictedPieces(ranges, market, intervalMs, priceStep, Date.now());
    if (pieces.length === 0) return Promise.resolve(false);

    const baseSpec = selectBaseTimeframe(intervalMs);
    const fetchIntervalMs = baseSpec?.baseMs ?? intervalMs;
    const aggregationFactor = baseSpec?.factor ?? 1;
    const isAggregated = aggregationFactor > 1 && fetchIntervalMs < intervalMs;

    const controller = new AbortController();
    this.restoreCellsController = controller;
    const signal = controller.signal;

    const task = (async (): Promise<boolean> => {
      const restoredBars: FootprintBar[] = [];
      /** The newest trade each bar's answer holds, where it says so (CE #857). */
      const through = new Map<number, bigint>();
      for (const piece of pieces) {
        if (this.host.isDisposed() || signal.aborted || generation !== this.host.getGeneration()) {
          return false;
        }
        const key = `${market}|${intervalMs}|${priceStep}|${piece.from}|${piece.to}`;
        const queryTo = isAggregated ? bucketEnd(piece.to, intervalMs) - 1 : piece.to;
        const received: FootprintBar[] = [];
        let windowMeta: EnvelopeMeta | undefined;
        try {
          await chartDataSource().streamHistory({
            markets: [market],
            from: piece.from,
            to: queryTo,
            interval: fetchIntervalMs,
            priceStep,
            reference: market,
            includeFootprint: true,
            rebuild: false,
            preferCache: true,
            candleCoverage: "required",
            signal,
            onMeta: (meta) => { windowMeta = meta; },
          }, async ({ bars }: HistoryBatch) => {
            if (this.host.isDisposed() || signal.aborted || generation !== this.host.getGeneration()) return;
            received.push(...bars);
          });
        } catch {
          if (signal.aborted || this.host.isDisposed() || generation !== this.host.getGeneration()) {
            return false;
          }
          const prev = this.restoreCellsAttempts.get(key) ?? { count: 0, retryAfter: 0 };
          this.restoreCellsAttempts.set(key, {
            count: prev.count + 1,
            retryAfter: Date.now() + RESTORE_RETRY_COOLDOWN_MS,
          });
          continue;
        }

        if (this.host.isDisposed() || signal.aborted || generation !== this.host.getGeneration()) {
          return false;
        }

        let candidateBars: FootprintBar[];
        if (isAggregated) {
          const prepared = this.prepareAggregatedBars(
            received,
            intervalMs,
            fetchIntervalMs,
            aggregationFactor,
            market,
            windowMeta,
            true,
            queryTo,
          );
          candidateBars = prepared.bars.filter(
            (bar) => !prepared.protectedBuckets.has(bar.startTime) && bar.cells.size > 0,
          );
        } else {
          candidateBars = received.filter((bar) => bar.cells.size > 0);
        }

        const matched = candidateBars.filter((bar) => this.series.isBarCellsEvicted(bar.startTime));
        if (matched.length === 0) {
          const prev = this.restoreCellsAttempts.get(key) ?? { count: 0, retryAfter: 0 };
          this.restoreCellsAttempts.set(key, {
            count: prev.count + 1,
            retryAfter: Date.now() + RESTORE_RETRY_COOLDOWN_MS,
          });
          continue;
        }
        this.restoreCellsAttempts.delete(key);
        restoredBars.push(...matched);
        const watermark = usableFootprintWatermark(windowMeta?.footprintCoverage);
        if (watermark !== null) for (const bar of matched) through.set(bar.startTime, watermark);
      }

      if (restoredBars.length === 0 || this.host.isDisposed() || signal.aborted || generation !== this.host.getGeneration()) {
        return false;
      }
      if (sink) {
        sink(this.series.withLateCellTrades(restoredBars, through));
        return true;
      }
      const previous = snapshotFromSeries(this.series);
      const count = this.series.restoreBarCells(
        restoredBars,
        { through, ...(respectBudget ? { maxCells: this.series.maxFootprintCells } : {}) },
      );
      if (count === 0) return false;
      this.host.emitUpdate("history-patched", "history", previous, { priceChanged: false });
      return true;
    })().catch(() => false).finally(() => {
      if (this.restoreCellsController === controller) this.restoreCellsController = null;
      if (this.restoreCellsInFlight === task) this.restoreCellsInFlight = null;
      if (signal.aborted || this.host.isDisposed() || generation !== this.host.getGeneration()) return;
      if (this.series.evictedCellBarCount === 0) {
        this.restoreCellsWantedPriority = null;
        this.restoreCellsWantedBudgeted = null;
        this.restoreCellsPendingSink = null;
        return;
      }
      const pendingSink = this.restoreCellsPendingSink;
      this.restoreCellsPendingSink = null;
      if (pendingSink) {
        const len = this.series.length;
        if (len > 0) {
          void this.runRestoreEvictedCells(
            [{ from: this.series.timeOfIndex(0), to: this.series.timeOfIndex(len - 1) }],
            pendingSink,
            false,
          );
        }
        return;
      }
      if (this.historyController || this.explicitHistoryReconcile) return;
      const priority = this.restoreCellsWantedPriority;
      if (priority && priority.length > 0) {
        this.restoreCellsWantedPriority = null;
        void this.runRestoreEvictedCells(priority, undefined, false);
        return;
      }
      const budgeted = this.restoreCellsWantedBudgeted;
      if (budgeted && budgeted.length > 0) {
        this.restoreCellsWantedBudgeted = null;
        void this.runRestoreEvictedCells(budgeted, undefined, true);
      }
    });

    this.restoreCellsInFlight = task;
    return task;
  }

  private _resetExplicitHistoryWatermark(generation: number): void {
    const state = this.explicitHistoryReconcile;
    if (state && state.generation === generation) {
      state.watermark = null;
      state.candleCoverage = null;
    }
  }

  cancelIndicatorWarmup(): void {
    this.indicatorWarmupController?.abort();
    this.indicatorWarmupController = null;
  }

  /** Warm-up bars already loaded for the current generation (CE #541); 0 when none. */
  indicatorWarmupLoadedBars(): number {
    const coverage = this.indicatorWarmupCoverage;
    if (!coverage || coverage.generation !== this.host.getGeneration()
      || coverage.market !== this.host.getMarket() || coverage.intervalMs !== this.host.getIntervalMs()) return 0;
    return coverage.bars;
  }

  private warmupBudget(maxBars: number | undefined, aggregationFactor: number): number {
    const budget = Number.isFinite(maxBars) && maxBars! > 0 ? Math.min(maxBars!, INDICATOR_WARMUP_MAX_BARS) : INDICATOR_WARMUP_MAX_BARS;
    // An aggregated interval is fetched in its base bars; keep that inside one window.
    return Math.max(1, Math.min(Math.floor(budget), Math.floor(HISTORY_MAX_WINDOW_BARS / Math.max(1, aggregationFactor))));
  }

  private async fetchIndicatorWarmupBars(input: {
    market: string;
    fetchIntervalMs: number;
    intervalMs: number;
    isAggregated: boolean;
    from: number;
    to: number;
    signal: AbortSignal;
    traceId?: string;
    onMeta?: (meta: EnvelopeMeta | undefined) => void;
  }): Promise<FootprintBar[]> {
    this.trackRange(input.market, input.fetchIntervalMs, input.from, input.to, false);
    incrementPerformanceCounter("pipeline.history.warmup.request");
    const raw = await chartDataSource().fetchHistory({
      markets: [input.market],
      from: input.from,
      to: input.to,
      interval: input.fetchIntervalMs,
      priceStep: this.series.config.priceStep,
      reference: input.market,
      rebuild: false,
      includeFootprint: false,
      preferCache: true,
      candleCoverage: "required",
      signal: input.signal,
      traceId: input.traceId,
      onMeta: input.onMeta,
    });
    const bars = input.isAggregated ? dedupeAndAggregateFootprintBars(raw, input.intervalMs) : raw;
    return bars.filter((bar) => bar.startTime >= input.from && bar.startTime <= input.to);
  }

  /**
   * Phase-1 warm-up inside a two-phase load: OHLC-only bars in front of the loaded window,
   * applied through the load's own reconcile state.
   */
  private async _applyIndicatorWarmupWithinLoad(input: {
    market: string;
    intervalMs: number;
    fetchIntervalMs: number;
    isAggregated: boolean;
    aggregationFactor: number;
    before: number;
    warmupBars: number;
    maxBars?: number;
    generation: number;
    signal: AbortSignal;
    traceId?: string;
    onMeta: (meta: EnvelopeMeta | undefined) => void;
  }): Promise<void> {
    const window = planIndicatorWarmupWindow(
      input.before,
      input.intervalMs,
      input.warmupBars,
      this.warmupBudget(input.maxBars, input.aggregationFactor),
    );
    if (!window) return;
    this._resetExplicitHistoryWatermark(input.generation);
    const bars = await this.fetchIndicatorWarmupBars({
      market: input.market,
      fetchIntervalMs: input.fetchIntervalMs,
      intervalMs: input.intervalMs,
      isAggregated: input.isAggregated,
      from: window.from,
      to: window.to,
      signal: input.signal,
      traceId: input.traceId,
      onMeta: input.onMeta,
    });
    if (this.host.isDisposed() || input.generation !== this.host.getGeneration() || input.signal.aborted) return;
    // notifyBefore: bars land in front of the series, so a panned viewport is re-anchored by time.
    if (!this._applyExplicitHistorySnapshot(window.from, window.to + 1, bars, input.generation, "history-patched", true, true)) return;
    this.indicatorWarmupCoverage = {
      generation: input.generation,
      market: input.market,
      intervalMs: input.intervalMs,
      from: window.from,
      before: input.before,
      bars: window.bars,
    };
    incrementPerformanceCounter("pipeline.history.warmup.applied", bars.length);
    if (input.traceId) logLoadTrace(input.traceId, "pipeline.warmup.applied", { bars: bars.length, requested: window.requestedBars, truncated: window.truncated });
  }

  /**
   * Adds OHLC-only warm-up bars in front of the loaded history after the load (CE #541), e.g.
   * when an indicator's definition loads later or a new indicator needs more history. It never
   * runs alongside a history load and never requests footprint cells. Resolves to true when it
   * applied bars.
   */
  async loadIndicatorWarmup(warmupBars: number, maxBars?: number): Promise<boolean> {
    if (this.host.isDisposed() || this.historyController || this.explicitHistoryReconcile) return false;
    if (!(warmupBars > 0) || this.series.length === 0) return false;
    const market = this.host.getMarket();
    const intervalMs = this.host.getIntervalMs();
    const generation = this.host.getGeneration();
    const baseSpec = selectBaseTimeframe(intervalMs);
    const fetchIntervalMs = baseSpec?.baseMs ?? intervalMs;
    const aggregationFactor = baseSpec?.factor ?? 1;
    const budget = this.warmupBudget(maxBars, aggregationFactor);
    const wanted = Math.min(Math.ceil(warmupBars), budget);
    const loaded = this.indicatorWarmupLoadedBars();
    if (loaded >= wanted) return false;
    const coverage = loaded > 0 ? this.indicatorWarmupCoverage! : null;
    const oldest = this.series.listReadonly()[0]!.startTime;
    // Step back from what is already covered; the bars still wanted are the difference.
    const before = coverage ? Math.min(coverage.from, oldest) : oldest;
    const window = planIndicatorWarmupWindow(before, intervalMs, wanted - loaded, budget - loaded);
    if (!window) return false;
    this.indicatorWarmupController?.abort();
    const controller = new AbortController();
    this.indicatorWarmupController = controller;
    try {
      const bars = await this.fetchIndicatorWarmupBars({
        market, fetchIntervalMs, intervalMs, isAggregated: aggregationFactor > 1,
        from: window.from, to: window.to, signal: controller.signal,
      });
      if (this.host.isDisposed() || controller.signal.aborted || generation !== this.host.getGeneration()
        || this.historyController || this.explicitHistoryReconcile) return false;
      const first = this.series.listReadonly()[0];
      // Only bars strictly older than everything on the series: nothing here can meet live trades.
      const limit = first ? first.startTime : window.to + 1;
      const older = bars.filter((bar) => bar.startTime < limit);
      this.indicatorWarmupCoverage = {
        generation, market, intervalMs,
        from: window.from,
        before: coverage?.before ?? oldest,
        bars: loaded + window.bars,
      };
      if (older.length === 0) return false;
      // Bars land in front of the series: let the viewport anchor itself by time first.
      if (!this.host.beforeUpdateKeepsPlan("history-patched", generation)) return false;
      if (this.host.isDisposed() || generation !== this.host.getGeneration() || this.historyController || this.explicitHistoryReconcile) return false;
      const previous = snapshotFromSeries(this.series);
      this.series.replaceRange(window.from, Math.min(limit, window.to + 1), older, { preserveCells: true });
      incrementPerformanceCounter("pipeline.history.warmup.applied", older.length);
      this.host.emitUpdate("history-patched", "history", previous);
      return true;
    } catch {
      incrementPerformanceCounter("pipeline.history.warmup.error");
      return false;
    } finally {
      if (this.indicatorWarmupController === controller) this.indicatorWarmupController = null;
    }
  }

  /** True while a two-phase load's cells wait for a consumer (CE #549). */
  get footprintCellsDeferred(): boolean {
    const state = this.deferredCells;
    return state !== null && state.generation === this.host.getGeneration() && state.pending.length > 0;
  }

  /** Inclusive ranges still without cells, oldest first; empty when nothing is deferred (CE #549). */
  deferredCellRanges(): ReadonlyArray<{ from: number; to: number }> {
    return this.footprintCellsDeferred ? this.deferredCells!.pending.map((range) => ({ ...range })) : [];
  }

  /** Keeps a live trade for the cells its bar still waits for (CE #783). */
  holdDeferredTrade(trade: AggTrade): void {
    const state = this.deferredCells;
    if (state === null || state.generation !== this.host.getGeneration()) return;
    // Without an ID nothing tells whether an answer holds the trade.
    if (!awaitsCells(state, trade) || trade.liquidation === true || decimalTradeId(trade.id) === null) return;
    if (state.trades.length >= DEFERRED_CELL_TRADE_CAP) {
      state.trades.shift();
      incrementPerformanceCounter("history.cells.deferred.trade_dropped");
    }
    state.trades.push(trade);
  }

  /**
   * Sorts the trades held or queued for the bars an answer was read for. `kept` says per bar whether the
   * chart's own cells stay. An answer without a watermark says nothing about any trade.
   */
  private planDeferredTrades(state: DeferredCellState, meta: EnvelopeMeta | undefined, kept: ReadonlyMap<number, boolean>): {
    /** Every trade of these bars; the answer or a replay has them now. */
    all: Set<AggTrade>;
    /** New to the answer's cells, one per ID. */
    missing: AggTrade[];
    /** For cells that stay; the series knows which of them are already in. */
    ontoKept: AggTrade[];
  } {
    const plan = { all: new Set<AggTrade>(), missing: [] as AggTrade[], ontoKept: [] as AggTrade[] };
    const watermark = decimalTradeId(meta?.footprintCoverage?.projectionThroughId);
    if (watermark === null) return plan;
    const seenIds = new Set<bigint>();
    for (const trade of [...state.trades, ...this.host.getPendingTrades()]) {
      const keptCells = kept.get(bucketStart(trade.time, state.intervalMs));
      if (keptCells === undefined || trade.liquidation === true) continue;
      const id = decimalTradeId(trade.id);
      if (id === null) continue;
      plan.all.add(trade);
      if (keptCells) plan.ontoKept.push(trade);
      else if (id > watermark && !seenIds.has(id)) {
        seenIds.add(id);
        plan.missing.push(trade);
      }
    }
    return plan;
  }

  /** Forgets deferred cells and stops a running deferred cell load. */
  clearDeferredCells(): void {
    this.deferredCellsController?.abort();
    this.deferredCellsController = null;
    this.deferredCellsPromise = null;
    this.deferredCellsWanted = null;
    this.deferredCells = null;
  }

  /**
   * Loads the deferred phase-2 cells of `[from, to]` (CE #549): only the part that still has
   * none, in the phase-2 windows (25 bars, then 400), newest window first. One load runs at a
   * time; a range asked for meanwhile runs after it. Resolves to true when it applied cells.
   */
  loadDeferredCells(from: number, to: number): Promise<boolean> {
    const state = this.deferredCells;
    if (this.host.isDisposed() || state === null || state.generation !== this.host.getGeneration()) return Promise.resolve(false);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return Promise.resolve(false);
    if (this.deferredCellsPromise) {
      this.deferredCellsWanted = { from, to };
      return this.deferredCellsPromise;
    }
    if (this.historyController || this.explicitHistoryReconcile) return Promise.resolve(false);
    if (Date.now() < state.retryAfter) return Promise.resolve(false);
    const promise: Promise<boolean> = this.runDeferredCells(state, from, to).finally(() => {
      if (this.deferredCellsPromise === promise) this.deferredCellsPromise = null;
      const wanted = this.deferredCellsWanted;
      this.deferredCellsWanted = null;
      if (wanted && this.deferredCells === state && !this.host.isDisposed()) void this.loadDeferredCells(wanted.from, wanted.to);
    });
    this.deferredCellsPromise = promise;
    return promise;
  }

  /**
   * Replay (CE #549): loads every deferred cell, newest window first, and hands each window's
   * bars to `sink` instead of the series, which replay owns now. A deferred load already running
   * for a reader stops; the cells replay gets are no longer deferred.
   */
  loadDeferredCellsInto(sink: (bars: readonly FootprintBar[]) => void): Promise<boolean> {
    const state = this.deferredCells;
    if (this.host.isDisposed() || state === null || state.generation !== this.host.getGeneration() || state.pending.length === 0) {
      return Promise.resolve(false);
    }
    this.deferredCellsController?.abort();
    this.deferredCellsController = null;
    this.deferredCellsWanted = null;
    state.retryAfter = 0;
    // Replay cuts the series back to its clock while the cells load; compare with the bars as they are now.
    const charted = new Map(this.series.listReadonly().map((bar) => [bar.startTime, bar]));
    const promise: Promise<boolean> = this.runDeferredCells(state, state.pending[0].from, state.pending[state.pending.length - 1].to, { sink, charted })
      .finally(() => { if (this.deferredCellsPromise === promise) this.deferredCellsPromise = null; });
    this.deferredCellsPromise = promise;
    return promise;
  }

  private async runDeferredCells(
    state: DeferredCellState,
    from: number,
    to: number,
    replay?: { sink: (bars: readonly FootprintBar[]) => void; charted: ReadonlyMap<number, FootprintBar> },
  ): Promise<boolean> {
    const intervalMs = state.intervalMs;
    const lo = bucketStart(from, intervalMs);
    const hi = bucketEnd(bucketStart(to, intervalMs), intervalMs) - 1;
    // The part of [from, to] that still has no cells, newest first.
    const pieces = state.pending
      .filter((range) => range.to >= lo && range.from <= hi)
      .map((range) => ({ from: Math.max(range.from, lo), to: Math.min(range.to, hi) }))
      .reverse();
    if (pieces.length === 0) return false;
    const controller = new AbortController();
    this.deferredCellsController = controller;
    const signal = controller.signal;
    const stale = (): boolean => this.host.isDisposed() || signal.aborted || this.deferredCells !== state
      || state.generation !== this.host.getGeneration() || this.explicitHistoryReconcile !== null;
    const firstChunkBars = state.isAggregated
      ? Math.max(1, Math.floor(FIRST_CELL_CHUNK_BARS / state.aggregationFactor))
      : FIRST_CELL_CHUNK_BARS;
    const chunkBars = state.isAggregated
      ? Math.max(1, Math.floor(Math.min(CELL_CHUNK_BARS, HISTORY_MAX_WINDOW_BARS) / state.aggregationFactor))
      : CELL_CHUNK_BARS;
    let applied = false;
    try {
      for (const piece of pieces) {
        const windows = planTwoPhaseCellWindows({
          markets: [state.market], from: piece.from, to: piece.to, interval: intervalMs,
          priceStep: this.series.config.priceStep, reference: state.market,
          rebuild: false, preferCache: state.preferCache, candleCoverage: "required", signal,
          traceId: state.traceId, consumeBatchRecords: 8,
        }, firstChunkBars, chunkBars);
        while (windows.length) {
          if (stale()) return applied;
          const chunk = windows.shift()!;
          const receivedBars: FootprintBar[] = [];
          const receivedBarCellCounts: number[] = [];
          let receivedCells = 0;
          let windowMeta: EnvelopeMeta | undefined;
          this.trackRange(state.market, state.fetchIntervalMs, chunk.from, chunk.to, true);
          incrementPerformanceCounter("history.cells.deferred.chunk");
          await chartDataSource().streamHistory({
            ...chunk,
            interval: state.fetchIntervalMs,
            onMeta: (meta) => { windowMeta = meta; },
          }, async ({ bars, cellCount, barCellCounts }: HistoryBatch) => {
            if (stale()) return;
            receivedBars.push(...bars);
            receivedBarCellCounts.push(...(barCellCounts ?? bars.map((bar) => bar.cells.size)));
            receivedCells += cellCount ?? bars.reduce((sum, bar) => sum + bar.cells.size, 0);
          });
          if (stale()) return applied;
          const budgetError = historyCellBudgetError(windowMeta);
          if (budgetError) {
            const split = splitHistoryCellBudgetWindow(chunk);
            if (!split) throw new Error(budgetError);
            if (split.older) windows.unshift(split.older);
            windows.unshift(split.newest);
            continue;
          }
          if (receivedCells > HISTORY_MAX_WINDOW_CELLS || receivedBars.length > HISTORY_MAX_WINDOW_BARS) {
            const split = splitOversizedHistoryWindow(chunk, receivedBars, receivedBarCellCounts, receivedCells);
            if (split.older) windows.unshift(split.older);
            windows.unshift(split.newest);
            continue;
          }
          // Footprint support, published day and the server's price step, without the degraded badge.
          this.handleMeta(windowMeta, false);
          if (stale()) return applied;
          this.noteDeferredCellCoverage(state, windowMeta);
          let protectedBuckets: Set<number> | undefined;
          let incompleteBuckets: Set<number> | undefined;
          let bars: FootprintBar[];
          if (state.isAggregated) {
            const prepared = this.prepareAggregatedBars(
              receivedBars,
              intervalMs,
              state.fetchIntervalMs,
              state.aggregationFactor,
              state.market,
              windowMeta,
              true,
              chunk.to,
            );
            bars = prepared.bars;
            if (prepared.protectedBuckets.size > 0) protectedBuckets = prepared.protectedBuckets;
            incompleteBuckets = prepared.incompleteBuckets;
          } else {
            bars = receivedBars;
          }
          const hasAppliedFootprintCells = state.isAggregated
            ? bars.some((bar) => !protectedBuckets?.has(bar.startTime) && bar.cells.size > 0)
            : receivedCells > 0;
          if (hasAppliedFootprintCells) this.activeHistoryFootprintReceived = true;
          if (replay) {
            const kept = new Map<number, boolean>();
            const incoming = this.deferredCellWindowBars(state, chunk.from, chunk.to, bars)
              .filter((bar) => !protectedBuckets?.has(bar.startTime))
              .map((bar) => {
                const merged = mergeCellBar(replay.charted.get(bar.startTime), bar, state.isAggregated, this.startedEmpty);
                kept.set(bar.startTime, merged !== bar);
                return merged;
              });
            if (incoming.length > 0) {
              replay.sink(this.withMissingTrades(incoming, this.planDeferredTrades(state, windowMeta, kept).missing));
              applied = true;
            }
          } else {
            if (!this.applyDeferredCellBars(state, chunk.from, chunk.to, bars, windowMeta, protectedBuckets)) return applied;
            applied = true;
          }
          // The load's open bucket and later ones belong to the live stream: this chunk never applies
          // them, so they cannot keep it pending. Protected buckets are always incomplete ones too.
          const closedBucketIncomplete = incompleteBuckets !== undefined
            && [...incompleteBuckets].some((bucket) => bucket < state.bootstrapFrom);
          const chunkIncomplete = closedBucketIncomplete
            || (state.isAggregated && ((Boolean(windowMeta?.degraded) && !degradedByMismatchOnly(windowMeta))
              || windowMeta?.candleCoverage?.status === "error"));
          const chunkKey = `${chunk.from}:${chunk.to}`;
          if (!chunkIncomplete) {
            state.incompleteChunkAttempts.delete(chunkKey);
            state.pending = subtractRange(state.pending, chunk.from, chunk.to);
          } else {
            const attempts = (state.incompleteChunkAttempts.get(chunkKey) ?? 0) + 1;
            if (attempts >= MAX_DEFERRED_INCOMPLETE_CHUNK_ATTEMPTS) {
              state.incompleteChunkAttempts.delete(chunkKey);
              state.pending = subtractRange(state.pending, chunk.from, chunk.to);
              incrementPerformanceCounter("pipeline.history.deferred_partial_abandoned", 1);
              logLoadTrace(state.traceId, "pipeline.footprint.deferred_partial_abandoned", {
                from: chunk.from,
                to: chunk.to,
                attempts,
                pendingRanges: state.pending.length,
              });
            } else {
              state.incompleteChunkAttempts.set(chunkKey, attempts);
            }
          }
          // A bar no longer pending has its cells; the live stream alone feeds it from here on.
          state.trades = state.trades.filter((trade) => awaitsCells(state, trade));
          logLoadTrace(state.traceId, "pipeline.footprint.deferred_applied", {
            bars: bars.length, cells: receivedCells, pendingRanges: state.pending.length, seriesBars: this.series.length,
          });
        }
      }
    } catch {
      if (stale()) return applied;
      incrementPerformanceCounter("history.cells.deferred.error");
      // A failing source is not asked again on every frame; the next demand after the pause retries.
      state.retryAfter = Date.now() + DEFERRED_CELL_RETRY_MS;
      return applied;
    } finally {
      if (this.deferredCellsController === controller) this.deferredCellsController = null;
    }
    if (state.pending.length === 0 && this.deferredCells === state) {
      this.activeHistoryFootprintCoverageComplete = this.activeHistoryCoverageSeen && this.activeHistoryCoverageAllComplete
        && this.activeHistoryFootprintAvailable && !state.degraded;
      this.deferredCells = null;
    }
    return applied;
  }

  private noteDeferredCellCoverage(state: DeferredCellState, meta: EnvelopeMeta | undefined): void {
    if (meta?.degraded) {
      state.degraded = true;
      this.activeHistoryFootprintDegraded = this.activeHistoryCandleSourceGap === null;
    }
    const coverage = meta?.footprintCoverage;
    const coversRequest = coverage !== undefined
      && (coverage.status === "complete" || coverage.status === "verified")
      && coverage.coveredFrom !== null
      && coverage.coveredThrough !== null
      && coverage.coveredFrom <= coverage.requestedFrom
      && coverage.coveredThrough >= coverage.requestedTo;
    this.activeHistoryCoverageSeen = true;
    this.activeHistoryCoverageAllComplete &&= coversRequest;
    state.coverageComplete &&= coversRequest;
    if (!coversRequest) {
      const tailOnly = coverage !== undefined && coverage.coveredFrom !== null && coverage.coveredThrough !== null
        && coverage.coveredFrom <= coverage.requestedFrom;
      const uncoveredFrom = tailOnly ? coverage.coveredThrough! + 1 : coverage?.requestedFrom ?? -Infinity;
      this.activeHistoryFootprintUncoveredFrom = Math.min(this.activeHistoryFootprintUncoveredFrom, uncoveredFrom);
    }
  }

  /** The bars of a deferred cell window that belong to `[from, to]`, older than the load's open bucket. */
  private deferredCellWindowBars(state: DeferredCellState, from: number, to: number, bars: readonly FootprintBar[]): FootprintBar[] {
    const toExclusive = Math.min(to + 1, state.bootstrapFrom);
    if (!(toExclusive > from)) return [];
    return bars.filter((bar) => bar.startTime >= from && bar.startTime < toExclusive
      && (state.maxVisibleBarEnd === undefined || barEndTime(bar, state.intervalMs) <= state.maxVisibleBarEnd));
  }

  /** `bars` with the footprint of `missing` added, for replay: its series is not the chart's (CE #783). */
  private withMissingTrades(bars: FootprintBar[], missing: readonly AggTrade[]): readonly FootprintBar[] {
    if (missing.length === 0) return bars;
    const series = new FootprintSeries({ ...this.series.config, referenceMarket: this.host.getMarket() });
    series.loadBars(bars);
    series.addFootprintTrades(missing);
    return series.listReadonly();
  }

  /**
   * Puts a deferred cell window on the series. Every bucket here is older than the load's open
   * bucket: the response's bars replace the phase-1 candles and a bucket the response left out keeps
   * its candle. Late trades the response lacks are added to its cells (CE #783).
   */
  private applyDeferredCellBars(
    state: DeferredCellState,
    from: number,
    to: number,
    bars: readonly FootprintBar[],
    meta: EnvelopeMeta | undefined,
    protectedAggregatedBuckets?: ReadonlySet<number>,
  ): boolean {
    const toExclusive = Math.min(to + 1, state.bootstrapFrom);
    const incoming = this.deferredCellWindowBars(state, from, to, bars);
    if (incoming.length === 0) return true;
    if (!this.host.beforeUpdateKeepsPlan("history-patched", state.generation)) return false;
    if (this.host.isDisposed() || this.deferredCells !== state || state.generation !== this.host.getGeneration()) return false;
    const ordered = this.series.listReadonly();
    const first = lowerBoundByStartTime(ordered, from);
    const last = lowerBoundByStartTime(ordered, toExclusive);
    const currentBars = first < last ? ordered.slice(first, last) : [];
    const currentByStart = new Map<number, FootprintBar>();
    for (const bar of currentBars) currentByStart.set(bar.startTime, bar);
    const byStart = new Map<number, FootprintBar>();
    const kept = new Map<number, boolean>();
    let keptPartialAggregated = 0;
    for (const bar of incoming) {
      if (protectedAggregatedBuckets?.has(bar.startTime)) {
        const existing = currentByStart.get(bar.startTime);
        if (existing) {
          byStart.set(
            bar.startTime,
            existing.completeness === "partial" ? existing : { ...existing, completeness: "partial" },
          );
          keptPartialAggregated++;
          continue;
        }
      }
      const merged = mergeCellBar(currentByStart.get(bar.startTime), bar, state.isAggregated, this.startedEmpty);
      byStart.set(bar.startTime, merged);
      kept.set(bar.startTime, merged !== bar);
    }
    for (const bar of currentBars) if (!byStart.has(bar.startTime)) byStart.set(bar.startTime, bar);
    if (keptPartialAggregated > 0) {
      this.recordAggregatedPartialKept(keptPartialAggregated, state.market, state.intervalMs, state.traceId);
    }
    const merged = [...byStart.values()].sort((a, b) => a.startTime - b.startTime);
    const priceChanged = !samePriceStructure(currentBars, merged);
    const previous = snapshotFromSeries(this.series);
    const trades = this.planDeferredTrades(state, meta, kept);
    this.series.replaceRange(from, toExclusive, merged);
    if (trades.all.size > 0) {
      // As in a two-phase load: the candle is the answer's, the queue lets go of what is in now.
      this.host.filterPendingTrades((trade) => !trades.all.has(trade));
      this.series.addFootprintTrades(trades.missing);
      this.series.addFootprintTrades(trades.ontoKept, true);
      this.series.rememberTrades([...trades.all]);
      for (const trade of trades.all) this.host.recordLastAppliedTradeTime(trade.time);
    }
    this.host.emitUpdate("history-patched", "history", previous, { priceChanged });
    return true;
  }

  _applyExplicitHistorySnapshot(
    from: number,
    to: number,
    bars: readonly FootprintBar[],
    generation: number,
    kind: "history-loaded" | "history-patched",
    preserveCells: boolean,
    notifyBefore: boolean,
    protectedAggregatedBuckets?: ReadonlySet<number>,
    /** True for aggregated cell reads: a bar already on the chart may keep its cells over a partial one. */
    aggregatedCells = false,
  ): boolean {
    const state = this.explicitHistoryReconcile;
    const intervalMs = this.host.getIntervalMs();
    const market = this.host.getMarket();
    if (!state || state.generation !== generation || generation !== this.host.getGeneration() || this.host.isDisposed() || !(to > from)) return false;
    // The public callback runs before anything is planned, so trades it causes to arrive are part of the plan.
    if (notifyBefore && !this.host.beforeUpdateKeepsPlan(kind, generation, () => this.explicitHistoryReconcile === state)) return false;
    const watermark = state.watermark;
    for (const [bucket, retired] of state.retiredWatermarks) {
      if (bucket < from || bucket >= to) continue;
      if (watermark === null || watermark < retired) {
        incrementPerformanceCounter("pipeline.history.snapshot_rejected");
        this.host.integrityReporter?.report("pending", "HISTORY_SNAPSHOT_WATERMARK_REGRESSION");
        this.historyController?.abort();
        return false;
      }
    }

    const candidates = state.trades.filter((trade) => {
      const bucket = bucketStart(trade.time, intervalMs);
      return bucket >= from && bucket < to;
    });
    const incomingStarts = new Set(bars.map((bar) => bar.startTime));
    const blockedBuckets = new Set<number>();
    for (const trade of candidates) {
      const bucket = bucketStart(trade.time, intervalMs);
      if (!incomingStarts.has(bucket) || !candleSnapshotOwnsBucket(state.candleCoverage, market, bucket, intervalMs)) {
        blockedBuckets.add(bucket);
      }
    }
    if (blockedBuckets.size > 0) {
      incrementPerformanceCounter("pipeline.history.candle_coverage_unknown", blockedBuckets.size);
      this.host.integrityReporter?.report("pending", "CANDLE_COVERAGE_UNKNOWN");
      this.host.notifyDataDegraded(true, "CANDLE_COVERAGE_UNKNOWN: overlapping live candle kept until source ownership is verified");
      // Both reach code outside the pipeline, which may reset it or start another load.
      if (this.explicitHistoryReconcile !== state || generation !== this.host.getGeneration() || this.host.isDisposed()) return false;
    }

    const protectedKeptBuckets = new Set<number>();
    if (protectedAggregatedBuckets && protectedAggregatedBuckets.size > 0) {
      for (const bar of bars) {
        if (!blockedBuckets.has(bar.startTime)
          && protectedAggregatedBuckets.has(bar.startTime)
          && this.series.get(bar.startTime) !== undefined) {
          protectedKeptBuckets.add(bar.startTime);
        }
      }
    }
    const reconciledCandidates = candidates.filter((trade) => {
      const bucket = bucketStart(trade.time, intervalMs);
      return !blockedBuckets.has(bucket) && !protectedKeptBuckets.has(bucket);
    });
    const candidateSet = new Set(reconciledCandidates);
    const replacementByStart = new Map<number, FootprintBar>();
    const keptCellBuckets = new Set<number>();
    /** Buckets whose new bar already has the liquidations the old one held. */
    const carriedBuckets = new Set<number>();
    let keptPartialAggregated = 0;
    for (const bar of bars) {
      if (blockedBuckets.has(bar.startTime)) continue;
      if (protectedKeptBuckets.has(bar.startTime)) {
        const existing = this.series.get(bar.startTime);
        if (existing) {
          replacementByStart.set(
            bar.startTime,
            existing.completeness === "partial" ? existing : { ...existing, completeness: "partial" },
          );
          keptPartialAggregated++;
          continue;
        }
      }
      const merged = mergeCellBar(this.series.get(bar.startTime), bar, aggregatedCells, this.startedEmpty, carriedBuckets);
      replacementByStart.set(bar.startTime, merged);
      if (merged !== bar) keptCellBuckets.add(bar.startTime);
    }
    if (keptPartialAggregated > 0) {
      this.recordAggregatedPartialKept(keptPartialAggregated, market, intervalMs);
    }
    for (const bucket of blockedBuckets) {
      const existing = this.series.get(bucket);
      if (existing) replacementByStart.set(bucket, existing);
    }
    // A bucket the response left out is only "no candle" when the candle snapshot verifiably owns
    // it. A degraded response (kline source failed, HTTP 200 with fewer or no bars) says nothing
    // about the bars already on the chart, so they stay instead of being wiped.
    const ordered = this.series.listReadonly();
    let keptUnverified = 0;
    for (let index = lowerBoundByStartTime(ordered, from); index < ordered.length; index++) {
      const existing = ordered[index]!;
      if (existing.startTime >= to) break;
      if (replacementByStart.has(existing.startTime)) continue;
      if (candleSnapshotOwnsBucket(state.candleCoverage, market, existing.startTime, intervalMs)) continue;
      replacementByStart.set(existing.startTime, existing);
      keptUnverified++;
    }
    if (keptUnverified > 0) incrementPerformanceCounter("pipeline.history.unverified_candles_kept", keptUnverified);
    if (state.candleCoverage?.status === "error") {
      const gap = this.activeHistoryCandleSourceGap;
      this.activeHistoryCandleSourceGap = gap
        ? { from: Math.min(gap.from, from), to: Math.max(gap.to, to) }
        : { from, to };
    }
    const replacementBars = [...replacementByStart.values()].sort((a, b) => a.startTime - b.startTime);
    const preservedCellBuckets = new Set<number>();
    if (preserveCells) {
      for (const bar of replacementBars) {
        if (blockedBuckets.has(bar.startTime) || protectedKeptBuckets.has(bar.startTime) || bar.startTime < from || bar.startTime >= to || bar.cells.size > 0) continue;
        if ((this.series.get(bar.startTime)?.cells.size ?? 0) > 0) preservedCellBuckets.add(bar.startTime);
        else this.startedEmpty.add(bar.cells);
      }
    }

    const previous = snapshotFromSeries(this.series);
    // replaceRange validates every bar before it mutates anything; dequeue the reconciled live
    // trades only once it has succeeded, so an invalid snapshot leaves them to the normal flush.
    this.series.replaceRange(from, to, replacementBars, preserveCells ? { preserveCells: true } : undefined);
    this.host.cancelFlush();
    if (candidateSet.size > 0) this.host.filterPendingTrades((trade) => !candidateSet.has(trade));

    for (const trade of reconciledCandidates) state.deferred.delete(trade);
    const replayFootprint: AggTrade[] = [];
    const replayOntoKeptCells: AggTrade[] = [];
    const retained = new Set<AggTrade>();
    // The same trade may wait twice. Only this list can tell: the series also remembers trades applied
    // before the load, and those may be missing from the answer's cells (CE #779).
    const seenIds = new Set<string>();
    for (const trade of reconciledCandidates) {
      if (trade.id && trade.liquidation !== true) {
        if (seenIds.has(trade.id)) continue;
        seenIds.add(trade.id);
      }
      const bucket = bucketStart(trade.time, intervalMs);
      if (keptCellBuckets.has(bucket)) {
        // The kept cells are the chart's own: the snapshot's watermark says nothing about them, so
        // only a trade already applied is in there.
        if (!state.applied.has(trade)) replayOntoKeptCells.push(trade);
        retained.add(trade);
        continue;
      }
      const cellsPreservedForAppliedTrade = preservedCellBuckets.has(bucket) && state.applied.has(trade);
      const carriedLiquidation = trade.liquidation === true && carriedBuckets.has(bucket) && state.applied.has(trade);
      if (cellsPreservedForAppliedTrade || carriedLiquidation) {
        retained.add(trade);
        continue;
      }
      if (trade.liquidation === true) {
        replayFootprint.push(trade);
        retained.add(trade);
        continue;
      }
      const id = decimalTradeId(trade.id);
      const footprintSnapshotCoversTrade = watermark !== null && id !== null && id <= watermark;
      if (footprintSnapshotCoversTrade) {
        const retired = state.retiredWatermarks.get(bucket);
        if (retired === undefined || id > retired) state.retiredWatermarks.set(bucket, id);
        continue;
      }
      (preservedCellBuckets.has(bucket) ? replayOntoKeptCells : replayFootprint).push(trade);
      retained.add(trade);
    }
    this.series.addFootprintTrades(replayFootprint);
    // Cells that stayed on the chart also hold what was applied before this load; the series knows a
    // re-delivery of it (CE #775).
    this.series.addFootprintTrades(replayOntoKeptCells, true);
    for (const trade of [...replayFootprint, ...replayOntoKeptCells]) state.applied.add(trade);
    if (reconciledCandidates.length) {
      state.trades = state.trades.filter((trade) => !candidateSet.has(trade) || retained.has(trade));
      // Taken out of the live queue for good: the snapshot and the replay hold them (CE #732).
      this.series.rememberTrades(reconciledCandidates);
      for (const trade of reconciledCandidates) {
        this.host.recordLastAppliedTradeTime(trade.time);
      }
    }
    this.host.emitUpdate(kind, "history", previous);
    if (this.host.getPendingTradesCount() > 0) this.host.scheduleFlush();
    return true;
  }

  reconcileRepairSnapshot(input: RepairSnapshotInput): ChartDataSnapshot | null {
    if (this.host.isDisposed() || input.generation !== this.host.getGeneration() || !(input.to > input.from)) return null;
    const intervalMs = this.host.getIntervalMs();
    const candidates = input.trades.filter((trade) => {
      const bucket = bucketStart(trade.time, intervalMs);
      return bucket >= input.from && bucket < input.to;
    });
    const replay: AggTrade[] = [];
    const seen = new Set<bigint>();
    for (const trade of candidates) {
      const id = decimalTradeId(trade.id);
      if (trade.liquidation === true || id === null || id <= input.watermark) return null;
      if (!seen.has(id)) {
        replay.push(trade);
        seen.add(id);
      }
    }
    const candidateSet = new Set(candidates);
    this.host.cancelFlush();
    if (candidateSet.size > 0) this.host.filterPendingTrades((trade) => !candidateSet.has(trade));
    const previous = snapshotFromSeries(this.series);
    this.series.replaceRange(input.from, input.to, [...input.bars]);
    if (replay.length) this.series.addTrades(replay, { dedupe: false });
    for (const trade of candidates) {
      this.host.recordLastAppliedTradeTime(trade.time);
    }
    if (this.host.getPendingTradesCount() > 0) this.host.scheduleFlush();
    return previous;
  }
}
