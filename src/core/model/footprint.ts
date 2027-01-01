// Aggregates raw trades into footprint bars (time bucket x price bin).
import type { AggTrade, FootprintBar, FootprintCell } from "../types.js";
import { WEEK_MS, bucketEnd, bucketStart, monthSpan, projectBarOffset, projectBarTime } from "../time.js";
import { enforceFootprintPolicy, footprintEnabledAt } from "../footprintPolicy.js";
import { DataContractError, tradeFingerprint, validateBar, validateTrade } from "../dataContracts.js";
import { addDeltaBySize } from "../analysis/calc/ta.js";
import { assertPriceStep, quantizeToStep } from "../priceStep.js";
import { getFootprintSupport } from "../syncAllowlist.js";
import {
  LATE_CELL_TRADE_CAP,
  completeRestoredCells,
  emptyCell,
  restoredCellsHold,
  type LateCellTrade,
  type RestoredCells,
} from "./lateCellTrades.js";
import { RecentTradeIds, payloadFlags } from "./recentTradeIds.js";
import type { TradeBarBuilder, TradeBarBuilderKit, TradeBarInput } from "../tradeBars/tradeBarBuilder.js";
import { sameBarType, type TradeBarType } from "../tradeBars/barType.js";

/** Live trades a trade-bar series keeps while it waits for its first history page (CE #533). */
export const TRADE_BAR_PENDING_TRADE_CAP = 100_000;

function normalizeBarCellsToPriceStep(bar: FootprintBar, priceStep: number): FootprintBar {
  if (!bar.cells || bar.cells.size === 0) return bar;
  let aligned = true;
  for (const [key, cell] of bar.cells) {
    if (!Number.isFinite(cell.priceBin) || !Number.isFinite(key)) {
      throw new DataContractError("INVALID_CELL_PRICE_BIN", "Cell priceBin must be finite");
    }
    const quantized = quantizeToStep(cell.priceBin, priceStep);
    if (key !== quantized || cell.priceBin !== quantized) {
      aligned = false;
      break;
    }
  }
  if (aligned) return bar;
  const rebinned = new Map<number, FootprintCell>();
  for (const [key, cell] of bar.cells) {
    if (!Number.isFinite(cell.priceBin) || !Number.isFinite(key)) {
      throw new DataContractError("INVALID_CELL_PRICE_BIN", "Cell priceBin must be finite");
    }
    const quantized = quantizeToStep(cell.priceBin, priceStep);
    const existing = rebinned.get(quantized);
    if (!existing) {
      const copy: FootprintCell = {
        priceBin: quantized,
        buyVol: cell.buyVol,
        sellVol: cell.sellVol,
      };
      if (cell.count !== undefined) copy.count = cell.count;
      if (cell.buyCount !== undefined) copy.buyCount = cell.buyCount;
      if (cell.sellCount !== undefined) copy.sellCount = cell.sellCount;
      if (cell.liquidationBuyVol !== undefined) copy.liquidationBuyVol = cell.liquidationBuyVol;
      if (cell.liquidationSellVol !== undefined) copy.liquidationSellVol = cell.liquidationSellVol;
      rebinned.set(quantized, copy);
    } else {
      existing.buyVol += cell.buyVol;
      existing.sellVol += cell.sellVol;
      if (existing.count !== undefined || cell.count !== undefined) {
        existing.count = (existing.count ?? 0) + (cell.count ?? 0);
      }
      if (existing.buyCount !== undefined || cell.buyCount !== undefined) {
        existing.buyCount = (existing.buyCount ?? 0) + (cell.buyCount ?? 0);
      }
      if (existing.sellCount !== undefined || cell.sellCount !== undefined) {
        existing.sellCount = (existing.sellCount ?? 0) + (cell.sellCount ?? 0);
      }
      if (existing.liquidationBuyVol !== undefined || cell.liquidationBuyVol !== undefined) {
        existing.liquidationBuyVol = (existing.liquidationBuyVol ?? 0) + (cell.liquidationBuyVol ?? 0);
      }
      if (existing.liquidationSellVol !== undefined || cell.liquidationSellVol !== undefined) {
        existing.liquidationSellVol = (existing.liquidationSellVol ?? 0) + (cell.liquidationSellVol ?? 0);
      }
    }
  }
  return { ...bar, cells: rebinned };
}

function indexRepairTailByBucket(
  buckets: readonly number[],
  intervalMs: number,
  watermark: bigint,
  tail: readonly AggTrade[],
): Map<number, Set<string>> {
  const byBucket = new Map<number, Set<string>>();
  for (let i = 0; i < buckets.length; i++) {
    byBucket.set(buckets[i]!, new Set<string>());
  }
  if (buckets.length === 0 || tail.length === 0) return byBucket;
  for (let i = 0; i < tail.length; i++) {
    const trade = tail[i]!;
    if (trade.liquidation === true) continue;
    const seen = byBucket.get(bucketStart(trade.time, intervalMs));
    if (seen === undefined) continue;
    const id = exactTradeId(trade.id);
    if (id !== null && id > watermark) markTailConsumed(seen, id, true, true);
  }
  return byBucket;
}

/** Fixed-capacity O(1) FIFO ring buffer keeping the newest `cap` entries without `Array.shift()`. */
interface BoundedTradeRing<T> {
  items: T[];
  head: number;
}

function createBoundedTradeRing<T>(): BoundedTradeRing<T> {
  return { items: [], head: 0 };
}

function pushBoundedTradeRing<T>(ring: BoundedTradeRing<T>, value: T, cap: number): boolean {
  if (ring.items.length < cap) {
    ring.items.push(value);
    return false;
  }
  ring.items[ring.head] = value;
  ring.head++;
  if (ring.head >= cap) ring.head = 0;
  return true;
}

function forEachBoundedTradeRing<T>(ring: BoundedTradeRing<T>, visit: (item: T) => void): void {
  const len = ring.items.length;
  if (len === 0) return;
  if (ring.head === 0) {
    for (let i = 0; i < len; i++) visit(ring.items[i]!);
    return;
  }
  for (let i = ring.head; i < len; i++) visit(ring.items[i]!);
  for (let i = 0; i < ring.head; i++) visit(ring.items[i]!);
}

/** Aggregate trades a trade-bar series never received (CE #731). */
export interface TradeBarGap {
  /** Last aggregate id before the gap, and the first one after it. */
  readonly afterId: number;
  readonly beforeId: number;
  /**
   * Open time of the bar the gap starts in: bars from here on are wrong until they are
   * loaded again. Null when the series was built without history, so all of it is.
   */
  readonly from: number | null;
}

/** True when the bars hold every trade from their first one to past the gap, with no hole of their own. */
function reachesPastGap(bars: readonly FootprintBar[], gap: TradeBarGap): boolean {
  let previousId: number | null = null;
  for (const bar of bars) {
    const { firstId, lastId, aggTrades } = bar.tradeBar!;
    if (firstId === null || lastId === null || lastId - firstId + 1 !== aggTrades) return false;
    if (previousId !== null && firstId !== previousId + 1) return false;
    previousId = lastId;
  }
  return previousId !== null && previousId >= gap.beforeId - 1;
}

/** Cells by bar start; the owner changes them in place and reports it to the series (CE #804). */
export type HostCellSource = ReadonlyMap<number, { readonly cells: Map<number, FootprintCell> }>;

/** Tick, volume or range bar state of a series (CE #533). */
interface TradeBarMode {
  readonly barType: TradeBarType;
  /** The builder code, injected by whoever switched the series; null until it has loaded. */
  kit: TradeBarBuilderKit | null;
  builder: TradeBarBuilder | null;
  /** True until the first history page arrives or the caller starts live-only. */
  awaitingHistory: boolean;
  /** Bars were started from live trades alone, so their boundaries may differ from the backend's. */
  liveOnly: boolean;
  /** The oldest gap no loaded page has covered yet. */
  gap: TradeBarGap | null;
  /** Live trades seen while awaiting history or since `gap`, replayed onto the next page. */
  pending: BoundedTradeRing<TradeBarInput>;
  /** Live trades seen before the builder code was attached, copied as they came. */
  held: BoundedTradeRing<AggTrade>;
  /** Trades dropped from `pending` or `held` because the cap was full. */
  droppedPending: number;
  readonly closedScratch: FootprintBar[];
}

export interface FootprintConfig {
  intervalMs: number;
  priceStep: number;
  referenceMarket?: string;
  pricePrecision?: number;
}

export interface ReplaceRangeOptions {
  preserveCells?: boolean;
}

export interface ReassertOHLCOptions {
  close?: number;
  preferIncomingClose?: boolean;
  observedAt?: number;
}

interface CarriedCells {
  cells: Map<number, FootprintCell>;
  liquidationBuyVol: number;
  liquidationSellVol: number;
  deltaBySize: number[] | undefined;
}

/** A decimal aggTrade ID: a number while it is exact (up to 15 digits), a bigint beyond that. */
type TradeId = number | bigint;

interface RepairOwnership {
  watermark: bigint;
  seenTailIds: Set<string>;
}

interface RefTradeOrder {
  time: number;
  sequence: number | null;
  id: TradeId | null;
}

/**
 * The earliest and the latest reference print of a bucket. `first` and `last` are two
 * objects the bounds own and update in place, never shared with each other or with a trade.
 */
interface RefTradeBounds {
  first: RefTradeOrder;
  last: RefTradeOrder;
  authoritativeOpen: boolean;
}

function carryCells(bar: FootprintBar, carried: Map<number, CarriedCells>): FootprintBar {
  if (bar.cells.size > 0) return bar;
  const previous = carried.get(bar.startTime);
  if (!previous || previous.cells.size === 0) return bar;
  return {
    ...bar,
    cells: previous.cells,
    liquidationBuyVol: previous.liquidationBuyVol,
    liquidationSellVol: previous.liquidationSellVol,
    deltaBySize: previous.deltaBySize,
  };
}

export interface AddTradesProgress {
  done: number;
  total: number;
  bars: number;
  recentTrades: number;
  elapsedMs: number;
}

export interface AddTradesOptions {
  dedupe?: boolean;
  /** Remember trade identities even when a repair replay intentionally bypasses deduplication. */
  remember?: boolean;
  progressEvery?: number;
  onProgress?: (progress: AddTradesProgress) => void;
}

const BASIS_ALPHA = 0.1;
const MAX_TICK_DEV = 0.003;
const OUTLIER_CONFIRM = 3;
const MAX_REPAIR_OWNED_BUCKETS = 32;
/**
 * Upper bound on bars one series retains while trades keep opening new buckets on an
 * open chart. History loads `runtimeConfig.targetBars` (default 4_000) and the view
 * shows at most MAX_VISIBLE_BARS (4_000), so this leaves an order of magnitude of
 * headroom and only ever drops the oldest bars once a chart has been left open long
 * enough to accumulate far more than it can load or display.
 */
export const MAX_SERIES_BARS = 50_000;
/**
 * Default global cap on retained footprint cells across one series.
 * At ~100–120 cells/bar on a 4,000-bar chart this retains all 4,000 bars with 0 evictions
 * while bounding memory on 12,000–43,200-bar histories.
 */
export const MAX_SERIES_FOOTPRINT_CELLS = 480_000;
/** Number of newest bars (including the open tail bar) never eligible for cell eviction. */
export const FOOTPRINT_EVICTION_PROTECTED_TAIL_BARS = 200;

function computeBarPocPrice(cells: ReadonlyMap<number, FootprintCell>): number | undefined {
  let pocPrice: number | undefined;
  let pocVol = -1;
  for (const cell of cells.values()) {
    const vol = cell.buyVol + cell.sellVol;
    if (vol > pocVol || (vol === pocVol && pocPrice !== undefined && cell.priceBin < pocPrice)) {
      pocVol = vol;
      pocPrice = cell.priceBin;
    }
  }
  return pocPrice;
}

function barPriceFieldsEqual(a: FootprintBar, b: FootprintBar): boolean {
  return a.startTime === b.startTime
    && a.open === b.open
    && a.high === b.high
    && a.low === b.low
    && a.close === b.close
    && a.volume === b.volume
    && a.delta === b.delta
    && a.count === b.count;
}
const DECIMAL_TRADE_ID = /^(0|[1-9][0-9]*)$/;
const MAX_U64 = 18_446_744_073_709_551_615n;
/** Decimal IDs up to this many digits stay below 2^53, so a number holds them exactly. */
const MAX_NUMBER_ID_DIGITS = 15;
const DEDUP_MIN_RETENTION_MS = 60_000;
const DEDUP_MAX_RETENTION_MS = 120_000;
/**
 * Markets whose trade IDs are exchange aggTrade IDs that only grow (Binance spot and
 * futures). Other venues' IDs, decimal or not, carry no order a pruning floor can use.
 */
const MONOTONIC_TRADE_ID_MARKET = /^BINANCE(_FUTURES)?:/;
/** What `repairOwnedRemainder` answers with: the components of a trade that may still be applied. */
const REMAINDER_CANDLE = 1;
const REMAINDER_FOOTPRINT = 2;

