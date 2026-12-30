import { ChartChange, chartChangeForDataUpdate } from "../../core/render/scene/chartScene.js";
import { MAX_SERIES_BARS } from "../../core/model/footprint.js";
import type { ChartReplayServices } from "./ChartServicePorts.js";
import type { FootprintBar } from "../../core/types.js";
import { classifyReplayStepUpdate, makeDataUpdateEvent, snapshotFromSeries } from "../../core/dataUpdateEvent.js";
import type { ChartDataPipeline } from "./ChartDataPipeline.js";
import type { ChartSession } from "./ChartSession.js";
import type { TimeScaleViewportController } from "../controllers/timeScaleViewportController.js";
import { ReplayController, cloneFootprintBarForReplay, type ReplaySnapshot } from "../replay/replayController.js";

export { cloneFootprintBarForReplay };

export interface ChartReplayCoordinatorHost {
  readonly pipeline: ChartDataPipeline;
  readonly session: ChartSession;
  readonly timeViewport: TimeScaleViewportController;
  readonly svc: ChartReplayServices;
  isDisposed(): boolean;
  isHostActive?(): boolean;
  getMarket(): string;
  autoFit(): void;
  updateHook(): void;
  loadHistory(): Promise<void>;
  onReplaySettled?(): void;
}

/**
 * Owns the per-chart replay state machine while ChartRuntime remains the public facade.
 * All replay-local mutable state and fan-out lives here so history/render code only asks
 * whether replay is active and requests a reconfiguration when the timeframe changes.
 */
export class ChartReplayCoordinator {
  private replay: ReplayController | null = null;
  /** Market the replay dataset was taken from; replay bars never land on another market's series. */
  private replayMarket: string | null = null;
  /** A timeframe rebuild temporarily pauses the replay clock while history is replaced. */
  private resumeAfterTimeframeChange: boolean | null = null;
  private applyingExternal = false;
  private readonly listeners = new Set<(snapshot: ReplaySnapshot | null) => void>();
  onStateChange?: (snapshot: ReplaySnapshot | null) => void;

  constructor(private readonly host: ChartReplayCoordinatorHost) {}

  isActive(): boolean { return this.replay !== null; }
  isSelecting(): boolean { return this.replay?.snapshot().state === "selecting"; }
  getSnapshot(): ReplaySnapshot | null { return this.replay?.snapshot() ?? null; }

