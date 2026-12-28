/**
 * Descriptive volume and delta summaries for Wyckoff, Harmonic PRZ, PO3 and SFP drawings.
 * Loaded lazily together with extendedDrawingTools so charts that never inspect patterns pay no entry cost.
 *
 * Strictly descriptive metrics from closed candles only — never emits trade signals, probabilities, or forecasts.
 */
import type { Drawing } from "../../core/drawingTypes.js";
import { bucketEnd } from "../../core/time.js";
import type { FootprintBar } from "../../core/types.js";
import { harmonicTargets, po3Levels, type Po3RangeLevel } from "./patternTools.js";

/** Bar shape accepted by pattern orderflow helpers; optional `hasDelta` allows explicit availability signaling. */
export type OrderflowInputBar = FootprintBar & { readonly hasDelta?: boolean };

export interface PatternOrderflowOptions {
  readonly intervalMs: number;
  readonly timeframe?: string;
  /** When supplied, bars whose bucket end is greater than `now` are excluded as still open. */
  readonly now?: number;
}

export type MetricAvailability<T> =
  | { readonly status: "available"; readonly value: T }
  | { readonly status: "unavailable"; readonly value: null };

export interface BarFlowMetrics {
  readonly barTime: number;
  readonly volume: MetricAvailability<number>;
  readonly delta: MetricAvailability<number>;
  readonly trailingVolumeRatio: MetricAvailability<number>;
}

export interface WyckoffEventSummary {
  readonly label: string;
  readonly pointIndex: number;
  readonly metrics: BarFlowMetrics | null;
  readonly referenceLabel?: string;
  readonly volumeVsReference?: MetricAvailability<number>;
  readonly note: "climax-volume" | "average-volume" | "low-volume" | "volume-contracted" | "volume-expanded" | "volume-equal" | "unavailable";
}

export interface WyckoffOrderflowSummary {
  readonly kind: "wyckoff";
  readonly timeframe: string | null;
  readonly intervalMs: number;
  readonly events: readonly WyckoffEventSummary[];
}

export interface HarmonicPrzOrderflowSummary {
  readonly kind: "harmonic-prz";
  readonly timeframe: string | null;
  readonly intervalMs: number;
  readonly status: "ok" | "no-zone" | "no-interaction";
  readonly zone: { readonly low: number; readonly high: number } | null;
  readonly barCount: number;
  readonly volumeRatio: MetricAvailability<number>;
  readonly delta: MetricAvailability<number>;
  readonly deltaDivergenceObserved: boolean | null;
}

export interface Po3OrderflowSummary {
  readonly kind: "po3";
  readonly timeframe: string | null;
  readonly intervalMs: number;
  readonly direction: "up" | "down" | null;
  readonly levels: readonly Po3RangeLevel[];
  readonly sweepMetrics: BarFlowMetrics | null;
  readonly invalidationPrice: number | null;
  readonly invalidated: boolean;
  readonly invalidationBarTime: number | null;
}

export interface SfpOrderflowSummary {
  readonly kind: "sfp";
  readonly timeframe: string | null;
  readonly intervalMs: number;
  readonly sweepMetrics: BarFlowMetrics | null;
  readonly invalidationPrice: number | null;
  readonly invalidated: boolean;
  readonly invalidationBarTime: number | null;
}

const TRAILING_WINDOW = 20;
const CLIMAX_RATIO = 1.5;
const LOW_VOLUME_RATIO = 0.8;

const round3 = (value: number): number => Number(value.toFixed(3));
const available = <T>(value: T): MetricAvailability<T> => ({ status: "available", value });
const unavailable = <T>(): MetricAvailability<T> => ({ status: "unavailable", value: null });

/**
 * Reliable delta availability detection for `FootprintBar`:
 * Because `FootprintBar.delta` is always typed as `number`, plain OHLCV candles store `0` with no trade-side data.
 * A bar is treated as having measured delta only when:
 * 1. An explicit `hasDelta` boolean flag is provided on the input bar, or
 * 2. It has non-empty footprint `cells` with finite non-negative buy/sell volumes, or
 * 3. It has `tradeBar` with finite non-negative `buyVolume` and `sellVolume`.
 */
