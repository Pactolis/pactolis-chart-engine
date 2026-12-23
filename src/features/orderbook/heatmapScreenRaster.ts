// The device-pixel Canvas2D raster: cached while still, shifted or patched when it can be, direct otherwise.
import type { View } from "../../core/engine/view.js";
import {
  createScratchCanvas,
  getCanvasOwnerDocument,
  getScratch2dContext,
  type Canvas2dContext,
  type CanvasTarget,
} from "../../core/gpu/canvasTarget.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import { resolveOrderbookHeatmapOpacity } from "../../core/orderbookHeatmap/settings.js";
import { heatmapPaletteKey, type HeatmapPaletteSpec } from "../../core/orderbookHeatmap/heatmapPalette.js";
import { incrementPerformanceCounter } from "../../core/performanceTelemetry.js";
import {
  HEATMAP_MIN_CEILING_RATIO,
  blendPackedRgbaOver,
  getHeatmapColorLut,
  getHeatmapPackedRgbaLut,
} from "./heatmapModel.js";
import {
  HEATMAP_CPU_RASTER_QUIET_MS,
  seriesIdentityId,
  type HeatmapCellWalk,
  type HeatmapFramePreamble,
  type HeatmapShownRange,
} from "./heatmapFrame.js";
import type { HeatmapAutoScale } from "./heatmapAutoScale.js";

/** Maximum RGBA byte footprint for a single chart's CPU heatmap offscreen raster cache (32 MiB). */
export const HEATMAP_CPU_RASTER_CHART_BUDGET_BYTES = 32 * 1024 * 1024;
/** Maximum combined RGBA byte footprint across all concurrent CPU heatmap raster caches (128 MiB). */
export const HEATMAP_CPU_RASTER_MODULE_BUDGET_BYTES = 128 * 1024 * 1024;

let moduleCpuRasterReservedBytes = 0;
/** Computes RGBA8 backing-store byte size (`width * height * 4`) for valid positive dimensions. */
export function heatmapRasterByteSize(width: number, height: number): number | null {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    return null;
  }
  const bytes = width * height * 4;
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return null;
  return bytes;
}

/** Returns total RGBA bytes currently reserved across all active CPU heatmap offscreen raster caches. */
export function getHeatmapCpuRasterModuleReservedBytes(): number {
  return moduleCpuRasterReservedBytes;
}

/** What the screen raster needs from its overlay. */
export interface HeatmapScreenRasterHost {
  readonly dataKey: string;
  readonly historicalBarsRevision: number;
  /** Written by every paint; the hover table reads it. */
  readonly shown: HeatmapShownRange;
  readonly autoScale: HeatmapAutoScale;
  readonly rasterCacheDisabledForTest: boolean;
  now(): number;
  isReplayActive(): boolean;
  paletteSpecFor(settingsPalette: unknown): HeatmapPaletteSpec;
  frameCacheKey(view: View, series: FootprintSeries, frame: HeatmapFramePreamble): string;
  forEachVisibleCell: HeatmapCellWalk;
  /** Releases this raster together with the cell raster. */
  releaseRasterCache(): void;
}

export class HeatmapScreenRaster {
  subpixelImageDataDisabledForTest = false;
  private viewportKey = "";
  private viewportChangedAt = Number.NEGATIVE_INFINITY;
  private key = "";
  canvas: CanvasTarget | null = null;
  stats = {
    imageDataPaints: 0,
    fillRectPaints: 0,
    lastPaintedCells: 0,
    lastFillRectCalls: 0,
    totalPaintedCells: 0,
    totalFillRectCalls: 0,
    cacheHits: 0,
    cacheMisses: 0,
    motionReuses: 0,
    tailPatches: 0,
  };
  reservedBytes = 0;
  private hasCells = false;
  private floor = 0;
  private ceiling = 0;
  private threshold = 0;
  private opacity = 0.85;
  private dataSig = "";
  private view: {
    offsetX: number;
    colWidth: number;
    priceTop: number;
    pricePerPx: number;
    areaLeft: number;
    areaTop: number;
    areaWidth: number;
    areaHeight: number;
    transformA: number;
    transformD: number;
    transformE: number;
    transformF: number;
  } | null = null;
  private histRightCss = 0;
  private originX = 0;
  private originY = 0;
  private blitBounds: { x: number; y: number; w: number; h: number } | null = null;
  private imageData: ImageData | null = null;
  private imageDataU32: Uint32Array | null = null;
  private subpixelColMaxVal: Float64Array | null = null;
  private subpixelColActiveYs: Int32Array | null = null;

  constructor(private readonly host: HeatmapScreenRasterHost) {}

  /** True while the viewport changed less than the quiet time ago. */
  isViewportMoving(): boolean {
    return this.host.now() - this.viewportChangedAt < HEATMAP_CPU_RASTER_QUIET_MS;
  }

  /** Releases the device-pixel screen raster only. */
  release(): void {
    this.key = "";
    this.viewportKey = "";
    this.viewportChangedAt = Number.NEGATIVE_INFINITY;
    this.hasCells = false;
    this.floor = 0;
    this.ceiling = 0;
    this.threshold = 0;
    this.opacity = 0.85;
    this.dataSig = "";
    this.view = null;
    this.histRightCss = 0;
    this.originX = 0;
    this.originY = 0;
    this.blitBounds = null;
    this.imageData = null;
    this.imageDataU32 = null;
    if (this.canvas) {
      try {
        this.canvas.width = 0;
        this.canvas.height = 0;
      } catch {
        // Ignore mock canvases with readonly dimensions on teardown.
      }
      this.canvas = null;
    }
    if (this.reservedBytes > 0) {
      moduleCpuRasterReservedBytes = Math.max(0, moduleCpuRasterReservedBytes - this.reservedBytes);
      this.reservedBytes = 0;
    }
  }

