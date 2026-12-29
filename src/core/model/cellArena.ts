// Flat Structure-of-Arrays (SoA) footprint cell arena, pooled live Int32 open-addressing
// bin table, and M4/Min-Max 4x/16x OHLC pyramid for distant zoom levels.
// All allocations are lazy so series without footprint cell demand allocate zero arena bytes.
import type { FootprintCell } from "../types.js";

export interface CellArenaSlice {
  offset: number;
  length: number;
  capacity: number;
}

const DEFAULT_INITIAL_CAPACITY = 256;
const EMPTY_INT32 = -1;

/**
 * Contiguous SoA storage for closed footprint cells.
 * Reuses freed slices via an exact-fit / first-fit free list and never allocates until the
 * first non-empty slice is requested.
 */
export class CellArena {
  private capacity = 0;
  private cursor = 0;
  private liveCells = 0;
  private readonly freeList: CellArenaSlice[] = [];

  private priceBin: Float64Array | null = null;
  private buyVol: Float64Array | null = null;
  private sellVol: Float64Array | null = null;
  private count: Uint32Array | null = null;
  private buyCount: Uint32Array | null = null;
  private sellCount: Uint32Array | null = null;

  private ensureCapacity(requiredCells: number): void {
    if (requiredCells <= this.capacity) return;
    let nextCap = this.capacity > 0 ? this.capacity : DEFAULT_INITIAL_CAPACITY;
    while (nextCap < requiredCells) nextCap *= 2;

    const nextPriceBin = new Float64Array(nextCap);
    const nextBuyVol = new Float64Array(nextCap);
    const nextSellVol = new Float64Array(nextCap);
    const nextCount = new Uint32Array(nextCap);
    const nextBuyCount = new Uint32Array(nextCap);
    const nextSellCount = new Uint32Array(nextCap);

    if (this.cursor > 0 && this.priceBin) {
      nextPriceBin.set(this.priceBin.subarray(0, this.cursor));
      nextBuyVol.set(this.buyVol!.subarray(0, this.cursor));
      nextSellVol.set(this.sellVol!.subarray(0, this.cursor));
      nextCount.set(this.count!.subarray(0, this.cursor));
      nextBuyCount.set(this.buyCount!.subarray(0, this.cursor));
      nextSellCount.set(this.sellCount!.subarray(0, this.cursor));
    }

    this.priceBin = nextPriceBin;
    this.buyVol = nextBuyVol;
    this.sellVol = nextSellVol;
    this.count = nextCount;
    this.buyCount = nextBuyCount;
    this.sellCount = nextSellCount;
    this.capacity = nextCap;
  }

  /** Allocates (or reuses from the free list) a contiguous slice for `length` cells. */
  allocateSlice(length: number): CellArenaSlice {
    const needed = Math.max(0, Math.floor(length));
    if (needed === 0) {
      return { offset: 0, length: 0, capacity: 0 };
    }

    let bestIndex = -1;
    let bestCap = Infinity;
    for (let i = 0; i < this.freeList.length; i++) {
      const entry = this.freeList[i]!;
      if (entry.capacity >= needed && entry.capacity < bestCap) {
        bestCap = entry.capacity;
        bestIndex = i;
        if (bestCap === needed) break;
      }
    }

    if (bestIndex >= 0) {
      const reused = this.freeList[bestIndex]!;
      this.freeList.splice(bestIndex, 1);
      reused.length = needed;
      this.liveCells += needed;
      return reused;
    }

    this.ensureCapacity(this.cursor + needed);
    const slice: CellArenaSlice = { offset: this.cursor, length: needed, capacity: needed };
    this.cursor += needed;
    this.liveCells += needed;
    return slice;
  }

  /** Returns a slice to the free list so future closed bars can reuse its backing memory. */
  freeSlice(slice: CellArenaSlice): void {
    if (slice.capacity <= 0) return;
    this.liveCells = Math.max(0, this.liveCells - slice.length);
    this.freeList.push({ offset: slice.offset, length: 0, capacity: slice.capacity });
  }

  /** Copies `cells` into a contiguous arena slice and returns the slice descriptor. */
  writeCells(cells: readonly FootprintCell[]): CellArenaSlice {
    const slice = this.allocateSlice(cells.length);
    if (slice.length === 0) return slice;
    const priceBin = this.priceBin!;
    const buyVol = this.buyVol!;
    const sellVol = this.sellVol!;
    const count = this.count!;
    const buyCount = this.buyCount!;
    const sellCount = this.sellCount!;
    const base = slice.offset;
    for (let i = 0; i < slice.length; i++) {
      const cell = cells[i]!;
      const idx = base + i;
      priceBin[idx] = cell.priceBin;
      buyVol[idx] = cell.buyVol;
      sellVol[idx] = cell.sellVol;
      count[idx] = cell.count ?? 0;
      buyCount[idx] = cell.buyCount ?? 0;
      sellCount[idx] = cell.sellCount ?? 0;
    }
    return slice;
  }

