// The color range of the visible cells: fixed, frozen while the viewport moves, or scanned.
import type { View } from "../../core/engine/view.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import {
  resolveOrderbookHeatmapOpacity,
  type OrderbookHeatmapSettings,
} from "../../core/orderbookHeatmap/settings.js";
import {
  incrementPerformanceCounter,
  isPerformanceTelemetryEnabled,
  recordPerformanceDuration,
} from "../../core/performanceTelemetry.js";
import type { OrderbookHeatmapBar } from "./heatmapContracts.js";
import {
  HEATMAP_MIN_CEILING_RATIO,
  heatmapCellUsd,
  heatmapSubBarEndForReplay,
  heatmapValueInUnit,
  lastHeatmapSubBar,
  liveHeatmapSubBar,
  resolveHeatmapColorRange,
  resolveHeatmapColorRangeFromTwoSorted,
  visibleHeatmapCellBounds,
  type HeatmapTier,
} from "./heatmapModel.js";
import { HEATMAP_CPU_RASTER_QUIET_MS, seriesIdentityId, type HeatmapFramePreamble } from "./heatmapFrame.js";

/** What the auto scale needs from its overlay. */
export interface HeatmapAutoScaleHost {
  readonly disposed: boolean;
  readonly dataKey: string;
  readonly bars: ReadonlyMap<number, OrderbookHeatmapBar>;
  readonly barsRevision: number;
  readonly historicalBarsRevision: number;
  now(): number;
  active(): boolean;
  getReplayTime?(): number | null;
  subBarTimesFor(series: FootprintSeries, tier: HeatmapTier): readonly number[] | undefined;
  invalidate(): void;
}

export class HeatmapAutoScale {
  scratchValues = new Float64Array(1024);
  scratchValueCount = 0;
  private liveScratchValues = new Float64Array(256);
  private liveScratchValueCount = 0;
  private scratchLowFrames = 0;
  private liveScratchLowFrames = 0;
  stats = {
    frozenHits: 0,
    incrementalLiveHits: 0,
    fullSortMisses: 0,
    quickselectMisses: 0,
    fixedBypassHits: 0,
    lastCellCount: 0,
  };
  private viewportKey = "";
  private viewportChangedAt = Number.NEGATIVE_INFINITY;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  cache: { floor: number; ceiling: number; hadCells: boolean } | null = null;
  historyCache: {
    scaleInputSig: string;
    viewportKey: string;
    historicalBarsRevision: number;
    first: number;
    last: number;
    liveIndex: number;
    histSorted: Float64Array;
    histCount: number;
    histCells: number;
  } | null = null;
  private inputSig = "";
  private cachedViewportKey = "";
  private cachedBarsRevision = -1;

  constructor(private readonly host: HeatmapAutoScaleHost) {}

  private shrinkScratchBuffer(buf: Float64Array<ArrayBuffer>, used: number, minLen: number): Float64Array<ArrayBuffer> {
    if (buf.length <= 16_384 || used * 4 >= buf.length) return buf;
    let targetLen = minLen;
    while (targetLen < used * 2) targetLen *= 2;
    return targetLen < buf.length ? new Float64Array(targetLen) : buf;
  }

  shrinkScratch(live: boolean, used: number, minLen: number): void {
    const buf = live ? this.liveScratchValues : this.scratchValues;
    if (buf.length <= 16_384 || used * 4 >= buf.length) {
      if (live) this.liveScratchLowFrames = 0;
      else this.scratchLowFrames = 0;
      return;
    }
    const low = (live ? this.liveScratchLowFrames : this.scratchLowFrames) + 1;
    if (low < 60) {
      if (live) this.liveScratchLowFrames = low;
      else this.scratchLowFrames = low;
      return;
    }
    if (live) {
      this.liveScratchValues = this.shrinkScratchBuffer(this.liveScratchValues, used, minLen);
      this.liveScratchLowFrames = 0;
    } else {
      this.scratchValues = this.shrinkScratchBuffer(this.scratchValues, used, minLen);
      this.scratchLowFrames = 0;
    }
  }

  pushScratchValue(value: number): void {
    if (this.scratchValueCount === this.scratchValues.length) {
      const next = new Float64Array(this.scratchValues.length * 2);
      next.set(this.scratchValues);
      this.scratchValues = next;
    }
    this.scratchValues[this.scratchValueCount++] = value;
  }

  fixedCeilingOf(settings: OrderbookHeatmapSettings): number | undefined {
    return settings.scaleMode === "fixed" ? settings.fixedCeiling?.[settings.unit] : undefined;
  }

