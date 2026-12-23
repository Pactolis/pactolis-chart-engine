// The scene of all stored bars that the resident GPU paths and the Canvas2D cell raster draw from.
import type { View } from "../../core/engine/view.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import {
  resolveOrderbookHeatmapOpacity,
  type OrderbookHeatmapUnit,
} from "../../core/orderbookHeatmap/settings.js";
import { type HeatmapPaletteSpec } from "../../core/orderbookHeatmap/heatmapPalette.js";
import { isPerformanceTelemetryEnabled, recordPerformanceDuration } from "../../core/performanceTelemetry.js";
import type { OrderbookHeatmapBar } from "./heatmapContracts.js";
import {
  heatmapCellUsd,
  heatmapValueInUnit,
  lastHeatmapSubBar,
  liveHeatmapSubBar,
  type HeatmapTier,
} from "./heatmapModel.js";
import type {
  GpuNativeHeatmapResidentCell,
  GpuNativeHeatmapResidentFrame,
} from "../../core/gpu/gpuBackend.js";
import { type HeatmapFramePreamble, type HeatmapShownRange } from "./heatmapFrame.js";
import type { HeatmapAutoScale } from "./heatmapAutoScale.js";


/** What the resident scene needs from its overlay. */
export interface HeatmapResidentSceneHost {
  readonly dataKey: string;
  readonly bars: ReadonlyMap<number, OrderbookHeatmapBar>;
  /** Written by every scene; the hover table reads it. */
  readonly shown: HeatmapShownRange;
  readonly autoScale: HeatmapAutoScale;
  isReplayActive(): boolean;
  subBarTimesFor(series: FootprintSeries, tier: HeatmapTier): readonly number[] | undefined;
  paletteSpecFor(settingsPalette: unknown): HeatmapPaletteSpec;
}

export class HeatmapResidentScene {
  /** Bumped when GPU-resident dataset must rebuild (reset, eviction, history shift, unit/threshold change). */
  private syncGeneration = 0;
  /** Bumped when only live tail bars or rollover bar update. */
  private tailSyncRevision = 0;
  private lastUnit: OrderbookHeatmapUnit | null = null;
  private coverageThreshold = Number.NaN;
  private lastReplayActive: boolean | null = null;
  private lastSeries: FootprintSeries | null = null;
  private lastStructureRevision = -1;
  private lastBarTime = Number.NaN;
  private lastSeriesStartTime = Number.NaN;
  private lastSeriesLength = 0;
  private priceOrigin = Number.NaN;
  private priceOriginFromBars = false;
  private gpuDirtyFromTime = Number.POSITIVE_INFINITY;
  /** Same as gpuDirtyFromTime, read by the Canvas2D cell raster (each consumer keeps its own). */
  private cellDirtyFromTime = Number.POSITIVE_INFINITY;

  constructor(private readonly host: HeatmapResidentSceneHost) {}

  /** Bars from `fromTime` on changed; both consumers read them again. */
  noteTail(fromTime: number): void {
    this.gpuDirtyFromTime = Math.min(this.gpuDirtyFromTime, fromTime);
    this.cellDirtyFromTime = Math.min(this.cellDirtyFromTime, fromTime);
    this.tailSyncRevision++;
  }

  /** History changed; both consumers read every bar again. */
  noteRebuild(): void {
    this.syncGeneration++;
    this.gpuDirtyFromTime = Number.POSITIVE_INFINITY;
    this.cellDirtyFromTime = Number.POSITIVE_INFINITY;
  }

  /** A higher threshold after the stored bars were projected again: the cells below it are not needed. */
  raiseCoverage(threshold: number): void {
    if (Number.isFinite(this.coverageThreshold) && threshold > this.coverageThreshold) {
      this.coverageThreshold = threshold;
    }
  }

  /** Takes the price origin from the data again. */
  dropPriceOrigin(): void {
    this.priceOrigin = Number.NaN;
    this.priceOriginFromBars = false;
  }

  reset(): void {
    this.gpuDirtyFromTime = Number.POSITIVE_INFINITY;
    this.cellDirtyFromTime = Number.POSITIVE_INFINITY;
    this.coverageThreshold = Number.NaN;
    this.lastSeries = null;
    this.lastStructureRevision = -1;
    this.lastBarTime = Number.NaN;
    this.dropPriceOrigin();
  }