  /** Paints the frame through the device-pixel raster, or straight to the canvas when that cannot hold it. */
  draw(ctx: CanvasRenderingContext2D, view: View, series: FootprintSeries, frame: HeatmapFramePreamble): void {
    const canvasWidth = ctx.canvas?.width ?? 0;
    const canvasHeight = ctx.canvas?.height ?? 0;
    const rasterKey = `${this.host.frameCacheKey(view, series, frame)}|${canvasWidth}|${canvasHeight}`;
    const rasterDataSig = this.dataSignature(view, series, frame, canvasWidth, canvasHeight);
    const viewportKey = `${view.offsetX}|${view.colWidth}|${view.priceTop}|${view.pricePerPx}`;
    const now = this.host.now();
    if (this.viewportKey && this.viewportKey !== viewportKey) {
      this.viewportChangedAt = now;
    }
    this.viewportKey = viewportKey;
    const viewportMoving = now - this.viewportChangedAt < HEATMAP_CPU_RASTER_QUIET_MS;
    const ownerDoc = getCanvasOwnerDocument(ctx.canvas);
    const rasterEligible =
      !this.host.rasterCacheDisabledForTest &&
      canvasWidth > 0 &&
      canvasHeight > 0 &&
      (typeof ownerDoc?.createElement === "function" || typeof OffscreenCanvas === "function") &&
      typeof ctx.drawImage === "function";

    const canUseRasterCache = rasterEligible && !viewportMoving;
    if (rasterEligible && viewportMoving) {
      incrementPerformanceCounter("chart.cpu.heatmap.raster.skip");
      const transform = this.resolveCtxTransform(ctx, view);
      if (this.tryMotionReuse(ctx, view, series, frame, rasterDataSig, canvasWidth, canvasHeight, transform)) {
        return;
      }
    }
    if (!rasterEligible && (this.canvas || this.reservedBytes > 0)) {
      this.host.releaseRasterCache();
    }

    if (
      canUseRasterCache &&
      this.key === rasterKey &&
      (!this.hasCells || this.canvas)
    ) {
      this.host.shown.floor = this.floor;
      this.host.shown.ceiling = this.ceiling;
      this.host.shown.threshold = this.threshold;
      this.host.shown.opacity = this.opacity;
      if (this.hasCells) {
        this.blit(ctx);
      }
      this.stats.cacheHits++;
      incrementPerformanceCounter("chart.cpu.heatmap.raster.hit");
      return;
    }

    // Streaming CPU path: reuse frozen/settled range when available (1 pass),
    // otherwise resolve Auto P96 incrementally from cached history + live tail.
    const fixedCeiling = this.host.autoScale.fixedCeilingOf(frame.settings);
    const replayActive = this.host.isReplayActive();
    const scalePlan = this.host.autoScale.evaluate(view, series, frame.settings, frame.threshold, fixedCeiling, replayActive);
    let resolved: { floor: number; ceiling: number; opacity: number };
    let knownCellCount: number | null = null;
    if (scalePlan.needsScan) {
      const scanned = this.host.autoScale.scan(
        view,
        series,
        frame,
        scalePlan,
        fixedCeiling,
        replayActive,
      );
      resolved = scanned.resolved;
      knownCellCount = scanned.knownCellCount;
    } else {
      resolved = {
        floor: scalePlan.floor,
        ceiling: scalePlan.ceiling,
        opacity: resolveOrderbookHeatmapOpacity(frame.settings.opacity),
      };
    }
    this.host.shown.floor = resolved.floor;
    this.host.shown.ceiling = resolved.ceiling;
    this.host.shown.threshold = frame.threshold;
    this.host.shown.opacity = resolved.opacity;
    if (knownCellCount === 0) {
      this.host.releaseRasterCache();
      if (canUseRasterCache) {
        this.key = rasterKey;
        this.hasCells = false;
        this.floor = resolved.floor;
        this.ceiling = resolved.ceiling;
        this.threshold = frame.threshold;
        this.opacity = resolved.opacity;
      }
      return;
    }

    if (rasterEligible) {
      const transform = this.resolveCtxTransform(ctx, view);
      if (
        canUseRasterCache &&
        this.tryTailPatch(
          ctx,
          view,
          series,
          frame,
          rasterKey,
          rasterDataSig,
          canvasWidth,
          canvasHeight,
          transform,
          resolved,
        )
      ) {
        return;
      }
      let budgetExceeded = false;
      const offCtx = this.ensureCanvas(
        ownerDoc,
        canvasWidth,
        canvasHeight,
        true,
        () => { budgetExceeded = true; },
      );
      const canMotionImageDataReanchor =
        !viewportMoving
        || (
          offCtx !== null
          && (view.colWidth >= 1 || (view.colWidth < 0.5 && !this.subpixelImageDataDisabledForTest))
          && transform.b === 0
          && transform.c === 0
          && transform.a > 0
          && transform.d > 0
          && typeof offCtx.createImageData === "function"
          && typeof offCtx.putImageData === "function"
        );
      if (offCtx && canMotionImageDataReanchor) {
        const paintBounds = {
          minX: Number.POSITIVE_INFINITY,
          minY: Number.POSITIVE_INFINITY,
          maxX: Number.NEGATIVE_INFINITY,
          maxY: Number.NEGATIVE_INFINITY,
        };
        offCtx.save();
        offCtx.setTransform?.(1, 0, 0, 1, 0, 0);
        offCtx.clearRect(0, 0, canvasWidth, canvasHeight);
        offCtx.setTransform?.(
          transform.a,
          transform.b,
          transform.c,
          transform.d,
          transform.e,
          transform.f,
        );
        const paintedCells = this.paintCells(
          offCtx,
          view,
          series,
          frame,
          frame.first,
          frame.last,
          undefined,
          paintBounds,
          transform,
        );
        offCtx.restore();
        if (paintedCells === 0) {
          this.host.releaseRasterCache();
          if (canUseRasterCache) {
            this.key = rasterKey;
            this.hasCells = false;
            this.floor = resolved.floor;
            this.ceiling = resolved.ceiling;
            this.threshold = frame.threshold;
            this.opacity = resolved.opacity;
          }
          return;
        }
        this.originX = 0;
        this.originY = 0;
        if (
          transform.b === 0
          && transform.c === 0
          && Number.isFinite(paintBounds.minX)
          && Number.isFinite(paintBounds.maxX)
        ) {
          const bx = Math.max(0, Math.floor(paintBounds.minX * transform.a + transform.e));
          const by = Math.max(0, Math.floor(paintBounds.minY * transform.d + transform.f));
          const br = Math.min(canvasWidth, Math.ceil(paintBounds.maxX * transform.a + transform.e));
          const bb = Math.min(canvasHeight, Math.ceil(paintBounds.maxY * transform.d + transform.f));
          this.blitBounds = br > bx && bb > by ? { x: bx, y: by, w: br - bx, h: bb - by } : null;
        } else {
          this.blitBounds = null;
        }
        this.record(
          view,
          series,
          viewportMoving ? "" : rasterKey,
          rasterDataSig,
          resolved,
          frame.threshold,
          transform,
        );
        this.blit(ctx);
        if (!viewportMoving) {
          this.stats.cacheMisses++;
        }
        incrementPerformanceCounter(
          viewportMoving ? "chart.cpu.heatmap.raster.direct" : "chart.cpu.heatmap.raster.miss",
        );
        return;
      }
      if (budgetExceeded && transform.b === 0 && transform.c === 0) {
        const denseThreshold = 256;
        let denseCount = knownCellCount;
        if (denseCount === null) {
          let count = 0;
          this.host.forEachVisibleCell(view, series, frame, denseThreshold, () => {
            count++;
          });
          denseCount = count;
        }
        if (denseCount >= denseThreshold) {
          const drawWidth = Math.max(1, view.colWidth);
          const xStart = view.xOfIndex(frame.first);
          const xEnd = view.xOfIndex(frame.last) + drawWidth;
          const occLeft = Math.max(view.area.left, Math.min(xStart, xEnd));
          const occRight = Math.min(view.area.left + view.area.width, Math.max(xStart, xEnd));
          const occTop = view.area.top;
          const occBottom = view.area.top + view.area.height;
          const rx = Math.max(0, Math.floor(occLeft * transform.a + transform.e));
          const ry = Math.max(0, Math.floor(occTop * transform.d + transform.f));
          const rr = Math.min(canvasWidth, Math.ceil(occRight * transform.a + transform.e));
          const rb = Math.min(canvasHeight, Math.ceil(occBottom * transform.d + transform.f));
          const rw = rr - rx;
          const rh = rb - ry;
          if (rw > 0 && rh > 0 && (rw < canvasWidth || rh < canvasHeight)) {
            const croppedCtx = this.ensureCanvas(ownerDoc, rw, rh, true);
            if (croppedCtx) {
              croppedCtx.save();
              croppedCtx.setTransform?.(1, 0, 0, 1, 0, 0);
              croppedCtx.clearRect(0, 0, rw, rh);
              const croppedTransform = {
                a: transform.a,
                b: transform.b,
                c: transform.c,
                d: transform.d,
                e: transform.e - rx,
                f: transform.f - ry,
              };
              croppedCtx.setTransform?.(
                croppedTransform.a,
                croppedTransform.b,
                croppedTransform.c,
                croppedTransform.d,
                croppedTransform.e,
                croppedTransform.f,
              );
              const paintedCells = this.paintCells(
                croppedCtx,
                view,
                series,
                frame,
                frame.first,
                frame.last,
                undefined,
                undefined,
                croppedTransform,
              );
              croppedCtx.restore();
              if (paintedCells === 0) {
                this.host.releaseRasterCache();
                if (canUseRasterCache) {
                  this.key = rasterKey;
                  this.hasCells = false;
                  this.floor = resolved.floor;
                  this.ceiling = resolved.ceiling;
                  this.threshold = frame.threshold;
                  this.opacity = resolved.opacity;
                }
                return;
              }
              this.originX = rx;
              this.originY = ry;
              this.blitBounds = null;
              this.record(view, series, rasterKey, rasterDataSig, resolved, frame.threshold, transform);
              this.blit(ctx);
              this.stats.cacheMisses++;
              incrementPerformanceCounter("chart.cpu.heatmap.raster.miss");
              return;
            }
          }
        }
        incrementPerformanceCounter("chart.cpu.heatmap.raster.budgetFallback");
      } else if (budgetExceeded) {
        incrementPerformanceCounter("chart.cpu.heatmap.raster.budgetFallback");
      }
    }

    incrementPerformanceCounter("chart.cpu.heatmap.raster.direct");
    const paintedCells = this.paintCells(ctx, view, series, frame);
    if (paintedCells === 0) {
      this.host.releaseRasterCache();
    }
  }

