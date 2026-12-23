// Fits the price axis to the visible bars, and skips the work when nothing it depends on changed.
import type { View } from "../../core/engine/view.js";
import type { FootprintRenderer } from "../../core/render/footprintRenderer.js";
import { incrementPerformanceCounter, measurePerformance } from "../../core/performanceTelemetry.js";
import { footprintVisiblePriceRange } from "../../core/model/footprintAutoscale.js";
import { settings } from "../../core/settings.js";
import { decideLiveSameBarAutoFit, type LiveAutoFitSnapshot } from "./liveAutoFit.js";
import type { FootprintSeries } from "../../core/model/footprint.js";

/** What the price auto fit reads from its chart. */
export interface ChartAutoFitHost {
  readonly view: View;
  readonly pipeline: { readonly series: FootprintSeries };
  readonly renderer: Pick<FootprintRenderer, "autoscaleRange">;
}

export class ChartAutoFit {
  private snapshot: LiveAutoFitSnapshot | null = null;
  private cache: {
    from: number;
    to: number;
    seriesRevision: number;
    areaHeight: number;
    priceScaleMode: string;
    priceTop: number;
    pricePerPx: number;
    marginTop: number;
    marginBottom: number;
    offsetX: number;
  } | null = null;

  constructor(private readonly host: ChartAutoFitHost) {}

  fitToData(): void {
    this.host.view.setScaleMargins(settings.scaleMarginTop, settings.scaleMarginBottom);
    const series = this.host.pipeline.series;
    if (series.length === 0) {
      this.snapshot = null;
      this.cache = null;
      return;
    }
    const [from, to] = this.host.renderer.autoscaleRange(this.host.view, series.length);
    const dataRange = footprintVisiblePriceRange(series, { from, to });
    const range = this.host.view.priceScale.autoscaleRange(
      { from, to },
      [
        {
          // Reuse the single raw visible-range scan above; recomputing the same
          // visible OHLC high/low through footprintAutoscaleSource doubles the work.
          visible: () => series.length > 0,
          autoscaleInfo: () => (dataRange ? { priceRange: dataRange } : null),
        },
      ],
      { minMove: series.config.priceStep },
    );
    if (range !== null && dataRange !== null) {
      this.host.view.setScaleRange(range);
      this.snapshot = {
        from,
        to,
        min: dataRange.minValue(),
        max: dataRange.maxValue(),
      };
    } else {
      this.snapshot = null;
      this.cache = null;
    }
  }

  shouldFitLiveUpdate(): boolean {
    if (!this.host.view.isPriceAutoScale()) {
      incrementPerformanceCounter("chart.liveUpdate.autoFit.skip.manual-scale");
      return false;
    }
    const series = this.host.pipeline.series;
    if (series.length === 0) {
      incrementPerformanceCounter("chart.liveUpdate.autoFit.skip.empty");
      return false;
    }
    const [from, to] = this.host.renderer.autoscaleRange(this.host.view, series.length);
    const tailIndex = series.length - 1;
    const tail = series.at(tailIndex);
    if (!tail) return true;
    const decision = decideLiveSameBarAutoFit(this.snapshot, { from, to }, tailIndex, tail.low, tail.high);
    incrementPerformanceCounter(`chart.liveUpdate.autoFit.${decision.shouldAutoFit ? "fit" : "skip"}.${decision.reason}`);
    return decision.shouldAutoFit;
  }

  fit(): void {
    if (!this.host.view.isPriceAutoScale()) return;
    const series = this.host.pipeline.series;
    if (series.length > 0 && this.cache) {
      const [from, to] = this.host.renderer.autoscaleRange(this.host.view, series.length);
      const cache = this.cache;
      if (
        cache.from === from
        && cache.to === to
        && cache.seriesRevision === series.revision
        && cache.areaHeight === this.host.view.area.height
        && cache.priceScaleMode === this.host.view.priceScaleMode
        && cache.priceTop === this.host.view.priceTop
        && cache.pricePerPx === this.host.view.pricePerPx
        && cache.marginTop === settings.scaleMarginTop
        && cache.marginBottom === settings.scaleMarginBottom
        && cache.offsetX !== this.host.view.offsetX
      ) {
        cache.offsetX = this.host.view.offsetX;
        incrementPerformanceCounter("chart.autoFit.skip.subbar-pan");
        return;
      }
    }
    incrementPerformanceCounter("chart.autoFit.count");
    measurePerformance("chart.autoFit", () => this.fitToData());
    if (series.length > 0 && this.snapshot !== null) {
      this.cache = {
        from: this.snapshot.from,
        to: this.snapshot.to,
        seriesRevision: series.revision,
        areaHeight: this.host.view.area.height,
        priceScaleMode: this.host.view.priceScaleMode,
        priceTop: this.host.view.priceTop,
        pricePerPx: this.host.view.pricePerPx,
        marginTop: settings.scaleMarginTop,
        marginBottom: settings.scaleMarginBottom,
        offsetX: this.host.view.offsetX,
      };
    } else {
      this.cache = null;
    }
  }
}
