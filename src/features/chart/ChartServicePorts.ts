import type { NpocResponse } from "./historyContracts.js";
import type { LiveHeatmapTailEvent, LiveHeatmapTailRequest, OrderbookHeatmapFetch } from "../orderbook/heatmapOverlay.js";
import type { OrderbookHeatmapHistoryPredicate } from "../orderbook/heatmapContracts.js";
import type { AnalysisRevisionSnapshot } from "../../core/analysisRevision.js";

export type { LiveHeatmapTailEvent, LiveHeatmapTailRequest };
import type { AutomaticLevelsAsOf } from "../../core/analysisContext.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import type { FootprintBar } from "../../core/types.js";
import type { ChartDataPipelineServices } from "./ChartDataPipelinePorts.js";
import type { ChartCommandServices } from "./chartCommands.js";

export interface ChartAnalysisChange {
  readonly kind: "automatic-data" | "user-state" | "user-preview";
  readonly market?: string;
  readonly dataRevision: number;
  readonly visibilityRevision: number;
}

export interface ChartAnalysisServices {
  getAnalysisRevisionSnapshot(market?: string): AnalysisRevisionSnapshot;
  /**
   * The market's automatic levels as of `asOf`, for a chart in replay; null until the market has
   * analysis source bars. Hosts without it leave replaying charts without automatic levels.
   */
  getAutomaticLevelsAsOf?(market: string, asOf: number): AutomaticLevelsAsOf | null;
  subscribeAnalysis(listener: (change: ChartAnalysisChange) => void): () => void;
  subscribeAnalysisRevision(listener: () => void): () => void;
}

export interface ChartCaptureServices {
  getAnalysisRevisionSnapshot(market?: string): AnalysisRevisionSnapshot;
}

export interface ChartReplayServices {
  updateAnalysisFromSeries(market: string, series: FootprintSeries, priceStep?: number): void;
  /**
   * True when the host's own analysis reads this market's footprint cells from the series
   * (for example naked POC levels it computes itself). The chart then
   * loads cells even when nothing it draws reads them (CE #549). Absent means false.
   * Cells that arrive later rerun `updateAnalysisFromSeries` only when this is true.
   */
  analysisReadsFootprintCells?(market: string): boolean;
}

export interface ChartHistoryServices extends ChartReplayServices {
  fetchNpocSnapshot(market: string, signal?: AbortSignal): Promise<NpocResponse>;
  notifyActiveMarket(market: string, priceStep?: number): void;
  notifyInteractiveCandlesReady(market: string, priceStep?: number): void;
  notifyInteractiveHistorySettled(market: string, priceStep?: number, footprintReceived?: boolean): void;
  /**
   * Ask the backend to fill this market's recent footprint gap. Fire-and-forget and
   * idempotent — it enqueues nothing when the backend is already up to date.
   */
  triggerAutoSync(market: string, priceStep?: number, days?: number): void;
  isFootprintSyncBusy?(): boolean;
}

/** Full service surface needed by the ChartRuntime composition root. */
export interface ChartRuntimeServices
  extends ChartDataPipelineServices,
    ChartCommandServices,
    ChartAnalysisServices,
    ChartCaptureServices,
    ChartHistoryServices {
  notifyBarClose(
    market: string,
    bar: FootprintBar,
    priceStep: number,
    intervalMs?: number,
    timeframe?: string,
  ): void;
  /** Stored orderbook heatmap for the chart overlay; absent in hosts without it. */
  fetchOrderbookHeatmap?: OrderbookHeatmapFetch;
  /** Optional predicate declaring which markets have app-provided stored heatmap history. */
  hasOrderbookHeatmapHistory?: OrderbookHeatmapHistoryPredicate;
  /** Optional live tail subscription for orderbook heatmap live-tail invalidation / push. */
  subscribeOrderbookHeatmapLiveTail?: (
    listener: (event?: LiveHeatmapTailEvent) => void,
    request?: LiveHeatmapTailRequest,
  ) => () => void;
}

export interface BarCloseSourceContext {
  getMarket(): string;
  getPriceStep(): number;
  getIntervalMs(): number;
  getTimeframe(): string;
}

export function createBarCloseNotifier(
  svc: Pick<ChartRuntimeServices, "notifyBarClose">,
  context: BarCloseSourceContext,
): (closed: FootprintBar) => void {
  return (closed: FootprintBar) => {
    svc.notifyBarClose(
      context.getMarket(),
      closed,
      context.getPriceStep(),
      context.getIntervalMs(),
      context.getTimeframe(),
    );
  };
}
