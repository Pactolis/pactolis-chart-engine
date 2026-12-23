import { WEEK_MS, bucketEnd, bucketStart } from "../../../core/time.js";
import { selectBaseTimeframe } from "../../../core/timeframes.js";
import type { FootprintBar } from "../../../core/types.js";
import type { EnvelopeMeta } from "../../../core/envelope.js";
import type { HistoryQuery } from "../historyContracts.js";
import { HISTORY_MAX_WINDOW_BARS, planHistoryWindows } from "../historyWindowPolicy.js";
import { chartDataSource } from "../chartDataSource.js";

/** Range and base-timeframe facts that every history load and the mount prefetch share. */
export interface HistoryLoadBounds {
  readonly fetchIntervalMs: number;
  readonly aggregationFactor: number;
  readonly isAggregated: boolean;
  readonly effectiveFrom: number;
  readonly effectiveTo: number;
  readonly maxTargetBars: number;
}

export function historyLoadBounds(from: number, to: number, intervalMs: number): HistoryLoadBounds {
  const baseSpec = selectBaseTimeframe(intervalMs);
  const fetchIntervalMs = baseSpec?.baseMs ?? intervalMs;
  const aggregationFactor = baseSpec?.factor ?? 1;
  const isAggregated = aggregationFactor > 1;
  const effectiveFrom = isAggregated && to >= from
    ? bucketStart(from, intervalMs)
    : from;
  const effectiveTo = isAggregated && to >= from
    ? bucketEnd(bucketStart(to, intervalMs), intervalMs) - 1
    : to;
  const maxTargetBars = isAggregated
    ? Math.max(1, Math.floor(HISTORY_MAX_WINDOW_BARS / aggregationFactor))
    : HISTORY_MAX_WINDOW_BARS;
  return { fetchIntervalMs, aggregationFactor, isAggregated, effectiveFrom, effectiveTo, maxTargetBars };
}

/** The candle-only windows of a two-phase load's first phase, newest first. */
export function planFastCandleWindows(input: {
  market: string;
  intervalMs: number;
  bounds: HistoryLoadBounds;
  priceStep: number;
  rebuild: boolean;
  preferCache: boolean | undefined;
  onMeta?: (meta: EnvelopeMeta | undefined) => void;
  signal?: AbortSignal;
  traceId?: string;
}): HistoryQuery[] {
  const { market, intervalMs, bounds } = input;
  return planHistoryWindows({
    markets: [market], from: bounds.effectiveFrom, to: bounds.effectiveTo, interval: intervalMs,
    priceStep: input.priceStep, reference: market, rebuild: input.rebuild,
    includeFootprint: false, preferCache: input.preferCache ?? intervalMs < WEEK_MS,
    candleCoverage: "required", onMeta: input.onMeta, signal: input.signal, traceId: input.traceId,
  }, bounds.maxTargetBars);
}

/** The opening history range a chart asks for: `initialHistoryBars` bars ending now. */
export function initialHistoryFrom(to: number, intervalMs: number): number {
  return Math.max(
    0,
    bucketStart(
      Math.max(0, to - intervalMs * chartDataSource().initialHistoryBars),
      intervalMs,
    ),
  );
}

/**
 * The first candle request of a chart's opening history load, started while the chart is
 * still mounting (#547). The GPU surface does not take part in a history request, so the
 * first candles no longer wait for the WebGPU adapter, device and qualification check.
 *
 * The load that later runs on the mounted chart takes the response with `take` when its
 * own first candle window asks for the same thing. Anything else (another market, step or
 * interval, or a newer open bar) leaves the prefetch unused and the load fetches as before.
 */
export class InitialCandlePrefetch {
  private readonly controller = new AbortController();
  private metas: (EnvelopeMeta | undefined)[] = [];
  /** Null once the load took the response or the prefetch was released, so it cannot keep the bars alive. */
  private bars: Promise<FootprintBar[]> | null;
  private taken = false;

  private constructor(
    readonly market: string,
    readonly intervalMs: number,
    readonly priceStep: number,
    readonly fetchIntervalMs: number,
    readonly query: HistoryQuery,
  ) {
    this.bars = chartDataSource().fetchHistory({
      ...query,
      interval: fetchIntervalMs,
      signal: this.controller.signal,
      onMeta: (meta) => { this.metas.push(meta); },
    });
    // Nothing may await an unused prefetch; keep its failure handled.
    void this.bars.catch(() => undefined);
  }

  /** Start the prefetch, or return null when the opening load cannot be planned here. */
  static start(market: string, intervalMs: number, priceStep: number, now = Date.now()): InitialCandlePrefetch | null {
    try {
      const from = initialHistoryFrom(now, intervalMs);
      const bounds = historyLoadBounds(from, now, intervalMs);
      const windows = planFastCandleWindows({
        market, intervalMs, bounds, priceStep, rebuild: false, preferCache: undefined,
      });
      const first = windows[0];
      if (!first) return null;
      return new InitialCandlePrefetch(market, intervalMs, priceStep, bounds.fetchIntervalMs, first);
    } catch {
      return null;
    }
  }

  get aborted(): boolean {
    return this.controller.signal.aborted;
  }

  /** True when this prefetch already asked for exactly `window` of a load on `market`. */
  matches(market: string, intervalMs: number, fetchIntervalMs: number, window: HistoryQuery): boolean {
    const q = this.query;
    return !this.taken
      && !this.aborted
      && market === this.market
      && intervalMs === this.intervalMs
      && fetchIntervalMs === this.fetchIntervalMs
      && window.priceStep === this.priceStep
      && window.markets.length === 1
      && window.markets[0] === q.markets[0]
      && window.reference === q.reference
      && window.from === q.from
      && window.includeFootprint === q.includeFootprint
      && window.preferCache === q.preferCache
      && window.rebuild === q.rebuild
      && window.candleCoverage === q.candleCoverage
      && q.to <= window.to
      // Same open bar: every closed bar of the window is in the prefetched response.
      && bucketStart(q.to, intervalMs) === bucketStart(window.to, intervalMs);
  }

  /**
   * Hand the response to the load. `onMeta` gets the response metadata in arrival order,
   * as the load's own request would have. Aborting `signal` cancels the request.
   */
  async take(signal: AbortSignal, onMeta: (meta: EnvelopeMeta | undefined) => void): Promise<FootprintBar[]> {
    const pending = this.bars;
    if (pending === null) throw new Error("The initial candle prefetch was already taken or released");
    this.taken = true;
    this.bars = null;
    const abort = (): void => this.abort();
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    try {
      const bars = await pending;
      const metas = this.metas;
      this.metas = [];
      for (const meta of metas) onMeta(meta);
      return bars;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  /** Cancel the request if it is still running and drop the response if it arrived. */
  abort(): void {
    this.bars = null;
    this.metas = [];
    if (!this.controller.signal.aborted) this.controller.abort();
  }
}
