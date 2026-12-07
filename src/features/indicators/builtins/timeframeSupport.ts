import { selectBaseTimeframe, selectDividingBaseTimeframe } from "../../../core/timeframes.js";

export const COINALYZE_BASE_TIMEFRAME_LABELS: readonly string[] = [
  "1d", "12h", "6h", "4h", "2h", "1h", "30m", "15m", "5m", "1m",
];

/**
 * Maps a chart's timeframe/intervalMs to the backend-supported timeframe that an
 * indicator data source should request. Listed timeframes stay unchanged; valid
 * custom timeframes resolve to their largest evenly-dividing base timeframe;
 * unscalable/invalid intervals return null so callers degrade to "unsupported".
 */
export function resolveIndicatorRequestTimeframe(
  timeframe: string,
  intervalMs: number,
  supportedLabels?: readonly string[],
): { timeframe: string; intervalMs: number } | null {
  const spec = selectBaseTimeframe(intervalMs);
  if (!spec) return null;
  if (!spec.isCustom) {
    return { timeframe: timeframe || spec.label, intervalMs: spec.ms };
  }
  if (!supportedLabels) {
    return { timeframe: spec.baseLabel, intervalMs: spec.baseMs };
  }
  const base = selectDividingBaseTimeframe(intervalMs, supportedLabels);
  return base ? { timeframe: base.timeframe, intervalMs: base.intervalMs } : null;
}
