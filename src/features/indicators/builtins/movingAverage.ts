import type { FootprintBar } from "../../../core/types.js";
import type { IndicatorDefinition, IndicatorDrawContext, IndicatorSettings } from "../types.js";
import { aggregatePeriodCandles, type AnalysisPeriod } from "../../../core/analysis/periods.js";
import { exponentialMovingAverage, simpleMovingAverage } from "../../../core/analysis/calc/ta.js";
import { drawPriceOverlayLines, makeOverlayPoints, overlayAppearanceFields, prepareOverlayData } from "./priceOverlayShared.js";
import { periodsFromText, visibleIndexRange, type PlotSeries } from "./taShared.js";
import { seriesPalette } from "../../../core/ui/seriesPalette.js";
import { incrementPerformanceCounter, measurePerformance } from "../../../core/performanceTelemetry.js";
import { indicatorPriceSeriesMutation } from "../seriesMutationSummary.js";
import { createIndicatorSeriesStateStore } from "./stateRegistry.js";
import { attachWarmupMeta, maskUnwarmedPoints, warmupDrawFloor } from "../warmup.js";
import { higherTimeframeCandlesRevision, peekHigherTimeframeCandles } from "../higherTimeframeOhlc.js";

export interface MovingAverageIndicatorSettings extends IndicatorSettings {
  lines: MaLineConfig[];
  lineWidth: number;
  showLastValueLabel: boolean;
  showPlotLabel: boolean;
  showChartLabels: boolean;
}

export interface MaLineConfig { id: string; method: "sma" | "ema"; period: number; timeframe: "chart" | "daily" | "weekly"; color: string; enabled: boolean; }

const COLORS = seriesPalette;

function normalizeLines(settings: MovingAverageIndicatorSettings): MaLineConfig[] {
  if (Array.isArray(settings.lines)) return settings.lines.filter((line) => Number.isInteger(line.period) && line.period > 0 && ["sma", "ema"].includes(line.method) && ["chart", "daily", "weekly"].includes(line.timeframe));
  const legacy = settings as unknown as Record<string, unknown>;
  const hasLegacy = ["periods", "method", "sourceTimeframe", "color1", "color2", "color3"]
    .some((key) => Object.prototype.hasOwnProperty.call(legacy, key));
  if (!hasLegacy) return [];
  const periods = periodsFromText(String(legacy.periods ?? ""), [], 8);
  const method = legacy.method === "ema" ? "ema" : "sma";
  const timeframe = ["daily", "weekly"].includes(String(legacy.sourceTimeframe)) ? String(legacy.sourceTimeframe) : "chart";
  return periods.map((period, i) => ({ id: `legacy-${i}`, method, period, timeframe: timeframe as MaLineConfig["timeframe"], color: String(legacy[`color${i + 1}`] ?? COLORS[i]), enabled: true }));
}

/** Bars one line needs before its value is trusted: SMA its period, EMA three periods. */
function lineWarmupBars(line: Pick<MaLineConfig, "method" | "period">): number {
  return line.method === "ema" ? line.period * 3 : line.period;
}

function chartLabelFor(line: MaLineConfig): string { const method = line.method === "sma" ? "MA" : "EMA"; const unit = line.timeframe === "daily" ? " Day" : line.timeframe === "weekly" ? " Week" : ""; return `${line.period}${unit} ${method}`; }

interface MovingAverageIncrementalState {
  instance: object;
  seriesRevision: number;
  structureRevision: number;
  start: number;
  end: number;
  lines: MaLineConfig[];
  values: Array<Array<number | null>>;
  /** Per line: first index drawn (warm-up floor, CE #541). */
  floors: number[];
  /** Higher-timeframe candle cache revision the HTF lines were computed from. */
  htfRevision: number;
  /** Replay clock cutoff the HTF lines were computed with, if any. */
  asOfTime?: number;
  plotSeries: PlotSeries[];
  prepared: ReturnType<typeof prepareOverlayData>;
}

const movingAverageIncrementalStates = createIndicatorSeriesStateStore<MovingAverageIncrementalState>();

function sameCalculationLines(cached: MovingAverageIncrementalState | undefined, lines: readonly MaLineConfig[]): boolean {
  return Boolean(cached)
    && cached!.lines.length === lines.length
    && lines.every((line, index) => cached!.lines[index].id === line.id
      && cached!.lines[index].method === line.method
      && cached!.lines[index].period === line.period
      && cached!.lines[index].timeframe === line.timeframe);
}

