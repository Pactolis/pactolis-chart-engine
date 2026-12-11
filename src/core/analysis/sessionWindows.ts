import type { SessionWindow } from "../settings.js";

export type { SessionWindow };

const EMPTY: readonly SessionWindow[] = Object.freeze([]);
const keys = new WeakMap<readonly SessionWindow[], string>();

/**
 * Sort windows by start and drop the ones that cannot be used: a missing id,
 * a non-finite or empty range, a repeated id, or a range that overlaps an
 * earlier window. The result is frozen, so it can be shared and memoized.
 */
export function normalizeSessionWindows(input: readonly SessionWindow[] | null | undefined): readonly SessionWindow[] {
  if (!input || input.length === 0) return EMPTY;
  const candidates: SessionWindow[] = [];
  for (const window of input) {
    if (!window || typeof window.id !== "string" || window.id.length === 0) continue;
    const start = Number(window.start);
    const end = Number(window.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    candidates.push(Object.freeze({ id: window.id, start, end }));
  }
  candidates.sort((a, b) => a.start - b.start || a.end - b.end);
  const ids = new Set<string>();
  const out: SessionWindow[] = [];
  for (const window of candidates) {
    if (ids.has(window.id)) continue;
    const previous = out[out.length - 1];
    if (previous && window.start < previous.end) continue;
    ids.add(window.id);
    out.push(window);
  }
  return out.length === 0 ? EMPTY : Object.freeze(out);
}

/** Stable text key of a window list, memoized per array. */
export function sessionWindowsKey(windows: readonly SessionWindow[] | null | undefined): string {
  if (!windows) return "";
  const cached = keys.get(windows);
  if (cached !== undefined) return cached;
  let key = `${windows.length}`;
  for (const window of windows) key += `;${window.id}@${window.start}-${window.end}`;
  keys.set(windows, key);
  return key;
}

/** Index of the last window that starts at or before `time`, or -1. Windows must be normalized. */
export function sessionWindowIndexAtOrBefore(windows: readonly SessionWindow[], time: number): number {
  let lo = 0;
  let hi = windows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (windows[mid].start <= time) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/** Index of the window that holds `time`, or -1 when `time` is outside every window. */
export function sessionWindowIndexAt(windows: readonly SessionWindow[], time: number): number {
  const index = sessionWindowIndexAtOrBefore(windows, time);
  return index >= 0 && time < windows[index].end ? index : -1;
}

function lowerBoundStart(bars: readonly { startTime: number }[], lo: number, hi: number, time: number): number {
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid].startTime < time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Bar index range `[from, to)` of the session window used for `anchorTime`: the window
 * holding it, or the latest window that started before it. Empty when none started yet.
 */
export function sessionWindowBarRange(
  bars: readonly { startTime: number }[],
  windows: readonly SessionWindow[],
  anchorTime: number,
): [number, number] {
  const index = sessionWindowIndexAtOrBefore(windows, anchorTime);
  if (index < 0) return [0, 0];
  const from = lowerBoundStart(bars, 0, bars.length, windows[index].start);
  const to = lowerBoundStart(bars, from, bars.length, windows[index].end);
  return [from, to];
}
