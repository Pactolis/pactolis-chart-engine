/**
 * Footprint cells the host application supplies (CE #804).
 *
 * The host hands over cells part by part; live trades continue them. One `HostFootprintFeed`
 * keeps, per time bucket, the cells the chart draws and the last trade number they cover, so a
 * trade is counted once whichever side it came from. The package makes no request and does not
 * know where the host's cells come from.
 *
 * Joining host cells and live trades needs trade numbers without holes. Binance spot and futures
 * aggregate ids are such numbers; on any other market live trades are not counted here and a bar
 * gets its cells once it has closed.
 */
import { DataContractError } from "../../../core/dataContracts.js";
import { footprintEnabledAt } from "../../../core/footprintPolicy.js";
import { MAX_SERIES_BARS, type FootprintSeries } from "../../../core/model/footprint.js";
import { quantizeToStep } from "../../../core/priceStep.js";
import { normalizeMarket } from "../../../core/syncAllowlist.js";
import { bucketEnd, bucketStart } from "../../../core/time.js";
import type { AggTrade, FootprintCell } from "../../../core/types.js";

/** Cells of one bar, as the host supplies them. */
export interface HostFootprintBar {
  /** Open time of the bar, UTC ms, on the chart's timeframe grid. */
  readonly startTime: number;
  /** Every price level of the bar; an empty list says the bar is known to have none. */
  readonly cells: Iterable<FootprintCell>;
}

/** One part of host cells; parts may come in any order, newest first by convention. */
export interface HostFootprintPart {
  readonly market: string;
  readonly intervalMs: number;
  /** Price step of the cells. It has to be the chart's own (`getPriceStep()`). */
  readonly priceStep: number;
  readonly bars: readonly HostFootprintBar[];
  /**
   * Number of the last trade the newest bar of this part counts. Needed when that bar is still
   * open: live trades after this number are added on top, the ones up to it are not counted again.
   */
  readonly throughTradeId?: number | string;
}

export interface HostFootprintResult {
  /** Bars whose cells the chart took. A bar it has no candle for yet gets them with the candle. */
  readonly applied: number;
  /** Bars it could not take without losing or repeating trades; ask again with newer cells. */
  readonly rejected: readonly number[];
  /** The part was built for another market, timeframe or price step; nothing changed. */
  readonly stale: boolean;
}

export interface HostFootprintRecord {
  readonly cells: Map<number, FootprintCell>;
  /** Last trade number the cells cover; null when the host supplied the whole, closed bar. */
  through: number | null;
}

/** Aggregate trade ids of these markets grow by one, so a missing trade shows. */
const CONTIGUOUS_TRADE_ID_MARKET = /^BINANCE(_FUTURES)?:/;
const PLAIN_TRADE_ID = /^(0|[1-9][0-9]{0,14})$/;
/** Live trades kept to continue host cells that end before "now". */
export const HOST_FOOTPRINT_TRADE_LOG_CAP = 50_000;

function plainTradeId(value: unknown): number | null {
  const text = typeof value === "number" ? String(value) : value;
  return typeof text === "string" && PLAIN_TRADE_ID.test(text) ? Number(text) : null;
}

