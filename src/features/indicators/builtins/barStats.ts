import type { FootprintBar } from "../../../core/types.js";
import { barOpenTime } from "../../../core/tradeBars/barDuration.js";
import type { IndicatorDefinition, IndicatorDrawContext, IndicatorPreparedData, IndicatorSettings } from "../types.js";
import { compactNumber, drawIndicatorMessage } from "../render/indicatorPaneUi.js";
import { boolSetting, numericSetting, stringSetting } from "./taShared.js";
import { uiColor, barStatsTextColorDefault, barStatsLabelColor, indicatorPaneBackgroundColor } from "../../../core/ui/seriesPalette.js";
import { chartLocale, t } from "../../../core/chartLocale.js";
import { tOr } from "../../../core/chartLocaleFallbacks.js";
import { createIndicatorSeriesStateStore } from "./stateRegistry.js";

/** Values a per-bar table row can show, one cell per visible bar. */
export const BAR_STATS_ROW_METRICS = [
  "volume",
  "delta",
  "deltaPercent",
  "buyVolume",
  "sellVolume",
  "trades",
  "liquidations",
  "range",
  "change",
] as const;
export type BarStatsRowMetric = typeof BAR_STATS_ROW_METRICS[number];

/** Row slots in the settings schema; each slot picks one metric or "none", top to bottom. */
export const BAR_STATS_ROW_SLOTS = 6;
const DEFAULT_ROW_SLOTS: readonly (BarStatsRowMetric | "none")[] = ["volume", "delta", "deltaPercent", "trades", "liquidations", "none"];
const PER_BAR_HEADER_PX = 18;
const PER_BAR_BOTTOM_PAD_PX = 4;
const DEFAULT_PER_BAR_ROW_HEIGHT = 16;

interface BarStatsSettings extends IndicatorSettings {
  mode: "latest" | "crosshair" | "visible-sum" | "per-bar";
  textColor: string;
  positiveColor: string;
  negativeColor: string;
  showDeltaPercent: boolean;
  showLiquidations: boolean;
  showPlotLabel: boolean;
}

interface BarStatsMeta extends Record<string, unknown> {
  label: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  volume: number;
  delta: number;
  deltaPercent: number | null;
  count: number;
  liquidationBuyVol: number;
  liquidationSellVol: number;
  /**
   * Whether any bar in the range actually carries liquidation measurement.
   * Binance Vision's aggTrades archive has no liquidation flag, so historical bars
   * are built with zeros that mean "not measured" — only the live trade stream
   * marks them. Rendering that zero as `0 / 0` reads as "no liquidations happened",
   * which is a different claim than the data supports.
   */
  liquidationsMeasured: boolean;
  /** Present only in `per-bar` mode. */
  perBar?: BarStatsPerBarTable;
}

export interface BarStatsPerBarRow {
  metric: BarStatsRowMetric;
  /** One value per bar from `start`; NaN means the bar has no value for this row. */
  values: Float64Array;
  /** Liquidation row only: whether each bar carries liquidation measurement (see liquidationsMeasured). */
  measured?: Uint8Array;
  /** Liquidation row only: 1 when buy-side liquidations are at least the sell side. */
  buyDominant?: Uint8Array;
  /** Largest absolute finite value in the row, for colour intensity. */
  maxAbs: number;
}

export interface BarStatsPerBarTable {
  start: number;
  end: number;
  rows: BarStatsPerBarRow[];
}

type BarStatsPreparedData = IndicatorPreparedData<never, BarStatsMeta> & { meta: BarStatsMeta };

interface BarStatsCacheEntry {
  instance: object;
  mode: string;
  seriesRevision: number;
  nonTailRevision: number;
  resetEpoch: number;
  from: number;
  to: number;
  index: number;
  closedEnd: number;
  closedVolume: number;
  closedDelta: number;
  closedCount: number;
  closedHigh: number;
  closedLow: number;
  closedLiqBuy: number;
  closedLiqSell: number;
  closedLiqMeasured: boolean;
  prepared: BarStatsPreparedData;
}

const barStatsCacheStore = createIndicatorSeriesStateStore<BarStatsCacheEntry>();

/**
 * Last per-bar table for an instance. A settings change makes a new instance object, so the
 * cache resets with it; a pan or new data changes the range or revision and rebuilds the table.
 */
