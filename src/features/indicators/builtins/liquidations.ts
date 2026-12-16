import { BoundedCache } from "../../../core/cache/boundedCache.js";
import type { FootprintSeries } from "../../../core/model/footprint.js";
import { tzDateTimeHud } from "../../../core/tzFormat.js";
import { bucketEnd } from "../../../core/time.js";
import type { LiquidationMetricSeries, LiquidationPoint } from "../metricContracts.js";
import { indicatorDataSource } from "../indicatorDataSource.js";
import { t } from "../../../core/chartLocale.js";
import type {
  IndicatorDefinition,
  IndicatorDrawContext,
  IndicatorPreparedData,
  IndicatorReadout,
  IndicatorSettings,
} from "../types.js";
import {
  compactUsd,
  drawHoveredVerticalGuide,
  drawIndicatorAxisTicks,
  drawIndicatorCrosshairValueLabel,
  drawIndicatorLastValueLabel,
  drawIndicatorMessage,
  drawIndicatorReadout,
  indicatorReadoutToText,
  panePlotBounds,
  settingEnabled,
} from "../render/indicatorPaneUi.js";
import {
  createIndicatorScale,
  indicatorDisplayRange,
  indicatorDisplayScaleMode,
  indicatorPaneScaleMode,
  type IndicatorPaneScaleMode,
} from "../scale/indicatorScale.js";
import {
  uiColor,
  indicatorWarningMessageColor,
  positioningRatioColorDefault,
  lineLabelPillBg,
} from "../../../core/ui/seriesPalette.js";
import { findLastPointWithData, findPointByIndex } from "./pointLookup.js";
import { COINALYZE_BASE_TIMEFRAME_LABELS, resolveIndicatorRequestTimeframe } from "./timeframeSupport.js";

export interface LiquidationsIndicatorSettings extends IndicatorSettings {
  paneScaleMode?: IndicatorPaneScaleMode;
  autoCapFullScaleOverride?: boolean;
  showLong: boolean;
  showShort: boolean;
  showDelta: boolean;
  longColor: string;
  shortColor: string;
  deltaColor: string;
  showScaleLabel?: boolean;
  showLastValueLabel?: boolean;
  showReadout?: boolean;
  showAxisTicks?: boolean;
  showPlotLabel: boolean;
  marketTypes: {
    spot: boolean;
    futuresUsdPerp: boolean;
    futuresCoinPerp: boolean;
  };
  exchanges: Record<string, boolean>;
}

const DEFAULT_EXCHANGES: Record<string, boolean> = {
  binancef: true,
  "binancef-inverse": true,
  bitmexf: true,
  "bitmex-inverse": true,
  bybitf: true,
  "bybitf-inverse": true,
  coinbasef: true,
  hyperliquid: true,
  okxf: true,
};

type ChartLiquidationPoint = LiquidationPoint & {
  index: number;
  candleStart: number;
  candleEnd: number;
  hasData: boolean;
};

type LiquidationsPreparedMeta = Record<string, unknown> & {
  interval: string;
  truncated: boolean;
  symbolCount: number;
  /** #1564: the source's contract list behind "n sym", shown in the readout. */
  symbols: readonly string[];
  maxAbs: number;
  autoCapLimit: number | null;
};

type LiquidationsPreparedData = IndicatorPreparedData<ChartLiquidationPoint, LiquidationsPreparedMeta> & {
  points: ChartLiquidationPoint[];
  range: { min: number; max: number; baseline: number };
  meta: LiquidationsPreparedMeta;
};

const preparedCaches = new WeakMap<FootprintSeries, BoundedCache<LiquidationsPreparedData>>();
const sourceObjectIds = new WeakMap<object, number>();
let nextSourceObjectId = 1;

function sourceObjectId(value: object): number {
  let id = sourceObjectIds.get(value);
  if (id === undefined) {
    id = nextSourceObjectId++;
    sourceObjectIds.set(value, id);
  }
  return id;
}

function cacheForSeries(series: FootprintSeries): BoundedCache<LiquidationsPreparedData> {
  let cache = preparedCaches.get(series);
  if (!cache) {
    cache = new BoundedCache<LiquidationsPreparedData>({ maxEntries: 64, ttlMs: 60 * 60_000 });
    preparedCaches.set(series, cache);
  }
  return cache;
}

function rememberPreparedData(
  series: FootprintSeries,
  key: string,
  value: LiquidationsPreparedData,
): LiquidationsPreparedData {
  cacheForSeries(series).set(key, value);
  return value;
}

