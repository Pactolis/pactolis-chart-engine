import { priceDecimals } from "../axisLabelUtils.js";
import { chartLocale } from "../chartLocale.js";
import { PriceScaleMode, type View } from "../engine/view.js";
import { axisLayoutForChartView } from "../model/axisLayout.js";
import type { ResolvedChartDisplayOptions } from "../model/chartDisplayOptions.js";
import type { FootprintSeries } from "../model/footprint.js";
import { incrementPerformanceCounter } from "../performanceTelemetry.js";
import {
  createScratchCanvas,
  getCanvasOwnerDocument,
  getScratch2dContext,
  type CanvasTarget,
} from "../gpu/canvasTarget.js";
import { axisMajorLabelColor, axisMajorTickColor, uiColor } from "../ui/seriesPalette.js";
import {
  drawPriceAxis,
  drawPriceAxisGridLines,
  drawPriceAxisStrip,
  type PriceAxisKeepOut,
} from "./priceAxisRenderer.js";
import { drawTimeAxis, type TimeMarker } from "./timeAxisRenderer.js";

/** Extra CSS px kept on the left of the price-axis offscreen strip so long labels never clip. */
const PRICE_LABEL_OVERFLOW_PX = 48;
/** After this many moving frames in a row, layers are drawn directly instead of through a bitmap. */
export const MOVE_STREAK_DIRECT_THRESHOLD = 3;
const AXIS_MOVE_WINDOW_MS = 180;

interface AxisTransform {
  readonly a: number;
  readonly d: number;
  readonly e: number;
  readonly f: number;
}

interface DeviceBounds {
  readonly devX: number;
  readonly devY: number;
  readonly devW: number;
  readonly devH: number;
}

interface PriceAxisCacheEntry {
  readonly key: string;
  readonly gridYs: readonly number[];
  readonly devX: number;
  readonly devY: number;
  readonly hasBitmap: boolean;
  readonly axisX: number;
  readonly subPaneSeparatorTop: number;
  readonly subPaneSeparatorBottom: number;
}

interface TimeAxisCacheEntry {
  readonly key: string;
  readonly series: FootprintSeries;
  readonly devX: number;
  readonly devY: number;
  readonly hasBitmap: boolean;
}

/**
 * Offscreen bitmap cache for the static parts of the Annotation `"axis"` layer.
 *
 * Price-axis ticks/backgrounds and time-axis ticks/backgrounds sit outside the main plot
 * and are reused across high-frequency live `"last-price"` updates. Plot horizontal grid
 * lines stay drawn directly onto the main canvas from cached y coordinates so alpha blending
 * over plot content stays pixel-identical, and `"last-price"` / price markers always render live.
 */
export class AxisLayerCache {
  private priceCanvas: CanvasTarget | null = null;
  private timeCanvas: CanvasTarget | null = null;
  private priceEntry: PriceAxisCacheEntry | null = null;
  private timeEntry: TimeAxisCacheEntry | null = null;
  private hasLastTimeViewport = false;
  private lastTimeOffsetX = Number.NaN;
  private lastTimeColWidth = Number.NaN;
  private timeViewportMoveStreak = 0;
  private hasLastPriceViewport = false;
  private lastPriceTop = Number.NaN;
  private lastPricePerPx = Number.NaN;
  private priceMoveStreak = 0;
  private lastPriceMoveAt = Number.NEGATIVE_INFINITY;

