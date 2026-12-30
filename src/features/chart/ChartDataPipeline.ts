/** Per-panel historical/live chart data facade. */
import { FootprintSeries, type TradeBarGap } from "../../core/model/footprint.js";
import type { AggTrade, FootprintBar } from "../../core/types.js";
import { bucketStart } from "../../core/time.js";
import { timeframeLabelForInterval } from "../../core/timeframes.js";
import type { EnvelopeMeta } from "../../core/envelope.js";
import type { ChartDataStateInputs } from "./chartDataState.js";
import { incrementPerformanceCounter, measurePerformance } from "../../core/performanceTelemetry.js";
import {
  makeDataUpdateEvent,
  snapshotFromSeries,
  type ChartDataUpdateEvent,
} from "../../core/dataUpdateEvent.js";
import { logLoadTrace } from "../../core/loadTrace.js";
import { isHostFootprintMarket } from "../../core/syncAllowlist.js";
import { sameBarType, type TradeBarType } from "../../core/tradeBars/barType.js";
import type { TradeBarBuilderKit } from "../../core/tradeBars/tradeBarBuilder.js";
import type { ChartDataPipelineServices, PipelineIntegrityReporter, TradeMarketReadiness } from "./ChartDataPipelinePorts.js";
import { LiveTradeRepairController, type RepairReconciledSummary } from "./LiveTradeRepairController.js";
import type { LiveRepairRetryReason } from "./recentCoverageRetryPolicy.js";
import {
  HistoryLoadCoordinator,
  type ExplicitHistoryReconcileState,
  type LoadHistoryOpts,
} from "./pipeline/historyLoad.js";
import { HostFootprintFeed, type HostFootprintPart, type HostFootprintResult } from "./pipeline/hostFootprint.js";
import {
  LiveTradeQueueCoordinator,
  defaultTradeFlushScheduler,
  type TradeFlushScheduler,
} from "./pipeline/liveTradeQueue.js";
import {
  PriceStepResolutionCoordinator,
  PRICE_STEP_RESOLVE_TIMEOUT_MS,
  SELECTION_PRICE_STEP_RETRY_DELAYS_MS,
} from "./pipeline/priceStepResolution.js";
import {
  RecentCoverageRepairCoordinator,
  type RecentCoverageRepairState,
  type RecentFootprintRepairOutcome,
} from "./pipeline/recentCoverageRepair.js";

export { PRICE_STEP_RESOLVE_TIMEOUT_MS, SELECTION_PRICE_STEP_RETRY_DELAYS_MS };
export type { RecentFootprintRepairOutcome, TradeFlushScheduler, LoadHistoryOpts, HostFootprintPart, HostFootprintResult };

export interface PipelineOptions {
  market: string;
  intervalMs: number;
  priceStep: number;
  pricePrecision?: number;
  services: ChartDataPipelineServices;
  scheduler?: TradeFlushScheduler;
  priceStepResolveTimeoutMs?: number;
  priceStepRetryDelaysMs?: readonly number[];
  onDataDegraded?: (degraded: boolean, detail: string) => void;
  onServerPriceStep?: (step: number) => void | Promise<void>;
}

export type PipelineDataStateInputs = Omit<ChartDataStateInputs, "historyStatus" | "footprintSupported" | "transportOffline">;

export interface OpenBucketReadiness {
  readonly market: string;
  readonly timeframe: string;
  readonly intervalMs: number;
  readonly bucket: number;
  readonly generation: number;
  readonly status: "verified" | "partial" | "live-only";
  readonly source: "repair" | "history" | "live-rollover" | "live-only";
}

function openBucketScopeKey(market: string, intervalMs: number, bucket: number, generation: number): string {
  return `${market}\u0000${intervalMs}\u0000${bucket}\u0000${generation}`;
}

function tradeBarGapDetail(gap: TradeBarGap): string {
  return `TRADE_BAR_GAP: live trades are missing after aggregate id ${gap.afterId}`;
}

export class ChartDataPipeline {
  readonly series: FootprintSeries;
  readonly services: ChartDataPipelineServices;
  readonly integrityReporter?: PipelineIntegrityReporter;

  private sessionUnsubscribe: (() => void) | null = null;
  private readinessUnsubscribe: (() => void) | null = null;
  private latestMarketReadiness: TradeMarketReadiness | null = null;
  private pendingDeferredReadiness: TradeMarketReadiness | null = null;
  private disposed = false;
  private _market: string;
  private _intervalMs: number;
  private lastAppliedTradeTime = -Infinity;
  private generation = 0;
  /** Aborted on dispose so a pending step-lookup retry leaves no timer behind. */
  private readonly disposal = new AbortController();
  private onDataDegraded?: (degraded: boolean, detail: string, mismatchOnly?: boolean) => void;
  /** What raised the partial-data badge that is up now (CE #766); null while it is down. */
  private degradedCause: "mismatch" | "other" | null = null;
  private readonly repair: LiveTradeRepairController;
  private readonly priceStepCoordinator: PriceStepResolutionCoordinator;
  private readonly tradeQueueCoordinator: LiveTradeQueueCoordinator;
  private readonly historyCoordinator: HistoryLoadCoordinator;
  private readonly recentRepairCoordinator: RecentCoverageRepairCoordinator;
  /** Footprint cells the host supplies for this market (CE #804); idle on every other market. */
  private readonly hostFootprint: HostFootprintFeed;
  /** Tick, volume or range bars (CE #533); null for time bars. */
  private tradeBarType: TradeBarType | null = null;
  /** The trade-bar gap already reported, and the newest live trade a full queue dropped (CE #731). */
  private reportedTradeBarGap: TradeBarGap | null = null;
  private droppedTradeBarId: number | null = null;

  onUpdate: ((event: ChartDataUpdateEvent) => void) | null = null;
  onBeforeUpdate: ((kind: ChartDataUpdateEvent["kind"]) => void) | null = null;
  onHistoryCandlesReady: (() => void) | null = null;
  onBarClose: ((closed: FootprintBar) => void) | null = null;
  /** Trade bars miss live trades and need `repair` pages (CE #731); called again when the stream reconnects. */
  onTradeBarGap: (() => void) | null = null;