function finiteVolume(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

/** Validates host footprint cells without allocating a grid map. */
function validateCells(cells: Iterable<FootprintCell>): void {
  for (const cell of cells) {
    if (!Number.isFinite(cell.priceBin)) {
      throw new DataContractError("INVALID_CELL_PRICE_BIN", "Host footprint cell priceBin must be finite");
    }
    if (!finiteVolume(cell.buyVol) || !finiteVolume(cell.sellVol)) {
      throw new DataContractError("INVALID_CELL_VOLUME", "Host footprint cell volumes must be finite and not negative");
    }
  }
}

/** Copies the host's cells onto the chart's price grid, adding up cells that share a level. */
function cellsOnGrid(cells: Iterable<FootprintCell>, priceStep: number): Map<number, FootprintCell> {
  const grid = new Map<number, FootprintCell>();
  for (const cell of cells) {
    if (!Number.isFinite(cell.priceBin)) {
      throw new DataContractError("INVALID_CELL_PRICE_BIN", "Host footprint cell priceBin must be finite");
    }
    if (!finiteVolume(cell.buyVol) || !finiteVolume(cell.sellVol)) {
      throw new DataContractError("INVALID_CELL_VOLUME", "Host footprint cell volumes must be finite and not negative");
    }
    const bin = quantizeToStep(cell.priceBin, priceStep);
    const existing = grid.get(bin);
    if (!existing) {
      grid.set(bin, {
        priceBin: bin,
        buyVol: cell.buyVol,
        sellVol: cell.sellVol,
        count: cell.count ?? 0,
        buyCount: cell.buyCount ?? 0,
        sellCount: cell.sellCount ?? 0,
      });
    } else {
      existing.buyVol += cell.buyVol;
      existing.sellVol += cell.sellVol;
      existing.count! += cell.count ?? 0;
      existing.buyCount! += cell.buyCount ?? 0;
      existing.sellCount! += cell.sellCount ?? 0;
    }
  }
  return grid;
}

function emptyCell(priceBin: number): FootprintCell {
  return { priceBin, buyVol: 0, sellVol: 0, count: 0, buyCount: 0, sellCount: 0 };
}

export class HostFootprintFeed {
  private readonly records = new Map<number, HostFootprintRecord>();
  private market = "";
  private contiguous = false;
  private active = false;
  /** Live trades with consecutive numbers; `log[logHead + i]` is trade `firstId + i`. */
  private log: AggTrade[] = [];
  private logHead = 0;
  private firstId = 0;
  /** Time of the newest live trade. */
  private lastTime = -Infinity;
  /** Where the host's cells ended before the first live trade came: that trade has to follow it. */
  private anchor: { id: number; time: number } | null = null;

  constructor(private readonly series: FootprintSeries) {}

  private get logLen(): number { return this.log.length - this.logHead; }

  get isActive(): boolean { return this.active; }

  /**
   * Loaded bars with trades whose cells nobody supplied yet, newest first: what the host still
   * has to give. An open bar is left out where live trades could not continue it.
   */
  gaps(now: number): number[] {
    if (!this.active || !this.series.hostProvidesCells) return [];
    const { intervalMs } = this.series.config;
    const missing: number[] = [];
    for (let i = this.series.length - 1; i >= 0; i--) {
      const bar = this.series.at(i)!;
      if (bar.volume <= 0 || this.records.has(bar.startTime) || !footprintEnabledAt(bar.startTime)) continue;
      if (!this.contiguous && Math.max(this.lastTime, now) < bucketEnd(bar.startTime, intervalMs)) continue;
      missing.push(bar.startTime);
    }
    return missing;
  }

  get hasCells(): boolean { return this.records.size > 0; }

  /** Turns the feed on or off for a market; leaving or changing the market forgets everything. */
  configure(market: string, active: boolean): boolean {
    if (this.active === active && (!active || this.market === market)) return false;
    this.active = active;
    this.market = market;
    this.contiguous = CONTIGUOUS_TRADE_ID_MARKET.test(market);
    this.records.clear();
    this.log = [];
    this.logHead = 0;
    this.lastTime = -Infinity;
    this.anchor = null;
    this.series.setHostCells(active ? this.records : null, () => this.rebuild());
    return true;
  }

  /** The timeframe or the price step changed: host cells no longer fit, the kept trades do. */
  private rebuild(): void {
    this.records.clear();
    for (let i = 0; i < this.logLen; i++) this.count(this.log[this.logHead + i]!, this.firstId + i);
  }

  /** Takes one live trade as it arrives, before the candle queue. */
  record(trade: AggTrade): void {
    if (!this.active || !this.contiguous || trade.liquidation === true) return;
    const id = plainTradeId(trade.id);
    if (id === null || !(trade.price > 0) || !(trade.qty > 0) || !Number.isFinite(trade.time)) return;
    if (this.logLen > 0) {
      const next = this.firstId + this.logLen;
      if (id < next) return;
      if (id > next) {
        this.dropBarsMissingTrades(this.lastTime, trade.time, id);
        this.log = [];
        this.logHead = 0;
      }
    } else if (this.anchor !== null && id > this.anchor.id + 1) {
      this.dropBarsMissingTrades(this.anchor.time, trade.time, id);
    }
    if (this.logLen === 0) this.firstId = id;
    this.anchor = null;
    this.log.push(trade);
    if (this.logLen > HOST_FOOTPRINT_TRADE_LOG_CAP) {
      const dropped = this.logLen >> 1;
      this.logHead += dropped;
      this.firstId += dropped;
      // Compact only when the dead prefix exceeds the cap so references are released without O(N) shift per trim.
      if (this.logHead >= HOST_FOOTPRINT_TRADE_LOG_CAP) {
        this.log = this.log.slice(this.logHead);
        this.logHead = 0;
      }
    }
    this.lastTime = Math.max(this.lastTime, trade.time);
    this.count(trade, id);
    this.pruneRecords();
  }

  /** Takes one part. Throws on malformed input before anything changes. */
  apply(part: HostFootprintPart, now: number): { result: HostFootprintResult; changed: number[] } {
    const { intervalMs, priceStep } = this.series.config;
    if (!this.active || normalizeMarket(part.market) !== normalizeMarket(this.market) || part.intervalMs !== intervalMs || part.priceStep !== priceStep) {
      return { result: { applied: 0, rejected: [], stale: true }, changed: [] };
    }
    const through = part.throughTradeId === undefined ? null : plainTradeId(part.throughTradeId);
    if (part.throughTradeId !== undefined && through === null) {
      throw new DataContractError("INVALID_TRADE_ID", "throughTradeId must be a whole trade number");
    }
    let newest = -Infinity;
    for (const bar of part.bars) {
      if (!Number.isSafeInteger(bar.startTime) || bucketStart(bar.startTime, intervalMs) !== bar.startTime) {
        throw new DataContractError("INVALID_BAR_TIME", "Host footprint bar startTime must be on the timeframe grid");
      }
      validateCells(bar.cells);
      if (bar.startTime > newest) newest = bar.startTime;
    }
    // Deduplicate duplicate bar startTimes (last entry wins) only among accepted bars.
    const latestAccepted = new Map<number, HostFootprintBar>();
    const rejectedSet = new Set<number>();
    const timeRef = Math.max(this.lastTime, now);
    const canContinue = through !== null && this.contiguous && this.reachesLog(through);
    for (const bar of part.bars) {
      const start = bar.startTime;
      const closed = timeRef >= bucketEnd(start, intervalMs);
      // Only the newest bar of a part can be cut short by `throughTradeId`.
      if ((closed && (through === null || start !== newest)) || canContinue) {
        latestAccepted.set(start, bar);
        rejectedSet.delete(start);
      } else if (!this.records.has(start) && !latestAccepted.has(start)) {
        rejectedSet.add(start);
      }
    }
    const changed: number[] = [];
    for (const [start, bar] of latestAccepted) {
      const closed = timeRef >= bucketEnd(start, intervalMs);
      const cells = cellsOnGrid(bar.cells, priceStep);
      if (closed && (through === null || start !== newest)) {
        this.records.set(start, { cells, through: null });
      } else {
        this.records.set(start, this.continued(start, cells, through!));
      }
      changed.push(start);
    }
    if (changed.length > 0) this.pruneRecords();
    return { result: { applied: changed.length, rejected: [...rejectedSet], stale: false }, changed };
  }

  /** Whether the kept live trades go on from trade `through` without a hole. */
  private reachesLog(through: number): boolean {
    return this.logLen === 0 || through + 1 >= this.firstId;
  }

  private continued(start: number, cells: Map<number, FootprintCell>, through: number): HostFootprintRecord {
    const { intervalMs } = this.series.config;
    const record: HostFootprintRecord = { cells, through };
    for (let i = Math.max(0, through + 1 - this.firstId); i < this.logLen; i++) {
      const trade = this.log[this.logHead + i]!;
      if (bucketStart(trade.time, intervalMs) === start) this.addToCells(record.cells, trade);
    }
    if (this.logLen === 0) {
      if (this.anchor === null || through >= this.anchor.id) this.anchor = { id: through, time: start };
    } else {
      record.through = Math.max(through, this.firstId + this.logLen - 1);
    }
    return record;
  }

  /** Adds a live trade to its bar's cells, when they are known up to the trade before it. */
  private count(trade: AggTrade, id: number): void {
    const start = bucketStart(trade.time, this.series.config.intervalMs);
    let record = this.records.get(start);
    if (!record) {
      // Counting may only begin with the bar's first trade, so a trade before the bar has to be known.
      if (!(this.log[this.logHead]!.time < start)) return;
      record = { cells: new Map(), through: id - 1 };
      this.records.set(start, record);
    }
    if (record.through === null || id <= record.through) return;
    record.through = id;
    const levels = record.cells.size;
    const cell = this.addToCells(record.cells, trade);
    this.series.noteHostTrade(start, cell, record.cells.size > levels);
  }

  private addToCells(cells: Map<number, FootprintCell>, trade: AggTrade): FootprintCell {
    const bin = quantizeToStep(trade.price, this.series.config.priceStep);
    let cell = cells.get(bin);
    if (!cell) {
      cell = emptyCell(bin);
      cells.set(bin, cell);
    }
    const count = Number.isSafeInteger(trade.tradeCount) && (trade.tradeCount ?? 0) > 0 ? trade.tradeCount! : 1;
    cell.count! += count;
    if (trade.isBuy) {
      cell.buyVol += trade.qty;
      cell.buyCount! += count;
    } else {
      cell.sellVol += trade.qty;
      cell.sellCount! += count;
    }
    return cell;
  }

  /** Trades up to `id` never arrived: the open bars they may belong to wait for the host again. */
  private dropBarsMissingTrades(lastTime: number, time: number, id: number): void {
    const { intervalMs } = this.series.config;
    const from = bucketStart(Math.min(lastTime, time), intervalMs);
    const to = bucketStart(Math.max(lastTime, time), intervalMs);
    const dropped: number[] = [];
    for (const [start, record] of this.records) {
      if (start < from || start > to || record.through === null || record.through >= id - 1) continue;
      dropped.push(start);
    }
    for (const start of dropped) this.records.delete(start);
    if (dropped.length > 0) this.series.syncHostCells(dropped);
  }

  /** Keeps no more bars than a series can hold; the oldest go first. */
  private pruneRecords(): void {
    if (this.records.size <= MAX_SERIES_BARS) return;
    const starts = [...this.records.keys()].sort((a, b) => a - b);
    const dropped = starts.slice(0, starts.length - Math.floor(MAX_SERIES_BARS * 0.9));
    for (const start of dropped) this.records.delete(start);
    this.series.syncHostCells(dropped);
  }
}