  /** Reads a slice back as plain `FootprintCell` objects. */
  readSlice(slice: CellArenaSlice): FootprintCell[] {
    if (slice.length <= 0 || !this.priceBin) return [];
    const out: FootprintCell[] = new Array(slice.length);
    const base = slice.offset;
    for (let i = 0; i < slice.length; i++) {
      const idx = base + i;
      out[i] = {
        priceBin: this.priceBin[idx]!,
        buyVol: this.buyVol![idx]!,
        sellVol: this.sellVol![idx]!,
        count: this.count![idx]!,
        buyCount: this.buyCount![idx]!,
        sellCount: this.sellCount![idx]!,
      };
    }
    return out;
  }

  forEachInSlice(slice: CellArenaSlice, visitor: (priceBin: number, buyVol: number, sellVol: number, count: number, buyCount: number, sellCount: number) => void): void {
    if (slice.length <= 0 || !this.priceBin) return;
    const end = slice.offset + slice.length;
    for (let idx = slice.offset; idx < end; idx++) {
      visitor(
        this.priceBin[idx]!,
        this.buyVol![idx]!,
        this.sellVol![idx]!,
        this.count![idx]!,
        this.buyCount![idx]!,
        this.sellCount![idx]!,
      );
    }
  }

  getAllocatedBytes(): number {
    if (this.capacity === 0) return 0;
    // 3 * Float64 (24B) + 3 * Uint32 (12B) = 36 bytes per cell slot.
    return this.capacity * 36;
  }

  getCapacity(): number {
    return this.capacity;
  }

  getLiveCellCount(): number {
    return this.liveCells;
  }

  clear(): void {
    this.cursor = 0;
    this.liveCells = 0;
    this.freeList.length = 0;
  }

  dispose(): void {
    this.clear();
    this.capacity = 0;
    this.priceBin = null;
    this.buyVol = null;
    this.sellVol = null;
    this.count = null;
    this.buyCount = null;
    this.sellCount = null;
  }
}

function nextPowerOfTwo(value: number): number {
  let cap = 16;
  while (cap < value) cap *= 2;
  return cap;
}

/**
 * Power-of-2 open-addressing hash table backed by flat typed arrays for a single live bar.
 * Keys are integer quantized bin indices (relative to a bar origin) mapped to dense slots.
 */
export class LiveInt32CellTable {
  private mask: number;
  private slotKeys: Int32Array;
  private slotIndices: Int32Array;
  private binKeys: Int32Array;
  private buyVol: Float64Array;
  private sellVol: Float64Array;
  private count: Uint32Array;
  private buyCount: Uint32Array;
  private sellCount: Uint32Array;
  private entryCount = 0;

  constructor(initialCapacity = 32) {
    const tableCap = nextPowerOfTwo(Math.max(16, initialCapacity * 2));
    const entryCap = Math.max(8, tableCap >> 1);
    this.mask = tableCap - 1;
    this.slotKeys = new Int32Array(tableCap);
    this.slotIndices = new Int32Array(tableCap).fill(EMPTY_INT32);
    this.binKeys = new Int32Array(entryCap);
    this.buyVol = new Float64Array(entryCap);
    this.sellVol = new Float64Array(entryCap);
    this.count = new Uint32Array(entryCap);
    this.buyCount = new Uint32Array(entryCap);
    this.sellCount = new Uint32Array(entryCap);
  }

  get size(): number {
    return this.entryCount;
  }

  reset(): void {
    this.slotIndices.fill(EMPTY_INT32);
    this.entryCount = 0;
  }