  renderPriceAxis(
    ctx: CanvasRenderingContext2D,
    view: View,
    series: FootprintSeries,
    keepOut: readonly PriceAxisKeepOut[],
    displayOptions: ResolvedChartDisplayOptions,
  ): void {
    const priceStep = series.config.priceStep;
    const pricePrecision = series.config.pricePrecision;
    const priceTop = view.priceTop;
    const pricePerPx = view.pricePerPx;
    if (series.length === 0) {
      this.hasLastPriceViewport = false;
      this.lastPriceTop = Number.NaN;
      this.lastPricePerPx = Number.NaN;
      this.priceMoveStreak = 0;
      this.lastPriceMoveAt = Number.NEGATIVE_INFINITY;
    }
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const priceMoved =
      series.length > 0 &&
      this.hasLastPriceViewport &&
      (this.lastPriceTop !== priceTop || this.lastPricePerPx !== pricePerPx);
    const nextMoveStreak = priceMoved
      ? (now - this.lastPriceMoveAt <= AXIS_MOVE_WINDOW_MS ? this.priceMoveStreak + 1 : 1)
      : 0;
    if (nextMoveStreak >= MOVE_STREAK_DIRECT_THRESHOLD) {
      this.priceEntry = null;
      this.lastPriceTop = priceTop;
      this.lastPricePerPx = pricePerPx;
      this.priceMoveStreak = nextMoveStreak;
      this.lastPriceMoveAt = now;
      incrementPerformanceCounter("chart.annotation.axis.price.cache.bypass");
      drawPriceAxis(ctx, view, priceStep, pricePrecision, keepOut, displayOptions);
      return;
    }

    const env = resolveOffscreenEnvironment(ctx, view);
    if (!env) {
      this.priceEntry = null;
      this.hasLastPriceViewport = false;
      this.priceMoveStreak = 0;
      drawPriceAxis(ctx, view, priceStep, pricePrecision, keepOut, displayOptions);
      return;
    }

    const layout = axisLayoutForChartView(view);
    const axisX = layout.priceAxisRect.left;
    const axisW = layout.priceAxisRect.width;
    const gutterFillH = Math.min(layout.priceAxisRect.height, view.area.top + view.area.height);
    if (axisW <= 0 || gutterFillH <= 0) {
      this.priceEntry = null;
      this.hasLastPriceViewport = false;
      this.priceMoveStreak = 0;
      drawPriceAxis(ctx, view, priceStep, pricePrecision, keepOut, displayOptions);
      return;
    }

    const bounds = computeDeviceBounds(
      axisX - PRICE_LABEL_OVERFLOW_PX,
      layout.priceAxisRect.top,
      axisX + axisW,
      layout.priceAxisRect.top + gutterFillH,
      env.canvasW,
      env.canvasH,
      env.tx,
      1,
      0,
    );
    if (bounds.devW <= 0 || bounds.devH <= 0) {
      this.priceEntry = null;
      this.hasLastPriceViewport = false;
      this.priceMoveStreak = 0;
      drawPriceAxis(ctx, view, priceStep, pricePrecision, keepOut, displayOptions);
      return;
    }

    const key = buildPriceAxisKey(view, series, keepOut, displayOptions, env.canvasW, env.canvasH, env.tx);
    if (this.priceEntry && this.priceEntry.key === key) {
      incrementPerformanceCounter("chart.annotation.axis.price.cache.hit");
      if (series.length > 0) {
        this.lastPriceTop = priceTop;
        this.lastPricePerPx = pricePerPx;
        this.hasLastPriceViewport = true;
        this.priceMoveStreak = 0;
      }
      drawPriceAxisGridLines(ctx, view, this.priceEntry.gridYs);
      if (this.priceEntry.hasBitmap && this.priceCanvas) {
        blitOffscreenCanvas(ctx, this.priceCanvas, this.priceEntry.devX, this.priceEntry.devY);
      }
      strokeSubPaneSeparator(ctx, this.priceEntry);
      return;
    }

    const offscreen = this.ensurePriceCanvas(env.doc, bounds.devW, bounds.devH);
    const offCtx = getScratch2dContext(offscreen);
    if (!offscreen || !offCtx || typeof offCtx.setTransform !== "function") {
      this.priceEntry = null;
      this.hasLastPriceViewport = false;
      this.priceMoveStreak = 0;
      drawPriceAxis(ctx, view, priceStep, pricePrecision, keepOut, displayOptions);
      return;
    }

    incrementPerformanceCounter("chart.annotation.axis.price.cache.miss");
    offCtx.save();
    offCtx.setTransform(1, 0, 0, 1, 0, 0);
    offCtx.clearRect(0, 0, bounds.devW, bounds.devH);
    offCtx.setTransform(env.tx.a, 0, 0, env.tx.d, env.tx.e - bounds.devX, env.tx.f - bounds.devY);
    const gridYs = drawPriceAxisStrip(offCtx as CanvasRenderingContext2D, view, priceStep, pricePrecision, keepOut, displayOptions);
    offCtx.restore();

    const separatorTop = layout.priceAxisRect.top + gutterFillH;
    const separatorBottom = view.subPanesH > 0 ? layout.cornerRect.top : separatorTop;
    const entry: PriceAxisCacheEntry = {
      key,
      gridYs,
      devX: bounds.devX,
      devY: bounds.devY,
      hasBitmap: true,
      axisX,
      subPaneSeparatorTop: separatorTop,
      subPaneSeparatorBottom: separatorBottom,
    };
    this.priceEntry = entry;
    if (series.length > 0) {
      this.lastPriceTop = priceTop;
      this.lastPricePerPx = pricePerPx;
      this.hasLastPriceViewport = true;
      this.priceMoveStreak = nextMoveStreak;
      if (priceMoved) this.lastPriceMoveAt = now;
    }

    drawPriceAxisGridLines(ctx, view, entry.gridYs);
    blitOffscreenCanvas(ctx, offscreen, entry.devX, entry.devY);
    strokeSubPaneSeparator(ctx, entry);
  }

