// Fits the price axis to the visible bars, and skips the work when nothing it depends on changed.
// After a pan or zoom the axis glides to the new range over a few frames (CE #851); every other
// reason to fit moves it at once.
import type { View } from "../../core/engine/view.js";
import type { FootprintRenderer } from "../../core/render/footprintRenderer.js";
import { incrementPerformanceCounter, measurePerformance } from "../../core/performanceTelemetry.js";
import { footprintVisiblePriceRange } from "../../core/model/footprintAutoscale.js";
import { PriceRange } from "../../core/model/priceRange.js";
import { logFormulasAreSame } from "../../core/model/priceScaleConversions.js";
import { dampRange, rangeSettled } from "../../core/model/rangeDamping.js";
import { settings } from "../../core/settings.js";
import { decideLiveSameBarAutoFit, type LiveAutoFitSnapshot } from "./liveAutoFit.js";
import type { FootprintSeries } from "../../core/model/footprint.js";

/** What the price auto fit reads from its chart. */
export interface ChartAutoFitHost {
  readonly view: View;
  readonly pipeline: { readonly series: FootprintSeries };
  readonly renderer: Pick<FootprintRenderer, "autoscaleRange">;
  /** Whether the axis may take several frames to arrive right now; without it every fit is immediate. */
  canGlide?(): boolean;
}

/**
 * Why the axis is fitted. `reset` (loads, resets, layout, scale mode, linked ranges, replay) moves it
 * at once. `data` does too, unless the axis is already gliding; then only its target is renewed.
 * `user-move` is the user's own pan or zoom and starts a glide.
 */
export type AutoFitReason = "reset" | "data" | "user-move";

const IDLE_STEP = { moved: false, more: false } as const;

interface AxisGlide {
  target: PriceRange;
  /** Time of the last step, or of the input that started the glide. */
  steppedAt: number;
  /** The axis as the glide left it. Anything else on screen means somebody else moved it. */
  priceTop: number;
  pricePerPx: number;
}

export class ChartAutoFit {
  private glide: AxisGlide | null = null;
  /** A glide stopped by `hold()`, waiting for `release()`. */
  private held = false;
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

  /** Move the axis to the visible bars at once, whatever the cache says. */
  fitToData(): void {
    this.glide = null;
    const target = this.measure();
    if (target !== null) this.host.view.setScaleRange(target);
  }

  /** The range the visible bars ask for, in the active scale space; null leaves the axis where it is. */
  private measure(): PriceRange | null {
    this.host.view.setScaleMargins(settings.scaleMarginTop, settings.scaleMarginBottom);
    const series = this.host.pipeline.series;
    if (series.length === 0) {
      this.snapshot = null;
      this.cache = null;
      return null;
    }
    const [from, to] = this.host.renderer.autoscaleRange(this.host.view, series.length);
    const dataRange = footprintVisiblePriceRange(series, { from, to });
    const range = this.host.view.priceScale.autoscaleRange(
      { from, to },
      [
        {
          // Reuse the single raw visible-range scan above; scanning the same
          // visible OHLC high/low again here doubles the work.
          visible: () => series.length > 0,
          autoscaleInfo: () => (dataRange ? { priceRange: dataRange } : null),
        },
      ],
      { minMove: series.config.priceStep },
    );
    if (range === null || dataRange === null) {
      this.snapshot = null;
      this.cache = null;
      return null;
    }
    this.snapshot = {
      from,
      to,
      min: dataRange.minValue(),
      max: dataRange.maxValue(),
    };
    return range;
  }

