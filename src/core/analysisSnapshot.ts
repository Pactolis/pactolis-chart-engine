import type { CanonicalAnalysisStatus } from "./analysisRevision.js";
import type {
  OrderFlowProfileCapabilities,
  ProfileAvailability,
  ProfileUnavailableReason,
} from "./analysis/orderFlowProfile.js";
import type { ElliottWaveDegree, HarmonicPatternId } from "./drawingTypes.js";

export type AnalysisDataStatus = "ok" | "loading" | "no-data" | "error" | "hidden" | "unsupported";
export type AnalysisScope = "closed-bars" | "visible-range" | "source-period" | "drawing";

export interface AnalysisViewportSnapshot {
  timeFrom: number;
  timeTo: number;
  priceLow: number;
  priceHigh: number;
}

export interface AnalysisFootprintCellSnapshot {
  price: number;
  buyVolume: number;
  sellVolume: number;
  totalVolume: number;
  delta: number;
  tradeCount?: number;
  buyTradeCount?: number;
  sellTradeCount?: number;
  liquidationBuyVolume?: number;
  liquidationSellVolume?: number;
}

export interface AnalysisCandleSnapshot {
  time: number;
  endTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  delta?: number;
  count?: number;
  deltaBySize?: number[];
  liquidationBuyVolume?: number;
  liquidationSellVolume?: number;
  footprint?: AnalysisFootprintCellSnapshot[];
}

export interface AnalysisLevelSnapshot {
  id: string;
  source: "previous-week" | "monday-range" | "naked-poc" | "reference-level";
  kind: "line" | "zone";
  label: string;
  status: AnalysisDataStatus;
  price?: number;
  low?: number;
  high?: number;
  sourceStart?: number;
  sourceEnd?: number;
  family?: "eq" | "open" | "level" | "valueArea";
  period?: string;
  valueAreaKind?: "val" | "vah";
  age?: number;
  complete?: boolean;
}

export interface AnalysisDrawingLevelSnapshot {
  key: string;
  label: string;
  price: number;
  ratio?: number;
}

export interface AnalysisOrderFlowProfileLevelSnapshot {
  price: number;
  buyVolume: number;
  sellVolume: number;
  totalVolume: number;
  value?: number;
  magnitude?: number;
  tradeCount?: number;
  buyTradeCount?: number;
  sellTradeCount?: number;
}

export interface AnalysisOrderFlowProfileSnapshot {
  metric: string;
  side: string;
  availability?: ProfileAvailability;
  unavailableReason?: ProfileUnavailableReason;
  /** Estimated-source options supported by the current source coverage. */
  capabilities?: OrderFlowProfileCapabilities;
  /** Present only for estimated profiles; localized for the active chart locale. */
  sourceLabel?: string;
  provenance?: "exact" | "estimated" | "mixed" | "none";
  valueAreaPercent: number;
  requestedFrom: number;
  requestedTo: number;
  coverage: number;
  complete: boolean;
  dataComplete: boolean;
  poc: number | null;
  vah: number | null;
  val: number | null;
  totalVolume: number;
  totalTradeCount?: number;
  bins: AnalysisOrderFlowProfileLevelSnapshot[];
}

export interface AnalysisTpoProfileSnapshot {
  sessionStarts: number[];
  status: "complete" | "partial";
  /** Localized coverage disclosure; present only for incomplete loaded history. */
  label?: string;
  poc: number | null;
  vah: number | null;
  val: number | null;
  /**
   * Volume POC/VAH/VAL of the session's order-flow profile (CE #571), present while the TPO
   * order-flow profile is on. Separate from the TPO levels above; `status` says whether the
   * levels come from complete footprint data, from the data that exists (`missing`) or from an
   * OHLCV spread (`estimated`).
   */
  orderFlowLevels?: AnalysisTpoOrderFlowLevelsSnapshot;
}

export interface AnalysisTpoOrderFlowLevelsSnapshot {
  poc: number | null;
  vah: number | null;
  val: number | null;
  status: "complete" | "missing" | "estimated";
}

/** The rule an Elliott impulse breaks, named after the wave that breaks it. */
export type AnalysisPatternRuleBreak = "wave-2-past-wave-1-start" | "wave-3-shortest" | "wave-4-past-wave-1-end";

export type AnalysisPatternWarningCategory = "price" | "time" | "ratio" | "structure";

/** Structured rule or ratio validation warning for a pattern drawing. */
export interface AnalysisPatternWarning {
  code: string;
  category: AnalysisPatternWarningCategory;
  pointIndex: number;
  actual?: number | string | null;
  expected?: string | readonly [number, number] | null;
}

/** Structured validation summary exported alongside a pattern snapshot. */
export interface AnalysisPatternValidation {
  warnings: AnalysisPatternWarning[];
  invalidationPrice?: number | null;
  timeRatio?: number | null;
  /** `harmonic-xabcd` auto mode only: true when all 5 placed points match no known pattern. */
  unmatched?: boolean;
}

