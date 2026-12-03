import { DEFAULT_ZSCORE_MIN_SPAN_MS, DEFAULT_ZSCORE_WINDOW_MS } from "./rollingZScore.js";

export const DEFAULT_PERCENTILE_WINDOW_MS = DEFAULT_ZSCORE_WINDOW_MS;
export const DEFAULT_PERCENTILE_MIN_SPAN_MS = DEFAULT_ZSCORE_MIN_SPAN_MS;
export const DEFAULT_PERCENTILE_MIN_SAMPLES = 14;

export interface RollingPercentileSample {
  t: number;
  value: number;
}

export interface RollingPercentileOptions {
  /** Sliding window width in ms over `[t - windowMs, t)`. Default 30 days. */
  windowMs?: number;
  /** Minimum elapsed span in ms within the window before emitting a percentile. Default 7 days. */
  minSpanMs?: number;
  /** Minimum sample count in the window before emitting a percentile. Default 14. */
  minSamples?: number;
}

export interface RollingPercentilePoint {
  t: number;
  value: number;
  percentile: number | null;
  count: number;
  spanMs: number;
  insufficientData: boolean;
}

export interface WeightedPercentileSample {
  t: number;
  value: number;
  weight: number;
}

export interface WeightedPercentileOptions {
  /** Optional starting index in `samples` when backed by a ring/head queue. Default 0. */
  head?: number;
  /** Minimum elapsed span in ms within the window before emitting a percentile. Default 7 days. */
  minSpanMs?: number;
  /** Minimum Kish effective sample count `(sumW^2)/sumW2` before emitting. Default 14. */
  minEffectiveSamples?: number;
}

export interface WeightedPercentileResult {
  percentile: number | null;
  insufficientData: boolean;
  sampleCount: number;
  effectiveSamples: number;
  spanMs: number;
}

export type PercentileTier = "extreme-low" | "unusual-low" | "normal" | "unusual-high" | "extreme-high";

export interface PercentileTierThresholds {
  unusual?: readonly [number, number];
  extreme?: readonly [number, number];
}

export const DEFAULT_PERCENTILE_TIERS: {
  readonly unusual: readonly [number, number];
  readonly extreme: readonly [number, number];
} = {
  unusual: [10, 90],
  extreme: [5, 95],
};

interface ResolvedOptions {
  windowMs: number;
  minSpanMs: number;
  minSamples: number;
}

function resolveOptions(options?: RollingPercentileOptions): ResolvedOptions {
  const windowMs =
    typeof options?.windowMs === "number" && Number.isFinite(options.windowMs) && options.windowMs > 0
      ? options.windowMs
      : DEFAULT_PERCENTILE_WINDOW_MS;
  const minSpanMs =
    typeof options?.minSpanMs === "number" && Number.isFinite(options.minSpanMs) && options.minSpanMs >= 0
      ? options.minSpanMs
      : DEFAULT_PERCENTILE_MIN_SPAN_MS;
  const minSamples =
    typeof options?.minSamples === "number" && Number.isFinite(options.minSamples) && options.minSamples >= 1
      ? Math.floor(options.minSamples)
      : DEFAULT_PERCENTILE_MIN_SAMPLES;
  return { windowMs, minSpanMs, minSamples };
}

