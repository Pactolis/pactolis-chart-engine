// The wider frame the WebGL2 path prepares once and reuses while the viewport moves.
import type { View } from "../../core/engine/view.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import { seriesIdentityId, type HeatmapFramePreamble } from "./heatmapFrame.js";

/**
 * WebGL2 pan/zoom-in-motion prepare window: the cells of a wider bar range and
 * price band than the viewport, prepared once at an anchor view. While the
 * viewport stays inside it (and the column width, area and data are unchanged)
 * the prepared frame is reused and the shader maps the anchor x/price axes to
 * the current ones, so a pan no longer re-prepares and re-uploads every frame.
 */
export interface HeatmapGpuMotionWindow {
  id: number;
  baseKey: string;
  first: number;
  last: number;
  clipTop: number;
  clipHeight: number;
  priceLo: number;
  priceHi: number;
  anchorPriceTop: number;
  anchorPricePerPx: number;
  anchorColWidth: number;
}

/** Overscan on each side of the viewport, as a fraction of its bar span. */
const GPU_MOTION_WINDOW_OVERSCAN_X = 0.5;
/** Overscan above and below the viewport, as a fraction of its price span (autoscale drift). */
const GPU_MOTION_WINDOW_OVERSCAN_Y = 0.25;
/**
 * Quiet time after the last viewport change before the exact frame replaces
 * the motion window. Longer than the CPU raster quiet period so a slow device
 * (100-200 ms frames) or a crosshair-only re-render mid-drag keeps the window.
 */
export const HEATMAP_GPU_MOTION_SETTLE_MS = 400;
/** Price-scale change (either way) beyond which the motion window is re-prepared. */
const GPU_MOTION_WINDOW_MAX_SCALE_RATIO = 2;

/** What the motion window needs from its overlay. */
export interface HeatmapGpuMotionHost {
  readonly disposed: boolean;
  readonly dataKey: string;
  now(): number;
  isReplayActive(): boolean;
  dataRevisionPartForRange(series: FootprintSeries, rangeLast: number, replayActive: boolean): string;
  invalidate(): void;
}