  /** Last state this pipeline reported to its integrity gate. */
  private integrityState: { state: "pending" | "healthy" | "error"; detail: string } = { state: "healthy", detail: "" };
  private readonly verifiedOpenBuckets = new Map<string, "repair" | "history">();
  private lastReconciledScope: { market: string; intervalMs: number; generation: number; maxBucket: number } | null = null;
  private lastSettledHistoryScope: { market: string; intervalMs: number; generation: number; bucket: number } | null = null;

  constructor(opts: PipelineOptions) {
    this._market = opts.market;
    this._intervalMs = opts.intervalMs;
    this.services = opts.services;
    const integrityReporter = this.services.acquirePipelineIntegrityReporter?.();
    // A trade identity conflict stays reported until the series is reset: unrelated
    // history or repair successes do not re-derive the contradicted trade.
    // Always wrapped, so the chart's own data state knows its gate even without a shared reporter.
    this.integrityReporter = {
      report: (state, detail) => {
        if (this.conflictHeld() && state !== "error") return;
        this.integrityState = { state, detail: detail ?? "" };
        integrityReporter?.report(state, detail);
      },
      dispose: () => integrityReporter?.dispose(),
    };
    const onDataDegraded = opts.onDataDegraded;
    this.onDataDegraded = onDataDegraded && ((degraded, detail, mismatchOnly = false) => {
      if (!degraded && this.conflictHeld()) return;
      this.degradedCause = !degraded ? null : mismatchOnly ? "mismatch" : "other";
      onDataDegraded(degraded, detail);
    });
    this.series = new FootprintSeries({ intervalMs: opts.intervalMs, priceStep: opts.priceStep, referenceMarket: opts.market });
    if (opts.pricePrecision !== undefined) this.series.setPricePrecision(opts.pricePrecision);

    this.hostFootprint = new HostFootprintFeed(this.series);
    this.hostFootprint.configure(this._market, isHostFootprintMarket(this._market));

    this.priceStepCoordinator = new PriceStepResolutionCoordinator({
      series: this.series,
      services: this.services,
      stepResolveTimeoutMs: opts.priceStepResolveTimeoutMs ?? PRICE_STEP_RESOLVE_TIMEOUT_MS,
      stepRetryDelaysMs: opts.priceStepRetryDelaysMs ?? SELECTION_PRICE_STEP_RETRY_DELAYS_MS,
      disposalSignal: this.disposal.signal,
      onServerPriceStep: opts.onServerPriceStep,
      isDisposed: () => this.disposed,
      getMarket: () => this._market,
      setPriceStep: (step) => this.setPriceStep(step),
      emitMetadataUpdated: () => this._emitUpdate("metadata-updated", "metadata"),
    });

    this.historyCoordinator = new HistoryLoadCoordinator({
      integrityReporter: this.integrityReporter,
      notifyDataDegraded: (degraded, detail, mismatchOnly) => this.onDataDegraded?.(degraded, detail, mismatchOnly),
      onHistoryCandlesReady: () => this.onHistoryCandlesReady?.(),
      isDisposed: () => this.disposed,
      getGeneration: () => this.generation,
      getMarket: () => this._market,
      getIntervalMs: () => this._intervalMs,
      getTimeframe: () => timeframeLabelForInterval(this._intervalMs),
      isBlockingCandleMaintenance: () => this.repair.isBlockingCandleMaintenance(),
      beginExplicitHistory: (range) => this.repair.beginExplicitHistory(range),
      finishExplicitHistory: (token) => this.repair.finishExplicitHistory(token),
      cancelRecentFootprintCoverageRepair: () => this.cancelRecentFootprintCoverageRepair(),
      reportServerPriceStep: (meta) => this.priceStepCoordinator.reportServerPriceStep(meta),
      getPendingTrades: () => this.tradeQueueCoordinator.getPendingTrades(),
      getPendingTradesCount: () => this.tradeQueueCoordinator.getPendingCount(),
      filterPendingTrades: (predicate) => {
        this.tradeQueueCoordinator.filterPendingTrades(predicate);
      },
      enqueuePendingTrades: (trades) => this.tradeQueueCoordinator._enqueuePendingTrades(trades),
      scheduleFlush: () => this._scheduleFlush(),
      cancelFlush: () => this._cancelFlush(),
      beforeUpdateKeepsPlan: (kind, generation, owned) => this._beforeUpdateKeepsPlan(kind, generation, owned),
      emitUpdate: (kind, source, previous, metadata) => this._emitUpdate(kind, source, previous, metadata),
      recordLastAppliedTradeTime: (time) => this.recordLastAppliedTradeTime(time),
      runPatchDayNow: (from, toExclusive, generation) => this._patchDayNow(from, toExclusive, generation),
    }, this.series);

    this.recentRepairCoordinator = new RecentCoverageRepairCoordinator({
      series: this.series,
      services: this.services,
      integrityReporter: this.integrityReporter,
      notifyDataDegraded: (degraded, detail) => this.onDataDegraded?.(degraded, detail),
      degradedCause: () => this.degradedCause,
      isDisposed: () => this.disposed,
      isPaused: () => this.tradeQueueCoordinator.paused,
      getGeneration: () => this.generation,
      getMarket: () => this._market,
      getIntervalMs: () => this._intervalMs,
      isBlockingMaintenance: () => this.repair.isBlockingMaintenance(),
      hasPatchDayInFlight: () => this.historyCoordinator.patchDayController !== null,
      hasFillCellsInFlight: () => this.historyCoordinator.fillCellsInFlightKey !== null,
      getPendingTradesCount: () => this.tradeQueueCoordinator.getPendingCount(),
      filterPendingTrades: (predicate) => {
        this.tradeQueueCoordinator.filterPendingTrades(predicate);
      },
      scheduleFlush: () => this._scheduleFlush(),
      cancelFlush: () => this._cancelFlush(),
      handleMeta: (meta, reportDegraded) => this.historyCoordinator.handleMeta(meta, reportDegraded),
      beforeUpdateKeepsPlan: (kind, generation, owned) => this._beforeUpdateKeepsPlan(kind, generation, owned),
      emitHistoryPatched: (previous) => this._emitUpdate("history-patched", "history", previous),
      recordLastAppliedTradeTime: (time) => this.recordLastAppliedTradeTime(time),
      hasUnsyncedBars: (from, to) => this.historyCoordinator.hasUnsyncedBars(from, to),
      markHistoryFootprintReceived: () => { this.historyCoordinator.activeHistoryFootprintReceived = true; },
      markRecentCoverageCompleted: (from) => this.historyCoordinator.markRecentCoverageCompleted(from),
    });

    this.tradeQueueCoordinator = new LiveTradeQueueCoordinator({
      services: this.services,
      integrityReporter: this.integrityReporter,
      notifyDataDegraded: (degraded, detail) => this.onDataDegraded?.(degraded, detail),
      isDisposed: () => this.disposed,
      getMarket: () => this._market,
      getIntervalMs: () => this._intervalMs,
      getGeneration: () => this.generation,
      isBlockingMaintenance: () => this.repair.isBlockingMaintenance() || this.reportedTradeBarGap !== null,
      isTradeBarMode: () => this.tradeBarType !== null,
      recordRecentRepairTrade: (trade) => {
        this.hostFootprint.record(trade);
        this.historyCoordinator.holdDeferredTrade(trade);
        return this.recentRepairCoordinator.recordIncomingTrade(trade);
      },
      handleRepairTrade: (trade) => this.repair.handleTrade(trade),
      getExplicitHistoryReconcile: () => this.historyCoordinator.explicitHistoryReconcile,
      shouldDeferExplicitHistoryTrade: (state, trade) => this.historyCoordinator.shouldDeferExplicitHistoryTrade(state, trade),
      abortExplicitHistoryOverflow: () => this.historyCoordinator.abortExplicitHistoryOverflow(),
      cancelRecentFootprintCoverageRepair: () => this.cancelRecentFootprintCoverageRepair(),
      // Trade bars have no time-bucket repair; the next trade's id shows the gap (CE #731).
      recoverDataLoss: (dropped) => (this.tradeBarType === null ? this.repair.recoverDataLoss(dropped) : this.noteDroppedTradeBarTrades(dropped)),
      markTradeAppliedForRepairs: (trade) => {
        this.recentRepairCoordinator.markAppliedTrade(trade);
        this.historyCoordinator.markExplicitTradeApplied(trade);
      },
      recordLastAppliedTradeTime: (time) => this.recordLastAppliedTradeTime(time),
      emitBarClose: (closed) => this.onBarClose?.(closed),
      emitUpdateEvent: (event) => this._dispatchUpdateEvent(event),
      _scheduleFlush: () => this._scheduleFlush(),
      _cancelFlush: () => this._cancelFlush(),
      _flushTrades: (limit, budgetMs) => this._flushTrades(limit, budgetMs),
    }, this.series, opts.scheduler ?? defaultTradeFlushScheduler());

    this.repair = new LiveTradeRepairController({
      services: this.services,
      series: this.series,
      integrityReporter: this.integrityReporter,
      isDisposed: () => this.disposed,
      getGeneration: () => this.generation,
      getMarket: () => this._market,
      getIntervalMs: () => this._intervalMs,
      getLastAppliedTradeTime: () => this.lastAppliedTradeTime,
      onBeforeHistoryPatch: () => this.onBeforeUpdate?.("history-patched"),
      emitHistoryPatch: (previous) => this._emitUpdate("history-patched", "history", previous),
      reconcileHistorySnapshot: (input) => this.historyCoordinator.reconcileRepairSnapshot(input),
      handleMeta: (meta) => this.historyCoordinator.handleLiveBootstrapMeta(meta),
      setDataDegraded: (degraded, detail) => this.onDataDegraded?.(degraded, detail),
      reportIdentityConflicts: (count) => this.tradeQueueCoordinator.reportIdentityConflicts(count),
      scheduleRecentCoverageRetry: (attempt, retry, reason) => this.recentRepairCoordinator.scheduleRetry(attempt, retry, reason),
      onReconciled: (summary) => {
        this.tradeQueueCoordinator.markReconciled();
        this.markRepairReconciled(summary);
      },
      onRepairPending: (info) => this.markRepairPending(info),
      trace: (stage, fields) => logLoadTrace(this.historyCoordinator.activeHistoryTraceId, stage, fields),
    });

    this.integrityReporter.report("healthy");
    this.tradeQueueCoordinator.subscribe();
    const readinessSupported = typeof this.services.subscribeToTradeMarketReadiness === "function";
    this.sessionUnsubscribe = this.services.subscribeToTradeSessions?.((session) => {
      this.cancelRecentFootprintCoverageRepair();
      // Trade bars rebuild from their own history and live trades (CE #533), not from bucket repair.
      if (this.tradeBarType !== null) {
        this.retryTradeBarGap();
        return;
      }
      this.repair.onSession(session, !readinessSupported && !this.priceStepCoordinator.pendingMarketMetadata);
    }) ?? null;
    this.readinessUnsubscribe = this.services.subscribeToTradeMarketReadiness?.((readiness) => {
      if (this.disposed) return;
      if (readiness.market !== this._market) return;
      // A venue-recovery gap is repaired once; a later timeframe change replays only the boundary.
      const { repairFrom: _repairFrom, ...boundary } = readiness;
      this.latestMarketReadiness = boundary;
      if (this.priceStepCoordinator.pendingMarketMetadata) {
        this.pendingDeferredReadiness = readiness;
        return;
      }
      logLoadTrace(this.historyCoordinator.activeHistoryTraceId, "stream.market.acknowledged", { market: readiness.market, generation: readiness.generation });
      if (this.tradeBarType !== null) {
        this.retryTradeBarGap();
        return;
      }
      this.repair.onMarketReady(readiness);
    }) ?? null;
  }