function pointBoundarySignature(pt: LiquidationPoint): string {
  return `${pt.time},${pt.longLiquidationsUsd},${pt.shortLiquidationsUsd},${pt.liquidationDeltaUsd}`;
}

function sourceVersionKey(data: LiquidationMetricSeries): string {
  const pts = data.points ?? [];
  const len = pts.length;
  const bounds = len === 0
    ? "0"
    : `${len}:${pointBoundarySignature(pts[0]!)}:${pointBoundarySignature(pts[len - 1]!)}`;
  if (data.revision !== undefined) {
    return `rev:${data.revision}:${bounds}`;
  }
  const objId = sourceObjectId(data);
  const ptsId = sourceObjectId(pts);
  if (len === 0) return `obj:${objId}:${ptsId}:0`;
  const mid = len >> 1;
  return `obj:${objId}:${ptsId}:${len}:${pointBoundarySignature(pts[0]!)}:${pointBoundarySignature(pts[mid]!)}:${pointBoundarySignature(pts[len - 1]!)}`;
}

function showLastValueLabel(settings: LiquidationsIndicatorSettings): boolean {
  return settingEnabled(settings, "showLastValueLabel", "showScaleLabel", true);
}

function showReadout(settings: LiquidationsIndicatorSettings): boolean {
  return settingEnabled(settings, "showReadout", "showScaleLabel", true);
}

function enabledExchangeCount(settings: LiquidationsIndicatorSettings): number {
  return Object.values(settings.exchanges ?? {}).filter(Boolean).length;
}

function marketTypesLabel(settings: LiquidationsIndicatorSettings): string {
  const parts: string[] = [];
  if (settings.marketTypes?.spot) parts.push("SPOT");
  if (settings.marketTypes?.futuresUsdPerp) parts.push("USD");
  if (settings.marketTypes?.futuresCoinPerp) parts.push("COIN");
  return parts.length ? parts.join("+") : "no market";
}

function liquidationsHeaderLabel(ctx: {
  settings: LiquidationsIndicatorSettings;
  chart?: { timeframe: string };
  prepared?: IndicatorPreparedData;
}): string {
  const timeframe = ctx.chart?.timeframe ? ` ${ctx.chart.timeframe}` : "";
  const interval = typeof ctx.prepared?.meta?.interval === "string" && ctx.prepared.meta.interval
    ? ctx.prepared.meta.interval
    : ctx.chart?.timeframe;
  const parts = [`Liquidations${timeframe}`];
  if (interval) parts.push(`src ${interval}`);
  parts.push(`${enabledExchangeCount(ctx.settings)}ex`);
  parts.push(marketTypesLabel(ctx.settings));
  const symbolCount = typeof ctx.prepared?.meta?.symbolCount === "number" ? ctx.prepared.meta.symbolCount : 0;
  if (symbolCount > 0) parts.push(`${symbolCount} sym`);
  return parts.join(" · ");
}


function aggregateToChartCandles(
  ctx: IndicatorDrawContext<LiquidationsIndicatorSettings>,
  points: LiquidationPoint[],
): ChartLiquidationPoint[] {
  const [from, to] = ctx.range;
  if (from >= to || ctx.series.length === 0) return [];

  const sorted = [...points].sort((a, b) => a.time - b.time);
  let cursor = 0;
  const out: ChartLiquidationPoint[] = [];
  const startIndex = Math.max(0, Math.floor(from) - 1);
  const endIndex = Math.min(ctx.series.length, Math.ceil(to) + 1);

  for (let index = startIndex; index < endIndex; index++) {
    const bar = ctx.series.at(index);
    if (!bar) continue;
    const candleStart = bar.startTime;
    const candleEnd = bucketEnd(candleStart, ctx.series.config.intervalMs);

    while (cursor < sorted.length && sorted[cursor].time < candleStart) cursor++;

    let longLiquidationsUsd = 0;
    let shortLiquidationsUsd = 0;
    const components: LiquidationPoint["components"] = [];
    let scan = cursor;
    while (scan < sorted.length && sorted[scan].time < candleEnd) {
      const point = sorted[scan];
      longLiquidationsUsd += point.longLiquidationsUsd;
      shortLiquidationsUsd += point.shortLiquidationsUsd;
      if (point.components?.length) components.push(...point.components);
      scan++;
    }

    out.push({
      time: candleStart,
      candleStart,
      candleEnd,
      longLiquidationsUsd,
      shortLiquidationsUsd,
      totalLiquidationsUsd: longLiquidationsUsd + shortLiquidationsUsd,
      liquidationDeltaUsd: shortLiquidationsUsd - longLiquidationsUsd,
      components,
      index,
      hasData: longLiquidationsUsd > 0 || shortLiquidationsUsd > 0,
    });
  }

  return out;
}

