// One loader table for the tick, volume and range bar code (CE #533).
//
// A chart opens with time bars, and nothing below is on its default import graph: the
// builder, the wire contract, the history loader, the support lists and the duration
// helpers load with `import()` the first time a panel switches to trade bars or opens
// with a saved trade-bar type. `barType.ts` (parsing a panel's saved value) stays static.
// `scripts/check-default-import-graph.mjs` fails the build if one of these modules comes
// back onto the default graph.
import type * as TradeBarBuilderModule from "./tradeBarBuilder.js";
import type * as TradeBarContractModule from "./tradeBarContract.js";
import type * as TradeBarHistoryModule from "./tradeBarHistory.js";
import type * as TradeBarSupportModule from "./tradeBarSupport.js";
import type * as BarDurationModule from "./barDuration.js";

export interface TradeBarModules {
  readonly builder: typeof TradeBarBuilderModule;
  readonly contract: typeof TradeBarContractModule;
  readonly history: typeof TradeBarHistoryModule;
  readonly support: typeof TradeBarSupportModule;
  readonly duration: typeof BarDurationModule;
}

let loaded: TradeBarModules | null = null;
let pending: Promise<TradeBarModules> | null = null;

/** The trade-bar modules once loaded, or null before the first load finished. */
export function loadedTradeBarModules(): TradeBarModules | null {
  return loaded;
}

/**
 * Loads the trade-bar modules once; later calls get the same modules. A failed load is
 * not cached, so the next call tries again, and the caller sees the error.
 */
export function loadTradeBarModules(): Promise<TradeBarModules> {
  if (loaded !== null) return Promise.resolve(loaded);
  pending ??= Promise.all([
    import("./tradeBarBuilder.js"),
    import("./tradeBarContract.js"),
    import("./tradeBarHistory.js"),
    import("./tradeBarSupport.js"),
    import("./barDuration.js"),
  ]).then(
    ([builder, contract, history, support, duration]) => {
      loaded = Object.freeze({ builder, contract, history, support, duration });
      return loaded;
    },
    (error: unknown) => {
      pending = null;
      throw error;
    },
  );
  return pending;
}
