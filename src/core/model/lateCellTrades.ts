// Trades that reach a bar whose footprint cells were dropped for memory (CE #857). They wait here
// for the cells to come back; an answer that already holds them must not count them again.
import type { FootprintBar, FootprintCell } from "../types.js";

/** Trades kept for one series; the oldest go first, as for deferred cells (CE #783). */
export const LATE_CELL_TRADE_CAP = 10_000;

export interface LateCellTrade {
  /** Null when the trade has no ID to compare with an answer's watermark. */
  readonly id: number | bigint | null;
  /** From another market than the one the history answers are about. */
  readonly foreign: boolean;
  readonly priceBin: number;
  readonly qty: number;
  readonly tradeCount: number;
  readonly isBuy: boolean;
  readonly liquidation: boolean;
}

/** What restored cells already hold beyond the candle on the chart. */
export interface RestoredCells {
  /** The answer holds every trade up to this ID; null when it did not say. */
  readonly through: bigint | null;
  /** Without that ID: volume in the cells that the chart has not received as trades yet. */
  ahead: number;
}

const sum = (trades: readonly LateCellTrade[]): number => trades.reduce((total, trade) => total + trade.qty, 0);
const sameVolume = (a: number, b: number): boolean => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

/**
 * An answer holds the trades up to some moment, so the missing ones are the newest. Returns the
 * shortest such tail that brings `held` closest to `total`.
 */
function missingTail(trades: readonly LateCellTrade[], held: number, total: number): readonly LateCellTrade[] {
  let from = trades.length;
  let gap = Math.abs(total - held);
  let volume = held;
  for (let i = trades.length - 1; i >= 0; i--) {
    volume += trades[i]!.qty;
    const next = Math.abs(total - volume);
    if (next < gap && !sameVolume(next, gap)) {
      from = i;
      gap = next;
    }
  }
  return trades.slice(from);
}

function cellVolumes(cells: ReadonlyMap<number, FootprintCell>): { traded: number; liquidated: number } {
  let traded = 0;
  let liquidated = 0;
  for (const cell of cells.values()) {
    traded += cell.buyVol + cell.sellVol;
    liquidated += (cell.liquidationBuyVol ?? 0) + (cell.liquidationSellVol ?? 0);
  }
  return { traded, liquidated };
}

/**
 * The trades of `late` that `incoming`'s cells lack. `through` decides where the answer names it.
 * Otherwise the volumes do: `current` is the chart's candle, which counted every late trade.
 */
function missingTrades(
  current: FootprintBar,
  incoming: FootprintBar,
  late: readonly LateCellTrade[],
  through: bigint | null,
  held: { traded: number; liquidated: number },
): LateCellTrade[] {
  const missing: LateCellTrade[] = [];
  const unproven: LateCellTrade[] = [];
  const liquidations: LateCellTrade[] = [];
  const seenIds = late.length > 1 ? new Set<number | bigint>() : null;
  for (const trade of late) {
    if (!trade.liquidation && !trade.foreign && trade.id !== null && seenIds !== null) {
      if (seenIds.has(trade.id)) continue;
      seenIds.add(trade.id);
    }
    if (trade.liquidation) liquidations.push(trade);
    else if (trade.foreign) missing.push(trade);
    else if (through !== null && trade.id !== null) {
      if (trade.id > through) missing.push(trade);
    } else unproven.push(trade);
  }
  if (unproven.length > 0) {
    if (unproven.every((trade) => trade.id !== null)) {
      unproven.sort((a, b) => (a.id! < b.id! ? -1 : a.id! > b.id! ? 1 : 0));
    }
    const known = sum(missing);
    let tail = missingTail(unproven, held.traded + known, current.volume);
    if (!sameVolume(held.traded + known + sum(tail), current.volume)) {
      // The cells never added up to the candle; the answer's own candle then says how far it reaches.
      tail = missingTail(unproven, incoming.volume + known, current.volume);
    }
    missing.push(...tail);
  }
  if (liquidations.length > 0) {
    const total = (current.liquidationBuyVol ?? 0) + (current.liquidationSellVol ?? 0);
    missing.push(...missingTail(liquidations, held.liquidated, total));
  }
  return missing;
}

/** Counts one trade into `cell`. */
function addTradeToCell(cell: FootprintCell, { qty, tradeCount, isBuy, liquidation }: LateCellTrade): void {
  if (liquidation) {
    if (isBuy) cell.liquidationBuyVol = (cell.liquidationBuyVol ?? 0) + qty;
    else cell.liquidationSellVol = (cell.liquidationSellVol ?? 0) + qty;
    return;
  }
  cell.count = (cell.count ?? 0) + tradeCount;
  if (isBuy) {
    cell.buyCount = (cell.buyCount ?? 0) + tradeCount;
    cell.buyVol += qty;
  } else {
    cell.sellCount = (cell.sellCount ?? 0) + tradeCount;
    cell.sellVol += qty;
  }
}

export function emptyCell(priceBin: number): FootprintCell {
  return { priceBin, buyVol: 0, sellVol: 0, count: 0, buyCount: 0, sellCount: 0, liquidationBuyVol: 0, liquidationSellVol: 0 };
}

/**
 * `incoming`'s cells with the late trades they lack, and what the result holds. The answer's own
 * map is returned when it lacks nothing and never changed otherwise.
 */
export function completeRestoredCells(
  current: FootprintBar,
  incoming: FootprintBar,
  late: readonly LateCellTrade[],
  through: bigint | null,
): { cells: Map<number, FootprintCell>; restored: RestoredCells; missing: readonly LateCellTrade[] } {
  const held = cellVolumes(incoming.cells);
  const missing = missingTrades(current, incoming, late, through, held);
  let cells = incoming.cells;
  if (missing.length > 0) {
    cells = new Map(incoming.cells);
    const own = new Set<number>();
    for (const trade of missing) {
      const { priceBin } = trade;
      if (!own.has(priceBin)) {
        own.add(priceBin);
        const cell = cells.get(priceBin);
        cells.set(priceBin, cell ? { ...cell } : emptyCell(priceBin));
      }
      addTradeToCell(cells.get(priceBin)!, trade);
    }
  }
  const traded = held.traded + sum(missing.filter((trade) => !trade.liquidation));
  const ahead = through === null && !sameVolume(traded, current.volume) ? Math.max(0, traded - current.volume) : 0;
  return { cells, restored: { through, ahead }, missing };
}

/** Whether `restored` already counts a trade that arrives now; without an ID to go by, uses up its volume. */
export function restoredCellsHold(restored: RestoredCells, trade: Pick<LateCellTrade, "id" | "foreign" | "qty" | "liquidation">): boolean {
  if (trade.liquidation || trade.foreign) return false;
  if (restored.through !== null) return trade.id !== null && trade.id <= restored.through;
  if (restored.ahead < trade.qty && !sameVolume(restored.ahead, trade.qty)) return false;
  restored.ahead = Math.max(0, restored.ahead - trade.qty);
  return true;
}