  get market(): string { return this._market; }
  get intervalMs(): number { return this._intervalMs; }
  get currentGeneration(): number { return this.generation; }
  get liveBootstrapReconciled(): boolean { return this.repair.isReconciled; }

  get activeHistoryTraceId(): string | undefined { return this.historyCoordinator.activeHistoryTraceId; }
  set activeHistoryTraceId(value: string | undefined) { this.historyCoordinator.activeHistoryTraceId = value; }
  get activeHistoryFootprintReceived(): boolean { return this.historyCoordinator.activeHistoryFootprintReceived; }
  set activeHistoryFootprintReceived(value: boolean) { this.historyCoordinator.activeHistoryFootprintReceived = value; }
  get activeHistoryFootprintAvailable(): boolean { return this.historyCoordinator.activeHistoryFootprintAvailable; }
  set activeHistoryFootprintAvailable(value: boolean) { this.historyCoordinator.activeHistoryFootprintAvailable = value; }
  get activeHistoryFootprintCoverageComplete(): boolean { return this.historyCoordinator.activeHistoryFootprintCoverageComplete; }
  set activeHistoryFootprintCoverageComplete(value: boolean) { this.historyCoordinator.activeHistoryFootprintCoverageComplete = value; }
  get activeHistoryCandleSourceGap(): { from: number; to: number } | null { return this.historyCoordinator.activeHistoryCandleSourceGap; }
  set activeHistoryCandleSourceGap(value: { from: number; to: number } | null) { this.historyCoordinator.activeHistoryCandleSourceGap = value; }
  get activeHistoryCandlesOnly(): boolean { return this.historyCoordinator.activeHistoryCandlesOnly; }
  set activeHistoryCandlesOnly(value: boolean) { this.historyCoordinator.activeHistoryCandlesOnly = value; }
  get pendingStepCorrection(): Promise<number | null> { return this.priceStepCoordinator.pendingStepCorrection; }
  set pendingStepCorrection(value: Promise<number | null>) { this.priceStepCoordinator.pendingStepCorrection = value; }