  /**
   * The resident scene for an already begun frame. `consumer` picks whose
   * dirty-bar marker is read and cleared: the GPU scenes and the Canvas2D cell
   * raster each keep their own, so one never eats the other's live update.
   */
  build(
    view: View,
    series: FootprintSeries,
    preamble: HeatmapFramePreamble,
    keepPresentZero: boolean,
    consumer: "gpu" | "cell",
  ): GpuNativeHeatmapResidentFrame {
    const startedAt = isPerformanceTelemetryEnabled() ? performance.now() : null;
    try {
      const unit = preamble.settings.unit;
      const step = preamble.bucketStep;
      const threshold = preamble.threshold;
      const replayActive = this.host.isReplayActive();
      const seriesStartTime = series.length > 0 ? series.timeOfIndex(0) : Number.NaN;
      const seriesStructRev = (series as { structureRevision?: number }).structureRevision ?? 0;
      const prevLastBarTime = series.length >= 2 ? series.timeOfIndex(series.length - 2) : Number.NaN;

      const findSampleBarPrice = (): number | null => {
        const candidates = [
          series.length > 0 ? this.host.bars.get(series.timeOfIndex(preamble.first)) : undefined,
          series.length > 0 ? this.host.bars.get(seriesStartTime) : undefined,
          this.host.bars.values().next().value,
        ];
        for (const bar of candidates) {
          const samplePrice = bar?.cells?.[0]?.[0];
          if (typeof samplePrice === "number" && Number.isFinite(samplePrice)) {
            return samplePrice;
          }
        }
        return null;
      };

      const structureReset =
        !Number.isFinite(this.priceOrigin)
        || (!this.priceOriginFromBars && this.host.bars.size > 0)
        || this.lastSeries !== series
        || this.lastUnit !== unit
        || !Number.isFinite(this.coverageThreshold)
        || threshold < this.coverageThreshold
        || this.lastReplayActive !== replayActive
        || this.lastSeriesStartTime !== seriesStartTime
        || (series.length === this.lastSeriesLength && seriesStructRev !== this.lastStructureRevision)
        || (series.length === this.lastSeriesLength + 1 && series.length >= 2 && prevLastBarTime !== this.lastBarTime)
        || series.length < this.lastSeriesLength
        || series.length > this.lastSeriesLength + 1;

      if (structureReset) {
        this.syncGeneration++;
        this.gpuDirtyFromTime = Number.POSITIVE_INFINITY;
        this.cellDirtyFromTime = Number.POSITIVE_INFINITY;
        this.coverageThreshold = threshold;
        const sampleOrigin = findSampleBarPrice();
        if (sampleOrigin !== null) {
          this.priceOrigin = sampleOrigin;
          this.priceOriginFromBars = true;
        } else {
          this.priceOrigin = Number.isFinite(view.priceTop) ? Math.floor(view.priceTop) : 0;
          this.priceOriginFromBars = false;
        }
        this.host.autoScale.cache = null;
        this.host.autoScale.historyCache = null;
      } else if (series.length === this.lastSeriesLength + 1) {
        this.tailSyncRevision++;
      }

      this.lastSeries = series;
      this.lastStructureRevision = seriesStructRev;
      this.lastBarTime = series.length > 0 ? series.timeOfIndex(series.length - 1) : Number.NaN;
      this.lastUnit = unit;
      this.lastReplayActive = replayActive;
      this.lastSeriesStartTime = seriesStartTime;
      this.lastSeriesLength = series.length;

      const fixedCeiling = this.host.autoScale.fixedCeilingOf(preamble.settings);
      const opacity = resolveOrderbookHeatmapOpacity(preamble.settings.opacity);
      const palette = this.host.paletteSpecFor(preamble.settings.palette);
      const scalePlan = this.host.autoScale.evaluate(view, series, preamble.settings, threshold, fixedCeiling, replayActive);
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
          opacity,
        };
      }

      this.host.shown.floor = resolved.floor;
      this.host.shown.ceiling = resolved.ceiling;
      this.host.shown.threshold = threshold;
      this.host.shown.opacity = resolved.opacity;

