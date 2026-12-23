// Builds tick, volume and range bars from a trade stream (CE #533).
//
// This is a port of the backend's trade-bar builder, so a bar the chart closes from
// live trades ends on the same trade as the bar `/history/trade-bars` serves:
//   - the count restarts at 00:00 UTC: the first trade of a new UTC day closes the
//     open bar as `session` and opens a new one;
//   - tick:N closes once the bar holds N aggregate trades, volume:V once its volume
//     reaches V (a trade is never split), range:R once high - low reaches R;
//   - aggregate ids must rise; a missing id counts as a gap.
// The backend refuses an out-of-order id; at the live edge such a trade is a repeat
// delivery, so it is skipped instead.
import type { AggTrade, FootprintBar, FootprintCell, TradeBarCloseReason } from "../types.js";
import { assertPriceStep, quantizeToStep } from "../priceStep.js";
import type { TradeBarType } from "./barType.js";

export const DAY_MS = 86_400_000;

export function utcDayStart(time: number): number {
  return Math.floor(time / DAY_MS) * DAY_MS;
}

/** What `push` did with one trade. */
export type TradeBarPushOutcome = "applied" | "duplicate" | "earlier-day" | "invalid" | "ignored";

/** One trade in the shape the builder reads. */
export interface TradeBarInput {
  /** Aggregate trade id, or null when the source carried none. */
  aggId: number | null;
  time: number;
  price: number;
  qty: number;
  /** Raw fills folded into this aggregate trade (at least 1). */
  fills: number;
  isBuy: boolean;
}

/** Reads a numeric aggregate id from a trade id string; null when it is not one. */
export function aggregateTradeId(id: string | undefined): number | null {
  if (typeof id !== "string" || !/^[0-9]{1,16}$/.test(id)) return null;
  const value = Number(id);
  return Number.isSafeInteger(value) ? value : null;
}

/** Turns a chart trade into builder input; liquidation prints are not aggregate trades. */
export function tradeBarInputFromAggTrade(trade: AggTrade): TradeBarInput | null {
  if (trade.liquidation === true) return null;
  const fills = Number.isSafeInteger(trade.tradeCount) && (trade.tradeCount ?? 0) > 0 ? trade.tradeCount! : 1;
  return {
    aggId: aggregateTradeId(trade.id),
    time: trade.time,
    price: trade.price,
    qty: trade.qty,
    fills,
    isBuy: trade.isBuy,
  };
}

export class TradeBarBuilder {
  readonly barType: TradeBarType;
  readonly priceStep: number;
  private dayStart: number | null = null;
  private lastAggId: number | null = null;
  private current: FootprintBar | null = null;
  private gapCount = 0;
  private tradeCount = 0;
  /** The cell the last applied trade landed in, and whether that trade created it. Render caches key on it. */
  lastCell: FootprintCell | null = null;
  lastCellCreated = false;

  constructor(barType: TradeBarType, priceStep: number) {
    this.barType = barType;
    this.priceStep = assertPriceStep(priceStep, "TradeBarBuilder priceStep");
  }

  /** Missing aggregate ids seen between applied trades. */
  get gaps(): number { return this.gapCount; }
  /** Trades applied. */
  get trades(): number { return this.tradeCount; }
  get lastId(): number | null { return this.lastAggId; }
  /** The bar still filling, if any. Its `tradeBar.close` is `open`. */
  get openBar(): FootprintBar | null { return this.current; }

  /**
   * Continues after bars the backend already built: `last` is the newest bar the
   * chart holds. An `open` bar keeps filling; a closed one only sets where the next
   * trade must start, so repeats of trades it already holds are skipped.
   */
  resumeAfter(last: FootprintBar | null | undefined): void {
    this.current = null;
    this.lastAggId = null;
    this.dayStart = null;
    const info = last?.tradeBar;
    if (!last || !info) return;
    this.lastAggId = info.lastId;
    this.dayStart = utcDayStart(info.closeTime);
    if (info.close === "open") this.current = last;
  }

  /**
   * Applies one trade. Bars it closes are appended to `closed`, oldest first: at most
   * two (a `session` close at the day boundary, then a `threshold` close of the bar
   * this trade opened, when one trade fills a whole bar).
   */
  push(trade: TradeBarInput, closed: FootprintBar[]): TradeBarPushOutcome {
    if (!Number.isFinite(trade.price) || !Number.isFinite(trade.qty) || trade.qty < 0 || !Number.isFinite(trade.time)) {
      return "invalid";
    }
    let missing = 0;
    if (trade.aggId !== null && this.lastAggId !== null) {
      if (trade.aggId <= this.lastAggId) return "duplicate";
      missing = trade.aggId - this.lastAggId - 1;
    }
    const day = utcDayStart(trade.time);
    if (this.dayStart !== null && day < this.dayStart) return "earlier-day";
    if (missing > 0) {
      this.gapCount += missing;
      // The missing trades belong to the open bar, to the bar this trade lands in, or to both.
      if (this.current !== null) this.current.completeness = "partial";
    }
    if (this.dayStart !== null && day > this.dayStart) this.closeCurrent("session", closed);
    this.dayStart = day;
    if (trade.aggId !== null) this.lastAggId = trade.aggId;
    this.tradeCount++;
    let bar = this.current;
    if (bar === null) {
      bar = openTradeBar(trade);
      this.current = bar;
      if (missing > 0) bar.completeness = "partial";
    }
    const created = addTrade(bar, trade, this.priceStep);
    this.lastCell = created.cell;
    this.lastCellCreated = created.created;
    if (reached(bar, this.barType)) this.closeCurrent("threshold", closed);
    return "applied";
  }

