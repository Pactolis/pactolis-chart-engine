/** Recent footprint-coverage repair window coordinator (buffering, snapshot reconcile, retry). */
import type { FootprintSeries } from "../../../core/model/footprint.js";
import { dedupeAndAggregateFootprintBars } from "../../../core/model/aggregateFootprintBars.js";
import { validateBar } from "../../../core/dataContracts.js";
import { bucketEnd, bucketStart } from "../../../core/time.js";
import { selectBaseTimeframe } from "../../../core/timeframes.js";
import type { AggTrade, FootprintBar } from "../../../core/types.js";
import type { EnvelopeMeta } from "../../../core/envelope.js";
import { incrementPerformanceCounter } from "../../../core/performanceTelemetry.js";
import { snapshotFromSeries, type ChartDataSnapshot } from "../../../core/dataUpdateEvent.js";
import type { ChartDataUpdateEvent } from "../../../core/dataUpdateEvent.js";
import type { HistoryQuery } from "../historyContracts.js";
import type { ChartDataPipelineServices, PipelineIntegrityReporter } from "../ChartDataPipelinePorts.js";
import type { LiveRepairRetryReason } from "../recentCoverageRetryPolicy.js";
import { chartDataSource } from "../chartDataSource.js";

export const RECENT_COVERAGE_REPAIR_BUFFER_CAP = 10_000;
const RECENT_COVERAGE_SOURCE = "binance-usdm-aggTrade";
const DECIMAL_TRADE_ID = /^(0|[1-9][0-9]*)$/;
const MAX_U64 = 18_446_744_073_709_551_615n;

export type RecentFootprintRepairOutcome = "complete" | "retry" | "stop";

export interface RecentCoverageRepairState {
  controller: AbortController;
  generation: number;
  trades: AggTrade[];
  journal: Set<AggTrade>;
  applied: Set<AggTrade>;
  overflow: boolean;
}

export function decimalTradeId(value: unknown): bigint | null {
  if (typeof value !== "string" || value.length > 20 || !DECIMAL_TRADE_ID.test(value)) return null;
  const parsed = BigInt(value);
  return parsed <= MAX_U64 ? parsed : null;
}

/**
 * True when `degraded` says nothing more than "some bars' candle and footprint volumes differ"
 * (CE #766). Those bars carry their own `partial` mark, so the rest of the response is sound.
 * Any source fault, dropped bars or a `degraded` without that cause makes this false.
 */
export function degradedByMismatchOnly(meta: EnvelopeMeta | undefined): boolean {
  if (meta?.degraded !== true || !((meta.footprint?.mismatchedBars ?? 0) > 0)) return false;
  const coverageStatus = meta.footprintCoverage?.status;
  return meta.footprint?.available !== false
    && (meta.footprint?.droppedBars ?? 0) <= 0
    && meta.candleCoverage?.status !== "error"
    && coverageStatus !== "degraded"
    && coverageStatus !== "error"
    && !meta.provenance?.some((entry) => Boolean(entry.error));
}

export function recentCoverageHardFailure(meta: EnvelopeMeta | undefined): boolean {
  if (meta?.footprint?.available === false) return true;
  const provenanceError = meta?.provenance?.some((entry) => Boolean(entry.error)) ?? false;
  const droppedBars = meta?.footprint?.droppedBars ?? 0;
  if (meta?.degraded === true && !degradedByMismatchOnly(meta) && (provenanceError || droppedBars <= 0)) return true;
  const status = meta?.footprintCoverage?.status;
  return status === "gap" || status === "degraded" || status === "error";
}

function cellVolume(bar: FootprintBar): number {
  let volume = 0;
  for (const cell of bar.cells.values()) volume += cell.buyVol + cell.sellVol;
  return volume;
}

/** Relative gap allowed between a bar's candle volume and its cells before they count as different. */
const CELL_VOLUME_TOLERANCE = 2e-3;