const perBarCache = new WeakMap<object, { series: unknown; revision: number; start: number; end: number; prepared: BarStatsPreparedData }>();

function prepareBarStats(ctx: IndicatorDrawContext<BarStatsSettings>): BarStatsPreparedData {
  if (!ctx.instance.visible) return emptyPrepared("hidden", t("indicator.barStats.hidden"));
  const bars = ctx.series.listReadonly();
  if (!bars.length) return emptyPrepared("no-data", t("indicator.barStats.noData"));
  const [from, to] = ctx.range;
  const mode = stringSetting(ctx.settings, "mode", "latest");
  const crosshairIndex = ctx.crosshair?.visible ? Math.round(ctx.view.indexOfX(ctx.crosshair.x)) : -1;
  const index = mode === "crosshair" && crosshairIndex >= 0 ? crosshairIndex : Math.min(bars.length - 1, Math.max(0, to - 1));

  if (mode === "per-bar") {
    const start = Math.max(0, from);
    const end = Math.min(bars.length, to);
    if (start >= end) return emptyPrepared("no-data", t("indicator.barStats.noData"));
    const cached = perBarCache.get(ctx.instance);
    if (cached && cached.series === ctx.series && cached.revision === ctx.series.revision && cached.start === start && cached.end === end) {
      return cached.prepared;
    }
    const last = bars[end - 1];
    const prepared = preparedFromBarRange(new Date(barOpenTime(last)).toLocaleString(chartLocale().locale()), bars, end - 1, end);
    prepared.meta.perBar = buildPerBarTable(bars, start, end, barStatsRows(ctx.settings));
    perBarCache.set(ctx.instance, { series: ctx.series, revision: ctx.series.revision, start, end, prepared });
    return prepared;
  }

  if (mode === "visible-sum") {
    const start = Math.max(0, from);
    const end = Math.min(bars.length, to);
    if (start >= end) return emptyPrepared("no-data", t("indicator.barStats.noData"));
    const cached = barStatsCacheStore.get(ctx.series, ctx.instance.id);
    if (
      cached
      && cached.instance === ctx.instance
      && cached.mode === mode
      && cached.seriesRevision === ctx.series.revision
      && cached.from === start
      && cached.to === end
    ) {
      return cached.prepared;
    }

    const tailLabel = t("indicator.barStats.visible");
    const lastClosedEnd = Math.max(start, end - 1);
    if (
      cached
      && cached.instance === ctx.instance
      && cached.mode === mode
      && cached.resetEpoch === ctx.series.resetEpoch
      && cached.nonTailRevision === ctx.series.nonTailRevision
      && cached.from === start
      && (cached.closedEnd === lastClosedEnd || cached.closedEnd + 1 === lastClosedEnd)
    ) {
      let volume = cached.closedVolume;
      let delta = cached.closedDelta;
      let count = cached.closedCount;
      let high = cached.closedHigh;
      let low = cached.closedLow;
      let liqBuy = cached.closedLiqBuy;
      let liqSell = cached.closedLiqSell;
      let liqMeasured = cached.closedLiqMeasured;

      if (cached.closedEnd + 1 === lastClosedEnd) {
        const newlyClosed = bars[cached.closedEnd];
        volume += newlyClosed.volume ?? 0;
        delta += newlyClosed.delta ?? 0;
        count += newlyClosed.count ?? 0;
        if (newlyClosed.high > high) high = newlyClosed.high;
        if (newlyClosed.low < low) low = newlyClosed.low;
        liqBuy += newlyClosed.liquidationBuyVol ?? 0;
        liqSell += newlyClosed.liquidationSellVol ?? 0;
        if (newlyClosed.sources?.includes("live")) liqMeasured = true;
      }

      const tail = bars[end - 1];
      const totalVolume = volume + (tail.volume ?? 0);
      const totalDelta = delta + (tail.delta ?? 0);
      const totalCount = count + (tail.count ?? 0);
      const totalHigh = end - 1 === start ? tail.high : Math.max(high, tail.high);
      const totalLow = end - 1 === start ? tail.low : Math.min(low, tail.low);
      const totalLiqBuy = liqBuy + (tail.liquidationBuyVol ?? 0);
      const totalLiqSell = liqSell + (tail.liquidationSellVol ?? 0);
      const totalLiqMeasured = liqMeasured || (tail.sources?.includes("live") ?? false);

      const prepared = buildBarStatsPrepared(
        tailLabel,
        bars[start].open,
        totalHigh,
        totalLow,
        tail.close,
        totalVolume,
        totalDelta,
        totalCount,
        totalLiqBuy,
        totalLiqSell,
        totalLiqMeasured,
      );
      barStatsCacheStore.set(ctx.series, ctx.instance.id, {
        instance: ctx.instance,
        mode,
        seriesRevision: ctx.series.revision,
        nonTailRevision: ctx.series.nonTailRevision,
        resetEpoch: ctx.series.resetEpoch,
        from: start,
        to: end,
        index: -1,
        closedEnd: lastClosedEnd,
        closedVolume: volume,
        closedDelta: delta,
        closedCount: count,
        closedHigh: high,
        closedLow: low,
        closedLiqBuy: liqBuy,
        closedLiqSell: liqSell,
        closedLiqMeasured: liqMeasured,
        prepared,
      });
      return prepared;
    }

    const prefix = aggregateBarRange(bars, start, lastClosedEnd);
    const tail = bars[end - 1];
    const totalVolume = prefix.volume + (tail.volume ?? 0);
    const totalDelta = prefix.delta + (tail.delta ?? 0);
    const totalCount = prefix.count + (tail.count ?? 0);
    const totalHigh = lastClosedEnd > start ? Math.max(prefix.high, tail.high) : tail.high;
    const totalLow = lastClosedEnd > start ? Math.min(prefix.low, tail.low) : tail.low;
    const totalLiqBuy = prefix.liqBuy + (tail.liquidationBuyVol ?? 0);
    const totalLiqSell = prefix.liqSell + (tail.liquidationSellVol ?? 0);
    const totalLiqMeasured = prefix.liqMeasured || (tail.sources?.includes("live") ?? false);
    const prepared = buildBarStatsPrepared(
      tailLabel,
      bars[start].open,
      totalHigh,
      totalLow,
      tail.close,
      totalVolume,
      totalDelta,
      totalCount,
      totalLiqBuy,
      totalLiqSell,
      totalLiqMeasured,
    );
    barStatsCacheStore.set(ctx.series, ctx.instance.id, {
      instance: ctx.instance,
      mode,
      seriesRevision: ctx.series.revision,
      nonTailRevision: ctx.series.nonTailRevision,
      resetEpoch: ctx.series.resetEpoch,
      from: start,
      to: end,
      index: -1,
      closedEnd: lastClosedEnd,
      closedVolume: prefix.volume,
      closedDelta: prefix.delta,
      closedCount: prefix.count,
      closedHigh: prefix.high,
      closedLow: prefix.low,
      closedLiqBuy: prefix.liqBuy,
      closedLiqSell: prefix.liqSell,
      closedLiqMeasured: prefix.liqMeasured,
      prepared,
    });
    return prepared;
  }

  const bar = bars[index];
  return bar
    ? preparedFromBarRange(new Date(barOpenTime(bar)).toLocaleString(chartLocale().locale()), bars, index, index + 1)
    : emptyPrepared("no-data", t("indicator.barStats.noSelectedBar"));
}

