import { isTradeBarType, parseBarType } from "../../core/tradeBars/barType.js";
import {
  TRADE_BAR_UNSUPPORTED_MESSAGE,
  tradeBarIndicatorSupport,
  type TradeBarUnsupportedReason,
} from "../../core/tradeBars/tradeBarSupport.js";
import type { IndicatorChartContext, IndicatorPreparedData } from "./types.js";

// CE #533: indicators that line data up by clock time are switched off on tick, volume
// and range bars. They report status "unsupported" with a fixed message and are not drawn.

export interface TradeBarUnsupportedMeta extends Record<string, unknown> {
  tradeBarUnsupported: TradeBarUnsupportedReason;
}

/** True when the chart context says the chart draws tick, volume or range bars. */
export function chartDrawsTradeBars(chart: IndicatorChartContext | undefined): boolean {
  if (!chart?.barType) return false;
  const parsed = parseBarType(chart.barType);
  return parsed.ok && isTradeBarType(parsed.barType);
}

/**
 * The prepared data an indicator reports when it can't run on the chart's bars, or null
 * when it runs (time bars, or an indicator that works on bar index).
 */
export function tradeBarUnsupportedPrepared(
  type: string,
  chart: IndicatorChartContext | undefined,
  settings?: unknown,
): IndicatorPreparedData<never, TradeBarUnsupportedMeta> | null {
  if (!chartDrawsTradeBars(chart)) return null;
  const support = tradeBarIndicatorSupport(type, settings);
  if (support.supported) return null;
  return {
    status: "unsupported",
    points: [],
    meta: { tradeBarUnsupported: support.reason },
    message: TRADE_BAR_UNSUPPORTED_MESSAGE,
  };
}

export function isTradeBarUnsupportedPrepared(
  prepared: IndicatorPreparedData | undefined,
): prepared is IndicatorPreparedData & { status: "unsupported"; message: string; meta: TradeBarUnsupportedMeta } {
  return prepared?.status === "unsupported"
    && typeof prepared.meta?.tradeBarUnsupported === "string"
    && typeof prepared.message === "string";
}