function makeMovingAveragePlotSeries(
  lines: readonly MaLineConfig[],
  values: ReadonlyArray<Array<number | null>>,
  bars: readonly FootprintBar[],
  start: number,
  end: number,
  floors: readonly number[],
): PlotSeries[] {
  return lines.map((line, index) => ({
    key: `ma-${line.id}`,
    label: `${line.method.toUpperCase()} ${line.period}${line.timeframe === "chart" ? "" : line.timeframe === "daily" ? "D" : "W"}`,
    color: line.color,
    chartLabel: chartLabelFor(line),
    points: maskUnwarmedPoints(makeOverlayPoints(values[index], bars, start, end), floors[index] ?? 0),
  }));
}

/** Per line warm-up floor: chart lines by their own bar count, HTF lines by their first value. */
function lineFloors(
  ctx: IndicatorDrawContext<MovingAverageIndicatorSettings>,
  lines: readonly MaLineConfig[],
  values: ReadonlyArray<ReadonlyArray<number | null>>,
): number[] {
  const warmupOn = ctx.chart?.indicatorWarmup === true;
  return lines.map((line, index) => {
    if (!warmupOn) return 0;
    if (line.timeframe === "chart") return warmupDrawFloor(ctx, lineWarmupBars(line));
    const first = values[index]?.findIndex((value) => value !== null && Number.isFinite(value)) ?? -1;
    return first < 0 ? (values[index]?.length ?? 0) : first;
  });
}

function withWarmupMeta(
  prepared: ReturnType<typeof prepareOverlayData>,
  lines: readonly MaLineConfig[],
  floors: readonly number[],
  start: number,
): ReturnType<typeof prepareOverlayData> {
  const floor = floors.reduce((max, value) => Math.max(max, value), 0);
  const bars = lines.reduce((max, line) => Math.max(max, line.timeframe === "chart" ? lineWarmupBars(line) : 0), 0);
  return attachWarmupMeta(prepared, bars, floor, start);
}

function rebuildMovingAverageGeometry(
  ctx: IndicatorDrawContext<MovingAverageIndicatorSettings>,
  cached: MovingAverageIncrementalState,
  bars: readonly FootprintBar[],
  start: number,
  end: number,
): ReturnType<typeof prepareOverlayData> {
  cached.start = start;
  cached.end = end;
  cached.plotSeries = makeMovingAveragePlotSeries(cached.lines, cached.values, bars, start, end, cached.floors);
  cached.prepared = withWarmupMeta(prepareOverlayData(ctx, cached.plotSeries), cached.lines, cached.floors, start);
  return cached.prepared;
}