export function hasMeasuredDelta(bar: OrderflowInputBar): boolean {
  if (typeof bar.hasDelta === "boolean") return bar.hasDelta;
  if (bar.cells instanceof Map && bar.cells.size > 0) {
    for (const cell of bar.cells.values()) {
      if (
        !Number.isFinite(cell.buyVol) || cell.buyVol < 0
        || !Number.isFinite(cell.sellVol) || cell.sellVol < 0
      ) {
        return false;
      }
    }
    return true;
  }
  if (
    bar.tradeBar !== undefined
    && Number.isFinite(bar.tradeBar.buyVolume) && bar.tradeBar.buyVolume >= 0
    && Number.isFinite(bar.tradeBar.sellVolume) && bar.tradeBar.sellVolume >= 0
  ) {
    return true;
  }
  return false;
}

function closedBarsOnly(bars: readonly OrderflowInputBar[], options: PatternOrderflowOptions): OrderflowInputBar[] {
  const { intervalMs, now } = options;
  return bars.filter((bar) => {
    if (bar.completeness === "provisional" || bar.completeness === "partial") return false;
    if (bar.tradeBar?.close === "open") return false;
    if (now !== undefined && Number.isFinite(now) && bucketEnd(bar.startTime, intervalMs) > now) return false;
    return true;
  });
}

function findBarIndexAtTime(bars: readonly OrderflowInputBar[], time: number, intervalMs: number): number {
  for (let i = 0; i < bars.length; i++) {
    const start = bars[i]!.startTime;
    if (time >= start && time < bucketEnd(start, intervalMs)) return i;
    if (start > time) return -1;
  }
  return -1;
}

function trailingAverageVolume(bars: readonly OrderflowInputBar[], beforeIndex: number, window = TRAILING_WINDOW): number | null {
  const start = Math.max(0, beforeIndex - window);
  let sum = 0;
  let count = 0;
  for (let i = start; i < beforeIndex; i++) {
    const vol = bars[i]!.volume;
    if (Number.isFinite(vol) && vol > 0) {
      sum += vol;
      count++;
    }
  }
  return count > 0 ? sum / count : null;
}

function barFlowMetrics(bars: readonly OrderflowInputBar[], index: number): BarFlowMetrics | null {
  const bar = bars[index];
  if (!bar) return null;
  const volValid = Number.isFinite(bar.volume) && bar.volume > 0;
  const volume = volValid ? available(round3(bar.volume)) : unavailable<number>();
  const delta = hasMeasuredDelta(bar) && Number.isFinite(bar.delta)
    ? available(round3(bar.delta))
    : unavailable<number>();
  const avgVol = trailingAverageVolume(bars, index);
  const trailingVolumeRatio = volValid && avgVol !== null && avgVol > 0
    ? available(round3(bar.volume / avgVol))
    : unavailable<number>();
  return { barTime: bar.startTime, volume, delta, trailingVolumeRatio };
}

interface CacheEntry<T> {
  barsRef: readonly OrderflowInputBar[];
  barsLength: number;
  firstStart: number;
  lastStart: number;
  key: string;
  value: T;
}

function buildCacheKey(drawing: Drawing, options: PatternOrderflowOptions): string {
  return JSON.stringify([
    drawing.type,
    drawing.points,
    drawing.pointLabels,
    drawing.harmonicPattern,
    drawing.ratioTolerance,
    drawing.dataState,
    options.intervalMs,
    options.timeframe ?? null,
    options.now ?? null,
  ]);
}

function getCached<T>(
  cache: WeakMap<Drawing, CacheEntry<T>>,
  drawing: Drawing,
  bars: readonly OrderflowInputBar[],
  options: PatternOrderflowOptions,
  compute: () => T,
): T {
  const firstStart = bars[0]?.startTime ?? 0;
  const lastStart = bars[bars.length - 1]?.startTime ?? 0;
  const key = buildCacheKey(drawing, options);
  const hit = cache.get(drawing);
  if (
    hit
    && hit.barsRef === bars
    && hit.barsLength === bars.length
    && hit.firstStart === firstStart
    && hit.lastStart === lastStart
    && hit.key === key
  ) {
    return hit.value;
  }
  const value = compute();
  cache.set(drawing, { barsRef: bars, barsLength: bars.length, firstStart, lastStart, key, value });
  return value;
}

