// The visible cells as WebGL2 instances: counted first, then built inside the reserved budget.
import type { View } from "../../core/engine/view.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import {
  resolveOrderbookHeatmapOpacity,
  type OrderbookHeatmapSettings,
} from "../../core/orderbookHeatmap/settings.js";
import { type HeatmapPaletteSpec } from "../../core/orderbookHeatmap/heatmapPalette.js";
import { isPerformanceTelemetryEnabled, recordPerformanceDuration } from "../../core/performanceTelemetry.js";
import type { OrderbookHeatmapBar, OrderbookHeatmapCell } from "./heatmapContracts.js";
import {
  getHeatmapThresholdSparseBar,
  heatmapSubBarEndForReplay,
  lastHeatmapSubBar,
  liveHeatmapSubBar,
  visibleHeatmapCellBounds,
  type HeatmapTier,
} from "./heatmapModel.js";
import type { HeatmapGpuCellFrame, HeatmapGpuRect } from "../chart/heatmap/gpu/heatmapGpuRenderer.js";
import {
  seriesIdentityId,
  type HeatmapCellWalk,
  type HeatmapFramePreamble,
  type HeatmapShownRange,
} from "./heatmapFrame.js";
import { HeatmapRunColumns } from "./heatmapRunColumns.js";
import type { HeatmapAutoScale } from "./heatmapAutoScale.js";
import type { HeatmapGpuMotion, HeatmapGpuMotionWindow } from "./heatmapGpuMotion.js";


/**
 * Known CPU payload per prepared GPU cell (visible entry + main/extension
 * rect objects + their instance floats), charged against the per-chart
 * prototype budget. The GPU prepared lists are bounded BEFORE allocation:
 * larger frames stream the legacy annotation path instead of staging a
 * giant list the budgets cannot cover.
 */
const GPU_PREPARED_CELL_PAYLOAD_BYTES = 352;
const GPU_MAX_PREPARED_CELLS = Math.floor((32 * 1024 * 1024) / GPU_PREPARED_CELL_PAYLOAD_BYTES);
/**
 * Documented conservative upper bounds for the KNOWN logical payload the
 * production prepare allocates per cell, computed BEFORE any allocation:
 * - collection entry object {x, yTop, cellHeight, value, live} + array slot
 * - main rect object {x, yTop, width, height, value} + array slot
 * - extension rect object (adds sourceMainIndex) + array slot
 * - 7 Float32 instance attributes (7 * 4 bytes) per main/extension rect
 * These are logical per-component upper estimates for the objects the
 * prepare path itself creates, not physical heap or VRAM measurements.
 * Renderer-owned staging, GPU copies and retained replacement peaks stay
 * charged inside the renderer's own ledger and are never double-accounted
 * here. A main cell charges 128 + 128 + 28 = 284 bytes and an extension
 * 160 + 28 = 188 bytes, both below the legacy 352-byte per-cell charge.
 */
const PREPARED_ENTRY_PAYLOAD_BYTES = 128;
const PREPARED_MAIN_RECT_PAYLOAD_BYTES = 128;
const PREPARED_INSTANCE_PAYLOAD_BYTES = 7 * 4;

/** What the GPU cell prepare needs from its overlay. */
export interface HeatmapGpuCellsHost {
  readonly dataKey: string;
  readonly historicalBarsRevision: number;
  readonly settings: OrderbookHeatmapSettings;
  readonly bars: ReadonlyMap<number, OrderbookHeatmapBar>;
  /** Written by every prepare; the hover table reads it. */
  readonly shown: HeatmapShownRange;
  readonly autoScale: HeatmapAutoScale;
  readonly gpuMotion: HeatmapGpuMotion;
  isReplayActive(): boolean;
  getReplayTime?(): number | null;
  beginFrame(series: FootprintSeries, range: [number, number]): HeatmapFramePreamble | null;
  subBarTimesFor(series: FootprintSeries, tier: HeatmapTier): readonly number[] | undefined;
  paletteSpecFor(settingsPalette: unknown): HeatmapPaletteSpec;
  forEachVisibleCell: HeatmapCellWalk;
}

export class HeatmapGpuCells {
  lastRejectReason: "cell-cap" | "budget-exceeded" | null = null;
  private contentRevision = 0;
  stats = { fullPrepares: 0, liveTailReuses: 0, countedCells: 0, earlyCapStops: 0 };
  historyCache: {
    sig: string;
    histMain: HeatmapGpuCellFrame["main"];
    histCellCount: number;
    pixelAlignedRows: boolean;
  } | null = null;