function prepareMovingAverage(ctx: IndicatorDrawContext<MovingAverageIndicatorSettings>) {
  const { start, end } = visibleIndexRange(ctx);
  const bars = ctx.series.listReadonly();
  const lines = normalizeLines(ctx.settings).filter((line) => line.enabled);
  const incrementalEligible = lines.length > 0 && lines.every((line) => line.timeframe === "chart");
  const cached = movingAverageIncrementalStates.get(ctx.series, ctx.instance.id);
  const sameLines = sameCalculationLines(cached, lines);
  const hasHigherTimeframe = lines.some((line) => line.timeframe !== "chart");
  const warmupOn = ctx.chart?.indicatorWarmup === true;
  const htfRevision = hasHigherTimeframe ? higherTimeframeCandlesRevision() : 0;
  const asOfTime = hasHigherTimeframe && ctx.chart?.asOfTime !== undefined && Number.isFinite(ctx.chart.asOfTime)
    ? ctx.chart.asOfTime
    : undefined;
  const sameWarmup = Boolean(cached)
    && cached!.htfRevision === htfRevision
    && (!hasHigherTimeframe || cached!.asOfTime === asOfTime)
    && cached!.floors.length === lines.length
    && lines.every((line, index) => line.timeframe !== "chart" || cached!.floors[index] === (warmupOn ? warmupDrawFloor(ctx, lineWarmupBars(line)) : 0))
    && (warmupOn || cached!.floors.every((floor) => floor === 0));
  const sameConfig = Boolean(cached) && cached!.instance === ctx.instance && sameLines && sameWarmup;
  const sameShape = Boolean(cached)
    && cached!.values.length === lines.length
    && cached!.values.every((values) => values.length === bars.length);

  if (sameConfig && sameShape && cached!.seriesRevision === ctx.series.revision) {
    if (cached!.start === start && cached!.end === end) return cached!.prepared;
    incrementPerformanceCounter("indicator.incremental.hit.moving-average");
    return rebuildMovingAverageGeometry(ctx, cached!, bars, start, end);
  }

  const mutation = indicatorPriceSeriesMutation(ctx.series);
  const canReuse = incrementalEligible && sameConfig && sameShape;

  if (canReuse && (mutation.kind === "tail" || mutation.kind === "metadata")) {
    return measurePerformance("indicator.prepare.incremental.moving-average", () => {
      if (mutation.kind === "tail" && mutation.tailIndex >= 0) {
        for (let i = 0; i < lines.length; i++) {
          const next = movingAverageTailValue(bars, cached!.values[i], mutation.tailIndex, lines[i].period, lines[i].method);
          cached!.values[i][mutation.tailIndex] = next;
        }
      }
      cached!.seriesRevision = ctx.series.revision;
      cached!.structureRevision = ctx.series.structureRevision;
      rebuildMovingAverageGeometry(ctx, cached!, bars, start, end);
      incrementPerformanceCounter("indicator.incremental.hit.moving-average");
      return cached!.prepared;
    });
  }

  let fallbackReason: string;
  if (!cached) fallbackReason = "initial";
  else if (cached.instance !== ctx.instance || !sameLines) fallbackReason = "settings";
  else if (!sameWarmup) fallbackReason = "warmup";
  else if (!sameShape) fallbackReason = "shape";
  else if (!incrementalEligible) fallbackReason = "ineligible";
  else if (mutation.kind === "structure") fallbackReason = "structure";
  else fallbackReason = `mutation-${mutation.kind}`;
  incrementPerformanceCounter(`indicator.incremental.fallback.moving-average.${fallbackReason}`);

  return measurePerformance("indicator.prepare.full.moving-average", () => {
    const chartCloses = lines.some((line) => line.timeframe === "chart") ? bars.map((bar) => bar.close) : [];
    const values = lines.map((line) => line.timeframe === "chart"
      ? movingAverageValues(chartCloses, line.period, line.method)
      : higherTimeframeValues(bars, line.timeframe, line.period, line.method, ctx.series.config.intervalMs, ctx.chart?.market ?? "", warmupOn, asOfTime));
    const floors = lineFloors(ctx, lines, values);
    const plotSeries = makeMovingAveragePlotSeries(lines, values, bars, start, end, floors);
    const prepared = withWarmupMeta(prepareOverlayData(ctx, plotSeries), lines, floors, start);
    movingAverageIncrementalStates.set(ctx.series, ctx.instance.id, { instance: ctx.instance, seriesRevision: ctx.series.revision, structureRevision: ctx.series.structureRevision, start, end, lines, values, floors, htfRevision, asOfTime, plotSeries, prepared });
    incrementPerformanceCounter("indicator.incremental.full.moving-average");
    return prepared;
  });
}

function movingAverageTailValue(
  bars: readonly FootprintBar[],
  values: readonly (number | null)[],
  index: number,
  period: number,
  method: "sma" | "ema",
): number | null {
  if (index + 1 < period) return null;
  if (method === "sma" || index + 1 === period) {
    let sum = 0;
    for (let i = index - period + 1; i <= index; i++) sum += bars[i].close;
    return sum / period;
  }
  const previous = values[index - 1];
  if (previous === null || previous === undefined) return null;
  const alpha = 2 / (period + 1);
  return bars[index].close * alpha + previous * (1 - alpha);
}

function movingAverageValues(values: readonly number[], period: number, method: string): Array<number | null> {
  return method === "ema" ? exponentialMovingAverage(values, period) : simpleMovingAverage(values, period);
}

function higherTimeframeValues(
  bars: readonly FootprintBar[],
  periodName: "daily" | "weekly",
  length: number,
  method: string,
  sourceIntervalMs: number,
  market: string,
  warmupOn: boolean,
  asOfTime?: number,
): Array<number | null> {
  const closes = higherTimeframeCloses(bars, periodName, sourceIntervalMs, market, asOfTime);
  const ma = movingAverageValues(closes.map((item) => item.close), length, method);
  if (warmupOn) {
    // The HTF line's own warm-up, counted in its own candles.
    const floor = lineWarmupBars({ method: method === "ema" ? "ema" : "sma", period: length }) - 1;
    for (let i = 0; i < Math.min(floor, ma.length); i++) ma[i] = null;
  }
  const byEnd = closes.map((candle, index) => ({ end: candle.end, value: ma[index] }));
  const result: Array<number | null> = [];
  let cursor = 0;
  let last: number | null = null;
  for (const bar of bars) {
    while (cursor < byEnd.length && byEnd[cursor].end <= bar.startTime) {
      last = byEnd[cursor].value;
      cursor++;
    }
    result.push(last);
  }
  return result;
}