function maxAbsForPoints(points: ChartLiquidationPoint[], settings: LiquidationsIndicatorSettings): number {
  let maxAbs = 0;
  for (const point of points) {
    if (settings.showLong) maxAbs = Math.max(maxAbs, point.longLiquidationsUsd);
    if (settings.showShort) maxAbs = Math.max(maxAbs, point.shortLiquidationsUsd);
    if (settings.showDelta) maxAbs = Math.max(maxAbs, Math.abs(point.liquidationDeltaUsd));
  }
  return maxAbs;
}

/**
 * Computes an outlier-resistant upper magnitude cap from visible non-zero bar
 * magnitudes so a single massive liquidation spike does not crush normal bars.
 * Returns null when fewer than 2 valid magnitudes exist or no outlier warrants capping.
 */
export function computeAutoCapLimit(
  magnitudes: readonly number[],
  percentile = 0.95,
  margin = 1.2,
): number | null {
  const valid = magnitudes.filter((value) => Number.isFinite(value) && value > 0);
  if (valid.length < 2) return null;
  const sortedDesc = [...valid].sort((a, b) => b - a);
  const largest = sortedDesc[0];
  const secondLargest = sortedDesc[1];
  const clampedPercentile = Math.min(1, Math.max(0, percentile));
  const ascIndex = Math.min(
    sortedDesc.length - 1,
    Math.max(0, Math.floor((sortedDesc.length - 1) * clampedPercentile)),
  );
  const pValue = sortedDesc[sortedDesc.length - 1 - ascIndex];
  const safeMargin = Number.isFinite(margin) && margin > 0 ? margin : 1;
  const limit = Math.max(pValue * safeMargin, secondLargest);
  return Number.isFinite(limit) && limit > 0 && limit < largest ? limit : null;
}

/**
 * The pane fits the visible candles: short liquidation bars rise from zero and
 * long ones fall from it, so zero stays in view but the larger side is not mirrored.
 */
export function rangeForPoints(
  points: readonly Pick<ChartLiquidationPoint, "longLiquidationsUsd" | "shortLiquidationsUsd" | "liquidationDeltaUsd">[],
  settings: Pick<LiquidationsIndicatorSettings, "showLong" | "showShort" | "showDelta">,
): { min: number; max: number; baseline: number } {
  let min = 0;
  let max = 0;
  for (const point of points) {
    if (settings.showShort) max = Math.max(max, point.shortLiquidationsUsd);
    if (settings.showLong) min = Math.min(min, -point.longLiquidationsUsd);
    if (settings.showDelta) {
      min = Math.min(min, point.liquidationDeltaUsd);
      max = Math.max(max, point.liquidationDeltaUsd);
    }
  }
  return { min, max, baseline: 0 };
}