function aggregateBarRange(bars: readonly FootprintBar[], start: number, end: number): {
  volume: number;
  delta: number;
  count: number;
  high: number;
  low: number;
  liqBuy: number;
  liqSell: number;
  liqMeasured: boolean;
} {
  let volume = 0;
  let delta = 0;
  let count = 0;
  let high = -Infinity;
  let low = Infinity;
  let liqBuy = 0;
  let liqSell = 0;
  let liqMeasured = false;
  for (let i = start; i < end; i++) {
    const bar = bars[i];
    volume += bar.volume ?? 0;
    delta += bar.delta ?? 0;
    count += bar.count ?? 0;
    if (bar.high > high) high = bar.high;
    if (bar.low < low) low = bar.low;
    liqBuy += bar.liquidationBuyVol ?? 0;
    liqSell += bar.liquidationSellVol ?? 0;
    if (!liqMeasured && bar.sources?.includes("live")) liqMeasured = true;
  }
  return { volume, delta, count, high, low, liqBuy, liqSell, liqMeasured };
}

/** Metrics of the row slots in order, skipping "none", unknown values and repeats. */
export function barStatsRows(settings: Partial<IndicatorSettings>): BarStatsRowMetric[] {
  const rows: BarStatsRowMetric[] = [];
  for (let slot = 1; slot <= BAR_STATS_ROW_SLOTS; slot++) {
    const value = settings[`perBarRow${slot}`];
    if (BAR_STATS_ROW_METRICS.includes(value as BarStatsRowMetric) && !rows.includes(value as BarStatsRowMetric)) {
      rows.push(value as BarStatsRowMetric);
    }
  }
  return rows;
}