  /** Ends the UTC day: an unfinished bar closes as `session`. */
  finishDay(closed: FootprintBar[]): void {
    this.closeCurrent("session", closed);
  }

  private closeCurrent(reason: TradeBarCloseReason, closed: FootprintBar[]): void {
    const bar = this.current;
    if (bar === null) return;
    this.current = null;
    bar.tradeBar!.close = reason;
    if (bar.completeness !== "partial") bar.completeness = "complete";
    closed.push(bar);
  }
}

function openTradeBar(trade: TradeBarInput): FootprintBar {
  return {
    startTime: trade.time,
    open: trade.price,
    high: trade.price,
    low: trade.price,
    close: trade.price,
    volume: 0,
    delta: 0,
    count: 0,
    cells: new Map<number, FootprintCell>(),
    hasRef: true,
    completeness: "provisional",
    sources: ["live"],
    cellRevision: 0,
    tradeBar: {
      openTime: trade.time,
      closeTime: trade.time,
      firstId: trade.aggId,
      lastId: trade.aggId,
      aggTrades: 0,
      buyVolume: 0,
      sellVolume: 0,
      close: "open",
    },
  };
}

function addTrade(bar: FootprintBar, trade: TradeBarInput, step: number): { cell: FootprintCell; created: boolean } {
  const info = bar.tradeBar!;
  info.closeTime = trade.time;
  if (trade.price > bar.high) bar.high = trade.price;
  if (trade.price < bar.low) bar.low = trade.price;
  bar.close = trade.price;
  bar.volume += trade.qty;
  info.aggTrades += 1;
  bar.count += trade.fills;
  if (trade.aggId !== null) {
    if (info.firstId === null) info.firstId = trade.aggId;
    info.lastId = trade.aggId;
  }
  const bin = quantizeToStep(trade.price, step);
  let cell = bar.cells.get(bin);
  const created = cell === undefined;
  if (cell === undefined) {
    cell = { priceBin: bin, buyVol: 0, sellVol: 0, count: 0, buyCount: 0, sellCount: 0 };
    bar.cells.set(bin, cell);
  }
  cell.count = (cell.count ?? 0) + trade.fills;
  if (trade.isBuy) {
    info.buyVolume += trade.qty;
    cell.buyVol += trade.qty;
    cell.buyCount = (cell.buyCount ?? 0) + trade.fills;
  } else {
    info.sellVolume += trade.qty;
    cell.sellVol += trade.qty;
    cell.sellCount = (cell.sellCount ?? 0) + trade.fills;
  }
  bar.delta = info.buyVolume - info.sellVolume;
  bar.cellRevision = (bar.cellRevision ?? 0) + 1;
  return { cell, created };
}

export function tradeBarThresholdReached(value: number, threshold: number, scale: number): boolean {
  const tolerance = Math.min(
    Math.max(Math.abs(threshold), Math.abs(scale)) * 1e-12,
    Math.abs(threshold) * 1e-6,
  );
  return value >= threshold - tolerance;
}

function reached(bar: FootprintBar, barType: TradeBarType): boolean {
  switch (barType.kind) {
    case "tick": return bar.tradeBar!.aggTrades >= barType.count;
    case "volume": return tradeBarThresholdReached(bar.volume, barType.amount, bar.volume);
    case "range":
      return tradeBarThresholdReached(
        bar.high - bar.low,
        barType.amount,
        Math.max(Math.abs(bar.high), Math.abs(bar.low)),
      );
  }
}

/**
 * What a `FootprintSeries` needs to build trade bars. The series has no static import of
 * the builder: whoever switches it to trade bars passes this kit in (CE #533).
 */
export interface TradeBarBuilderKit {
  createBuilder(barType: TradeBarType, priceStep: number): TradeBarBuilder;
  inputFromAggTrade(trade: AggTrade): TradeBarInput | null;
}

export const tradeBarBuilderKit: TradeBarBuilderKit = Object.freeze({
  createBuilder: (barType: TradeBarType, priceStep: number) => new TradeBarBuilder(barType, priceStep),
  inputFromAggTrade: tradeBarInputFromAggTrade,
});