function prepareLiquidationsData(ctx: IndicatorDrawContext<LiquidationsIndicatorSettings>): IndicatorPreparedData {
  if (!ctx.instance.visible) {
    return {
      status: "hidden",
      points: [],
      range: { min: -1, max: 1, baseline: 0 },
      meta: { interval: ctx.chart?.timeframe ?? "", truncated: false, symbolCount: 0, symbols: [], maxAbs: 0, autoCapLimit: null },
      message: "gizli",
    } satisfies LiquidationsPreparedData;
  }

  const chart = ctx.chart;
  if (!chart) {
    return {
      status: "error",
      points: [],
      range: { min: -1, max: 1, baseline: 0 },
      meta: { interval: "", truncated: false, symbolCount: 0, symbols: [], maxAbs: 0, autoCapLimit: null },
      message: "chart context yok",
      error: "chart context yok",
    } satisfies LiquidationsPreparedData;
  }

  const requestTf = resolveIndicatorRequestTimeframe(
    chart.timeframe,
    chart.intervalMs,
    COINALYZE_BASE_TIMEFRAME_LABELS,
  );
  if (!requestTf) {
    return {
      status: "unsupported",
      points: [],
      range: { min: -1, max: 1, baseline: 0 },
      meta: { interval: chart.timeframe, truncated: false, symbolCount: 0, symbols: [], maxAbs: 0, autoCapLimit: null },
      message: `Unsupported timeframe for liquidations: ${chart.timeframe}`,
    } satisfies LiquidationsPreparedData;
  }

  const state = indicatorDataSource().requestLiquidationSeries({
    market: chart.market,
    timeframe: requestTf.timeframe,
    intervalMs: requestTf.intervalMs,
    exchanges: ctx.settings.exchanges,
    marketTypes: ctx.settings.marketTypes,
    onUpdate: ctx.requestRefresh,
  });

  if (state.status === "loading" || state.status === "idle") {
    return {
      status: "loading",
      points: [],
      range: { min: -1, max: 1, baseline: 0 },
      meta: { interval: chart.timeframe, truncated: false, symbolCount: 0, symbols: [], maxAbs: 0, autoCapLimit: null },
      message: "yükleniyor...",
    } satisfies LiquidationsPreparedData;
  }
  if (state.status === "unsupported") {
    return {
      status: "error",
      points: [],
      range: { min: -1, max: 1, baseline: 0 },
      meta: { interval: chart.timeframe, truncated: false, symbolCount: 0, symbols: [], maxAbs: 0, autoCapLimit: null },
      message: state.message,
      error: state.message,
    } satisfies LiquidationsPreparedData;
  }
  if (state.status === "error") {
    return {
      status: "error",
      points: [],
      range: { min: -1, max: 1, baseline: 0 },
      meta: { interval: chart.timeframe, truncated: false, symbolCount: 0, symbols: [], maxAbs: 0, autoCapLimit: null },
      message: state.message,
      error: state.message,
    } satisfies LiquidationsPreparedData;
  }

  const scaleMode = indicatorPaneScaleMode(ctx.settings);
  const fullScaleOverride = ctx.settings.autoCapFullScaleOverride === true;

  const [from, to] = ctx.range;
  const startIndex = Math.max(0, Math.floor(from) - 1);
  const endIndex = Math.min(ctx.series.length, Math.ceil(to) + 1);
  const firstCandleStart = endIndex > startIndex ? (ctx.series.at(startIndex)?.startTime ?? "") : "";
  const lastCandleStart = endIndex > startIndex ? (ctx.series.at(endIndex - 1)?.startTime ?? "") : "";

  const cacheKey = [
    ctx.instance.id,
    chart.market,
    ctx.series.structureRevision,
    ctx.series.resetEpoch,
    ctx.series.length,
    ctx.series.config.intervalMs,
    startIndex,
    endIndex,
    firstCandleStart,
    lastCandleStart,
    sourceVersionKey(state.data),
    state.data.interval,
    state.data.from,
    state.data.to,
    (state.data.symbols ?? []).join(","),
    (state.data.selectedExchanges ?? []).join(","),
    (state.data.selectedMarketTypes ?? []).join(","),
    state.data.points?.length ?? 0,
    state.data.truncated === true ? "trunc" : "full",
    ctx.settings.showLong ? "L1" : "L0",
    ctx.settings.showShort ? "S1" : "S0",
    ctx.settings.showDelta ? "D1" : "D0",
    scaleMode,
    fullScaleOverride ? "F1" : "F0",
  ].join("|");
  const seriesCache = cacheForSeries(ctx.series);
  const cached = seriesCache.get(cacheKey);
  if (cached) return cached;

  if (!state.data.symbols.length) {
    return rememberPreparedData(ctx.series, cacheKey, {
      status: "no-data",
      points: [],
      range: { min: -1, max: 1, baseline: 0 },
      meta: { interval: state.data.interval, truncated: state.data.truncated === true, symbolCount: 0, symbols: [], maxAbs: 0, autoCapLimit: null },
      message: t("indicator.liquidations.noSymbols"),
    });
  }

  const points = aggregateToChartCandles(ctx, state.data.points);
  if (!points.length) {
    return rememberPreparedData(ctx.series, cacheKey, {
      status: "no-data",
      points: [],
      range: { min: -1, max: 1, baseline: 0 },
      meta: { interval: state.data.interval, truncated: state.data.truncated === true, symbolCount: state.data.symbols.length, symbols: [...state.data.symbols], maxAbs: 0, autoCapLimit: null },
      message: "bu görünümde veri yok",
    });
  }

  const maxAbs = maxAbsForPoints(points, ctx.settings);
  let autoCapLimit: number | null = null;
  let range: { min: number; max: number; baseline: number } = { min: -1, max: 1, baseline: 0 };
  if (maxAbs > 0) {
    const uncappedRange = rangeForPoints(points, ctx.settings);
    if (scaleMode === "autoCap" && !fullScaleOverride) {
      const magnitudes: number[] = [];
      for (const point of points) {
        if (ctx.settings.showShort && point.shortLiquidationsUsd > 0) magnitudes.push(point.shortLiquidationsUsd);
        if (ctx.settings.showLong && point.longLiquidationsUsd > 0) magnitudes.push(point.longLiquidationsUsd);
        if (!ctx.settings.showShort && !ctx.settings.showLong && ctx.settings.showDelta && point.liquidationDeltaUsd !== 0) {
          magnitudes.push(Math.abs(point.liquidationDeltaUsd));
        }
      }
      autoCapLimit = computeAutoCapLimit(magnitudes);
    }
    range = autoCapLimit !== null
      ? {
          min: uncappedRange.min < 0 ? Math.max(uncappedRange.min, -autoCapLimit) : uncappedRange.min,
          max: uncappedRange.max > 0 ? Math.min(uncappedRange.max, autoCapLimit) : uncappedRange.max,
          baseline: 0,
        }
      : uncappedRange;
  }

  return rememberPreparedData(ctx.series, cacheKey, {
    status: "ok",
    points,
    range,
    meta: {
      interval: state.data.interval,
      truncated: state.data.truncated === true,
      symbolCount: state.data.symbols.length,
      symbols: [...state.data.symbols],
      maxAbs,
      autoCapLimit,
    },
    message: maxAbs > 0 ? undefined : "bu görünümde likidasyon yok",
  });
}