const wyckoffCache = new WeakMap<Drawing, CacheEntry<WyckoffOrderflowSummary>>();
const harmonicPrzCache = new WeakMap<Drawing, CacheEntry<HarmonicPrzOrderflowSummary>>();
const po3Cache = new WeakMap<Drawing, CacheEntry<Po3OrderflowSummary>>();
const sfpCache = new WeakMap<Drawing, CacheEntry<SfpOrderflowSummary>>();

const WYCKOFF_CLIMAX_EVENTS = new Set(["SC", "BC"]);
const WYCKOFF_TEST_EVENTS = new Set(["ST", "Test"]);
const WYCKOFF_BREAKOUT_EVENTS = new Set(["SOS", "SOW", "JAC", "BU"]);

/** Descriptive Effort vs. Result volume & delta readout for Wyckoff schematics (memoized per drawing/bars). */
export function wyckoffOrderflowSummary(
  drawing: Drawing,
  bars: readonly OrderflowInputBar[],
  options: PatternOrderflowOptions,
): WyckoffOrderflowSummary {
  return getCached(wyckoffCache, drawing, bars, options, () => {
    const closed = closedBarsOnly(bars, options);
    const timeframe = options.timeframe ?? null;
    if (drawing.type !== "wyckoff-accumulation" && drawing.type !== "wyckoff-distribution") {
      return { kind: "wyckoff", timeframe, intervalMs: options.intervalMs, events: [] };
    }
    const labels = drawing.pointLabels ?? [];
    const climaxLabel = drawing.type === "wyckoff-accumulation" ? "SC" : "BC";
    const sweepLabel = drawing.type === "wyckoff-accumulation" ? "Spring" : "UTAD";
    const refIndexFor = (label: string): number => {
      if (label === "Test") {
        const sweepIdx = labels.indexOf(sweepLabel);
        if (sweepIdx >= 0) return sweepIdx;
      }
      return labels.indexOf(climaxLabel);
    };

    const events: WyckoffEventSummary[] = [];
    for (let i = 0; i < drawing.points.length; i++) {
      const label = labels[i];
      if (!label) continue;
      if (!WYCKOFF_CLIMAX_EVENTS.has(label) && !WYCKOFF_TEST_EVENTS.has(label) && !WYCKOFF_BREAKOUT_EVENTS.has(label)) {
        continue;
      }
      const barIdx = findBarIndexAtTime(closed, drawing.points[i]!.time, options.intervalMs);
      const metrics = barIdx >= 0 ? barFlowMetrics(closed, barIdx) : null;

      if (WYCKOFF_TEST_EVENTS.has(label)) {
        const refPointIdx = refIndexFor(label);
        const refLabel = refPointIdx >= 0 ? labels[refPointIdx]! : undefined;
        const refBarIdx = refPointIdx >= 0 ? findBarIndexAtTime(closed, drawing.points[refPointIdx]!.time, options.intervalMs) : -1;
        const refMetrics = refBarIdx >= 0 ? barFlowMetrics(closed, refBarIdx) : null;
        if (metrics?.volume.status === "available" && refMetrics?.volume.status === "available" && refMetrics.volume.value > 0) {
          const ratio = round3(metrics.volume.value / refMetrics.volume.value);
          events.push({
            label,
            pointIndex: i,
            metrics,
            referenceLabel: refLabel,
            volumeVsReference: available(ratio),
            note: ratio < 1 ? "volume-contracted" : ratio > 1 ? "volume-expanded" : "volume-equal",
          });
        } else {
          events.push({
            label,
            pointIndex: i,
            metrics,
            referenceLabel: refLabel,
            volumeVsReference: unavailable(),
            note: "unavailable",
          });
        }
        continue;
      }

      const ratio = metrics?.trailingVolumeRatio;
      const note = ratio?.status === "available"
        ? (ratio.value >= CLIMAX_RATIO ? "climax-volume" : ratio.value < LOW_VOLUME_RATIO ? "low-volume" : "average-volume")
        : "unavailable";
      events.push({ label, pointIndex: i, metrics, note });
    }
    return { kind: "wyckoff", timeframe, intervalMs: options.intervalMs, events };
  });
}

