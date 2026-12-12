import type { IndicatorDefinition, IndicatorInstance, IndicatorPlacement, IndicatorSettings } from "./types.js";

export interface IndicatorCatalogEntry {
  type: string;
  name: string;
  category: IndicatorDefinition["category"];
  group?: string;
  defaultPane: IndicatorDefinition["defaultPane"];
}

const indicatorCatalog = [
  { type: "moving-average", name: "MA / EMA", category: "custom", defaultPane: "overlay" },
  { type: "bollinger-bands", name: "Bollinger Bands", category: "custom", defaultPane: "overlay" },
  { type: "keltner-channels", name: "Keltner Channels", category: "custom", group: "Volatilite/Bant", defaultPane: "overlay" },
  { type: "supertrend", name: "SuperTrend", category: "custom", defaultPane: "overlay" },
  { type: "swing-map", name: "Swing Map", category: "custom", defaultPane: "overlay" },
  { type: "vwap", name: "VWAP", category: "custom", defaultPane: "overlay" },
  { type: "rsi", name: "RSI", category: "custom", defaultPane: "separate" },
  { type: "stoch-rsi", name: "StochRSI", category: "custom", defaultPane: "separate" },
  { type: "macd", name: "MACD", category: "custom", defaultPane: "separate" },
  { type: "kdj", name: "KDJ", category: "custom", defaultPane: "separate" },
  { type: "cci", name: "CCI", category: "custom", defaultPane: "separate" },
  { type: "dmi", name: "DMI + ADX", category: "custom", defaultPane: "separate" },
  { type: "atr", name: "ATR", category: "custom", defaultPane: "separate" },
  { type: "mfi", name: "MFI", category: "custom", defaultPane: "separate" },
  { type: "volume", name: "Volume", category: "volume", defaultPane: "separate" },
  { type: "volume-profile", name: "Order Flow Profile", category: "flow", defaultPane: "overlay" },
  { type: "bar-stats", name: "Bar Stats", category: "flow", defaultPane: "separate" },
  { type: "delta", name: "Delta / Delta %", category: "flow", defaultPane: "separate" },
  { type: "trade-count", name: "Trade Count / Avg Size", category: "volume", defaultPane: "separate" },
  { type: "ichimoku", name: "Ichimoku Cloud", category: "custom", defaultPane: "overlay" },
  { type: "cvd", name: "CVD", category: "flow", defaultPane: "separate" },
  { type: "cross-exchange-open-interest", name: "Cross-Exchange OI", category: "derivatives", defaultPane: "separate" },
  { type: "funding-regime", name: "Funding Regime", category: "derivatives", defaultPane: "separate" },
  { type: "futures-positioning", name: "Futures Positioning", category: "derivatives", defaultPane: "separate" },
  { type: "liquidations", name: "Liquidations", category: "derivatives", defaultPane: "separate" },
  { type: "liquidation-profile", name: "Liquidation Profile", category: "derivatives", defaultPane: "overlay" },
  { type: "live-trade-bubbles", name: "Live Trade Bubbles", category: "flow", defaultPane: "overlay" },
  { type: "new-money", name: "New Money", category: "derivatives", defaultPane: "separate" },
  { type: "options-expected-move", name: "Options Expected Move", category: "derivatives", defaultPane: "overlay" },
  { type: "options-gex-wall", name: "Options GEX Wall", category: "derivatives", defaultPane: "overlay" },
  { type: "whale-vs-crowd", name: "Whale vs Crowd", category: "derivatives", defaultPane: "separate" },
] as const satisfies readonly IndicatorCatalogEntry[];

/**
 * Indicators made for tick, volume and range bars (CE #533). They load and restore like
 * the built-ins but stay out of the main catalog, so the time-bar indicator list is
 * unchanged; a host lists them next to the catalog when a panel draws trade bars.
 */
const tradeBarIndicatorCatalog = [
  { type: "bar-duration", name: "Bar Duration", category: "flow", defaultPane: "separate" },
] as const satisfies readonly IndicatorCatalogEntry[];

type BuiltinIndicatorType = (typeof indicatorCatalog)[number]["type"] | (typeof tradeBarIndicatorCatalog)[number]["type"];
type IndicatorLoader = () => Promise<IndicatorDefinition>;

