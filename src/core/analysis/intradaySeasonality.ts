/**
 * Client-side UTC intraday seasonality (hourly range % and volume statistics) from closed <= 1h candles.
 * Strictly descriptive — never emits directional forecasts or trade signals.
 * Independent of local timezone and DST.
 */
import { bucketEnd } from "../time.js";
import type { DataCompleteness, TradeBarInfo } from "../types.js";

export const INTRADAY_SEASONALITY_HOUR_MS = 3_600_000;
export const INTRADAY_SEASONALITY_DAY_MS = 86_400_000;
export const INTRADAY_SEASONALITY_DEFAULT_MIN_DAYS = 7;

export interface IntradaySeasonalityBar {
  readonly startTime: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly completeness?: DataCompleteness;
  readonly tradeBar?: Pick<TradeBarInfo, "close">;
}

export interface IntradaySeasonalityOptions {
  /** When supplied, bars whose hourly bucket ends after `now` are excluded as still open. */
  readonly now?: number;
  /** Minimum distinct UTC calendar days required before returning `ok` (default 7). */
  readonly minDays?: number;
}

export interface UtcHourSeasonalityBucket {
  readonly hour: number;
  readonly sampleCount: number;
  readonly meanRangePct: number | null;
  readonly medianRangePct: number | null;
  readonly medianVolume: number | null;
}

export interface LatestHourSeasonalityRank {
  readonly barTime: number;
  readonly hour: number;
  readonly rangePct: number | null;
  readonly volume: number | null;
  readonly priorSampleCount: number;
  /** Percentile rank of latest closed hour's range % against prior same-UTC-hour bars (latest hour excluded). */
  readonly rangePctPercentile: number | null;
  /** Percentile rank of latest closed hour's volume against prior same-UTC-hour bars (latest hour excluded). */
  readonly volumePercentile: number | null;
}

export interface IntradaySeasonalityResult {
  readonly status: "ok" | "insufficient_history";
  readonly dayCount: number;
  readonly minDays: number;
  readonly totalClosedBars: number;
  readonly buckets: readonly UtcHourSeasonalityBucket[];
  readonly latestHour: LatestHourSeasonalityRank | null;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >>> 1;
  return (sorted.length & 1) === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[i]!;
  return sum / values.length;
}

function percentileRank(value: number, distribution: readonly number[]): number | null {
  if (distribution.length === 0 || !Number.isFinite(value)) return null;
  let less = 0;
  let equal = 0;
  for (let i = 0; i < distribution.length; i++) {
    const sample = distribution[i]!;
    if (sample < value) less++;
    else if (sample === value) equal++;
  }
  return ((less + 0.5 * equal) / distribution.length) * 100;
}

function rangePctOf(bar: IntradaySeasonalityBar): number | null {
  if (
    !Number.isFinite(bar.open) || bar.open <= 0
    || !Number.isFinite(bar.high) || !Number.isFinite(bar.low)
  ) {
    return null;
  }
  return ((bar.high - bar.low) / bar.open) * 100;
}

function isValidVolume(volume: number): boolean {
  return Number.isFinite(volume) && volume >= 0;
}

function volumeOf(bar: IntradaySeasonalityBar): number | null {
  return isValidVolume(bar.volume) ? bar.volume : null;
}

function isClosedHourlyBar(bar: IntradaySeasonalityBar, now: number | undefined): boolean {
  if (!Number.isFinite(bar.startTime)) return false;
  if (bar.completeness === "provisional" || bar.completeness === "partial") return false;
  if (bar.tradeBar?.close === "open") return false;
  if (now !== undefined && Number.isFinite(now) && bucketEnd(bar.startTime, INTRADAY_SEASONALITY_HOUR_MS) > now) {
    return false;
  }
  return true;
}

function aggregateClosedHourlyBars(
  bars: readonly IntradaySeasonalityBar[],
  now: number | undefined,
): IntradaySeasonalityBar[] {
  const byHour = new Map<number, {
    startTime: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    firstTime: number;
    lastTime: number;
  }>();
  const excludedHours = new Set<number>();
  const finiteTimes: number[] = [];
  let maxHourKey = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]!;
    if (!Number.isFinite(bar.startTime)) continue;
    const hourKey = Math.floor(bar.startTime / INTRADAY_SEASONALITY_HOUR_MS);
    if (hourKey > maxHourKey) maxHourKey = hourKey;
    if (now === undefined) finiteTimes.push(bar.startTime);
    if (!isClosedHourlyBar(bar, now)) {
      excludedHours.add(hourKey);
      continue;
    }
    const existing = byHour.get(hourKey);
    if (!existing) {
      byHour.set(hourKey, {
        startTime: hourKey * INTRADAY_SEASONALITY_HOUR_MS,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: isValidVolume(bar.volume) ? bar.volume : Number.NaN,
        firstTime: bar.startTime,
        lastTime: bar.startTime,
      });
    } else {
      if (bar.startTime < existing.firstTime) {
        existing.firstTime = bar.startTime;
        existing.open = bar.open;
      }
      if (bar.startTime >= existing.lastTime) {
        existing.lastTime = bar.startTime;
        existing.close = bar.close;
      }
      existing.high = Math.max(existing.high, bar.high);
      existing.low = Math.min(existing.low, bar.low);
      existing.volume = isValidVolume(bar.volume) ? existing.volume + bar.volume : Number.NaN;
    }
  }

  for (const hourKey of excludedHours) {
    byHour.delete(hourKey);
  }

  if (now === undefined && finiteTimes.length >= 2 && byHour.has(maxHourKey)) {
    finiteTimes.sort((a, b) => a - b);
    let stepMs = Number.POSITIVE_INFINITY;
    for (let i = 1; i < finiteTimes.length; i++) {
      const diff = finiteTimes[i]! - finiteTimes[i - 1]!;
      if (diff > 0 && diff < stepMs) stepMs = diff;
    }
    const lastBucket = byHour.get(maxHourKey)!;
    if (
      stepMs < INTRADAY_SEASONALITY_HOUR_MS
      && lastBucket.lastTime + stepMs < (maxHourKey + 1) * INTRADAY_SEASONALITY_HOUR_MS
    ) {
      byHour.delete(maxHourKey);
    }
  }

  return Array.from(byHour.values(), (entry) => ({
    startTime: entry.startTime,
    open: entry.open,
    high: entry.high,
    low: entry.low,
    close: entry.close,
    volume: entry.volume,
  }));
}