  /** @internal White-box test compatibility bridge; do not call from production code. */
  get pendingTrades(): AggTrade[] { return this.tradeQueueCoordinator.pendingTrades; }
  set pendingTrades(trades: AggTrade[]) { this.tradeQueueCoordinator.pendingTrades = trades; }
  /** @internal White-box test compatibility bridge. */
  get pendingTradeDataLoss(): boolean { return this.tradeQueueCoordinator.pendingTradeDataLoss; }
  set pendingTradeDataLoss(value: boolean) { this.tradeQueueCoordinator.pendingTradeDataLoss = value; }
  /** @internal White-box test compatibility bridge. */
  get pendingTradeOverloaded(): boolean { return this.tradeQueueCoordinator.pendingTradeOverloaded; }
  set pendingTradeOverloaded(value: boolean) { this.tradeQueueCoordinator.pendingTradeOverloaded = value; }
  /** @internal White-box test compatibility bridge. */
  get explicitHistoryReconcile(): ExplicitHistoryReconcileState | null { return this.historyCoordinator.explicitHistoryReconcile; }
  set explicitHistoryReconcile(state: ExplicitHistoryReconcileState | null) { this.historyCoordinator.explicitHistoryReconcile = state; }
  /** @internal White-box test compatibility bridge. */
  get recentCoverageRepair(): RecentCoverageRepairState | null { return this.recentRepairCoordinator.state; }
  set recentCoverageRepair(state: RecentCoverageRepairState | null) { this.recentRepairCoordinator.state = state; }
  /** @internal White-box test compatibility bridge. */
  get historyController(): AbortController | null { return this.historyCoordinator.historyController; }
  set historyController(controller: AbortController | null) { this.historyCoordinator.historyController = controller; }
  /** @internal White-box test compatibility bridge. */
  get fillCellsAttempted(): Map<number, number> { return this.historyCoordinator.fillCellsAttempted; }
  /** @internal White-box test compatibility arrow callback. */
  readonly handleMeta = (meta: EnvelopeMeta | undefined, reportDegraded = true): void => {
    this.historyCoordinator.handleMeta(meta, reportDegraded);
  };

  setRecentCoverageRetryScheduler(scheduler: ((attempt: number, retry: () => boolean, reason: LiveRepairRetryReason) => void) | null): void {
    this.recentRepairCoordinator.setRetryScheduler(scheduler);
  }

  /** The pipeline-owned part of the chart's data state (#314); see chartDataState.ts. */
  dataStateInputs(): PipelineDataStateInputs {
    const gap = this.historyCoordinator.activeHistoryCandleSourceGap;
    const candleSourceGapDetail = gap
      ? `Gap ${new Date(gap.from).toISOString()} .. ${new Date(gap.to).toISOString()}`
      : "";
    let footprintDetail = this.historyCoordinator.activeHistoryFootprintDetail;
    if (!footprintDetail) {
      if (this.tradeQueueCoordinator.pendingTradeDataLoss && this.integrityState.detail) {
        footprintDetail = this.integrityState.detail;
      } else if (this.recentRepairCoordinator.state !== null) {
        footprintDetail = "Recent footprint coverage repair in progress";
      } else if (
        this.historyCoordinator.activeHistoryCoverageSeen
        && !this.historyCoordinator.activeHistoryFootprintCoverageComplete
        && Number.isFinite(this.historyCoordinator.activeHistoryFootprintUncoveredFrom)
      ) {
        footprintDetail = `Uncovered from ${new Date(this.historyCoordinator.activeHistoryFootprintUncoveredFrom).toISOString()}`;
      }
    }
    return {
      historyErrorDetail: this.historyCoordinator.activeHistoryErrorDetail,
      candleSourceGap: gap !== null,
      candleSourceGapDetail,
      integrity: this.integrityState.state,
      integrityDetail: this.integrityState.detail,
      liveTradesDropped: this.tradeQueueCoordinator.pendingTradeDataLoss,
      liveBacklogOverloaded: this.tradeQueueCoordinator.pendingTradeOverloaded,
      footprintReceived: this.historyCoordinator.activeHistoryFootprintReceived,
      footprintCoverageReported: this.historyCoordinator.activeHistoryCoverageSeen,
      footprintCoverageComplete: this.historyCoordinator.activeHistoryFootprintCoverageComplete,
      footprintHistoryDegraded: this.historyCoordinator.activeHistoryFootprintDegraded,
      footprintDetail,
      recentFootprintRepairActive: this.recentRepairCoordinator.state !== null,
      footprintDeferred: this.historyCoordinator.footprintCellsDeferred,
      lastTradeTime: Number.isFinite(this.lastAppliedTradeTime) ? this.lastAppliedTradeTime : null,
      ...(this.hostFootprint.isActive && this.series.hostProvidesCells ? this.hostFootprintDataState() : {}),
    };
  }

