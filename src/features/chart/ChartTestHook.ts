// The hidden element that shows the chart state to browser tests and diagnostics.
import type { ChartPanelState } from "../../core/chartPanelState.js";
import type { AnalysisContext } from "../../core/analysisContext.js";
import type { ChartRuntimeServices } from "./ChartServicePorts.js";
import type { View } from "../../core/engine/view.js";
import { chartHost } from "./chartHost.js";
import { isLoadTraceEnabled } from "../../core/loadTrace.js";
import type { TimeScaleViewportController } from "../controllers/timeScaleViewportController.js";
import { TimeScaleModel } from "../../core/model/timeScale.js";
import type { ChartReplayCoordinator } from "./ChartReplayCoordinator.js";
import type { ChartSyncController } from "./ChartSyncController.js";
import type { ChartLevelContextController } from "./ChartLevelContextController.js";
import type { FootprintSeries } from "../../core/model/footprint.js";

/** What the test hook reads from its chart. */
export interface ChartTestHookHost {
  readonly disposed: boolean;
  readonly hook: HTMLElement;
  readonly state: Pick<ChartPanelState, "market" | "timeframe" | "linkGroup">;
  readonly svc: Pick<ChartRuntimeServices, "getAnalysisRevisionSnapshot">;
  readonly view: View;
  readonly pipeline: { readonly series: FootprintSeries };
  readonly timeViewport: Pick<TimeScaleViewportController, "followsLatest">;
  readonly levelContextController: Pick<ChartLevelContextController, "getNpocLevelsRaw" | "getPendingNpocCount" | "isNpocHistoryReady">;
  /** Missing while the chart is being built. */
  readonly syncController: Pick<ChartSyncController, "getVisibleTimeRange" | "ghostCrosshairTime"> | undefined;
  readonly replayCoordinator: Pick<ChartReplayCoordinator, "getSnapshot"> | undefined;
  analysisContextForChart(): AnalysisContext;
}

export class ChartTestHook {
  /** One hook refresh per task: a burst of invalidations (wheel, pan, live tick) collapses into one write. */
  private updateQueued = false;
  private readonly attrs = new Map<string, string>();
  private lastSeriesTailSig: string | null = null;
  private lastSeriesTailJson: string = "[]";

  constructor(private readonly host: ChartTestHookHost) {}

  isDetailed(): boolean {
    return chartHost().exposeDebugGlobals() || isLoadTraceEnabled();
  }

  set(name: string, value: string): void {
    if (this.attrs.get(name) === value) return;
    this.attrs.set(name, value);
    this.host.hook.setAttribute(name, value);
  }

  queueUpdate(): void {
    if (this.updateQueued) return;
    this.updateQueued = true;
    queueMicrotask(() => {
      this.updateQueued = false;
      if (!this.host.disposed) this.update();
    });
  }