function asLiquidationsData(prepared: IndicatorPreparedData | undefined): LiquidationsPreparedData {
  if (prepared?.points && prepared.range && prepared.meta) return prepared as LiquidationsPreparedData;
  return {
    status: "no-data",
    points: [],
    range: { min: -1, max: 1, baseline: 0 },
    meta: { interval: "", truncated: false, symbolCount: 0, symbols: [], maxAbs: 0, autoCapLimit: null },
    message: prepared?.message ?? prepared?.error ?? "bu görünümde veri yok",
  };
}

function pointX(ctx: IndicatorDrawContext<LiquidationsIndicatorSettings>, point: ChartLiquidationPoint): number {
  return ctx.view.xOfIndex(point.index) + ctx.view.colWidth / 2;
}

function focusPoint(data: LiquidationsPreparedData, index: number | null): ChartLiquidationPoint | null {
  if (!data.points.length) return null;
  if (index !== null) return findPointByIndex(data.points, index);
  return findLastPointWithData(data.points);
}

function formatLiquidationsReadout(
  ctx: IndicatorDrawContext<LiquidationsIndicatorSettings>,
  point: ChartLiquidationPoint,
  isLast: boolean,
  symbols: readonly string[] = [],
): IndicatorReadout {
  const total = point.longLiquidationsUsd + point.shortLiquidationsUsd;
  const items = [
    { label: "L", value: compactUsd(point.longLiquidationsUsd) },
    { label: "S", value: compactUsd(point.shortLiquidationsUsd) },
    { label: "T", value: compactUsd(total) },
  ];
  // #1564: name the contracts behind the header's "n sym" so the user can see
  // which venues and margin types the totals come from.
  if (symbols.length > 0) items.push({ label: "sym", value: symbols.join(", ") });
  return {
    title: isLast ? "Last" : "◆",
    time: tzDateTimeHud(point.candleStart, ctx.chart?.intervalMs ?? ctx.series.config.intervalMs),
    items,
  };
}

function liquidationsReadout(
  ctx: IndicatorDrawContext<LiquidationsIndicatorSettings>,
  prepared: IndicatorPreparedData,
  index: number | null,
): IndicatorReadout | null {
  const data = asLiquidationsData(prepared);
  const point = focusPoint(data, index);
  if (!point) return null;
  return formatLiquidationsReadout(ctx, point, index === null, data.meta.symbols ?? []);
}

function drawStatus(ctx: IndicatorDrawContext<LiquidationsIndicatorSettings>, data: LiquidationsPreparedData): boolean {
  if (data.status === "hidden") {
    drawIndicatorMessage(ctx, data.message ?? "gizli");
    return true;
  }
  if (data.status === "loading") {
    drawIndicatorMessage(ctx, data.message ?? "yükleniyor...");
    return true;
  }
  if (data.status === "error") {
    drawIndicatorMessage(ctx, data.message ?? data.error ?? t("indicator.liquidations.loadFailed"), uiColor.sell);
    return true;
  }
  if (data.status === "unsupported" || data.status === "no-data") {
    drawIndicatorMessage(ctx, data.message ?? "bu görünümde veri yok", indicatorWarningMessageColor);
    return true;
  }
  return false;
}

interface CappedBarAnnotation {
  barX: number;
  barWidth: number;
  edgeY: number;
  direction: "up" | "down";
  label: string;
  color: string;
}