interface RecentTrade {
  time: number;
  /**
   * Payload of an identified trade (`price`, `qty`, `tradeCount`, `flags`), compared when
   * the same identity is delivered again.
   */
  price?: number;
  qty?: number;
  tradeCount?: number;
  flags?: number;
  /** Market and aggTrade ID of an identified normal trade on a monotonic-ID market. */
  market?: string;
  id?: TradeId;
}

export function identifiedPayload(trade: AggTrade): string {
  return `${trade.time}|${trade.price}|${trade.qty}|${trade.tradeCount ?? 1}|${trade.isBuy ? 1 : 0}|${trade.liquidation ? 1 : 0}`;
}

/**
 * Whether `seen` holds the payload `identifiedPayload(trade)` spells out. Both come from
 * validated trades, whose time, price and quantity are finite, so two payloads are the same
 * string exactly when their fields are the same numbers; comparing the fields spares a
 * string per trade that the live path would only ever look at on a repeat.
 */
function samePayload(seen: RecentTrade, trade: AggTrade): boolean {
  return seen.time === trade.time
    && seen.price === trade.price
    && seen.qty === trade.qty
    && seen.tradeCount === (trade.tradeCount ?? 1)
    && seen.flags === payloadFlags(trade);
}

/** The number a canonical decimal trade ID of at most 15 digits stands for, or -1 for any other ID. */
function plainTradeId(value: unknown): number {
  if (typeof value !== "string") return -1;
  const length = value.length;
  if (length === 0 || length > MAX_NUMBER_ID_DIGITS) return -1;
  let parsed = 0;
  for (let i = 0; i < length; i++) {
    const digit = value.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) return -1;
    parsed = parsed * 10 + digit;
  }
  // No leading zeros, as DECIMAL_TRADE_ID requires.
  return length > 1 && value.charCodeAt(0) === 48 ? -1 : parsed;
}

function exactTradeId(value: unknown): TradeId | null {
  const plain = plainTradeId(value);
  if (plain >= 0) return plain;
  if (typeof value !== "string" || value.length <= MAX_NUMBER_ID_DIGITS || value.length > 20) return null;
  if (!DECIMAL_TRADE_ID.test(value)) return null;
  const parsed = BigInt(value);
  return parsed <= MAX_U64 ? parsed : null;
}

/** Tail IDs are tracked per component (`c:` candle, `f:` footprint). */
function markTailConsumed(seen: Set<string>, id: TradeId, candle: boolean, footprint: boolean): void {
  const key = id.toString();
  if (candle) seen.add(`c:${key}`);
  if (footprint) seen.add(`f:${key}`);
}

/** Overwrite `target` with the order of `trade`: its time, then its source sequence, then its ID. */
function fillTradeOrder(target: RefTradeOrder, trade: AggTrade): RefTradeOrder {
  target.time = trade.time;
  target.sequence = Number.isSafeInteger(trade.sourceSequence) ? trade.sourceSequence! : null;
  target.id = exactTradeId(trade.id);
  return target;
}

function copyTradeOrder(order: RefTradeOrder): RefTradeOrder {
  return { time: order.time, sequence: order.sequence, id: order.id };
}

function assignTradeOrder(target: RefTradeOrder, order: RefTradeOrder): void {
  target.time = order.time;
  target.sequence = order.sequence;
  target.id = order.id;
}

function compareTradeOrder(left: RefTradeOrder, right: RefTradeOrder): number {
  if (left.time !== right.time) return left.time < right.time ? -1 : 1;
  if (left.sequence !== null && right.sequence !== null && left.sequence !== right.sequence) {
    return left.sequence < right.sequence ? -1 : 1;
  }
  if (left.id !== null && right.id !== null && left.id !== right.id) return left.id < right.id ? -1 : 1;
  return 0;
}

export class FootprintSeries {
  private readonly bars = new Map<number, FootprintBar>();
  private order: number[] = [];

  private referenceMarket?: string;
  private refPrice: number | undefined;
  private refRejectStreak = 0;
  private readonly basis = new Map<string, number>();
  private revisionValue = 0;
  private structureRevisionValue = 0;
  private nonTailRevisionValue = 0;
  private cellsRevisionValue = 0;
  private nonTailCellsRevisionValue = 0;
  private priceRevisionValue = 0;
  private maxFootprintCellsValue = MAX_SERIES_FOOTPRINT_CELLS;
  private totalFootprintCellsValue = 0;
  private readonly evictedCellBarStarts = new Set<number>();
  /** Trades that reached an evicted bar, by its start; its cells stay empty until all of them are back (CE #857). */
  private readonly lateCellTrades = new Map<number, LateCellTrade[]>();
  private lateCellTradeCount = 0;
  /** By `cells` map, so that it follows restored cells from bar to bar and ends with them. */
  private readonly restoredCells = new WeakMap<FootprintBar["cells"], RestoredCells>();
  private cellAccessSeq = 0;
  private readonly barCellAccessSeq = new Map<number, number>();
  private historicalMutationRevisionValue = 0;
  private prevTailMutationRevisionValue = 0;
  private prevTailMutationEpochValue = 0;
  private prevTailMutationStartTimeValue = Number.NaN;
  private headEvictionCountValue = 0;
  private orderedSnapshotStructureRevision = -1;
  private orderedSnapshot: readonly FootprintBar[] = [];
  private pricePrecisionExplicit: boolean;
  /** Applied trades by fingerprint: those without an ID, with an ID that is not a plain number, or from a market `recentTradeIds` does not keep. */
  private readonly recentTrades = new Map<string, RecentTrade>();
  /** Applied trades whose ID is a plain number, by market and ID. */
  private readonly recentTradeIds = new RecentTradeIds((market) => MONOTONIC_TRADE_ID_MARKET.test(market));
  private nextRecentTradesPruneAt = 0;
  /**
   * Per monotonic-ID market, the highest aggTrade ID evicted from the dedup memory. Those
   * IDs only grow, so a normal trade at or below it was already applied and is a late
   * re-delivery; without this floor it would be counted a second time. Other markets
   * keep the bounded-window dedup only.
   */
  private readonly prunedTradeIdFloor = new Map<string, TradeId>();
  private resetEpochValue = 0;
  private identityConflictCountValue = 0;
  private readonly repairOwnership = new Map<number, RepairOwnership>();
  private readonly repairFences = new Map<number, RepairOwnership>();
  private readonly repairBarriers = new Set<number>();
  private readonly refTradeBounds = new Map<number, RefTradeBounds>();
  /** The order of the trade being applied; bounds copy from it, so a trade allocates no order object. */
  private readonly tradeOrderScratch: RefTradeOrder = { time: 0, sequence: null, id: null };
  /** Non-null while the series holds tick, volume or range bars (CE #533). */
  private tradeBarMode: TradeBarMode | null = null;
  /** Cells the host supplies, by bar (CE #804). While set, time bars take their cells from here only. */
  private hostCells: HostCellSource | null = null;
  private onHostGridChange: (() => void) | null = null;

  constructor(private readonly cfg: FootprintConfig) {
    assertPriceStep(cfg.priceStep, "FootprintSeries priceStep");
    this.referenceMarket = cfg.referenceMarket;
    this.pricePrecisionExplicit = cfg.pricePrecision !== undefined;
  }

  get config(): FootprintConfig { return this.cfg; }
  get revision(): number { return this.revisionValue; }
  get structureRevision(): number { return this.structureRevisionValue; }
  get nonTailRevision(): number { return this.nonTailRevisionValue; }
  /** Advances whenever bar cell maps or cell contents change. */
  get cellsRevision(): number { return this.cellsRevisionValue; }
  /** Advances when non-tail bar cells change or cells are evicted/restored (stable across live tail ticks). */
  get nonTailCellsRevision(): number { return this.nonTailCellsRevisionValue; }
  /** Advances when bar OHLCV/delta/count/structure changes; unchanged by cell-only loads or eviction. */
  get priceRevision(): number { return this.priceRevisionValue; }
  /** Configured global cap on retained footprint cells across this series. */
  get maxFootprintCells(): number { return this.maxFootprintCellsValue; }
  /** Total number of `FootprintCell` entries currently retained across all bars in this series. */
  get totalFootprintCells(): number { return this.totalFootprintCellsValue; }
  /** Number of bars whose cells were evicted to stay within `maxFootprintCells`. */
  get evictedCellBarCount(): number { return this.evictedCellBarStarts.size; }

  /** Overrides the global footprint cell budget (`Infinity` disables eviction). */
  setMaxFootprintCells(limit: number): void {
    this.maxFootprintCellsValue = Number.isFinite(limit) && limit >= 0
      ? Math.floor(limit)
      : Number.POSITIVE_INFINITY;
  }

  /** True when `startTime`'s cells were dropped for memory bounds (not missing upstream). */
  isBarCellsEvicted(startTime: number): boolean {
    return this.evictedCellBarStarts.has(startTime);
  }

  /** True when any bar with `from <= startTime <= to` currently has memory-evicted cells. */
  hasEvictedCellsInRange(from: number, to: number): boolean {
    if (this.evictedCellBarStarts.size === 0 || !(to >= from)) return false;
    for (const start of this.evictedCellBarStarts) {
      if (start >= from && start <= to) return true;
    }
    return false;
  }

  /** Merged `[from, to]` sub-ranges covering only bars with memory-evicted cells in `[from, to]`. */
  evictedCellRangesIn(from: number, to: number): Array<{ from: number; to: number }> {
    if (this.evictedCellBarStarts.size === 0 || !(to >= from)) return [];
    const hits: number[] = [];
    for (const start of this.evictedCellBarStarts) {
      if (start >= from && start <= to) hits.push(start);
    }
    if (hits.length === 0) return [];
    hits.sort((a, b) => a - b);
    const step = Math.max(1, this.cfg.intervalMs);
    const ranges: Array<{ from: number; to: number }> = [];
    let rangeStart = hits[0]!;
    let rangeEnd = hits[0]!;
    for (let i = 1; i < hits.length; i++) {
      const t = hits[i]!;
      if (t - rangeEnd <= step) {
        rangeEnd = t;
      } else {
        ranges.push({ from: rangeStart, to: rangeEnd });
        rangeStart = t;
        rangeEnd = t;
      }
    }
    ranges.push({ from: rangeStart, to: rangeEnd });
    return ranges;
  }

  /**
   * Restores only `cells` (plus `pocPrice` and `cellRevision`) onto existing bars without
   * mutating OHLCV, volume, delta, count, completeness, sources, or bar boundaries.
   * Leaves `priceRevision` and `structureRevision` unchanged.
   * When `options.maxCells` is provided, stops adding bars once adding the next bar would
   * exceed that cap, leaving remaining bars marked in `evictedCellBarStarts`.
   * Trades that came while a bar had no cells are added unless the answer holds them: up to the
   * trade ID in `options.through`, by bar start, or as far as its volume tells (CE #857).
   */
  restoreBarCells(
    bars: readonly FootprintBar[],
    options?: { maxCells?: number; through?: ReadonlyMap<number, bigint> },
  ): number {
    if (this.tradeBarMode !== null || bars.length === 0) return 0;
    const maxCells = options?.maxCells;
    const enforceCap = typeof maxCells === "number" && Number.isFinite(maxCells) && maxCells >= 0;
    const lastStart = this.order[this.order.length - 1];
    let restored = 0;
    let nonTailChanged = false;
    for (const incoming of bars) {
      if (!incoming.cells || incoming.cells.size === 0) continue;
      const bar = this.bars.get(incoming.startTime);
      if (!bar) continue;
      const { cells, restored: held } = this.completedCells(bar, incoming, options?.through);
      const prevSize = bar.cells?.size ?? 0;
      const nextSize = cells.size;
      const projected = Math.max(0, this.totalFootprintCellsValue - prevSize + nextSize);
      if (enforceCap && projected > maxCells!) continue;
      this.totalFootprintCellsValue = projected;
      bar.cells = cells;
      if (held.through !== null || held.ahead > 0) this.restoredCells.set(cells, held);
      const poc = computeBarPocPrice(cells);
      if (poc !== undefined) bar.pocPrice = poc;
      bar.cellRevision = (bar.cellRevision ?? 0) + 1;
      bumpFootprintBarKeysRevision(bar);
      this.forgetEviction(incoming.startTime);
      if (incoming.startTime !== lastStart) nonTailChanged = true;
      restored++;
    }
    if (restored === 0) return 0;
    this.revisionValue++;
    this.cellsRevisionValue++;
    if (nonTailChanged) this.nonTailCellsRevisionValue++;
    return restored;
  }