  constructor(private readonly host: HeatmapGpuCellsHost) {}

  prepare(
    view: View,
    series: FootprintSeries,
    range: [number, number],
    reserve: ((logicalBytes: number) => { release(): void } | null) | undefined,
    motionReuse: boolean,
    runPixelRatio: number | undefined,
  ): HeatmapGpuCellFrame | null {
    this.lastRejectReason = null;
    if (!reserve) {
      const visible = this.collectVisibleCells(view, series, range, GPU_MAX_PREPARED_CELLS);
      if (!visible) return null;
      if (visible.length >= GPU_MAX_PREPARED_CELLS) {
        this.lastRejectReason = "cell-cap";
        return null;
      }
      return this.buildFrame(visible, view);
    }
    const preamble = this.host.beginFrame(series, range);
    if (!preamble) return null;
    const startedAt = isPerformanceTelemetryEnabled() ? performance.now() : null;
    try {
      // The window is the one `getPrepareCacheKey(..., motionReuse)` resolved for this frame.
      const window = motionReuse ? this.host.gpuMotion.window : null;
      if (window) {
        const prepared = this.prepareReserved(preamble, view, series, reserve, window, runPixelRatio);
        if (prepared) return prepared;
        // Too many cells or no budget for the wider window: exact prepares until the motion settles.
        this.host.gpuMotion.window = null;
        this.host.gpuMotion.disabled = true;
        this.lastRejectReason = null;
      }
      return this.prepareReserved(preamble, view, series, reserve, null, runPixelRatio);
    } finally {
      if (startedAt !== null) recordPerformanceDuration("chart.gpu.heatmap.prepare.ms", performance.now() - startedAt);
    }
  }