  needsRangeValues(threshold: number, fixedCeiling: number | undefined): boolean {
    return !(threshold > 0 && fixedCeiling !== undefined && Number.isFinite(fixedCeiling) && fixedCeiling > 0);
  }

  rangeOf(
    values: ArrayLike<number>,
    settings: OrderbookHeatmapSettings,
    threshold: number,
    fixedCeiling: number | undefined = this.fixedCeilingOf(settings),
    contrast: OrderbookHeatmapSettings["contrast"] = settings.contrast,
  ): { floor: number; ceiling: number; opacity: number } {
    const { floor, ceiling } = resolveHeatmapColorRange({
      values,
      threshold,
      scaleMode: settings.scaleMode,
      fixedCeiling,
      contrast,
      inPlace: true,
    });
    return {
      floor,
      ceiling,
      opacity: resolveOrderbookHeatmapOpacity(settings.opacity),
    };
  }

  /** Forgets the resolved scale; the next frame scans the visible values again. */
  invalidate(): void {
    this.cache = null;
    this.historyCache = null;
    this.inputSig = "";
    this.cachedViewportKey = "";
    this.cachedBarsRevision = -1;
  }

  /** Also stops the settle timer and forgets the viewport the scale was following. */
  reset(): void {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = null;
    this.viewportKey = "";
    this.viewportChangedAt = Number.NEGATIVE_INFINITY;
    this.scratchLowFrames = 0;
    this.liveScratchLowFrames = 0;
    this.invalidate();
  }

  dispose(): void {
    this.scratchValueCount = 0;
    if (this.scratchValues.length > 65_536) this.scratchValues = new Float64Array(1024);
  }

