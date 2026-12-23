/** Minimum supported value-area fraction across TPO and order-flow profiles. */
export const VALUE_AREA_PERCENT_MIN = 0.01;
/** Maximum supported value-area fraction across TPO and order-flow profiles. */
export const VALUE_AREA_PERCENT_MAX = 0.99;
/** Default value-area fraction when omitted or non-finite. */
export const DEFAULT_VALUE_AREA_PERCENT = 0.7;

/** Clamps `valueAreaPercent` identically across TPO and order-flow profiles. */
export function clampValueAreaPercent(value?: number): number {
  const numeric = typeof value === "number" && Number.isFinite(value)
    ? value
    : DEFAULT_VALUE_AREA_PERCENT;
  return Math.max(VALUE_AREA_PERCENT_MIN, Math.min(VALUE_AREA_PERCENT_MAX, numeric));
}