  /** Aim the axis at the visible bars and leave the way there to `step()`. */
  private glideToData(now: number): void {
    const { view } = this.host;
    const shown = view.priceRange();
    const formula = view.priceScale.getLogFormula();
    const target = this.measure();
    if (target === null) {
      this.glide = null;
      return;
    }
    // Measuring may switch the log formula (it depends on the span), which renumbers the scale space
    // under the axis on screen. Say the same prices in the new numbers.
    if (!logFormulasAreSame(formula, view.priceScale.getLogFormula())) {
      view.setScaleRange(new PriceRange(view.toScale(shown.minValue()), view.toScale(shown.maxValue())));
    }
    if (rangeSettled(view.scaleRange(), target, view.area.height)) {
      this.glide = null;
      view.setScaleRange(target);
      return;
    }
    if (this.glide === null) incrementPerformanceCounter("chart.autoFit.glide.start");
    this.glide = {
      target,
      steppedAt: this.glide?.steppedAt ?? now,
      priceTop: view.priceTop,
      pricePerPx: view.pricePerPx,
    };
  }

  /**
   * Take the next step of a glide; the session calls this before it draws a frame, so everything in
   * that frame uses one axis. `moved` asks for this frame, `more` for another one after it.
   */
  step(now = performance.now()): { readonly moved: boolean; readonly more: boolean } {
    const glide = this.glide;
    if (glide === null) return IDLE_STEP;
    const { view } = this.host;
    if (!view.isPriceAutoScale() || !this.isOnGlide(glide)) {
      this.glide = null;
      return IDLE_STEP;
    }
    if (this.host.canGlide?.() !== true) return { moved: this.settle(), more: false };
    const next = dampRange(view.scaleRange(), glide.target, now - glide.steppedAt);
    if (rangeSettled(next, glide.target, view.area.height)) return { moved: this.settle(), more: false };
    view.setScaleRange(next);
    glide.steppedAt = now;
    glide.priceTop = view.priceTop;
    glide.pricePerPx = view.pricePerPx;
    incrementPerformanceCounter("chart.autoFit.glide.step");
    return { moved: true, more: true };
  }

  /** Finish a glide at once. Returns whether the axis moved, which the caller then has to draw. */
  settle(): boolean {
    const glide = this.glide;
    if (glide === null) return false;
    this.glide = null;
    const { view } = this.host;
    if (!view.isPriceAutoScale() || !this.isOnGlide(glide)) return false;
    view.setScaleRange(glide.target);
    if (this.cache !== null) {
      this.cache.priceTop = view.priceTop;
      this.cache.pricePerPx = view.pricePerPx;
    }
    return true;
  }

  /** Stop a glide where it is, so a drawing under the pointer keeps its place. */
  hold(): void {
    if (this.glide === null) return;
    this.glide = null;
    this.cache = null;
    this.held = true;
  }

  /** Continue what `hold()` stopped. Returns whether there was anything to continue. */
  release(now = performance.now()): boolean {
    if (!this.held) return false;
    this.held = false;
    this.fit("user-move", now);
    return true;
  }

  private isOnGlide(glide: AxisGlide): boolean {
    return glide.priceTop === this.host.view.priceTop && glide.pricePerPx === this.host.view.pricePerPx;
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

  fit(reason: AutoFitReason = "reset", now = performance.now()): void {
    if (!this.host.view.isPriceAutoScale()) {
      this.glide = null;
      return;
    }
    // The first fit has no earlier axis to start from.
    const gliding = this.snapshot !== null
      && (reason === "user-move" || (reason === "data" && this.glide !== null))
      && this.host.canGlide?.() === true;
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
        // While gliding the axis is on its way to the cached range, not at it.
        && (this.glide !== null
          ? this.isOnGlide(this.glide)
          : cache.priceTop === this.host.view.priceTop && cache.pricePerPx === this.host.view.pricePerPx)
        && cache.marginTop === settings.scaleMarginTop
        && cache.marginBottom === settings.scaleMarginBottom
        && cache.offsetX !== this.host.view.offsetX
      ) {
        cache.offsetX = this.host.view.offsetX;
        incrementPerformanceCounter("chart.autoFit.skip.subbar-pan");
        if (!gliding) this.settle();
        return;
      }
    }
    incrementPerformanceCounter("chart.autoFit.count");
    measurePerformance("chart.autoFit", () => {
      if (gliding) this.glideToData(now);
      else this.fitToData();
    });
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