  /** With host cells (CE #804) the answers about the server's footprint do not apply. */
  private hostFootprintDataState(): Partial<PipelineDataStateInputs> {
    const missing = this.hostFootprintGaps().length;
    return {
      footprintReceived: this.hostFootprint.hasCells,
      footprintCoverageReported: true,
      footprintCoverageComplete: missing === 0,
      footprintHistoryDegraded: false,
      footprintDetail: missing > 0 ? `${missing} bar(s) wait for the host's cells` : "",
      recentFootprintRepairActive: false,
      footprintDeferred: false,
    };
  }

  /**
   * Puts one part of the host's cells on the chart (CE #804). Only the bars of the part change;
   * candles, view and price scale stay as they are.
   */
  applyHostFootprintCells(part: HostFootprintPart): HostFootprintResult {
    if (this.disposed) return { applied: 0, rejected: [], stale: true };
    const { result, changed } = this.hostFootprint.apply(part, Date.now());
    this.syncHostFootprintBars(changed);
    return result;
  }

  /** Loaded bars that still wait for the host's cells, newest first (CE #804). */
  hostFootprintGaps(): number[] { return this.disposed ? [] : this.hostFootprint.gaps(Date.now()); }

  private syncHostFootprintBars(starts: readonly number[]): void {
    if (!starts.some((start) => this.series.get(start) !== undefined)) return;
    const previous = snapshotFromSeries(this.series);
    this.onBeforeUpdate?.("history-patched");
    if (this.series.syncHostCells(starts) > 0) {
      this._emitUpdate("history-patched", "history", previous, { priceChanged: false });
    }
  }

  /** The owner calls this when the host took over or gave back this market, or the server's answer about it changed (CE #804). */
  syncHostFootprintSupport(): void {
    if (this.disposed) return;
    const previous = snapshotFromSeries(this.series);
    if (!this.hostFootprint.configure(this._market, isHostFootprintMarket(this._market))) return;
    if (this.series.length === 0) return;
    this.onBeforeUpdate?.("history-patched");
    this._emitUpdate("history-patched", "history", previous, { priceChanged: false });
  }

  cancelHistoryLoad(): void { this.historyCoordinator.cancelHistoryLoad(); }
  /** OHLC-only indicator warm-up in front of the loaded history (CE #541). */
  loadIndicatorWarmup(warmupBars: number, maxBars?: number): Promise<boolean> {
    return this.historyCoordinator.loadIndicatorWarmup(warmupBars, maxBars);
  }
  /** Warm-up bars already loaded for the current generation (CE #541). */
  indicatorWarmupLoadedBars(): number { return this.historyCoordinator.indicatorWarmupLoadedBars(); }
  /** True while the loaded history's footprint cells wait for a consumer (CE #549). */
  get footprintCellsDeferred(): boolean { return this.historyCoordinator.footprintCellsDeferred; }
  /** Inclusive ranges whose cells are still deferred, oldest first (CE #549). */
  deferredCellRanges(): ReadonlyArray<{ from: number; to: number }> { return this.historyCoordinator.deferredCellRanges(); }
  /** Loads the deferred cells of `[from, to]`, newest window first (CE #549). */
  loadDeferredCells(from: number, to: number): Promise<boolean> { return this.historyCoordinator.loadDeferredCells(from, to); }
  /** Restores memory-evicted footprint cells for `[from, to]` via normal history reads. */
  restoreEvictedCells(from: number, to: number, options?: { respectBudget?: boolean }): Promise<boolean> {
    return this.historyCoordinator.restoreEvictedCells(from, to, options);
  }
  /** Replay: restores memory-evicted footprint cells into `sink` instead of mutating the series. */
  restoreEvictedCellsInto(sink: (bars: readonly FootprintBar[]) => void): Promise<boolean> {
    return this.historyCoordinator.restoreEvictedCellsInto(sink);
  }
  /** Drops the deferred cell state and stops its load (CE #549). */
  clearDeferredCells(): void { this.historyCoordinator.clearDeferredCells(); }
  /** Replay: loads every deferred cell into `sink` instead of the series (CE #549). */
  loadDeferredCellsInto(sink: (bars: readonly FootprintBar[]) => void): Promise<boolean> {
    return this.historyCoordinator.loadDeferredCellsInto(sink);
  }
  cancelPatchDay(): void { this.historyCoordinator.cancelPatchDay(); }
  async loadHistory(opts: LoadHistoryOpts): Promise<void> {
    const market = this._market;
    const intervalMs = this._intervalMs;
    const generation = this.generation;
    await this.historyCoordinator.loadHistory(opts);
    if (!this.disposed && generation === this.generation && market === this._market && intervalMs === this._intervalMs) {
      this.lastSettledHistoryScope = {
        market,
        intervalMs,
        generation,
        bucket: bucketStart(Date.now(), intervalMs),
      };
    }
  }
  getOpenBucketReadiness(
    bar: FootprintBar,
    opts?: { market?: string; timeframe?: string; now?: number },
  ): OpenBucketReadiness {
    const now = opts?.now ?? Date.now();
    const market = opts?.market ?? this._market;
    const intervalMs = this._intervalMs;
    const timeframe = opts?.timeframe ?? timeframeLabelForInterval(intervalMs);
    const generation = this.generation;
    const openBucket = bucketStart(now, intervalMs);

    if (bar.startTime < openBucket) {
      return {
        market,
        timeframe,
        intervalMs,
        bucket: bar.startTime,
        generation,
        status: bar.completeness === "partial" ? "partial" : "verified",
        source: "history",
      };
    }
    if (bar.completeness === "partial") {
      return {
        market,
        timeframe,
        intervalMs,
        bucket: bar.startTime,
        generation,
        status: "partial",
        source: "history",
      };
    }
    if (market !== this._market) {
      return {
        market,
        timeframe,
        intervalMs,
        bucket: bar.startTime,
        generation,
        status: "live-only",
        source: "live-only",
      };
    }

    const scopeKey = openBucketScopeKey(market, intervalMs, bar.startTime, generation);
    const verifiedSource = this.verifiedOpenBuckets.get(scopeKey);
    if (verifiedSource && (verifiedSource === "history" || this.series.isRepairOwned(bar.startTime) || bar.sources?.includes("history"))) {
      return {
        market,
        timeframe,
        intervalMs,
        bucket: bar.startTime,
        generation,
        status: "verified",
        source: verifiedSource,
      };
    }
    if (bar.sources?.includes("history")) {
      return {
        market,
        timeframe,
        intervalMs,
        bucket: bar.startTime,
        generation,
        status: "verified",
        source: "history",
      };
    }
    if (
      this.repair.isReconciled
      && !this.repair.hasPendingOrActiveOrFailedRepair()
      && this.lastReconciledScope !== null
      && this.lastReconciledScope.market === market
      && this.lastReconciledScope.intervalMs === intervalMs
      && this.lastReconciledScope.generation === generation
      && bar.startTime > this.lastReconciledScope.maxBucket
    ) {
      return {
        market,
        timeframe,
        intervalMs,
        bucket: bar.startTime,
        generation,
        status: "verified",
        source: "live-rollover",
      };
    }
    if (
      !this.repair.hasPendingOrActiveOrFailedRepair()
      && this.lastSettledHistoryScope !== null
      && this.lastSettledHistoryScope.market === market
      && this.lastSettledHistoryScope.intervalMs === intervalMs
      && this.lastSettledHistoryScope.generation === generation
      && bar.startTime > this.lastSettledHistoryScope.bucket
    ) {
      return {
        market,
        timeframe,
        intervalMs,
        bucket: bar.startTime,
        generation,
        status: "verified",
        source: "live-rollover",
      };
    }
    return {
      market,
      timeframe,
      intervalMs,
      bucket: bar.startTime,
      generation,
      status: "live-only",
      source: "live-only",
    };
  }
  isOpenBarLiveOnly(
    bar: FootprintBar,
    opts?: { market?: string; timeframe?: string; now?: number },
  ): boolean {
    return this.getOpenBucketReadiness(bar, opts).status === "live-only";
  }
  cancelRecentFootprintCoverageRepair(): void { this.recentRepairCoordinator.cancel(); }
  repairRecentFootprintCoverage(from: number, to: number): Promise<RecentFootprintRepairOutcome> {
    return this.recentRepairCoordinator.repair(from, to);
  }
  refreshLiveBarOHLC(): Promise<void> { return this.historyCoordinator.refreshLiveBarOHLC(); }
  cancelLiveBarOHLCRefresh(): void { this.historyCoordinator.cancelLiveBarOHLCRefresh(); }
  applyLiveBarSeed(
    bars: readonly FootprintBar[],
    opts: { market: string; intervalMs: number; from: number; observedAt: number; fillMissingOnly?: boolean; generation?: number },
  ): number[] {
    const generation = this.generation;
    const missingBefore = new Set<number>();
    for (const bar of bars) {
      if (this.series.get(bar.startTime) === undefined) missingBefore.add(bar.startTime);
    }
    const applied = this.historyCoordinator.applyLiveBarSeed(bars, opts);
    if (!this.disposed && generation === this.generation && opts.market === this._market && opts.intervalMs === this._intervalMs) {
      for (const startTime of applied) {
        if (missingBefore.has(startTime) || this.series.get(startTime)?.sources?.includes("history")) {
          this.markOpenBucketVerified(startTime, generation, "history");
        }
      }
    }
    return applied;
  }