  /** `bars` as `restoreBarCells` would store them, for a reader that keeps cells of its own (replay). */
  withLateCellTrades(bars: readonly FootprintBar[], through?: ReadonlyMap<number, bigint>): readonly FootprintBar[] {
    if (this.lateCellTrades.size === 0) return bars;
    return bars.map((incoming) => {
      const bar = this.lateCellTrades.has(incoming.startTime) ? this.bars.get(incoming.startTime) : undefined;
      if (!bar) return incoming;
      const { cells, missing } = this.completedCells(bar, incoming, through);
      if (missing.length === 0) return incoming;
      const pocPrice = computeBarPocPrice(cells);
      let completedVol = 0;
      for (const cell of cells.values()) completedVol += cell.buyVol + cell.sellVol;
      const eps = Math.max(1e-9, Math.abs(completedVol) * 1e-9);
      const deficit = completedVol - incoming.volume;
      if (deficit <= eps) {
        // Candle already holds the completed cell volume (only cells lagged behind).
        return { ...incoming, cells, ...(pocPrice !== undefined ? { pocPrice } : {}) };
      }
      const nonLiq = missing.filter((trade) => !trade.liquidation);
      let missingVol = 0;
      for (const trade of nonLiq) missingVol += trade.qty;
      let toAdd: readonly LateCellTrade[];
      if (Math.abs(missingVol - deficit) <= eps) {
        toAdd = nonLiq;
      } else {
        let from = nonLiq.length;
        let gap = Math.abs(deficit);
        let acc = 0;
        for (let i = nonLiq.length - 1; i >= 0; i--) {
          acc += nonLiq[i].qty;
          const next = Math.abs(deficit - acc);
          if (next < gap && next + eps < gap) {
            from = i;
            gap = next;
          }
        }
        toAdd = nonLiq.slice(from);
      }
      let { volume, delta, count } = incoming;
      let liquidationBuyVol = incoming.liquidationBuyVol ?? 0;
      let liquidationSellVol = incoming.liquidationSellVol ?? 0;
      let hasLiq = incoming.liquidationBuyVol !== undefined || incoming.liquidationSellVol !== undefined;
      for (const trade of toAdd) {
        volume += trade.qty;
        delta += trade.isBuy ? trade.qty : -trade.qty;
        count += trade.tradeCount;
      }
      for (const trade of missing) {
        if (!trade.liquidation) continue;
        hasLiq = true;
        if (trade.isBuy) liquidationBuyVol += trade.qty;
        else liquidationSellVol += trade.qty;
      }
      return {
        ...incoming,
        cells,
        volume,
        delta,
        count,
        ...(hasLiq ? { liquidationBuyVol, liquidationSellVol } : {}),
        ...(pocPrice !== undefined ? { pocPrice } : {}),
      };
    });
  }

  private completedCells(
    bar: FootprintBar,
    incoming: FootprintBar,
    through: ReadonlyMap<number, bigint> | undefined,
  ): ReturnType<typeof completeRestoredCells> {
    const start = incoming.startTime;
    return completeRestoredCells(bar, incoming, this.lateCellTrades.get(start) ?? [], through?.get(start) ?? null);
  }

  /** The bar has its cells again, or is gone. */
  private forgetEviction(start: number): void {
    if (!this.evictedCellBarStarts.delete(start)) return;
    this.lateCellTradeCount -= this.lateCellTrades.get(start)?.length ?? 0;
    this.lateCellTrades.delete(start);
  }

  private holdLateCellTrade(start: number, trade: LateCellTrade): void {
    const held = this.lateCellTrades.get(start);
    if (held) {
      if (trade.id !== null && held.some((entry) => entry.id === trade.id && entry.foreign === trade.foreign && entry.liquidation === trade.liquidation)) {
        return;
      }
      held.push(trade);
    } else {
      this.lateCellTrades.set(start, [trade]);
    }
    if (++this.lateCellTradeCount <= LATE_CELL_TRADE_CAP) return;
    const [oldest, trades] = this.lateCellTrades.entries().next().value!;
    trades.shift();
    if (trades.length === 0) this.lateCellTrades.delete(oldest);
    this.lateCellTradeCount--;
  }

  /** Records an LRU read access for `startTime`'s footprint cells. */
  noteBarCellsAccessed(startTime: number): void {
    if (!this.bars.has(startTime)) return;
    this.barCellAccessSeq.set(startTime, ++this.cellAccessSeq);
  }

  /**
   * Evicts `bar.cells` from least-recently-used bars farthest from the viewport when
   * `totalFootprintCells > maxFootprintCells`. OHLC, volume, delta, count and `pocPrice`
   * stay intact. Never evicts the open tail bar, the newest 200 bars, or bars in
   * `[protectedFrom, protectedTo]`.
   */
  evictFootprintCellsToBudget(
    protectedFrom?: number,
    protectedTo?: number,
    options?: {
      protectAll?: boolean;
      protectedTailBars?: number;
      protectedRanges?: ReadonlyArray<{ from: number; to: number }>;
    },
  ): number {
    if (
      options?.protectAll === true
      || this.hostCells !== null
      || this.totalFootprintCellsValue <= this.maxFootprintCellsValue
    ) {
      return 0;
    }
    const len = this.order.length;
    if (len === 0) return 0;
    const tailCount = Math.max(1, options?.protectedTailBars ?? FOOTPRINT_EVICTION_PROTECTED_TAIL_BARS);
    const protectedTailStartIdx = Math.max(0, len - tailCount);
    const hasProtectedRange =
      protectedFrom !== undefined
      && protectedTo !== undefined
      && Number.isFinite(protectedFrom)
      && Number.isFinite(protectedTo)
      && protectedTo >= protectedFrom;
    const extraRanges = options?.protectedRanges;
    const focusTime = hasProtectedRange
      ? (protectedFrom! + protectedTo!) * 0.5
      : this.order[len - 1]!;

    const candidates: Array<{ start: number; seq: number; distance: number }> = [];
    for (let i = 0; i < protectedTailStartIdx; i++) {
      const start = this.order[i]!;
      if (hasProtectedRange && start >= protectedFrom! && start <= protectedTo!) continue;
      if (extraRanges && extraRanges.length > 0 && extraRanges.some((r) => start >= r.from && start <= r.to)) continue;
      const bar = this.bars.get(start);
      if (!bar || !bar.cells || bar.cells.size === 0) continue;
      candidates.push({
        start,
        seq: this.barCellAccessSeq.get(start) ?? 0,
        distance: Math.abs(start - focusTime),
      });
    }
    if (candidates.length === 0) return 0;

    candidates.sort((a, b) => {
      if (a.seq !== b.seq) return a.seq - b.seq;
      if (a.distance !== b.distance) return b.distance - a.distance;
      return a.start - b.start;
    });

    let evictedBars = 0;
    for (let i = 0; i < candidates.length && this.totalFootprintCellsValue > this.maxFootprintCellsValue; i++) {
      const start = candidates[i]!.start;
      const bar = this.bars.get(start);
      if (!bar || !bar.cells || bar.cells.size === 0) continue;
      const poc = computeBarPocPrice(bar.cells);
      if (poc !== undefined) bar.pocPrice = poc;
      this.totalFootprintCellsValue = Math.max(0, this.totalFootprintCellsValue - bar.cells.size);
      bar.cells = new Map();
      bar.cellRevision = (bar.cellRevision ?? 0) + 1;
      bumpFootprintBarKeysRevision(bar);
      this.evictedCellBarStarts.add(start);
      this.barCellAccessSeq.delete(start);
      evictedBars++;
    }
    if (evictedBars > 0) {
      this.revisionValue++;
      this.cellsRevisionValue++;
      this.nonTailCellsRevisionValue++;
    }
    return evictedBars;
  }

  private recomputeTotalFootprintCells(): void {
    let total = 0;
    for (const bar of this.bars.values()) total += bar.cells?.size ?? 0;
    this.totalFootprintCellsValue = total;
  }
  /** Advances on historical mutations, insertions before tail, replacements, or resets (not pure tail appends or head evictions). */
  get historicalMutationRevision(): number { return this.historicalMutationRevisionValue; }
  /** Advances on out-of-order trades landing on the bar immediately before the tail bar. */
  get prevTailMutationRevision(): number { return this.prevTailMutationRevisionValue; }
  /** Advances once per distinct previous-tail start time targeted by late trades. */
  get prevTailMutationEpoch(): number { return this.prevTailMutationEpochValue; }
  /** Start time of the previous-tail bar last mutated by a late trade. */
  get prevTailMutationStartTime(): number { return this.prevTailMutationStartTimeValue; }
  /** Cumulative count of oldest bars evicted when capping at MAX_SERIES_BARS. */
  get headEvictionCount(): number { return this.headEvictionCountValue; }
  /** Deliveries that reused an already-applied trade identity with a different payload. */
  get identityConflictCount(): number { return this.identityConflictCountValue; }
  /** Advances whenever the series is cleared and rebuilt (config change, full load). */
  get resetEpoch(): number { return this.resetEpochValue; }

  setReferenceMarket(market: string | undefined): void {
    this.referenceMarket = market;
    this.refPrice = undefined;
    this.refRejectStreak = 0;
    this.basis.clear();
    this.refTradeBounds.clear();
  }

  setInterval(ms: number): void {
    const changed = this.cfg.intervalMs !== ms;
    this.cfg.intervalMs = ms;
    // Trade bars do not depend on the timeframe; keep them (CE #533).
    if (this.tradeBarMode === null) this.clear();
    if (changed) this.onHostGridChange?.();
  }

  setPricePrecision(precision: number): void {
    this.pricePrecisionExplicit = true;
    if (this.cfg.pricePrecision === precision) return;
    this.cfg.pricePrecision = precision;
    this.revisionValue++;
  }

  resetPricePrecision(): void {
    this.pricePrecisionExplicit = false;
    if (this.cfg.pricePrecision === undefined) return;
    this.cfg.pricePrecision = undefined;
    this.revisionValue++;
  }

  setPriceStep(step: number): void {
    assertPriceStep(step, "FootprintSeries priceStep");
    const changed = this.cfg.priceStep !== step;
    this.cfg.priceStep = step;
    this.clear();
    if (changed) this.onHostGridChange?.();
  }

  loadBars(bars: FootprintBar[]): void {
    // Time-bar writers do nothing while the series holds trade bars (CE #533).
    if (this.tradeBarMode !== null) return;
    const validated: FootprintBar[] = [];
    for (const b of bars) {
      const safeBar = this.storedBar(b);
      validateBar(safeBar, this.cfg.intervalMs);
      validated.push(safeBar);
    }
    this.clear();
    for (const safeBar of validated) {
      if (!this.bars.has(safeBar.startTime)) this.order.push(safeBar.startTime);
      this.bars.set(safeBar.startTime, safeBar);
    }
    this.order.sort((a, b) => a - b);
    this.inferPricePrecision(validated);
    this.pruneLegacyCalendarOverlaps();
    const lastStart = this.order[this.order.length - 1];
    if (lastStart !== undefined) this.refPrice = this.bars.get(lastStart)!.close;
    this.revisionValue++;
    this.structureRevisionValue++;
    this.nonTailRevisionValue++;
    this.cellsRevisionValue++;
    this.nonTailCellsRevisionValue++;
    this.priceRevisionValue++;
    this.historicalMutationRevisionValue++;
    this.prevTailMutationStartTimeValue = Number.NaN;
    this.recomputeTotalFootprintCells();
  }

  /** True while the host supplies the cells of this series' time bars (CE #804). */
  get hostProvidesCells(): boolean { return this.hostCells !== null && this.tradeBarMode === null; }

  /**
   * Starts reading cells from the host's `source`, or (`null`) drops the host's cells again (CE #804).
   * `onGridChange` runs when the interval or the price step changes, before any bar is stored on the new grid.
   */
  setHostCells(source: HostCellSource | null, onGridChange: (() => void) | null = null): void {
    this.onHostGridChange = source === null ? null : onGridChange;
    if (this.hostCells === source) return;
    this.hostCells = source;
    if (this.tradeBarMode === null) this.syncHostCells(this.order);
  }

  /**
   * Brings the cells of the given bars in line with the host's source (CE #804). Only these bars
   * are touched; their candles stay. Returns how many of them changed.
   */
  syncHostCells(starts: readonly number[]): number {
    if (this.tradeBarMode !== null) return 0;
    const last = this.order[this.order.length - 1];
    let changed = 0;
    let historical = false;
    for (const start of starts) {
      const bar = this.bars.get(start);
      if (!bar || !this.attachHostCells(bar)) continue;
      changed++;
      if (start !== last) historical = true;
    }
    if (changed === 0) return 0;
    this.recomputeTotalFootprintCells();
    this.revisionValue++;
    this.nonTailRevisionValue++;
    this.cellsRevisionValue++;
    if (historical) {
      this.nonTailCellsRevisionValue++;
      this.historicalMutationRevisionValue++;
    }
    return changed;
  }