function drawCappedBarCutMark(
  canvas: CanvasRenderingContext2D,
  barX: number,
  barWidth: number,
  edgeY: number,
  direction: "up" | "down",
): void {
  const left = barX - 1;
  const right = barX + barWidth + 1;
  const offset = direction === "up" ? 3 : -3;
  const step = direction === "up" ? 4 : -4;
  const slant = 2.5;
  canvas.save();
  canvas.globalAlpha = 1;
  canvas.strokeStyle = uiColor.textHeading;
  canvas.lineWidth = 1.5;
  for (const dy of [offset, offset + step]) {
    const cy = edgeY + dy;
    canvas.beginPath();
    canvas.moveTo(left, cy + slant);
    canvas.lineTo(right, cy - slant);
    canvas.stroke();
  }
  canvas.restore();
}

function drawCappedBarValueLabel(
  canvas: CanvasRenderingContext2D,
  viewLeft: number,
  viewWidth: number,
  top: number,
  bottom: number,
  annotation: CappedBarAnnotation,
  placedRects: Array<{ x1: number; x2: number; y1: number; y2: number }>,
): void {
  canvas.save();
  canvas.globalAlpha = 1;
  canvas.font = "10px ui-monospace, monospace";
  const textW = canvas.measureText(annotation.label).width;
  const padX = 4;
  const boxW = textW + padX * 2;
  const boxH = 14;
  const minCenterX = viewLeft + 4 + boxW / 2;
  const maxCenterX = viewLeft + viewWidth - 4 - boxW / 2;
  const rawCenterX = annotation.barX + annotation.barWidth / 2;
  const centerX = maxCenterX >= minCenterX
    ? Math.max(minCenterX, Math.min(maxCenterX, rawCenterX))
    : viewLeft + viewWidth / 2;
  const rawY = annotation.direction === "up" ? annotation.edgeY + 14 : annotation.edgeY - 14;
  const minCenterY = top + boxH / 2 + 1;
  const maxCenterY = bottom - boxH / 2 - 1;
  const centerY = maxCenterY >= minCenterY
    ? Math.max(minCenterY, Math.min(maxCenterY, rawY))
    : (top + bottom) / 2;
  const rect = {
    x1: centerX - boxW / 2,
    x2: centerX + boxW / 2,
    y1: centerY - boxH / 2,
    y2: centerY + boxH / 2,
  };
  const overlaps = placedRects.some((other) =>
    rect.x1 < other.x2 + 2 && rect.x2 > other.x1 - 2 && rect.y1 < other.y2 + 2 && rect.y2 > other.y1 - 2
  );
  if (!overlaps) {
    placedRects.push(rect);
    canvas.fillStyle = lineLabelPillBg;
    canvas.fillRect(rect.x1, rect.y1, boxW, boxH);
    canvas.fillStyle = annotation.color;
    canvas.fillRect(rect.x1, rect.y1 + 2, 2, boxH - 4);
    canvas.fillStyle = uiColor.textHeading;
    canvas.textAlign = "center";
    canvas.textBaseline = "middle";
    canvas.fillText(annotation.label, centerX + 1, centerY);
  }
  canvas.restore();
}