  update(): void {
    const series = this.host.pipeline.series;
    const seriesLen = series.length;
    this.set("data-series-len", String(seriesLen));
    this.set("data-series-first", String(series.at(0)?.startTime ?? ""));
    this.set("data-series-last", String(series.at(seriesLen - 1)?.startTime ?? ""));
    this.set("data-series-interval", String(series.config.intervalMs));
    this.set("data-market", this.host.state.market);
    this.set("data-timeframe", this.host.state.timeframe);
    this.set("data-npoc-count", String(this.host.levelContextController.getNpocLevelsRaw().length));
    this.set("data-npoc-pending", String(this.host.levelContextController.getPendingNpocCount()));
    this.set("data-npoc-history-ready", String(this.host.levelContextController.isNpocHistoryReady()));

    if (!this.isDetailed()) return;

    if (isLoadTraceEnabled()) {
      let seriesCellCount = 0;
      let barsWithCells = 0;
      for (let index = 0; index < seriesLen; index++) {
        const cells = series.at(index)?.cells.size ?? 0;
        seriesCellCount += cells;
        if (cells > 0) barsWithCells++;
      }
      this.set("data-series-cells", String(seriesCellCount));
      this.set("data-bars-with-cells", String(barsWithCells));
      const timeMarks = TimeScaleModel.fromSeries(series).marks(this.host.view);
      this.set("data-time-mark-count", String(timeMarks.length));
      this.set("data-time-mark-coords", JSON.stringify(timeMarks.map((mark) => ({
        x: Math.round(mark.coord * 10) / 10,
        label: mark.label,
        weight: mark.weight,
      }))));
      this.set("data-col-width", String(this.host.view.colWidth));
      this.set("data-plot-width", String(this.host.view.area.width));
      const traceMidPrice = this.host.view.priceOfY(this.host.view.area.top + this.host.view.area.height / 2);
      this.set("data-price-step", String(series.config.priceStep));
      this.set("data-cell-height", String(Math.abs(
        this.host.view.yOfPrice(traceMidPrice)
          - this.host.view.yOfPrice(traceMidPrice + series.config.priceStep),
      )));
    }

    let tailSig = String(seriesLen);
    const tailCount = Math.min(5, seriesLen);
    for (let i = 0; i < tailCount; i++) {
      const b = series.at(seriesLen - 1 - i);
      if (b) {
        tailSig += "|" + b.startTime + ":" + b.open + ":" + b.high + ":" + b.low + ":" + b.close + ":" + b.volume + ":" + b.count;
      }
    }
    if (tailSig !== this.lastSeriesTailSig) {
      this.lastSeriesTailSig = tailSig;
      this.lastSeriesTailJson = JSON.stringify(
        Array.from({ length: tailCount }, (_, offset) => {
          const bar = series.at(seriesLen - 1 - offset);
          return bar ? {
            time: bar.startTime,
            open: bar.open,
            high: bar.high,
            low: bar.low,
            close: bar.close,
            volume: bar.volume,
            count: bar.count,
          } : null;
        }),
      );
    }
    this.set("data-series-tail", this.lastSeriesTailJson);

    const analysis = this.host.analysisContextForChart();
    const drawings = analysis.drawings;
    const drawingSummary = drawings.marketSummary(this.host.state.market);
    const range = this.host.syncController?.getVisibleTimeRange() ?? null;
    const replay = this.host.replayCoordinator?.getSnapshot() ?? null;

    let automaticPriceCount = 0;
    let automaticPriceMin = Infinity;
    let automaticPriceMax = -Infinity;
    for (const group of [
      analysis.previousWeekStrategyLevels,
      analysis.mondayRangeLevels,
      analysis.nakedPocs,
      analysis.referenceLevels,
    ]) {
      for (const level of group) {
        const price = level.price;
        if (price === undefined || !Number.isFinite(price)) continue;
        automaticPriceCount++;
        if (price < automaticPriceMin) automaticPriceMin = price;
        if (price > automaticPriceMax) automaticPriceMax = price;
      }
    }
    const analysisRevision = this.host.svc.getAnalysisRevisionSnapshot(this.host.state.market).revision;

    this.set("data-analysis-market", analysis.market);
    this.set("data-analysis-revision", String(analysisRevision));
    this.set("data-npoc-visible-count", String(analysis.nakedPocs.length));
    this.set("data-automatic-level-count", String(automaticPriceCount));
    this.set("data-automatic-price-min", automaticPriceCount ? String(automaticPriceMin) : "");
    this.set("data-automatic-price-max", automaticPriceCount ? String(automaticPriceMax) : "");
    this.set("data-price-auto-scale", String(this.host.view.isPriceAutoScale()));
    this.set("data-active-tool", drawings.activeTool ?? "");
    this.set("data-selected", drawingSummary.selectedId ?? "");
    this.set("data-selected-count", String(drawingSummary.selectedCount));
    this.set("data-drawing-count", String(drawingSummary.types.length));
    this.set("data-drawing-types", drawingSummary.types.join(","));
    this.set("data-sync-time", this.host.syncController?.ghostCrosshairTime != null ? String(this.host.syncController.ghostCrosshairTime) : "");
    this.set("data-visible-range", range ? Math.round(range.from) + ":" + Math.round(range.to) : "");
    this.set("data-follow-latest", String(this.host.timeViewport.followsLatest()));
    this.set("data-link-group", this.host.state.linkGroup ?? "");
    this.set("data-replay-state", replay?.state ?? "");
    this.set("data-replay-visible", replay ? String(replay.visibleBars) : "");
    this.set("data-replay-total", replay ? String(replay.totalBars) : "");
  }
}

/** The hook element with every attribute present, so tests can wait on values. */
export function createChartTestHook(doc: Document, panelId: string): HTMLElement {
  const hook = doc.createElement("div");
  hook.setAttribute("data-testid", "chart-hook");
  hook.setAttribute("aria-hidden", "true");
  hook.setAttribute("data-panel-id", panelId);
  hook.setAttribute("data-hud", "");
  hook.setAttribute("data-series-len", "0");
  hook.setAttribute("data-series-first", "");
  hook.setAttribute("data-series-last", "");
  hook.setAttribute("data-series-interval", "");
  hook.setAttribute("data-series-cells", "0");
  hook.setAttribute("data-bars-with-cells", "0");
  hook.setAttribute("data-series-tail", "[]");
  hook.setAttribute("data-active-tool", "");
  hook.setAttribute("data-selected", "");
  hook.setAttribute("data-selected-count", "0");
  hook.setAttribute("data-drawing-count", "0");
  hook.setAttribute("data-drawing-types", "");
  hook.setAttribute("data-sync-time", "");
  hook.setAttribute("data-visible-range", "");
  hook.setAttribute("data-follow-latest", "true");
  hook.setAttribute("data-history-loading", "false");
  hook.setAttribute("data-history-overlay", "false");
  hook.setAttribute("data-history-background", "false");
  hook.setAttribute("data-timeframe", "");
  hook.setAttribute("data-link-group", "");
  hook.setAttribute("data-replay-state", "");
  hook.setAttribute("data-replay-visible", "");
  hook.setAttribute("data-replay-total", "");
  hook.setAttribute("data-gpu-backend", "webgl2");
  hook.setAttribute("data-heatmap-path", "off");
  hook.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;opacity:0;pointer-events:none;";
  return hook;
}