/** Pane height that fits the header and every selected row of the per-bar table; other modes keep the default. */
export function barStatsPaneHeight(settings: Partial<IndicatorSettings>): number {
  if (settings.mode !== "per-bar") return BAR_STATS_DEFAULT_PANE_HEIGHT;
  const rowHeight = perBarRowHeight(settings);
  return PER_BAR_HEADER_PX + Math.max(1, barStatsRows(settings).length) * rowHeight + PER_BAR_BOTTOM_PAD_PX;
}

function perBarRowHeight(settings: Partial<IndicatorSettings>): number {
  const value = settings.perBarRowHeight;
  return typeof value === "number" && Number.isFinite(value) ? Math.min(28, Math.max(12, Math.round(value))) : DEFAULT_PER_BAR_ROW_HEIGHT;
}

function liquidationMeasured(bar: FootprintBar): boolean {
  return bar.sources?.includes("live") ?? false;
}

/** Value of one metric for one bar; NaN when the bar has nothing to show. */
export function barStatsMetricValue(bar: FootprintBar, metric: BarStatsRowMetric): number {
  const volume = bar.volume ?? 0;
  const delta = bar.delta ?? 0;
  switch (metric) {
    case "volume": return volume;
    case "delta": return delta;
    case "deltaPercent": return volume > 0 ? (delta / volume) * 100 : Number.NaN;
    case "buyVolume": return (volume + delta) / 2;
    case "sellVolume": return (volume - delta) / 2;
    case "trades": return bar.count ?? 0;
    case "liquidations": return liquidationMeasured(bar) ? (bar.liquidationBuyVol ?? 0) + (bar.liquidationSellVol ?? 0) : Number.NaN;
    case "range": return bar.high - bar.low;
    case "change": return bar.close - bar.open;
  }
}

export function buildPerBarTable(bars: readonly FootprintBar[], start: number, end: number, metrics: readonly BarStatsRowMetric[]): BarStatsPerBarTable {
  const count = Math.max(0, end - start);
  const rows = metrics.map((metric): BarStatsPerBarRow => {
    const values = new Float64Array(count);
    const isLiquidation = metric === "liquidations";
    const measured = isLiquidation ? new Uint8Array(count) : undefined;
    const buyDominant = isLiquidation ? new Uint8Array(count) : undefined;
    let maxAbs = 0;
    for (let offset = 0; offset < count; offset++) {
      const bar = bars[start + offset];
      const value = barStatsMetricValue(bar, metric);
      values[offset] = value;
      if (Number.isFinite(value) && Math.abs(value) > maxAbs) maxAbs = Math.abs(value);
      if (measured && buyDominant) {
        measured[offset] = liquidationMeasured(bar) ? 1 : 0;
        buyDominant[offset] = (bar.liquidationBuyVol ?? 0) >= (bar.liquidationSellVol ?? 0) ? 1 : 0;
      }
    }
    return { metric, values, ...(measured ? { measured, buyDominant } : {}), maxAbs };
  });
  return { start, end, rows };
}

function buildBarStatsPrepared(
  label: string,
  open: number,
  high: number,
  low: number,
  close: number,
  volume: number,
  delta: number,
  count: number,
  liquidationBuyVol: number,
  liquidationSellVol: number,
  liquidationsMeasured: boolean,
): BarStatsPreparedData {
  return {
    status: "ok",
    points: [],
    range: { min: Math.min(0, delta), max: Math.max(1, delta) },
    meta: {
      label,
      open,
      high,
      low,
      close,
      volume,
      delta,
      deltaPercent: volume > 0 ? (delta / volume) * 100 : null,
      count,
      liquidationBuyVol,
      liquidationSellVol,
      liquidationsMeasured,
    },
  };
}