  /** The host's source counted a live trade into `cell` of the bar at `start`; `created` for a new level (CE #804). */
  noteHostTrade(start: number, cell: FootprintCell, created: boolean): void {
    if (this.tradeBarMode !== null) return;
    bumpFootprintCellRevision(cell);
    const bar = this.bars.get(start);
    if (!bar) return;
    if (!this.attachHostCells(bar)) {
      if (created) bumpFootprintBarKeysRevision(bar);
      else ensureFootprintBarKeysRevision(bar);
      bar.cellRevision = (bar.cellRevision ?? 0) + 1;
    }
    this.revisionValue++;
    this.cellsRevisionValue++;
    if (start !== this.order[this.order.length - 1]) {
      this.nonTailRevisionValue++;
      this.nonTailCellsRevisionValue++;
      this.historicalMutationRevisionValue++;
    }
  }

  /** Points a stored bar at the host's cells for it, or at none; false when it already is. */
  private attachHostCells(bar: FootprintBar): boolean {
    const cells = this.hostCellsAt(bar.startTime);
    if (cells ? bar.cells === cells : bar.cells.size === 0) return false;
    bar.cells = cells ?? new Map();
    if (bar.cells.size > 0) this.forgetEviction(bar.startTime);
    bar.liquidationBuyVol = 0;
    bar.liquidationSellVol = 0;
    bar.deltaBySize = undefined;
    bar.cellRevision = (bar.cellRevision ?? 0) + 1;
    bumpFootprintBarKeysRevision(bar);
    return true;
  }

  private hostCellsAt(start: number): Map<number, FootprintCell> | undefined {
    return footprintEnabledAt(start) ? this.hostCells?.get(start)?.cells : undefined;
  }

  /** An incoming bar as the series stores it: on the price grid, or with the host's cells (CE #804). */
  private storedBar(bar: FootprintBar): FootprintBar {
    if (this.hostCells === null) return normalizeBarCellsToPriceStep(enforceFootprintPolicy(bar), this.cfg.priceStep);
    const cells = this.hostCellsAt(bar.startTime);
    if (cells ? bar.cells === cells : bar.cells.size === 0) return bar;
    return { ...bar, cells: cells ?? new Map(), liquidationBuyVol: 0, liquidationSellVol: 0, deltaBySize: undefined };
  }

  /** Bulk upsert sorted/chunked bars with one merge and one overlap pass. */
  upsertBars(bars: readonly FootprintBar[]): number {
    if (!bars.length || this.tradeBarMode !== null) return 0;
    if (this.length === 0) {
      this.loadBars([...bars]);
      return this.length;
    }
    // Validate and normalize every bar before mutating series state so an invalid
    // bar mid-batch never leaves partial updates behind.
    const validated: FootprintBar[] = [];
    for (const b of bars) {
      const safeBar = this.storedBar(b);
      validateBar(safeBar, this.cfg.intervalMs);
      validated.push(safeBar);
    }
    const prepared: FootprintBar[] = [];
    const incomingStarts: number[] = [];
    const seenIncoming = new Set<number>();
    let tailOnlyUpdate = true;
    let historicalMutated = false;
    let priceChanged = false;
    let cellsChanged = false;
    const prevLast = this.order[this.order.length - 1];

    for (const safeBar of validated) {
      if (this.repairOwnership.has(safeBar.startTime) || this.repairFences.has(safeBar.startTime)) continue;
      if (prevLast === undefined || safeBar.startTime !== prevLast) tailOnlyUpdate = false;
      if (prevLast !== undefined && safeBar.startTime < prevLast) historicalMutated = true;
      const existing = this.bars.get(safeBar.startTime);
      if (!existing && !seenIncoming.has(safeBar.startTime)) {
        seenIncoming.add(safeBar.startTime);
        incomingStarts.push(safeBar.startTime);
        priceChanged = true;
      } else if (existing && !barPriceFieldsEqual(existing, safeBar)) {
        priceChanged = true;
      }
      const existingSize = existing?.cells?.size ?? 0;
      const incomingSize = safeBar.cells?.size ?? 0;
      if (!existing || existing.cells !== safeBar.cells || existingSize !== incomingSize || existing.cellRevision !== safeBar.cellRevision) {
        cellsChanged = true;
      }
      this.totalFootprintCellsValue = Math.max(0, this.totalFootprintCellsValue - existingSize + incomingSize);
      if (incomingSize > 0 || (existing && existingSize > 0)) {
        this.forgetEviction(safeBar.startTime);
      }
      this.bars.set(safeBar.startTime, safeBar);
      this.refTradeBounds.delete(safeBar.startTime);
      prepared.push(safeBar);
    }
    if (!prepared.length) return 0;
    if (incomingStarts.length > 0) {
      incomingStarts.sort((a, b) => a - b);
      this.order = mergeSortedStarts(this.order, incomingStarts);
    }
    this.inferPricePrecision(prepared);
    const prunedCalendar = incomingStarts.length > 0 ? this.pruneLegacyCalendarOverlaps() : false;
    const prunedOldest = this.pruneOldestBars();
    if (this.refPrice === undefined && this.order.length > 0) {
      this.refPrice = this.bars.get(this.order[this.order.length - 1])!.close;
    }
    this.revisionValue++;
    this.structureRevisionValue++;
    if (!tailOnlyUpdate || prunedCalendar || prunedOldest) {
      this.nonTailRevisionValue++;
    }
    if (cellsChanged || prunedCalendar || prunedOldest) {
      this.cellsRevisionValue++;
      if (!tailOnlyUpdate || prunedCalendar || prunedOldest) {
        this.nonTailCellsRevisionValue++;
      }
    }
    if (priceChanged || incomingStarts.length > 0 || prunedCalendar || prunedOldest) {
      this.priceRevisionValue++;
    }
    if (historicalMutated || prunedCalendar) {
      this.historicalMutationRevisionValue++;
    }
    return prepared.length;
  }

  private visibleOrder(): readonly number[] {
    return this.order;
  }

  get length(): number { return this.visibleOrder().length; }

  clear(): void {
    this.bars.clear();
    this.order = [];
    this.totalFootprintCellsValue = 0;
    this.evictedCellBarStarts.clear();
    this.lateCellTrades.clear();
    this.lateCellTradeCount = 0;
    this.barCellAccessSeq.clear();
    this.refPrice = undefined;
    this.refRejectStreak = 0;
    this.basis.clear();
    this.recentTrades.clear();
    this.recentTradeIds.clear();
    this.prunedTradeIdFloor.clear();
    this.resetEpochValue++;
    this.repairOwnership.clear();
    this.repairFences.clear();
    this.repairBarriers.clear();
    this.refTradeBounds.clear();
    this.nextRecentTradesPruneAt = 0;
    if (this.tradeBarMode !== null) this.resetTradeBarState(this.tradeBarMode);
    this.revisionValue++;
    this.structureRevisionValue++;
    this.nonTailRevisionValue++;
    this.cellsRevisionValue++;
    this.nonTailCellsRevisionValue++;
    this.priceRevisionValue++;
    this.historicalMutationRevisionValue++;
    this.prevTailMutationStartTimeValue = Number.NaN;
  }

  list(): FootprintBar[] { return [...this.listReadonly()]; }

  listReadonly(): readonly FootprintBar[] {
    if (this.orderedSnapshotStructureRevision !== this.structureRevisionValue) {
      this.orderedSnapshot = this.visibleOrder().map((t) => this.bars.get(t)!);
      this.orderedSnapshotStructureRevision = this.structureRevisionValue;
    }
    return this.orderedSnapshot;
  }

  at(index: number): FootprintBar | undefined {
    const t = this.visibleOrder()[index];
    return t === undefined ? undefined : this.bars.get(t);
  }

  get(startTime: number): FootprintBar | undefined { return this.bars.get(startTime); }

  beginRepairBarrier(bucketStarts: readonly number[]): void {
    let changed = false;
    for (const start of bucketStarts) {
      if (!Number.isFinite(start) || this.repairBarriers.has(start)) continue;
      this.repairBarriers.add(start);
      changed = true;
    }
    if (changed) this.revisionValue++;
  }

  releaseRepairBarriers(bucketStarts?: readonly number[]): void {
    let changed = false;
    if (!bucketStarts) {
      changed = this.repairBarriers.size > 0;
      this.repairBarriers.clear();
    } else {
      for (const start of bucketStarts) changed = this.repairBarriers.delete(start) || changed;
    }
    if (changed) this.revisionValue++;
  }

  beginRepairFence(bucketStarts: readonly number[], watermark: bigint, blockedTail: readonly AggTrade[]): void {
    const unique = [...new Set(bucketStarts.filter(Number.isFinite))].sort((a, b) => a - b);
    if (unique.length === 0) return;
    const byBucket = indexRepairTailByBucket(unique, this.cfg.intervalMs, watermark, blockedTail);
    for (let i = 0; i < unique.length; i++) {
      const start = unique[i]!;
      this.repairFences.set(start, { watermark, seenTailIds: byBucket.get(start)! });
    }
  }

  releaseRepairFence(bucketStarts?: readonly number[]): void {
    if (!bucketStarts) {
      this.repairFences.clear();
      return;
    }
    for (const start of bucketStarts) this.repairFences.delete(start);
  }

  /**
   * Transfer only the buckets actually supplied by a frozen repair snapshot to W ownership.
   * Normal aggTrades at/below W, plus already-applied tail IDs, are rejected even when a
   * later pipeline flush uses `dedupe:false`. Liquidations intentionally bypass this fence.
   */
  commitRepairOwnership(bucketStarts: readonly number[], watermark: bigint, appliedTail: readonly AggTrade[]): void {
    const unique = [...new Set(bucketStarts.filter(Number.isFinite))].sort((a, b) => a - b);
    if (unique.length === 0) return;
    const byBucket = indexRepairTailByBucket(unique, this.cfg.intervalMs, watermark, appliedTail);
    let barrierChanged = false;
    for (let i = 0; i < unique.length; i++) {
      const start = unique[i]!;
      this.repairOwnership.set(start, { watermark, seenTailIds: byBucket.get(start)! });
      barrierChanged = this.repairBarriers.delete(start) || barrierChanged;
    }
    const excess = this.repairOwnership.size - MAX_REPAIR_OWNED_BUCKETS;
    if (excess > 0) {
      const oldest = [...this.repairOwnership.keys()].sort((a, b) => a - b);
      for (let i = 0; i < excess; i++) {
        this.repairOwnership.delete(oldest[i]!);
      }
    }
    if (barrierChanged) this.revisionValue++;
  }