  private resolveCtxTransform(ctx: CanvasRenderingContext2D, view: View): {
    a: number;
    b: number;
    c: number;
    d: number;
    e: number;
    f: number;
  } {
    const transform = typeof ctx.getTransform === "function" ? ctx.getTransform() : null;
    if (
      transform &&
      Number.isFinite(transform.a) &&
      Number.isFinite(transform.b) &&
      Number.isFinite(transform.c) &&
      Number.isFinite(transform.d) &&
      Number.isFinite(transform.e) &&
      Number.isFinite(transform.f)
    ) {
      return {
        a: transform.a,
        b: transform.b,
        c: transform.c,
        d: transform.d,
        e: transform.e,
        f: transform.f,
      };
    }
    const dpr = view.pixelRatio !== null && view.pixelRatio !== undefined && view.pixelRatio > 0
      ? view.pixelRatio
      : 1;
    return { a: dpr, b: 0, c: 0, d: dpr, e: 0, f: 0 };
  }

  private dataSignature(
    view: View,
    series: FootprintSeries,
    frame: HeatmapFramePreamble,
    canvasWidth: number,
    canvasHeight: number,
  ): string {
    const opacity = resolveOrderbookHeatmapOpacity(frame.settings.opacity);
    const scaleMode = frame.settings.scaleMode ?? "auto";
    const fixedCeiling = scaleMode === "fixed" ? (frame.settings.fixedCeiling?.[frame.settings.unit] ?? 0) : 0;
    const contrast = frame.settings.contrast ?? "medium";
    const palette = heatmapPaletteKey(this.host.paletteSpecFor(frame.settings.palette));
    const replayActive = this.host.isReplayActive();
    const priceScaleMode = view.priceScaleMode ?? 0;
    const seriesStructRev = (series as { structureRevision?: number }).structureRevision ?? 0;
    return `${this.host.dataKey}|${frame.settings.unit}|${frame.threshold}|${opacity}|${scaleMode}|${fixedCeiling}|${contrast}|${palette}|${this.host.historicalBarsRevision}|${seriesIdentityId(series)}|${seriesStructRev}|${series.length}|${replayActive}|${priceScaleMode}|${canvasWidth}|${canvasHeight}`;
  }

  private record(
    view: View,
    series: FootprintSeries,
    rasterKey: string,
    rasterDataSig: string,
    resolved: { floor: number; ceiling: number; opacity: number },
    threshold: number,
    transform: { a: number; d: number; e: number; f: number },
  ): void {
    const replayActive = this.host.isReplayActive();
    const areaRight = view.area.left + view.area.width;
    const oldLiveX = series.length > 0 ? view.xOfIndex(series.length - 1) : areaRight;
    this.key = rasterKey;
    this.hasCells = true;
    this.floor = resolved.floor;
    this.ceiling = resolved.ceiling;
    this.threshold = threshold;
    this.opacity = resolved.opacity;
    this.dataSig = rasterDataSig;
    this.histRightCss = !replayActive && series.length > 0 ? Math.min(areaRight, oldLiveX) : areaRight;
    this.view = {
      offsetX: view.offsetX,
      colWidth: view.colWidth,
      priceTop: view.priceTop,
      pricePerPx: view.pricePerPx,
      areaLeft: view.area.left,
      areaTop: view.area.top,
      areaWidth: view.area.width,
      areaHeight: view.area.height,
      transformA: transform.a,
      transformD: transform.d,
      transformE: transform.e,
      transformF: transform.f,
    };
  }

  private viewMatches(
    view: View,
    transform: { a: number; b: number; c: number; d: number; e: number; f: number },
  ): boolean {
    const cached = this.view;
    if (!cached || transform.b !== 0 || transform.c !== 0) return false;
    return (
      cached.offsetX === view.offsetX &&
      cached.colWidth === view.colWidth &&
      cached.priceTop === view.priceTop &&
      cached.pricePerPx === view.pricePerPx &&
      cached.areaLeft === view.area.left &&
      cached.areaTop === view.area.top &&
      cached.areaWidth === view.area.width &&
      cached.areaHeight === view.area.height &&
      cached.transformA === transform.a &&
      cached.transformD === transform.d &&
      cached.transformE === transform.e &&
      cached.transformF === transform.f
    );
  }

