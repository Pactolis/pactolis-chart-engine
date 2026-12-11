// Loads the tick, volume and range bar code of a chart (CE #533) on first use.
//
// The core trade-bar modules come from the loader table in `core/tradeBars/tradeBarModules.ts`.
// The chart adds the indicator gate, which it installs in `tradeBarGateSlot.ts`, and on the
// main thread the panel controller. A time chart calls none of this, so none of these
// modules is on its default import graph.
import { loadTradeBarModules, type TradeBarModules } from "../../core/tradeBars/tradeBarModules.js";
import { installTradeBarIndicatorGate } from "../indicators/tradeBarGateSlot.js";
import type * as ChartTradeBarControllerModule from "./ChartTradeBarController.js";

export interface ChartTradeBarModules extends TradeBarModules {
  readonly controller: typeof ChartTradeBarControllerModule;
}

let workerPending: Promise<TradeBarModules> | null = null;
let chartPending: Promise<ChartTradeBarModules> | null = null;

/** The core modules plus the indicator gate, installed. What the chart worker needs. */
export function loadWorkerTradeBarModules(): Promise<TradeBarModules> {
  workerPending ??= Promise.all([
    loadTradeBarModules(),
    import("../indicators/tradeBarIndicatorGate.js"),
  ]).then(
    ([modules, gate]) => {
      installTradeBarIndicatorGate(gate.tradeBarUnsupportedPrepared);
      return modules;
    },
    (error: unknown) => {
      workerPending = null;
      throw error;
    },
  );
  return workerPending;
}

/** Everything the main-thread runtime needs: the worker set plus the panel controller. */
export function loadChartTradeBarModules(): Promise<ChartTradeBarModules> {
  chartPending ??= Promise.all([
    loadWorkerTradeBarModules(),
    import("./ChartTradeBarController.js"),
  ]).then(
    ([modules, controller]) => Object.freeze({ ...modules, controller }),
    (error: unknown) => {
      chartPending = null;
      throw error;
    },
  );
  return chartPending;
}