function preparedFromBarRange(
  label: string,
  bars: readonly FootprintBar[],
  start: number,
  end: number,
): BarStatsPreparedData {
  if (start >= end) return emptyPrepared("no-data", t("indicator.barStats.noData"));
  const first = bars[start];
  const last = bars[end - 1];
  const agg = aggregateBarRange(bars, start, end);
  return buildBarStatsPrepared(
    label,
    first.open,
    agg.high,
    agg.low,
    last.close,
    agg.volume,
    agg.delta,
    agg.count,
    agg.liqBuy,
    agg.liqSell,
    agg.liqMeasured,
  );
}

function asBarStatsData(prepared?: IndicatorPreparedData): BarStatsPreparedData {
  if (prepared?.meta && "volume" in prepared.meta && "delta" in prepared.meta) return prepared as BarStatsPreparedData;
  return emptyPrepared("no-data", prepared?.message ?? prepared?.error ?? t("indicator.barStats.noData"));
}

function drawBarStatsSubPane(ctx: IndicatorDrawContext<BarStatsSettings>, prepared?: IndicatorPreparedData): void {
  const data = asBarStatsData(prepared);
  if (data.status !== "ok" || ctx.series.listReadonly().length === 0) {
    drawIndicatorMessage(ctx, data.message ?? t("indicator.barStats.noData"));
    return;
  }
  if (data.meta.perBar) drawPerBarTable(ctx, data.meta.perBar);
}

const SIGNED_METRICS: ReadonlySet<BarStatsRowMetric> = new Set(["delta", "deltaPercent", "change"]);

// Built-in TR/EN text for the keys this mode adds, used until the host catalog has them. Kept here
// rather than in the shared fallback table so it loads with this lazy indicator, not with the chart.
const PER_BAR_FALLBACKS: Readonly<Record<string, readonly [tr: string, en: string]>> = {
  "indicator.barStats.row.volume": ["Hacim", "Volume"],
  "indicator.barStats.row.delta": ["Delta", "Delta"],
  "indicator.barStats.row.deltaPercent": ["Delta %", "Delta %"],
  "indicator.barStats.row.buyVolume": ["Alış Hacmi", "Buy Volume"],
  "indicator.barStats.row.sellVolume": ["Satış Hacmi", "Sell Volume"],
  "indicator.barStats.row.trades": ["İşlem", "Trades"],
  "indicator.barStats.row.liquidations": ["Likidasyon", "Liquidations"],
  "indicator.barStats.row.range": ["Aralık", "Range"],
  "indicator.barStats.row.change": ["Değişim", "Change"],
  "indicator.barStats.noRows": ["Tablo için satır seçin", "Choose rows for the table"],
};

function perBarText(key: string): string {
  const translated = tOr(key);
  const fallback = PER_BAR_FALLBACKS[key];
  if (!fallback || (translated && translated !== key && !translated.startsWith(`${key} `))) return translated;
  const lang = (chartLocale().locale() || "").toLowerCase();
  return lang === "tr" || lang.startsWith("tr-") || lang.startsWith("tr_") ? fallback[0] : fallback[1];
}

function rowLabel(metric: BarStatsRowMetric): string {
  return perBarText(`indicator.barStats.row.${metric}`);
}

function cellText(metric: BarStatsRowMetric, value: number): string {
  if (metric === "deltaPercent") return `${value.toFixed(1)}%`;
  // Cells are narrow, so drop trailing zeros: "2.00" -> "2", "1.0K" -> "1K", "10.50" -> "10.5".
  return compactNumber(value).replace(/\.?0+(?=[KMB]?$)/, "");
}

/**
 * Draws one row per selected metric and one cell per visible bar, lined up with the bars above.
 * Cells are coloured by sign and size; text is drawn only where the bar is wide enough for it,
 * so narrow bars show colour alone. A liquidation cell of a bar without liquidation
 * measurement stays empty (or shows a dash) instead of claiming zero.
 */
