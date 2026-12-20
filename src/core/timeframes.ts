// Candle interval (timeframe) options and custom timeframe resolution for the chart.
import { monthSpan } from "./time.js";

export interface Timeframe {
  label: string;
  ms: number;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MONTH = 30 * DAY; // approximate
const MINUTES_PER_DAY = 1440;
export const MAX_CUSTOM_TIMEFRAME_DAYS = 365;

export const TIMEFRAMES: Timeframe[] = [
  { label: "1m", ms: MIN },
  { label: "5m", ms: 5 * MIN },
  { label: "15m", ms: 15 * MIN },
  { label: "30m", ms: 30 * MIN },
  { label: "1h", ms: HOUR },
  { label: "2h", ms: 2 * HOUR },
  { label: "4h", ms: 4 * HOUR },
  { label: "6h", ms: 6 * HOUR },
  { label: "8h", ms: 8 * HOUR },
  { label: "12h", ms: 12 * HOUR },
  { label: "1d", ms: DAY },
  { label: "3d", ms: 3 * DAY },
  { label: "1w", ms: WEEK },
  { label: "2w", ms: 2 * WEEK },
  { label: "1M", ms: MONTH },
  { label: "2M", ms: 2 * MONTH },
  { label: "3M", ms: 3 * MONTH },
  { label: "6M", ms: 6 * MONTH },
  { label: "12M", ms: 12 * MONTH },
];

/** Listed timeframes accepted by the market-data history endpoint, largest first. */
const BE_LISTED_BASE_TIMEFRAMES: readonly Timeframe[] = [
  { label: "3d", ms: 3 * DAY },
  { label: "1d", ms: DAY },
  { label: "12h", ms: 12 * HOUR },
  { label: "8h", ms: 8 * HOUR },
  { label: "6h", ms: 6 * HOUR },
  { label: "4h", ms: 4 * HOUR },
  { label: "2h", ms: 2 * HOUR },
  { label: "1h", ms: HOUR },
  { label: "30m", ms: 30 * MIN },
  { label: "15m", ms: 15 * MIN },
  { label: "5m", ms: 5 * MIN },
  { label: "1m", ms: MIN },
];

export interface ResolvedTimeframeSpec {
  label: string;
  ms: number;
  isCustom: boolean;
  baseLabel: string;
  baseMs: number;
  factor: number;
}

export type TimeframeParseErrorCode =
  | "EMPTY_INPUT"
  | "INVALID_FORMAT"
  | "NON_POSITIVE_OR_FRACTIONAL"
  | "UNSUPPORTED_UNIT"
  | "INTRADAY_NOT_DAY_DIVISOR"
  | "UNSUPPORTED_WEEK_MULTIPLE"
  | "UNSUPPORTED_MONTH_MULTIPLE"
  | "OUT_OF_RANGE";

export type TimeframeParseResult =
  | { ok: true; label: string; ms: number; spec: ResolvedTimeframeSpec }
  | { ok: false; code: TimeframeParseErrorCode; message: string };

/**
 * Resolves a numeric duration in milliseconds to its canonical timeframe spec
 * and largest evenly-dividing backend-supported base timeframe, or null if invalid.
 */
export function selectBaseTimeframe(intervalMs: number): ResolvedTimeframeSpec | null {
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) return null;

  const listed = TIMEFRAMES.find((tf) => tf.ms === intervalMs);
  if (listed) {
    return {
      label: listed.label,
      ms: listed.ms,
      isCustom: false,
      baseLabel: listed.label,
      baseMs: listed.ms,
      factor: 1,
    };
  }

  if (intervalMs < DAY) {
    if (intervalMs % MIN !== 0) return null;
    const totalMinutes = intervalMs / MIN;
    if (MINUTES_PER_DAY % totalMinutes !== 0) return null;
    const label = intervalMs % HOUR === 0 ? `${intervalMs / HOUR}h` : `${totalMinutes}m`;
    const base = BE_LISTED_BASE_TIMEFRAMES.find((tf) => tf.ms < DAY && intervalMs % tf.ms === 0);
    if (!base) return null;
    return {
      label,
      ms: intervalMs,
      isCustom: true,
      baseLabel: base.label,
      baseMs: base.ms,
      factor: intervalMs / base.ms,
    };
  }

