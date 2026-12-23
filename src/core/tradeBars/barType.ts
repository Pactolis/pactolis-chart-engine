// Bar types for CE #533: the default time bars plus tick, volume and range bars.
// Parsing and formatting follow the backend's `/history/trade-bars` rules exactly,
// so the string a panel stores is the string the backend accepts.
//
// This module stays on the default import graph: a time chart reads its panel state
// with it. Everything else for trade bars loads on first use (`tradeBarModules`).
import type { FootprintBar } from "../types.js";

/** Most trades a tick bar may hold; the backend rejects larger values. */
export const MAX_TICK_BAR_COUNT = 1_000_000;

export type TradeBarKind = "tick" | "volume" | "range";

/** A tick, volume or range bar definition. */
export type TradeBarType =
  | { readonly kind: "tick"; readonly count: number }
  | { readonly kind: "volume"; readonly amount: number }
  | { readonly kind: "range"; readonly amount: number };

/** What a panel draws: time bars (the default) or one trade-bar type. */
export type BarType = { readonly kind: "time" } | TradeBarType;

export const TIME_BAR_TYPE: BarType = Object.freeze({ kind: "time" });

export type BarTypeParseResult =
  | { readonly ok: true; readonly barType: BarType }
  | { readonly ok: false; readonly error: string };

const KIND_ERROR = "barType must be time, tick:N, volume:V or range:R";
const AMOUNT_ERROR = "barType amount must be a positive decimal";

/**
 * Reads a stored bar type. Absent, empty and `time` mean time bars, so layouts saved
 * before CE #533 open unchanged. Anything else follows the backend parser.
 */
export function parseBarType(value: string | null | undefined): BarTypeParseResult {
  if (value === undefined || value === null) return { ok: true, barType: TIME_BAR_TYPE };
  const text = value.trim();
  if (text === "" || text === "time") return { ok: true, barType: TIME_BAR_TYPE };
  const colon = text.indexOf(":");
  if (colon < 0) return { ok: false, error: KIND_ERROR };
  const kind = text.slice(0, colon).trim();
  const amount = text.slice(colon + 1).trim();
  if (amount === "" || !/^[0-9.]+$/.test(amount)) return { ok: false, error: AMOUNT_ERROR };
  if (kind === "tick") {
    if (!/^[0-9]+$/.test(amount)) return { ok: false, error: "tick:N needs a whole number" };
    const count = Number(amount);
    if (!Number.isSafeInteger(count) || count < 1 || count > MAX_TICK_BAR_COUNT) {
      return { ok: false, error: `tick:N must be between 1 and ${MAX_TICK_BAR_COUNT}` };
    }
    return { ok: true, barType: { kind: "tick", count } };
  }
  if (kind === "volume" || kind === "range") {
    // Rust's f64 parser rejects "1.2.3" and "."; Number() agrees, and also rejects "".
    const parsed = /^(?:[0-9]+\.?[0-9]*|\.[0-9]+)$/.test(amount) ? Number(amount) : Number.NaN;
    if (!Number.isFinite(parsed) || parsed <= 0) return { ok: false, error: AMOUNT_ERROR };
    return { ok: true, barType: { kind, amount: parsed } };
  }
  return { ok: false, error: KIND_ERROR };
}

/** Like `parseBarType`, but an unreadable value falls back to time bars. */
export function barTypeOrTime(value: string | null | undefined): BarType {
  const parsed = parseBarType(value);
  return parsed.ok ? parsed.barType : TIME_BAR_TYPE;
}

/** The canonical string: `time`, `tick:N`, `volume:V` or `range:R`, as the backend prints it. */
export function formatBarType(barType: BarType): string {
  switch (barType.kind) {
    case "time": return "time";
    case "tick": return `tick:${barType.count}`;
    case "volume": return `volume:${formatAmount(barType.amount)}`;
    case "range": return `range:${formatAmount(barType.amount)}`;
  }
}

export function isTradeBarType(barType: BarType | null | undefined): barType is TradeBarType {
  return barType !== null && barType !== undefined && barType.kind !== "time";
}

export function sameBarType(a: BarType | null | undefined, b: BarType | null | undefined): boolean {
  const left = a ?? TIME_BAR_TYPE;
  const right = b ?? TIME_BAR_TYPE;
  return formatBarType(left) === formatBarType(right);
}

function formatAmount(amount: number): string {
  // Matches Rust `{}` for f64, which never uses an exponent: 100 -> "100", 1e-7 -> "0.0000001".
  const text = String(amount);
  const parts = /^(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (!parts) return text;
  const digits = parts[1] + (parts[2] ?? "");
  const point = parts[1].length + Number(parts[3]);
  if (point <= 0) return `0.${"0".repeat(-point)}${digits}`;
  return point >= digits.length
    ? digits.padEnd(point, "0")
    : `${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** Chart types that can draw trade bars. Others keep time bars. */
export const TRADE_BAR_CHART_TYPES = ["candlestick", "footprint"] as const;

export type TradeBarChartType = (typeof TRADE_BAR_CHART_TYPES)[number];

export function chartTypeSupportsTradeBars(chartType: string | undefined): chartType is TradeBarChartType {
  return chartType === "candlestick" || chartType === "footprint";
}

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

/** When a bar opened: a trade bar's first trade, or a time bar's bucket start. */
export function barOpenTime(bar: FootprintBar): number {
  return bar.tradeBar?.openTime ?? bar.startTime;
}