  subscribe(cb: (snapshot: ReplaySnapshot | null) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  start(): void {
    if (this.host.isDisposed() || this.replay) return;
    const series = this.host.pipeline.series;
    if (series.tradeBarType != null) return;
    const bars: FootprintBar[] = [];
    for (let index = 0; index < series.length; index++) {
      const bar = series.at(index);
      if (bar) bars.push(cloneFootprintBarForReplay(bar));
    }
    if (bars.length === 0) return;

    // Replay owns the series until exit. Cancel any still-running two-phase
    // history pass or daily patch before it can backfill bars into that series.
    this.host.pipeline.cancelHistoryLoad?.();
    this.host.pipeline.cancelPatchDay?.();
    this.host.pipeline.setPaused(true);
    const market = this.host.getMarket();
    this.replayMarket = market;
    const controller: ReplayController = new ReplayController(
      (bar) => {
        if (this.replay !== controller) return;
        if (this.host.getMarket() !== market) {
          this.exit({ reloadHistory: false });
          return;
        }
        this.appendBars([bar]);
      },
      (snapshot) => {
        // A controller that was exited mid-step still finishes that step; its state is gone.
        if (this.replay !== controller) return;
        this.emit(snapshot);
        this.host.updateHook();
      },
    );
    this.replay = controller;
    this.replay.loadForSelection(bars, this.host.pipeline.intervalMs);
    // Cells a candle chart deferred (CE #549): replay starts with the candles at once and takes
    // each cell window into its own bars as it arrives, never onto the series it now owns.
    if (this.host.pipeline.footprintCellsDeferred) {
      void this.host.pipeline.loadDeferredCellsInto?.((cellBars) => this.mergeReplayCells(controller, bars, cellBars))
        .catch(() => undefined);
    } else if (series.evictedCellBarCount > 0) {
      void this.host.pipeline.restoreEvictedCellsInto?.((cellBars) => this.mergeReplayCells(controller, bars, cellBars))
        .catch(() => undefined);
    }
  }

  /**
   * Puts a deferred cell window into the replay's bars (CE #549). A bar replay already released
   * to the series is replaced there too, so the chart shows its cells; bars still ahead of the
   * replay clock get theirs when they are released.
   */
  private mergeReplayCells(controller: ReplayController, bars: FootprintBar[], cellBars: readonly FootprintBar[]): void {
    if (this.replay !== controller || this.host.isDisposed() || cellBars.length === 0) return;
    const incoming = new Map<number, FootprintBar>();
    for (const bar of cellBars) incoming.set(bar.startTime, bar);
    const series = this.host.pipeline.series;
    const released: FootprintBar[] = [];
    for (let index = 0; index < bars.length; index++) {
      const cellBar = incoming.get(bars[index].startTime);
      if (!cellBar) continue;
      const shown = series.get(bars[index].startTime);
      const replacement = cloneFootprintBarForReplay(cellBar);
      bars[index] = replacement;
      // The open replay bar keeps what replay put there; a closed one takes the cells.
      if (shown && shown.cells.size === 0) released.push(cloneFootprintBarForReplay(cellBar));
    }
    if (released.length === 0) return;
    for (const bar of released) series.upsertBar(bar);
    const market = this.host.getMarket();
    // As outside replay: cells change no candle, so only a host analysis that reads cells runs again.
    if (this.host.svc.analysisReadsFootprintCells?.(market) === true) {
      this.host.svc.updateAnalysisFromSeries(market, series, series.config.priceStep);
    }
    this.host.session.invalidate(ChartChange.DataNonTail);
  }

  /** The chart left the replayed market: drop the replay without reloading; the new market loads its own history. */
  exitForMarketChange(market: string): void {
    if (this.replay && this.replayMarket !== market) this.exit({ reloadHistory: false });
  }

  play(): void {
    if (this.resumeAfterTimeframeChange !== null) this.resumeAfterTimeframeChange = true;
    this.replay?.play();
  }
  pause(): void {
    if (this.resumeAfterTimeframeChange !== null) this.resumeAfterTimeframeChange = false;
    this.replay?.pause();
  }
  step(): void {
    if (this.resumeAfterTimeframeChange !== null) this.resumeAfterTimeframeChange = false;
    this.replay?.step();
  }
  setSpeed(speed: number): void { this.replay?.setSpeed(speed); }

  seek(time: number): void {
    if (!this.replay) return;
    this.replaceSeries(this.replay.seek(time));
  }

  selectFirst(): void {
    const snapshot = this.replay?.snapshot();
    if (snapshot) this.seek(snapshot.rangeStart);
  }

  selectRandom(): void {
    if (this.replay) this.seek(this.replay.randomTime());
  }

  exit(options: { reloadHistory?: boolean } = {}): void {
    const replay = this.replay;
    if (!replay) return;
    // Detach first: the controller's final "idle" snapshot is not a replay state to
    // relay; linked charts would read it as a clock to follow and re-enter replay.
    this.replay = null;
    this.replayMarket = null;
    this.resumeAfterTimeframeChange = null;
    replay.exit();
    // Cells still loading for the replay (CE #549) stop; the history reload starts over.
    this.host.pipeline.clearDeferredCells?.();
    this.emit(null);
    this.host.updateHook();
    this.host.pipeline.setPaused(this.host.isHostActive ? !this.host.isHostActive() : false);
    this.host.session.invalidate(ChartChange.DataNonTail | ChartChange.Viewport);
    if (options.reloadHistory !== false) {
      void this.host.loadHistory()
        .catch((error: unknown) => {
          console.warn("[chart.replay] history reload after replay failed", error);
        })
        .finally(() => this.host.onReplaySettled?.());
    } else this.host.onReplaySettled?.();
  }

  applyExternal(snapshot: ReplaySnapshot | null): void {
    if (this.host.isDisposed()) return;
    this.applyingExternal = true;
    try {
      if (snapshot == null) {
        this.exit();
        return;
      }
      if (!this.replay) this.start();
      if (!this.replay || snapshot.state === "selecting") return;
      this.setSpeed(snapshot.speed);
      // The source chart owns the group's clock: follow it without a timer of our own,
      // and append only the bars it completed instead of rebuilding the series.
      const result = this.replay.follow(snapshot.virtualTime, snapshot.state === "playing");
      if ("append" in result) this.appendBars(result.append);
      else this.replaceSeries(result.replace);
    } finally {
      this.applyingExternal = false;
    }
  }

  /**
   * Take over the replay clock when this chart follows a playing owner that is gone
   * (closed or moved to another link group). The chart then plays on its own timer
   * and, while it stays linked, becomes the clock its peers follow.
   */
  adoptClock(): void {
    const replay = this.replay;
    if (!replay || this.host.isDisposed() || replay.isTicking()) return;
    if (replay.snapshot().state === "playing") replay.play();
  }

  /** Freeze a playing replay at its current virtualTime while new timeframe history loads. */
  prepareForTimeframeChange(): void {
    const replay = this.replay;
    if (!replay) return;
    const snapshot = replay.snapshot();
    if (this.resumeAfterTimeframeChange === null) {
      this.resumeAfterTimeframeChange = snapshot.state === "playing";
    }
    if (snapshot.state === "playing") replay.pause();
  }

  reconfigureAfterTimeframeChange(intervalMs: number, sourceBars?: readonly FootprintBar[]): void {
    if (!this.replay) return;
    const bars: FootprintBar[] = sourceBars
      ? sourceBars.map(cloneFootprintBarForReplay)
      : [];
    if (!sourceBars) {
      const series = this.host.pipeline.series;
      for (let index = 0; index < series.length; index++) {
        const bar = series.at(index);
        if (bar) bars.push(cloneFootprintBarForReplay(bar));
      }
    }
    const result = this.replay.reconfigure(bars, intervalMs);
    this.replaceSeries(result.visibleBars);
    const shouldResume = result.resume || this.resumeAfterTimeframeChange === true;
    this.resumeAfterTimeframeChange = null;
    if (shouldResume) this.replay.play();
  }

  dispose(): void {
    // dispose(), not exit(): the host is already torn down at this point (see
    // ChartRuntime.dispose), so we must not run exit()'s emit -> host.updateHook()
    // side effect. dispose() only guarantees the interval timer is cleared.
    if (this.replay) this.replay.dispose();
    this.replay = null;
    this.replayMarket = null;
    this.resumeAfterTimeframeChange = null;
    this.listeners.clear();
    this.onStateChange = undefined;
  }

  private appendBars(bars: FootprintBar[]): void {
    if (bars.length === 0) return;
    const series = this.host.pipeline.series;
    const previous = snapshotFromSeries(series);
    for (const bar of bars) series.upsertBar(bar);
    const next = snapshotFromSeries(series);
    const kind = classifyReplayStepUpdate(previous, next);
    this.host.timeViewport.applyDataUpdate(makeDataUpdateEvent(kind, "replay", previous, next));
    this.host.svc.updateAnalysisFromSeries(this.host.getMarket(), series, series.config.priceStep);
    this.host.autoFit();
    this.host.session.invalidate(chartChangeForDataUpdate(kind) | ChartChange.Viewport);
  }

  private replaceSeries(visibleBars: FootprintBar[]): void {
    const series = this.host.pipeline.series;
    const retainedBars = visibleBars.length > MAX_SERIES_BARS
      ? visibleBars.slice(-MAX_SERIES_BARS)
      : visibleBars;
    series.loadBars(retainedBars);
    this.host.timeViewport.placeReplayPrefixEnd(series.length);
    this.host.svc.updateAnalysisFromSeries(this.host.getMarket(), series, series.config.priceStep);
    this.host.autoFit();
    this.host.session.invalidate(ChartChange.DataNonTail | ChartChange.Viewport);
  }

  private emit(snapshot: ReplaySnapshot | null): void {
    this.onStateChange?.(snapshot);
    if (this.applyingExternal) return;
    for (const listener of this.listeners) listener(snapshot);
  }
}