/** What a harmonic, Elliott or Wyckoff drawing says on the chart: the same labels, ratios and rule breaks. */
export interface AnalysisDrawingPatternSnapshot {
  /** `harmonic-xabcd` only: the pattern the user chose or the points match; null when they match none. */
  harmonicPattern?: HarmonicPatternId | null;
  /** Elliott tools only. */
  waveDegree?: ElliottWaveDegree;
  /**
   * Leg ratios with the three decimals the chart writes, named "measured leg/reference leg" (`AB/XA`) or
   * "wave/reference wave" (`3/1`). `outsideRange` marks one that does not fit the pattern the user chose.
   */
  ratios: Array<{ name: string; value: number; outsideRange?: true }>;
  ruleBreaks: AnalysisPatternRuleBreak[];
  /** Structured warnings, optional hard invalidation price and time ratio. */
  validation?: AnalysisPatternValidation;
  /** Every point in drawing order; the label is null where the chart writes none. */
  points: Array<{ label: string | null; time: number; price: number }>;
}

export interface AnalysisDrawingSnapshot {
  id: string;
  type: string;
  label?: string;
  status: AnalysisDataStatus;
  points: Array<{ time: number; price: number }>;
  price?: number;
  low?: number;
  high?: number;
  entry?: number;
  stop?: number;
  target?: number;
  levels?: AnalysisDrawingLevelSnapshot[];
  series?: AnalysisIndicatorSeries[];
  profile?: AnalysisOrderFlowProfileSnapshot;
  /** Harmonic, Elliott and Wyckoff drawings only; missing, with a warning, until their module has loaded. */
  pattern?: AnalysisDrawingPatternSnapshot;
  summary?: Record<string, number | string | boolean | null>;
  warnings?: string[];
  numericallySupported: boolean;
}

export interface AnalysisIndicatorSample {
  time: number;
  value: number;
  sourceTime?: number;
}

export interface AnalysisIndicatorSeries {
  key: string;
  label: string;
  unit: string;
  samples: AnalysisIndicatorSample[];
}

export interface AnalysisIndicatorSnapshot {
  instanceId: string;
  type: string;
  name: string;
  parameters: Record<string, unknown>;
  status: AnalysisDataStatus;
  scope: AnalysisScope;
  series: AnalysisIndicatorSeries[];
  summary: Record<string, number | string | boolean | null>;
  warnings: string[];
  profile?: Pick<
    AnalysisOrderFlowProfileSnapshot,
    "metric" | "side" | "availability" | "unavailableReason" | "capabilities"
  >;
}

export interface AnalysisOrderBookLevelSnapshot {
  price: number;
  size: number;
  notionalUsd: number;
}

export interface AnalysisOrderBookVenueSnapshot {
  instrumentId: string;
  venue: string;
  group: string;
  symbol: string;
  status: string;
  lastUpdateAt: number;
  midPrice: number | null;
  bestBid: number | null;
  bestAsk: number | null;
  spread: number | null;
  spreadBps: number | null;
  bidNotionalUsd: number;
  askNotionalUsd: number;
  imbalance: number | null;
  bids: AnalysisOrderBookLevelSnapshot[];
  asks: AnalysisOrderBookLevelSnapshot[];
}

export interface AnalysisOrderBookSnapshot {
  base: "BTC";
  capturedAt: number;
  depthPercent: number;
  priceStep: number;
  requestedLevelsPerSide: number;
  bookLimit: number;
  bookCount: number;
  venueCount: number;
  books: AnalysisOrderBookVenueSnapshot[];
  warnings: string[];
}

export interface ChartAnalysisSnapshot {
  schemaVersion: 1;
  panelId: string;
  market: string;
  timeframe: string;
  intervalMs: number;
  selectionGeneration: number;
  capturedAt: number;
  lastClosedBarEnd: number | null;
  historyStatus: "ready" | "empty";
  automaticAnalysisStatus: CanonicalAnalysisStatus;
  viewport?: AnalysisViewportSnapshot;
  candles: AnalysisCandleSnapshot[];
  levels: AnalysisLevelSnapshot[];
  drawings: AnalysisDrawingSnapshot[];
  indicators: AnalysisIndicatorSnapshot[];
  tpoProfiles?: AnalysisTpoProfileSnapshot[];
  orderBook?: AnalysisOrderBookSnapshot;
  warnings: string[];
}

export interface AnalysisSnapshotOptions {
  excludedSourceIds?: ReadonlySet<string>;
  /** UI-only scope inspection may request hidden sources; provider input leaves this false. */
  includeHiddenSources?: boolean;
  maxCandles?: number;
  maxLevelsAndDrawings?: number;
  maxIndicatorSamples?: number;
  maxBytes?: number;
  /** Runtime-provided visible time axis bounds. */
  visibleTimeRange?: { from: number; to: number };
  /** Runtime-provided visible price axis bounds. */
  visiblePriceRange?: { low: number; high: number };
  now?: number;
}