      let dirtyFromBarIndex: number | undefined;
      const dirtyFromTime = consumer === "gpu" ? this.gpuDirtyFromTime : this.cellDirtyFromTime;
      if (Number.isFinite(dirtyFromTime) && series.length > 0) {
        const searchStart = Math.max(0, series.length - 12);
        if (searchStart > 0 && dirtyFromTime < series.timeOfIndex(searchStart)) {
          this.syncGeneration++;
        } else {
          for (let i = searchStart; i < series.length; i++) {
            if (series.timeOfIndex(i + 1) > dirtyFromTime) {
              dirtyFromBarIndex = i;
              break;
            }
          }
        }
        if (consumer === "gpu") this.gpuDirtyFromTime = Number.POSITIVE_INFINITY;
        else this.cellDirtyFromTime = Number.POSITIVE_INFINITY;
      }

      const liveIndex = replayActive ? -1 : series.length - 1;
      const tier = preamble.tier;
      const bars = this.host.bars;
      const sortedTimes = this.host.subBarTimesFor(series, tier);
      const uploadThreshold = this.coverageThreshold;
      // The WebGPU scene drops zero cells; the texture scene keeps them as the
      // canvas path does (a present zero is drawn, an absent bucket is not).
      const skipValue = keepPresentZero
        ? (value: number): boolean => !(value >= 0 && value < Infinity) || (uploadThreshold > 0 && value < uploadThreshold)
        : (value: number): boolean => !(value > 0 && value < Infinity) || (uploadThreshold > 0 && value < uploadThreshold);
      return {
        syncGeneration: this.syncGeneration,
        tailSyncRevision: this.tailSyncRevision,
        barCount: series.length,
        priceOrigin: this.priceOrigin,
        bucketStep: step,
        liveBarIndex: liveIndex,
        dataKey: this.host.dataKey,
        view: {
          offsetX: view.offsetX,
          colWidth: view.colWidth,
          priceTop: view.priceTop,
          pricePerPx: view.pricePerPx,
        },
        floor: resolved.floor,
        ceiling: resolved.ceiling,
        threshold,
        opacity: resolved.opacity,
        palette,
        ...(dirtyFromBarIndex !== undefined ? { dirtyFromBarIndex } : {}),
        visibleRange: [preamble.first, preamble.last],
        readBarCells: (barIndex: number): readonly GpuNativeHeatmapResidentCell[] => {
          if (barIndex < 0 || barIndex >= series.length) return [];
          const isLive = barIndex === liveIndex;
          const bar = (isLive ? liveHeatmapSubBar : lastHeatmapSubBar)(
            bars, series.timeOfIndex(barIndex), series.timeOfIndex(barIndex + 1), tier, sortedTimes);
          if (!bar || bar.cells.length === 0) return [];
          const out: GpuNativeHeatmapResidentCell[] = [];
          for (const cell of bar.cells) {
            const priceStart = cell[0];
            const value = heatmapValueInUnit(heatmapCellUsd(cell), priceStart, step, unit);
            if (skipValue(value)) continue;
            out.push({ priceStart, value, liveEligible: isLive });
          }
          return out;
        },
        forEachBarCell: (
          barIndex: number,
          visit: (priceStart: number, value: number, liveEligible: boolean) => void,
        ): number => {
          if (barIndex < 0 || barIndex >= series.length) return 0;
          const isLive = barIndex === liveIndex;
          const bar = (isLive ? liveHeatmapSubBar : lastHeatmapSubBar)(
            bars, series.timeOfIndex(barIndex), series.timeOfIndex(barIndex + 1), tier, sortedTimes);
          if (!bar || bar.cells.length === 0) return 0;
          let count = 0;
          for (const cell of bar.cells) {
            const priceStart = cell[0];
            const value = heatmapValueInUnit(heatmapCellUsd(cell), priceStart, step, unit);
            if (skipValue(value)) continue;
            visit(priceStart, value, isLive);
            count++;
          }
          return count;
        },
      };
    } finally {
      if (startedAt !== null) {
        recordPerformanceDuration("chart.gpu.heatmap.residentPrepare.ms", performance.now() - startedAt);
      }
    }
  }
}
