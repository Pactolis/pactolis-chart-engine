// Loads the footprint cells a history load left out once something on the chart reads them (CE #549).
import type { ChartPanelState } from "../../core/chartPanelState.js";
import type { AnalysisContext } from "../../core/analysisContext.js";
import type { ChartRuntimeServices } from "./ChartServicePorts.js";
import type { ChartDataPipeline } from "./ChartDataPipeline.js";
import { settings, type ResolvedTpoOrderFlowProfileSettings } from "../../core/settings.js";
import type { ChartReplayCoordinator } from "./ChartReplayCoordinator.js";
import type { ChartHistoryController } from "./ChartHistoryController.js";
import type { ChartSyncController } from "./ChartSyncController.js";
import type { ChartIndicatorController } from "./ChartIndicatorController.js";
import { footprintCellConsumers, type FootprintCellConsumer } from "../../core/footprintCellDemand.js";
import { chartLodForSpacing } from "../../core/render/chartLod.js";
import type { View } from "../../core/engine/view.js";
import { indicatorReadsFootprintCells } from "../indicators/registry.js";

/** Least deferred-cell buffer on each side of the visible range, in bars (CE #549). */
const FOOTPRINT_DEMAND_MIN_BUFFER_BARS = 50;

/** What the cell demand reads from its chart. */
export interface ChartFootprintCellDemandHost {
  readonly disposed: boolean;
  readonly state: Pick<ChartPanelState, "market" | "chartType">;
  readonly view?: Pick<View, "colWidth">;
  readonly svc: Pick<ChartRuntimeServices, "analysisReadsFootprintCells">;
  readonly pipeline: Pick<ChartDataPipeline, "footprintCellsDeferred" | "deferredCellRanges" | "intervalMs">;
  readonly indicatorController: Pick<ChartIndicatorController, "listInstances">;
  readonly historyController: Pick<ChartHistoryController, "loadDeferredFootprintCells">;
  readonly replayCoordinator: Pick<ChartReplayCoordinator, "isActive">;
  readonly syncController: Pick<ChartSyncController, "getVisibleTimeRange">;
  analysisContextForChart(): AnalysisContext;
  getTpoOrderFlowProfile(): ResolvedTpoOrderFlowProfileSettings;
}

export class ChartFootprintCellDemand {
  /** Footprint cell deferral (CE #549); on by default. */
  deferEnabled = true;
  /** Set once the host asked for an analysis snapshot; the snapshot reports cell profiles. */
  private analysisSnapshotRequested = false;
  /** Set once the temporary modifier magnet snapped a drawing point; it reads bar cell POCs. */
  private temporaryMagnetUsed = false;
  private queued = false;

  constructor(private readonly host: ChartFootprintCellDemandHost) {}

  consumers(): FootprintCellConsumer[] {
    const drawings = this.host.analysisContextForChart().drawings;
    const market = this.host.state.market;
    return footprintCellConsumers({
      chartType: this.host.state.chartType,
      tpoOrderFlowProfile: this.host.state.chartType === "tpo" ? this.host.getTpoOrderFlowProfile() : null,
      indicators: this.host.indicatorController.listInstances(),
      indicatorReadsCells: indicatorReadsFootprintCells,
      drawingTypes: drawings?.hasFootprintCellDrawings(market) ? ["fixed-range-volume-profile"] : [],
      activeDrawingTool: drawings?.activeTool ?? null,
      drawingSelected: drawings?.hasSelectedDrawing() ?? false,
      magnetEnabled: Boolean(settings.magnet) || this.temporaryMagnetUsed,
      replayActive: this.host.replayCoordinator.isActive(),
      analysisSnapshotRequested: this.analysisSnapshotRequested,
      hostAnalysisReadsCells: this.host.svc.analysisReadsFootprintCells?.(market) === true,
    });
  }

  needsCells(): boolean {
    return this.consumers().length > 0;
  }

