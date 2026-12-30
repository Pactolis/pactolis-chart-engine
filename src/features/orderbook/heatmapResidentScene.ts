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
  heatmapSubBarEndForReplay,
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
  getReplayTime?(): number | null;
  subBarTimesFor(series: FootprintSeries, tier: HeatmapTier): readonly number[] | undefined;
  paletteSpecFor(settingsPalette: unknown): HeatmapPaletteSpec;
}

/** Most changes kept apart; older ones are merged into one wider range. */
const MAX_CHANGE_LOG = 32;

/** Bars whose start time is in [from, to] changed at `revision`. */
interface HeatmapBarChange {
  readonly revision: number;
  readonly from: number;
  readonly to: number;
}

/** The first index in [0, length) that passes `test` (false, then true), or `length`. */
function firstIndex(length: number, test: (index: number) => boolean): number {
  let lo = 0;
  let hi = length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (test(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export class HeatmapResidentScene {
  /** Bumped when GPU-resident dataset must rebuild (reset, eviction, history shift, unit/threshold change). */
  private syncGeneration = 0;
  /** Bumped when only live tail bars or rollover bar update. */
  private tailSyncRevision = 0;
  private lastUnit: OrderbookHeatmapUnit | null = null;
  private coverageThreshold = Number.NaN;
  private lastReplayActive: boolean | null = null;
  private lastReplayTime: number | null = null;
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
  /**
   * What changed and when, for a consumer that keeps the unchanged bars (the
   * WebGL2 texture scene). It asks with the last revision it has seen, so a
   * frame it did not draw loses nothing. Kept in bar times: bars added in
   * front move the indices, not the times.
   */
  private changeLog: HeatmapBarChange[] = [];
  private changeRevision = 0;
  /** A consumer older than this must read every bar again. */
  private rebuildRevision = 0;
  /** Bars added in front of the series since this scene exists. */
  private prependedBars = 0;

  constructor(private readonly host: HeatmapResidentSceneHost) {}

  /** Bars from `fromTime` on changed; both consumers read them again. */
  noteTail(fromTime: number): void {
    this.gpuDirtyFromTime = Math.min(this.gpuDirtyFromTime, fromTime);
    this.cellDirtyFromTime = Math.min(this.cellDirtyFromTime, fromTime);
    this.tailSyncRevision++;
    this.logChange(fromTime, Number.POSITIVE_INFINITY);
  }

  /**
   * Stored bars from `fromTime` to `toTime` changed (a history chunk arrived).
   * A consumer that follows `frame.changes` reads only those again, the others
   * read every bar again.
   */
  noteRange(fromTime: number, toTime: number): void {
    this.bumpGeneration();
    this.logChange(fromTime, toTime);
  }

  /** Stored bars were dropped; the caller also reports the bars that replaced them. */
  noteRemoved(fromTime: number, toTime: number): void {
    this.logChange(fromTime, toTime);
  }

  /** History changed; every consumer reads every bar again. */
  noteRebuild(): void {
    this.bumpGeneration();
    this.changeLog = [];
    this.rebuildRevision = ++this.changeRevision;
  }

  private bumpGeneration(): void {
    this.syncGeneration++;
    this.gpuDirtyFromTime = Number.POSITIVE_INFINITY;
    this.cellDirtyFromTime = Number.POSITIVE_INFINITY;
  }

  private logChange(from: number, to: number): void {
    if (to === Number.POSITIVE_INFINITY && this.changeLog.length > 0) {
      const last = this.changeLog[this.changeLog.length - 1];
      if (last.to === Number.POSITIVE_INFINITY) {
        this.changeLog[this.changeLog.length - 1] = {
          revision: ++this.changeRevision,
          from: from < last.from ? from : last.from,
          to,
        };
        return;
      }
    }
    this.changeLog.push({ revision: ++this.changeRevision, from, to });
    if (this.changeLog.length <= MAX_CHANGE_LOG) return;
    const [a, b] = this.changeLog.splice(0, 2);
    this.changeLog.unshift({ revision: b.revision, from: Math.min(a.from, b.from), to: Math.max(a.to, b.to) });
  }

  /** Bar index ranges [first, last] changed after `revision`; null = read every bar again. */
  private changedBarsSince(revision: number, series: FootprintSeries): Array<readonly [number, number]> | null {
    if (revision < this.rebuildRevision) return null;
    const ranges: Array<readonly [number, number]> = [];
    const live = series.length - 1;
    if (live < 0) return ranges;
    const liveStart = series.timeOfIndex(live);
    // The live bar shows the previous bar's book until its own arrives.
    const liveReadsFrom = 2 * liveStart - series.timeOfIndex(live + 1);
    for (const change of this.changeLog) {
      if (change.revision <= revision) continue;
      // A chart bar shows the stored bars inside [its start, the next start).
      const first = firstIndex(series.length, (i) => series.timeOfIndex(i + 1) > change.from);
      const last = change.to >= liveReadsFrom
        ? live
        : firstIndex(series.length, (i) => series.timeOfIndex(i) > change.to) - 1;
      if (first <= last) ranges.push([first, last]);
      else if (last === live) ranges.push([live, live]);
    }
    return ranges;
  }

  /**
   * How many bars were added in front of an otherwise unchanged series (older
   * candles loaded), or 0. At most one new bar at the end may come with them.
   */
  private barsAddedInFront(series: FootprintSeries): number {
    const added = series.length - this.lastSeriesLength;
    if (added <= 0 || this.lastSeriesLength === 0) return 0;
    for (const front of [added, added - 1]) {
      if (front > 0
        && series.timeOfIndex(front) === this.lastSeriesStartTime
        && series.timeOfIndex(front + this.lastSeriesLength - 1) === this.lastBarTime) return front;
    }
    return 0;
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
      const replayTime = replayActive ? (this.host.getReplayTime?.() ?? null) : null;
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

      const datasetReset =
        !Number.isFinite(this.priceOrigin)
        || (!this.priceOriginFromBars && this.host.bars.size > 0)
        || this.lastSeries !== series
        || this.lastUnit !== unit
        || !Number.isFinite(this.coverageThreshold)
        || threshold < this.coverageThreshold
        || this.lastReplayActive !== replayActive
        || (replayActive && this.lastReplayTime !== replayTime);
      const addedInFront = datasetReset ? 0 : this.barsAddedInFront(series);
      const structureReset = datasetReset || (addedInFront === 0 && (
        this.lastSeriesStartTime !== seriesStartTime
        || (series.length === this.lastSeriesLength && seriesStructRev !== this.lastStructureRevision)
        || (series.length === this.lastSeriesLength + 1 && series.length >= 2 && prevLastBarTime !== this.lastBarTime)
        || series.length < this.lastSeriesLength
        || series.length > this.lastSeriesLength + 1));

      if (structureReset) {
        this.noteRebuild();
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
      } else if (addedInFront > 0) {
        // The old bars only got new indices; the price origin stays valid.
        this.prependedBars += addedInFront;
        this.noteRange(seriesStartTime, this.lastSeriesStartTime - 1);
        if (series.length > this.lastSeriesLength + addedInFront) {
          this.logChange(this.lastBarTime, Number.POSITIVE_INFINITY);
        }
        this.host.autoScale.cache = null;
        this.host.autoScale.historyCache = null;
      } else if (series.length === this.lastSeriesLength + 1) {
        this.tailSyncRevision++;
        this.logChange(this.lastBarTime, Number.POSITIVE_INFINITY);
      }

      this.lastSeries = series;
      this.lastStructureRevision = seriesStructRev;
      this.lastBarTime = series.length > 0 ? series.timeOfIndex(series.length - 1) : Number.NaN;
      this.lastUnit = unit;
      this.lastReplayActive = replayActive;
      this.lastReplayTime = replayTime;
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
        changes: {
          owner: this,
          revision: this.changeRevision,
          prependedBars: this.prependedBars,
          since: (revision: number) => this.changedBarsSince(revision, series),
        },
        visibleRange: [preamble.first, preamble.last],
        readBarCells: (barIndex: number): readonly GpuNativeHeatmapResidentCell[] => {
          if (barIndex < 0 || barIndex >= series.length) return [];
          const isLive = barIndex === liveIndex;
          const barStart = series.timeOfIndex(barIndex);
          const barEnd = replayActive
            ? heatmapSubBarEndForReplay(barStart, series.timeOfIndex(barIndex + 1), tier, replayTime)
            : series.timeOfIndex(barIndex + 1);
          const bar = (isLive ? liveHeatmapSubBar : lastHeatmapSubBar)(
            bars, barStart, barEnd, tier, sortedTimes);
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
          const barStart = series.timeOfIndex(barIndex);
          const barEnd = replayActive
            ? heatmapSubBarEndForReplay(barStart, series.timeOfIndex(barIndex + 1), tier, replayTime)
            : series.timeOfIndex(barIndex + 1);
          const bar = (isLive ? liveHeatmapSubBar : lastHeatmapSubBar)(
            bars, barStart, barEnd, tier, sortedTimes);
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
