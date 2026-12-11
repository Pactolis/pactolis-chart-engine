/**
 * Heikin Ashi candle values derived from real OHLC (CE #534).
 *
 * The values only replace the candle body and wick that the candlestick chart draws. The series,
 * price axis, crosshair, last price label and the bar readout keep using the real prices.
 *
 *   haClose = (O + H + L + C) / 4
 *   haOpen  = (previous haOpen + previous haClose) / 2, first bar (O + C) / 2
 *   haHigh  = max(H, haOpen, haClose)
 *   haLow   = min(L, haOpen, haClose)
 *
 * Every bar depends on the one before it, so a change at index k invalidates k..end. The cache
 * keeps the real inputs it computed from and, on each sync, recomputes only from the first bar
 * whose input changed: a live tick touches the last bar only, a new bar touches the previous
 * tail and the new bar, a history load computes once.
 */

export interface HeikinAshiInputBar {
  readonly startTime: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
}

export interface HeikinAshiOhlc {
  open: number;
  high: number;
  low: number;
  close: number;
}

/** Source the cache syncs from; `FootprintSeries` fits it. */
export interface HeikinAshiSource {
  readonly length: number;
  readonly revision: number;
  readonly structureRevision: number;
  readonly nonTailRevision: number;
  readonly resetEpoch: number;
  at(index: number): HeikinAshiInputBar | undefined;
}

export interface HeikinAshiCacheStats {
  /** Syncs that recomputed every bar (first sync, reset, change at index 0). */
  readonly fullRecomputes: number;
  /** Syncs that recomputed only a suffix shorter than the series. */
  readonly partialRecomputes: number;
  /** Bars recomputed over the cache's lifetime. */
  readonly barsComputed: number;
  /** Bars recomputed by the most recent sync that changed anything. */
  readonly lastRecomputedBars: number;
}

/** One-shot Heikin Ashi for an array of bars. */
export function computeHeikinAshi(bars: readonly Omit<HeikinAshiInputBar, "startTime">[]): HeikinAshiOhlc[] {
  const out: HeikinAshiOhlc[] = [];
  let prevOpen = Number.NaN;
  let prevClose = Number.NaN;
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    const close = (bar.open + bar.high + bar.low + bar.close) / 4;
    const open = i === 0 ? (bar.open + bar.close) / 2 : (prevOpen + prevClose) / 2;
    out.push({
      open,
      high: Math.max(bar.high, open, close),
      low: Math.min(bar.low, open, close),
      close,
    });
    prevOpen = open;
    prevClose = close;
  }
  return out;
}

export class HeikinAshiCache {
  private times: number[] = [];
  private inOpen: number[] = [];
  private inHigh: number[] = [];
  private inLow: number[] = [];
  private inClose: number[] = [];
  private haOpen: number[] = [];
  private haHigh: number[] = [];
  private haLow: number[] = [];
  private haClose: number[] = [];
  private syncedRevision = -1;
  private syncedStructureRevision = -1;
  private syncedNonTailRevision = -1;
  private syncedResetEpoch = -1;
  private fullRecomputesValue = 0;
  private partialRecomputesValue = 0;
  private barsComputedValue = 0;
  private lastRecomputedBarsValue = 0;
  private readonly scratch: HeikinAshiOhlc = { open: 0, high: 0, low: 0, close: 0 };

  get length(): number { return this.times.length; }

  get stats(): HeikinAshiCacheStats {
    return {
      fullRecomputes: this.fullRecomputesValue,
      partialRecomputes: this.partialRecomputesValue,
      barsComputed: this.barsComputedValue,
      lastRecomputedBars: this.lastRecomputedBarsValue,
    };
  }