  private resetForSwitch(): void {
    this.tradeQueueCoordinator.resetOnConfigOrStepChange();
    this.forgetTradeBarGap();
    this.lastAppliedTradeTime = -Infinity;
    this.historyCoordinator.resetForConfigChange(false);
    this.integrityReporter?.report("healthy");
    this.onDataDegraded?.(false, "");
  }

  async changeConfig(opts: { market?: string; intervalMs?: number }): Promise<void> {
    if (this.disposed) return;
    const marketChanged = opts.market !== undefined && opts.market !== this._market;
    const tfChanged = opts.intervalMs !== undefined && opts.intervalMs !== this._intervalMs;
    if (marketChanged || tfChanged) this.repair.cancel();
    if (marketChanged) {
      this.latestMarketReadiness = null;
      this.pendingDeferredReadiness = null;
      this._market = opts.market!;
    }
    if (tfChanged) this._intervalMs = opts.intervalMs!;
    if (marketChanged || tfChanged) {
      this.cancelRecentFootprintCoverageRepair();
      this.generation++;
      this.historyCoordinator.resetForConfigChange(true);
      // Clear stale series/queues synchronously so superseded switches never leave old-market bars
      // visible, while keeping new-market subscription & repair gated until priceStep resolves.
      this.resetForSwitch();
      if (marketChanged) this.tradeQueueCoordinator.clearSubscription();
      if (tfChanged) this.series.setInterval(this._intervalMs);
      else if (marketChanged) this.series.clear();
      if (marketChanged) this.hostFootprint.configure(this._market, isHostFootprintMarket(this._market));
    }
    if (marketChanged || (tfChanged && this.priceStepCoordinator.pendingMarketMetadata)) {
      const generation = this.generation;
      await (marketChanged
        ? this.priceStepCoordinator.trackMarketSwitch(this._market)
        : this.priceStepCoordinator.awaitPendingMarketMetadata());
      if (this.disposed || generation !== this.generation) {
        if (!this.priceStepCoordinator.pendingMarketMetadata) this.tradeQueueCoordinator.ensureDesiredSubscription();
        return;
      }
    }
    if (tfChanged || marketChanged) this.resetForSwitch();
    this.tradeQueueCoordinator.ensureDesiredSubscription();
    if (this.tradeBarType !== null) return;
    if (marketChanged && this.pendingDeferredReadiness?.market === this._market) {
      const readiness = this.pendingDeferredReadiness;
      this.pendingDeferredReadiness = null;
      this.repair.onMarketReady(readiness);
    } else if (tfChanged && !marketChanged && this.latestMarketReadiness?.market === this._market) {
      // The acknowledged boundary can be hours old. Repairing from it would let the live tail stretch
      // the replaced range over the history just loaded for the new timeframe, so start from now.
      const readiness = this.latestMarketReadiness;
      this.repair.onMarketReady({ ...readiness, boundaryAt: Math.max(readiness.boundaryAt, Date.now()) });
    }
  }

