// The backend's `GET /history/trade-bars` contract, as the chart reads it (CE #533).
// The chart never calls the endpoint itself: the host's data source does the HTTP
// request and hands back the status, body and Retry-After value. This module reads
// that answer and turns wire bars into chart bars and back.
import type { FootprintBar, FootprintCell, TradeBarCloseReason } from "../types.js";
import { quantizeToStep } from "../priceStep.js";

/** Backend limits for one request. */
export const TRADE_BARS_MAX_DAYS = 3;
export const TRADE_BARS_MAX_BARS = 5000;

/** One bar on the wire. `cells` rows are `[price, buy, sell, 0, 0, fills, buyFills, sellFills]`. */
export interface TradeBarWire {
  ot: number;
  ct: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  bv: number;
  sv: number;
  n: number;
  tc: number;
  fid: number;
  lid: number;
  close: TradeBarCloseReason;
  cells: number[][];
}

export type TradeBarsDayWire =
  | { date: string; status: "complete" | "partial"; source: string; bars: number; trades: number }
  | { date: string; status: "unavailable"; reason: string };

/** The `data` object of a successful answer. */
export interface TradeBarsPage {
  market: string;
  barType: string;
  priceStep: number;
  from: number;
  to: number;
  bars: TradeBarWire[];
  days: TradeBarsDayWire[];
  degraded: boolean;
  truncated: boolean;
  /** `to` for the next, older request when `truncated`; the open time of the oldest bar returned. */
  nextTo: number | null;
  limits: { maxBars: number; maxDays: number };
}

/** The request the chart asks the host to make. */
export interface TradeBarsQuery {
  market: string;
  barType: string;
  from: number;
  to: number;
  priceStep?: number;
  signal?: AbortSignal;
}

/** What the host's HTTP call returned, unparsed beyond JSON. */
export interface TradeBarsHttpResult {
  status: number;
  body: unknown;
  /** The `Retry-After` header in seconds, when the answer had one. */
  retryAfterSeconds?: number | null;
}

/** How the chart treats one answer. */
export type TradeBarsAnswer =
  | { kind: "page"; page: TradeBarsPage }
  /** The server has trade bars off (404 TRADE_BARS_DISABLED) or does not serve this market (403). Never retried. */
  | { kind: "unsupported"; code: string; message: string }
  /** 429: try again after `retryAfterMs`. */
  | { kind: "rate-limited"; retryAfterMs: number; message: string }
  /** Any other failure. `retryable` is true for 5xx and transport errors. */
  | { kind: "error"; code: string; message: string; retryable: boolean };

/** Wait used when a 429 carries no usable Retry-After value. */
export const DEFAULT_RATE_LIMIT_RETRY_MS = 5_000;

export function classifyTradeBarsAnswer(result: TradeBarsHttpResult): TradeBarsAnswer {
  const body = asRecord(result.body);
  const error = asRecord(body?.error);
  const code = typeof error?.code === "string" ? error.code : `HTTP_${result.status}`;
  const message = typeof error?.message === "string" ? error.message : `trade bars request failed with status ${result.status}`;
  if (result.status === 200 && body?.ok === true) {
    const page = readTradeBarsPage(body.data);
    if (page) return { kind: "page", page };
    return { kind: "error", code: "INVALID_RESPONSE", message: "trade bars answer did not match the contract", retryable: false };
  }
  if (result.status === 404 && code === "TRADE_BARS_DISABLED") return { kind: "unsupported", code, message };
  if (result.status === 403 && code === "SYMBOL_NOT_ALLOWED") return { kind: "unsupported", code, message };
  if (result.status === 429) {
    const details = asRecord(error?.details);
    const seconds = firstPositive(result.retryAfterSeconds, details?.retryAfterSeconds);
    return {
      kind: "rate-limited",
      retryAfterMs: seconds === null ? DEFAULT_RATE_LIMIT_RETRY_MS : Math.ceil(seconds * 1000),
      message,
    };
  }
  return { kind: "error", code, message, retryable: result.status >= 500 || result.status === 0 };
}

/** Reads a `data` object; null when it is not a trade-bars page. */
export function readTradeBarsPage(value: unknown): TradeBarsPage | null {
  const data = asRecord(value);
  if (!data || !Array.isArray(data.bars) || !Array.isArray(data.days)) return null;
  if (typeof data.barType !== "string" || typeof data.market !== "string") return null;
  if (!isFiniteNumber(data.priceStep) || !isFiniteNumber(data.from) || !isFiniteNumber(data.to)) return null;
  const bars: TradeBarWire[] = [];
  for (const raw of data.bars) {
    const bar = readWireBar(raw);
    if (!bar) return null;
    bars.push(bar);
  }
  const limits = asRecord(data.limits);
  return {
    market: data.market,
    barType: data.barType,
    priceStep: data.priceStep,
    from: data.from,
    to: data.to,
    bars,
    days: data.days as TradeBarsDayWire[],
    degraded: data.degraded === true,
    truncated: data.truncated === true,
    nextTo: isFiniteNumber(data.nextTo) ? data.nextTo : null,
    limits: {
      maxBars: isFiniteNumber(limits?.maxBars) ? limits.maxBars : TRADE_BARS_MAX_BARS,
      maxDays: isFiniteNumber(limits?.maxDays) ? limits.maxDays : TRADE_BARS_MAX_DAYS,
    },
  };
}

