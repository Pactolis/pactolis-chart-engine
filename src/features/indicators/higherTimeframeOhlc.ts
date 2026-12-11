import { incrementPerformanceCounter } from "../../core/performanceTelemetry.js";

/**
 * Higher-timeframe OHLC cache for moving averages on a daily or weekly timeframe (CE #541).
 * The host fetches the candles through `IndicatorDataSource.fetchHigherTimeframeOhlc`; a worker
 * chart gets them seeded through its host bridge. Without candles here the indicator falls back
 * to deriving them from the chart's own bars.
 */

export type HigherTimeframe = "daily" | "weekly";

export interface HigherTimeframeCandle {
  /** Period start, epoch ms. */
  startTime: number;
  /** Exclusive period end, epoch ms. */
  endTime: number;
  open?: number;
  high?: number;
  low?: number;
  close: number;
}

export interface HigherTimeframeOhlcRequest {
  market: string;
  timeframe: HigherTimeframe;
  /** Closed candles wanted, newest last. */
  bars: number;
}

export type HigherTimeframeOhlcFetch = (
  request: HigherTimeframeOhlcRequest,
  signal?: AbortSignal,
) => Promise<readonly HigherTimeframeCandle[]>;

export type HigherTimeframeCandlesListener = (
  market: string,
  timeframe: HigherTimeframe,
  candles: readonly HigherTimeframeCandle[],
) => void;

/** Largest candle count one request may ask for. */
export const HIGHER_TIMEFRAME_MAX_BARS = 2_000;

export const HIGHER_TIMEFRAME_MS: Readonly<Record<HigherTimeframe, number>> = {
  daily: 86_400_000,
  weekly: 7 * 86_400_000,
};

interface CacheEntry {
  candles: readonly HigherTimeframeCandle[];
  /** Candle count the cached response was fetched for. */
  bars: number;
}

interface InFlight {
  bars: number;
  controller: AbortController;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlight>();
const listeners = new Set<HigherTimeframeCandlesListener>();
let revision = 0;

function keyOf(market: string, timeframe: HigherTimeframe): string {
  return `${market}|${timeframe}`;
}

function normalizeCandles(candles: readonly HigherTimeframeCandle[]): HigherTimeframeCandle[] {
  const byStart = new Map<number, HigherTimeframeCandle>();
  for (const candle of candles) {
    if (!candle || !Number.isFinite(candle.startTime) || !Number.isFinite(candle.endTime) || !Number.isFinite(candle.close)) continue;
    if (!(candle.endTime > candle.startTime)) continue;
    byStart.set(candle.startTime, {
      startTime: candle.startTime,
      endTime: candle.endTime,
      open: candle.open,
      high: candle.high,
      low: candle.low,
      close: candle.close,
    });
  }
  return [...byStart.values()].sort((a, b) => a.startTime - b.startTime);
}

/** Changes whenever any cached candle set changes; prepared indicator data keys on it. */
export function higherTimeframeCandlesRevision(): number {
  return revision;
}

export function peekHigherTimeframeCandles(market: string, timeframe: HigherTimeframe): readonly HigherTimeframeCandle[] | null {
  return cache.get(keyOf(market, timeframe))?.candles ?? null;
}

/** Stores candles for a market and timeframe (a fetch result, or a worker host's push). */
export function seedHigherTimeframeCandles(
  market: string,
  timeframe: HigherTimeframe,
  candles: readonly HigherTimeframeCandle[],
  bars = candles.length,
): void {
  if (!market || !(timeframe in HIGHER_TIMEFRAME_MS)) return;
  const normalized = normalizeCandles(candles);
  cache.set(keyOf(market, timeframe), { candles: normalized, bars: Math.max(0, Math.floor(bars)) });
  revision++;
  for (const listener of [...listeners]) {
    try {
      listener(market, timeframe, normalized);
    } catch {
      // A listener's failure must not stop the others.
    }
  }
}

export function subscribeHigherTimeframeCandles(listener: HigherTimeframeCandlesListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function cacheIsFresh(entry: CacheEntry | undefined, request: HigherTimeframeOhlcRequest, now: number): boolean {
  if (!entry || entry.bars < request.bars) return false;
  const last = entry.candles[entry.candles.length - 1];
  if (!last) return false;
  // A newer period has closed since the newest cached candle: fetch again.
  return now < last.endTime + HIGHER_TIMEFRAME_MS[request.timeframe];
}

/**
 * Fetches the candles unless the cache or a running request already covers them. Returns the
 * running promise, or null when nothing had to be fetched.
 */
export function requestHigherTimeframeCandles(
  fetch: HigherTimeframeOhlcFetch,
  request: HigherTimeframeOhlcRequest,
  now = Date.now(),
): Promise<void> | null {
  const bars = Math.min(HIGHER_TIMEFRAME_MAX_BARS, Math.max(1, Math.ceil(request.bars)));
  const normalized: HigherTimeframeOhlcRequest = { market: request.market, timeframe: request.timeframe, bars };
  const key = keyOf(normalized.market, normalized.timeframe);
  if (cacheIsFresh(cache.get(key), normalized, now)) {
    incrementPerformanceCounter("indicator.htf.cache.hit");
    return null;
  }
  const running = inFlight.get(key);
  if (running && running.bars >= bars) return null;
  running?.controller.abort();
  const controller = new AbortController();
  const entry: InFlight = { bars, controller };
  inFlight.set(key, entry);
  incrementPerformanceCounter("indicator.htf.fetch");
  return fetch(normalized, controller.signal).then(
    (candles) => {
      if (inFlight.get(key) !== entry) return;
      inFlight.delete(key);
      seedHigherTimeframeCandles(normalized.market, normalized.timeframe, candles, bars);
    },
    () => {
      if (inFlight.get(key) === entry) inFlight.delete(key);
      incrementPerformanceCounter("indicator.htf.fetch.error");
    },
  );
}

/** @internal Test reset. */
export function resetHigherTimeframeCandlesForTests(): void {
  for (const running of inFlight.values()) running.controller.abort();
  inFlight.clear();
  cache.clear();
  listeners.clear();
  revision++;
}
