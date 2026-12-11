import { barTypeOrTime, isTradeBarType, type TradeBarType } from "./barType.js";

// What works on tick, volume and range bars (CE #533). These bars have no fixed
// duration, so anything that lines data up by clock time is switched off in that
// mode and reported as unsupported, never drawn at a wrong position.

/** Chart types that can draw trade bars. Others keep time bars. */
export const TRADE_BAR_CHART_TYPES = ["candlestick", "footprint"] as const;

export type TradeBarChartType = (typeof TRADE_BAR_CHART_TYPES)[number];

export function chartTypeSupportsTradeBars(chartType: string | undefined): chartType is TradeBarChartType {
  return chartType === "candlestick" || chartType === "footprint";
}

/** Why an indicator or overlay is off in trade-bar mode. */
export type TradeBarUnsupportedReason =
  /** Reads a series that the backend serves per time bucket (open interest, funding, positioning). */
  | "time-series-data"
  /** Groups bars by sessions or calendar periods. */
  | "session"
  /** Lines data up by elapsed time inside a bar. */
  | "time-alignment";

/** Indicators that are off in trade-bar mode, with the reason. Every other indicator works on bar index. */
export const TRADE_BAR_UNSUPPORTED_INDICATORS: Readonly<Record<string, TradeBarUnsupportedReason>> = Object.freeze({
  "cross-exchange-open-interest": "time-series-data",
  "funding-regime": "time-series-data",
  "futures-positioning": "time-series-data",
  liquidations: "time-series-data",
  "liquidation-profile": "time-series-data",
  "new-money": "time-series-data",
  "whale-vs-crowd": "time-series-data",
  "options-expected-move": "time-series-data",
  "volume-profile": "session",
  vwap: "session",
  "live-trade-bubbles": "time-alignment",
});

/** Chart overlays that are off in trade-bar mode. */
export type TradeBarOverlay = "sessions" | "funding" | "open-interest" | "orderbook-heatmap";

export const TRADE_BAR_UNSUPPORTED_OVERLAYS: Readonly<Record<TradeBarOverlay, TradeBarUnsupportedReason>> = Object.freeze({
  sessions: "session",
  funding: "time-series-data",
  "open-interest": "time-series-data",
  "orderbook-heatmap": "time-alignment",
});

/**
 * Whether an indicator runs on trade bars. `settings` lets a setting that needs clock
 * time switch it off: a moving average with a daily or weekly line reads candles of that
 * timeframe by time, so it is off while any line uses one.
 */
export function tradeBarIndicatorSupport(
  type: string,
  settings?: unknown,
): { supported: true } | { supported: false; reason: TradeBarUnsupportedReason } {
  const reason = Object.hasOwn(TRADE_BAR_UNSUPPORTED_INDICATORS, type) ? TRADE_BAR_UNSUPPORTED_INDICATORS[type] : undefined;
  if (reason !== undefined) return { supported: false, reason };
  if (type === "moving-average" && hasHigherTimeframeLine(settings)) return { supported: false, reason: "time-alignment" };
  return { supported: true };
}

function hasHigherTimeframeLine(settings: unknown): boolean {
  const value = settings as { lines?: unknown; sourceTimeframe?: unknown } | null | undefined;
  if (!value) return false;
  // Older saved settings keep one source timeframe for every line.
  if (!Array.isArray(value.lines)) return value.sourceTimeframe === "daily" || value.sourceTimeframe === "weekly";
  return value.lines.some((line) => {
    const entry = line as { timeframe?: unknown; enabled?: unknown } | null;
    return entry?.enabled !== false && (entry?.timeframe === "daily" || entry?.timeframe === "weekly");
  });
}

/** The message an unsupported indicator shows in its header. */
export const TRADE_BAR_UNSUPPORTED_MESSAGE = "Not supported on tick, volume or range bars";

/**
 * The trade-bar type a panel draws, or null for time bars: the saved `barType` when it
 * parses to tick, volume or range and the chart type can draw it. Anything else, an old
 * layout without the field or an invalid value included, is time.
 */
export function panelTradeBarType(chartType: string | undefined, barType: string | undefined): TradeBarType | null {
  if (!chartTypeSupportsTradeBars(chartType)) return null;
  const resolved = barTypeOrTime(barType);
  return isTradeBarType(resolved) ? resolved : null;
}
