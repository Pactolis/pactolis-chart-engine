export const DAY_MS = 86_400_000;
export const WEEK_MS = 7 * DAY_MS;
export const MONTH_TOKEN_MS = 30 * DAY_MS;

const MONTH_SPANS = new Set([1, 2, 3, 6, 12]);

function utcMonthStart(year: number, month: number): number {
  const d = new Date(0);
  d.setUTCFullYear(year, month, 1);
  d.setUTCHours(0, 0, 0, 0);
  return d.getTime();
}

export function monthSpan(intervalMs: number): number {
  const months = intervalMs / MONTH_TOKEN_MS;
  return Number.isInteger(months) && MONTH_SPANS.has(months) ? months : 0;
}

export function bucketStart(time: number, intervalMs: number): number {
  const months = monthSpan(intervalMs);
  if (months) {
    const d = new Date(time);
    const month = Math.floor(d.getUTCMonth() / months) * months;
    return utcMonthStart(d.getUTCFullYear(), month);
  }
  if (intervalMs === WEEK_MS || intervalMs === 2 * WEEK_MS) {
    const day = Math.floor(time / DAY_MS) * DAY_MS;
    const d = new Date(day);
    const monday = day - ((d.getUTCDay() + 6) % 7) * DAY_MS;
    if (intervalMs === WEEK_MS) return monday;
    const anchor = Date.UTC(1970, 0, 5);
    return anchor + Math.floor((monday - anchor) / intervalMs) * intervalMs;
  }
  return Math.floor(time / intervalMs) * intervalMs;
}

export function bucketEnd(startTime: number, intervalMs: number): number {
  const months = monthSpan(intervalMs);
  if (months) {
    const d = new Date(startTime);
    return utcMonthStart(d.getUTCFullYear(), d.getUTCMonth() + months);
  }
  return bucketStart(startTime + intervalMs, intervalMs);
}

/**
 * Projects a bucket start forward or backward by `steps` intervals from `anchorTime`.
 * Calendar month intervals (1M/2M/3M/6M/12M) step in UTC calendar months rather than
 * multiplying by the 30-day nominal token duration.
 */
export function stepBucketStart(anchorTime: number, steps: number, intervalMs: number): number {
  const months = monthSpan(intervalMs);
  if (months) {
    const d = new Date(anchorTime);
    return utcMonthStart(d.getUTCFullYear(), d.getUTCMonth() + steps * months);
  }
  return anchorTime + steps * intervalMs;
}

/** Time at a fractional number of bars from a bucket start; months keep their calendar length. */
export function projectBarTime(anchorStart: number, bars: number, intervalMs: number): number {
  if (!monthSpan(intervalMs)) return anchorStart + bars * intervalMs;
  const whole = Math.floor(bars);
  const start = stepBucketStart(anchorStart, whole, intervalMs);
  if (whole === bars) return start;
  return start + (bars - whole) * (stepBucketStart(anchorStart, whole + 1, intervalMs) - start);
}

/** Fractional number of bars from a bucket start to `time`; the inverse of `projectBarTime`. */
export function projectBarOffset(anchorStart: number, time: number, intervalMs: number): number {
  const months = monthSpan(intervalMs);
  if (!months) return (time - anchorStart) / intervalMs;
  const start = bucketStart(time, intervalMs);
  const from = new Date(anchorStart);
  const to = new Date(start);
  const whole = ((to.getUTCFullYear() - from.getUTCFullYear()) * 12 + to.getUTCMonth() - from.getUTCMonth()) / months;
  return whole + (time - start) / (bucketEnd(start, intervalMs) - start);
}

/**
 * Returns the bar's exclusive end timestamp. Calendar month time bars (1M/2M/3M/6M/12M)
 * close at their real UTC calendar month end; fixed-duration and trade bars keep
 * `bar.startTime + intervalMs`.
 */
export function barEndTime(bar: { startTime: number; tradeBar?: unknown }, intervalMs: number): number {
  if (bar.tradeBar === undefined && monthSpan(intervalMs) > 0) {
    return bucketEnd(bar.startTime, intervalMs);
  }
  return bar.startTime + intervalMs;
}