const CLOSE_REASONS = new Set<string>(["threshold", "session", "open"]);

function readWireBar(value: unknown): TradeBarWire | null {
  const bar = asRecord(value);
  if (!bar) return null;
  for (const key of ["ot", "ct", "o", "h", "l", "c", "v", "bv", "sv", "n", "tc", "fid", "lid"] as const) {
    if (!isFiniteNumber(bar[key])) return null;
  }
  if (typeof bar.close !== "string" || !CLOSE_REASONS.has(bar.close) || !Array.isArray(bar.cells)) return null;
  for (const cell of bar.cells) {
    if (!Array.isArray(cell) || cell.length < 3 || !cell.every(isFiniteNumber)) return null;
  }
  return bar as unknown as TradeBarWire;
}

/** A wire bar as a chart bar. Cells are keyed by the chart's own price bins. */
export function tradeBarFromWire(wire: TradeBarWire, priceStep: number): FootprintBar {
  const cells = new Map<number, FootprintCell>();
  for (const row of wire.cells) {
    const priceBin = quantizeToStep(row[0]!, priceStep);
    const existing = cells.get(priceBin);
    const buyVol = row[1] ?? 0;
    const sellVol = row[2] ?? 0;
    const count = row[5] ?? 0;
    const buyCount = row[6] ?? 0;
    const sellCount = row[7] ?? 0;
    if (existing) {
      existing.buyVol += buyVol;
      existing.sellVol += sellVol;
      existing.count = (existing.count ?? 0) + count;
      existing.buyCount = (existing.buyCount ?? 0) + buyCount;
      existing.sellCount = (existing.sellCount ?? 0) + sellCount;
    } else {
      cells.set(priceBin, { priceBin, buyVol, sellVol, count, buyCount, sellCount });
    }
  }
  return {
    startTime: wire.ot,
    open: wire.o,
    high: wire.h,
    low: wire.l,
    close: wire.c,
    volume: wire.v,
    delta: wire.bv - wire.sv,
    count: wire.tc,
    cells,
    hasRef: true,
    completeness: wire.close === "open" ? "provisional" : "complete",
    sources: ["history"],
    cellRevision: 0,
    tradeBar: {
      openTime: wire.ot,
      closeTime: wire.ct,
      firstId: wire.fid,
      lastId: wire.lid,
      aggTrades: wire.n,
      buyVolume: wire.bv,
      sellVolume: wire.sv,
      close: wire.close,
    },
  };
}

/** A chart trade bar in the wire shape, for comparing live and history bars. */
export function tradeBarToWire(bar: FootprintBar, priceStep: number): TradeBarWire {
  const info = bar.tradeBar;
  if (!info) throw new Error("tradeBarToWire needs a trade bar");
  const step = Number.isFinite(priceStep) && priceStep > 0 ? priceStep : 1;
  const cells = [...bar.cells.values()]
    .sort((a, b) => a.priceBin - b.priceBin)
    .map((cell) => [
      priceBinKey(cell.priceBin, step) * step,
      cell.buyVol,
      cell.sellVol,
      0,
      0,
      cell.count ?? 0,
      cell.buyCount ?? 0,
      cell.sellCount ?? 0,
    ]);
  return {
    ot: info.openTime,
    ct: info.closeTime,
    o: bar.open,
    h: bar.high,
    l: bar.low,
    c: bar.close,
    v: bar.volume,
    bv: info.buyVolume,
    sv: info.sellVolume,
    n: info.aggTrades,
    tc: bar.count,
    fid: info.firstId ?? 0,
    lid: info.lastId ?? 0,
    close: info.close,
    cells,
  };
}

/** The backend's price-bin key: the nearest step when within float noise, else the floor. */
export function priceBinKey(price: number, step: number): number {
  const scaled = price / step;
  const nearest = Math.round(scaled);
  return Math.abs(scaled - nearest) <= 1e-10 * Math.max(Math.abs(scaled), 1) ? nearest : Math.floor(scaled);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function firstPositive(...values: unknown[]): number | null {
  for (const value of values) {
    if (isFiniteNumber(value) && value > 0) return value;
  }
  return null;
}
