// Which open-interest answers of the fixed-range profiles may still redraw the chart.
import type { ChartPanelState } from "../../core/chartPanelState.js";
import type { AnalysisContext } from "../../core/analysisContext.js";
import type { View } from "../../core/engine/view.js";
import { ChartSurfaceDirty } from "../../core/render/scene/chartScene.js";
import type { ChartReplayCoordinator } from "./ChartReplayCoordinator.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import { drawingIsAvailableAsOf } from "../../core/drawingTypes.js";
import { normalizeFixedRangeOrderFlowProfileSettings } from "../../core/orderFlowProfileSettings.js";

/** What the open-interest request tracking reads from its chart. */
export interface ChartFixedRangeOiHost {
  readonly disposed: boolean;
  readonly state: Pick<ChartPanelState, "market" | "timeframe">;
  readonly view: View;
  readonly pipeline: { readonly series: FootprintSeries };
  readonly session: { invalidateSurface(surface: ChartSurfaceDirty): void };
  readonly replayCoordinator: Pick<ChartReplayCoordinator, "getSnapshot">;
  analysisContextForChart(): AnalysisContext;
}

export class ChartFixedRangeOi {
  private readonly requests = new Map<string, { key: string; gen: number }>();

  constructor(private readonly host: ChartFixedRangeOiHost) {}

  /** Late answers for the requests so far are dropped. */
  clear(): void { this.requests.clear(); }

  prune(): void {
    if (this.requests.size === 0) return;
    const drawings = this.host.analysisContextForChart().drawings;
    if (!drawings) {
      this.requests.clear();
      return;
    }
    for (const drawingId of this.requests.keys()) {
      if (!drawings.findDrawingById?.(drawingId)) {
        this.requests.delete(drawingId);
      }
    }
  }

  createUpdateCallback(drawingId: string, requestKey: string): () => void {
    const prev = this.requests.get(drawingId);
    const gen = prev && prev.key === requestKey ? prev.gen : (prev?.gen ?? 0) + 1;
    if (!prev || prev.key !== requestKey) {
      this.requests.set(drawingId, { key: requestKey, gen });
    }
    const capturedMarket = this.host.state.market;
    const capturedTimeframe = this.host.state.timeframe;
    return () => {
      if (this.host.disposed) return;
      if (this.host.state.market !== capturedMarket || this.host.state.timeframe !== capturedTimeframe) return;
      const currentState = this.requests.get(drawingId);
      if (!currentState || currentState.gen !== gen) return;
      const drawing = this.host.analysisContextForChart().drawings?.findDrawingById?.(drawingId);
      if (!drawing) {
        this.requests.delete(drawingId);
        return;
      }
      if (!drawing.visible || drawing.market !== capturedMarket || drawing.points.length < 2) return;
      const settings = normalizeFixedRangeOrderFlowProfileSettings(drawing as unknown as Record<string, unknown>);
      if (settings.profileMetric !== "oi-delta") return;
      const asOfTime = this.host.replayCoordinator?.getSnapshot()?.virtualTime;
      const replayCreatedIds = asOfTime !== undefined
        ? this.host.analysisContextForChart().drawings?.getReplayCreatedIds?.()
        : undefined;
      if (!drawingIsAvailableAsOf(drawing, asOfTime, replayCreatedIds)) return;
      const from = Math.min(drawing.points[0].time, drawing.points[1].time);
      const to = Math.max(drawing.points[0].time, drawing.points[1].time);
      const left = this.host.view.xOfIndex(this.host.pipeline.series.indexOfTime(from));
      const right = this.host.view.xOfIndex(this.host.pipeline.series.indexOfTime(to)) + this.host.view.colWidth;
      if (!Number.isFinite(left) || !Number.isFinite(right)) return;
      if (right < this.host.view.area.left || left > this.host.view.area.left + this.host.view.area.width) return;
      this.host.session.invalidateSurface(ChartSurfaceDirty.Annotation);
    };
  }
}