function drawLiquidations(ctx: IndicatorDrawContext<LiquidationsIndicatorSettings>, prepared?: IndicatorPreparedData): void {
  const { ctx: canvas, view, rect, settings } = ctx;
  const data = asLiquidationsData(prepared ?? prepareLiquidationsData(ctx));
  if (drawStatus(ctx, data)) return;

  const { top, bottom } = panePlotBounds(rect, 32, 5);

  if (data.meta.maxAbs <= 0) {
    drawIndicatorMessage(ctx, data.message ?? "bu görünümde likidasyon yok");
    return;
  }

  const displayRange = indicatorDisplayRange(settings, data.range.min, data.range.max);
  const scale = createIndicatorScale({
    mode: "signed-zero",
    min: displayRange.min,
    max: displayRange.max,
    baseline: 0,
    formatter: compactUsd,
    displayMode: indicatorDisplayScaleMode(settings),
    paddingFraction: 0.08,
  }, { top, bottom });
  const zeroY = scale.y(0);

  canvas.save();
  canvas.strokeStyle = uiColor.separator;
  canvas.beginPath();
  canvas.moveTo(view.area.left, zeroY);
  canvas.lineTo(view.area.left + view.area.width, zeroY);
  canvas.stroke();

  const barWidth = Math.max(1, Math.min(view.colWidth * 0.34, 14));
  const cappedAnnotations: CappedBarAnnotation[] = [];
  for (const point of data.points) {
    const x = pointX(ctx, point);
    if (settings.showShort && point.shortLiquidationsUsd > 0) {
      const actual = point.shortLiquidationsUsd;
      const isCapped = actual > displayRange.max;
      const barX = x - barWidth;
      const capY = Math.max(top, Math.min(zeroY, scale.y(displayRange.max)));
      const y = isCapped ? capY : Math.max(top, scale.y(actual));
      const color = settings.shortColor || uiColor.buy;
      canvas.fillStyle = color;
      canvas.globalAlpha = 0.82;
      canvas.fillRect(barX, y, barWidth, Math.max(1, zeroY - y));
      if (isCapped) {
        cappedAnnotations.push({
          barX,
          barWidth,
          edgeY: y,
          direction: "up",
          label: compactUsd(actual),
          color,
        });
      }
    }
    if (settings.showLong && point.longLiquidationsUsd > 0) {
      const actual = point.longLiquidationsUsd;
      const isCapped = -actual < displayRange.min;
      const barX = x + 1;
      const capY = Math.min(bottom, Math.max(zeroY, scale.y(displayRange.min)));
      const y = isCapped ? capY : Math.min(bottom, scale.y(-actual));
      const color = settings.longColor || uiColor.sell;
      canvas.fillStyle = color;
      canvas.globalAlpha = 0.82;
      canvas.fillRect(barX, zeroY, barWidth, Math.max(1, y - zeroY));
      if (isCapped) {
        cappedAnnotations.push({
          barX,
          barWidth,
          edgeY: y,
          direction: "down",
          label: compactUsd(actual),
          color,
        });
      }
    }
  }
  canvas.globalAlpha = 1;

  if (settings.showDelta) {
    canvas.strokeStyle = settings.deltaColor || positioningRatioColorDefault;
    canvas.lineWidth = 1.5;
    canvas.beginPath();
    data.points.forEach((point, i) => {
      const y = Math.max(top, Math.min(bottom, scale.y(point.liquidationDeltaUsd)));
      const x = pointX(ctx, point);
      if (i === 0) canvas.moveTo(x, y);
      else canvas.lineTo(x, y);
    });
    canvas.stroke();
    canvas.lineWidth = 1;
  }

  if (cappedAnnotations.length > 0) {
    const placedRects: Array<{ x1: number; x2: number; y1: number; y2: number }> = [];
    for (const annotation of cappedAnnotations) {
      drawCappedBarCutMark(canvas, annotation.barX, annotation.barWidth, annotation.edgeY, annotation.direction);
      drawCappedBarValueLabel(
        canvas,
        view.area.left,
        view.area.width,
        top,
        bottom,
        annotation,
        placedRects,
      );
    }
  }
  canvas.restore();

  if (settings.showAxisTicks) drawIndicatorAxisTicks(ctx, scale, top, bottom);

  const lastPoint = focusPoint(data, null);
  if (showLastValueLabel(settings) && lastPoint) {
    const total = lastPoint.longLiquidationsUsd + lastPoint.shortLiquidationsUsd;
    const value = settings.showDelta ? lastPoint.liquidationDeltaUsd : total;
    const color = settings.showDelta
      ? settings.deltaColor || positioningRatioColorDefault
      : total > 0 && lastPoint.shortLiquidationsUsd >= lastPoint.longLiquidationsUsd
        ? settings.shortColor || uiColor.buy
        : settings.longColor || uiColor.sell;
    const yValue = settings.showDelta
      ? lastPoint.liquidationDeltaUsd
      : lastPoint.shortLiquidationsUsd >= lastPoint.longLiquidationsUsd
        ? lastPoint.shortLiquidationsUsd
        : -lastPoint.longLiquidationsUsd;
    const y = Math.max(top + 9, Math.min(bottom - 9, scale.y(yValue)));
    drawIndicatorLastValueLabel(ctx, { text: scale.format(value), color, y });
  }
}