  /** Bring the cache up to date with `source`, recomputing only what changed. */
  sync(source: HeikinAshiSource): void {
    if (
      source.revision === this.syncedRevision
      && source.structureRevision === this.syncedStructureRevision
      && source.nonTailRevision === this.syncedNonTailRevision
      && source.resetEpoch === this.syncedResetEpoch
    ) {
      return;
    }
    const n = source.length;
    let from: number;
    if (source.resetEpoch !== this.syncedResetEpoch || this.times.length === 0) {
      from = 0;
    } else if (
      source.nonTailRevision === this.syncedNonTailRevision
      && n === this.times.length
      && n > 0
      && source.at(n - 1)?.startTime === this.times[n - 1]
    ) {
      // The series reports a tail-only change: only the open bar can have moved, compare it alone.
      from = this.inputDiffers(source.at(n - 1)!, n - 1) ? n - 1 : n;
    } else {
      from = this.firstChangedIndex(source, n);
    }
    if (from < n || n !== this.times.length) this.recompute(source, from, n);
    this.syncedRevision = source.revision;
    this.syncedStructureRevision = source.structureRevision;
    this.syncedNonTailRevision = source.nonTailRevision;
    this.syncedResetEpoch = source.resetEpoch;
  }

  /**
   * Heikin Ashi values of bar `index`, or undefined outside the synced range. The returned object
   * is reused by the next call; copy it to keep it.
   */
  at(index: number): HeikinAshiOhlc | undefined {
    if (!(index >= 0 && index < this.times.length)) return undefined;
    const out = this.scratch;
    out.open = this.haOpen[index];
    out.high = this.haHigh[index];
    out.low = this.haLow[index];
    out.close = this.haClose[index];
    return out;
  }

  private inputDiffers(bar: HeikinAshiInputBar, index: number): boolean {
    return bar.startTime !== this.times[index]
      || bar.open !== this.inOpen[index]
      || bar.high !== this.inHigh[index]
      || bar.low !== this.inLow[index]
      || bar.close !== this.inClose[index];
  }

  private firstChangedIndex(source: HeikinAshiSource, n: number): number {
    const limit = Math.min(n, this.times.length);
    for (let i = 0; i < limit; i++) {
      const bar = source.at(i);
      if (!bar || this.inputDiffers(bar, i)) return i;
    }
    return limit;
  }

  private recompute(source: HeikinAshiSource, from: number, n: number): void {
    this.times.length = n;
    this.inOpen.length = n;
    this.inHigh.length = n;
    this.inLow.length = n;
    this.inClose.length = n;
    this.haOpen.length = n;
    this.haHigh.length = n;
    this.haLow.length = n;
    this.haClose.length = n;
    for (let i = from; i < n; i++) {
      const bar = source.at(i);
      if (!bar) continue;
      const close = (bar.open + bar.high + bar.low + bar.close) / 4;
      const open = i === 0 ? (bar.open + bar.close) / 2 : (this.haOpen[i - 1] + this.haClose[i - 1]) / 2;
      this.times[i] = bar.startTime;
      this.inOpen[i] = bar.open;
      this.inHigh[i] = bar.high;
      this.inLow[i] = bar.low;
      this.inClose[i] = bar.close;
      this.haOpen[i] = open;
      this.haClose[i] = close;
      this.haHigh[i] = Math.max(bar.high, open, close);
      this.haLow[i] = Math.min(bar.low, open, close);
    }
    const computed = Math.max(0, n - from);
    if (computed === 0) return;
    if (from === 0) this.fullRecomputesValue++;
    else this.partialRecomputesValue++;
    this.barsComputedValue += computed;
    this.lastRecomputedBarsValue = computed;
  }
}

const cacheBySource = new WeakMap<object, HeikinAshiCache>();

/**
 * The synced Heikin Ashi cache shared by everything that draws or reads `source`, so the candle
 * renderer and the bar readout compute it once per change.
 */
export function heikinAshiFor(source: HeikinAshiSource): HeikinAshiCache {
  let cache = cacheBySource.get(source);
  if (!cache) {
    cache = new HeikinAshiCache();
    cacheBySource.set(source, cache);
  }
  cache.sync(source);
  return cache;
}