function cellsMatchCandle(cells: FootprintBar, candle: FootprintBar): boolean {
  return Math.abs(cellVolume(cells) - candle.volume) <= Math.abs(candle.volume) * CELL_VOLUME_TOLERANCE;
}

/**
 * True when the chart's cells must stay although an answer that may be short brings its own (CE #766):
 * they add up to the answer's candle, or hold no less than its cells. The bar's own `completeness` and
 * volume prove nothing: a single late trade may have come to a bar without cells, or made the bar (CE #784).
 */
export function keepsCells(existing: FootprintBar | undefined, incoming: FootprintBar): existing is FootprintBar {
  return existing !== undefined && existing.cells.size > 0
    && (cellVolume(incoming) <= cellVolume(existing) || cellsMatchCandle(existing, incoming));
}

/**
 * The `cells` maps of the bars that hold none (CE #778). A live trade fills the map in place and any
 * other source brings its own, so such a map only ever holds trades that came after this call.
 */
export function emptyCellMaps(bars: readonly FootprintBar[]): WeakSet<FootprintBar["cells"]> {
  return new WeakSet(bars.filter((bar) => bar.cells.size === 0).map((bar) => bar.cells));
}

/**
 * `incoming`'s candle with everything the footprint supplies taken from `existing`. The bar keeps
 * its completeness while those cells still add up to the candle, and is `partial` otherwise.
 */
export function withKeptCells(existing: FootprintBar, incoming: FootprintBar): FootprintBar {
  return {
    ...incoming,
    cells: existing.cells,
    deltaBySize: existing.deltaBySize,
    liquidationBuyVol: existing.liquidationBuyVol,
    liquidationSellVol: existing.liquidationSellVol,
    completeness: cellsMatchCandle(existing, incoming) ? existing.completeness : "partial",
  };
}

/** Adds `from`'s bar and cell liquidation volumes onto `into`, a snapshot bar that has none of its own. */
export function carryLiquidations(from: FootprintBar, into: FootprintBar): void {
  if (!from.liquidationBuyVol && !from.liquidationSellVol) return;
  into.liquidationBuyVol = (into.liquidationBuyVol ?? 0) + (from.liquidationBuyVol ?? 0);
  into.liquidationSellVol = (into.liquidationSellVol ?? 0) + (from.liquidationSellVol ?? 0);
  for (const [bin, cell] of from.cells) {
    if (!cell.liquidationBuyVol && !cell.liquidationSellVol) continue;
    let target = into.cells.get(bin);
    if (!target) {
      target = { priceBin: bin, buyVol: 0, sellVol: 0, count: 0, buyCount: 0, sellCount: 0, liquidationBuyVol: 0, liquidationSellVol: 0 };
      into.cells.set(bin, target);
    }
    target.liquidationBuyVol = (target.liquidationBuyVol ?? 0) + (cell.liquidationBuyVol ?? 0);
    target.liquidationSellVol = (target.liquidationSellVol ?? 0) + (cell.liquidationSellVol ?? 0);
  }
}

export interface RecentCoverageRepairHost {
  readonly series: FootprintSeries;
  readonly services: Pick<ChartDataPipelineServices, "fetchHistory">;
  readonly integrityReporter?: PipelineIntegrityReporter;
  notifyDataDegraded(degraded: boolean, detail: string): void;
  /** Why the partial-data badge is up: a mismatch-only response, anything else, or null when it is down. */
  degradedCause(): "mismatch" | "other" | null;
  isDisposed(): boolean;
  isPaused(): boolean;
  getGeneration(): number;
  getMarket(): string;
  getIntervalMs(): number;
  isBlockingMaintenance(): boolean;
  hasPatchDayInFlight(): boolean;
  hasFillCellsInFlight(): boolean;
  getPendingTradesCount(): number;
  filterPendingTrades(predicate: (trade: AggTrade) => boolean): void;
  scheduleFlush(): void;
  cancelFlush(): void;
  handleMeta(meta: EnvelopeMeta | undefined, reportDegraded?: boolean): void;
  beforeUpdateKeepsPlan(kind: ChartDataUpdateEvent["kind"], generation: number, owned?: () => boolean): boolean;
  emitHistoryPatched(previous: ChartDataSnapshot): void;
  recordLastAppliedTradeTime(time: number): void;
  hasUnsyncedBars(from: number, to: number): boolean;
  markHistoryFootprintReceived(): void;
  markRecentCoverageCompleted(from: number): void;
}