  renderTimeAxis(
    ctx: CanvasRenderingContext2D,
    view: View,
    series: FootprintSeries,
    timeMarkers: readonly TimeMarker[],
  ): void {
    const offsetX = view.offsetX;
    const colWidth = view.colWidth;
    if (series.length === 0) {
      this.hasLastTimeViewport = false;
      this.lastTimeOffsetX = Number.NaN;
      this.lastTimeColWidth = Number.NaN;
      this.timeViewportMoveStreak = 0;
    }
    const viewportMoved =
      series.length > 0 &&
      this.hasLastTimeViewport &&
      (this.lastTimeOffsetX !== offsetX || this.lastTimeColWidth !== colWidth);
    const nextMoveStreak = viewportMoved ? this.timeViewportMoveStreak + 1 : 0;
    // Active pan/zoom shifts offsetX/colWidth across consecutive frames (>= 3 moves):
    // bypass the offscreen bitmap and draw straight onto ctx to avoid clearRect + blit
    // overhead, while leaving one-shot setup/programmatic jumps on the cached path.
    if (nextMoveStreak >= MOVE_STREAK_DIRECT_THRESHOLD) {
      this.timeEntry = null;
      this.lastTimeOffsetX = offsetX;
      this.lastTimeColWidth = colWidth;
      this.timeViewportMoveStreak = nextMoveStreak;
      incrementPerformanceCounter("chart.annotation.axis.time.cache.bypass");
      drawTimeAxis(ctx, view, series, undefined, timeMarkers);
      return;
    }

    const env = resolveOffscreenEnvironment(ctx, view);
    if (!env) {
      this.timeEntry = null;
      this.hasLastTimeViewport = false;
      this.timeViewportMoveStreak = 0;
      drawTimeAxis(ctx, view, series, undefined, timeMarkers);
      return;
    }

    const layout = axisLayoutForChartView(view);
    const axis = layout.timeAxisRect;
    const corner = layout.cornerRect;
    const right = Math.max(axis.left + axis.width, corner.left + corner.width);
    const bottom = Math.max(axis.top + axis.height, corner.top + corner.height);
    const bounds = computeDeviceBounds(axis.left, axis.top, right, bottom, env.canvasW, env.canvasH, env.tx, 0, 0);
    if (bounds.devW <= 0 || bounds.devH <= 0) {
      this.timeEntry = null;
      this.hasLastTimeViewport = false;
      this.timeViewportMoveStreak = 0;
      drawTimeAxis(ctx, view, series, undefined, timeMarkers);
      return;
    }

    const key = buildTimeAxisKey(view, series, timeMarkers, env.canvasW, env.canvasH, env.tx);
    if (this.timeEntry && this.timeEntry.key === key && this.timeEntry.series === series) {
      incrementPerformanceCounter("chart.annotation.axis.time.cache.hit");
      if (series.length > 0) {
        this.lastTimeOffsetX = offsetX;
        this.lastTimeColWidth = colWidth;
        this.hasLastTimeViewport = true;
        this.timeViewportMoveStreak = 0;
      }
      if (this.timeEntry.hasBitmap && this.timeCanvas) {
        blitOffscreenCanvas(ctx, this.timeCanvas, this.timeEntry.devX, this.timeEntry.devY);
      }
      return;
    }

    const offscreen = this.ensureTimeCanvas(env.doc, bounds.devW, bounds.devH);
    const offCtx = getScratch2dContext(offscreen);
    if (!offscreen || !offCtx || typeof offCtx.setTransform !== "function") {
      this.timeEntry = null;
      this.hasLastTimeViewport = false;
      this.timeViewportMoveStreak = 0;
      drawTimeAxis(ctx, view, series, undefined, timeMarkers);
      return;
    }

    incrementPerformanceCounter("chart.annotation.axis.time.cache.miss");
    offCtx.save();
    offCtx.setTransform(1, 0, 0, 1, 0, 0);
    offCtx.clearRect(0, 0, bounds.devW, bounds.devH);
    offCtx.setTransform(env.tx.a, 0, 0, env.tx.d, env.tx.e - bounds.devX, env.tx.f - bounds.devY);
    drawTimeAxis(offCtx as CanvasRenderingContext2D, view, series, undefined, timeMarkers);
    offCtx.restore();

    const entry: TimeAxisCacheEntry = {
      key,
      series,
      devX: bounds.devX,
      devY: bounds.devY,
      hasBitmap: true,
    };
    this.timeEntry = entry;
    if (series.length > 0) {
      this.lastTimeOffsetX = offsetX;
      this.lastTimeColWidth = colWidth;
      this.hasLastTimeViewport = true;
      this.timeViewportMoveStreak = nextMoveStreak;
    }
    blitOffscreenCanvas(ctx, offscreen, entry.devX, entry.devY);
  }

