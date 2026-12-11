import type { IndicatorChartContext, IndicatorPreparedData } from "./types.js";

// CE #533: the trade-bar indicator gate (`tradeBarIndicatorGate.ts`) loads with the other
// trade-bar modules when a panel first switches to tick, volume or range bars, so a time
// chart never loads it. Indicator code calls the gate through this slot.
//
// Until the gate is installed no panel has trade bars to draw: a panel that switches waits
// for the trade-bar modules before its first bar, and the runtime recomputes indicators
// once they have loaded.

/** Meta of the prepared data an indicator reports when it is off on trade bars. */
export interface TradeBarUnsupportedMeta extends Record<string, unknown> {
  tradeBarUnsupported: string;
}

export type TradeBarUnsupportedPreparedFn = (
  type: string,
  chart: IndicatorChartContext | undefined,
  settings?: unknown,
) => IndicatorPreparedData<never, TradeBarUnsupportedMeta> | null;

let installedGate: TradeBarUnsupportedPreparedFn | null = null;

/** Installs the gate; called by the trade-bar module loader. */
export function installTradeBarIndicatorGate(gate: TradeBarUnsupportedPreparedFn): void {
  installedGate = gate;
}

/** True once the gate has loaded. */
export function tradeBarIndicatorGateInstalled(): boolean {
  return installedGate !== null;
}

/**
 * The prepared data an indicator reports when it can't run on the chart's bars, or null
 * when it runs. Null while the gate has not loaded, since no trade bars exist yet.
 */
export function tradeBarUnsupportedPrepared(
  type: string,
  chart: IndicatorChartContext | undefined,
  settings?: unknown,
): IndicatorPreparedData<never, TradeBarUnsupportedMeta> | null {
  return installedGate === null ? null : installedGate(type, chart, settings);
}

export function isTradeBarUnsupportedPrepared(
  prepared: IndicatorPreparedData | undefined,
): prepared is IndicatorPreparedData & { status: "unsupported"; message: string; meta: TradeBarUnsupportedMeta } {
  return prepared?.status === "unsupported"
    && typeof prepared.meta?.tradeBarUnsupported === "string"
    && typeof prepared.message === "string";
}