function drawPerBarTable(ctx: IndicatorDrawContext<BarStatsSettings>, table: BarStatsPerBarTable): void {
  const { ctx: canvas, view, rect, settings } = ctx;
  if (!table.rows.length) {
    drawIndicatorMessage(ctx, perBarText("indicator.barStats.noRows"));
    return;
  }
  const rowHeight = perBarRowHeight(settings);
  const fontSize = Math.min(numericSetting(settings, "fontSize", 12, 9, 18), rowHeight - 3);
  const textColor = stringSetting(settings, "textColor", barStatsTextColorDefault);
  const positiveColor = stringSetting(settings, "positiveColor", uiColor.buy);
  const negativeColor = stringSetting(settings, "negativeColor", uiColor.sell);
  const neutralColor = stringSetting(settings, "neutralColor", uiColor.info);
  const showLabels = boolSetting(settings, "perBarShowRowLabels", true);
  const colWidth = view.colWidth;
  // A cell needs room for about three characters before any text is worth drawing.
  const textAllowed = colWidth >= fontSize * 1.9;
  const charWidth = fontSize * 0.6;
  const left = view.area.left;
  const right = view.area.left + view.area.width;
  const top = rect.top + PER_BAR_HEADER_PX;
  canvas.save();
  canvas.beginPath();
  canvas.rect(left, rect.top, view.area.width, rect.height);
  canvas.clip();
  canvas.font = `${fontSize}px ui-sans-serif, system-ui, sans-serif`;
  canvas.textAlign = "center";
  canvas.textBaseline = "middle";
  const inset = colWidth >= 4 ? 0.5 : 0;
  for (let rowIndex = 0; rowIndex < table.rows.length; rowIndex++) {
    const row = table.rows[rowIndex];
    const y = top + rowIndex * rowHeight;
    if (y > rect.top + rect.height) break;
    const signed = SIGNED_METRICS.has(row.metric);
    const scale = row.maxAbs > 0 ? 1 / row.maxAbs : 0;
    for (let offset = 0; offset < row.values.length; offset++) {
      const x = view.xOfIndex(table.start + offset);
      if (x + colWidth < left || x > right) continue;
      const value = row.values[offset];
      if (!Number.isFinite(value)) {
        if (textAllowed && row.measured && row.measured[offset] === 0) {
          canvas.globalAlpha = 0.6;
          canvas.fillStyle = textColor;
          canvas.fillText("—", x + colWidth / 2, y + rowHeight / 2);
        }
        continue;
      }
      const color = row.metric === "liquidations"
        ? (row.buyDominant?.[offset] ? positiveColor : negativeColor)
        : row.metric === "buyVolume" ? positiveColor
        : row.metric === "sellVolume" ? negativeColor
        : signed ? (value >= 0 ? positiveColor : negativeColor)
        : neutralColor;
      canvas.globalAlpha = 0.12 + 0.6 * Math.min(1, Math.abs(value) * scale);
      canvas.fillStyle = color;
      canvas.fillRect(x + inset, y + 0.5, Math.max(1, colWidth - inset * 2), rowHeight - 1);
      if (!textAllowed) continue;
      const text = cellText(row.metric, value);
      if (text.length * charWidth + 2 > colWidth) continue;
      canvas.globalAlpha = 1;
      canvas.fillStyle = textColor;
      canvas.fillText(text, x + colWidth / 2, y + rowHeight / 2);
    }
    if (showLabels) {
      const label = rowLabel(row.metric);
      canvas.globalAlpha = 0.85;
      canvas.textAlign = "left";
      canvas.fillStyle = indicatorPaneBackgroundColor;
      canvas.fillRect(left, y, label.length * charWidth + 8, rowHeight);
      canvas.globalAlpha = 1;
      canvas.fillStyle = barStatsLabelColor;
      canvas.fillText(label, left + 4, y + rowHeight / 2);
      canvas.textAlign = "center";
    }
  }
  canvas.restore();
}