  indexOfTime(time: number): number {
    const order = this.visibleOrder();
    const n = order.length;
    if (n === 0) return 0;
    const first = order[0];
    if (time <= first) return projectBarOffset(first, time, this.cfg.intervalMs);
    const last = order[n - 1];
    if (time >= last) {
      const end = bucketEnd(last, this.cfg.intervalMs);
      if (time < end && end > last) {
        return n - 1 + (time - last) / (end - last);
      }
      return end > last
        ? n + projectBarOffset(end, time, this.cfg.intervalMs)
        : n - 1 + (time - last) / this.cfg.intervalMs;
    }
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (order[mid] <= time) lo = mid;
      else hi = mid - 1;
    }
    const spanned = order[lo + 1] - order[lo];
    return spanned > 0 ? lo + (time - order[lo]) / spanned : lo;
  }

  timeOfIndex(index: number): number {
    const order = this.visibleOrder();
    const n = order.length;
    if (n === 0) return Date.now();
    if (index <= 0) return projectBarTime(order[0], index, this.cfg.intervalMs);
    if (index >= n - 1) {
      const last = order[n - 1];
      if (index === n - 1) return last;
      const end = bucketEnd(last, this.cfg.intervalMs);
      if (!(end > last)) return last + (index - (n - 1)) * this.cfg.intervalMs;
      if (index < n) return last + (index - (n - 1)) * (end - last);
      return projectBarTime(end, index - n, this.cfg.intervalMs);
    }
    const lo = Math.floor(index);
    const spanned = order[lo + 1] - order[lo];
    return order[lo] + (index - lo) * spanned;
  }

  /** Whether a proven trade-id repair snapshot owns this bucket; only another proven snapshot may rewrite it. */
  isRepairOwned(startTime: number): boolean {
    return this.repairOwnership.has(startTime);
  }

  reassertOHLC(startTime: number, open: number, high: number, low: number, options: ReassertOHLCOptions = {}): void {
    if (this.repairOwnership.has(startTime) || this.tradeBarMode !== null) return;
    const bar = this.bars.get(startTime);
    if (!bar) return;
    const lastStart = this.order[this.order.length - 1];
    if (lastStart === undefined || startTime !== lastStart) {
      this.nonTailRevisionValue++;
      this.historicalMutationRevisionValue++;
    }
    const takeIncomingClose = options.preferIncomingClose === true && options.close !== undefined;
    const close = takeIncomingClose ? options.close! : bar.close;
    bar.open = open;
    bar.high = Math.max(bar.high, high, close);
    bar.low = Math.min(bar.low, low, close);
    bar.close = close;
    // Keep the live trade order: dropping it would let a delayed trade move the close back.
    // The open is the snapshot's from here on.
    const bounds = this.refTradeBounds.get(startTime);
    if (bounds) bounds.authoritativeOpen = true;
    if (takeIncomingClose && options.observedAt !== undefined) {
      bar.updatedAt = Math.max(bar.updatedAt ?? 0, options.observedAt);
    }
    bar.hasRef = true;
    this.revisionValue++;
    this.priceRevisionValue++;
  }

  /**
   * Insert or overwrite one bar. A bucket a proven trade-id repair snapshot owns, or one a
   * repair is fencing, only changes through `replaceRange`; an unproven bar is ignored there.
   * Returns whether the bar was written.
   */
  upsertBar(bar: FootprintBar): boolean {
    if (this.tradeBarMode !== null) return false;
    const safeBar = this.storedBar(bar);
    validateBar(safeBar, this.cfg.intervalMs);
    if (this.repairOwnership.has(safeBar.startTime) || this.repairFences.has(safeBar.startTime)) return false;
    const lastStartBefore = this.order[this.order.length - 1];
    const isTail = lastStartBefore !== undefined && safeBar.startTime === lastStartBefore;
    const existedBar = this.bars.get(safeBar.startTime);
    const existed = existedBar !== undefined;
    const priceChanged = !existedBar || !barPriceFieldsEqual(existedBar, safeBar);
    const prevCellsCount = existedBar?.cells?.size ?? 0;
    const nextCellsCount = safeBar.cells?.size ?? 0;
    if (!existed) this.insertOrdered(safeBar.startTime);
    this.totalFootprintCellsValue = Math.max(0, this.totalFootprintCellsValue - prevCellsCount + nextCellsCount);
    if (nextCellsCount > 0) this.forgetEviction(safeBar.startTime);
    this.bars.set(safeBar.startTime, safeBar);
    this.refTradeBounds.delete(safeBar.startTime);
    this.inferPricePrecision([safeBar]);
    const prunedCalendar = existed ? false : this.reconcileCalendarOverlapForStart(safeBar.startTime);
    const prunedOldest = this.pruneOldestBars();
    if (this.refPrice === undefined) this.refPrice = safeBar.close;
    this.revisionValue++;
    this.structureRevisionValue++;
    if (!isTail || prunedCalendar || prunedOldest) {
      this.nonTailRevisionValue++;
    }
    if (priceChanged || prunedCalendar || prunedOldest) {
      this.priceRevisionValue++;
    }
    if (nextCellsCount !== prevCellsCount || existedBar?.cells !== safeBar.cells || prunedCalendar || prunedOldest) {
      this.cellsRevisionValue++;
      if (!isTail || prunedCalendar || prunedOldest) {
        this.nonTailCellsRevisionValue++;
      }
    }
    if ((!isTail && lastStartBefore !== undefined && safeBar.startTime < lastStartBefore) || prunedCalendar) {
      this.historicalMutationRevisionValue++;
    }
    return true;
  }

  private cellSnapshot(removeFrom: number, removeTo: number): Map<number, CarriedCells> {
    const snapshot = new Map<number, CarriedCells>();
    for (let index = removeFrom; index < removeTo; index++) {
      const start = this.order[index];
      const bar = this.bars.get(start);
      if (!bar || bar.cells.size === 0) continue;
      snapshot.set(start, {
        cells: bar.cells,
        liquidationBuyVol: bar.liquidationBuyVol ?? 0,
        liquidationSellVol: bar.liquidationSellVol ?? 0,
        deltaBySize: bar.deltaBySize,
      });
    }
    return snapshot;
  }

  replaceRange(from: number, to: number, bars: readonly FootprintBar[], options?: ReplaceRangeOptions): void {
    if (this.tradeBarMode !== null) return;
    let changed = false;
    const removeFrom = lowerBound(this.order, from);
    const removeTo = lowerBound(this.order, to);
    const removeCount = removeTo - removeFrom;
    const liveStart = bucketStart(Date.now(), this.cfg.intervalMs);
    const repairReplace = [...this.repairBarriers].some((start) => start >= from && start < to);
    const protectedLiveBar = !repairReplace && liveStart >= from && liveStart < to ? this.bars.get(liveStart) : undefined;
    const carried = options?.preserveCells ? this.cellSnapshot(removeFrom, removeTo) : null;

    // Validate and normalize every incoming bar before mutating any series-owned state.
    // This keeps Map/order/revision/repair metadata atomic when one later bar is invalid.
    const preparedBars: FootprintBar[] = [];
    // Host cells (CE #804) give a new candle the stored `cells` map, which below stands for a kept one.
    const foreignCells = new Set<number>();
    for (const bar of bars) {
      if (protectedLiveBar && bar.startTime === liveStart) continue;
      const incoming = carried ? carryCells(bar, carried) : bar;
      if (incoming.cells === this.bars.get(bar.startTime)?.cells) foreignCells.delete(bar.startTime);
      else foreignCells.add(bar.startTime);
      const safeBar = this.storedBar(incoming);
      validateBar(safeBar, this.cfg.intervalMs);
      preparedBars.push(safeBar);
    }

    // FE-338: live trade-order bounds survive only where the exact current stored
    // bar instance is genuinely retained by this replacement -- the protected live
    // bar, or an incoming bar that already IS that stored instance after validation
    // and normalization. A new bar instance at a timestamp still resets its bounds
    // below, so the history open/close stays authoritative there.
    const retainedBounds = new Map<number, { bar: FootprintBar; bounds: RefTradeBounds }>();
    if (protectedLiveBar) {
      const bounds = this.refTradeBounds.get(liveStart);
      if (bounds) retainedBounds.set(liveStart, { bar: protectedLiveBar, bounds });
    }
    for (const safeBar of preparedBars) {
      if (safeBar !== this.bars.get(safeBar.startTime)) continue;
      const bounds = this.refTradeBounds.get(safeBar.startTime);
      if (bounds) retainedBounds.set(safeBar.startTime, { bar: safeBar, bounds });
    }

    // FE-338: committed repair ownership survives the same exact-instance
    // retention as the live trade-order bounds above, but decoupled from
    // whether refTradeBounds exist at all: an owned bucket may have had zero
    // post-snapshot live prints. The watermark speaks for the footprint cells,
    // so ownership follows the bar's `cells` map: a corrected candle around the
    // same cells keeps it (CE #775). Retention is decided against the FINAL
    // winning stored identity after all inserts, so a later duplicate bar
    // instance ([stored, new]) still resets ownership while [new, stored]
    // retains it.
    const retainedOwnership: { start: number; cells: FootprintBar["cells"]; ownership: RepairOwnership }[] = [];
    for (const [start, ownership] of this.repairOwnership) {
      if (start < from || start >= to) continue;
      const bar = this.bars.get(start);
      if (bar !== undefined) retainedOwnership.push({ start, cells: bar.cells, ownership });
    }
    for (const start of [...this.repairOwnership.keys()]) {
      if (start >= from && start < to) this.repairOwnership.delete(start);
    }
    let barrierChanged = false;
    if (!repairReplace) {
      for (const start of [...this.repairBarriers]) {
        if (start >= from && start < to) barrierChanged = this.repairBarriers.delete(start) || barrierChanged;
      }
    }

    const removedStarts = removeCount > 0 ? this.order.slice(removeFrom, removeTo) : [];
    const removedBarsBefore = new Map<number, FootprintBar>();
    if (removeCount > 0) {
      for (let index = removeFrom; index < removeTo; index++) {
        const start = this.order[index];
        const prevBar = this.bars.get(start);
        if (prevBar) removedBarsBefore.set(start, prevBar);
        this.bars.delete(start);
        this.refTradeBounds.delete(start);
        if (!options?.preserveCells) this.forgetEviction(start);
      }
      changed = true;
    }

    const incomingStarts: number[] = [];
    const incomingStartSet = new Set<number>();
    let incomingWithinRange = true;
    let priceChanged = false;
    let cellsChanged = false;
    for (const safeBar of preparedBars) {
      const prevBar = removedBarsBefore.get(safeBar.startTime) ?? this.bars.get(safeBar.startTime);
      if (!prevBar || !barPriceFieldsEqual(prevBar, safeBar)) priceChanged = true;
      const prevSize = prevBar?.cells?.size ?? 0;
      const nextSize = safeBar.cells?.size ?? 0;
      if (!prevBar || prevBar.cells !== safeBar.cells || prevSize !== nextSize) cellsChanged = true;
      if (nextSize > 0) this.forgetEviction(safeBar.startTime);
      this.bars.set(safeBar.startTime, safeBar);
      this.refTradeBounds.delete(safeBar.startTime);
      incomingWithinRange &&= safeBar.startTime >= from && safeBar.startTime < to;
      if (!incomingStartSet.has(safeBar.startTime)) {
        incomingStartSet.add(safeBar.startTime);
        incomingStarts.push(safeBar.startTime);
      }
      changed = true;
    }
    if (protectedLiveBar) {
      this.bars.set(liveStart, protectedLiveBar);
      if (!incomingStartSet.has(liveStart)) {
        incomingStartSet.add(liveStart);
        incomingStarts.push(liveStart);
      }
      changed = true;
    }
    if (removedStarts.length > incomingStarts.length) priceChanged = true;
    for (const start of removedStarts) {
      if (!this.bars.has(start)) {
        this.forgetEviction(start);
        this.barCellAccessSeq.delete(start);
        priceChanged = true;
        cellsChanged = true;
      }
    }
    for (const [start, retained] of retainedBounds) {
      if (this.bars.get(start) === retained.bar) this.refTradeBounds.set(start, retained.bounds);
    }

    if (changed) {
      incomingStarts.sort((a, b) => a - b);
      if (removeCount > 0 && incomingWithinRange) {
        this.order.splice(removeFrom, removeCount, ...incomingStarts);
      } else {
        const retainedOrder = removeCount > 0
          ? [...this.order.slice(0, removeFrom), ...this.order.slice(removeTo)]
          : this.order;
        this.order = mergeSortedStarts(retainedOrder, incomingStarts);
      }
      this.recomputeTotalFootprintCells();
    }
    this.inferPricePrecision(preparedBars);
    if (this.pruneLegacyCalendarOverlaps()) {
      changed = true;
      priceChanged = true;
      cellsChanged = true;
    }
    for (const retained of retainedOwnership) {
      // Only restore ownership where the exact current stored cells are still
      // on the FINAL winner after inserts and prunes; a removed, pruned or
      // refilled bucket keeps the existing reset semantics.
      if (this.bars.get(retained.start)?.cells === retained.cells
        && (this.hostCells === null || !foreignCells.has(retained.start))) {
        this.repairOwnership.set(retained.start, retained.ownership);
      }
    }
    if (!changed && !barrierChanged) return;
    const lastStart = this.order[this.order.length - 1];
    if (this.refPrice === undefined && lastStart !== undefined) this.refPrice = this.bars.get(lastStart)!.close;
    this.revisionValue++;
    this.structureRevisionValue++;
    this.nonTailRevisionValue++;
    if (priceChanged) this.priceRevisionValue++;
    if (cellsChanged) {
      this.cellsRevisionValue++;
      this.nonTailCellsRevisionValue++;
    }
    this.historicalMutationRevisionValue++;
    this.prevTailMutationStartTimeValue = Number.NaN;
  }

  addTrade(trade: AggTrade): void { this.addTradeInternal(trade, true, true, true); }

  addCandleTrades(trades: readonly AggTrade[]): void {
    for (const trade of trades) {
      if (trade.liquidation === true) continue;
      this.addTradeInternal(trade, false, true, false);
    }
  }

  /**
   * Adds only the footprint half of trades whose candle is already in. `dedupe` skips the ones applied
   * before; like the live path, it never applies to liquidations and trades without an ID.
   */
  addFootprintTrades(trades: readonly AggTrade[], dedupe = false): void {
    for (const trade of trades) {
      this.addTradeInternal(trade, dedupe && Boolean(trade.id) && trade.liquidation !== true, false, true);
    }
  }

  private raisePrunedTradeIdFloor(market: string, id: TradeId): void {
    const floor = this.prunedTradeIdFloor.get(market);
    if (floor === undefined || id > floor) this.prunedTradeIdFloor.set(market, id);
  }

  /** Record identity conflicts found outside the live dedup path (e.g. a repair tail). */
  recordIdentityConflicts(count: number): void {
    if (count > 0) this.identityConflictCountValue += count;
  }

  /**
   * Returns which components of a normal trade may still be applied to a fenced or
   * repair-owned bucket, as a set of `REMAINDER_*` bits (0 when none is left). Candle and
   * footprint are consumed separately, so a tail trade replayed as candle and footprint in
   * two calls keeps both halves exactly once.
   */
  private repairOwnedRemainder(
    trade: AggTrade,
    start: number,
    includeCandle: boolean,
    includeFootprint: boolean,
  ): number {
    const all = (includeCandle ? REMAINDER_CANDLE : 0) | (includeFootprint ? REMAINDER_FOOTPRINT : 0);
    if (trade.liquidation === true) return all;
    const ownership = this.repairFences.get(start) ?? this.repairOwnership.get(start);
    if (!ownership) return all;
    if (this.referenceMarket && trade.market !== undefined && trade.market !== this.referenceMarket) return all;
    const id = exactTradeId(trade.id);
    if (id === null || id <= ownership.watermark) return 0;
    const key = id.toString();
    const candle = includeCandle && !ownership.seenTailIds.has(`c:${key}`);
    const footprint = includeFootprint && !ownership.seenTailIds.has(`f:${key}`);
    markTailConsumed(ownership.seenTailIds, id, candle, footprint);
    return (candle ? REMAINDER_CANDLE : 0) | (footprint ? REMAINDER_FOOTPRINT : 0);
  }

  /** Forget the trades older than the dedup window, wherever they sit, and remember the IDs that fell out. */
  private pruneRecentTrades(now: number): void {
    const retentionMs = Math.min(DEDUP_MAX_RETENTION_MS, Math.max(this.cfg.intervalMs * 2, DEDUP_MIN_RETENTION_MS));
    const cutoff = now - retentionMs;
    for (const [key, entry] of this.recentTrades) {
      if (entry.time >= cutoff) continue;
      this.recentTrades.delete(key);
      if (entry.market !== undefined && entry.id !== undefined) this.raisePrunedTradeIdFloor(entry.market, entry.id);
    }
    this.recentTradeIds.evictBefore(cutoff, (market, id) => this.raisePrunedTradeIdFloor(market, id));
    this.nextRecentTradesPruneAt = now + Math.max(10_000, Math.floor(retentionMs / 4));
  }

  getDedupMemoryStats(): {
    activeCount: number;
    numericActiveCount: number;
    fingerprintActiveCount: number;
    capacityRows: number;
    allocatedBytes: number;
  } {
    return {
      activeCount: this.recentTrades.size + this.recentTradeIds.size,
      numericActiveCount: this.recentTradeIds.size,
      fingerprintActiveCount: this.recentTrades.size,
      capacityRows: this.recentTradeIds.capacityRows,
      allocatedBytes: this.recentTradeIds.allocatedBytes,
    };
  }

  private addTradeInternal(
    trade: AggTrade,
    dedupe: boolean,
    includeCandle: boolean,
    includeFootprint: boolean,
    remember = dedupe,
  ): void {
    if (this.tradeBarMode !== null) {
      this.addTradeBarTrade(this.tradeBarMode, trade);
      return;
    }
    validateTrade(trade);
    const start = bucketStart(trade.time, this.cfg.intervalMs);
    // A trade with a plain numeric ID is remembered by that number, anything else by its fingerprint.
    const plainId = dedupe || remember ? plainTradeId(trade.id) : -1;
    const ids = plainId >= 0 ? this.recentTradeIds.idsFor(trade.market ?? "") : null;
    const row = ids === null ? undefined : ids.rows.get(plainId);
    const fingerprint = (dedupe || remember) && ids === null ? tradeFingerprint(trade) : "";
    const identified = (dedupe || remember) && Boolean(trade.id);
    if (dedupe || remember) {
      // First delivery wins; a repeat with a different payload is still rejected below
      // but counted so the owner can stop reporting the data as healthy.
      if (ids !== null) {
        if (row !== undefined && !this.recentTradeIds.matches(row, trade)) this.identityConflictCountValue++;
      } else {
        const seen = this.recentTrades.get(fingerprint);
        if (seen?.price !== undefined && !(identified && samePayload(seen, trade))) this.identityConflictCountValue++;
      }
    }
    const remainder = this.repairOwnedRemainder(trade, start, includeCandle, includeFootprint);
    if (remainder === 0) return;
    includeCandle = (remainder & REMAINDER_CANDLE) !== 0;
    includeFootprint = (remainder & REMAINDER_FOOTPRINT) !== 0;
    if (dedupe || remember) {
      if (ids !== null) {
        if (row !== undefined) {
          if (dedupe) return;
        } else if (ids.monotonic && trade.liquidation !== true) {
          const floor = this.prunedTradeIdFloor.get(ids.market);
          if (floor !== undefined && plainId <= floor) {
            if (dedupe) return;
          } else {
            this.recentTradeIds.add(ids, plainId, trade);
          }
        } else {
          this.recentTradeIds.add(ids, plainId, trade);
        }
      } else {
        if (this.recentTrades.has(fingerprint)) {
          if (dedupe) return;
        } else {
          const market = trade.market ?? "";
          const id = identified && trade.liquidation !== true && MONOTONIC_TRADE_ID_MARKET.test(market)
            ? exactTradeId(trade.id)
            : null;
          if (id !== null) {
            const floor = this.prunedTradeIdFloor.get(market);
            if (floor !== undefined && id <= floor && dedupe) return;
          }
          this.recentTrades.set(fingerprint, !identified
            ? { time: trade.time }
            : id === null
              ? { time: trade.time, price: trade.price, qty: trade.qty, tradeCount: trade.tradeCount ?? 1, flags: payloadFlags(trade) }
              : { time: trade.time, price: trade.price, qty: trade.qty, tradeCount: trade.tradeCount ?? 1, flags: payloadFlags(trade), market, id });
        }
      }
      if (this.recentTrades.size + this.recentTradeIds.size > 50_000 && trade.time >= this.nextRecentTradesPruneAt) {
        this.pruneRecentTrades(trade.time);
      }
    }

    const isLiq = trade.liquidation === true;
    const footprintSupported = this.hostCells === null && (!this.referenceMarket || getFootprintSupport(this.referenceMarket) !== false);
    const includeCells = includeFootprint
      && footprintSupported
      && (isLiq || !this.repairBarriers.has(start));
    const isRef = !this.referenceMarket || trade.market === undefined || trade.market === this.referenceMarket;
    let price: number;
    let skipOHLC = isLiq;
    if (isLiq) {
      price = trade.price;
    } else if (isRef && this.isRefOutlier(trade.price)) {
      price = trade.price;
      skipOHLC = true;
    } else {
      price = this.normalizePrice(trade, isRef);
      if (Number.isNaN(price)) price = trade.price;
    }

    const lastStartBefore = this.order[this.order.length - 1];
    let nonTailChanged = false;
    let historicalMutated = false;
    let bar = this.bars.get(start);
    let structureChanged = false;
    if (!bar) {
      nonTailChanged = true;
      if (lastStartBefore !== undefined && start < lastStartBefore) historicalMutated = true;
      bar = {
        startTime: start,
        open: price,
        high: price,
        low: price,
        close: price,
        volume: 0,
        delta: 0,
        deltaBySize: undefined,
        count: 0,
        liquidationBuyVol: 0,
        liquidationSellVol: 0,
        cells: this.hostCellsAt(start) ?? new Map<number, FootprintCell>(),
        hasRef: false,
        completeness: "provisional",
        sources: [trade.source ?? "live"],
        updatedAt: trade.receivedAt ?? Date.now(),
        cellRevision: 0,
      };
      this.bars.set(start, bar);
      this.insertOrdered(start);
      structureChanged = true;
      if (this.reconcileCalendarOverlapForStart(start)) {
        structureChanged = true;
        historicalMutated = true;
      }
      if (this.pruneOldestBars()) nonTailChanged = true;
    } else if (lastStartBefore === undefined || start !== lastStartBefore) {
      nonTailChanged = true;
      if (this.order.length >= 2 && start === this.order[this.order.length - 2]) {
        this.prevTailMutationRevisionValue++;
        if (this.prevTailMutationStartTimeValue !== start) {
          this.prevTailMutationStartTimeValue = start;
          this.prevTailMutationEpochValue++;
        }
      } else {
        historicalMutated = true;
      }
    }

    if (!includeCandle) {
      // Snapshot owns candle OHLC; footprint-only replay must not mutate it.
    } else if (skipOHLC) {
      // Volume-only print.
    } else if (isRef) {
      const tradeOrder = fillTradeOrder(this.tradeOrderScratch, trade);
      const bounds = this.refTradeBounds.get(start);
      if (!bar.hasRef) {
        bar.open = price;
        bar.high = price;
        bar.low = price;
        bar.close = price;
        bar.hasRef = true;
        this.refTradeBounds.set(start, { first: copyTradeOrder(tradeOrder), last: copyTradeOrder(tradeOrder), authoritativeOpen: false });
      } else {
        bar.high = Math.max(bar.high, price);
        bar.low = Math.min(bar.low, price);
        if (!bounds) {
          // The bar was seeded from history/snapshot data. Preserve its authoritative
          // open; use this first live reference print as the live close-order anchor.
          bar.close = price;
          this.refTradeBounds.set(start, { first: copyTradeOrder(tradeOrder), last: copyTradeOrder(tradeOrder), authoritativeOpen: true });
        } else {
          if (!bounds.authoritativeOpen && compareTradeOrder(tradeOrder, bounds.first) < 0) {
            bar.open = price;
            assignTradeOrder(bounds.first, tradeOrder);
          }
          if (compareTradeOrder(tradeOrder, bounds.last) >= 0) {
            bar.close = price;
            assignTradeOrder(bounds.last, tradeOrder);
          }
        }
      }
    } else if (!bar.hasRef) {
      bar.high = Math.max(bar.high, price);
      bar.low = Math.min(bar.low, price);
      bar.close = price;
    }

    const tradeCount = Number.isSafeInteger(trade.tradeCount) && (trade.tradeCount ?? 0) > 0 ? trade.tradeCount! : 1;
    if (!isLiq) {
      const signedQty = trade.isBuy ? trade.qty : -trade.qty;
      if (includeCandle) bar.delta += signedQty;
      if (includeCells) bar.deltaBySize = addDeltaBySize(bar.deltaBySize, price * trade.qty, signedQty);
    }
    if (includeCells && footprintEnabledAt(start)) {
      if (isLiq) {
        if (trade.isBuy) bar.liquidationBuyVol = (bar.liquidationBuyVol ?? 0) + trade.qty;
        else bar.liquidationSellVol = (bar.liquidationSellVol ?? 0) + trade.qty;
      }
      const bin = quantizeToStep(price, this.cfg.priceStep);
      // Cells are never dropped from the newest bar, so only a late trade can find them gone or restored.
      if (start === lastStartBefore || !this.leavesCells(bar, trade, bin, tradeCount)) {
        let cell = bar.cells.get(bin);
        if (!cell) {
          cell = emptyCell(bin);
          bar.cells.set(bin, cell);
          this.totalFootprintCellsValue++;
          bumpFootprintBarKeysRevision(bar);
        } else {
          ensureFootprintBarKeysRevision(bar);
        }
        // As `addTradeToCell` for late trades; written out because every live trade passes here.
        if (isLiq) {
          if (trade.isBuy) cell.liquidationBuyVol = (cell.liquidationBuyVol ?? 0) + trade.qty;
          else cell.liquidationSellVol = (cell.liquidationSellVol ?? 0) + trade.qty;
        } else {
          cell.count = (cell.count ?? 0) + tradeCount;
          if (trade.isBuy) { cell.buyCount = (cell.buyCount ?? 0) + tradeCount; cell.buyVol += trade.qty; }
          else { cell.sellCount = (cell.sellCount ?? 0) + tradeCount; cell.sellVol += trade.qty; }
        }
        bumpFootprintCellRevision(cell);
      }
    }
    if (includeCandle && !isLiq) { bar.volume += trade.qty; bar.count += tradeCount; }
    const source = trade.source ?? "live";
    if (!bar.sources?.includes(source)) bar.sources = [...(bar.sources ?? []), source];
    bar.updatedAt = trade.receivedAt ?? Date.now();
    if (includeCells) {
      bar.cellRevision = (bar.cellRevision ?? 0) + 1;
      this.cellsRevisionValue++;
      if (nonTailChanged) this.nonTailCellsRevisionValue++;
    }
    if (includeCandle || structureChanged) this.priceRevisionValue++;
    this.revisionValue++;
    if (structureChanged) this.structureRevisionValue++;
    if (nonTailChanged) this.nonTailRevisionValue++;
    if (historicalMutated) this.historicalMutationRevisionValue++;
  }

  /** A late trade leaves the cells alone while they are evicted, or when a restore brought it already (CE #857). */
  private leavesCells(bar: FootprintBar, trade: AggTrade, priceBin: number, tradeCount: number): boolean {
    const evicted = this.evictedCellBarStarts.has(bar.startTime);
    const restored = evicted ? undefined : this.restoredCells.get(bar.cells);
    if (!evicted && restored === undefined) return false;
    const late: LateCellTrade = {
      id: exactTradeId(trade.id),
      foreign: this.referenceMarket !== undefined && trade.market !== undefined && trade.market !== this.referenceMarket,
      priceBin,
      qty: trade.qty,
      tradeCount,
      isBuy: trade.isBuy,
      liquidation: trade.liquidation === true,
    };
    if (restored !== undefined) return restoredCellsHold(restored, late);
    this.holdLateCellTrade(bar.startTime, late);
    return true;
  }

  private isRefOutlier(price: number): boolean {
    if (this.refPrice === undefined) return false;
    const dev = Math.abs(price - this.refPrice) / this.refPrice;
    if (dev <= MAX_TICK_DEV) {
      this.refRejectStreak = 0;
      return false;
    }
    if (++this.refRejectStreak >= OUTLIER_CONFIRM) {
      this.refRejectStreak = 0;
      return false;
    }
    return true;
  }

  private normalizePrice(trade: AggTrade, isRef: boolean): number {
    if (isRef) {
      this.refPrice = trade.price;
      return trade.price;
    }
    if (this.refPrice === undefined) return NaN;
    const market = trade.market!;
    const instant = this.refPrice - trade.price;
    const prev = this.basis.get(market);
    const reseed = prev === undefined || Math.abs(instant - prev) > this.refPrice * 0.002;
    const next = reseed ? instant : prev + (instant - prev) * BASIS_ALPHA;
    this.basis.set(market, next);
    return trade.price + next;
  }

  addTrades(trades: AggTrade[], options: AddTradesOptions = {}): void {
    const dedupe = options.dedupe !== false;
    const remember = options.remember ?? dedupe;
    const progressEvery = Math.max(0, Math.floor(options.progressEvery ?? 0));
    const startedAt = Date.now();
    for (let i = 0; i < trades.length; i++) {
      this.addTradeInternal(trades[i], dedupe, true, true, remember);
      const done = i + 1;
      if (progressEvery > 0 && (done % progressEvery === 0 || done === trades.length)) {
        options.onProgress?.({
          done,
          total: trades.length,
          bars: this.order.length,
          recentTrades: this.recentTrades.size + this.recentTradeIds.size,
          elapsedMs: Date.now() - startedAt,
        });
      }
    }
  }

  /**
   * Marks trades a repair took out of the live queue as delivered without applying them, so
   * a later re-delivery is not counted again (CE #732). Like the live path, trades without an
   * ID and liquidations are not remembered.
   */
  rememberTrades(trades: readonly AggTrade[]): void {
    if (this.tradeBarMode !== null) return;
    for (const trade of trades) {
      if (!trade.id || trade.liquidation === true) continue;
      const plainId = plainTradeId(trade.id);
      const ids = plainId >= 0 ? this.recentTradeIds.idsFor(trade.market ?? "") : null;
      if (ids !== null) {
        if (ids.rows.has(plainId)) continue;
        const floor = ids.monotonic ? this.prunedTradeIdFloor.get(ids.market) : undefined;
        if (floor === undefined || plainId > floor) this.recentTradeIds.add(ids, plainId, trade);
        continue;
      }
      const fingerprint = tradeFingerprint(trade);
      if (this.recentTrades.has(fingerprint)) continue;
      this.recentTrades.set(fingerprint, {
        time: trade.time, price: trade.price, qty: trade.qty, tradeCount: trade.tradeCount ?? 1, flags: payloadFlags(trade),
      });
    }
  }

  // ---- Tick, volume and range bars (CE #533) ----

  /** The trade-bar type the series holds, or null for time bars. */
  get tradeBarType(): TradeBarType | null { return this.tradeBarMode?.barType ?? null; }

  /** True while a trade-bar series waits for its first history page (live trades are held meanwhile). */
  get tradeBarsAwaitingHistory(): boolean { return this.tradeBarMode?.awaitingHistory ?? false; }

  /** Trades missing from the trade bars until a `latest` or `repair` page covers them (CE #731); null when none are. */
  get tradeBarGap(): TradeBarGap | null { return this.tradeBarMode?.gap ?? null; }

  /** Aggregate id of the newest trade on the trade bars. */
  get tradeBarLastId(): number | null { return this.tradeBarMode?.builder?.lastId ?? null; }

  /** Gaps in aggregate trade ids the trade-bar builder has seen, and trades dropped while waiting for history. */
  tradeBarDiagnostics(): { gaps: number; trades: number; pending: number; droppedPending: number } | null {
    const mode = this.tradeBarMode;
    if (mode === null) return null;
    return {
      gaps: mode.builder?.gaps ?? 0,
      trades: mode.builder?.trades ?? 0,
      pending: mode.pending.items.length + mode.held.items.length,
      droppedPending: mode.droppedPending,
    };
  }

  /** True once a trade-bar series has its builder code (always true for time bars). */
  get tradeBarBuilderAttached(): boolean { return this.tradeBarMode === null || this.tradeBarMode.kit !== null; }

  /**
   * Switches between time bars (null) and one trade-bar type. Any switch empties the
   * series; the caller loads history for the new mode. Setting the type it already
   * holds changes nothing.
   *
   * The series does not import the trade-bar builder: `kit` brings it. Without a kit the
   * series is in the new mode but holds live trades until `attachTradeBarBuilder` (the
   * builder code is still loading); history pages need the kit.
   */
  setTradeBarType(barType: TradeBarType | null, kit: TradeBarBuilderKit | null = null): void {
    const current = this.tradeBarMode?.barType ?? null;
    if (current === null && barType === null) return;
    if (current !== null && barType !== null && sameBarType(current, barType)) {
      if (kit !== null) this.attachTradeBarBuilder(kit);
      return;
    }
    this.tradeBarMode = barType === null
      ? null
      : {
        barType,
        kit,
        builder: kit?.createBuilder(barType, this.cfg.priceStep) ?? null,
        awaitingHistory: true,
        liveOnly: false,
        gap: null,
        pending: createBoundedTradeRing(),
        held: createBoundedTradeRing(),
        droppedPending: 0,
        closedScratch: [],
      };
    this.clear();
  }

  /**
   * Gives a trade-bar series the builder code it was switched without. Trades held
   * meanwhile become pending trades, replayed onto the first history page as before.
   * Does nothing for time bars or a series that has its builder already.
   */
  attachTradeBarBuilder(kit: TradeBarBuilderKit): void {
    const mode = this.tradeBarMode;
    if (mode === null || mode.kit !== null) return;
    mode.kit = kit;
    mode.builder = kit.createBuilder(mode.barType, this.cfg.priceStep);
    const held = mode.held;
    mode.held = createBoundedTradeRing();
    forEachBoundedTradeRing(held, (trade) => this.queueTradeBarTrade(mode, kit, trade));
  }

  /** The builder of a trade-bar series; a series switched without one cannot take bars yet. */
  private requireTradeBarBuilder(mode: TradeBarMode): TradeBarBuilder {
    if (mode.builder === null) {
      throw new Error("CE #533: the trade-bar builder is not attached; load the trade-bar modules before applying bars");
    }
    return mode.builder;
  }

  /**
   * Puts one page of backend trade bars on the series (oldest first). `latest`
   * replaces the series and resumes the live builder after its newest bar, replaying
   * the live trades held while waiting; `older` goes in front of the oldest bar.
   * `repair` replaces the bars from `tradeBarGap.from` on and replays the live trades
   * received since the gap. While trades are missing, a `latest` or `repair` page that does
   * not hold all of them changes nothing.
   * Returns the number of bars added.
   */
  loadTradeBars(bars: readonly FootprintBar[], placement: "latest" | "older" | "repair"): number {
    const mode = this.tradeBarMode;
    if (mode === null) return 0;
    this.requireTradeBarBuilder(mode);
    const incoming: FootprintBar[] = [];
    for (const bar of bars) {
      if (!bar.tradeBar) continue;
      validateBar(bar, 1);
      incoming.push(bar);
    }
    if (placement === "latest") {
      if (mode.gap !== null && !reachesPastGap(incoming, mode.gap)) return 0;
      const pending = mode.pending;
      this.clear();
      mode.awaitingHistory = false;
      mode.liveOnly = incoming.length === 0;
      this.rekeyTradeBars(incoming);
      // clear() gave the mode a fresh builder; it resumes after the page.
      this.requireTradeBarBuilder(mode).resumeAfter(incoming[incoming.length - 1]);
      forEachBoundedTradeRing(pending, (trade) => this.applyTradeBarInput(mode, trade));
      this.recomputeTotalFootprintCells();
      this.revisionValue++;
      this.structureRevisionValue++;
      this.nonTailRevisionValue++;
      this.priceRevisionValue++;
      this.cellsRevisionValue++;
      this.nonTailCellsRevisionValue++;
      return incoming.length;
    }
    if (placement === "repair") return this.repairTradeBars(mode, incoming);
    const first = this.order.length > 0 ? this.bars.get(this.order[0]!)! : undefined;
    const firstInfo = first?.tradeBar;
    const older = firstInfo === undefined
      ? incoming
      : incoming.filter((bar) => {
        const info = bar.tradeBar!;
        if (info.lastId !== null && firstInfo.firstId !== null) return info.lastId < firstInfo.firstId;
        return info.openTime < firstInfo.openTime;
      });
    if (older.length === 0) return 0;
    if (this.order.length + older.length > MAX_SERIES_BARS) {
      older.splice(0, this.order.length + older.length - MAX_SERIES_BARS);
      if (older.length === 0) return 0;
    }
    const existing = this.listReadonly();
    this.rekeyTradeBars([...older, ...existing]);
    if (mode.awaitingHistory) {
      // History arrived only as an older page (no latest page yet): the builder resumes after it.
      this.requireTradeBarBuilder(mode).resumeAfter(older[older.length - 1]);
    }
    this.recomputeTotalFootprintCells();
    this.revisionValue++;
    this.structureRevisionValue++;
    this.nonTailRevisionValue++;
    this.priceRevisionValue++;
    this.cellsRevisionValue++;
    this.nonTailCellsRevisionValue++;
    this.historicalMutationRevisionValue++;
    return older.length;
  }

  /** Starts building from live trades without history (history is off or failed), replaying the held trades. */
  startTradeBarsWithoutHistory(): void {
    const mode = this.tradeBarMode;
    if (mode === null || !mode.awaitingHistory) return;
    this.requireTradeBarBuilder(mode);
    mode.awaitingHistory = false;
    mode.liveOnly = true;
    this.replayPendingTradeBarInputs(mode);
  }

  /**
   * Goes on without the missing trades, for a chart whose history cannot be loaded. The bars
   * they belong to stay `partial`.
   */
  dropTradeBarGap(): void {
    const mode = this.tradeBarMode;
    if (mode === null || mode.gap === null) return;
    mode.gap = null;
    mode.pending = createBoundedTradeRing();
  }

  /** Swaps the bars the gap made wrong for backend bars, then continues with the trades received since (CE #731). */
  private repairTradeBars(mode: TradeBarMode, incoming: FootprintBar[]): number {
    const gap = mode.gap;
    const firstId = incoming[0]?.tradeBar!.firstId ?? null;
    if (gap === null || firstId === null || firstId > gap.afterId + 1 || !reachesPastGap(incoming, gap)) return 0;
    const kept: FootprintBar[] = [];
    for (const bar of this.listReadonly()) {
      const info = bar.tradeBar!;
      if (info.firstId === null || info.lastId === null) return 0;
      if (info.lastId < firstId) kept.push(bar);
      // A bar cut in two by the page would lose the trades in front of it.
      else if (info.firstId < firstId) return 0;
    }
    this.rekeyTradeBars([...kept, ...incoming]);
    mode.gap = null;
    this.requireTradeBarBuilder(mode).resumeAfter(incoming[incoming.length - 1]);
    this.replayPendingTradeBarInputs(mode);
    this.pruneOldestBars();
    this.recomputeTotalFootprintCells();
    this.revisionValue++;
    this.structureRevisionValue++;
    this.nonTailRevisionValue++;
    this.priceRevisionValue++;
    this.cellsRevisionValue++;
    this.nonTailCellsRevisionValue++;
    this.historicalMutationRevisionValue++;
    return incoming.length;
  }

  private replayPendingTradeBarInputs(mode: TradeBarMode): void {
    const pending = mode.pending;
    mode.pending = createBoundedTradeRing();
    forEachBoundedTradeRing(pending, (trade) => this.applyTradeBarInput(mode, trade));
  }

  private resetTradeBarState(mode: TradeBarMode): void {
    mode.builder = mode.kit?.createBuilder(mode.barType, this.cfg.priceStep) ?? null;
    mode.awaitingHistory = true;
    mode.liveOnly = false;
    mode.gap = null;
    mode.pending = createBoundedTradeRing();
    mode.held = createBoundedTradeRing();
    mode.droppedPending = 0;
    mode.closedScratch.length = 0;
  }

  /** Stores bars (oldest first) under unique keys: the open time, moved forward by whole ms on a tie. */
  private rekeyTradeBars(bars: readonly FootprintBar[]): void {
    this.bars.clear();
    this.order = [];
    let previous = Number.NEGATIVE_INFINITY;
    for (const bar of bars) {
      const key = Math.max(bar.tradeBar!.openTime, previous + 1);
      bar.startTime = key;
      this.bars.set(key, bar);
      this.order.push(key);
      previous = key;
    }
    if (bars.length > 0) this.inferPricePrecision(bars);
  }

  private addTradeBarTrade(mode: TradeBarMode, trade: AggTrade): void {
    if (this.referenceMarket && trade.market !== undefined && trade.market !== this.referenceMarket) return;
    const kit = mode.kit;
    if (kit === null) {
      // The builder code is still loading: keep a copy of the trade, as a held history wait does.
      if (pushBoundedTradeRing(mode.held, { ...trade }, TRADE_BAR_PENDING_TRADE_CAP)) {
        mode.droppedPending++;
      }
      return;
    }
    this.queueTradeBarTrade(mode, kit, trade);
  }

  private queueTradeBarTrade(mode: TradeBarMode, kit: TradeBarBuilderKit, trade: AggTrade): void {
    const input = kit.inputFromAggTrade(trade);
    if (input === null) return;
    if (mode.awaitingHistory) {
      if (pushBoundedTradeRing(mode.pending, input, TRADE_BAR_PENDING_TRADE_CAP)) {
        mode.droppedPending++;
      }
      return;
    }
    this.applyTradeBarInput(mode, input);
  }

  private applyTradeBarInput(mode: TradeBarMode, input: TradeBarInput): void {
    const builder = this.requireTradeBarBuilder(mode);
    const closed = mode.closedScratch;
    closed.length = 0;
    const lastId = builder.lastId;
    const gaps = builder.gaps;
    const outcome = builder.push(input, closed);
    if (mode.gap === null && builder.gaps !== gaps) {
      const newest = this.bars.get(this.order[this.order.length - 1]!);
      mode.gap = {
        afterId: lastId!,
        beforeId: input.aggId!,
        from: mode.liveOnly || newest === undefined ? null : newest.tradeBar!.openTime,
      };
    }
    if (mode.gap !== null && pushBoundedTradeRing(mode.pending, input, TRADE_BAR_PENDING_TRADE_CAP)) mode.droppedPending++;
    if (outcome !== "applied") return;
    let structureChanged = false;
    for (const bar of closed) {
      if (this.placeTradeBar(bar)) structureChanged = true;
    }
    const open = builder.openBar;
    if (open !== null && this.placeTradeBar(open)) structureChanged = true;
    closed.length = 0;
    const cell = builder.lastCell;
    if (cell !== null) {
      bumpFootprintCellRevision(cell);
      const owner = open !== null && open.cells.get(cell.priceBin) === cell ? open : undefined;
      if (builder.lastCellCreated) {
        this.totalFootprintCellsValue++;
        const target = owner ?? this.bars.get(this.order[this.order.length - 1]!);
        if (target) bumpFootprintBarKeysRevision(target);
      }
    }
    if (structureChanged && this.pruneOldestBars()) {
      this.nonTailRevisionValue++;
      this.nonTailCellsRevisionValue++;
    }
    this.revisionValue++;
    this.priceRevisionValue++;
    if (cell !== null) this.cellsRevisionValue++;
    if (structureChanged) {
      this.structureRevisionValue++;
      this.nonTailRevisionValue++;
      this.nonTailCellsRevisionValue++;
    }
  }

  /** Adds a bar the builder opened to the end of the series; false when it is already there. */
  private placeTradeBar(bar: FootprintBar): boolean {
    if (this.bars.get(bar.startTime) === bar) return false;
    const last = this.order[this.order.length - 1];
    const key = last === undefined ? bar.tradeBar!.openTime : Math.max(bar.tradeBar!.openTime, last + 1);
    bar.startTime = key;
    this.bars.set(key, bar);
    this.order.push(key);
    return true;
  }

  private insertOrdered(start: number): void {
    const n = this.order.length;
    if (n === 0 || start > this.order[n - 1]) {
      this.order.push(start);
      return;
    }
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.order[mid] < start) lo = mid + 1;
      else hi = mid;
    }
    this.order.splice(lo, 0, start);
  }

  /** Drop the oldest bars once live inserts push the series past MAX_SERIES_BARS. */
  private pruneOldestBars(): boolean {
    const excess = this.order.length - MAX_SERIES_BARS;
    if (excess <= 0) return false;
    this.headEvictionCountValue += excess;
    for (const start of this.order.splice(0, excess)) {
      const removed = this.bars.get(start);
      if (removed) this.totalFootprintCellsValue = Math.max(0, this.totalFootprintCellsValue - (removed.cells?.size ?? 0));
      this.forgetEviction(start);
      this.barCellAccessSeq.delete(start);
      this.bars.delete(start);
      this.refTradeBounds.delete(start);
    }
    return true;
  }

  private inferPricePrecision(bars: readonly FootprintBar[]): void {
    if (this.pricePrecisionExplicit || bars.length === 0) return;
    let inferred = this.cfg.pricePrecision ?? 0;
    for (const bar of bars) {
      inferred = Math.max(
        inferred,
        decimalPlaces(bar.open),
        decimalPlaces(bar.high),
        decimalPlaces(bar.low),
        decimalPlaces(bar.close),
      );
    }
    if (this.cfg.pricePrecision === inferred) return;
    this.cfg.pricePrecision = inferred;
    this.revisionValue++;
  }

  private reconcileCalendarOverlapForStart(start: number): boolean {
    const interval = this.cfg.intervalMs;
    if (monthSpan(interval) === 0 && interval !== WEEK_MS && interval !== 2 * WEEK_MS) return false;
    if (bucketStart(start, interval) === start) {
      const canonicalEnd = bucketEnd(start, interval);
      const fromIdx = lowerBound(this.order, start - interval + 1);
      const toRemove: number[] = [];
      for (let i = fromIdx; i < this.order.length; i++) {
        const candidate = this.order[i];
        if (candidate >= canonicalEnd) break;
        if (candidate === start || bucketStart(candidate, interval) === candidate) continue;
        const removed = this.bars.get(candidate);
        if (removed) this.totalFootprintCellsValue = Math.max(0, this.totalFootprintCellsValue - (removed.cells?.size ?? 0));
        this.forgetEviction(candidate);
        this.barCellAccessSeq.delete(candidate);
        this.bars.delete(candidate);
        this.refTradeBounds.delete(candidate);
        toRemove.push(i);
      }
      if (!toRemove.length) return false;
      for (let k = toRemove.length - 1; k >= 0; k--) {
        this.order.splice(toRemove[k], 1);
      }
      return true;
    }

    const fromIdx = lowerBound(this.order, bucketStart(start, interval));
    const legacyEnd = start + interval;
    for (let i = fromIdx; i < this.order.length; i++) {
      const candidate = this.order[i];
      if (candidate >= legacyEnd) break;
      if (candidate === start || bucketStart(candidate, interval) !== candidate) continue;
      if (bucketEnd(candidate, interval) > start) {
        const removed = this.bars.get(start);
        if (removed) this.totalFootprintCellsValue = Math.max(0, this.totalFootprintCellsValue - (removed.cells?.size ?? 0));
        this.forgetEviction(start);
        this.barCellAccessSeq.delete(start);
        this.bars.delete(start);
        this.refTradeBounds.delete(start);
        const removeIdx = lowerBound(this.order, start);
        if (this.order[removeIdx] === start) {
          this.order.splice(removeIdx, 1);
        }
        return true;
      }
    }
    return false;
  }

  private pruneLegacyCalendarOverlaps(): boolean {
    const interval = this.cfg.intervalMs;
    if (monthSpan(interval) === 0 && interval !== WEEK_MS && interval !== 2 * WEEK_MS) return false;
    const calendarStarts = this.order.filter((start) => bucketStart(start, interval) === start);
    if (!calendarStarts.length) return false;
    let changed = false;
    let calendarIndex = 0;
    for (const start of this.order) {
      if (bucketStart(start, interval) === start) continue;
      while (
        calendarIndex < calendarStarts.length
        && bucketEnd(calendarStarts[calendarIndex], interval) <= start
      ) calendarIndex++;
      if (calendarIndex >= calendarStarts.length) break;
      const legacyEnd = start + interval;
      const calendarStart = calendarStarts[calendarIndex];
      if (calendarStart >= legacyEnd || start >= bucketEnd(calendarStart, interval)) continue;
      const removed = this.bars.get(start);
      if (removed) this.totalFootprintCellsValue = Math.max(0, this.totalFootprintCellsValue - (removed.cells?.size ?? 0));
      this.forgetEviction(start);
      this.barCellAccessSeq.delete(start);
      this.bars.delete(start);
      this.refTradeBounds.delete(start);
      changed = true;
    }
    if (changed) this.order = this.order.filter((start) => this.bars.has(start));
    return changed;
  }
}