  private grow(): void {
    const nextTableCap = this.slotKeys.length * 2;
    const nextEntryCap = this.binKeys.length * 2;
    const nextSlotKeys = new Int32Array(nextTableCap);
    const nextSlotIndices = new Int32Array(nextTableCap).fill(EMPTY_INT32);
    const nextMask = nextTableCap - 1;

    for (let i = 0; i < this.entryCount; i++) {
      const key = this.binKeys[i]!;
      let slot = Math.imul(key, 0x9e3779b1) & nextMask;
      while (nextSlotIndices[slot] !== EMPTY_INT32) {
        slot = (slot + 1) & nextMask;
      }
      nextSlotKeys[slot] = key;
      nextSlotIndices[slot] = i;
    }

    const nextBinKeys = new Int32Array(nextEntryCap);
    nextBinKeys.set(this.binKeys.subarray(0, this.entryCount));
    const nextBuyVol = new Float64Array(nextEntryCap);
    nextBuyVol.set(this.buyVol.subarray(0, this.entryCount));
    const nextSellVol = new Float64Array(nextEntryCap);
    nextSellVol.set(this.sellVol.subarray(0, this.entryCount));
    const nextCount = new Uint32Array(nextEntryCap);
    nextCount.set(this.count.subarray(0, this.entryCount));
    const nextBuyCount = new Uint32Array(nextEntryCap);
    nextBuyCount.set(this.buyCount.subarray(0, this.entryCount));
    const nextSellCount = new Uint32Array(nextEntryCap);
    nextSellCount.set(this.sellCount.subarray(0, this.entryCount));

    this.mask = nextMask;
    this.slotKeys = nextSlotKeys;
    this.slotIndices = nextSlotIndices;
    this.binKeys = nextBinKeys;
    this.buyVol = nextBuyVol;
    this.sellVol = nextSellVol;
    this.count = nextCount;
    this.buyCount = nextBuyCount;
    this.sellCount = nextSellCount;
  }

  add(binKey: number, buyDelta: number, sellDelta: number, tradeCount = 1, isBuy = buyDelta >= sellDelta): number {
    const key = binKey | 0;
    if ((this.entryCount + 1) * 2 > this.slotIndices.length || this.entryCount >= this.binKeys.length) {
      this.grow();
    }
    let slot = Math.imul(key, 0x9e3779b1) & this.mask;
    while (true) {
      const idx = this.slotIndices[slot]!;
      if (idx === EMPTY_INT32) {
        const nextIdx = this.entryCount++;
        this.slotKeys[slot] = key;
        this.slotIndices[slot] = nextIdx;
        this.binKeys[nextIdx] = key;
        this.buyVol[nextIdx] = buyDelta;
        this.sellVol[nextIdx] = sellDelta;
        this.count[nextIdx] = tradeCount;
        this.buyCount[nextIdx] = isBuy ? tradeCount : 0;
        this.sellCount[nextIdx] = isBuy ? 0 : tradeCount;
        return nextIdx;
      }
      if (this.slotKeys[slot] === key) {
        this.buyVol[idx] += buyDelta;
        this.sellVol[idx] += sellDelta;
        this.count[idx] += tradeCount;
        if (isBuy) this.buyCount[idx] += tradeCount;
        else this.sellCount[idx] += tradeCount;
        return idx;
      }
      slot = (slot + 1) & this.mask;
    }
  }

  /** Flushes all occupied bins into `arena` as a sorted contiguous slice and resets this table. */
  flushToArena(arena: CellArena, basePrice: number, priceStep: number): CellArenaSlice {
    if (this.entryCount === 0) return { offset: 0, length: 0, capacity: 0 };
    const cells: FootprintCell[] = new Array(this.entryCount);
    for (let i = 0; i < this.entryCount; i++) {
      cells[i] = {
        priceBin: basePrice + this.binKeys[i]! * priceStep,
        buyVol: this.buyVol[i]!,
        sellVol: this.sellVol[i]!,
        count: this.count[i]!,
        buyCount: this.buyCount[i]!,
        sellCount: this.sellCount[i]!,
      };
    }
    cells.sort((a, b) => a.priceBin - b.priceBin);
    const slice = arena.writeCells(cells);
    this.reset();
    return slice;
  }
}

/** Simple pool for reusing `LiveInt32CellTable` instances across live bar rollovers. */
export class LiveCellTablePool {
  private readonly idle: LiveInt32CellTable[] = [];

  acquire(initialCapacity = 32): LiveInt32CellTable {
    const reused = this.idle.pop();
    if (reused) {
      reused.reset();
      return reused;
    }
    return new LiveInt32CellTable(initialCapacity);
  }

  release(table: LiveInt32CellTable): void {
    table.reset();
    this.idle.push(table);
  }

  getIdleCount(): number {
    return this.idle.length;
  }
}