function drawBarStatsInteraction(ctx: IndicatorDrawContext<BarStatsSettings>, prepared?: IndicatorPreparedData): void {
  // The per-bar table is static and drawn with the pane; the one-line readout belongs to the other modes.
  if (stringSetting(ctx.settings, "mode", "latest") === "per-bar") return;
  const data = asBarStatsData(prepared ?? prepareBarStats(ctx));
  if (data.status !== "ok" || ctx.series.listReadonly().length === 0) return;
  const { ctx: canvas, view, rect } = ctx;
  const m = data.meta;
  const showDeltaPercent = boolSetting(ctx.settings, "showDeltaPercent", true);
  const showLiquidations = boolSetting(ctx.settings, "showLiquidations", true);
  const items = [
    [t("indicator.barStats.label.range"), m.label, stringSetting(ctx.settings, "textColor", barStatsTextColorDefault)],
    [t("indicator.barStats.label.ohlc"), `${price(m.open)} / ${price(m.high)} / ${price(m.low)} / ${price(m.close)}`, stringSetting(ctx.settings, "textColor", barStatsTextColorDefault)],
    [t("indicator.barStats.label.volume"), compactNumber(m.volume), stringSetting(ctx.settings, "textColor", barStatsTextColorDefault)],
    [t("indicator.barStats.label.delta"), `${compactNumber(m.delta)}${showDeltaPercent && m.deltaPercent !== null ? ` (${m.deltaPercent.toFixed(1)}%)` : ""}`, m.delta >= 0 ? stringSetting(ctx.settings, "positiveColor", uiColor.buy) : stringSetting(ctx.settings, "negativeColor", uiColor.sell)],
    [t("indicator.barStats.label.trades"), compactNumber(m.count), stringSetting(ctx.settings, "textColor", barStatsTextColorDefault)],
  ];
  if (showLiquidations) {
    const liquidations = m.liquidationsMeasured
      ? `${compactNumber(m.liquidationBuyVol)} / ${compactNumber(m.liquidationSellVol)}`
      : "—";
    items.push([t("indicator.barStats.label.liquidations"), liquidations, stringSetting(ctx.settings, "textColor", barStatsTextColorDefault)]);
  }
  canvas.save();
  canvas.font = `${numericSetting(ctx.settings, "fontSize", 12, 9, 18)}px ui-sans-serif, system-ui, sans-serif`;
  let x = view.area.left + 10;
  const y = rect.top + Math.min(rect.height - 10, 22);
  for (const [label, value, color] of items) {
    canvas.fillStyle = barStatsLabelColor;
    canvas.fillText(`${label}:`, x, y);
    x += canvas.measureText(`${label}: `).width;
    canvas.fillStyle = color;
    canvas.fillText(value, x, y);
    x += canvas.measureText(value).width + 22;
  }
  canvas.restore();
}

function price(value: number | null): string {
  return value == null || !Number.isFinite(value) ? "—" : value.toLocaleString(chartLocale().locale(), { maximumFractionDigits: 2 });
}

function headerLabel({ settings, prepared }: { settings: BarStatsSettings; prepared?: IndicatorPreparedData }): string {
  if (settings.showPlotLabel === false) return "";
  const data = asBarStatsData(prepared);
  const title = t("indicator.barStats.title");
  if (data.status !== "ok" || data.meta.perBar) return title;
  return `${title} · Δ ${compactNumber(data.meta.delta)} · V ${compactNumber(data.meta.volume)}`;
}

function emptyPrepared(status: "hidden" | "no-data", message: string): BarStatsPreparedData {
  return { status, points: [], range: { min: 0, max: 1 }, meta: { label: "—", open: null, high: null, low: null, close: null, volume: 0, delta: 0, deltaPercent: null, count: 0, liquidationBuyVol: 0, liquidationSellVol: 0, liquidationsMeasured: false }, message };
}

const BAR_STATS_DEFAULT_PANE_HEIGHT = 52;

const ROW_OPTIONS = [
  { label: "None", value: "none", labelKey: "indicator.barStats.row.none" },
  { label: "Volume", value: "volume", labelKey: "indicator.barStats.row.volume" },
  { label: "Delta", value: "delta", labelKey: "indicator.barStats.row.delta" },
  { label: "Delta %", value: "deltaPercent", labelKey: "indicator.barStats.row.deltaPercent" },
  { label: "Buy Volume", value: "buyVolume", labelKey: "indicator.barStats.row.buyVolume" },
  { label: "Sell Volume", value: "sellVolume", labelKey: "indicator.barStats.row.sellVolume" },
  { label: "Trades", value: "trades", labelKey: "indicator.barStats.row.trades" },
  { label: "Liquidations", value: "liquidations", labelKey: "indicator.barStats.row.liquidations" },
  { label: "Range", value: "range", labelKey: "indicator.barStats.row.range" },
  { label: "Change", value: "change", labelKey: "indicator.barStats.row.change" },
];

