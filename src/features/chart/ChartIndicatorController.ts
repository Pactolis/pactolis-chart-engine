import type { View } from "../../core/engine/view.js";
import type { ChartChange } from "../../core/render/scene/chartScene.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import type { AnalysisIndicatorSnapshot } from "../../core/analysisSnapshot.js";
import { IndicatorManager } from "../indicators/IndicatorManager.js";
import { getIndicatorDefinition } from "../indicators/registry.js";
import type { IndicatorSurface } from "../indicators/indicatorSurface.js";
import type { IndicatorPaneHeadersModel } from "../indicators/indicatorPaneHeaders.js";
import type {
  IndicatorChartContext,
  IndicatorCrosshair,
  IndicatorDrawContext,
  IndicatorInstance,
  IndicatorPaneRender,
  IndicatorPreparedData,
  IndicatorSettings,
} from "../indicators/types.js";

interface IndicatorControllerOptions {
  surface?: IndicatorSurface;
  ownerDocument?: Document;
  root?: HTMLElement;
  initial: IndicatorInstance[] | undefined;
  onChange(instances: IndicatorInstance[]): void;
  onLayoutChange(): void;
  onInvalidate(changes?: ChartChange): void;
  getChartContext(): IndicatorChartContext;
  queuePriceLabel(price: number, text: string, color: string, priority?: number): void;
  headers: IndicatorPaneHeadersModel;
}

/** Thin ownership boundary around IndicatorManager and its pane/layout lifecycle. */
export class ChartIndicatorController {
  private readonly manager: IndicatorManager;
  private readonly options: IndicatorControllerOptions;
  private latestView: View | null = null;

  clearInteractionCache(): void {
    this.manager.clearInteractionCache();
  }

  constructor(options: IndicatorControllerOptions) {
    this.options = options;
    this.manager = new IndicatorManager(options);
  }

  listInstances(): IndicatorInstance[] { return this.manager.listInstances(); }
  /** Largest warm-up of the visible, loaded indicators (CE #541). */
  warmupBars(): number { return this.manager.warmupBars(); }
  /** Higher-timeframe candles the visible, loaded indicators read (CE #541). */
  higherTimeframeRequests(): ReturnType<IndicatorManager["higherTimeframeRequests"]> { return this.manager.higherTimeframeRequests(); }
  getCacheStats(): { entries: number; samples: number } { return this.manager.getCacheStats(); }
  updateSurface(surface: IndicatorSurface): void { this.manager.updateSurface(surface); }
  getAnalysisSnapshots(series: FootprintSeries, closedRange: [number, number], maxSamples = 20): AnalysisIndicatorSnapshot[] {
    const chart = this.options.getChartContext();
    const closed = this.manager.getAnalysisSnapshots(series, chart, closedRange, maxSamples);
    const view = this.latestView;
    if (!view || !closed.some((item) => item.scope === "visible-range")) return closed;
    const from = Math.max(0, Math.floor(view.indexOfX(view.area.left)));
    const to = Math.min(closedRange[1], Math.ceil(view.indexOfX(view.area.left + view.area.width)) + 1);
    const visibleRange: [number, number] = [Math.min(from, to), Math.max(from, to)];
    const visible = this.manager.getAnalysisSnapshots(series, chart, visibleRange, maxSamples);
    return closed.map((item, index) => item.scope === "visible-range" ? visible[index] : item);
  }
  restore(instances: IndicatorInstance[] | undefined): void {
    this.clearInteractionCache();
    this.manager.restore(instances);
  }
  invalidatePreparedData(): void { this.manager.invalidatePreparedData(); }
  handleMarketChange(market?: string): void {
    this.clearInteractionCache();
    this.manager.handleMarketChange(market);
  }
  setVisible(id: string, visible: boolean): void { this.manager.setIndicatorVisible(id, visible); }
  remove(id: string): void {
    this.clearInteractionCache();
    this.manager.deleteIndicator(id);
  }
  openSettings(id: string): void { this.manager.openIndicatorSettings(id); }
  togglePaneMaximizeAt(y: number): boolean { return this.manager.toggleMaximizedPaneAt(y); }
  isPaneMaximized(): boolean { return this.manager.isIndicatorPaneMaximized(); }
  isChartPaneMaximized(): boolean { return this.manager.isChartPaneMaximized(); }
  toggleChartPaneMaximized(): void { this.manager.toggleChartPaneMaximized(); }
  hasSeparatePanes(): boolean { return this.manager.hasSeparatePanes(); }
  getPaneRenders(): IndicatorPaneRender[] {
    return this.manager.getPaneRendersWithInteraction();
  }
  getPriceOverlayRenders(): ReturnType<IndicatorManager["getPriceOverlayRenders"]> { return this.manager.getPriceOverlayRenders(); }

  renderInteraction(
    ctx: CanvasRenderingContext2D,
    view: View,
    series: FootprintSeries,
    range: [number, number],
    crosshair: IndicatorCrosshair,
  ): void {
    this.manager.renderPaneInteractions(ctx, view, series, range, crosshair);
  }

  requiresAnnotationInteractionRedraw(): boolean {
    return this.manager.requiresAnnotationInteractionRedraw();
  }

  /** @internal */
  prepareInteractionData(
    instance: IndicatorInstance,
    definition: NonNullable<ReturnType<typeof getIndicatorDefinition>>,
    drawContext: IndicatorDrawContext<IndicatorSettings>,
  ): IndicatorPreparedData {
    return this.manager.getOrPrepareInteractionData(instance, definition, drawContext)
      ?? { status: "no-data", points: [] };
  }

  scalePane(paneId: string, factorMultiplier: number, persist?: boolean): boolean {
    return this.manager.scalePane(paneId, factorMultiplier, persist);
  }
  resetPaneScale(paneId: string): boolean { return this.manager.resetPaneScale(paneId); }
  togglePaneAutoScale(paneId: string): boolean { return this.manager.togglePaneAutoScale(paneId); }
  togglePaneAutoCapFullScale(paneId: string): boolean { return this.manager.togglePaneAutoCapFullScale(paneId); }
  totalPaneHeight(availableHeight: number): number { return this.manager.totalPaneHeight(availableHeight); }
  layout(view: View): void {
    this.latestView = view;
    this.manager.layout(view);
  }
  dispose(): void {
    this.latestView = null;
    this.clearInteractionCache();
    this.manager.dispose();
  }
}
