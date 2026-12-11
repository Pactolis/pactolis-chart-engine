import type { IndicatorDefinition, IndicatorDrawContext, IndicatorSettings } from "../types.js";
import { exponentialMovingAverage } from "../../../core/analysis/calc/ta.js";
import { defaultPaneSettings, drawMultiSeries, makeSeriesPoints, numericSetting, prepareMultiSeries, simpleHeader, standardAppearanceFields, stringSetting, visibleIndexRange, type PlotSeries } from "./taShared.js";
import { uiColor, macdHistogramColorDefault } from "../../../core/ui/seriesPalette.js";
import { incrementPerformanceCounter, measurePerformance } from "../../../core/performanceTelemetry.js";
import { indicatorPriceSeriesMutation } from "../seriesMutationSummary.js";
import { createIndicatorSeriesStateStore } from "./stateRegistry.js";
import { attachWarmupMeta, maskUnwarmedPoints, warmupDrawFloor } from "../warmup.js";

/** MACD needs three slow-EMA periods to settle, then the signal EMA on top of them. */
function macdWarmupBars(fast: number, slow: number, signal: number): number {
  return Math.max(fast, slow) * 3 + signal;
}

export interface MacdSettings extends IndicatorSettings { fast: number; slow: number; signal: number; macdColor: string; signalColor: string; histogramColor: string; lineWidth: number; showLastValueLabel: boolean; showReadout: boolean; showAxisTicks: boolean; showPlotLabel: boolean; }

interface MacdIncrementalState {
  instance: object;
  seriesRevision: number;
  structureRevision: number;
  start: number;
  end: number;
  fastPeriod: number;
  slowPeriod: number;
  signalPeriod: number;
  macdColor: string;
  signalColor: string;
  histogramColor: string;
  /** First index drawn (warm-up floor, CE #541). */
  floor: number;
  fastValues: Array<number | null>;
  slowValues: Array<number | null>;
  macdValues: Array<number | null>;
  signalValues: Array<number | null>;
  histogramValues: Array<number | null>;
  plotSeries: PlotSeries[];
  prepared: ReturnType<typeof prepareMultiSeries>;
}

const macdIncrementalStates = createIndicatorSeriesStateStore<MacdIncrementalState>();

function emaTail(current: number, previous: number | null | undefined, period: number): number | null {
  if (!Number.isFinite(current) || previous === null || previous === undefined || !Number.isFinite(previous)) return null;
  const alpha = 2 / (period + 1);
  return current * alpha + previous * (1 - alpha);
}

function updateVisibleTail(plot: PlotSeries, tailIndex: number, time: number, value: number | null): void {
  const point = plot.points[plot.points.length - 1];
  if (point?.index !== tailIndex) return;
  point.time = time;
  point.value = value;
}

function rebuildMacdGeometry(
  ctx: IndicatorDrawContext<MacdSettings>,
  cached: MacdIncrementalState,
  bars: ReturnType<IndicatorDrawContext<MacdSettings>["series"]["listReadonly"]>,
  start: number,
  end: number,
): ReturnType<typeof prepareMultiSeries> {
  cached.start = start;
  cached.end = end;
  cached.plotSeries = [
    { key: "hist", label: "Hist", color: cached.histogramColor, style: "histogram", points: maskUnwarmedPoints(makeSeriesPoints(cached.histogramValues, bars, start, end), cached.floor) },
    { key: "macd", label: "MACD", color: cached.macdColor, points: maskUnwarmedPoints(makeSeriesPoints(cached.macdValues, bars, start, end), cached.floor) },
    { key: "signal", label: "Signal", color: cached.signalColor, points: maskUnwarmedPoints(makeSeriesPoints(cached.signalValues, bars, start, end), cached.floor) },
  ];
  cached.prepared = macdPrepared(ctx, cached.plotSeries, cached, start);
  return cached.prepared;
}

function macdPrepared(
  ctx: IndicatorDrawContext<MacdSettings>,
  plotSeries: PlotSeries[],
  config: Pick<MacdIncrementalState, "fastPeriod" | "slowPeriod" | "signalPeriod" | "floor">,
  start: number,
): ReturnType<typeof prepareMultiSeries> {
  return attachWarmupMeta(
    prepareMultiSeries(ctx, plotSeries, { scaleMode: "signed-zero", baseline: 0 }),
    macdWarmupBars(config.fastPeriod, config.slowPeriod, config.signalPeriod),
    config.floor,
    start,
  );
}