  private scheduleSettle(): void {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      if (!this.host.disposed && this.host.active()) {
        this.host.invalidate();
      }
    }, HEATMAP_CPU_RASTER_QUIET_MS);
  }

  evaluate(
    view: View,
    series: FootprintSeries,
    settings: OrderbookHeatmapSettings,
    threshold: number,
    fixedCeiling: number | undefined,
    replayActive: boolean,
  ):
    | { needsScan: false; floor: number; ceiling: number }
    | { needsScan: true; scaleInputSig: string; viewportKey: string; contrast: NonNullable<OrderbookHeatmapSettings["contrast"]> } {
    const viewportKey =
      `${view.offsetX}|${view.colWidth}|${view.priceTop}|${view.pricePerPx}|${view.area.left}|${view.area.top}|${view.area.width}|${view.area.height}`;
    const needsRange = this.needsRangeValues(threshold, fixedCeiling);
    const contrast = needsRange ? (settings.contrast ?? "medium") : "medium";
    const seriesStructRev = (series as { structureRevision?: number }).structureRevision ?? 0;
    const replayTime = replayActive ? (this.host.getReplayTime?.() ?? null) : null;
    const scaleInputSig =
      `${this.host.dataKey}|${settings.unit}|${threshold}|${settings.scaleMode ?? "auto"}|${fixedCeiling ?? ""}|${contrast}|${replayActive}|${replayTime ?? ""}|${seriesIdentityId(series)}|${seriesStructRev}`;
    const now = this.host.now();
    if (this.viewportKey !== "" && this.viewportKey !== viewportKey) {
      this.viewportChangedAt = now;
      if (needsRange) {
        this.scheduleSettle();
      }
    }
    this.viewportKey = viewportKey;

    if (!needsRange) {
      this.stats.fixedBypassHits++;
      return {
        needsScan: false,
        floor: threshold,
        ceiling: Math.max(fixedCeiling!, threshold * HEATMAP_MIN_CEILING_RATIO),
      };
    }

    const isMoving =
      this.viewportChangedAt > Number.NEGATIVE_INFINITY
      && (now - this.viewportChangedAt) < HEATMAP_CPU_RASTER_QUIET_MS;
    const canReuseFrozen =
      this.cache !== null
      && this.inputSig === scaleInputSig
      && (this.cache.hadCells || this.host.bars.size === 0)
      && (isMoving || (this.cachedViewportKey === viewportKey && this.cachedBarsRevision === this.host.barsRevision));
    if (canReuseFrozen) {
      this.stats.frozenHits++;
      return {
        needsScan: false,
        floor: this.cache!.floor,
        ceiling: this.cache!.ceiling,
      };
    }
    return {
      needsScan: true,
      scaleInputSig,
      viewportKey,
      contrast,
    };
  }

  private commit(
    scaleInputSig: string,
    viewportKey: string,
    floor: number,
    ceiling: number,
    scannedCellCount: number,
    scanMs: number | null,
    totalKnownCellCount: number = scannedCellCount,
  ): void {
    this.cache = { floor, ceiling, hadCells: totalKnownCellCount > 0 };
    this.inputSig = scaleInputSig;
    this.cachedViewportKey = viewportKey;
    this.cachedBarsRevision = this.host.barsRevision;
    incrementPerformanceCounter("chart.heatmap.scale.scan.count");
    incrementPerformanceCounter("chart.heatmap.scale.scan.cells", scannedCellCount);
    if (scanMs !== null) {
      recordPerformanceDuration("chart.heatmap.scale.scan.ms", scanMs);
    }
  }

  private pushLiveScratchValue(value: number): void {
    if (this.liveScratchValueCount === this.liveScratchValues.length) {
      const next = new Float64Array(this.liveScratchValues.length * 2);
      next.set(this.liveScratchValues);
      this.liveScratchValues = next;
    }
    this.liveScratchValues[this.liveScratchValueCount++] = value;
  }

  scan(
    view: View,
    series: FootprintSeries,
    frame: HeatmapFramePreamble,
    scalePlan: { scaleInputSig: string; viewportKey: string; contrast: NonNullable<OrderbookHeatmapSettings["contrast"]> },
    fixedCeiling: number | undefined,
    replayActive: boolean,
  ): { resolved: { floor: number; ceiling: number; opacity: number }; knownCellCount: number } {
    const scanStart = isPerformanceTelemetryEnabled() ? performance.now() : null;
    const liveIndex = replayActive ? -1 : series.length - 1;
    const step = frame.bucketStep;
    const unit = frame.settings.unit;
    const threshold = frame.threshold;
    const sortedTimes = this.host.subBarTimesFor(series, frame.tier);

    let minVisPrice = Number.NEGATIVE_INFINITY;
    let maxVisPrice = Number.POSITIVE_INFINITY;
    if (typeof view.priceOfY === "function") {
      const pTop = view.priceOfY(view.area.top);
      const pBottom = view.priceOfY(view.area.top + view.area.height);
      if (Number.isFinite(pTop) && Number.isFinite(pBottom)) {
        minVisPrice = Math.min(pTop, pBottom);
        maxVisPrice = Math.max(pTop, pBottom);
      }
    }

    const histCache = this.historyCache;
    const canIncrementalLive =
      !replayActive
      && histCache !== null
      && histCache.scaleInputSig === scalePlan.scaleInputSig
      && histCache.viewportKey === scalePlan.viewportKey
      && histCache.historicalBarsRevision === this.host.historicalBarsRevision
      && histCache.first === frame.first
      && histCache.last === frame.last
      && histCache.liveIndex === liveIndex;

    if (canIncrementalLive) {
      this.stats.incrementalLiveHits++;
      this.liveScratchValueCount = 0;
      let liveCells = 0;
      if (liveIndex >= frame.first && liveIndex <= frame.last) {
        const bar = liveHeatmapSubBar(
          this.host.bars,
          series.timeOfIndex(liveIndex),
          series.timeOfIndex(liveIndex + 1),
          frame.tier,
          sortedTimes,
        );
        if (bar && bar.cells.length > 0) {
          const { start: cStart, end: cEnd } = visibleHeatmapCellBounds(bar.cells, minVisPrice, maxVisPrice, step);
          for (let c = cStart; c < cEnd; c++) {
            const cell = bar.cells[c];
            const priceStart = cell[0];
            if (priceStart + step < minVisPrice || priceStart > maxVisPrice) continue;
            const yTop = view.yOfPrice(priceStart + step);
            const yBottom = view.yOfPrice(priceStart);
            if (yBottom < view.area.top || yTop > view.area.top + view.area.height) continue;
            const value = heatmapValueInUnit(heatmapCellUsd(cell), priceStart, step, unit);
            if (!Number.isFinite(value) || (threshold > 0 && value < threshold)) continue;
            liveCells++;
            if (value > 0) this.pushLiveScratchValue(value);
          }
        }
      }
      const liveSlice = this.liveScratchValues.subarray(0, this.liveScratchValueCount);
      liveSlice.sort();
      const rangeRes = resolveHeatmapColorRangeFromTwoSorted({
        histSorted: histCache.histSorted,
        histCount: histCache.histCount,
        liveSorted: liveSlice,
        liveCount: this.liveScratchValueCount,
        threshold,
        scaleMode: frame.settings.scaleMode,
        fixedCeiling,
        contrast: scalePlan.contrast,
      });
      this.liveScratchValueCount = 0;
      const resolved = {
        floor: rangeRes.floor,
        ceiling: rangeRes.ceiling,
        opacity: resolveOrderbookHeatmapOpacity(frame.settings.opacity),
      };
      const knownCellCount = histCache.histCells + liveCells;
      this.stats.lastCellCount = knownCellCount;
      this.commit(
        scalePlan.scaleInputSig,
        scalePlan.viewportKey,
        resolved.floor,
        resolved.ceiling,
        liveCells,
        scanStart !== null ? performance.now() - scanStart : null,
        knownCellCount,
      );
      return { resolved, knownCellCount };
    }

    this.scratchValueCount = 0;
    this.liveScratchValueCount = 0;
    let histCells = 0;
    let liveCells = 0;
    const replayTime = replayActive ? (this.host.getReplayTime?.() ?? null) : null;
    for (let index = frame.first; index <= frame.last; index++) {
      const live = index === liveIndex;
      const barStart = series.timeOfIndex(index);
      const barEnd = replayActive
        ? heatmapSubBarEndForReplay(barStart, series.timeOfIndex(index + 1), frame.tier, replayTime)
        : series.timeOfIndex(index + 1);
      const bar = (live ? liveHeatmapSubBar : lastHeatmapSubBar)(
        this.host.bars,
        barStart,
        barEnd,
        frame.tier,
        sortedTimes,
      );
      if (!bar || bar.cells.length === 0) continue;
      const { start: cStart, end: cEnd } = visibleHeatmapCellBounds(bar.cells, minVisPrice, maxVisPrice, step);
      for (let c = cStart; c < cEnd; c++) {
        const cell = bar.cells[c];
        const priceStart = cell[0];
        if (priceStart + step < minVisPrice || priceStart > maxVisPrice) continue;
        const yTop = view.yOfPrice(priceStart + step);
        const yBottom = view.yOfPrice(priceStart);
        if (yBottom < view.area.top || yTop > view.area.top + view.area.height) continue;
        const value = heatmapValueInUnit(heatmapCellUsd(cell), priceStart, step, unit);
        if (!Number.isFinite(value) || (threshold > 0 && value < threshold)) continue;
        if (live) {
          liveCells++;
          if (value > 0) this.pushLiveScratchValue(value);
        } else {
          histCells++;
          if (value > 0) this.pushScratchValue(value);
        }
      }
    }

    const histCount = this.scratchValueCount;
    const liveCount = this.liveScratchValueCount;
    let rangeRes: { floor: number; ceiling: number };
    if (!replayActive && histCount <= 250_000) {
      const histSlice = this.scratchValues.subarray(0, histCount);
      const liveSlice = this.liveScratchValues.subarray(0, liveCount);
      histSlice.sort();
      liveSlice.sort();
      this.stats.fullSortMisses++;
      this.historyCache = {
        scaleInputSig: scalePlan.scaleInputSig,
        viewportKey: scalePlan.viewportKey,
        historicalBarsRevision: this.host.historicalBarsRevision,
        first: frame.first,
        last: frame.last,
        liveIndex,
        histSorted: histSlice.slice(),
        histCount,
        histCells,
      };
      rangeRes = resolveHeatmapColorRangeFromTwoSorted({
        histSorted: histSlice,
        histCount,
        liveSorted: liveSlice,
        liveCount,
        threshold,
        scaleMode: frame.settings.scaleMode,
        fixedCeiling,
        contrast: scalePlan.contrast,
      });
    } else {
      // Uncached or replay scans do not retain a reusable sorted historical array,
      // so compute exact percentiles via O(N) in-place Quickselect instead of O(N log N) sort.
      this.historyCache = null;
      this.stats.quickselectMisses++;
      for (let i = 0; i < liveCount; i++) {
        this.pushScratchValue(this.liveScratchValues[i]);
      }
      rangeRes = resolveHeatmapColorRange({
        values: this.scratchValues.subarray(0, this.scratchValueCount),
        threshold,
        scaleMode: frame.settings.scaleMode,
        fixedCeiling,
        contrast: scalePlan.contrast,
        inPlace: true,
      });
    }
    this.stats.lastCellCount = histCells + liveCells;
    this.scratchValueCount = 0;
    this.liveScratchValueCount = 0;
    this.shrinkScratch(false, histCount, 1024);
    this.shrinkScratch(true, liveCount, 256);
    const resolved = {
      floor: rangeRes.floor,
      ceiling: rangeRes.ceiling,
      opacity: resolveOrderbookHeatmapOpacity(frame.settings.opacity),
    };
    const totalCells = histCells + liveCells;
    this.commit(
      scalePlan.scaleInputSig,
      scalePlan.viewportKey,
      resolved.floor,
      resolved.ceiling,
      totalCells,
      scanStart !== null ? performance.now() - scanStart : null,
    );
    return { resolved, knownCellCount: totalCells };
  }
}
