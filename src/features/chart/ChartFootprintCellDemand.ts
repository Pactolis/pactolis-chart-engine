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
import { indicatorReadsFootprintCells } from "../indicators/registry.js";

/** Least deferred-cell buffer on each side of the visible range, in bars (CE #549). */
const FOOTPRINT_DEMAND_MIN_BUFFER_BARS = 50;

/** What the cell demand reads from its chart. */
export interface ChartFootprintCellDemandHost {
  readonly disposed: boolean;
  readonly state: Pick<ChartPanelState, "market" | "chartType">;
  readonly svc: Pick<ChartRuntimeServices, "analysisReadsFootprintCells">;
  readonly pipeline: Pick<ChartDataPipeline, "footprintCellsDeferred" | "deferredCellRanges" | "intervalMs"> & {
    readonly series?: Pick<ChartDataPipeline["series"], "evictFootprintCellsToBudget" | "hasEvictedCellsInRange" | "noteBarCellsAccessed" | "timeOfIndex" | "length"> & {
      readonly totalFootprintCells?: number;
      readonly maxFootprintCells?: number;
      readonly evictedCellBarCount?: number;
    };
    restoreEvictedCells?(from: number, to: number, options?: { respectBudget?: boolean }): Promise<boolean>;
  };
  readonly indicatorController: Pick<ChartIndicatorController, "listInstances">;
  readonly historyController: Pick<ChartHistoryController, "loadDeferredFootprintCells">;
  readonly replayCoordinator: Pick<ChartReplayCoordinator, "isActive">;
  readonly syncController: Pick<ChartSyncController, "getVisibleTimeRange">;
  readonly view?: { readonly colWidth: number };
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
  /** True only after user-driven zoom-out pushes `colWidth` below footprint LOD (`FOOTPRINT_MIN_COL_WIDTH`). */
  private userZoomedOut = false;
  private queued = false;
  private restoreBudgetExhaustedCap: number | null = null;
  private restoreBudgetExhaustedAtTotal: number | null = null;

  constructor(private readonly host: ChartFootprintCellDemandHost) {}

  /** Records whether an explicit user zoom action moved below footprint LOD. */
  noteUserZoomSpacing(colWidth: number): void {
    if (!Number.isFinite(colWidth) || !(colWidth > 0)) return;
    const next = chartLodForSpacing(colWidth) !== "footprint";
    if (next === this.userZoomedOut) return;
    this.userZoomedOut = next;
    if (!next && this.host.pipeline.footprintCellsDeferred) this.queueCheck();
  }