  setPaused(paused: boolean): void { this.tradeQueueCoordinator.setPaused(paused); }

  /** Tick, volume or range bars on this chart (CE #533); null for time bars. */
  get tradeBarMode(): TradeBarType | null { return this.tradeBarType; }

  /**
   * Switches between time bars (null) and one trade-bar type (CE #533). Any change clears
   * the series and stops time-bucket history, patching and repair; the caller then loads
   * the matching history (trade-bar pages, or the time history again).
   */
  setTradeBarType(barType: TradeBarType | null, kit: TradeBarBuilderKit | null = null): boolean {
    if (this.disposed) return false;
    const previousType = this.series.tradeBarType;
    this.tradeBarType = barType;
    if (previousType === null && barType === null) return false;
    if (previousType !== null && barType !== null && sameBarType(previousType, barType)) return false;
    this.cancelRecentFootprintCoverageRepair();
    this.repair.cancel();
    this.generation++;
    this.historyCoordinator.cancelHistoryLoad();
    this.historyCoordinator.cancelPatchDay();
    this.historyCoordinator.resetForConfigChange(true);
    this.lastAppliedTradeTime = -Infinity;
    this.tradeQueueCoordinator.resetBarCloseTracking();
    this.integrityReporter?.report("healthy");
    this.onDataDegraded?.(false, "");
    this.forgetTradeBarGap();
    const previous = snapshotFromSeries(this.series);
    this.series.setTradeBarType(barType, kit);
    this._emitUpdate("series-cleared", "config", previous);
    return true;
  }

  /**
   * Gives the series the trade-bar builder code it was switched without (CE #533). Live
   * trades held while the code loaded wait for history as before; nothing redraws.
   */
  attachTradeBarBuilder(kit: TradeBarBuilderKit): void {
    if (this.disposed) return;
    this.series.attachTradeBarBuilder(kit);
  }

  /** Applies one trade-bar history page (CE #533): the newest bars, older bars in front, or a gap's bars again. */
  applyTradeBarPage(bars: readonly FootprintBar[], placement: "latest" | "older" | "repair", generation = this.generation): boolean {
    if (this.disposed || this.tradeBarType === null || generation !== this.generation) return false;
    // Bars loaded again for a gap are a background repair: the view stays where the user has it.
    const kind = placement === "latest" && this.series.tradeBarGap === null ? "history-loaded" : "history-patched";
    const previous = snapshotFromSeries(this.series);
    this.onBeforeUpdate?.(kind);
    this.series.loadTradeBars(bars, placement);
    const last = this.series.at(this.series.length - 1);
    if (last?.tradeBar) this.recordLastAppliedTradeTime(last.tradeBar.closeTime);
    this._emitUpdate(kind, "history", previous);
    this.syncTradeBarGap();
    return true;
  }

  /** Builds trade bars from live trades alone when history is unavailable (CE #533). */
  startTradeBarsWithoutHistory(generation = this.generation): boolean {
    if (this.disposed || this.tradeBarType === null || generation !== this.generation) return false;
    if (!this.series.tradeBarsAwaitingHistory) return false;
    const previous = snapshotFromSeries(this.series);
    this.series.startTradeBarsWithoutHistory();
    this._emitUpdate("history-loaded", "history", previous);
    this.syncTradeBarGap();
    return true;
  }

  /** The caller tried to load the missing trades and could not; the chart keeps saying so (CE #731). */
  reportTradeBarGapUnrepaired(): void {
    if (this.disposed || this.reportedTradeBarGap === null) return;
    this.integrityReporter?.report("error", tradeBarGapDetail(this.reportedTradeBarGap));
  }

  /** The chart has no history to load the missing trades from: it goes on, with their bars partial (CE #731). */
  dropTradeBarGap(): void {
    if (this.disposed || this.tradeBarType === null) return;
    this.series.dropTradeBarGap();
    this.syncTradeBarGap();
  }

  /** Reports a new trade-bar gap and asks for its repair, or clears the report once a page covered it. */
  private syncTradeBarGap(): void {
    if (this.disposed || this.tradeBarType === null) return;
    const gap = this.series.tradeBarGap;
    if (gap !== null) {
      if (gap === this.reportedTradeBarGap) return;
      this.reportedTradeBarGap = gap;
      const detail = tradeBarGapDetail(gap);
      this.integrityReporter?.report("pending", detail);
      this.onDataDegraded?.(true, detail);
      this.onTradeBarGap?.();
      return;
    }
    const covered = this.droppedTradeBarId === null || (this.series.tradeBarLastId ?? -1) >= this.droppedTradeBarId;
    if (!covered || (this.reportedTradeBarGap === null && this.droppedTradeBarId === null)) return;
    this.forgetTradeBarGap();
    this.tradeQueueCoordinator.markReconciled();
    this.integrityReporter?.report("healthy");
    this.onDataDegraded?.(false, "");
  }

  /** A new connection is a new chance for a gap whose earlier repair gave up. */
  private retryTradeBarGap(): void {
    if (this.reportedTradeBarGap !== null) this.onTradeBarGap?.();
  }

  private noteDroppedTradeBarTrades(dropped: readonly AggTrade[]): void {
    for (const trade of dropped) {
      if (trade.liquidation === true) continue;
      // Without an id nothing can show that a page brought the trade back.
      const id = /^[0-9]{1,16}$/.test(trade.id ?? "") ? Number(trade.id) : Infinity;
      if (this.droppedTradeBarId === null || id > this.droppedTradeBarId) this.droppedTradeBarId = id;
    }
  }

  private forgetTradeBarGap(): void {
    this.reportedTradeBarGap = null;
    this.droppedTradeBarId = null;
  }