/**
 * Aggregates closed <= 1h candles into 24 canonical UTC-hour buckets (`00..23`).
 * - Sub-hourly bars sharing a UTC hour are first combined into one hourly OHLCV bar
 *   (open = earliest, high = max, low = min, close = latest, volume = sum).
 * - Incomplete/open hours are excluded from buckets and percentile calculation.
 * - Missing hours stay empty (`sampleCount: 0`, metrics `null`) rather than zero-filled.
 * - The latest closed hour is excluded from its own percentile sample distribution.
 * - Fewer than `minDays` (default 7) distinct UTC days yields `status: "insufficient_history"`.
 */
export function computeIntradaySeasonality(
  bars: readonly IntradaySeasonalityBar[],
  options: IntradaySeasonalityOptions = {},
): IntradaySeasonalityResult {
  const minDays = Math.max(1, Math.floor(options.minDays ?? INTRADAY_SEASONALITY_DEFAULT_MIN_DAYS));
  const closed = aggregateClosedHourlyBars(bars, options.now);

  const daySet = new Set<number>();
  const rangeBuckets: number[][] = Array.from({ length: 24 }, () => []);
  const volumeBuckets: number[][] = Array.from({ length: 24 }, () => []);
  const countBuckets = new Array<number>(24).fill(0);

  let latestBar: IntradaySeasonalityBar | null = null;
  for (let i = 0; i < closed.length; i++) {
    const bar = closed[i]!;
    daySet.add(Math.floor(bar.startTime / INTRADAY_SEASONALITY_DAY_MS));
    const hour = new Date(bar.startTime).getUTCHours();
    countBuckets[hour]!++;
    const rp = rangePctOf(bar);
    if (rp !== null) rangeBuckets[hour]!.push(rp);
    const vol = volumeOf(bar);
    if (vol !== null) volumeBuckets[hour]!.push(vol);
    if (latestBar === null || bar.startTime > latestBar.startTime) latestBar = bar;
  }

  const buckets: UtcHourSeasonalityBucket[] = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    sampleCount: countBuckets[hour]!,
    meanRangePct: mean(rangeBuckets[hour]!),
    medianRangePct: median(rangeBuckets[hour]!),
    medianVolume: median(volumeBuckets[hour]!),
  }));

  const dayCount = daySet.size;
  if (dayCount < minDays) {
    return {
      status: "insufficient_history",
      dayCount,
      minDays,
      totalClosedBars: closed.length,
      buckets,
      latestHour: null,
    };
  }

  let latestHour: LatestHourSeasonalityRank | null = null;
  if (latestBar !== null) {
    const hour = new Date(latestBar.startTime).getUTCHours();
    const latestRange = rangePctOf(latestBar);
    const latestVol = volumeOf(latestBar);

    const priorRanges: number[] = [];
    const priorVolumes: number[] = [];
    for (let i = 0; i < closed.length; i++) {
      const bar = closed[i]!;
      if (bar === latestBar) continue;
      if (new Date(bar.startTime).getUTCHours() !== hour) continue;
      const rp = rangePctOf(bar);
      if (rp !== null) priorRanges.push(rp);
      const vol = volumeOf(bar);
      if (vol !== null) priorVolumes.push(vol);
    }

    latestHour = {
      barTime: latestBar.startTime,
      hour,
      rangePct: latestRange,
      volume: latestVol,
      priorSampleCount: Math.max(priorRanges.length, priorVolumes.length),
      rangePctPercentile: latestRange !== null ? percentileRank(latestRange, priorRanges) : null,
      volumePercentile: latestVol !== null ? percentileRank(latestVol, priorVolumes) : null,
    };
  }

  return {
    status: "ok",
    dayCount,
    minDays,
    totalClosedBars: closed.length,
    buckets,
    latestHour,
  };
}