  setDeferEnabled(enabled: boolean): void {
    const next = enabled !== false;
    if (this.host.disposed || next === this.deferEnabled) return;
    this.deferEnabled = next;
    // Off: the cells a load deferred are loaded now, as a non-deferring load would have.
    if (!next && this.host.pipeline.footprintCellsDeferred) void this.loadAll();
  }

  /** The temporary modifier magnet reads the bar cell POCs. */
  noteTemporaryMagnet(): void {
    if (this.temporaryMagnetUsed) return;
    this.temporaryMagnetUsed = true;
    if (this.host.pipeline.footprintCellsDeferred) this.queueCheck();
  }

  /** The snapshot reports cell profiles: from now on this chart reads cells (CE #549). */
  noteAnalysisSnapshot(): void {
    if (this.analysisSnapshotRequested) return;
    this.analysisSnapshotRequested = true;
    if (this.host.pipeline.footprintCellsDeferred) this.queueCheck();
  }

  /** Clears one-shot demand flags so temporary reads do not pin deferred cell loading open. */
  resetTransientFlags(): void {
    this.temporaryMagnetUsed = false;
    this.analysisSnapshotRequested = false;
  }

  /** One cell demand check per task, however many invalidations asked (CE #549). */
  queueCheck(): void {
    if (this.queued || this.host.disposed) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      this.check();
    });
  }

  /**
   * While cells are deferred and a reader appeared, load the cells of the visible range and a
   * buffer of one visible span (at least 50 bars) on each side, newest window first. Panning
   * left asks again for the older bars.
   */
  private check(): void {
    if (this.host.disposed || !this.host.pipeline.footprintCellsDeferred) return;
    // Replay loads every deferred cell into its own bars; the series is replay's until exit.
    if (this.host.replayCoordinator.isActive()) return;
    if (!this.deferEnabled) {
      void this.loadAll();
      return;
    }
    const consumers = this.consumers();
    if (consumers.length === 0) return;
    // At candlestick / pixel-bucket LOD, skip chart-type-only cell fetches until zoomed back into footprint LOD.
    const colWidth = this.host.view?.colWidth;
    if (
      colWidth !== undefined
      && Number.isFinite(colWidth)
      && chartLodForSpacing(colWidth) !== "footprint"
      && consumers.every((c) => c === "chart-type")
    ) {
      return;
    }
    const range = this.demandRange();
    if (range) void this.host.historyController.loadDeferredFootprintCells(range.from, range.to);
    // Clear one-shot magnet flag once no drawing tool or selection remains active.
    const drawings = this.host.analysisContextForChart().drawings;
    if (this.temporaryMagnetUsed && !drawings?.activeTool && !drawings?.hasSelectedDrawing()) {
      this.temporaryMagnetUsed = false;
    }
  }

  private demandRange(): { from: number; to: number } | null {
    const pending = this.host.pipeline.deferredCellRanges();
    if (pending.length === 0) return null;
    const visible = this.host.syncController.getVisibleTimeRange();
    // Not laid out yet: the newest deferred bars are where the chart opens.
    if (!visible) return { from: pending[pending.length - 1].from, to: pending[pending.length - 1].to };
    const intervalMs = Math.max(1, this.host.pipeline.intervalMs);
    const buffer = Math.max(visible.to - visible.from, FOOTPRINT_DEMAND_MIN_BUFFER_BARS * intervalMs);
    const from = Math.max(pending[0].from, visible.from - buffer);
    const to = Math.min(pending[pending.length - 1].to, visible.to + buffer);
    if (from > to) return null;
    return { from, to };
  }

  /** Loads every deferred cell, newest window first; resolves once none is left or a load made no progress. */
  private async loadAll(): Promise<void> {
    // A load already running for a smaller range answers the first call; the next one covers the rest.
    for (let attempt = 0; attempt < 3; attempt++) {
      const pending = this.host.pipeline.deferredCellRanges();
      if (this.host.disposed || pending.length === 0) return;
      const applied = await this.host.historyController.loadDeferredFootprintCells(pending[0].from, pending[pending.length - 1].to);
      if (!applied) return;
    }
  }
}