  if (intervalMs % DAY === 0) {
    const days = intervalMs / DAY;
    if (days < 1 || days > MAX_CUSTOM_TIMEFRAME_DAYS) return null;
    const base = BE_LISTED_BASE_TIMEFRAMES.find((tf) => intervalMs % tf.ms === 0);
    if (!base) return null;
    return {
      label: `${days}d`,
      ms: intervalMs,
      isCustom: true,
      baseLabel: base.label,
      baseMs: base.ms,
      factor: intervalMs / base.ms,
    };
  }

  return null;
}

/**
 * Selects the largest listed timeframe from `supportedLabels` that evenly divides `intervalMs`.
 */
export function selectDividingBaseTimeframe(
  intervalMs: number,
  supportedLabels: readonly string[],
): { timeframe: string; intervalMs: number; factor: number } | null {
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) return null;
  const allowed = new Set(supportedLabels);
  const candidates = TIMEFRAMES
    .filter((tf) => allowed.has(tf.label) && intervalMs >= tf.ms && intervalMs % tf.ms === 0)
    .sort((a, b) => b.ms - a.ms);
  const best = candidates[0];
  if (!best) return null;
  return {
    timeframe: best.label,
    intervalMs: best.ms,
    factor: intervalMs / best.ms,
  };
}

function fixedDurationMonthCollisionError(trimmed: string, ms: number): TimeframeParseResult | null {
  const calendarMonths = monthSpan(ms);
  if (calendarMonths <= 0) return null;
  return {
    ok: false,
    code: "UNSUPPORTED_MONTH_MULTIPLE",
    message: `Fixed-duration timeframe "${trimmed}" collides with calendar "${calendarMonths}M"; fixed ${calendarMonths * 30}d candles are not supported separately. Use "${calendarMonths}M" explicitly for calendar months.`,
  };
}

/**
 * Parses and validates a timeframe input string, returning either the resolved
 * canonical spec or an explicit structured error reason.
 */