/** Descriptive volume & delta absorption summary for candles interacting with a Harmonic PRZ zone. */
export function harmonicPrzOrderflowSummary(
  drawing: Drawing,
  bars: readonly OrderflowInputBar[],
  options: PatternOrderflowOptions,
): HarmonicPrzOrderflowSummary {
  return getCached(harmonicPrzCache, drawing, bars, options, () => {
    const closed = closedBarsOnly(bars, options);
    const timeframe = options.timeframe ?? null;
    if (drawing.type !== "harmonic-xabcd" && drawing.type !== "harmonic-abcd") {
      return {
        kind: "harmonic-prz",
        timeframe,
        intervalMs: options.intervalMs,
        status: "no-zone",
        zone: null,
        barCount: 0,
        volumeRatio: unavailable(),
        delta: unavailable(),
        deltaDivergenceObserved: null,
      };
    }

    let zone: { low: number; high: number } | null = null;
    let startTime = 0;
    if (drawing.type === "harmonic-xabcd" && drawing.points.length >= 4) {
      const targets = harmonicTargets(drawing.points.slice(0, 4), drawing.ratioTolerance, drawing.harmonicPattern);
      if (targets.length > 0) {
        zone = {
          low: Math.min(...targets.map((z) => z.low)),
          high: Math.max(...targets.map((z) => z.high)),
        };
      }
      startTime = drawing.points[3]!.time;
    } else if (drawing.type === "harmonic-abcd" && drawing.points.length >= 3) {
      const target = drawing.points[2]!.price + drawing.points[1]!.price - drawing.points[0]!.price;
      if (Number.isFinite(target)) zone = { low: target, high: target };
      startTime = drawing.points[2]!.time;
    }

    if (!zone) {
      return {
        kind: "harmonic-prz",
        timeframe,
        intervalMs: options.intervalMs,
        status: "no-zone",
        zone: null,
        barCount: 0,
        volumeRatio: unavailable(),
        delta: unavailable(),
        deltaDivergenceObserved: null,
      };
    }

    const interacting: OrderflowInputBar[] = [];
    let firstIdx = -1;
    for (let i = 0; i < closed.length; i++) {
      const bar = closed[i]!;
      if (bar.startTime < startTime) continue;
      if (bar.low <= zone.high && bar.high >= zone.low) {
        if (firstIdx < 0) firstIdx = i;
        interacting.push(bar);
      }
    }

    if (!interacting.length) {
      return {
        kind: "harmonic-prz",
        timeframe,
        intervalMs: options.intervalMs,
        status: "no-interaction",
        zone,
        barCount: 0,
        volumeRatio: unavailable(),
        delta: unavailable(),
        deltaDivergenceObserved: null,
      };
    }

    const validVols = interacting.map((b) => b.volume).filter((v) => Number.isFinite(v) && v > 0);
    const avgVol = firstIdx >= 0 ? trailingAverageVolume(closed, firstIdx) : null;
    const volumeRatio = validVols.length > 0 && avgVol !== null && avgVol > 0
      ? available(round3((validVols.reduce((s, v) => s + v, 0) / validVols.length) / avgVol))
      : unavailable<number>();

    const allHaveDelta = interacting.every((b) => hasMeasuredDelta(b) && Number.isFinite(b.delta));
    const netDelta = allHaveDelta ? round3(interacting.reduce((s, b) => s + b.delta, 0)) : null;
    const delta = netDelta !== null ? available(netDelta) : unavailable<number>();

    let deltaDivergenceObserved: boolean | null = null;
    if (netDelta !== null) {
      const priceChange = interacting[interacting.length - 1]!.close - interacting[0]!.open;
      deltaDivergenceObserved = (netDelta < 0 && priceChange > 0) || (netDelta > 0 && priceChange < 0);
    }

    return {
      kind: "harmonic-prz",
      timeframe,
      intervalMs: options.intervalMs,
      status: "ok",
      zone,
      barCount: interacting.length,
      volumeRatio,
      delta,
      deltaDivergenceObserved,
    };
  });
}

