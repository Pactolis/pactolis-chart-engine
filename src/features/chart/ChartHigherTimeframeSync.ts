// Keeps the daily and weekly candles that the higher-timeframe averages read.
import type { ChartPanelState } from "../../core/chartPanelState.js";
import { bucketEnd, bucketStart } from "../../core/time.js";
import type { HigherTimeframe } from "../indicators/higherTimeframeOhlc.js";
import { tryIndicatorDataSource } from "../indicators/indicatorDataSource.js";
import type { ChartReplayCoordinator } from "./ChartReplayCoordinator.js";
import type { ChartHistoryController } from "./ChartHistoryController.js";
import type { ChartIndicatorController } from "./ChartIndicatorController.js";
import { loadedOptionalModule, requestOptionalModule } from "./optionalModules.js";
import type { FootprintSeries } from "../../core/model/footprint.js";

/** What the higher-timeframe candles need from their chart. */
export interface ChartHigherTimeframeSyncHost {
  readonly disposed: boolean;
  readonly state: Pick<ChartPanelState, "market">;
  readonly pipeline: { readonly series: FootprintSeries };
  readonly indicatorWarmupEnabled: boolean;
  readonly indicatorController: Pick<ChartIndicatorController, "higherTimeframeRequests" | "invalidatePreparedData">;
  /** Missing while the chart is being built: the indicators can report in first. */
  readonly historyController: Pick<ChartHistoryController, "ensureIndicatorWarmup"> | undefined;
  readonly replayCoordinator: Pick<ChartReplayCoordinator, "isActive">;
}

export class ChartHigherTimeframeSync {
  private queued = false;
  private unsubscribe: (() => void) | null = null;
  private nextRolloverAt: Record<HigherTimeframe, number | null> = {
    daily: null,
    weekly: null,
  };

  constructor(private readonly host: ChartHigherTimeframeSyncHost) {}

  /** Coalesces indicator data needs (warm-up history, HTF candles) to one pass per task. */
  schedule(): void {
    if (this.queued || this.host.disposed) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      // The indicator controller can report in before the history controller exists.
      if (this.host.disposed || !this.host.historyController) return;
      if (this.host.indicatorWarmupEnabled) void this.host.historyController.ensureIndicatorWarmup();
      this.sync();
    });
  }

  /** Lets go of the candles, for example after a market change. */
  release(options?: { pruneUnpinned: boolean }): void {
    this.nextRolloverAt.daily = null;
    this.nextRolloverAt.weekly = null;
    loadedOptionalModule("higher-timeframe-ohlc")?.releaseHigherTimeframeCandles(this, options);
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.release({ pruneUnpinned: true });
  }

  checkRollover(now = Date.now()): void {
    if (this.host.disposed || this.host.replayCoordinator.isActive()) return;
    const dailyDue = this.nextRolloverAt.daily !== null && now >= this.nextRolloverAt.daily;
    const weeklyDue = this.nextRolloverAt.weekly !== null && now >= this.nextRolloverAt.weekly;
    if (!dailyDue && !weeklyDue) return;
    const onlyTimeframes: HigherTimeframe[] = [];
    if (dailyDue) onlyTimeframes.push("daily");
    if (weeklyDue) onlyTimeframes.push("weekly");
    this.sync({ onlyTimeframes, now, retryOnStale: true });
  }

  /**
   * Asks the host for the daily/weekly candles the visible HTF moving averages read (CE #541).
   * Without the optional data port the indicator derives them from the chart's bars as before.
   */
  sync(options?: {
    onlyTimeframes?: readonly HigherTimeframe[];
    now?: number;
    retryOnStale?: boolean;
  }): void {
    if (this.host.disposed) return;
    const source = tryIndicatorDataSource();
    const fetch = source?.fetchHigherTimeframeOhlc;
    if (!source || !fetch) {
      this.release();
      return;
    }
    const requests = this.host.indicatorController.higherTimeframeRequests();
    if (requests.length === 0) {
      this.release();
      return;
    }
    // Sized by the chart's span, so wait for its history; history settling calls back here.
    const first = this.host.pipeline.series.at(0);
    if (!first) return;
    // The cache module loads the first time an HTF line asks for candles (CE #574).
    const higherTimeframe = requestOptionalModule("higher-timeframe-ohlc", () => this.sync());
    if (!higherTimeframe) return;
    this.unsubscribe ??= higherTimeframe.subscribeHigherTimeframeCandles((market) => {
      if (!this.host.disposed && market === this.host.state.market) this.host.indicatorController.invalidatePreparedData();
    });
    const now = options?.now ?? Date.now();
    const market = this.host.state.market;
    const warmupByTimeframe = new Map<HigherTimeframe, number>();
    for (const request of requests) {
      const prev = warmupByTimeframe.get(request.timeframe) ?? 0;
      if (request.warmupBars >= prev) warmupByTimeframe.set(request.timeframe, request.warmupBars);
    }
    higherTimeframe.retainHigherTimeframeCandles(
      this,
      [...warmupByTimeframe.keys()].map((timeframe) => ({ market, timeframe })),
    );
    for (const timeframe of ["daily", "weekly"] as const) {
      if (!warmupByTimeframe.has(timeframe)) {
        this.nextRolloverAt[timeframe] = null;
        continue;
      }
      const periodMs = higherTimeframe.HIGHER_TIMEFRAME_MS[timeframe];
      if (!options?.onlyTimeframes) {
        this.nextRolloverAt[timeframe] = bucketEnd(bucketStart(now, periodMs), periodMs);
      }
    }
    const targetTimeframes = options?.onlyTimeframes ?? [...warmupByTimeframe.keys()];
    for (const timeframe of targetTimeframes) {
      const warmupBars = warmupByTimeframe.get(timeframe);
      if (warmupBars === undefined) continue;
      const periodMs = higherTimeframe.HIGHER_TIMEFRAME_MS[timeframe];
      this.nextRolloverAt[timeframe] = bucketEnd(bucketStart(now, periodMs), periodMs);
      // Cover the chart's own span plus the line's warm-up, counted in its own candles.
      const span = Math.ceil(Math.max(0, now - first.startTime) / periodMs) + 2;
      void higherTimeframe.requestHigherTimeframeCandles(
        (query, signal) => fetch.call(source, query, signal),
        // Rounded up so a chart that grows by a few bars is still answered from the cache.
        { market, timeframe, bars: Math.ceil((warmupBars + span) / 32) * 32 },
        now,
        options?.retryOnStale ? { retryOnStale: true, now: () => Date.now() } : undefined,
      );
    }
  }
}