  /** The production (reserved) prepare after the shared frame preamble; see `prepareGpuCells`. */
  private prepareReserved(
    preamble: HeatmapFramePreamble,
    view: View,
    series: FootprintSeries,
    reserve: (logicalBytes: number) => { release(): void } | null,
    window: HeatmapGpuMotionWindow | null = null,
    runPixelRatio?: number,
  ): HeatmapGpuCellFrame | null {
    // Scale and chunk scheduling follow the visible preamble; only the
    // collected cells widen to the motion window.
    const top = window ? window.clipTop : view.area.top;
    const height = window ? window.clipHeight : view.area.height;
    const cellFirst = window ? window.first : preamble.first;
    const cellLast = window ? window.last : preamble.last;
    const step = preamble.bucketStep;
    const fixedCeiling = this.host.autoScale.fixedCeilingOf(preamble.settings);
    const replayActive = this.host.isReplayActive();
    const scalePlan = this.host.autoScale.evaluate(view, series, preamble.settings, preamble.threshold, fixedCeiling, replayActive);
    const sortedTimes = this.host.subBarTimesFor(series, preamble.tier);
    let minVisPrice = Number.NEGATIVE_INFINITY;
    let maxVisPrice = Number.POSITIVE_INFINITY;
    if (typeof view.priceOfY === "function") {
      const pTop = view.priceOfY(top);
      const pBottom = view.priceOfY(top + height);
      if (Number.isFinite(pTop) && Number.isFinite(pBottom)) {
        minVisPrice = Math.min(pTop, pBottom);
        maxVisPrice = Math.max(pTop, pBottom);
      }
    }
    let resolved: { floor: number; ceiling: number; opacity: number };
    if (scalePlan.needsScan) {
      const scanned = this.host.autoScale.scan(
        view,
        series,
        preamble,
        scalePlan,
        fixedCeiling,
        replayActive,
      );
      resolved = scanned.resolved;
    } else {
      resolved = {
        floor: scalePlan.floor,
        ceiling: scalePlan.ceiling,
        opacity: resolveOrderbookHeatmapOpacity(preamble.settings.opacity),
      };
    }

    const liveIndex = replayActive ? -1 : series.length - 1;
    const isLogScale = typeof view.isLogScale === "function" && view.isLogScale();
    const hasCustomX = Boolean((view as { hasNonLinearX?: boolean }).hasNonLinearX) || Object.hasOwn(view, "xOfIndex");
    const isLinearFast =
      !isLogScale &&
      !Object.hasOwn(view, "yOfPrice") &&
      Number.isFinite(view.priceTop) &&
      view.pricePerPx > 0;
    const canUseHistReuse =
      window === null &&
      !replayActive &&
      !isLogScale &&
      !hasCustomX &&
      !Object.hasOwn(view, "yOfPrice") &&
      liveIndex >= 0 &&
      cellLast === liveIndex &&
      cellFirst < liveIndex &&
      view.colWidth >= 1;
    const seriesStructRev = (series as { structureRevision?: number }).structureRevision ?? 0;
    const histReuseSig = canUseHistReuse
      ? `${this.host.dataKey}|${preamble.settings.unit}|${preamble.threshold}|${step}|${this.host.historicalBarsRevision}|${seriesIdentityId(series)}|${seriesStructRev}|${series.length}|${cellFirst}|${liveIndex}|${view.colWidth}|${view.offsetX}|${view.area.left}|${view.area.top}|${view.area.width}|${view.area.height}|${view.priceTop}|${view.pricePerPx}|${view.priceScaleMode}|${runPixelRatio ?? ""}`
      : "";
    const histHit = canUseHistReuse && this.historyCache !== null && this.historyCache.sig === histReuseSig
      ? this.historyCache
      : null;

    let mainCount = histHit ? histHit.histCellCount : 0;
    let histCellCount = histHit ? histHit.histCellCount : 0;
    let capped = false;
    const countStart = histHit ? liveIndex : cellFirst;
    const areaTop = view.area.top;
    const priceTop = view.priceTop;
    const pricePerPx = view.pricePerPx;
    const replayTime = replayActive ? (this.host.getReplayTime?.() ?? null) : null;
    countLoop: for (let index = countStart; index <= cellLast; index++) {
      const live = index === liveIndex;
      const barStart = series.timeOfIndex(index);
      const barEnd = replayActive
        ? heatmapSubBarEndForReplay(barStart, series.timeOfIndex(index + 1), preamble.tier, replayTime)
        : series.timeOfIndex(index + 1);
      const bar = (live ? liveHeatmapSubBar : lastHeatmapSubBar)(
        this.host.bars, barStart, barEnd, preamble.tier, sortedTimes);
      if (!bar || bar.cells.length === 0) continue;
      let cells: readonly OrderbookHeatmapCell[] = bar.cells;
      if (preamble.threshold > 0) {
        const sparse = getHeatmapThresholdSparseBar(bar, preamble.settings.unit, preamble.threshold, step);
        if (sparse.maxValue < preamble.threshold || sparse.cells.length === 0) continue;
        cells = sparse.cells;
      }
      const { start: cStart, end: cEnd } = visibleHeatmapCellBounds(cells, minVisPrice, maxVisPrice, step);
      for (let c = cStart; c < cEnd; c++) {
        const cell = cells[c];
        const priceStart = cell[0];
        if (priceStart + step < minVisPrice || priceStart > maxVisPrice) continue;
        const yTop = isLinearFast
          ? areaTop + (priceTop - (priceStart + step)) / pricePerPx
          : view.yOfPrice(priceStart + step);
        const yBottom = isLinearFast
          ? areaTop + (priceTop - priceStart) / pricePerPx
          : view.yOfPrice(priceStart);
        if (yBottom < top || yTop > top + height) continue;
        mainCount++;
        this.stats.countedCells++;
        if (!histHit && !live) {
          histCellCount++;
        }
        if (mainCount >= GPU_MAX_PREPARED_CELLS) {
          this.stats.earlyCapStops++;
          capped = true;
          break countLoop;
        }
      }
    }
    this.host.shown.floor = resolved.floor;
    this.host.shown.ceiling = resolved.ceiling;
    this.host.shown.threshold = preamble.threshold;
    this.host.shown.opacity = resolved.opacity;
    const palette = this.host.paletteSpecFor(preamble.settings.palette);
    if (mainCount === 0) {
      if (!canUseHistReuse) {
        this.historyCache = null;
      } else if (!histHit) {
        this.historyCache = {
          sig: histReuseSig,
          histMain: [],
          histCellCount: 0,
          pixelAlignedRows: false,
        };
      }
      if (histHit) {
        this.stats.liveTailReuses++;
      } else {
        this.stats.fullPrepares++;
      }
      return {
        main: [],
        extension: [],
        ceiling: resolved.ceiling,
        threshold: preamble.threshold,
        floor: resolved.floor,
        opacity: resolved.opacity,
        palette,
        dataKey: this.host.dataKey,
        contentRevision: ++this.contentRevision,
        anchorOffsetX: view.offsetX,
        panOffsetX: 0,
        anchorPriceTop: view.priceTop,
        anchorPricePerPx: view.pricePerPx,
      };
    }
    if (capped || mainCount >= GPU_MAX_PREPARED_CELLS) {
      this.historyCache = null;
      this.lastRejectReason = "cell-cap";
      return null;
    }
    const logicalBytes = mainCount * (PREPARED_ENTRY_PAYLOAD_BYTES + PREPARED_MAIN_RECT_PAYLOAD_BYTES
      + PREPARED_INSTANCE_PAYLOAD_BYTES);
    if (!Number.isSafeInteger(logicalBytes) || logicalBytes <= 0) {
      this.historyCache = null;
      this.lastRejectReason = "budget-exceeded";
      return null;
    }
    let lease = reserve(logicalBytes);
    if (!lease) {
      this.historyCache = null;
      this.lastRejectReason = "budget-exceeded";
      return null;
    }
    try {
      const mainWidth = Math.max(1, view.colWidth);
      const main: HeatmapGpuCellFrame["main"] = histHit ? histHit.histMain.slice() : [];
      let pixelRows: Map<number, number> | undefined;
      let columnX = 0;
      let columnWidth = mainWidth;
      let visited = 0;
      let histMainEnd = -1;
      let histHadPixelRows = false;
      const flushPixelRows = (): void => {
        if (!pixelRows?.size || runPixelRatio === undefined) return;
        const rows = [...pixelRows.keys()].sort((a, b) => b - a);
        let bottom = rows[0];
        let first = bottom;
        let peak = pixelRows.get(first)!;
        const emit = (): void => {
          main.push({
            x: columnX, yTop: first / runPixelRatio, width: columnWidth,
            height: (bottom - first + 1) / runPixelRatio, value: peak,
          });
        };
        for (let index = 1; index < rows.length; index++) {
          const row = rows[index];
          const value = pixelRows.get(row)!;
          if (row !== first - 1 || value !== peak) {
            emit();
            bottom = row;
            peak = value;
          }
          first = row;
        }
        emit();
        pixelRows.clear();
      };
      const pushCell = (rect: HeatmapGpuRect, bucketHeight: number): void => {
        if (runPixelRatio === undefined || bucketHeight >= 1) {
          if (pixelRows) flushPixelRows();
          main.push(rect);
          return;
        }
        // The 1 CSS px minimum makes subpixel buckets overlap as separate
        // quads, especially on a log axis. Reduce their original device-pixel
        // coverage by column before it reaches the alpha-blended run renderer.
        if (columnX !== rect.x) {
          flushPixelRows();
          columnX = rect.x;
        }
        columnWidth = rect.width;
        pixelRows ??= new Map();
        const first = Math.ceil(rect.yTop * runPixelRatio - 0.5);
        const end = Math.ceil((rect.yTop + rect.height) * runPixelRatio - 0.5);
        for (let row = first; row < end; row++) {
          pixelRows.set(row, Math.max(pixelRows.get(row) ?? 0, rect.value > 0 ? rect.value : 0));
        }
      };
      const columns = runPixelRatio !== undefined && view.colWidth < 1
        ? new HeatmapRunColumns(runPixelRatio, (cells) => {
            for (const cell of cells) pushCell(cell, cell.bucketHeight);
            flushPixelRows();
          })
        : null;
      this.host.forEachVisibleCell(view, series, preamble, GPU_MAX_PREPARED_CELLS, (x, yTop, cellHeight, value, live, bucketHeight) => {
        if (!histHit && canUseHistReuse && live && histMainEnd < 0) {
          flushPixelRows();
          histHadPixelRows = pixelRows !== undefined;
          histMainEnd = main.length;
        }
        visited++;
        if (columns) columns.add(x, yTop, cellHeight, value, bucketHeight);
        else pushCell({ x, yTop, width: mainWidth, height: cellHeight, value }, bucketHeight);
      }, countStart, cellLast, top, height);
      columns?.finish();
      flushPixelRows();
      if (!histHit && canUseHistReuse && histMainEnd < 0) {
        histHadPixelRows = pixelRows !== undefined;
        histMainEnd = main.length;
      }
      const expectedVisited = histHit ? (mainCount - histHit.histCellCount) : mainCount;
      if (visited !== expectedVisited || (columns ? main.length >= GPU_MAX_PREPARED_CELLS : main.length > mainCount)) {
        lease.release();
        this.historyCache = null;
        this.lastRejectReason = "cell-cap";
        return null;
      }
      if (main.length > mainCount) {
        // Above DPR 1 a bar covers several device pixels, so columns can outnumber the cells.
        lease.release();
        lease = reserve(logicalBytes / mainCount * main.length);
        if (!lease) {
          this.historyCache = null;
          this.lastRejectReason = "budget-exceeded";
          return null;
        }
      }
      if (histHit) {
        this.stats.liveTailReuses++;
      } else {
        this.stats.fullPrepares++;
      }
      if (!canUseHistReuse) {
        this.historyCache = null;
      } else if (!histHit) {
        this.historyCache = {
          sig: histReuseSig,
          histMain: main.slice(0, histMainEnd),
          histCellCount,
          pixelAlignedRows: histHadPixelRows,
        };
      }
      const frame = this.wrapFrame(main, view);
      if (columns) frame.pixelAlignedColumns = true;
      const anyPixelRows = (histHit ? histHit.pixelAlignedRows : false) || Boolean(pixelRows);
      if (anyPixelRows) return { ...frame, preparedLease: lease, pixelAlignedRows: true };
      frame.preparedLease = lease;
      return frame;
    } catch (error) {
      lease?.release();
      throw error;
    }
  }