  patchDay(dayTs: number): Promise<void> { return this.historyCoordinator.patchDay(dayTs); }
  fillMissingCells(from: number, to: number): void { this.historyCoordinator.fillMissingCells(from, to); }

  setPriceStep(step: number): void {
    if (this.disposed || step <= 0) return;
    this.cancelRecentFootprintCoverageRepair();
    this.repair.cancel();
    this.generation++;
    this.historyCoordinator.resetForPriceStep();
    this.tradeQueueCoordinator.resetOnConfigOrStepChange();
    this.forgetTradeBarGap();
    this.lastAppliedTradeTime = -Infinity;
    this.integrityReporter?.report("healthy");
    this.onDataDegraded?.(false, "");
    const previous = snapshotFromSeries(this.series);
    this.series.setPriceStep(step);
    this._emitUpdate("price-step-reset", "config", previous);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disposal.abort();
    this.recentRepairCoordinator.dispose();
    this.repair.dispose();
    this.generation++;
    this.historyCoordinator.dispose();
    this.tradeQueueCoordinator.dispose();
    this.sessionUnsubscribe?.();
    this.sessionUnsubscribe = null;
    this.readinessUnsubscribe?.();
    this.readinessUnsubscribe = null;
    this.integrityReporter?.dispose();
    this.onUpdate = null;
    this.onBeforeUpdate = null;
    this.onHistoryCandlesReady = null;
    this.onBarClose = null;
    this.onTradeBarGap = null;
  }

  // Internal/test-hook delegates
  private _patchDayNow(from: number, toExclusive: number, generation: number): Promise<void> {
    return this.historyCoordinator._patchDayNow(from, toExclusive, generation);
  }

  /** @internal White-box test compatibility delegate. */
  _applyExplicitHistorySnapshot(
    from: number,
    to: number,
    bars: readonly FootprintBar[],
    generation: number,
    kind: "history-loaded" | "history-patched",
    preserveCells: boolean,
    notifyBefore: boolean,
  ): boolean {
    return this.historyCoordinator._applyExplicitHistorySnapshot(from, to, bars, generation, kind, preserveCells, notifyBefore);
  }

  /** @internal White-box test compatibility delegate. */
  _enqueuePendingTrade(trade: AggTrade): boolean { return this.tradeQueueCoordinator._enqueuePendingTrade(trade); }
  /** @internal White-box test compatibility delegate. */
  _enqueuePendingTrades(trades: readonly AggTrade[]): boolean { return this.tradeQueueCoordinator._enqueuePendingTrades(trades); }
  private _scheduleFlush(): void { this.tradeQueueCoordinator._scheduleFlush(); }
  private _cancelFlush(): void { this.tradeQueueCoordinator._cancelFlush(); }
  private _flushTrades(limit?: number, budgetMs?: number): void {
    this.tradeQueueCoordinator._flushTrades(limit, budgetMs);
    this.syncTradeBarGap();
  }

  private recordLastAppliedTradeTime(time: number): void {
    if (Number.isFinite(time)) this.lastAppliedTradeTime = Math.max(this.lastAppliedTradeTime, time);
  }

  private conflictHeld(): boolean {
    return this.tradeQueueCoordinator.conflictHeld();
  }

  private markOpenBucketVerified(bucket: number, generation: number, source: "repair" | "history"): void {
    if (this.disposed || generation !== this.generation) return;
    if (this.verifiedOpenBuckets.size >= 64) {
      const oldest = this.verifiedOpenBuckets.keys().next().value;
      if (oldest !== undefined) this.verifiedOpenBuckets.delete(oldest);
    }
    this.verifiedOpenBuckets.set(
      openBucketScopeKey(this._market, this._intervalMs, bucket, generation),
      source,
    );
  }

  private markRepairPending(info: { from: number | null; generation: number }): void {
    if (this.disposed || info.generation !== this.generation) return;
    this.lastReconciledScope = null;
    for (const key of this.verifiedOpenBuckets.keys()) {
      const parts = key.split("\u0000");
      if (parts.length !== 4) continue;
      if (parts[0] !== this._market || Number(parts[1]) !== this._intervalMs || Number(parts[3]) !== info.generation) continue;
      const bucket = Number(parts[2]);
      if (info.from === null || (Number.isFinite(bucket) && bucket >= info.from)) {
        this.verifiedOpenBuckets.delete(key);
      }
    }
  }

  private markRepairReconciled(summary?: RepairReconciledSummary): void {
    if (!summary || this.disposed || summary.generation !== this.generation) return;
    let maxBucket = -Infinity;
    for (const bucket of summary.buckets) {
      this.markOpenBucketVerified(bucket, summary.generation, "repair");
      if (bucket > maxBucket) maxBucket = bucket;
    }
    if (Number.isFinite(maxBucket)) {
      const prevMax = this.lastReconciledScope?.market === this._market
        && this.lastReconciledScope.intervalMs === this._intervalMs
        && this.lastReconciledScope.generation === summary.generation
        ? this.lastReconciledScope.maxBucket
        : -Infinity;
      this.lastReconciledScope = {
        market: this._market,
        intervalMs: this._intervalMs,
        generation: summary.generation,
        maxBucket: Math.max(prevMax, maxBucket),
      };
    }
  }

  private _beforeUpdateKeepsPlan(kind: ChartDataUpdateEvent["kind"], generation: number, owned: () => boolean = () => true): boolean {
    this.onBeforeUpdate?.(kind);
    return !this.disposed && generation === this.generation && owned();
  }

  private _emitUpdate(
    kind: ChartDataUpdateEvent["kind"],
    source: ChartDataUpdateEvent["source"],
    previous = snapshotFromSeries(this.series),
    metadata?: { priceChanged?: boolean },
  ): void {
    const next = measurePerformance("pipeline.snapshot", () => snapshotFromSeries(this.series));
    this._dispatchUpdateEvent(makeDataUpdateEvent(kind, source, previous, next, metadata));
  }

  private _dispatchUpdateEvent(event: ChartDataUpdateEvent): void {
    measurePerformance("pipeline.dispatch", () => this.onUpdate?.(event));
    incrementPerformanceCounter(`pipeline.update.${event.kind}`);
  }
}