  consumers(): FootprintCellConsumer[] {
    const drawings = this.host.analysisContextForChart().drawings;
    const market = this.host.state.market;
    const colWidth = this.host.view?.colWidth;
    const footprintCellsVisible = this.userZoomedOut
      && typeof colWidth === "number" && Number.isFinite(colWidth) && colWidth > 0
      ? chartLodForSpacing(colWidth) === "footprint"
      : undefined;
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
      footprintCellsVisible,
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
    if (this.host.disposed) return;
    // Replay owns the series and loads every deferred/evicted cell into its own bars until exit.
    if (this.host.replayCoordinator.isActive()) return;
    const visible = this.host.syncController.getVisibleTimeRange();
    const intervalMs = Math.max(1, this.host.pipeline.intervalMs);
    const buffer = visible
      ? Math.max(visible.to - visible.from, FOOTPRINT_DEMAND_MIN_BUFFER_BARS * intervalMs)
      : 0;
    const series = this.host.pipeline.series;
    const market = this.host.state.market;
    const drawings = this.host.analysisContextForChart().drawings;
    const protectedRanges: Array<{ from: number; to: number }> = [];
    if (drawings && typeof drawings.listForMarket === "function") {
      for (const d of drawings.listForMarket(market)) {
        if (d.type !== "fixed-range-volume-profile" || d.visible === false || !d.points?.length) continue;
        let minT = Number.POSITIVE_INFINITY;
        let maxT = Number.NEGATIVE_INFINITY;
        for (const p of d.points) {
          if (typeof p.time === "number" && Number.isFinite(p.time)) {
            if (p.time < minT) minT = p.time;
            if (p.time > maxT) maxT = p.time;
          }
        }
        if (Number.isFinite(minT) && Number.isFinite(maxT) && maxT >= minT) {
          protectedRanges.push({ from: minT, to: maxT });
        }
      }
    }
    const protectAll =
      this.analysisSnapshotRequested
      || this.host.svc.analysisReadsFootprintCells?.(market) === true
      || (this.host.state.chartType === "tpo" && this.host.getTpoOrderFlowProfile().enabled);

    if (
      series
      && typeof series.noteBarCellsAccessed === "function"
      && visible
      && typeof series.timeOfIndex === "function"
      && typeof series.length === "number"
      && series.length > 0
    ) {
      // Touch visible bounds (clamped to loaded series) to maintain LRU recency.
      const clampedFrom = Math.max(visible.from, series.timeOfIndex(0));
      const clampedTo = Math.min(visible.to, series.timeOfIndex(series.length - 1));
      for (let t = Math.floor(clampedFrom / intervalMs) * intervalMs; t <= clampedTo; t += intervalMs) {
        series.noteBarCellsAccessed(t);
      }
    }
    if (series && typeof series.evictFootprintCellsToBudget === "function") {
      // Even when a long reader (`protectAll`) is active, keep total cells bounded when
      // panning restores visible ranges beyond `maxFootprintCells` by evicting the farthest
      // unprotected bars outside the visible range, buffer, protected drawings, and tail.
      series.evictFootprintCellsToBudget(
        visible ? visible.from - buffer : undefined,
        visible ? visible.to + buffer : undefined,
        { protectAll: false, protectedRanges },
      );
    }
    if (series && typeof series.hasEvictedCellsInRange === "function" && this.needsCells()) {
      // Priority 1: ALWAYS restore visible range (+ buffer) and protected FRVP drawings first,
      // even when `protectAll` is active and the budget is currently full.
      const priorityRanges: Array<{ from: number; to: number }> = [...protectedRanges];
      if (visible) priorityRanges.push({ from: visible.from - buffer, to: visible.to + buffer });
      let requestedPriority = false;
      for (const r of priorityRanges) {
        if (series.hasEvictedCellsInRange(r.from, r.to)) {
          requestedPriority = true;
          void this.host.pipeline.restoreEvictedCells?.(r.from, r.to, { respectBudget: false });
        }
      }

      // Priority 2: When a long reader (`protectAll`) is active and no priority range is pending,
      // restore the remainder of the series up to `maxFootprintCells`.
      if (protectAll && !requestedPriority) {
        const totalCells = typeof series.totalFootprintCells === "number" ? series.totalFootprintCells : undefined;
        const maxCells = typeof series.maxFootprintCells === "number" ? series.maxFootprintCells : undefined;
        if (this.restoreBudgetExhaustedCap !== null && maxCells !== undefined && maxCells !== this.restoreBudgetExhaustedCap) {
          this.restoreBudgetExhaustedCap = null;
          this.restoreBudgetExhaustedAtTotal = null;
        }
        if (
          this.restoreBudgetExhaustedAtTotal !== null
          && totalCells !== undefined
          && totalCells < this.restoreBudgetExhaustedAtTotal
        ) {
          this.restoreBudgetExhaustedCap = null;
          this.restoreBudgetExhaustedAtTotal = null;
        }
        const budgetFull =
          totalCells !== undefined
          && maxCells !== undefined
          && (totalCells >= maxCells || this.restoreBudgetExhaustedCap === maxCells);
        if (
          !budgetFull
          && typeof series.timeOfIndex === "function"
          && typeof series.length === "number"
          && series.length > 0
        ) {
          const allFrom = series.timeOfIndex(0);
          const allTo = series.timeOfIndex(series.length - 1);
          if (series.hasEvictedCellsInRange(allFrom, allTo)) {
            const p = this.host.pipeline.restoreEvictedCells?.(allFrom, allTo, { respectBudget: true });
            if (p && maxCells !== undefined) {
              const snapshotTotal = totalCells ?? 0;
              void p.then((applied) => {
                if (!applied && typeof series.evictedCellBarCount === "number" && series.evictedCellBarCount > 0) {
                  this.restoreBudgetExhaustedCap = maxCells;
                  this.restoreBudgetExhaustedAtTotal = Math.max(
                    snapshotTotal,
                    typeof series.totalFootprintCells === "number" ? series.totalFootprintCells : snapshotTotal,
                  );
                }
              });
            }
          }
        }
      }
    }
    if (!this.host.pipeline.footprintCellsDeferred) return;
    if (!this.deferEnabled) {
      void this.loadAll();
      return;
    }
    if (!this.needsCells()) return;
    const range = this.demandRange();
    if (range) void this.host.historyController.loadDeferredFootprintCells(range.from, range.to);
    // Clear one-shot magnet flag once no drawing tool or selection remains active.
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
