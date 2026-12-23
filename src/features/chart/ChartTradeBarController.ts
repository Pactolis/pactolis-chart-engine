// Tick, volume and range bars on a chart panel (CE #533).
//
// Owns the trade-bar mode of one panel: switching the pipeline between time bars and
// a trade-bar type, loading trade-bar history through the optional
// `ChartDataSource.fetchTradeBars` port, and loading older bars as the user scrolls
// toward the left edge. Live bars close on the client from the trade stream inside
// `FootprintSeries`, with the same rules the backend uses, so history and live bars
// share their boundaries.
import { formatBarType, sameBarType, type TradeBarType } from "../../core/tradeBars/barType.js";
import {
  TradeBarGapRepair,
  TradeBarHistoryLoader,
  tradeBarLoadTarget,
  type TradeBarHistoryDeps,
  type TradeBarHistoryState,
} from "../../core/tradeBars/tradeBarHistory.js";
import { TRADE_BARS_MAX_BARS, tradeBarFromWire, type TradeBarsHttpResult, type TradeBarsQuery } from "../../core/tradeBars/tradeBarContract.js";
import { tradeBarBuilderKit } from "../../core/tradeBars/tradeBarBuilder.js";
import type { ChartDataPipeline } from "./ChartDataPipeline.js";

/** What the panel reports about its trade-bar history. */
export type TradeBarStatus =
  | { readonly mode: "time" }
  | {
    readonly mode: "trade";
    readonly barType: string;
    /** Where the history load stands; `unsupported` when the backend endpoint is off or absent. */
    readonly history: TradeBarHistoryState["state"];
    readonly code?: string;
    readonly message?: string;
    /** No older history is left to load. */
    readonly exhausted: boolean;
  };

export interface ChartTradeBarHost {
  readonly pipeline: ChartDataPipeline;
  /** The data port, or null when the host has none (history then reports unsupported). */
  fetchTradeBars(): ((query: TradeBarsQuery) => Promise<TradeBarsHttpResult>) | null;
  /** Bars that fit on screen now. */
  visibleBarCount(): number;
  /** Index of the leftmost bar on screen (may be negative when the view is past the start). */
  firstVisibleIndex(): number;
  isDisposed(): boolean;
  onStatusChange(status: TradeBarStatus): void;
  now?(): number;
  sleep?(ms: number, signal: AbortSignal): Promise<void>;
}

/** Bars from the left edge at which older bars start loading. */
export const TRADE_BAR_OLDER_LOAD_EDGE_BARS = 20;