export class HeatmapGpuMotion {
  private lastColWidth = 0;
  private lastPriceTop = Number.NaN;
  private lastPricePerPx = Number.NaN;
  private viewportKey = "";
  private changedAt = Number.NEGATIVE_INFINITY;
  window: HeatmapGpuMotionWindow | null = null;
  disabled = false;
  private windowSeq = 0;
  lastExactKey = "";
  private settleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly host: HeatmapGpuMotionHost) {}

  /**
   * While the viewport is moving (changed within `HEATMAP_GPU_MOTION_SETTLE_MS`)
   * on a linear price axis, returns the motion window covering it, creating a
   * new one when the viewport left the current window. Returns `null` when the
   * viewport is still (the exact prepare is used, so live updates and Auto
   * scale stay exact) or the window had to be dropped this motion.
   */
  resolve(
    view: View,
    series: FootprintSeries,
    frame: HeatmapFramePreamble,
    allowCreate: boolean,
  ): HeatmapGpuMotionWindow | null {
    const { top, height, left, width } = view.area;
    const viewportKey = `${view.offsetX}|${view.colWidth}|${view.priceTop}|${view.pricePerPx}|${left}|${top}|${width}|${height}`;
    const colWidthChanged = this.lastColWidth > 0 && view.colWidth !== this.lastColWidth;
    this.lastColWidth = view.colWidth;
    const yTransformChanged =
      Number.isFinite(this.lastPriceTop) &&
      Number.isFinite(this.lastPricePerPx) &&
      (view.priceTop !== this.lastPriceTop || view.pricePerPx !== this.lastPricePerPx);
    this.lastPriceTop = view.priceTop;
    this.lastPricePerPx = view.pricePerPx;
    const now = this.host.now();
    if (this.viewportKey !== "" && this.viewportKey !== viewportKey) {
      this.changedAt = now;
      this.scheduleSettle();
    }
    this.viewportKey = viewportKey;
    const moving = this.changedAt > Number.NEGATIVE_INFINITY
      && now - this.changedAt < HEATMAP_GPU_MOTION_SETTLE_MS;
    if (!moving) {
      this.window = null;
      this.disabled = false;
      return null;
    }
    const isLogScale = typeof view.isLogScale === "function" && view.isLogScale();
    if (isLogScale && yTransformChanged) {
      this.window = null;
      return null;
    }
    const hasCustomY = Object.hasOwn(view, "yOfPrice");
    const linear =
      !isLogScale &&
      !hasCustomY &&
      Number.isFinite(view.priceTop) &&
      view.pricePerPx > 0 &&
      height > 0;
    const logHorizontal =
      isLogScale &&
      !hasCustomY &&
      Number.isFinite(view.priceTop) &&
      view.pricePerPx > 0 &&
      height > 0;
    if ((!linear && !logHorizontal) || this.disabled) {
      this.window = null;
      return null;
    }
    const scaleMode = frame.settings.scaleMode ?? "auto";
    const fixedCeiling = scaleMode === "fixed" ? (frame.settings.fixedCeiling?.[frame.settings.unit] ?? 0) : 0;
    const seriesStructRev = (series as { structureRevision?: number }).structureRevision ?? 0;
    const hasNonLinearX = Boolean((view as { hasNonLinearX?: boolean }).hasNonLinearX) || Object.hasOwn(view, "xOfIndex");
    const canScaleX = linear && view.colWidth >= 1 && !hasNonLinearX;
    const yAxisPart = logHorizontal ? `|${view.priceTop}|${view.pricePerPx}` : "";
    const replayActive = this.host.isReplayActive();
    const staticBaseKey = `${this.host.dataKey}|${frame.settings.unit}|${frame.threshold}|${scaleMode}|${fixedCeiling}|${frame.settings.contrast ?? "medium"}|${seriesIdentityId(series)}|${seriesStructRev}|${series.length}|${replayActive}|${canScaleX ? "w>=1" : view.colWidth}|${left}|${top}|${width}|${height}|${view.priceScaleMode}${yAxisPart}`;
    const priceHi = view.priceTop;
    const priceLo = view.priceTop - height * view.pricePerPx;
    const current = this.window;
    if (
      current &&
      current.baseKey === `${staticBaseKey}|${this.host.dataRevisionPartForRange(series, current.last, replayActive)}` &&
      frame.first >= current.first &&
      frame.last <= current.last &&
      (logHorizontal
        ? current.anchorPriceTop === view.priceTop &&
          current.anchorPricePerPx === view.pricePerPx &&
          current.anchorColWidth === view.colWidth
        : priceHi <= current.priceHi &&
          priceLo >= current.priceLo &&
          current.anchorPricePerPx / view.pricePerPx <= GPU_MOTION_WINDOW_MAX_SCALE_RATIO &&
          view.pricePerPx / current.anchorPricePerPx <= GPU_MOTION_WINDOW_MAX_SCALE_RATIO &&
          (canScaleX
            ? current.anchorColWidth >= 1
              && current.anchorColWidth / view.colWidth <= GPU_MOTION_WINDOW_MAX_SCALE_RATIO
              && view.colWidth / current.anchorColWidth <= GPU_MOTION_WINDOW_MAX_SCALE_RATIO
            : current.anchorColWidth === view.colWidth))
    ) {
      return current;
    }
    if (colWidthChanged || !allowCreate) {
      this.window = null;
      return null;
    }
    const barMargin = Math.ceil((frame.last - frame.first + 1) * GPU_MOTION_WINDOW_OVERSCAN_X);
    const pxMargin = logHorizontal ? 0 : height * GPU_MOTION_WINDOW_OVERSCAN_Y;
    const winFirst = Math.max(0, frame.first - barMargin);
    const winLast = Math.min(series.length - 1, frame.last + barMargin);
    const window: HeatmapGpuMotionWindow = {
      id: ++this.windowSeq,
      baseKey: `${staticBaseKey}|${this.host.dataRevisionPartForRange(series, winLast, replayActive)}`,
      first: winFirst,
      last: winLast,
      clipTop: top - pxMargin,
      clipHeight: height + 2 * pxMargin,
      priceHi: priceHi + pxMargin * view.pricePerPx,
      priceLo: priceLo - pxMargin * view.pricePerPx,
      anchorPriceTop: view.priceTop,
      anchorPricePerPx: view.pricePerPx,
      anchorColWidth: view.colWidth,
    };
    this.window = window;
    return window;
  }

  drop(): void {
    this.window = null;
    this.lastExactKey = "";
  }

  reset(): void {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
    this.viewportKey = "";
    this.changedAt = Number.NEGATIVE_INFINITY;
    this.disabled = false;
    this.lastColWidth = 0;
    this.lastPriceTop = Number.NaN;
    this.lastPricePerPx = Number.NaN;
    this.drop();
  }

  /** Re-renders once the motion settles so the exact frame replaces the motion window. */
  private scheduleSettle(): void {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      if (!this.host.disposed && this.window !== null) this.host.invalidate();
    }, HEATMAP_GPU_MOTION_SETTLE_MS);
  }
}