const indicatorLoaders: Record<BuiltinIndicatorType, IndicatorLoader> = {
  "moving-average": () => import("./builtins/movingAverage.js").then((module) => module.movingAverageIndicatorDefinition as IndicatorDefinition),
  "bollinger-bands": () => import("./builtins/bollinger.js").then((module) => module.bollingerIndicatorDefinition as IndicatorDefinition),
  "keltner-channels": () => import("./builtins/keltner.js").then((module) => module.keltnerIndicatorDefinition as IndicatorDefinition),
  supertrend: () => import("./builtins/superTrend.js").then((module) => module.superTrendIndicatorDefinition as IndicatorDefinition),
  "swing-map": () => import("./builtins/swingMap.js").then((module) => module.swingMapIndicatorDefinition as IndicatorDefinition),
  vwap: () => import("./builtins/vwapIndicator.js").then((module) => module.vwapIndicatorDefinition as IndicatorDefinition),
  rsi: () => import("./builtins/rsi.js").then((module) => module.rsiIndicatorDefinition as IndicatorDefinition),
  "stoch-rsi": () => import("./builtins/stochRsi.js").then((module) => module.stochRsiIndicatorDefinition as IndicatorDefinition),
  macd: () => import("./builtins/macd.js").then((module) => module.macdIndicatorDefinition as IndicatorDefinition),
  kdj: () => import("./builtins/kdj.js").then((module) => module.kdjIndicatorDefinition as IndicatorDefinition),
  cci: () => import("./builtins/cci.js").then((module) => module.cciIndicatorDefinition as IndicatorDefinition),
  dmi: () => import("./builtins/dmi.js").then((module) => module.dmiIndicatorDefinition as IndicatorDefinition),
  atr: () => import("./builtins/atr.js").then((module) => module.atrIndicatorDefinition as IndicatorDefinition),
  mfi: () => import("./builtins/mfi.js").then((module) => module.mfiIndicatorDefinition as IndicatorDefinition),
  volume: () => import("./builtins/volume.js").then((module) => module.volumeIndicatorDefinition as IndicatorDefinition),
  "volume-profile": () => import("./builtins/volumeProfile.js").then((module) => module.volumeProfileIndicatorDefinition as IndicatorDefinition),
  "bar-stats": () => import("./builtins/barStats.js").then((module) => module.barStatsIndicatorDefinition as IndicatorDefinition),
  delta: () => import("./builtins/delta.js").then((module) => module.deltaIndicatorDefinition as IndicatorDefinition),
  "trade-count": () => import("./builtins/tradeCount.js").then((module) => module.tradeCountIndicatorDefinition as IndicatorDefinition),
  ichimoku: () => import("./builtins/ichimoku.js").then((module) => module.ichimokuIndicatorDefinition as IndicatorDefinition),
  cvd: () => import("./builtins/cvd.js").then((module) => module.cvdIndicatorDefinition as IndicatorDefinition),
  "cross-exchange-open-interest": () => import("./builtins/crossExchangeOpenInterest.js").then((module) => module.crossExchangeOpenInterestIndicatorDefinition as IndicatorDefinition),
  "funding-regime": () => import("./builtins/fundingRegime.js").then((module) => module.fundingRegimeIndicatorDefinition as IndicatorDefinition),
  "futures-positioning": () => import("./builtins/futuresPositioning.js").then((module) => module.futuresPositioningIndicatorDefinition as IndicatorDefinition),
  liquidations: () => import("./builtins/liquidations.js").then((module) => module.liquidationsIndicatorDefinition as IndicatorDefinition),
  "liquidation-profile": () => import("./builtins/liquidationProfile.js").then((module) => module.liquidationProfileIndicatorDefinition as IndicatorDefinition),
  "live-trade-bubbles": () => import("./builtins/liveTradeBubbles.js").then((module) => module.liveTradeBubblesIndicatorDefinition as IndicatorDefinition),
  "new-money": () => import("./builtins/newMoney.js").then((module) => module.newMoneyIndicatorDefinition as IndicatorDefinition),
  "options-expected-move": () => import("./builtins/optionsExpectedMove.js").then((module) => module.optionsExpectedMoveIndicatorDefinition as IndicatorDefinition),
  "options-gex-wall": () => import("./builtins/optionsGexWall.js").then((module) => module.optionsGexWallIndicatorDefinition as IndicatorDefinition),
  "whale-vs-crowd": () => import("./builtins/whaleVsCrowd.js").then((module) => module.whaleVsCrowdIndicatorDefinition as IndicatorDefinition),
  "bar-duration": () => import("./builtins/barDuration.js").then((module) => module.barDurationIndicatorDefinition as IndicatorDefinition),
};