  /**
   * Reuses the cached historical raster during pan/zoom (`viewportMoving === true`).
   * Trade-offs while moving:
   * - In Auto (P96) mode, cached `floor`/`ceiling` are held until motion settles and full redraw updates them.
   * - `0.5-2x` zoom blitting (`imageSmoothingEnabled = false`) is transient until the post-quiet full rebuild runs.
   */
  private tryMotionReuse(
    ctx: CanvasRenderingContext2D,
    view: View,
    series: FootprintSeries,
    frame: HeatmapFramePreamble,
    rasterDataSig: string,
    canvasWidth: number,
    canvasHeight: number,
    transform: { a: number; b: number; c: number; d: number; e: number; f: number },
  ): boolean {
    const cachedView = this.view;
    const isLog = typeof view.isLogScale === "function" && view.isLogScale();
    const hasCroppedOrigin = this.originX !== 0 || this.originY !== 0;
    if (
      !this.canvas ||
      !this.hasCells ||
      isLog ||
      this.dataSig !== rasterDataSig ||
      !cachedView ||
      transform.b !== 0 ||
      transform.c !== 0 ||
      !(transform.a > 0 && transform.d > 0) ||
      !(cachedView.colWidth > 0 && view.colWidth > 0) ||
      !(cachedView.pricePerPx > 0 && view.pricePerPx > 0) ||
      (!hasCroppedOrigin && (
        this.canvas.width !== canvasWidth ||
        this.canvas.height !== canvasHeight
      )) ||
      cachedView.transformA !== transform.a ||
      cachedView.transformD !== transform.d ||
      cachedView.transformE !== transform.e ||
      cachedView.transformF !== transform.f
    ) {
      return false;
    }

    const scaleX = view.colWidth / cachedView.colWidth;
    const scaleY = cachedView.pricePerPx / view.pricePerPx;
    if (
      !Number.isFinite(scaleX) ||
      !Number.isFinite(scaleY) ||
      scaleX < 0.5 ||
      scaleX > 2.0 ||
      scaleY < 0.5 ||
      scaleY > 2.0
    ) {
      return false;
    }

    const { left: areaLeft, top: areaTop, width: areaWidth, height: areaHeight } = view.area;
    if (!(areaWidth > 0 && areaHeight > 0)) return false;
    const areaRight = areaLeft + areaWidth;
    const areaBottom = areaTop + areaHeight;
    const oldHistLeft = cachedView.areaLeft;
    const oldHistRight = this.histRightCss;
    if (!(oldHistRight > oldHistLeft)) return false;

    const mappedLeftCss = areaLeft + view.offsetX + ((oldHistLeft - cachedView.areaLeft - cachedView.offsetX) / cachedView.colWidth) * view.colWidth;
    const mappedRightCss = areaLeft + view.offsetX + ((oldHistRight - cachedView.areaLeft - cachedView.offsetX) / cachedView.colWidth) * view.colWidth;
    const mappedTopCss = areaTop + (view.priceTop - cachedView.priceTop) / view.pricePerPx;
    const mappedBottomCss = areaTop + (view.priceTop - (cachedView.priceTop - cachedView.areaHeight * cachedView.pricePerPx)) / view.pricePerPx;

    const rawDestLeft = Math.max(areaLeft, mappedLeftCss);
    const rawDestRight = Math.min(areaRight, mappedRightCss);
    const rawDestTop = Math.max(areaTop, mappedTopCss);
    const rawDestBottom = Math.min(areaBottom, mappedBottomCss);

    const { a, d, e, f } = transform;
    const pxLeft = Math.ceil(rawDestLeft * a + e);
    const pxRight = Math.floor(rawDestRight * a + e);
    const pxTop = Math.ceil(rawDestTop * d + f);
    const pxBottom = Math.floor(rawDestBottom * d + f);
    const pxWidth = pxRight - pxLeft;
    const pxHeight = pxBottom - pxTop;
    if (!(pxWidth > 0 && pxHeight > 0)) return false;

    const destLeft = (pxLeft - e) / a;
    const destRight = (pxRight - e) / a;
    const destTop = (pxTop - f) / d;
    const destBottom = (pxBottom - f) / d;
    const destWidth = destRight - destLeft;
    const destHeight = destBottom - destTop;
    if (destWidth < areaWidth * 0.25 || destHeight < areaHeight * 0.25) return false;

    const srcLeftCss = cachedView.areaLeft + cachedView.offsetX + (destLeft - areaLeft - view.offsetX) / scaleX;
    const srcRightCss = cachedView.areaLeft + cachedView.offsetX + (destRight - areaLeft - view.offsetX) / scaleX;
    const srcTopCss = cachedView.areaTop + (cachedView.priceTop - view.priceTop) / cachedView.pricePerPx + (destTop - areaTop) / scaleY;
    const srcBottomCss = cachedView.areaTop + (cachedView.priceTop - view.priceTop) / cachedView.pricePerPx + (destBottom - areaTop) / scaleY;

    const sxRaw = srcLeftCss * cachedView.transformA + cachedView.transformE - this.originX;
    const syRaw = srcTopCss * cachedView.transformD + cachedView.transformF - this.originY;
    const swRaw = (srcRightCss - srcLeftCss) * cachedView.transformA;
    const shRaw = (srcBottomCss - srcTopCss) * cachedView.transformD;
    if (!(swRaw > 0 && shRaw > 0)) return false;
    const cacheWidth = this.canvas.width;
    const cacheHeight = this.canvas.height;
    const sx = Math.max(0, sxRaw);
    const sy = Math.max(0, syRaw);
    const sw = Math.min(cacheWidth - sx, swRaw - (sx - sxRaw));
    const sh = Math.min(cacheHeight - sy, shRaw - (sy - syRaw));
    if (!(sw > 0 && sh > 0)) return false;

    const fixedCeiling = this.host.autoScale.fixedCeilingOf(frame.settings);
    if (
      frame.settings.scaleMode === "fixed" &&
      frame.threshold > 0 &&
      fixedCeiling !== undefined &&
      Number.isFinite(fixedCeiling) &&
      fixedCeiling > 0
    ) {
      this.host.shown.floor = frame.threshold;
      this.host.shown.ceiling = Math.max(fixedCeiling, frame.threshold * HEATMAP_MIN_CEILING_RATIO);
    } else {
      this.host.shown.floor = this.floor;
      this.host.shown.ceiling = this.ceiling;
    }
    this.host.shown.threshold = frame.threshold;
    this.host.shown.opacity = this.opacity;

    const areaMatches =
      cachedView.areaLeft === areaLeft &&
      cachedView.areaTop === areaTop &&
      cachedView.areaWidth === areaWidth &&
      cachedView.areaHeight === areaHeight;
    const rawShiftXPx = (view.offsetX - cachedView.offsetX) * a;
    const rawShiftYPx = ((view.priceTop - cachedView.priceTop) / view.pricePerPx) * d;
    const isIntegerPan =
      !hasCroppedOrigin &&
      scaleX === 1 &&
      scaleY === 1 &&
      areaMatches &&
      Math.abs(rawShiftXPx - Math.round(rawShiftXPx)) < 1e-4 &&
      Math.abs(rawShiftYPx - Math.round(rawShiftYPx)) < 1e-4;
    const offCtx = isIntegerPan ? (this.canvas.getContext?.("2d") ?? null) : null;
    const canScrollInPlace = Boolean(
      offCtx && typeof offCtx.drawImage === "function" && typeof offCtx.clearRect === "function",
    );
    if (!canScrollInPlace && view.colWidth >= 1) {
      const cacheCtx = offCtx ?? (this.canvas.getContext?.("2d") ?? null);
      if (
        cacheCtx &&
        typeof cacheCtx.createImageData === "function" &&
        typeof cacheCtx.putImageData === "function"
      ) {
        const retainedAreaRatio = (destWidth * destHeight) / Math.max(1, areaWidth * areaHeight);
        if (retainedAreaRatio < 0.72) {
          return false;
        }
      }
    }

    const drawWidth = Math.max(1, view.colWidth);
    const colPad = view.colWidth < 1 ? 1 : 0;
    const leftFirst = Math.max(frame.first, Math.floor(view.indexOfX(areaLeft - colPad)) - 1);
    let leftLast = Math.min(frame.last, Math.ceil(view.indexOfX(destLeft)));
    while (leftLast >= leftFirst && view.xOfIndex(leftLast) >= destLeft) leftLast--;

    let rightFirst = Math.max(frame.first, Math.floor(view.indexOfX(destRight - colPad)) - 1);
    while (rightFirst <= frame.last && view.xOfIndex(rightFirst) + drawWidth <= destRight) rightFirst++;
    const rightLast = frame.last;

    const topFirst = Math.max(frame.first, Math.floor(view.indexOfX(destLeft - colPad)) - 1);
    const topLast = Math.min(frame.last, Math.ceil(view.indexOfX(destRight)));

    if (canScrollInPlace && offCtx) {
      offCtx.save();
      offCtx.setTransform?.(1, 0, 0, 1, 0, 0);
      offCtx.beginPath();
      offCtx.rect(pxLeft, pxTop, pxWidth, pxHeight);
      offCtx.clip();
      offCtx.globalCompositeOperation = "copy";
      offCtx.imageSmoothingEnabled = false;
      offCtx.drawImage(this.canvas, sx, sy, sw, sh, pxLeft, pxTop, pxWidth, pxHeight);
      offCtx.restore();

      const clearDeviceStrip = (cssLeft: number, cssTop: number, cssWidth: number, cssHeight: number): void => {
        const dx = Math.floor(cssLeft * a + e);
        const dy = Math.floor(cssTop * d + f);
        const dr = Math.ceil((cssLeft + cssWidth) * a + e);
        const db = Math.ceil((cssTop + cssHeight) * d + f);
        offCtx.save();
        offCtx.setTransform?.(1, 0, 0, 1, 0, 0);
        offCtx.clearRect(dx, dy, Math.max(0, dr - dx), Math.max(0, db - dy));
        offCtx.restore();
      };

      offCtx.save();
      offCtx.setTransform?.(a, 0, 0, d, e, f);
      if (destLeft > areaLeft) {
        clearDeviceStrip(areaLeft, areaTop, destLeft - areaLeft, areaHeight);
        this.paintCells(offCtx, view, series, frame, leftFirst, leftLast, {
          left: areaLeft,
          top: areaTop,
          width: destLeft - areaLeft,
          height: areaHeight,
        }, undefined, transform);
      }
      if (destRight < areaRight) {
        clearDeviceStrip(destRight, areaTop, areaRight - destRight, areaHeight);
        this.paintCells(offCtx, view, series, frame, rightFirst, rightLast, {
          left: destRight,
          top: areaTop,
          width: areaRight - destRight,
          height: areaHeight,
        }, undefined, transform);
      }
      if (destTop > areaTop) {
        clearDeviceStrip(destLeft, areaTop, destRight - destLeft, destTop - areaTop);
        this.paintCells(offCtx, view, series, frame, topFirst, topLast, {
          left: destLeft,
          top: areaTop,
          width: destRight - destLeft,
          height: destTop - areaTop,
        }, undefined, transform);
      }
      if (destBottom < areaBottom) {
        clearDeviceStrip(destLeft, destBottom, destRight - destLeft, areaBottom - destBottom);
        this.paintCells(offCtx, view, series, frame, topFirst, topLast, {
          left: destLeft,
          top: destBottom,
          width: destRight - destLeft,
          height: areaBottom - destBottom,
        }, undefined, transform);
      }
      offCtx.restore();

      const replayActive = this.host.isReplayActive();
      const liveX = series.length > 0 ? view.xOfIndex(series.length - 1) : areaRight;
      cachedView.offsetX = view.offsetX;
      cachedView.priceTop = view.priceTop;
      this.histRightCss = !replayActive && series.length > 0 ? Math.min(areaRight, liveX) : areaRight;
      const plotPxX = Math.max(0, Math.floor(areaLeft * a + e));
      const plotPxY = Math.max(0, Math.floor(areaTop * d + f));
      const plotPxR = Math.min(canvasWidth, Math.ceil(areaRight * a + e));
      const plotPxB = Math.min(canvasHeight, Math.ceil(areaBottom * d + f));
      this.blitBounds = plotPxR > plotPxX && plotPxB > plotPxY
        ? { x: plotPxX, y: plotPxY, w: plotPxR - plotPxX, h: plotPxB - plotPxY }
        : null;
      this.blit(ctx);

      this.stats.motionReuses++;
      incrementPerformanceCounter("chart.cpu.heatmap.raster.direct");
      incrementPerformanceCounter("chart.cpu.heatmap.raster.motionReuse");
      return true;
    }

    ctx.save();
    ctx.setTransform?.(1, 0, 0, 1, 0, 0);
    ctx.beginPath();
    ctx.rect(pxLeft, pxTop, pxWidth, pxHeight);
    ctx.clip();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(this.canvas, sx, sy, sw, sh, pxLeft, pxTop, pxWidth, pxHeight);
    ctx.restore();

    const stripTransform =
      view.colWidth >= 1 &&
      a > 0 &&
      d > 0 &&
      ctx.canvas?.width === canvasWidth &&
      ctx.canvas?.height === canvasHeight &&
      typeof ctx.createImageData === "function" &&
      typeof ctx.putImageData === "function"
        ? transform
        : undefined;
    // Nudge strip rects by 1 device-pixel sub-epsilon so ImageData strips never overlap the
    // already-blitted drawImage rectangle and double-blend along 1px seam boundaries.
    const epsX = stripTransform ? 1e-9 / a : 0;
    const epsY = stripTransform ? 1e-9 / d : 0;

    if (destLeft > areaLeft) {
      this.paintCells(ctx, view, series, frame, leftFirst, leftLast, {
        left: areaLeft,
        top: areaTop,
        width: Math.max(0, destLeft - areaLeft - epsX),
        height: areaHeight,
      }, undefined, stripTransform);
    }
    if (destRight < areaRight) {
      const rightStart = destRight + epsX;
      this.paintCells(ctx, view, series, frame, rightFirst, rightLast, {
        left: rightStart,
        top: areaTop,
        width: Math.max(0, areaRight - rightStart),
        height: areaHeight,
      }, undefined, stripTransform);
    }
    if (destTop > areaTop) {
      this.paintCells(ctx, view, series, frame, topFirst, topLast, {
        left: destLeft,
        top: areaTop,
        width: destRight - destLeft,
        height: Math.max(0, destTop - areaTop - epsY),
      }, undefined, stripTransform);
    }
    if (destBottom < areaBottom) {
      const bottomStart = destBottom + epsY;
      this.paintCells(ctx, view, series, frame, topFirst, topLast, {
        left: destLeft,
        top: bottomStart,
        width: destRight - destLeft,
        height: Math.max(0, areaBottom - bottomStart),
      }, undefined, stripTransform);
    }

    this.stats.motionReuses++;
    incrementPerformanceCounter("chart.cpu.heatmap.raster.direct");
    incrementPerformanceCounter("chart.cpu.heatmap.raster.motionReuse");
    return true;
  }

