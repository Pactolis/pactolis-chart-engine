import { bucketStart } from "../../core/time.js";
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

export interface HigherTimeframeCandleKey {
  market: string;
  timeframe: HigherTimeframe;
}

export interface HigherTimeframeCacheStats {
  entries: number;
  candles: number;
  pinnedEntries: number;
  pinnedKeys: number;
}

export interface RequestHigherTimeframeOptions {
  retryOnStale?: boolean;
  now?: () => number;
}

/** Largest candle count one request may ask for. */
export const HIGHER_TIMEFRAME_MAX_BARS = 2_000;

/** Bounded cache capacity across markets/timeframes (CE #654). */
export const HIGHER_TIMEFRAME_MAX_ENTRIES = 16;
export const HIGHER_TIMEFRAME_MAX_CACHED_CANDLES = 16_000;

/** Bounded retry delays when the host has not finalized a rolled-over candle yet (CE #658). */
export const HIGHER_TIMEFRAME_ROLLOVER_RETRY_DELAYS_MS = [5_000, 15_000, 45_000] as const;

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

interface RolloverRetryState {
  attempt: number;
  expectedClosedEnd: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlight>();
const listeners = new Set<HigherTimeframeCandlesListener>();
const ownerRetainedKeys = new Map<object, Set<string>>();
const pinCounts = new Map<string, number>();
const rolloverRetries = new Map<string, RolloverRetryState>();
let revision = 0;

function keyOf(market: string, timeframe: HigherTimeframe): string {
  return `${market}|${timeframe}`;
}

function clearRolloverRetry(key: string): void {
  const state = rolloverRetries.get(key);
  if (!state) return;
  if (state.timer !== null) clearTimeout(state.timer);
  rolloverRetries.delete(key);
}

function touchCacheEntry(key: string, entry: CacheEntry): void {
  cache.delete(key);
  cache.set(key, entry);
}

function evictCacheKey(key: string): boolean {
  if (!cache.delete(key)) return false;
  clearRolloverRetry(key);
  incrementPerformanceCounter("indicator.htf.cache.evict");
  return true;
}

function totalCachedCandles(): number {
  let candles = 0;
  for (const entry of cache.values()) candles += entry.candles.length;
  return candles;
}

function evictToBudget(): boolean {
  let candles = totalCachedCandles();
  if (cache.size <= HIGHER_TIMEFRAME_MAX_ENTRIES && candles <= HIGHER_TIMEFRAME_MAX_CACHED_CANDLES) {
    return false;
  }
  let evicted = false;
  for (const key of [...cache.keys()]) {
    if (cache.size <= HIGHER_TIMEFRAME_MAX_ENTRIES && candles <= HIGHER_TIMEFRAME_MAX_CACHED_CANDLES) {
      break;
    }
    if (pinCounts.has(key)) continue;
    const entry = cache.get(key);
    if (!entry) continue;
    if (evictCacheKey(key)) {
      candles -= entry.candles.length;
      evicted = true;
    }
  }
  return evicted;
}

function incrementPinCount(key: string): void {
  pinCounts.set(key, (pinCounts.get(key) ?? 0) + 1);
}

function decrementPinCount(key: string): void {
  const next = (pinCounts.get(key) ?? 0) - 1;
  if (next <= 0) {
    pinCounts.delete(key);
    clearRolloverRetry(key);
  } else {
    pinCounts.set(key, next);
  }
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

export function higherTimeframeCacheStats(): HigherTimeframeCacheStats {
  let candles = 0;
  let pinnedEntries = 0;
  for (const [key, entry] of cache) {
    candles += entry.candles.length;
    if (pinCounts.has(key)) pinnedEntries++;
  }
  return {
    entries: cache.size,
    candles,
    pinnedEntries,
    pinnedKeys: pinCounts.size,
  };
}

export function retainHigherTimeframeCandles(
  owner: object,
  keys: readonly HigherTimeframeCandleKey[],
): void {
  const nextKeys = new Set<string>();
  for (const item of keys) {
    if (!item.market || !(item.timeframe in HIGHER_TIMEFRAME_MS)) continue;
    nextKeys.add(keyOf(item.market, item.timeframe));
  }
  const prevKeys = ownerRetainedKeys.get(owner);
  let releasedAny = false;
  if (prevKeys) {
    for (const key of prevKeys) {
      if (!nextKeys.has(key)) {
        decrementPinCount(key);
        releasedAny = true;
      }
    }
  }
  for (const key of nextKeys) {
    if (!prevKeys?.has(key)) incrementPinCount(key);
    const entry = cache.get(key);
    if (entry) touchCacheEntry(key, entry);
  }
  if (nextKeys.size === 0) ownerRetainedKeys.delete(owner);
  else ownerRetainedKeys.set(owner, nextKeys);
  if (releasedAny) evictToBudget();
}

export function releaseHigherTimeframeCandles(
  owner: object,
  options?: { pruneUnpinned?: boolean },
): void {
  const prevKeys = ownerRetainedKeys.get(owner);
  if (prevKeys) {
    ownerRetainedKeys.delete(owner);
    for (const key of prevKeys) decrementPinCount(key);
  }
  if (options?.pruneUnpinned) {
    for (const key of [...cache.keys()]) {
      if (!pinCounts.has(key)) evictCacheKey(key);
    }
  } else if (prevKeys) {
    evictToBudget();
  }
}

export function peekHigherTimeframeCandles(market: string, timeframe: HigherTimeframe): readonly HigherTimeframeCandle[] | null {
  const key = keyOf(market, timeframe);
  const entry = cache.get(key);
  if (!entry) return null;
  touchCacheEntry(key, entry);
  return entry.candles;
}

/** Stores candles for a market and timeframe (a fetch result, or a worker host's push). */
export function seedHigherTimeframeCandles(
  market: string,
  timeframe: HigherTimeframe,
  candles: readonly HigherTimeframeCandle[],
  bars = candles.length,
): void {
  if (!market || !(timeframe in HIGHER_TIMEFRAME_MS)) return;
  const key = keyOf(market, timeframe);
  const normalized = normalizeCandles(candles);
  const nextBars = Math.max(0, Math.floor(bars));
  if (!pinCounts.has(key)) {
    let pinnedEntries = 0;
    let pinnedCandles = 0;
    for (const [existingKey, existing] of cache) {
      if (existingKey === key || !pinCounts.has(existingKey)) continue;
      pinnedEntries++;
      pinnedCandles += existing.candles.length;
    }
    if (
      pinnedEntries + 1 > HIGHER_TIMEFRAME_MAX_ENTRIES
      || pinnedCandles + normalized.length > HIGHER_TIMEFRAME_MAX_CACHED_CANDLES
    ) {
      if (evictCacheKey(key)) revision++;
      else incrementPerformanceCounter("indicator.htf.cache.evict");
      return;
    }
  }
  cache.delete(key);
  cache.set(key, { candles: normalized, bars: nextBars });
  const pendingRetry = rolloverRetries.get(key);
  const newestEnd = normalized[normalized.length - 1]?.endTime ?? -Infinity;
  if (pendingRetry && newestEnd >= pendingRetry.expectedClosedEnd) {
    clearRolloverRetry(key);
  }
  evictToBudget();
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
  const expectedClosedEnd = bucketStart(now, HIGHER_TIMEFRAME_MS[request.timeframe]);
  return last.endTime >= expectedClosedEnd;
}

/**
 * Fetches the candles unless the cache or a running request already covers them. Returns the
 * running promise, or null when nothing had to be fetched.
 */
export function requestHigherTimeframeCandles(
  fetch: HigherTimeframeOhlcFetch,
  request: HigherTimeframeOhlcRequest,
  now = Date.now(),
  options?: RequestHigherTimeframeOptions,
): Promise<void> | null {
  const bars = Math.min(HIGHER_TIMEFRAME_MAX_BARS, Math.max(1, Math.ceil(request.bars)));
  const normalized: HigherTimeframeOhlcRequest = { market: request.market, timeframe: request.timeframe, bars };
  const key = keyOf(normalized.market, normalized.timeframe);
  const expectedClosedEnd = bucketStart(now, HIGHER_TIMEFRAME_MS[normalized.timeframe]);
  if (cacheIsFresh(cache.get(key), normalized, now)) {
    clearRolloverRetry(key);
    incrementPerformanceCounter("indicator.htf.cache.hit");
    return null;
  }
  const running = inFlight.get(key);
  if (running && running.bars >= bars) return null;
  running?.controller.abort();
  const existingRetry = rolloverRetries.get(key);
  if (existingRetry) {
    if (existingRetry.timer !== null) {
      clearTimeout(existingRetry.timer);
      existingRetry.timer = null;
    }
    if (existingRetry.expectedClosedEnd !== expectedClosedEnd) {
      rolloverRetries.delete(key);
    }
  }
  const wasPinnedAtStart = pinCounts.has(key);
  const nowFn = options?.now ?? (() => Date.now());
  const scheduleRetryIfNeeded = (): void => {
    if (!options?.retryOnStale) return;
    if (wasPinnedAtStart && !pinCounts.has(key)) {
      clearRolloverRetry(key);
      return;
    }
    const prev = rolloverRetries.get(key);
    const attempt = prev && prev.expectedClosedEnd === expectedClosedEnd ? prev.attempt : 0;
    if (attempt >= HIGHER_TIMEFRAME_ROLLOVER_RETRY_DELAYS_MS.length) {
      clearRolloverRetry(key);
      return;
    }
    if (prev?.timer !== null && prev?.timer !== undefined) clearTimeout(prev.timer);
    const delayMs = HIGHER_TIMEFRAME_ROLLOVER_RETRY_DELAYS_MS[attempt];
    incrementPerformanceCounter("indicator.htf.rollover.retry");
    const nextState: RolloverRetryState = {
      attempt: attempt + 1,
      expectedClosedEnd,
      timer: null,
    };
    nextState.timer = setTimeout(() => {
      const current = rolloverRetries.get(key);
      if (!current || current !== nextState) return;
      current.timer = null;
      if (wasPinnedAtStart && !pinCounts.has(key)) {
        rolloverRetries.delete(key);
        return;
      }
      void requestHigherTimeframeCandles(fetch, normalized, nowFn(), options);
    }, delayMs);
    rolloverRetries.set(key, nextState);
  };
  const controller = new AbortController();
  const entry: InFlight = { bars, controller };
  inFlight.set(key, entry);
  incrementPerformanceCounter("indicator.htf.fetch");
  return fetch(normalized, controller.signal).then(
    (candles) => {
      if (inFlight.get(key) !== entry) return;
      inFlight.delete(key);
      seedHigherTimeframeCandles(normalized.market, normalized.timeframe, candles, bars);
      const cached = cache.get(key);
      const lastEnd = cached?.candles[cached.candles.length - 1]?.endTime ?? -Infinity;
      if (lastEnd >= expectedClosedEnd) {
        clearRolloverRetry(key);
        return;
      }
      scheduleRetryIfNeeded();
    },
    () => {
      if (inFlight.get(key) === entry) inFlight.delete(key);
      incrementPerformanceCounter("indicator.htf.fetch.error");
      scheduleRetryIfNeeded();
    },
  );
}

/** @internal Test reset. */
export function resetHigherTimeframeCandlesForTests(): void {
  for (const running of inFlight.values()) running.controller.abort();
  inFlight.clear();
  for (const key of [...rolloverRetries.keys()]) clearRolloverRetry(key);
  ownerRetainedKeys.clear();
  pinCounts.clear();
  cache.clear();
  listeners.clear();
  revision++;
}