export const indicatorRegistry: Record<string, IndicatorDefinition> = {};
const loadingDefinitions = new Map<string, Promise<IndicatorDefinition>>();

function isBuiltinIndicatorType(type: string): type is BuiltinIndicatorType {
  return Object.hasOwn(indicatorLoaders, type);
}

export function listIndicatorDefinitions(): IndicatorCatalogEntry[] {
  return indicatorCatalog.map((entry) => ({ ...entry }));
}

/** Indicators for tick, volume and range bars (CE #533), kept apart from the time-bar catalog. */
export function listTradeBarIndicatorDefinitions(): IndicatorCatalogEntry[] {
  return tradeBarIndicatorCatalog.map((entry) => ({ ...entry }));
}

/** Built-in indicator types that read footprint cells (CE #549), known before their definition loads. */
const FOOTPRINT_CELL_INDICATOR_TYPES: ReadonlySet<string> = new Set<BuiltinIndicatorType>(["volume-profile", "trade-count"]);

/**
 * True when an indicator of this type reads footprint cells (CE #549), so the chart loads
 * phase-2 cells for it. Built-in types answer before their definition loads; any loaded
 * definition can also declare it with `readsFootprintCells`.
 */
export function indicatorReadsFootprintCells(type: string): boolean {
  return FOOTPRINT_CELL_INDICATOR_TYPES.has(type) || getIndicatorDefinition(type)?.readsFootprintCells === true;
}

/** Returns the loaded definition, or undefined for an unknown or not-yet-loaded type. */
export function getIndicatorDefinition(type: string): IndicatorDefinition | undefined {
  return Object.hasOwn(indicatorRegistry, type) ? indicatorRegistry[type] : undefined;
}

export async function preloadIndicatorDefinition(type: string): Promise<IndicatorDefinition | undefined> {
  const current = getIndicatorDefinition(type);
  if (current) return current;
  if (!isBuiltinIndicatorType(type)) return undefined;
  let pending = loadingDefinitions.get(type);
  if (!pending) {
    pending = indicatorLoaders[type]().then((definition) => {
      indicatorRegistry[type] = definition;
      loadingDefinitions.delete(type);
      return definition;
    }).catch((error) => {
      loadingDefinitions.delete(type);
      throw error;
    });
    loadingDefinitions.set(type, pending);
  }
  return pending;
}

export async function preloadIndicatorDefinitions(types: Iterable<string>): Promise<void> {
  const unique = [...new Set(types)];
  await Promise.all(unique.map((type) => preloadIndicatorDefinition(type)));
}

export function defaultIndicatorPlacement(definition: IndicatorDefinition): IndicatorPlacement {
  return definition.defaultPlacement ?? (definition.defaultPane === "overlay" ? "price-overlay" : "separate-pane");
}

export function supportedIndicatorPlacements(definition: IndicatorDefinition): IndicatorPlacement[] {
  if (definition.supportedPlacements?.length) return definition.supportedPlacements;
  return definition.canOverlay ? ["separate-pane", "price-overlay", "overlay-scale"] : [defaultIndicatorPlacement(definition)];
}

export function isIndicatorPlacementSupported(definition: IndicatorDefinition, placement: unknown): placement is IndicatorPlacement {
  return typeof placement === "string" && supportedIndicatorPlacements(definition).includes(placement as IndicatorPlacement);
}

function randomId(): string {
  const cryptoObject = globalThis.crypto;
  if (cryptoObject && "randomUUID" in cryptoObject) return cryptoObject.randomUUID();
  return `ind_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** Creates an instance synchronously. Throws if the type is unknown or has not been loaded. */
export function createIndicatorInstance(type: string, order: number): IndicatorInstance {
  const definition = getIndicatorDefinition(type);
  if (!definition) throw new Error(`Unknown or unloaded indicator type: ${type}`);
  const id = randomId();
  return {
    id,
    type: definition.type,
    title: definition.name,
    visible: true,
    paneId: `pane_${id}`,
    order,
    paneHeight: definition.paneHeightForSettings?.(definition.defaultSettings()) ?? definition.paneHeight,
    collapsed: false,
    placement: defaultIndicatorPlacement(definition),
    settings: structuredClone(definition.defaultSettings()) as IndicatorSettings,
    style: {},
  };
}

export async function createIndicatorInstanceAsync(type: string, order: number): Promise<IndicatorInstance> {
  await preloadIndicatorDefinition(type);
  return createIndicatorInstance(type, order);
}