export function parseTimeframeInputResult(raw: string): TimeframeParseResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      code: "EMPTY_INPUT",
      message: "Timeframe input cannot be empty.",
    };
  }

  const numericMatch = /^([+-]?\d+(?:\.\d+)?)([a-zA-Z]*)$/.exec(trimmed);
  if (!numericMatch) {
    return {
      ok: false,
      code: "INVALID_FORMAT",
      message: `Invalid timeframe format "${trimmed}". Use positive integers with optional unit m, h, d, w, or M.`,
    };
  }

  const rawNum = numericMatch[1];
  const rawUnit = numericMatch[2];
  if (rawNum.includes(".") || rawNum.startsWith("-")) {
    return {
      ok: false,
      code: "NON_POSITIVE_OR_FRACTIONAL",
      message: `Timeframe "${trimmed}" must be a positive whole number.`,
    };
  }

  const value = Number.parseInt(rawNum.replace(/^\+/, ""), 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    return {
      ok: false,
      code: "NON_POSITIVE_OR_FRACTIONAL",
      message: `Timeframe "${trimmed}" must be a positive whole number.`,
    };
  }

  const unit = rawUnit === "M" ? "M" : rawUnit.toLowerCase();
  if (unit !== "" && unit !== "m" && unit !== "h" && unit !== "d" && unit !== "w" && unit !== "M") {
    return {
      ok: false,
      code: "UNSUPPORTED_UNIT",
      message: `Unsupported timeframe unit "${rawUnit}" in "${trimmed}". Supported units are m, h, d, w, and M.`,
    };
  }

  if (unit === "w") {
    const ms = value * WEEK;
    const listed = TIMEFRAMES.find((tf) => tf.ms === ms && tf.label.endsWith("w"));
    if (!listed) {
      return {
        ok: false,
        code: "UNSUPPORTED_WEEK_MULTIPLE",
        message: `Unsupported week timeframe "${trimmed}". Only 1w and 2w are supported.`,
      };
    }
    return { ok: true, label: listed.label, ms: listed.ms, spec: selectBaseTimeframe(listed.ms)! };
  }

  if (unit === "M") {
    const ms = value * MONTH;
    const listed = TIMEFRAMES.find((tf) => tf.ms === ms && tf.label.endsWith("M"));
    if (!listed) {
      return {
        ok: false,
        code: "UNSUPPORTED_MONTH_MULTIPLE",
        message: `Unsupported month timeframe "${trimmed}". Supported month timeframes are 1M, 2M, 3M, 6M, and 12M.`,
      };
    }
    return { ok: true, label: listed.label, ms: listed.ms, spec: selectBaseTimeframe(listed.ms)! };
  }

  if (unit === "d") {
    if (value > MAX_CUSTOM_TIMEFRAME_DAYS) {
      return {
        ok: false,
        code: "OUT_OF_RANGE",
        message: `Day timeframe "${trimmed}" exceeds maximum of ${MAX_CUSTOM_TIMEFRAME_DAYS}d.`,
      };
    }
    const ms = value * DAY;
    const collision = fixedDurationMonthCollisionError(trimmed, ms);
    if (collision) return collision;
    const spec = selectBaseTimeframe(ms);
    if (!spec) {
      return {
        ok: false,
        code: "OUT_OF_RANGE",
        message: `Timeframe "${trimmed}" is out of supported range.`,
      };
    }
    return { ok: true, label: spec.label, ms: spec.ms, spec };
  }

  const totalMinutes = unit === "h" ? value * 60 : value;
  if (!Number.isSafeInteger(totalMinutes) || totalMinutes <= 0) {
    return {
      ok: false,
      code: "OUT_OF_RANGE",
      message: `Timeframe "${trimmed}" is out of supported range.`,
    };
  }

  if (totalMinutes < MINUTES_PER_DAY) {
    if (MINUTES_PER_DAY % totalMinutes !== 0) {
      return {
        ok: false,
        code: "INTRADAY_NOT_DAY_DIVISOR",
        message: `Intraday timeframe "${trimmed}" (${totalMinutes}m) must evenly divide 1440 minutes (24h UTC day).`,
      };
    }
  } else if (totalMinutes % MINUTES_PER_DAY !== 0) {
    return {
      ok: false,
      code: "INTRADAY_NOT_DAY_DIVISOR",
      message: `Timeframe "${trimmed}" (${totalMinutes}m) must evenly divide 1440 minutes or be an integer multiple of 1d.`,
    };
  } else if (totalMinutes / MINUTES_PER_DAY > MAX_CUSTOM_TIMEFRAME_DAYS) {
    return {
      ok: false,
      code: "OUT_OF_RANGE",
      message: `Timeframe "${trimmed}" exceeds maximum of ${MAX_CUSTOM_TIMEFRAME_DAYS}d.`,
    };
  }

  const ms = totalMinutes * MIN;
  const collision = fixedDurationMonthCollisionError(trimmed, ms);
  if (collision) return collision;
  const spec = selectBaseTimeframe(ms);
  if (!spec) {
    return {
      ok: false,
      code: "OUT_OF_RANGE",
      message: `Timeframe "${trimmed}" is out of supported range.`,
    };
  }
  return { ok: true, label: spec.label, ms: spec.ms, spec };
}

/** Resolves either a timeframe label/input or a numeric intervalMs to its spec. */
export function resolveTimeframeSpec(input: string | number): ResolvedTimeframeSpec | null {
  if (typeof input === "number") return selectBaseTimeframe(input);
  const parsed = parseTimeframeInputResult(input);
  return parsed.ok ? parsed.spec : null;
}

/** Canonical display label for an intervalMs (listed or custom), falling back to String(ms). */
export function timeframeLabelForInterval(intervalMs: number): string {
  return selectBaseTimeframe(intervalMs)?.label ?? String(intervalMs);
}