  invalidate(): void {
    this.priceEntry = null;
    this.timeEntry = null;
    this.hasLastTimeViewport = false;
    this.lastTimeOffsetX = Number.NaN;
    this.lastTimeColWidth = Number.NaN;
    this.timeViewportMoveStreak = 0;
    this.hasLastPriceViewport = false;
    this.lastPriceTop = Number.NaN;
    this.lastPricePerPx = Number.NaN;
    this.priceMoveStreak = 0;
    this.lastPriceMoveAt = Number.NEGATIVE_INFINITY;
  }

  dispose(): void {
    this.invalidate();
    releaseCanvas(this.priceCanvas);
    releaseCanvas(this.timeCanvas);
    this.priceCanvas = null;
    this.timeCanvas = null;
  }

  private ensurePriceCanvas(doc: Document | null, width: number, height: number): CanvasTarget | null {
    if (!this.priceCanvas) {
      this.priceCanvas = createScratchCanvas(width, height, doc);
    }
    if (!this.priceCanvas) return null;
    if (this.priceCanvas.width !== width) this.priceCanvas.width = width;
    if (this.priceCanvas.height !== height) this.priceCanvas.height = height;
    return this.priceCanvas;
  }

  private ensureTimeCanvas(doc: Document | null, width: number, height: number): CanvasTarget | null {
    if (!this.timeCanvas) {
      this.timeCanvas = createScratchCanvas(width, height, doc);
    }
    if (!this.timeCanvas) return null;
    if (this.timeCanvas.width !== width) this.timeCanvas.width = width;
    if (this.timeCanvas.height !== height) this.timeCanvas.height = height;
    return this.timeCanvas;
  }
}

function resolveOffscreenEnvironment(
  ctx: CanvasRenderingContext2D,
  view: View,
): { doc: Document | null; canvasW: number; canvasH: number; tx: AxisTransform } | null {
  const canvasW = ctx.canvas?.width ?? 0;
  const canvasH = ctx.canvas?.height ?? 0;
  const doc = getCanvasOwnerDocument(ctx.canvas);
  const canCreateScratch = Boolean(
    (doc && typeof doc.createElement === "function") || typeof OffscreenCanvas === "function",
  );
  if (
    !(canvasW > 0) ||
    !(canvasH > 0) ||
    !canCreateScratch ||
    typeof ctx.drawImage !== "function" ||
    typeof ctx.setTransform !== "function"
  ) {
    return null;
  }

  const rawTx = typeof ctx.getTransform === "function" ? ctx.getTransform() : null;
  if (
    rawTx &&
    Number.isFinite(rawTx.a) &&
    Number.isFinite(rawTx.b) &&
    Number.isFinite(rawTx.c) &&
    Number.isFinite(rawTx.d) &&
    Number.isFinite(rawTx.e) &&
    Number.isFinite(rawTx.f)
  ) {
    if (rawTx.b !== 0 || rawTx.c !== 0 || rawTx.a <= 0 || rawTx.d <= 0) return null;
    return {
      doc,
      canvasW,
      canvasH,
      tx: { a: rawTx.a, d: rawTx.d, e: rawTx.e, f: rawTx.f },
    };
  }

  const dpr = view.pixelRatio !== null && view.pixelRatio !== undefined && view.pixelRatio > 0 ? view.pixelRatio : 1;
  return {
    doc,
    canvasW,
    canvasH,
    tx: { a: dpr, d: dpr, e: 0, f: 0 },
  };
}

function computeDeviceBounds(
  cssLeft: number,
  cssTop: number,
  cssRight: number,
  cssBottom: number,
  canvasW: number,
  canvasH: number,
  tx: AxisTransform,
  padLeftDev: number,
  padTopDev: number,
): DeviceBounds {
  const devX = Math.max(0, Math.floor(cssLeft * tx.a + tx.e) - padLeftDev);
  const devY = Math.max(0, Math.floor(cssTop * tx.d + tx.f) - padTopDev);
  const maxX = Math.min(canvasW, Math.ceil(cssRight * tx.a + tx.e));
  const maxY = Math.min(canvasH, Math.ceil(cssBottom * tx.d + tx.f));
  return {
    devX,
    devY,
    devW: Math.max(0, maxX - devX),
    devH: Math.max(0, maxY - devY),
  };
}