export interface OhlcTuple {
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface OhlcMinMaxPyramid {
  readonly barCount: number;
  /** Origin subtracted before storing values in `Float32Array` to preserve precision on high prices. */
  readonly priceOrigin: number;
  /** 4:1 downsampled `(open, maxHigh, minLow, close)` relative to `priceOrigin`. */
  readonly level4x: Float32Array;
  readonly count4x: number;
  /** 16:1 downsampled `(open, maxHigh, minLow, close)` relative to `priceOrigin`. */
  readonly level16x: Float32Array;
  readonly count16x: number;
}

function aggregateFour(src: Float32Array, srcCount: number, dst: Float32Array, dstIndex: number, start: number): void {
  const end = Math.min(srcCount, start + 4);
  const firstBase = start * 4;
  const open = src[firstBase]!;
  let maxHigh = src[firstBase + 1]!;
  let minLow = src[firstBase + 2]!;
  let close = src[firstBase + 3]!;
  for (let i = start + 1; i < end; i++) {
    const base = i * 4;
    const h = src[base + 1]!;
    const l = src[base + 2]!;
    if (h > maxHigh) maxHigh = h;
    if (l < minLow) minLow = l;
    close = src[base + 3]!;
  }
  const outBase = dstIndex * 4;
  dst[outBase] = open;
  dst[outBase + 1] = maxHigh;
  dst[outBase + 2] = minLow;
  dst[outBase + 3] = close;
}

/**
 * Builds 4:1 and 16:1 M4/Min-Max OHLC pyramids in `Float32Array` layout using a shared
 * `priceOrigin` offset so sub-tick relative precision is preserved for distant-zoom rendering.
 */
export function buildOhlcMinMaxPyramid(bars: readonly OhlcTuple[], priceOrigin?: number): OhlcMinMaxPyramid {
  const barCount = bars.length;
  const origin = priceOrigin !== undefined && Number.isFinite(priceOrigin)
    ? priceOrigin
    : barCount > 0 && Number.isFinite(bars[0]!.open)
      ? bars[0]!.open
      : 0;
  const count4x = Math.ceil(barCount / 4);
  const count16x = Math.ceil(barCount / 16);
  const level4x = new Float32Array(count4x * 4);
  const level16x = new Float32Array(count16x * 4);

  for (let g = 0; g < count4x; g++) {
    const start = g * 4;
    const end = Math.min(barCount, start + 4);
    const first = bars[start]!;
    let maxHigh = first.high - origin;
    let minLow = first.low - origin;
    let close = first.close - origin;
    for (let i = start + 1; i < end; i++) {
      const bar = bars[i]!;
      const h = bar.high - origin;
      const l = bar.low - origin;
      if (h > maxHigh) maxHigh = h;
      if (l < minLow) minLow = l;
      close = bar.close - origin;
    }
    const base = g * 4;
    level4x[base] = first.open - origin;
    level4x[base + 1] = maxHigh;
    level4x[base + 2] = minLow;
    level4x[base + 3] = close;
  }

  for (let g = 0; g < count16x; g++) {
    aggregateFour(level4x, count4x, level16x, g, g * 4);
  }

  return { barCount, priceOrigin: origin, level4x, count4x, level16x, count16x };
}

/** Reads one bucket from the 4x or 16x pyramid level back in absolute price coordinates. */
export function readOhlcPyramidBucket(
  pyramid: OhlcMinMaxPyramid,
  factor: 4 | 16,
  bucketIndex: number,
): OhlcTuple | null {
  const data = factor === 4 ? pyramid.level4x : pyramid.level16x;
  const count = factor === 4 ? pyramid.count4x : pyramid.count16x;
  if (bucketIndex < 0 || bucketIndex >= count) return null;
  const base = bucketIndex * 4;
  const origin = pyramid.priceOrigin;
  return {
    open: origin + data[base]!,
    high: origin + data[base + 1]!,
    low: origin + data[base + 2]!,
    close: origin + data[base + 3]!,
  };
}

/** Queries the merged M4/Min-Max OHLC envelope over `[fromBucket, toBucket)` in O(span). */
export function queryOhlcMinMaxRange(
  pyramid: OhlcMinMaxPyramid,
  factor: 4 | 16,
  fromBucket: number,
  toBucket: number,
): OhlcTuple | null {
  const data = factor === 4 ? pyramid.level4x : pyramid.level16x;
  const count = factor === 4 ? pyramid.count4x : pyramid.count16x;
  const start = Math.max(0, fromBucket);
  const end = Math.min(count, toBucket);
  if (end <= start) return null;
  const firstBase = start * 4;
  const open = data[firstBase]!;
  let maxHigh = data[firstBase + 1]!;
  let minLow = data[firstBase + 2]!;
  let close = data[firstBase + 3]!;
  for (let b = start + 1; b < end; b++) {
    const base = b * 4;
    const h = data[base + 1]!;
    const l = data[base + 2]!;
    if (h > maxHigh) maxHigh = h;
    if (l < minLow) minLow = l;
    close = data[base + 3]!;
  }
  const origin = pyramid.priceOrigin;
  return {
    open: origin + open,
    high: origin + maxHigh,
    low: origin + minLow,
    close: origin + close,
  };
}
