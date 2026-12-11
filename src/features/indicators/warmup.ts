import type { IndicatorDefinition, IndicatorDrawContext, IndicatorInstance, IndicatorPreparedData, IndicatorSettings } from "./types.js";
import { trText } from "../../core/chartLocaleFallbacks.js";
import { getIndicatorDefinition } from "./registry.js";

/**
 * Indicator warm-up (CE #541). An indicator's first values are computed from too few bars; with
 * warm-up on, the chart loads extra OHLC-only bars to the left and does not draw the values that
 * still depend on the missing history.
 */

/** Upper bound for one definition's own warm-up claim; the history budget clips it further. */
export const MAX_INDICATOR_WARMUP_BARS = 100_000;

export interface IndicatorWarmupMeta {
  /** Bars the indicator asked for. */
  bars: number;
  /** First series index whose value is drawn; earlier indices are still warming up. */
  warmedFrom: number;
  /** True when part of the visible range is still warming up. */
  visibleUnwarmed: boolean;
}

/** The definition's warm-up claim for these settings, or 0 when it has none or it throws. */
export function definitionWarmupBars(definition: IndicatorDefinition | undefined, settings: IndicatorSettings): number {
  if (!definition?.warmupBars) return 0;
  try {
    const bars = definition.warmupBars(settings);
    return Number.isFinite(bars) && bars > 0 ? Math.min(MAX_INDICATOR_WARMUP_BARS, Math.ceil(bars)) : 0;
  } catch {
    return 0;
  }
}

/**
 * Largest warm-up among visible instances whose definitions are already loaded. Definitions load
 * lazily, so one still loading adds nothing yet. A worker chart's host can call this with the
 * instances it sends to the worker to size its own history loads.
 */
export function maxIndicatorWarmupBars(instances: ReadonlyArray<IndicatorInstance>): number {
  let bars = 0;
  for (const instance of instances) {
    if (instance.visible === false) continue;
    bars = Math.max(bars, definitionWarmupBars(getIndicatorDefinition(instance.type), instance.settings));
  }
  return bars;
}

/**
 * First index drawn for an indicator that needs `warmupBars` bars: a value counts as warmed once
 * that many bars (the first loaded bar included) have gone into it. 0 when warm-up is off.
 */
export function warmupDrawFloor(ctx: Pick<IndicatorDrawContext, "chart">, warmupBars: number): number {
  if (ctx.chart?.indicatorWarmup !== true || !(warmupBars > 1)) return 0;
  return Math.ceil(warmupBars) - 1;
}

/** Clears the values of points below `floor`, so the unwarmed region is not drawn. */
export function maskUnwarmedPoints<P extends { index: number; value: number | null }>(points: P[], floor: number): P[] {
  if (floor <= 0) return points;
  for (const point of points) {
    if (point.index >= floor) break;
    point.value = null;
  }
  return points;
}

/** Records the warm-up state on prepared data so the header can say the line is warming up. */
export function attachWarmupMeta<T extends IndicatorPreparedData>(prepared: T, warmupBars: number, floor: number, visibleStart: number): T {
  if (floor <= 0) {
    if (prepared.meta && "indicatorWarmup" in prepared.meta) {
      const { indicatorWarmup: _drop, ...rest } = prepared.meta as Record<string, unknown>;
      prepared.meta = rest as T["meta"];
    }
    return prepared;
  }
  const warmup: IndicatorWarmupMeta = { bars: warmupBars, warmedFrom: floor, visibleUnwarmed: visibleStart < floor };
  prepared.meta = { ...(prepared.meta ?? {}), indicatorWarmup: warmup } as T["meta"];
  return prepared;
}

export function readWarmupMeta(prepared: IndicatorPreparedData | undefined): IndicatorWarmupMeta | null {
  const value = prepared?.meta?.indicatorWarmup as IndicatorWarmupMeta | undefined;
  return value && typeof value.warmedFrom === "number" ? value : null;
}

/** Header suffix shown while part of the visible range is still warming up. */
export function warmingUpLabel(): string {
  return trText("indicator.common.warmingUp", "ısınıyor");
}