  private tryTailPatch(
    ctx: CanvasRenderingContext2D,
    view: View,
    series: FootprintSeries,
    frame: HeatmapFramePreamble,
    rasterKey: string,
    rasterDataSig: string,
    canvasWidth: number,
    canvasHeight: number,
    transform: { a: number; b: number; c: number; d: number; e: number; f: number },
    resolved: { floor: number; ceiling: number; opacity: number },
  ): boolean {
    if (
      !this.canvas ||
      !this.hasCells ||
      this.originX !== 0 ||
      this.originY !== 0 ||
      this.host.isReplayActive() ||
      series.length === 0 ||
      this.dataSig !== rasterDataSig ||
      !this.viewMatches(view, transform) ||
      this.canvas.width !== canvasWidth ||
      this.canvas.height !== canvasHeight
    ) {
      return false;
    }
    if (
      Math.abs(resolved.floor - this.floor) > 1e-6 ||
      Math.abs(resolved.ceiling - this.ceiling) > 1e-6
    ) {
      return false;
    }

    const liveIndex = series.length - 1;
    const { left, top, width, height } = view.area;
    const right = left + width;
    const liveX = view.xOfIndex(liveIndex);
    if (liveX < left) return false;

    this.host.shown.floor = this.floor;
    this.host.shown.ceiling = this.ceiling;

    if (liveX < right) {
      const offCtx = this.ensureCanvas(getCanvasOwnerDocument(ctx.canvas), canvasWidth, canvasHeight);
      if (!offCtx) return false;
      const { a, d, e, f } = transform;
      const pxClearLeft = Math.max(Math.floor(left * a + e), Math.floor(liveX * a + e));
      const clearLeftCss = (pxClearLeft - e) / a;
      const clearWidthCss = right - clearLeftCss;
      if (clearWidthCss > 0) {
        const patchFirst = liveIndex > frame.first && (clearLeftCss < liveX || view.colWidth < 1)
          ? liveIndex - 1
          : liveIndex;
        offCtx.save();
        offCtx.setTransform?.(a, 0, 0, d, e, f);
        offCtx.beginPath();
        offCtx.rect(clearLeftCss, top, clearWidthCss, height);
        offCtx.clip();
        offCtx.clearRect(clearLeftCss, top, clearWidthCss, height);
        this.paintCells(offCtx, view, series, frame, patchFirst, liveIndex, {
          left: clearLeftCss,
          top,
          width: clearWidthCss,
          height,
        }, undefined, transform);
        offCtx.restore();
        const bounds = this.blitBounds;
        if (bounds) {
          // The repainted tail can reach past the cells the cache was built with.
          const x = Math.max(0, Math.min(bounds.x, pxClearLeft));
          const y = Math.max(0, Math.min(bounds.y, Math.floor(top * d + f)));
          const pxRight = Math.min(canvasWidth, Math.max(bounds.x + bounds.w, Math.ceil(right * a + e)));
          const pxBottom = Math.min(canvasHeight, Math.max(bounds.y + bounds.h, Math.ceil((top + height) * d + f)));
          this.blitBounds = { x, y, w: pxRight - x, h: pxBottom - y };
        }
      }
    }

    this.key = rasterKey;
    this.blit(ctx);
    this.stats.tailPatches++;
    incrementPerformanceCounter("chart.cpu.heatmap.raster.tailPatch");
    return true;
  }