export class RecentCoverageRepairCoordinator {
  state: RecentCoverageRepairState | null = null;
  retryScheduler: ((attempt: number, retry: () => boolean, reason: LiveRepairRetryReason) => void) | null = null;

  constructor(private readonly host: RecentCoverageRepairHost) {}

  setRetryScheduler(scheduler: ((attempt: number, retry: () => boolean, reason: LiveRepairRetryReason) => void) | null): void {
    this.retryScheduler = scheduler;
  }

  scheduleRetry(attempt: number, retry: () => boolean, reason: LiveRepairRetryReason): boolean {
    if (!this.retryScheduler) return false;
    this.retryScheduler(attempt, retry, reason);
    return true;
  }

  recordIncomingTrade(trade: AggTrade): boolean {
    const recent = this.state;
    if (!recent) return false;
    if (!recent.overflow) {
      if (recent.trades.length >= RECENT_COVERAGE_REPAIR_BUFFER_CAP) {
        recent.overflow = true;
        recent.controller.abort();
      } else {
        recent.trades.push(trade);
        recent.journal.add(trade);
      }
    }
    return true;
  }

  markAppliedTrade(trade: AggTrade): void {
    if (this.state?.journal.has(trade)) this.state.applied.add(trade);
  }

  cancel(): void {
    const state = this.state;
    if (!state) return;
    state.controller.abort();
    this._releaseRecentCoverageRepair(state);
  }

  dispose(): void {
    this.cancel();
    this.retryScheduler = null;
  }

  _releaseRecentCoverageRepair(state: RecentCoverageRepairState): void {
    if (this.state !== state) return;
    this.state = null;
    if (!this.host.isDisposed() && state.generation === this.host.getGeneration() && this.host.getPendingTradesCount() > 0) {
      this.host.scheduleFlush();
    }
  }