function drawLiquidationsInteraction(
  ctx: IndicatorDrawContext<LiquidationsIndicatorSettings>,
  prepared?: IndicatorPreparedData,
): void {
  const { ctx: canvas, rect, settings } = ctx;
  const data = asLiquidationsData(prepared ?? prepareLiquidationsData(ctx));
  if (data.status !== "ok") return;

  const { top, bottom } = panePlotBounds(rect, 32, 5);
  const hoveredPoint = ctx.crosshair?.visible
    ? findPointByIndex(data.points, Math.floor(ctx.view.indexOfX(ctx.crosshair.x)))
    : null;
  const hoverIndex = hoveredPoint ? hoveredPoint.index : null;
  const focus = hoveredPoint ?? findLastPointWithData(data.points);

  if (showReadout(settings) && focus) {
    const readout = formatLiquidationsReadout(ctx, focus, hoverIndex === null);
    drawIndicatorReadout(ctx, indicatorReadoutToText(readout));
  }

  if (data.meta.maxAbs <= 0) return;

  const displayRange = indicatorDisplayRange(settings, data.range.min, data.range.max);
  const scale = createIndicatorScale({
    mode: "signed-zero",
    min: displayRange.min,
    max: displayRange.max,
    baseline: 0,
    formatter: compactUsd,
    displayMode: indicatorDisplayScaleMode(settings),
    paddingFraction: 0.08,
  }, { top, bottom });

  if (hoverIndex !== null && focus) drawHoveredVerticalGuide(canvas, pointX(ctx, focus), top, bottom);
  drawIndicatorCrosshairValueLabel(ctx, scale, top, bottom);
}

export const liquidationsIndicatorDefinition: IndicatorDefinition<LiquidationsIndicatorSettings> = {
  type: "liquidations",
  name: "Liquidations",
  category: "derivatives",
  defaultPane: "separate",
  canOverlay: false,
  defaultPlacement: "separate-pane",
  supportedPlacements: ["separate-pane"],
  paneHeight: 116,
  defaultSettings: () => ({
    paneScaleMode: "linear",
    autoCapFullScaleOverride: false,
    showLong: true,
    showShort: true,
    showDelta: false,
    longColor: uiColor.sell,
    shortColor: uiColor.buy,
    deltaColor: positioningRatioColorDefault,
    showScaleLabel: true,
    showLastValueLabel: true,
    showReadout: true,
    showAxisTicks: true,
    showPlotLabel: true,
    marketTypes: {
      spot: false,
      futuresUsdPerp: true,
      futuresCoinPerp: true,
    },
    exchanges: structuredClone(DEFAULT_EXCHANGES),
  }),
  settingsSchema: {
    sections: [
      {
        title: "Data",
        titleKey: "indicator.common.section.data",
        fields: [
          { kind: "exchange-matrix", key: "exchangeMatrix", label: "Aggregate Exchanges", labelKey: "indicator.common.aggregateExchanges", requiresRecalc: true },
        ],
      },
      {
        title: "Display",
        titleKey: "indicator.common.section.display",
        fields: [
          {
            kind: "select",
            key: "paneScaleMode",
            label: "Scale Mode",
            labelKey: "indicator.liquidations.scaleMode",
            options: [
              { label: "Linear", value: "linear", labelKey: "indicator.common.scaleLinear" },
              { label: "Log", value: "log", labelKey: "indicator.common.scaleLog" },
              { label: "Auto-Cap", value: "autoCap", labelKey: "indicator.common.scaleAutoCap" },
            ],
          },
          { kind: "boolean", key: "showLong", label: "Show Long Liquidations", labelKey: "indicator.liquidations.showLong" },
          { kind: "boolean", key: "showShort", label: "Show Short Liquidations", labelKey: "indicator.liquidations.showShort" },
          { kind: "boolean", key: "showDelta", label: "Show Net Delta", labelKey: "indicator.liquidations.showDelta" },
          { kind: "boolean", key: "showLastValueLabel", label: "Show Last Value Label", labelKey: "indicator.common.showLastValueLabel" },
          { kind: "boolean", key: "showReadout", label: "Show Readout", labelKey: "indicator.common.showReadout" },
          { kind: "boolean", key: "showAxisTicks", label: "Show Axis Ticks", labelKey: "indicator.common.showAxisTicks" },
          { kind: "boolean", key: "showPlotLabel", label: "Show Header Label", labelKey: "indicator.common.showPlotLabel" },
        ],
      },
      {
        title: "Colors",
        titleKey: "indicator.common.section.colors",
        fields: [
          { kind: "color", key: "longColor", label: "Long Liquidation Color", labelKey: "indicator.liquidations.longColor" },
          { kind: "color", key: "shortColor", label: "Short Liquidation Color", labelKey: "indicator.liquidations.shortColor" },
          { kind: "color", key: "deltaColor", label: "Net Delta Color", labelKey: "indicator.liquidations.deltaColor" },
        ],
      },
    ],
  },
  getHeaderLabel: liquidationsHeaderLabel,
  prepareData: prepareLiquidationsData,
  getReadout: liquidationsReadout,
  drawSubPane: drawLiquidations,
  drawInteraction: drawLiquidationsInteraction,
};
