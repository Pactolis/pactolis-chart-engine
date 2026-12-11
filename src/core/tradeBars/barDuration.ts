// How long each tick, volume or range bar lasted (CE #533).
//
// A bar lasts from its own open to the next bar's open, so the durations of
// neighbouring bars add up to exactly the clock time they cover, gaps between a
// bar's last trade and the next bar's first trade included. The newest bar lasts to
// its last trade, or to `now` while it is still open.
import type { FootprintBar } from "../types.js";

export function barOpenTime(bar: FootprintBar): number {
  return bar.tradeBar?.openTime ?? bar.startTime;
}

/** Where the bar at `index` ends: the next bar's open, or the newest bar's own end. */
export function barEndTime(bars: readonly FootprintBar[], index: number, now: number): number {
  const next = bars[index + 1];
  if (next !== undefined) return barOpenTime(next);
  const bar = bars[index];
  if (bar === undefined) return now;
  const info = bar.tradeBar;
  if (!info) return barOpenTime(bar);
  return info.close === "open" ? Math.max(info.closeTime, now) : info.closeTime;
}

export function barDurationMs(bars: readonly FootprintBar[], index: number, now: number): number {
  const bar = bars[index];
  if (bar === undefined) return 0;
  return Math.max(0, barEndTime(bars, index, now) - barOpenTime(bar));
}

export interface BarDurationSummary {
  /** Bars in the range. */
  count: number;
  /** Sum of the bar durations; equals `endTime - startTime`. */
  totalMs: number;
  startTime: number;
  endTime: number;
  minMs: number;
  maxMs: number;
  averageMs: number;
  medianMs: number;
}

/** Durations of bars `[from, to)`. Returns null for an empty range. */
export function summarizeBarDurations(
  bars: readonly FootprintBar[],
  from: number,
  to: number,
  now: number,
): BarDurationSummary | null {
  const start = Math.max(0, Math.floor(from));
  const end = Math.min(bars.length, Math.ceil(to));
  if (end <= start) return null;
  const durations: number[] = [];
  let totalMs = 0;
  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = 0;
  for (let i = start; i < end; i++) {
    const duration = barDurationMs(bars, i, now);
    durations.push(duration);
    totalMs += duration;
    if (duration < minMs) minMs = duration;
    if (duration > maxMs) maxMs = duration;
  }
  durations.sort((a, b) => a - b);
  const mid = durations.length >> 1;
  const medianMs = durations.length % 2 === 1 ? durations[mid]! : (durations[mid - 1]! + durations[mid]!) / 2;
  return {
    count: durations.length,
    totalMs,
    startTime: barOpenTime(bars[start]!),
    endTime: barEndTime(bars, end - 1, now),
    minMs,
    maxMs,
    averageMs: totalMs / durations.length,
    medianMs,
  };
}

/** Short duration text: `850ms`, `12.4s`, `3m 05s`, `2h 14m`. */
export function formatBarDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "-";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
  const totalSeconds = Math.floor(ms / 1000);
  if (ms < 3_600_000) {
    const minutes = Math.floor(totalSeconds / 60);
    return `${minutes}m ${String(totalSeconds % 60).padStart(2, "0")}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  return `${hours}h ${String(totalMinutes % 60).padStart(2, "0")}m`;
}