function lowerBound(arr: readonly number[], target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upperBound(arr: readonly number[], target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Incremental sliding-window percentile calculator over `[t - windowMs, t)` using
 * a sorted array: rank lookup and search are O(log n) via binary search, while
 * insert and eviction use `Array.prototype.splice` (O(n), negligible for 30d windows).
 * Samples must be pushed in non-decreasing timestamp order.
 */
export class RollingPercentileWindow {
  private readonly opts: ResolvedOptions;
  private readonly queue: RollingPercentileSample[] = [];
  private readonly sorted: number[] = [];
  private head = 0;

  constructor(options?: RollingPercentileOptions) {
    this.opts = resolveOptions(options);
  }

  reset(): void {
    this.queue.length = 0;
    this.sorted.length = 0;
    this.head = 0;
  }

  /**
   * Evaluates `value` at timestamp `t` against the prior window `[t - windowMs, t)`
   * using the mid-rank formula `(below + 0.5 * equal) / n * 100`, then inserts
   * `(t, value)` into the window if `value` is finite.
   */
  push(t: number, value: number): RollingPercentilePoint {
    if (!Number.isFinite(t)) {
      return {
        t,
        value,
        percentile: null,
        count: 0,
        spanMs: 0,
        insufficientData: true,
      };
    }

    this.evictBefore(t - this.opts.windowMs);

    const activeCount = this.sorted.length;
    const first = activeCount > 0 ? this.queue[this.head] : null;
    const spanMs = first ? Math.max(0, t - first.t) : 0;

    let percentile: number | null = null;
    let insufficientData = true;

    if (
      Number.isFinite(value)
      && activeCount > 0
      && activeCount >= this.opts.minSamples
      && spanMs >= this.opts.minSpanMs
    ) {
      const below = lowerBound(this.sorted, value);
      const upper = upperBound(this.sorted, value);
      const equal = upper - below;
      const computed = ((below + 0.5 * equal) / activeCount) * 100;
      if (Number.isFinite(computed)) {
        percentile = computed;
        insufficientData = false;
      }
    }

    if (Number.isFinite(value)) {
      this.queue.push({ t, value });
      const insertIdx = upperBound(this.sorted, value);
      this.sorted.splice(insertIdx, 0, value);
    }

    return {
      t,
      value,
      percentile,
      count: activeCount,
      spanMs,
      insufficientData,
    };
  }

  private evictBefore(cutoff: number): void {
    while (this.head < this.queue.length && this.queue[this.head].t < cutoff) {
      const removed = this.queue[this.head];
      this.head++;
      const idx = lowerBound(this.sorted, removed.value);
      if (idx < this.sorted.length && this.sorted[idx] === removed.value) {
        this.sorted.splice(idx, 1);
      }
    }
    if (this.head > 256 && this.head * 2 >= this.queue.length) {
      this.queue.splice(0, this.head);
      this.head = 0;
    }
  }
}

/**
 * Computes rolling mid-rank percentiles over `[t - windowMs, t)` for chronologically ordered samples.
 */
export function rollingPercentile(
  samples: readonly RollingPercentileSample[],
  options?: RollingPercentileOptions,
): RollingPercentilePoint[] {
  if (!samples.length) return [];
  const win = new RollingPercentileWindow(options);
  const out: RollingPercentilePoint[] = new Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    out[i] = win.push(samples[i].t, samples[i].value);
  }
  return out;
}

/**
 * Evaluates weighted mid-rank percentile `(weightBelow + 0.5 * weightEqual) / totalWeight * 100`
 * over event-weighted samples, enforcing both elapsed span and Kish effective sample count.
 */
export function evaluateWeightedPercentile(
  samples: readonly WeightedPercentileSample[],
  evalT: number,
  evalValue: number,
  options?: WeightedPercentileOptions,
): WeightedPercentileResult {
  const head =
    typeof options?.head === "number" && Number.isFinite(options.head) && options.head > 0
      ? Math.floor(options.head)
      : 0;
  const minSpanMs =
    typeof options?.minSpanMs === "number" && Number.isFinite(options.minSpanMs) && options.minSpanMs >= 0
      ? options.minSpanMs
      : DEFAULT_PERCENTILE_MIN_SPAN_MS;
  const minEffectiveSamples =
    typeof options?.minEffectiveSamples === "number"
    && Number.isFinite(options.minEffectiveSamples)
    && options.minEffectiveSamples >= 1
      ? options.minEffectiveSamples
      : DEFAULT_PERCENTILE_MIN_SAMPLES;

  const sampleCount = Math.max(0, samples.length - head);
  if (sampleCount <= 0 || !Number.isFinite(evalT)) {
    return {
      percentile: null,
      insufficientData: true,
      sampleCount: 0,
      effectiveSamples: 0,
      spanMs: 0,
    };
  }

  const spanMs = Math.max(0, evalT - samples[head].t);
  let sumW = 0;
  let sumW2 = 0;
  let weightBelow = 0;
  let weightEqual = 0;

  for (let i = head; i < samples.length; i++) {
    const item = samples[i];
    if (!Number.isFinite(item.value) || !Number.isFinite(item.weight) || !(item.weight > 0)) continue;
    sumW += item.weight;
    sumW2 += item.weight * item.weight;
    if (item.value < evalValue) {
      weightBelow += item.weight;
    } else if (item.value === evalValue) {
      weightEqual += item.weight;
    }
  }

  const effectiveSamples = sumW2 > 0 ? (sumW * sumW) / sumW2 : 0;

  if (
    !Number.isFinite(evalValue)
    || !(sumW > 0)
    || spanMs < minSpanMs
    || effectiveSamples < minEffectiveSamples
  ) {
    return {
      percentile: null,
      insufficientData: true,
      sampleCount,
      effectiveSamples,
      spanMs,
    };
  }

  const percentile = ((weightBelow + 0.5 * weightEqual) / sumW) * 100;
  if (!Number.isFinite(percentile)) {
    return {
      percentile: null,
      insufficientData: true,
      sampleCount,
      effectiveSamples,
      spanMs,
    };
  }

  return {
    percentile,
    insufficientData: false,
    sampleCount,
    effectiveSamples,
    spanMs,
  };
}

/**
 * Classifies a 0–100 percentile into tail regime tiers (`<5 / >95` extreme, `<10 / >90` unusual).
 */
export function percentileTier(
  percentile: number | null | undefined,
  thresholds?: PercentileTierThresholds,
): PercentileTier | null {
  if (typeof percentile !== "number" || !Number.isFinite(percentile)) return null;
  const [extLow, extHigh] = thresholds?.extreme ?? DEFAULT_PERCENTILE_TIERS.extreme;
  const [unLow, unHigh] = thresholds?.unusual ?? DEFAULT_PERCENTILE_TIERS.unusual;
  if (percentile < extLow) return "extreme-low";
  if (percentile > extHigh) return "extreme-high";
  if (percentile < unLow) return "unusual-low";
  if (percentile > unHigh) return "unusual-high";
  return "normal";
}