  async repair(from: number, to: number): Promise<RecentFootprintRepairOutcome> {
    if (this.host.isDisposed() || this.host.isPaused() || !(to >= from)) return "stop";
    if (
      this.state
      || this.host.isBlockingMaintenance()
      || this.host.hasPatchDayInFlight()
      || this.host.hasFillCellsInFlight()
    ) return "retry";
    if (this.host.getPendingTradesCount() > 0) {
      this.host.scheduleFlush();
      return "retry";
    }
    const controller = new AbortController();
    const generation = this.host.getGeneration();
    const market = this.host.getMarket();
    const intervalMs = this.host.getIntervalMs();
    const baseSpec = selectBaseTimeframe(intervalMs);
    const fetchIntervalMs = baseSpec?.baseMs ?? intervalMs;
    const isAggregated = (baseSpec?.factor ?? 1) > 1;
    const fetchFrom = isAggregated ? bucketStart(from, intervalMs) : from;
    const state: RecentCoverageRepairState = {
      controller,
      generation,
      trades: [],
      journal: new Set(),
      applied: new Set(),
      overflow: false,
    };
    this.state = state;
    const startedEmpty = emptyCellMaps(this.host.series.listReadonly());
    let latestMeta: EnvelopeMeta | undefined;
    let bars: FootprintBar[];
    try {
      const fetcher = this.host.services.fetchHistory ?? ((query: HistoryQuery) => chartDataSource().collectHistory(query));
      const rawBars = await fetcher({
        markets: [market], from: fetchFrom, to, interval: fetchIntervalMs,
        priceStep: this.host.series.config.priceStep, reference: market,
        signal: controller.signal, consumeBatchRecords: 8,
        onMeta: (meta) => {
          latestMeta = meta;
          const soft = meta?.degraded === true && !recentCoverageHardFailure(meta);
          this.host.handleMeta(meta, !soft);
        },
      });
      if (isAggregated) {
        const factor = baseSpec!.factor;
        let baseCounts: Map<number, number> | undefined;
        // A bar short of a base bar has a short candle too, whatever the response says about itself.
        // The window ends on a closed bar, so none of its buckets is still filling.
        bars = dedupeAndAggregateFootprintBars(rawBars, intervalMs, {
          onBucketBaseCounts: (counts) => { baseCounts = counts; },
        }).filter((bar) => (baseCounts?.get(bar.startTime) ?? 0) >= factor);
      } else {
        bars = rawBars;
      }
    } catch {
      if (this.state !== state) return "stop";
      const retry = state.overflow || (!this.host.isDisposed() && generation === this.host.getGeneration() && !controller.signal.aborted);
      this._releaseRecentCoverageRepair(state);
      return retry ? "retry" : "stop";
    }
    if (this.state !== state) return "stop";
    if (state.overflow || this.host.isDisposed() || generation !== this.host.getGeneration() || controller.signal.aborted) {
      this._releaseRecentCoverageRepair(state);
      return state.overflow ? "retry" : "stop";
    }
    if (recentCoverageHardFailure(latestMeta)) {
      this._releaseRecentCoverageRepair(state);
      return "stop";
    }
    const coverage = latestMeta?.footprintCoverage;
    const usable = coverage !== undefined
      && coverage.schemaVersion === 1
      && coverage.source === RECENT_COVERAGE_SOURCE
      && coverage.instrument === market
      && (coverage.authority === "provisional" || coverage.authority === "mixed")
      && (coverage.status === "pending" || coverage.status === "complete" || coverage.status === "verified")
      && coverage.requestedFrom === fetchFrom
      && coverage.requestedTo === to
      && coverage.reasonCode === null
      && typeof coverage.authorityToken === "string"
      && coverage.authorityToken.trim().length > 0;
    const watermark = decimalTradeId(coverage?.projectionThroughId);
    // `to` is inclusive (the backend echoes it as `requestedTo` and proves `coveredThrough` up
    // to it), so a window ending on a bar's last millisecond covers that bar.
    const safeToExclusive = bucketStart(to + 1, intervalMs);
    const safeBars = bars.filter((bar) => bar.startTime >= from && bar.startTime < safeToExclusive);
    const hasRepairCells = safeBars.some((bar) => bar.cells.size > 0);
    if (!usable || watermark === null || safeToExclusive <= from || !hasRepairCells) {
      this._releaseRecentCoverageRepair(state);
      return "retry";
    }
    const coverageCoversClosedRange = safeToExclusive > from
      && typeof coverage?.coveredFrom === "number"
      && typeof coverage?.coveredThrough === "number"
      && coverage.coveredFrom <= from
      && coverage.coveredThrough >= safeToExclusive - 1;
    const authoritativeClosedSnapshot = coverageCoversClosedRange
      && (coverage?.status === "complete" || coverage?.status === "verified");
    // Plan every change before touching the series or the queue: a trade without an exact ID in
    // a snapshot bucket means retry, and a retry must leave both exactly as they were.
    const plannedBars: FootprintBar[] = [];
    for (const bar of safeBars) {
      if (bar.cells.size === 0) continue;
      const charted = this.host.series.get(bar.startTime);
      // Cells that hold nothing but trades of this repair are no reason to keep the answer's out.
      const existing = charted && startedEmpty.has(charted.cells) ? undefined : charted;
      if ((!authoritativeClosedSnapshot || bar.completeness === "partial") && keepsCells(existing, bar)) continue;
      // `upsertBar` ignores repair ownership, so an unproven snapshot must not reach an owned bucket.
      if (!authoritativeClosedSnapshot && this.host.series.isRepairOwned(bar.startTime)) continue;
      plannedBars.push(bar);
    }
    const snapshotBuckets = new Set(plannedBars.map((bar) => bar.startTime));
    const replay: AggTrade[] = [];
    // The same trade may have been delivered twice, or before the repair as well (CE #780). A bar the
    // snapshot replaces may lack a trade the series remembers, so there only this list can tell; a bar
    // left alone holds every trade the series knows.
    const seenIds = new Set<bigint>();
    const replayOntoKeptBars: AggTrade[] = [];
    for (const trade of state.trades) {
      const tradeBucket = bucketStart(trade.time, intervalMs);
      if (snapshotBuckets.has(tradeBucket)) {
        if (trade.liquidation === true) {
          // An applied liquidation is already in the volumes carried over from the replaced bar.
          if (!state.applied.has(trade)) replay.push(trade);
          continue;
        }
        const id = decimalTradeId(trade.id);
        if (id === null) {
          this._releaseRecentCoverageRepair(state);
          return "retry";
        }
        if (id > watermark && !seenIds.has(id)) {
          seenIds.add(id);
          replay.push(trade);
        }
      } else if (!state.applied.has(trade)) {
        // As on the live path, liquidations and trades without an ID are never taken for a repeat.
        (trade.id && trade.liquidation !== true ? replayOntoKeptBars : replay).push(trade);
      }
    }
    const appliedCells = plannedBars.length > 0;
    try {
      for (const bar of plannedBars) validateBar(bar, intervalMs);
    } catch {
      // Applying a prefix of the snapshot would leave the series half-repaired; try again later.
      incrementPerformanceCounter("pipeline.recent_coverage.invalid_snapshot");
      this._releaseRecentCoverageRepair(state);
      return "retry";
    }
    const previous = snapshotFromSeries(this.host.series);
    const plannedTrades = state.trades.length;
    const plannedApplied = state.applied.size;
    // A trade delivered (or flushed) from inside the callback is not in this plan, so it voids the plan too.
    if (appliedCells && !this.host.beforeUpdateKeepsPlan("history-patched", generation, () => this.state === state
      && !controller.signal.aborted && !state.overflow && state.trades.length === plannedTrades
      && state.applied.size === plannedApplied)) {
      const stillCurrent = this.state === state && !this.host.isDisposed() && generation === this.host.getGeneration() && !controller.signal.aborted;
      this._releaseRecentCoverageRepair(state);
      return stillCurrent ? "retry" : "stop";
    }
    this.host.cancelFlush();
    if (state.journal.size > 0) this.host.filterPendingTrades((trade) => !state.journal.has(trade));
    for (const bar of plannedBars) {
      const existing = this.host.series.get(bar.startTime);
      // The recent snapshot carries no liquidations; keep the ones the bar already holds.
      if (existing) carryLiquidations(existing, bar);
      if (authoritativeClosedSnapshot) this.host.series.replaceRange(bar.startTime, bucketEnd(bar.startTime, intervalMs), [bar]);
      else this.host.series.upsertBar(bar);
    }
    this.host.series.addTrades(replay, { dedupe: false });
    this.host.series.addTrades(replayOntoKeptBars);
    // Every buffered trade is now in the series, through the snapshot or the replay (CE #732).
    this.host.series.rememberTrades(state.trades);
    for (const trade of state.trades) this.host.recordLastAppliedTradeTime(trade.time);
    this.state = null;
    if (this.host.getPendingTradesCount() > 0) this.host.scheduleFlush();
    if (appliedCells) this.host.markHistoryFootprintReceived();
    if (appliedCells || replay.length || replayOntoKeptBars.length) this.host.emitHistoryPatched(previous);
    const complete = authoritativeClosedSnapshot && !this.host.hasUnsyncedBars(from, safeToExclusive);
    if (complete) {
      this.host.markRecentCoverageCompleted(from);
      this.host.integrityReporter?.report("healthy");
      // A mismatched bar is still partial after the repair, so a badge raised for it stays. A badge
      // with another cause is out of date now.
      if (!degradedByMismatchOnly(latestMeta) || this.host.degradedCause() === "other") {
        this.host.notifyDataDegraded(false, "");
      }
    }
    return complete ? "complete" : "retry";
  }
}