/**
 * Closed higher-timeframe candles: the host's own OHLC for that timeframe when it supplied them,
 * otherwise (the fallback) candles aggregated from the chart's bars.
 */
function higherTimeframeCloses(
  bars: readonly FootprintBar[],
  periodName: "daily" | "weekly",
  sourceIntervalMs: number,
  market: string,
  asOfTime?: number,
): Array<{ end: number; close: number }> {
  const cutoff = asOfTime !== undefined && Number.isFinite(asOfTime) ? asOfTime : Date.now();
  const source = market ? peekHigherTimeframeCandles(market, periodName) : null;
  if (source && source.length > 0) {
    incrementPerformanceCounter("indicator.htf.source");
    return source.filter((candle) => candle.endTime <= cutoff).map((candle) => ({ end: candle.endTime, close: candle.close }));
  }
  incrementPerformanceCounter("indicator.htf.derived");
  return derivedHigherTimeframeCandles(bars, periodName, sourceIntervalMs, cutoff);
}

function derivedHigherTimeframeCandles(
  bars: readonly FootprintBar[],
  periodName: AnalysisPeriod,
  sourceIntervalMs: number,
  cutoff = Date.now(),
): Array<{ end: number; close: number }> {
  const candles = aggregatePeriodCandles(bars.map((bar) => ({
    startTime: bar.startTime,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
    delta: bar.delta ?? 0,
    count: bar.count ?? 0,
    cells: new Map(),
    hasRef: true,
    completeness: "complete" as const,
  })), periodName, cutoff, sourceIntervalMs).filter((item) => item.complete && Number.isFinite(item.close));
  return candles.map((candle) => ({ end: candle.end, close: candle.close }));
}

export const movingAverageIndicatorDefinition: IndicatorDefinition<MovingAverageIndicatorSettings> = {
  type: "moving-average",
  name: "MA / EMA",
  category: "custom",
  defaultPane: "overlay",
  canOverlay: true,
  defaultPlacement: "price-overlay",
  supportedPlacements: ["price-overlay"],
  paneHeight: 0,
  defaultSettings: () => ({
    lines: [{ id: "line-20", method: "sma", period: 20, timeframe: "chart", color: COLORS[0], enabled: true }, { id: "line-50", method: "sma", period: 50, timeframe: "chart", color: COLORS[1], enabled: true }, { id: "line-200", method: "sma", period: 200, timeframe: "chart", color: COLORS[2], enabled: true }],
    lineWidth: 1.5,
    showLastValueLabel: true,
    showPlotLabel: true,
    showChartLabels: false,
  }),
  settingsSchema: {
    sections: [
      {
        title: "Calculation",
        titleKey: "indicator.common.section.calculation",
        fields: [
          { kind: "line-list", key: "lines", label: "Lines", labelKey: "indicator.common.lines", requiresRecalc: true },
        ],
      },
      { title: "Style", titleKey: "indicator.common.section.style", fields: [...overlayAppearanceFields(), { kind: "boolean", key: "showChartLabels", label: "Show Chart Labels", labelKey: "indicator.common.showChartLabels" }] },
    ],
  },
  getHeaderLabel: ({ settings }) => {
    if (settings.showPlotLabel === false) return "";
    const lines = normalizeLines(settings).filter((line) => line.enabled);
    return lines.length > 4 ? `MA ×${lines.length}` : lines.map((line) => `${line.method.toUpperCase()} ${line.period}${line.timeframe === "chart" ? "" : line.timeframe === "daily" ? "D" : "W"}`).join(" · ");
  },
  warmupBars: (settings) => normalizeLines(settings)
    .filter((line) => line.enabled && line.timeframe === "chart")
    .reduce((max, line) => Math.max(max, lineWarmupBars(line)), 0),
  higherTimeframeRequests: (settings) => normalizeLines(settings)
    .filter((line) => line.enabled && line.timeframe !== "chart")
    .map((line) => ({ timeframe: line.timeframe as "daily" | "weekly", warmupBars: lineWarmupBars(line) })),
  prepareCache: { mode: "series-range", maxAgeMs: 1_000 },
  prepareData: prepareMovingAverage,
  drawPriceOverlay: drawPriceOverlayLines,
};