function lowerBound(values: readonly number[], target: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function mergeSortedStarts(left: readonly number[], right: readonly number[]): number[] {
  const merged: number[] = [];
  let leftIndex = 0;
  let rightIndex = 0;

  while (leftIndex < left.length || rightIndex < right.length) {
    const leftValue = left[leftIndex];
    const rightValue = right[rightIndex];
    let next: number;
    if (rightIndex >= right.length || (leftIndex < left.length && leftValue < rightValue)) {
      next = leftValue;
      leftIndex++;
    } else if (leftIndex >= left.length || rightValue < leftValue) {
      next = rightValue;
      rightIndex++;
    } else {
      next = leftValue;
      leftIndex++;
      rightIndex++;
    }
    if (merged[merged.length - 1] !== next) merged.push(next);
  }

  return merged;
}

function decimalPlaces(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const text = Math.abs(value).toString().toLowerCase();
  const [coefficient, exponentText] = text.split("e");
  const exponent = exponentText === undefined ? 0 : Number(exponentText);
  const dot = coefficient.indexOf(".");
  const coefficientDecimals = dot < 0 ? 0 : coefficient.length - dot - 1;
  return Math.max(0, Math.min(12, coefficientDecimals - exponent));
}

export function cellImbalance(cell: FootprintCell): number {
  const total = cell.buyVol + cell.sellVol;
  if (total === 0) return 0;
  return (cell.buyVol - cell.sellVol) / total;
}

const cellRevisions = new WeakMap<FootprintCell, number>();
const barCellKeysRevisions = new WeakMap<FootprintBar, number>();

function bumpFootprintCellRevision(cell: FootprintCell): void {
  cellRevisions.set(cell, (cellRevisions.get(cell) ?? 0) + 1);
}

function ensureFootprintBarKeysRevision(bar: FootprintBar): void {
  if (!barCellKeysRevisions.has(bar)) {
    barCellKeysRevisions.set(bar, 0);
  }
}

function bumpFootprintBarKeysRevision(bar: FootprintBar): void {
  barCellKeysRevisions.set(bar, (barCellKeysRevisions.get(bar) ?? 0) + 1);
}

export function getFootprintCellRevision(cell: FootprintCell): number {
  return cellRevisions.get(cell) ?? 0;
}

export function getFootprintBarKeysRevision(bar: FootprintBar): number | undefined {
  return barCellKeysRevisions.get(bar);
}

const sortedBarCellsCache = new WeakMap<
  FootprintBar,
  { keyRev: number; size: number; cells: FootprintCell[] }
>();

/**
 * Returns `bar.cells` sorted ascending by `priceBin`, cached per `bar` until a
 * new price bin is inserted (`cellKeysRevision`) or `bar.cells.size` changes (#293).
 */
export function getSortedFootprintBarCells(bar: FootprintBar): readonly FootprintCell[] {
  const keyRev = barCellKeysRevisions.get(bar) ?? (bar.cellRevision ?? 0);
  const size = bar.cells.size;
  const cached = sortedBarCellsCache.get(bar);
  if (cached && cached.keyRev === keyRev && cached.size === size) {
    return cached.cells;
  }
  const cells = [...bar.cells.values()].sort((a, b) => a.priceBin - b.priceBin);
  sortedBarCellsCache.set(bar, { keyRev, size, cells });
  return cells;
}

/**
 * Returns the `[start, end)` slice of `bar`'s price-sorted cells overlapping
 * `[minVisPrice - step, maxVisPrice]` for bars with `>= 32` cells (#293).
 */
export function getVisibleFootprintCellSlice(
  bar: FootprintBar,
  minVisPrice: number,
  maxVisPrice: number,
  step: number,
): { cells: readonly FootprintCell[]; start: number; end: number } | null {
  if (bar.cells.size < 32 || !Number.isFinite(minVisPrice) || !Number.isFinite(maxVisPrice)) {
    return null;
  }
  const cells = getSortedFootprintBarCells(bar);
  const len = cells.length;
  const minBin = minVisPrice - step;
  let lo = 0;
  let hi = len;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cells[mid].priceBin < minBin) lo = mid + 1;
    else hi = mid;
  }
  const start = lo;
  lo = start;
  hi = len;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cells[mid].priceBin <= maxVisPrice) lo = mid + 1;
    else hi = mid;
  }
  return { cells, start, end: lo };
}

/** True when a bar was constructed solely from live/recovery prints without any history or repair snapshot. */
export function isLiveOnlyProvisionalBar(bar: FootprintBar): boolean {
  if (bar.completeness !== "provisional") return false;
  const sources = bar.sources;
  if (!sources || sources.length === 0) return true;
  return !sources.includes("history");
}