  private ensureCanvas(
    doc: Document | null,
    width: number,
    height: number,
    suppressBudgetCounter = false,
    onBudgetExceeded?: () => void,
  ): CanvasRenderingContext2D | null {
    const requiredBytes = heatmapRasterByteSize(width, height);
    if (requiredBytes === null) {
      this.host.releaseRasterCache();
      return null;
    }
    if (requiredBytes > HEATMAP_CPU_RASTER_CHART_BUDGET_BYTES) {
      this.host.releaseRasterCache();
      if (!suppressBudgetCounter) incrementPerformanceCounter("chart.cpu.heatmap.raster.budgetFallback");
      onBudgetExceeded?.();
      return null;
    }

    const otherModuleBytes = Math.max(0, moduleCpuRasterReservedBytes - this.reservedBytes);
    if (otherModuleBytes + requiredBytes > HEATMAP_CPU_RASTER_MODULE_BUDGET_BYTES) {
      this.host.releaseRasterCache();
      if (!suppressBudgetCounter) incrementPerformanceCounter("chart.cpu.heatmap.raster.budgetFallback");
      onBudgetExceeded?.();
      return null;
    }

    const existing = this.canvas;
    if (
      existing &&
      existing.width === width &&
      existing.height === height &&
      this.reservedBytes === requiredBytes
    ) {
      const existingCtx = (getScratch2dContext(existing) as CanvasRenderingContext2D | null) ?? null;
      if (existingCtx) return existingCtx;
      this.host.releaseRasterCache();
      return null;
    }

    // Release prior reservation before resizing/creating so module byte accounting
    // stays exact and a failed resize/context acquisition never leaks bytes.
    if (this.reservedBytes > 0) {
      moduleCpuRasterReservedBytes = Math.max(0, moduleCpuRasterReservedBytes - this.reservedBytes);
      this.reservedBytes = 0;
    }
    this.key = "";
    this.hasCells = false;
    this.dataSig = "";
    this.view = null;
    this.histRightCss = 0;
    this.originX = 0;
    this.originY = 0;
    this.blitBounds = null;

    let canvas = this.canvas;
    if (!canvas) {
      try {
        canvas = createScratchCanvas(width, height, doc);
      } catch {
        return null;
      }
      if (!canvas) return null;
      this.canvas = canvas;
    }

    let offCtx: CanvasRenderingContext2D | null = null;
    try {
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      offCtx = (getScratch2dContext(canvas) as CanvasRenderingContext2D | null) ?? null;
    } catch {
      offCtx = null;
    }
    if (!offCtx) {
      this.host.releaseRasterCache();
      return null;
    }

    this.reservedBytes = requiredBytes;
    moduleCpuRasterReservedBytes += requiredBytes;
    return offCtx;
  }