function buildPriceAxisKey(
  view: View,
  series: FootprintSeries,
  keepOut: readonly PriceAxisKeepOut[],
  displayOptions: ResolvedChartDisplayOptions,
  canvasW: number,
  canvasH: number,
  tx: AxisTransform,
): string {
  const dec = series.config.pricePrecision ?? priceDecimals(series.config.priceStep);
  const scaleState = view.priceScaleState;
  const logAnchor = scaleState.mode === PriceScaleMode.Logarithmic ? view.fromScale(view.priceTop) : 0;
  const keepOutKey = keepOut.length === 0 ? "" : keepOut.map((z) => `${z.y}:${z.h}`).join(",");
  return [
    canvasW,
    canvasH,
    tx.a,
    tx.d,
    tx.e,
    tx.f,
    view.pixelRatio ?? "",
    view.area.left,
    view.area.top,
    view.area.width,
    view.area.height,
    view.priceAxisW,
    view.subPanesH,
    view.chartLayoutOptions.timeAxisHeight,
    view.chartLayoutOptions.density,
    view.priceTop,
    view.pricePerPx,
    scaleState.mode,
    scaleState.tickMarkDensity,
    logAnchor,
    series.config.priceStep,
    dec,
    displayOptions.numberLocale,
    keepOutKey,
    uiColor.bgApp,
    uiColor.separator,
    axisMajorLabelColor,
  ].join("|");
}

function buildTimeAxisKey(
  view: View,
  series: FootprintSeries,
  timeMarkers: readonly TimeMarker[],
  canvasW: number,
  canvasH: number,
  tx: AxisTransform,
): string {
  const lastIdx = series.length - 1;
  const firstStart = series.length > 0 ? (series.at(0)?.startTime ?? "") : "";
  const lastStart = lastIdx >= 0 ? (series.at(lastIdx)?.startTime ?? "") : "";
  const structureRevision = (series as { structureRevision?: number }).structureRevision ?? "";
  const timeOpts = view.timeScaleOptions;
  const timeMarkersKey = timeMarkers.length === 0
    ? ""
    : timeMarkers.map((m) => `${m.time}:${m.text}:${m.color}:${m.priority}`).join(",");
  return [
    canvasW,
    canvasH,
    tx.a,
    tx.d,
    tx.e,
    tx.f,
    view.pixelRatio ?? "",
    view.area.left,
    view.area.top,
    view.area.width,
    view.area.height,
    view.priceAxisW,
    view.subPanesH,
    view.chartLayoutOptions.timeAxisHeight,
    view.chartLayoutOptions.density,
    view.colWidth,
    view.offsetX,
    timeOpts.visibleRangeEdgePaddingBars,
    timeOpts.tickMarkMaxCharacterLength,
    timeOpts.tickMarkFontSize,
    timeOpts.tickMarkMaxLabelWidth ?? "",
    timeOpts.uniformDistribution ? 1 : 0,
    timeOpts.ignoreWhitespaceIndices ? 1 : 0,
    structureRevision,
    series.length,
    series.config.intervalMs,
    firstStart,
    lastStart,
    safeLocaleAndTimezoneKey(),
    timeMarkersKey,
    uiColor.bgApp,
    uiColor.separator,
    uiColor.textSecondary,
    axisMajorTickColor,
    axisMajorLabelColor,
  ].join("|");
}

function safeLocaleAndTimezoneKey(): string {
  try {
    const loc = chartLocale();
    return `${loc.locale()}|${loc.timeZone()}`;
  } catch {
    return "unconfigured";
  }
}

function blitOffscreenCanvas(
  ctx: CanvasRenderingContext2D,
  offscreen: CanvasTarget,
  devX: number,
  devY: number,
): void {
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(offscreen, devX, devY);
  ctx.restore();
}

function strokeSubPaneSeparator(ctx: CanvasRenderingContext2D, entry: PriceAxisCacheEntry): void {
  if (!(entry.subPaneSeparatorBottom > entry.subPaneSeparatorTop)) return;
  ctx.strokeStyle = uiColor.separator;
  ctx.beginPath();
  ctx.moveTo(entry.axisX + 0.5, entry.subPaneSeparatorTop);
  ctx.lineTo(entry.axisX + 0.5, entry.subPaneSeparatorBottom);
  ctx.stroke();
}

function releaseCanvas(canvas: HTMLCanvasElement | OffscreenCanvas | null): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}