function prepareMacd(ctx: IndicatorDrawContext<MacdSettings>) {
  const { start, end } = visibleIndexRange(ctx);
  const bars = ctx.series.listReadonly();
  const fastPeriod = numericSetting(ctx.settings, "fast", 12, 1, 200);
  const slowPeriod = numericSetting(ctx.settings, "slow", 26, 1, 300);
  const signalPeriod = numericSetting(ctx.settings, "signal", 9, 1, 100);
  const floor = warmupDrawFloor(ctx, macdWarmupBars(fastPeriod, slowPeriod, signalPeriod));
  const macdColor = stringSetting(ctx.settings, "macdColor", uiColor.info);
  const signalColor = stringSetting(ctx.settings, "signalColor", uiColor.warn);
  const histogramColor = stringSetting(ctx.settings, "histogramColor", macdHistogramColorDefault);

  const cached = macdIncrementalStates.get(ctx.series, ctx.instance.id);
  const sameConfig = Boolean(cached)
    && cached!.instance === ctx.instance
    && cached!.floor === floor
    && cached!.fastPeriod === fastPeriod
    && cached!.slowPeriod === slowPeriod
    && cached!.signalPeriod === signalPeriod
    && cached!.macdColor === macdColor
    && cached!.signalColor === signalColor
    && cached!.histogramColor === histogramColor;
  const sameShape = Boolean(cached)
    && cached!.fastValues.length === bars.length
    && cached!.slowValues.length === bars.length
    && cached!.macdValues.length === bars.length
    && cached!.signalValues.length === bars.length
    && cached!.histogramValues.length === bars.length;

  if (sameConfig && sameShape && cached!.seriesRevision === ctx.series.revision) {
    if (cached!.start === start && cached!.end === end) return cached!.prepared;
    incrementPerformanceCounter("indicator.incremental.hit.macd");
    return rebuildMacdGeometry(ctx, cached!, bars, start, end);
  }

  const mutation = indicatorPriceSeriesMutation(ctx.series);
  const canReuse = sameConfig && sameShape;

  if (canReuse && (mutation.kind === "tail" || mutation.kind === "metadata")) {
    if (mutation.kind === "metadata") {
      cached!.seriesRevision = ctx.series.revision;
      cached!.structureRevision = ctx.series.structureRevision;
      incrementPerformanceCounter("indicator.incremental.hit.macd");
      if (cached!.start !== start || cached!.end !== end) {
        return rebuildMacdGeometry(ctx, cached!, bars, start, end);
      }
      return cached!.prepared;
    }

    const tailIndex = mutation.tailIndex;
    const tail = bars[tailIndex];
    if (tail && tailIndex > 0) {
      const fast = emaTail(tail.close, cached!.fastValues[tailIndex - 1], fastPeriod);
      const slow = emaTail(tail.close, cached!.slowValues[tailIndex - 1], slowPeriod);
      const macdValue = fast !== null && slow !== null ? fast - slow : null;
      const signal = macdValue === null ? null : emaTail(macdValue, cached!.signalValues[tailIndex - 1], signalPeriod);
      if (fast !== null && slow !== null && signal !== null) {
        return measurePerformance("indicator.prepare.incremental.macd", () => {
          const histogram = macdValue! - signal;
          cached!.fastValues[tailIndex] = fast;
          cached!.slowValues[tailIndex] = slow;
          cached!.macdValues[tailIndex] = macdValue;
          cached!.signalValues[tailIndex] = signal;
          cached!.histogramValues[tailIndex] = histogram;
          cached!.seriesRevision = ctx.series.revision;
          cached!.structureRevision = ctx.series.structureRevision;
          if (cached!.start !== start || cached!.end !== end) {
            rebuildMacdGeometry(ctx, cached!, bars, start, end);
          } else {
            const warmed = tailIndex >= cached!.floor;
            updateVisibleTail(cached!.plotSeries[0], tailIndex, tail.startTime, warmed ? histogram : null);
            updateVisibleTail(cached!.plotSeries[1], tailIndex, tail.startTime, warmed ? macdValue : null);
            updateVisibleTail(cached!.plotSeries[2], tailIndex, tail.startTime, warmed ? signal : null);
            if (tailIndex >= start && tailIndex < end) {
              cached!.prepared = macdPrepared(ctx, cached!.plotSeries, cached!, start);
            }
          }
          incrementPerformanceCounter("indicator.incremental.hit.macd");
          return cached!.prepared;
        });
      }
      incrementPerformanceCounter("indicator.incremental.fallback.macd.seed");
    } else {
      incrementPerformanceCounter("indicator.incremental.fallback.macd.seed");
    }
  } else {
    let fallbackReason: string;
    if (!cached) fallbackReason = "initial";
    else if (!sameConfig) fallbackReason = "settings";
    else if (!sameShape) fallbackReason = "shape";
    else if (mutation.kind === "structure") fallbackReason = "structure";
    else fallbackReason = `mutation-${mutation.kind}`;
    incrementPerformanceCounter(`indicator.incremental.fallback.macd.${fallbackReason}`);
  }

  return measurePerformance("indicator.prepare.full.macd", () => {
    const closes = bars.map((bar) => bar.close);
    const fastValues = exponentialMovingAverage(closes, fastPeriod);
    const slowValues = exponentialMovingAverage(closes, slowPeriod);
    const macdValues = fastValues.map((fast, index) => fast !== null && slowValues[index] !== null ? fast - slowValues[index]! : null);
    const signalValues = exponentialMovingAverage(macdValues.map((value) => value ?? NaN), signalPeriod);
    const histogramValues = macdValues.map((value, index) => value !== null && signalValues[index] !== null ? value - signalValues[index]! : null);
    const plotSeries: PlotSeries[] = [
      { key: "hist", label: "Hist", color: histogramColor, style: "histogram", points: maskUnwarmedPoints(makeSeriesPoints(histogramValues, bars, start, end), floor) },
      { key: "macd", label: "MACD", color: macdColor, points: maskUnwarmedPoints(makeSeriesPoints(macdValues, bars, start, end), floor) },
      { key: "signal", label: "Signal", color: signalColor, points: maskUnwarmedPoints(makeSeriesPoints(signalValues, bars, start, end), floor) },
    ];
    const prepared = macdPrepared(ctx, plotSeries, { fastPeriod, slowPeriod, signalPeriod, floor }, start);
    macdIncrementalStates.set(ctx.series, ctx.instance.id, {
      instance: ctx.instance,
      seriesRevision: ctx.series.revision,
      structureRevision: ctx.series.structureRevision,
      start,
      end,
      fastPeriod,
      slowPeriod,
      signalPeriod,
      macdColor,
      signalColor,
      histogramColor,
      floor,
      fastValues,
      slowValues,
      macdValues,
      signalValues,
      histogramValues,
      plotSeries,
      prepared,
    });
    incrementPerformanceCounter("indicator.incremental.full.macd");
    return prepared;
  });
}

