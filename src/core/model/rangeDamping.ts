import { PriceRange } from "./priceRange.js";

/** Time constant of an edge that moves outwards: a long wick entering the view must not stay clipped. */
export const RANGE_EXPAND_TAU_MS = 50;
/** Time constant of an edge that moves inwards. */
export const RANGE_SHRINK_TAU_MS = 160;
/** Longest time one step may cover, so a stalled or hidden tab does not finish the whole way in one jump. */
export const RANGE_MAX_STEP_MS = 50;
/** Both edges this close to their targets (CSS px) count as arrived. */
export const RANGE_SETTLE_PX = 0.25;

function dampEdge(current: number, target: number, outwards: boolean, dtMs: number): number {
  return target + (current - target) * Math.exp(-dtMs / (outwards ? RANGE_EXPAND_TAU_MS : RANGE_SHRINK_TAU_MS));
}

/**
 * One step of `current` towards `target`, both in the active scale space (linear price or log).
 * Each edge picks its own time constant, and two short steps cover what one long step does, so the
 * path does not depend on the frame rate.
 */
export function dampRange(current: PriceRange, target: PriceRange, elapsedMs: number): PriceRange {
  const dt = Math.min(RANGE_MAX_STEP_MS, Math.max(0, elapsedMs));
  const min = current.minValue();
  const max = current.maxValue();
  return new PriceRange(
    dampEdge(min, target.minValue(), target.minValue() < min, dt),
    dampEdge(max, target.maxValue(), target.maxValue() > max, dt),
  );
}

/** Whether both edges of `current` are within `RANGE_SETTLE_PX` of `target` on a pane `heightPx` tall. */
export function rangeSettled(current: PriceRange, target: PriceRange, heightPx: number): boolean {
  const unitsPerPx = Math.min(current.length(), target.length()) / Math.max(heightPx, 1);
  const tolerance = RANGE_SETTLE_PX * unitsPerPx;
  return Math.abs(current.minValue() - target.minValue()) <= tolerance
    && Math.abs(current.maxValue() - target.maxValue()) <= tolerance;
}