const UNSUPPORTED_NO_PORT = { code: "TRADE_BARS_UNAVAILABLE", message: "The data source serves no trade-bar history" };

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class ChartTradeBarController {
  private loader: TradeBarHistoryLoader | null = null;
  private loaderGeneration = -1;
  private gapRepair: TradeBarGapRepair | null = null;
  private gapRepairGeneration = -1;
  private historyState: TradeBarHistoryState = { state: "idle" };
  private statusValue: TradeBarStatus = { mode: "time" };

  constructor(private readonly host: ChartTradeBarHost) {}

  get status(): TradeBarStatus { return this.statusValue; }
  get barType(): TradeBarType | null { return this.host.pipeline.tradeBarMode; }

  /**
   * Puts the pipeline in `barType` mode (null for time bars). Returns true when the mode
   * changed, so the series was emptied and history has to load again.
   */
  setMode(barType: TradeBarType | null): boolean {
    const current = this.host.pipeline.tradeBarMode;
    if ((current === null && barType === null) || (current !== null && barType !== null && sameBarType(current, barType))) {
      return false;
    }
    this.cancel();
    const changed = this.host.pipeline.setTradeBarType(barType, tradeBarBuilderKit);
    this.historyState = { state: "idle" };
    this.publish();
    return changed;
  }

  /**
   * Takes over the mode the pipeline is in, for a controller created after the panel had
   * switched (the controller loads with the trade-bar modules). Gives the series its
   * builder and reports the status; history loads with `reload`.
   */
  adoptMode(): void {
    this.host.pipeline.attachTradeBarBuilder(tradeBarBuilderKit);
    this.historyState = { state: "idle" };
    this.publish(true);
  }

  /**
   * Loads the newest trade bars: about the bars on screen plus a margin. Without the data
   * port, or when the backend answers unsupported, bars build from live trades alone.
   */
  reload(): Promise<void> {
    this.cancelGapRepair();
    return this.loadLatest().then(() => {
      // Trades can still be missing when the load failed or its page ended before them.
      if (this.host.pipeline.series.tradeBarGap !== null) this.repairGap();
    });
  }

  /** Loads the bars again that live trades are missing from (CE #731). Safe to call while a repair runs. */
  repairGap(): void {
    const pipeline = this.host.pipeline;
    const barType = pipeline.tradeBarMode;
    const deps = this.historyDeps();
    if (barType === null || this.host.isDisposed()) return;
    const current = this.gapRepairGeneration === pipeline.currentGeneration ? this.gapRepair : null;
    if (deps === null || this.historyState.state === "unsupported" || current?.isUnsupported) {
      // Nothing can bring the trades back: their bars stay partial and the chart goes on.
      pipeline.dropTradeBarGap();
      return;
    }
    if (current === null) {
      this.cancelGapRepair();
      const generation = pipeline.currentGeneration;
      const priceStep = pipeline.series.config.priceStep;
      this.gapRepairGeneration = generation;
      const repair = new TradeBarGapRepair(deps, {
        market: pipeline.market,
        barType: formatBarType(barType),
        priceStep,
        gap: () => (generation === pipeline.currentGeneration ? pipeline.series.tradeBarGap : null),
        // Enough bars for what the user is looking at, so the view can stay there.
        targetBars: () => Math.min(TRADE_BARS_MAX_BARS, tradeBarLoadTarget(
          Math.max(this.host.visibleBarCount(), pipeline.series.length - this.host.firstVisibleIndex()),
        )),
        apply: (wire, placement) => {
          const gap = pipeline.series.tradeBarGap;
          pipeline.applyTradeBarPage(wire.map((bar) => tradeBarFromWire(bar, priceStep)), placement, generation);
          if (pipeline.series.tradeBarGap === gap) return;
          if (placement === "latest" || this.historyState.state === "error") this.restartOlderLoads(generation);
        },
        onGaveUp: () => {
          if (generation !== pipeline.currentGeneration) return;
          if (repair.isUnsupported) pipeline.dropTradeBarGap();
          else pipeline.reportTradeBarGapUnrepaired();
        },
      });
      this.gapRepair = repair;
    }
    this.gapRepair!.start();
  }

  /** Older bars load from the series' left edge on, whatever the loader before had reached. */
  private restartOlderLoads(generation: number): void {
    const deps = this.historyDeps();
    const barType = this.host.pipeline.tradeBarMode;
    if (deps === null || barType === null) return;
    this.cancelLoader();
    this.loader = this.createLoader(deps, barType, generation);
    this.loaderGeneration = generation;
    this.historyState = { state: "ready", exhausted: false, degraded: false };
    this.publish();
  }

  private historyDeps(): TradeBarHistoryDeps | null {
    const fetch = this.host.fetchTradeBars();
    if (fetch === null) return null;
    return {
      fetch,
      // A slow local clock must not end the request before the newest trades on the chart.
      now: () => Math.max(this.host.now?.() ?? Date.now(), this.newestTradeTime() + 1),
      sleep: (ms, signal) => (this.host.sleep ?? defaultSleep)(ms, signal),
    };
  }

  private newestTradeTime(): number {
    const series = this.host.pipeline.series;
    return series.at(series.length - 1)?.tradeBar?.closeTime ?? 0;
  }

  private loadLatest(): Promise<void> {
    const pipeline = this.host.pipeline;
    const barType = pipeline.tradeBarMode;
    if (barType === null || this.host.isDisposed()) return Promise.resolve();
    this.cancelLoader();
    const generation = pipeline.currentGeneration;
    const deps = this.historyDeps();
    if (deps === null) {
      pipeline.startTradeBarsWithoutHistory(generation);
      this.historyState = { state: "unsupported", ...UNSUPPORTED_NO_PORT };
      this.publish();
      return Promise.resolve();
    }
    const loader = this.createLoader(deps, barType, generation);
    this.loader = loader;
    this.loaderGeneration = generation;
    return loader.loadLatest(tradeBarLoadTarget(this.host.visibleBarCount())).then(() => {
      if (this.loader !== loader || generation !== pipeline.currentGeneration) return;
      // A load that gave up (rate limit or errors) leaves live trades held; build from them.
      if (pipeline.series.tradeBarsAwaitingHistory) pipeline.startTradeBarsWithoutHistory(generation);
      this.publish();
    });
  }

  private createLoader(deps: TradeBarHistoryDeps, barType: TradeBarType, generation: number): TradeBarHistoryLoader {
    const pipeline = this.host.pipeline;
    const loader = new TradeBarHistoryLoader(deps, {
      market: pipeline.market,
      barType: formatBarType(barType),
      priceStep: pipeline.series.config.priceStep,
      onPage: (bars, placement) => {
        if (this.loader !== loader) return;
        const gap = pipeline.series.tradeBarGap;
        pipeline.applyTradeBarPage(bars, placement, generation);
        // The page was refused because live trades it lacks went missing meanwhile; bars
        // older than it would leave a hole.
        if (placement === "latest" && gap !== null && pipeline.series.tradeBarGap === gap) this.restartOlderLoads(generation);
      },
      onState: (state) => {
        if (this.loader !== loader) return;
        this.historyState = state;
        // History that is off, refused or failed: keep the chart live from the trade stream.
        // A rate limit only waits; the loader retries with backoff.
        if (state.state === "unsupported" || state.state === "error") pipeline.startTradeBarsWithoutHistory(generation);
        this.publish();
      },
    });
    return loader;
  }

  /** Loads older bars when the view nears the oldest bar. Cheap to call on every viewport change. */
  onViewportChanged(): void {
    const loader = this.loader;
    const pipeline = this.host.pipeline;
    if (loader === null || pipeline.tradeBarMode === null || this.host.isDisposed()) return;
    if (this.loaderGeneration !== pipeline.currentGeneration) return;
    if (loader.isLoading || loader.isExhausted || pipeline.series.tradeBarsAwaitingHistory) return;
    if (this.historyState.state !== "ready") return;
    if (this.host.firstVisibleIndex() > TRADE_BAR_OLDER_LOAD_EDGE_BARS) return;
    const oldest = pipeline.series.at(0)?.tradeBar;
    if (!oldest) return;
    void loader.loadOlder(oldest.openTime, tradeBarLoadTarget(this.host.visibleBarCount())).then(() => this.publish());
  }

  cancel(): void {
    this.cancelLoader();
    this.cancelGapRepair();
  }

  private cancelLoader(): void {
    this.loader?.cancel();
    this.loader = null;
    this.loaderGeneration = -1;
  }

  private cancelGapRepair(): void {
    this.gapRepair?.cancel();
    this.gapRepair = null;
  }

  dispose(): void {
    this.cancel();
  }

  private publish(force = false): void {
    const barType = this.host.pipeline.tradeBarMode;
    const next: TradeBarStatus = barType === null
      ? { mode: "time" }
      : {
        mode: "trade",
        barType: formatBarType(barType),
        history: this.historyState.state,
        code: "code" in this.historyState ? this.historyState.code : undefined,
        message: "message" in this.historyState ? this.historyState.message : undefined,
        exhausted: this.loader?.isExhausted ?? false,
      };
    const prev = this.statusValue;
    this.statusValue = next;
    if (force || JSON.stringify(prev) !== JSON.stringify(next)) this.host.onStatusChange(next);
  }
}