  private blit(ctx: CanvasRenderingContext2D): void {
    const cache = this.canvas;
    if (!cache) return;
    ctx.save();
    ctx.setTransform?.(1, 0, 0, 1, 0, 0);
    if (this.originX !== 0 || this.originY !== 0) {
      ctx.drawImage(
        cache,
        0,
        0,
        cache.width,
        cache.height,
        this.originX,
        this.originY,
        cache.width,
        cache.height,
      );
    } else if (
      this.blitBounds
      && cache.width > 0
      && cache.height > 0
      && this.blitBounds.w * this.blitBounds.h < cache.width * cache.height * 0.85
    ) {
      const { x, y, w, h } = this.blitBounds;
      ctx.drawImage(cache, x, y, w, h, x, y, w, h);
    } else {
      ctx.drawImage(cache, 0, 0);
    }
    ctx.restore();
  }

  private paintCells(
    targetCtx: Canvas2dContext,
    view: View,
    series: FootprintSeries,
    frame: HeatmapFramePreamble,
    barFirst = frame.first,
    barLast = frame.last,
    clipRect?: { left: number; top: number; width: number; height: number },
    outBounds?: { minX: number; minY: number; maxX: number; maxY: number },
    imageDataTransform?: { a: number; b: number; c: number; d: number; e: number; f: number },
  ): number {
    const { left, top, width, height } = view.area;
    const clipLeft = clipRect ? clipRect.left : left;
    const clipTop = clipRect ? clipRect.top : top;
    const clipWidth = clipRect ? clipRect.width : width;
    const clipHeight = clipRect ? clipRect.height : height;
    if (!(clipWidth > 0 && clipHeight > 0) || barLast < barFirst) return 0;

    const palette = this.host.paletteSpecFor(frame.settings.palette);
    const floor = this.host.shown.floor;
    const ceiling = this.host.shown.ceiling;
    const colWidth = view.colWidth;
    const drawWidth = Math.max(1, colWidth);
    const hasPositiveFloor = floor > 0;
    const effectiveCeiling = hasPositiveFloor ? Math.max(ceiling, floor * HEATMAP_MIN_CEILING_RATIO) : ceiling;
    const logSpan = hasPositiveFloor ? Math.log10(effectiveCeiling / floor) : 0;
    const log10_101 = Math.log10(101);
    let lastFillStyle = "";
    let paintedCount = 0;
    let fillRectCalls = 0;

    const canvasW = targetCtx.canvas?.width ?? 0;
    const canvasH = targetCtx.canvas?.height ?? 0;
    let imgData: ImageData | null = null;
    let u32: Uint32Array | null = null;
    let ta = 1;
    let td = 1;
    let te = 0;
    let tf = 0;
    let clipPxLeft = 0;
    let clipPxTop = 0;
    let clipPxRight = 0;
    let clipPxBottom = 0;
    let dirtyW = 0;
    let dirtyH = 0;
    // Standard columns (colWidth >= 1) use per-cell ImageData rasterization; dense subpixel
    // zoom-outs (colWidth < 0.5) use column-first bucket max aggregation via ImageData;
    // moderate overlapping subpixel columns (0.5 <= colWidth < 1) fall back to fillRect to
    // preserve exact Skia 8-bit premultiplied multi-layer coverage parity.
    const useSubpixelImageData = colWidth < 0.5 && !this.subpixelImageDataDisabledForTest;
    if (
      imageDataTransform &&
      (colWidth >= 1 || useSubpixelImageData) &&
      imageDataTransform.b === 0 &&
      imageDataTransform.c === 0 &&
      imageDataTransform.a > 0 &&
      imageDataTransform.d > 0 &&
      canvasW > 0 &&
      canvasH > 0 &&
      typeof targetCtx.createImageData === "function" &&
      typeof targetCtx.putImageData === "function"
    ) {
      let cached = this.imageData;
      if (!cached || cached.width !== canvasW || cached.height !== canvasH) {
        try {
          cached = targetCtx.createImageData(canvasW, canvasH);
        } catch {
          cached = null;
        }
        if (cached && cached.data && cached.data.buffer) {
          this.imageData = cached;
          this.imageDataU32 = new Uint32Array(
            cached.data.buffer,
            cached.data.byteOffset,
            cached.data.byteLength >>> 2,
          );
        } else {
          cached = null;
        }
      }
      if (cached && this.imageDataU32) {
        ta = imageDataTransform.a;
        td = imageDataTransform.d;
        te = imageDataTransform.e;
        tf = imageDataTransform.f;
        clipPxLeft = Math.max(0, Math.floor(clipLeft * ta + te));
        clipPxTop = Math.max(0, Math.floor(clipTop * td + tf));
        clipPxRight = Math.min(canvasW, Math.ceil((clipLeft + clipWidth) * ta + te));
        clipPxBottom = Math.min(canvasH, Math.ceil((clipTop + clipHeight) * td + tf));
        dirtyW = clipPxRight - clipPxLeft;
        dirtyH = clipPxBottom - clipPxTop;
        if (dirtyW <= 0 || dirtyH <= 0) {
          return 0;
        }
        imgData = cached;
        u32 = this.imageDataU32;
        if (clipRect) {
          for (let py = clipPxTop; py < clipPxBottom; py++) {
            const rowOffset = py * canvasW;
            u32.fill(0, rowOffset + clipPxLeft, rowOffset + clipPxRight);
          }
        } else {
          u32.fill(0);
        }
      }
    }

    const packedLut = u32 ? getHeatmapPackedRgbaLut(1, this.host.shown.opacity, palette) : null;
    const mainLut = u32 ? null : getHeatmapColorLut(1, this.host.shown.opacity, palette);
    const useColumnBucket = Boolean(u32 && packedLut && useSubpixelImageData);

    let colMaxVal: Float64Array | null = null;
    let colActiveYs: Int32Array | null = null;
    let colActiveCount = 0;
    let curPx = -1;
    let curPxEnd = -1;
    if (useColumnBucket) {
      const scratch = this.ensureSubpixelScratchBuffers(canvasH);
      colMaxVal = scratch.colMaxVal;
      colActiveYs = scratch.colActiveYs;
      colMaxVal.fill(-1, clipPxTop, clipPxBottom);
    }

    const flushColumn = (): void => {
      if (colActiveCount === 0 || curPx < 0 || !u32 || !packedLut || !colMaxVal || !colActiveYs) {
        colActiveCount = 0;
        return;
      }
      const pxStart = curPx;
      const pxEnd = curPxEnd;
      let packedVal = -1;
      let srcPacked = 0;
      for (let i = 0; i < colActiveCount; i++) {
        const py = colActiveYs[i];
        const val = colMaxVal[py];
        colMaxVal[py] = -1;
        // Rows of one cell follow each other, so its color is resolved once.
        if (val !== packedVal) {
          packedVal = val;
          let k = 0;
          if (val > 0) {
            if (hasPositiveFloor) {
              if (logSpan > 0) {
                const ratio = Math.log10(val / floor) / logSpan;
                k = ratio <= 0 ? 0 : ratio >= 1 ? 1 : ratio;
              }
            } else if (ceiling > 0) {
              const ratio = Math.log10(1 + (val / ceiling) * 100) / log10_101;
              k = ratio <= 0 ? 0 : ratio >= 1 ? 1 : ratio;
            } else {
              const ratio = Math.log10(1 + val) / 8;
              k = ratio <= 0 ? 0 : ratio >= 1 ? 1 : ratio;
            }
          }
          srcPacked = packedLut[Math.round(k * 1000)];
        }
        if (srcPacked === 0) continue;
        const rowOffset = py * canvasW;
        for (let px = pxStart; px < pxEnd; px++) {
          u32[rowOffset + px] = srcPacked;
        }
      }
      colActiveCount = 0;
    };

    if (!u32) {
      targetCtx.save();
      targetCtx.beginPath();
      targetCtx.rect(clipLeft, clipTop, clipWidth, clipHeight);
      targetCtx.clip();
    }
    this.host.forEachVisibleCell(
      view,
      series,
      frame,
      null,
      (x, yTop, cellHeight, value) => {
        if (useColumnBucket && colMaxVal && colActiveYs) {
          const px0 = x * ta + te;
          const px1 = (x + drawWidth) * ta + te;
          const py0 = yTop * td + tf;
          const py1 = (yTop + cellHeight) * td + tf;
          let ix0 = Math.round(px0);
          let ix1 = Math.round(px1);
          if (ix1 <= ix0 && px1 > px0) ix1 = ix0 + 1;
          if (ix0 < clipPxLeft) ix0 = clipPxLeft;
          if (ix1 > clipPxRight) ix1 = clipPxRight;
          let iy0 = Math.round(py0);
          let iy1 = Math.round(py1);
          if (iy1 <= iy0 && py1 > py0) iy1 = iy0 + 1;
          if (iy0 < clipPxTop) iy0 = clipPxTop;
          if (iy1 > clipPxBottom) iy1 = clipPxBottom;
          if (ix1 > ix0 && iy1 > iy0) {
            if (ix0 !== curPx) {
              if (colActiveCount > 0) flushColumn();
              curPx = ix0;
              curPxEnd = ix1;
            } else if (ix1 > curPxEnd) {
              curPxEnd = ix1;
            }
            for (let py = iy0; py < iy1; py++) {
              const rowMax = colMaxVal[py];
              if (rowMax < 0) colActiveYs[colActiveCount++] = py;
              if (value > rowMax) colMaxVal[py] = value;
            }
          }
        } else {
          let k = 0;
          if (value > 0) {
            if (hasPositiveFloor) {
              if (logSpan > 0) {
                const ratio = Math.log10(value / floor) / logSpan;
                k = ratio <= 0 ? 0 : ratio >= 1 ? 1 : ratio;
              }
            } else if (ceiling > 0) {
              const ratio = Math.log10(1 + (value / ceiling) * 100) / log10_101;
              k = ratio <= 0 ? 0 : ratio >= 1 ? 1 : ratio;
            } else {
              const ratio = Math.log10(1 + value) / 8;
              k = ratio <= 0 ? 0 : ratio >= 1 ? 1 : ratio;
            }
          }
          const q = Math.round(k * 1000);
          if (u32 && packedLut) {
            const srcPacked = packedLut[q];
            if (srcPacked !== 0) {
              const px0 = x * ta + te;
              const px1 = (x + drawWidth) * ta + te;
              const py0 = yTop * td + tf;
              const py1 = (yTop + cellHeight) * td + tf;
              let ix0 = Math.round(px0);
              let ix1 = Math.round(px1);
              let iy0 = Math.round(py0);
              let iy1 = Math.round(py1);
              if (ix1 <= ix0 && px1 > px0) ix1 = ix0 + 1;
              if (iy1 <= iy0 && py1 > py0) iy1 = iy0 + 1;
              if (ix0 < clipPxLeft) ix0 = clipPxLeft;
              if (ix1 > clipPxRight) ix1 = clipPxRight;
              if (iy0 < clipPxTop) iy0 = clipPxTop;
              if (iy1 > clipPxBottom) iy1 = clipPxBottom;
              for (let py = iy0; py < iy1; py++) {
                const rowOffset = py * canvasW;
                for (let px = ix0; px < ix1; px++) {
                  const idx = rowOffset + px;
                  const dstPacked = u32[idx];
                  u32[idx] = dstPacked === 0 ? srcPacked : blendPackedRgbaOver(dstPacked, srcPacked);
                }
              }
            }
          } else if (mainLut) {
            const mainColor = mainLut[q];
            if (mainColor !== lastFillStyle) {
              targetCtx.fillStyle = mainColor;
              lastFillStyle = mainColor;
            }
            targetCtx.fillRect(x, yTop, drawWidth, cellHeight);
            fillRectCalls++;
          }
        }
        if (outBounds) {
          const cx0 = Math.max(clipLeft, x);
          const cy0 = Math.max(clipTop, yTop);
          const cx1 = Math.min(clipLeft + clipWidth, x + drawWidth);
          const cy1 = Math.min(clipTop + clipHeight, yTop + cellHeight);
          if (cx1 > cx0 && cy1 > cy0) {
            if (cx0 < outBounds.minX) outBounds.minX = cx0;
            if (cy0 < outBounds.minY) outBounds.minY = cy0;
            if (cx1 > outBounds.maxX) outBounds.maxX = cx1;
            if (cy1 > outBounds.maxY) outBounds.maxY = cy1;
          }
        }
        paintedCount++;
      },
      barFirst,
      barLast,
      clipTop,
      clipHeight,
    );
    if (useColumnBucket && colActiveCount > 0) {
      flushColumn();
    }
    this.stats.lastPaintedCells = paintedCount;
    this.stats.lastFillRectCalls = fillRectCalls;
    this.stats.totalPaintedCells += paintedCount;
    this.stats.totalFillRectCalls += fillRectCalls;
    if (paintedCount > 0) {
      incrementPerformanceCounter("chart.cpu.heatmap.density.cells", paintedCount);
    }
    if (fillRectCalls > 0) {
      incrementPerformanceCounter("chart.cpu.heatmap.density.fillRects", fillRectCalls);
    }
    if (u32 && imgData) {
      if (paintedCount > 0) {
        if (clipRect) {
          targetCtx.putImageData(imgData, 0, 0, clipPxLeft, clipPxTop, dirtyW, dirtyH);
        } else {
          targetCtx.putImageData(imgData, 0, 0);
        }
        this.stats.imageDataPaints++;
        incrementPerformanceCounter("chart.cpu.heatmap.density.imageDataPaints");
      }
    } else {
      targetCtx.restore();
      if (fillRectCalls > 0) {
        this.stats.fillRectPaints++;
      }
    }
    return paintedCount;
  }

  dispose(): void {
    this.subpixelColMaxVal = null;
    this.subpixelColActiveYs = null;
  }

  private ensureSubpixelScratchBuffers(canvasH: number): {
    colMaxVal: Float64Array;
    colActiveYs: Int32Array;
  } {
    if (!this.subpixelColMaxVal || this.subpixelColMaxVal.length < canvasH) {
      this.subpixelColMaxVal = new Float64Array(canvasH);
      this.subpixelColActiveYs = new Int32Array(canvasH);
    }
    return {
      colMaxVal: this.subpixelColMaxVal,
      colActiveYs: this.subpixelColActiveYs!,
    };
  }
}
