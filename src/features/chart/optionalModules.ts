import { installHeikinAshi } from "../../core/analysis/heikinAshiSlot.js";

/**
 * Single catalog and single loader table for chart modules that a default chart never uses
 * (CE #574). Their code stays out of the `ChartRuntime` and worker entry graphs and is fetched
 * with `import()` the first time a panel turns the feature on. Main-thread and worker runtimes
 * load through this one table, so both get the same module instance per realm and the same
 * behaviour: until a module has loaded its feature is not drawn (the next frame brings it),
 * and a failed load is reported, never swallowed; a later request tries again.
 */

type OptionalModuleTypes = {
  "heikin-ashi": typeof import("../../core/analysis/heikinAshi.js");
  "book-profile": typeof import("../orderbook/bookProfileController.js");
  "higher-timeframe-ohlc": typeof import("../indicators/higherTimeframeOhlc.js");
  "memory-diagnostics": typeof import("./chartMemoryDiagnostics.js");
};

export type OptionalModuleKey = keyof OptionalModuleTypes;
export type OptionalModule<K extends OptionalModuleKey> = OptionalModuleTypes[K];

export interface OptionalModuleCatalogEntry {
  readonly key: OptionalModuleKey;
  /** Module path under the package root (`dist/<path>.js`). */
  readonly path: string;
  /** What starts the load. */
  readonly loadsOn: string;
}

/** The default-off modules, known before any of them loads. */
export const OPTIONAL_MODULE_CATALOG: readonly OptionalModuleCatalogEntry[] = [
  { key: "heikin-ashi", path: "core/analysis/heikinAshi", loadsOn: "candleStyle heikin-ashi on a candlestick chart (CE #534)" },
  { key: "book-profile", path: "features/orderbook/bookProfileController", loadsOn: "order book profile enabled (CE #537)" },
  { key: "higher-timeframe-ohlc", path: "features/indicators/higherTimeframeOhlc", loadsOn: "a daily/weekly moving average with a data port, or HTF candles pushed to a worker (CE #541)" },
  { key: "memory-diagnostics", path: "features/chart/chartMemoryDiagnostics", loadsOn: "getDiagnostics({ memory: true }) or requestMemoryDiagnostics() (FE #1484)" },
];

const optionalModuleLoaders: { [K in OptionalModuleKey]: () => Promise<OptionalModuleTypes[K]> } = {
  "heikin-ashi": () => import("../../core/analysis/heikinAshi.js").then((module) => {
    // core/render reads Heikin Ashi through this slot; core never imports it statically.
    installHeikinAshi(module.heikinAshiFor);
    return module;
  }),
  "book-profile": () => import("../orderbook/bookProfileController.js"),
  "higher-timeframe-ohlc": () => import("../indicators/higherTimeframeOhlc.js"),
  "memory-diagnostics": () => import("./chartMemoryDiagnostics.js"),
};

const defaultLoaders = { ...optionalModuleLoaders };

/**
 * Test seam: replace one loader (for example with one that rejects) or restore the default
 * with `null`. Forgets the loaded module, so the next request goes through the new loader.
 */
export function overrideOptionalModuleLoaderForTest<K extends OptionalModuleKey>(
  key: K,
  loader: (() => Promise<OptionalModuleTypes[K]>) | null,
): void {
  (optionalModuleLoaders as Record<OptionalModuleKey, () => Promise<unknown>>)[key] = loader ?? defaultLoaders[key];
  delete loadedModules[key];
  if (key === "heikin-ashi") installHeikinAshi(null);
  pendingLoads.delete(key);
  failedLoads.delete(key);
}

const loadedModules: { [K in OptionalModuleKey]?: OptionalModuleTypes[K] } = {};
const pendingLoads = new Map<OptionalModuleKey, Promise<unknown>>();
const failedLoads = new Map<OptionalModuleKey, number>();

/** The module when it has loaded, else null. Never starts a load. */
export function loadedOptionalModule<K extends OptionalModuleKey>(key: K): OptionalModuleTypes[K] | null {
  return (loadedModules[key] as OptionalModuleTypes[K] | undefined) ?? null;
}

/** Loads the module once; concurrent and later callers share the load. A failed load can be retried. */
export function loadOptionalModule<K extends OptionalModuleKey>(key: K): Promise<OptionalModuleTypes[K]> {
  const loaded = loadedOptionalModule(key);
  if (loaded) return Promise.resolve(loaded);
  let pending = pendingLoads.get(key) as Promise<OptionalModuleTypes[K]> | undefined;
  if (!pending) {
    pending = (optionalModuleLoaders[key] as () => Promise<OptionalModuleTypes[K]>)().then(
      (module) => {
        loadedModules[key] = module as (typeof loadedModules)[K];
        pendingLoads.delete(key);
        return module;
      },
      (error: unknown) => {
        pendingLoads.delete(key);
        failedLoads.set(key, (failedLoads.get(key) ?? 0) + 1);
        throw error;
      },
    );
    pendingLoads.set(key, pending);
  }
  return pending;
}

/**
 * Returns the module when it has loaded. Otherwise starts (or joins) the load, returns null, and
 * calls `onReady` once it arrives so the caller can draw the next frame with it. A failed load
 * is reported on the console with the module name; the feature stays off until the next request.
 */
export function requestOptionalModule<K extends OptionalModuleKey>(
  key: K,
  onReady: (module: OptionalModuleTypes[K]) => void,
): OptionalModuleTypes[K] | null {
  const loaded = loadedOptionalModule(key);
  if (loaded) return loaded;
  void loadOptionalModule(key).then(onReady, (error: unknown) => {
    console.error(`[chart] Could not load optional module "${key}"`, error);
  });
  return null;
}

/** Load state per catalog entry, for diagnostics and tests. */
export function optionalModuleStates(): Record<OptionalModuleKey, { loaded: boolean; loading: boolean; failures: number }> {
  const out = {} as Record<OptionalModuleKey, { loaded: boolean; loading: boolean; failures: number }>;
  for (const { key } of OPTIONAL_MODULE_CATALOG) {
    out[key] = {
      loaded: loadedModules[key] !== undefined,
      loading: pendingLoads.has(key),
      failures: failedLoads.get(key) ?? 0,
    };
  }
  return out;
}