export const macdIndicatorDefinition: IndicatorDefinition<MacdSettings> = {
  type: "macd", name: "MACD", category: "custom", defaultPane: "separate", canOverlay: false, defaultPlacement: "separate-pane", supportedPlacements: ["separate-pane"], paneHeight: 124,
  defaultSettings: () => defaultPaneSettings({ fast: 12, slow: 26, signal: 9, macdColor: uiColor.info, signalColor: uiColor.warn, histogramColor: macdHistogramColorDefault }) as MacdSettings,
  settingsSchema: { sections: [{ title: "Calculation", titleKey: "indicator.common.section.calculation", fields: [{ kind: "number", key: "fast", label: "Fast EMA", labelKey: "indicator.macd.fast", min: 1, max: 200, step: 1, requiresRecalc: true }, { kind: "number", key: "slow", label: "Slow EMA", labelKey: "indicator.macd.slow", min: 1, max: 300, step: 1, requiresRecalc: true }, { kind: "number", key: "signal", label: "Signal EMA", labelKey: "indicator.macd.signal", min: 1, max: 100, step: 1, requiresRecalc: true }] }, { title: "Style", titleKey: "indicator.common.section.style", fields: [{ kind: "color", key: "macdColor", label: "MACD Color", labelKey: "indicator.macd.macdColor" }, { kind: "color", key: "signalColor", label: "Signal Color", labelKey: "indicator.macd.signalColor" }, { kind: "color", key: "histogramColor", label: "Histogram Color", labelKey: "indicator.common.histogramColor" }, ...standardAppearanceFields()] }] },
  warmupBars: (settings) => macdWarmupBars(
    numericSetting(settings, "fast", 12, 1, 200),
    numericSetting(settings, "slow", 26, 1, 300),
    numericSetting(settings, "signal", 9, 1, 100),
  ),
  getHeaderLabel: simpleHeader("MACD"), prepareCache: "series-range", prepareData: prepareMacd, drawSubPane: drawMultiSeries,
};