  private wrapFrame(main: HeatmapGpuCellFrame["main"], view: View): HeatmapGpuCellFrame {
    return {
      main,
      extension: [],
      ceiling: this.host.shown.ceiling,
      threshold: this.host.shown.threshold,
      floor: this.host.shown.floor,
      opacity: this.host.shown.opacity,
      palette: this.host.paletteSpecFor(this.host.settings.palette),
      dataKey: this.host.dataKey,
      contentRevision: ++this.contentRevision,
      anchorOffsetX: view.offsetX,
      anchorColWidth: view.colWidth,
      panScaleX: 1,
      panOffsetX: 0,
      anchorPriceTop: view.priceTop,
      anchorPricePerPx: view.pricePerPx,
    };
  }

  /** Builds the GPU instance frame from an already collected visible list. */
  private buildFrame(
    visible: Array<{ x: number; yTop: number; cellHeight: number; value: number; live: boolean }>,
    view: View,
  ): HeatmapGpuCellFrame {
    const mainWidth = Math.max(1, view.colWidth);
    const main: HeatmapGpuCellFrame["main"] = [];
    for (const cell of visible) {
      main.push({ x: cell.x, yTop: cell.yTop, width: mainWidth, height: cell.cellHeight, value: cell.value });
    }
    return this.wrapFrame(main, view);
  }