const PER_BAR_ONLY = { visibleWhen: { key: "mode", values: ["per-bar"] } };

function perBarRowDefaults(): Record<string, string | number | boolean> {
  const defaults: Record<string, string | number | boolean> = { perBarRowHeight: DEFAULT_PER_BAR_ROW_HEIGHT, perBarShowRowLabels: true, neutralColor: uiColor.info };
  for (let slot = 1; slot <= BAR_STATS_ROW_SLOTS; slot++) defaults[`perBarRow${slot}`] = DEFAULT_ROW_SLOTS[slot - 1] ?? "none";
  return defaults;
}

export const barStatsIndicatorDefinition: IndicatorDefinition<BarStatsSettings> = {
  type: "bar-stats",
  name: "Bar Stats",
  category: "flow",
  defaultPane: "separate",
  canOverlay: false,
  defaultPlacement: "separate-pane",
  supportedPlacements: ["separate-pane"],
  paneHeight: BAR_STATS_DEFAULT_PANE_HEIGHT,
  paneHeightForSettings: barStatsPaneHeight,
  defaultSettings: () => ({ mode: "latest", fontSize: 12, textColor: barStatsTextColorDefault, positiveColor: uiColor.buy, negativeColor: uiColor.sell, showDeltaPercent: true, showLiquidations: true, showPlotLabel: true, ...perBarRowDefaults() }),
  settingsSchema: { sections: [
    { title: "Source", titleKey: "indicator.barStats.section.source", fields: [{ kind: "select", key: "mode", label: "Mode", labelKey: "indicator.common.mode", options: [{ label: "Latest Visible Bar", value: "latest", labelKey: "indicator.barStats.mode.latest" }, { label: "Crosshair Bar", value: "crosshair", labelKey: "indicator.barStats.mode.crosshair" }, { label: "Visible Sum", value: "visible-sum", labelKey: "indicator.barStats.mode.visibleSum" }, { label: "Per Bar Table", value: "per-bar", labelKey: "indicator.barStats.mode.perBar" }], requiresRecalc: true }] },
    { title: "Table Rows", titleKey: "indicator.barStats.section.rows", fields: [
      ...Array.from({ length: BAR_STATS_ROW_SLOTS }, (_, index) => ({ kind: "select" as const, key: `perBarRow${index + 1}`, label: `Row ${index + 1}`, labelKey: `indicator.barStats.rowSlot${index + 1}`, options: ROW_OPTIONS, requiresRecalc: true, ...PER_BAR_ONLY })),
      { kind: "number" as const, key: "perBarRowHeight", label: "Row Height", labelKey: "indicator.barStats.rowHeight", min: 12, max: 28, step: 1, ...PER_BAR_ONLY },
      { kind: "boolean" as const, key: "perBarShowRowLabels", label: "Show Row Labels", labelKey: "indicator.barStats.showRowLabels", ...PER_BAR_ONLY },
    ] },
    { title: "Style", titleKey: "indicator.common.section.style", fields: [{ kind: "number", key: "fontSize", label: "Font Size", min: 9, max: 18, step: 1 }, { kind: "color", key: "textColor", label: "Text", labelKey: "indicator.barStats.textColor" }, { kind: "color", key: "positiveColor", label: "Positive Delta", labelKey: "indicator.barStats.positiveColor" }, { kind: "color", key: "negativeColor", label: "Negative Delta", labelKey: "indicator.barStats.negativeColor" }, { kind: "color", key: "neutralColor", label: "Neutral Cells", labelKey: "indicator.barStats.neutralColor", ...PER_BAR_ONLY }, { kind: "boolean", key: "showDeltaPercent", label: "Show Delta %", labelKey: "indicator.barStats.showDeltaPercent" }, { kind: "boolean", key: "showLiquidations", label: "Show Liquidations", labelKey: "indicator.barStats.showLiquidations" }, { kind: "boolean", key: "showPlotLabel", label: "Show Header Label", labelKey: "indicator.common.showPlotLabel" }] },
  ] },
  getHeaderLabel: headerLabel,
  prepareData: prepareBarStats,
  drawSubPane: drawBarStatsSubPane,
  drawInteraction: drawBarStatsInteraction,
};