/** Descriptive PO3 range-multiple levels (`-1, -2, -2.5, -4`), sweep bar metrics and close invalidation. */
export function po3OrderflowSummary(
  drawing: Drawing,
  bars: readonly OrderflowInputBar[],
  options: PatternOrderflowOptions,
): Po3OrderflowSummary {
  return getCached(po3Cache, drawing, bars, options, () => {
    const closed = closedBarsOnly(bars, options);
    const timeframe = options.timeframe ?? null;
    const computed = po3Levels(drawing);
    if (!computed || drawing.points.length < 3) {
      return {
        kind: "po3",
        timeframe,
        intervalMs: options.intervalMs,
        direction: computed?.direction ?? null,
        levels: computed?.levels ?? [],
        sweepMetrics: null,
        invalidationPrice: null,
        invalidated: false,
        invalidationBarTime: null,
      };
    }

    const sweep = drawing.points[2]!;
    const sweepIdx = findBarIndexAtTime(closed, sweep.time, options.intervalMs);
    const sweepMetrics = sweepIdx >= 0 ? barFlowMetrics(closed, sweepIdx) : null;
    const invalidationPrice = computed.direction !== null ? sweep.price : null;
    let invalidated = false;
    let invalidationBarTime: number | null = null;

    if (invalidationPrice !== null && computed.direction !== null) {
      for (let i = Math.max(0, sweepIdx + 1); i < closed.length; i++) {
        const bar = closed[i]!;
        if (bar.startTime <= sweep.time) continue;
        const breached = computed.direction === "up"
          ? bar.close < invalidationPrice
          : bar.close > invalidationPrice;
        if (breached) {
          invalidated = true;
          invalidationBarTime = bar.startTime;
          break;
        }
      }
    }

    return {
      kind: "po3",
      timeframe,
      intervalMs: options.intervalMs,
      direction: computed.direction,
      levels: computed.levels,
      sweepMetrics,
      invalidationPrice,
      invalidated,
      invalidationBarTime,
    };
  });
}

/** Descriptive sweep-bar volume/delta readout and close-beyond-sweep invalidation for SFP drawings. */
export function sfpOrderflowSummary(
  drawing: Drawing,
  bars: readonly OrderflowInputBar[],
  options: PatternOrderflowOptions,
): SfpOrderflowSummary {
  return getCached(sfpCache, drawing, bars, options, () => {
    const closed = closedBarsOnly(bars, options);
    const timeframe = options.timeframe ?? null;
    if (drawing.type !== "swing-failure-pattern" || drawing.points.length < 2) {
      return {
        kind: "sfp",
        timeframe,
        intervalMs: options.intervalMs,
        sweepMetrics: null,
        invalidationPrice: null,
        invalidated: false,
        invalidationBarTime: null,
      };
    }
    const swing = drawing.points[0]!;
    const sweep = drawing.points[1]!;
    const sweepIdx = findBarIndexAtTime(closed, sweep.time, options.intervalMs);
    const sweepMetrics = sweepIdx >= 0 ? barFlowMetrics(closed, sweepIdx) : null;
    const highSweep = sweep.price > swing.price;
    const lowSweep = sweep.price < swing.price;
    const invalidationPrice = highSweep || lowSweep ? sweep.price : null;
    let invalidated = false;
    let invalidationBarTime: number | null = null;

    if (invalidationPrice !== null) {
      for (let i = Math.max(0, sweepIdx + 1); i < closed.length; i++) {
        const bar = closed[i]!;
        if (bar.startTime <= sweep.time) continue;
        const breached = highSweep ? bar.close > invalidationPrice : bar.close < invalidationPrice;
        if (breached) {
          invalidated = true;
          invalidationBarTime = bar.startTime;
          break;
        }
      }
    }

    return {
      kind: "sfp",
      timeframe,
      intervalMs: options.intervalMs,
      sweepMetrics,
      invalidationPrice,
      invalidated,
      invalidationBarTime,
    };
  });
}