  /** Collects the visible density cells and refreshes chunk requests/ceiling. */
  private collectVisibleCells(
    view: View,
    series: FootprintSeries,
    range: [number, number],
    cellLimit: number,
  ): Array<{ x: number; yTop: number; cellHeight: number; value: number; live: boolean }> | null {
    const frame = this.host.beginFrame(series, range);
    if (!frame) return null;
    const visible: Array<{ x: number; yTop: number; cellHeight: number; value: number; live: boolean }> = [];
    const fixedCeiling = this.host.autoScale.fixedCeilingOf(frame.settings);
    const collectRangeValues = this.host.autoScale.needsRangeValues(frame.threshold, fixedCeiling);
    this.host.autoScale.scratchValueCount = 0;
    this.host.forEachVisibleCell(view, series, frame, cellLimit, (x, yTop, cellHeight, value, live) => {
      visible.push({ x, yTop, cellHeight, value, live });
      if (collectRangeValues && value > 0) this.host.autoScale.pushScratchValue(value);
    });
    const resolved = this.host.autoScale.rangeOf(
      this.host.autoScale.scratchValues.subarray(0, this.host.autoScale.scratchValueCount),
      frame.settings,
      frame.threshold,
      fixedCeiling,
    );
    const collectedCount = this.host.autoScale.scratchValueCount;
    this.host.autoScale.scratchValueCount = 0;
    this.host.autoScale.shrinkScratch(false, collectedCount, 1024);
    this.host.shown.floor = resolved.floor;
    this.host.shown.ceiling = resolved.ceiling;
    this.host.shown.threshold = frame.threshold;
    this.host.shown.opacity = resolved.opacity;
    return visible;
  }
}
