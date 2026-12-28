import type { ProfileMetric, ProfileSide } from "./analysis/orderFlowProfile.js";
import type { PositionLadderResult } from "./analysis/positionLadder.js";
import type { OiDeltaDisplay, OiProfileVenue, OrderFlowProfilePlacement, ProfileLevelDisplay, ProfileLineStyle } from "./orderFlowProfileSettings.js";

export type DrawingType =
  | "horizontal" | "horizontal-ray" | "vertical"
  | "trend" | "trend-ray" | "extended-trend" | "partial-price-line" | "polyline"
  | "rectangle" | "extended-rectangle" | "session-box" | "ellipse" | "triangle" | "brush" | "liquidity-zone" | "imbalance-zone"
  | "measure" | "price-range" | "date-range" | "long-position" | "short-position"
  | "fibonacci-retracement" | "fibonacci-extension" | "parallel-channel" | "regression-channel" | "pitchfork" | "gann-fan" | "gann-grid"
  | "fibonacci-time-zones" | "fibonacci-channel" | "bars-pattern"
  | "trend-fib-time" | "cycle-lines"
  | "harmonic-xabcd" | "harmonic-abcd" | "three-drives"
  | "elliott-impulse" | "elliott-correction" | "elliott-triangle" | "elliott-double" | "elliott-triple"
  | "wyckoff-accumulation" | "wyckoff-distribution"
  | "power-of-three"
  | "swing-failure-pattern"
  | "text" | "callout-note" | "arrow-marker" | "arrow-line" | "date-marker" | "event-marker"
  | "anchored-vwap" | "fixed-range-volume-profile";

/**
 * Where a pitchfork's median line starts. `standard` starts at the first anchor;
 * `schiff` keeps the first anchor's time but moves to the price midway between
 * the first and second anchors; `modified-schiff` starts at the midpoint of the
 * first and second anchors; `inside` keeps the standard median and draws the
 * tines halfway between the median and the outer anchors.
 */
export type PitchforkVariant = "standard" | "schiff" | "modified-schiff" | "inside";
export const PITCHFORK_VARIANTS: readonly PitchforkVariant[] = ["standard", "schiff", "modified-schiff", "inside"];

/** How a bars pattern projection maps copied prices onto its anchor: by percent change or by absolute offset. */
export type BarsPatternScale = "percent" | "absolute";
export const BARS_PATTERN_SCALES: readonly BarsPatternScale[] = ["percent", "absolute"];

/** Named harmonic patterns; their ratios live in patternTools. */
export type HarmonicPatternId = "gartley" | "bat" | "alt-bat" | "butterfly" | "crab" | "deep-crab" | "shark" | "cypher" | "nen-star" | "5-0";
export const HARMONIC_PATTERN_IDS: readonly HarmonicPatternId[] = ["gartley", "bat", "alt-bat", "butterfly", "crab", "deep-crab", "shark", "cypher", "nen-star", "5-0"];

/** Relative tolerance of a pattern's ratios: 0.05 accepts 5% below the lowest and above the highest value. */
export const PATTERN_RATIO_TOLERANCE = { min: 0.01, max: 0.1, default: 0.05 } as const;

/** Degree of an Elliott count, from the largest to the smallest; it only changes how the labels are written. */
export type ElliottWaveDegree = "supercycle" | "cycle" | "primary" | "intermediate" | "minor" | "minute" | "minuette" | "subminuette";
export const ELLIOTT_WAVE_DEGREES: readonly ElliottWaveDegree[] = ["supercycle", "cycle", "primary", "intermediate", "minor", "minute", "minuette", "subminuette"];

/** Events of a Wyckoff schematic in their usual order; the abbreviations are not translated. */
export const WYCKOFF_EVENTS = {
  "wyckoff-accumulation": ["PS", "SC", "AR", "ST", "Spring", "Test", "SOS", "LPS"],
  "wyckoff-distribution": ["PSY", "BC", "AR", "ST", "UT", "UTAD", "SOW", "LPSY"],
} as const satisfies Partial<Record<DrawingType, readonly string[]>>;

export type DrawingDataState = "placing" | "ready" | "loading" | "incomplete" | "error";

export interface DrawingPoint {
  time: number;
  price: number;
}

export type PositionOrderKind = "market" | "limit";

export type PositionLadderSizeMode = "fixed" | "step" | "multiplier";
export type PositionLadderSizeBasis = "amount" | "risk";

export interface PositionEntryLadder {
  count: number;
  rangeEnd: number;
  sizeMode: PositionLadderSizeMode;
  firstOrderUsd: number;
  stepUsd: number;
  multiplier: number;
  sizeBasis: PositionLadderSizeBasis;
}

export type PositionEntryLadderPreset = Omit<PositionEntryLadder, "rangeEnd">;

export interface PositionRiskSettings {
  accountBalance: number;
  riskPercent: number;
  makerFeeRate: number;
  takerFeeRate: number;
}

export type FibonacciLabelFormat = "percent" | "price" | "percent-price" | "text-price";
export type FibonacciLabelSide = "left" | "right";

export interface FibonacciLevel {
  value: number;
  text?: string;
  visible?: boolean;
  color?: string;
  lineWidth?: number;
  lineStyle?: "solid" | "dashed" | "dotted";
  fillColor?: string;
  fillOpacity?: number;
}

export type DrawingStylePreset = Partial<Pick<
  Drawing,
  | "color"
  | "lineWidth"
  | "lineStyle"
  | "showLabel"
  | "showPriceLabel"
  | "showTimeLabel"
  | "opacity"
  | "fillOpacity"
  | "extendLeft"
  | "extendRight"
  | "text"
  | "valueAreaPercent"
  | "showPoc"
  | "showVah"
  | "showVal"
  | "profileWidth"
  | "profileMetric"
  | "profileSide"
  | "profilePlacement"
  | "oiVenues"
  | "oiDeltaDisplay"
  | "pocMode"
  | "vahMode"
  | "valMode"
  | "pocStaticColor"
  | "pocStaticWidth"
  | "pocStaticStyle"
  | "pocDevelopingColor"
  | "pocDevelopingWidth"
  | "pocDevelopingStyle"
  | "vahStaticColor"
  | "vahStaticWidth"
  | "vahStaticStyle"
  | "vahDevelopingColor"
  | "vahDevelopingWidth"
  | "vahDevelopingStyle"
  | "valStaticColor"
  | "valStaticWidth"
  | "valStaticStyle"
  | "valDevelopingColor"
  | "valDevelopingWidth"
  | "valDevelopingStyle"
  | "riskPercent"
  | "entryOrderType"
  | "stopOrderType"
  | "targetOrderType"
  | "fibLevels"
  | "fibLabelFormat"
  | "fibLabelSide"
  | "fibReverse"
  | "fibFillBands"
  | "pitchforkVariant"
  | "barsPatternScale"
  | "harmonicPattern"
  | "ratioTolerance"
  | "showRatios"
  | "waveDegree"
  | "waveDiagonal"
  | "showRange"
  | "showPhases"
>> & {
  ladder?: PositionEntryLadderPreset;
};

export interface DrawingNamedPreset {
  id: string;
  name: string;
  type: DrawingType;
  style: DrawingStylePreset;
  createdAt: number;
}

export interface DrawingTemplateState {
  defaults: Partial<Record<DrawingType, DrawingStylePreset>>;
  presets: DrawingNamedPreset[];
}

export interface PositionRiskMetrics {
  entry: number;
  stop: number;
  target: number;
  risk: number;
  reward: number;
  riskReward: number;
  accountBalance: number;
  riskPercent: number;
  riskBudget: number;
  makerFeeRate: number;
  takerFeeRate: number;
  entryOrderType: PositionOrderKind;
  stopOrderType: PositionOrderKind;
  targetOrderType: PositionOrderKind;
  entryFeeRate: number;
  stopFeeRate: number;
  targetFeeRate: number;
  entryFee: number;
  stopFee: number;
  targetFee: number;
  riskPerUnitGross: number;
  riskPerUnitWithFees: number;
  rewardPerUnitGross: number;
  rewardPerUnitNet: number;
  positionSize: number;
  notional: number;
  netRisk: number;
  netReward: number;
  netRiskReward: number;
  ladder?: PositionLadderResult;
}

export interface Drawing {
  id: string;
  type: DrawingType;
  points: DrawingPoint[];
  color: string;
  lineWidth: number;
  text?: string;
  locked: boolean;
  visible: boolean;
  market?: string;
  opacity?: number;
  fillOpacity?: number;
  lineStyle?: "solid" | "dashed" | "dotted";
  showLabel?: boolean;
  showPriceLabel?: boolean;
  showTimeLabel?: boolean;
  valueAreaPercent?: number;
  showPoc?: boolean;
  showVah?: boolean;
  showVal?: boolean;
  profileWidth?: number;
  profileMetric?: ProfileMetric;
  profileSide?: ProfileSide;
  profilePlacement?: OrderFlowProfilePlacement;
  oiVenues?: Record<OiProfileVenue, boolean>;
  oiDeltaDisplay?: OiDeltaDisplay;
  pocMode?: ProfileLevelDisplay;
  vahMode?: ProfileLevelDisplay;
  valMode?: ProfileLevelDisplay;
  pocStaticColor?: string;
  pocStaticWidth?: number;
  pocStaticStyle?: ProfileLineStyle;
  pocDevelopingColor?: string;
  pocDevelopingWidth?: number;
  pocDevelopingStyle?: ProfileLineStyle;
  vahStaticColor?: string;
  vahStaticWidth?: number;
  vahStaticStyle?: ProfileLineStyle;
  vahDevelopingColor?: string;
  vahDevelopingWidth?: number;
  vahDevelopingStyle?: ProfileLineStyle;
  valStaticColor?: string;
  valStaticWidth?: number;
  valStaticStyle?: ProfileLineStyle;
  valDevelopingColor?: string;
  valDevelopingWidth?: number;
  valDevelopingStyle?: ProfileLineStyle;
  dataState?: DrawingDataState;
  extendLeft?: boolean;
  extendRight?: boolean;
  schemaVersion?: number;
  accountBalance?: number;
  riskPercent?: number;
  makerFeeRate?: number;
  takerFeeRate?: number;
  entryOrderType?: PositionOrderKind;
  stopOrderType?: PositionOrderKind;
  targetOrderType?: PositionOrderKind;
  ladder?: PositionEntryLadder;
  fibLevels?: FibonacciLevel[];
  fibLabelFormat?: FibonacciLabelFormat;
  fibLabelSide?: FibonacciLabelSide;
  fibReverse?: boolean;
  fibFillBands?: boolean;
  /** Pitchfork only. Absent means `standard`, so saved pitchforks keep their geometry. */
  pitchforkVariant?: PitchforkVariant;
  /** Bars pattern only. Absent means `percent`. */
  barsPatternScale?: BarsPatternScale;
  /** Harmonic XABCD only. Absent or `auto` names the drawing from its ratios; an id fixes the name and checks the ratios against it. */
  harmonicPattern?: "auto" | HarmonicPatternId;
  /** Harmonic XABCD only. Relative, within `PATTERN_RATIO_TOLERANCE`. */
  ratioTolerance?: number;
  /** Harmonic and Elliott tools only. Absent means shown. */
  showRatios?: boolean;
  /** Elliott tools only. Absent means `minor`. */
  waveDegree?: ElliottWaveDegree;
  /** Elliott impulse only. True allows wave 4 to enter wave 1's prices, as in a diagonal. */
  waveDiagonal?: boolean;
  /** Wyckoff tools only: the event at each point, null for a point without one. As long as `points`. */
  pointLabels?: (string | null)[];
  /** Wyckoff tools only: the trading range. Absent means shown. */
  showRange?: boolean;
  /** Wyckoff tools only: the phases A to E. Absent means shown. */
  showPhases?: boolean;
  /** PO3 only: optional UTC daily open reference price. */
  openPrice?: number;
}

export interface DrawingContext {
  indexForTime(time: number): number;
  timeForIndex(index: number): number;
  /** When set, drawings unavailable at this replay time are hidden. */
  asOfTime?: number;
  /** Ids of drawings created during the active replay session; they stay visible even when extending past `asOfTime`. */
  replayCreatedIds?: ReadonlySet<string>;
  /** Opt-in highlight bands where projected time tools converge within a bar. */
  showTimeClusters?: boolean;
  /** Bar interval in milliseconds, used for time-cluster overlap detection. */
  intervalMs?: number;
}

/**
 * Replay visibility rule shared by rendering, selection hit testing, and magnet snapping.
 * - Live chart (`asOfTime === undefined`): every drawing is available.
 * - Drawings created during the active replay session (`replayCreatedIds`): stay available throughout that session.
 * - Position tools (`long-position`, `short-position`): available when entry anchor (`points[0].time`) is `<= asOfTime`.
 * - All other pre-existing drawings: available only when every anchor is `<= asOfTime`.
 */
export function drawingIsAvailableAsOf(
  drawing: Pick<Drawing, "type" | "points"> & Partial<Pick<Drawing, "id">>,
  asOfTime: number | undefined,
  replayCreatedIds?: ReadonlySet<string>,
): boolean {
  if (asOfTime === undefined) return true;
  if (drawing.id !== undefined && replayCreatedIds?.has(drawing.id)) return true;
  if (drawing.type === "long-position" || drawing.type === "short-position") {
    return drawing.points.length === 0 || drawing.points[0]!.time <= asOfTime;
  }
  return drawing.points.every((point) => point.time <= asOfTime);
}

/** True for drawing tools whose geometry/output is recomputed from footprint series bars (including live tail updates). */
export function isSeriesDependentDrawingType(type: DrawingType): boolean {
  return type === "anchored-vwap" || type === "fixed-range-volume-profile" || type === "bars-pattern";
}

export const DEFAULT_POSITION_RISK_SETTINGS: PositionRiskSettings = {
  accountBalance: 1_000,
  riskPercent: 1,
  makerFeeRate: 0.0002,
  takerFeeRate: 0.0004,
};

export function positionOrderFeeRate(kind: PositionOrderKind, makerFeeRate: number, takerFeeRate: number): number {
  return kind === "market" ? takerFeeRate : makerFeeRate;
}

export function normalizePositionOrderKind(value: unknown, fallback: PositionOrderKind): PositionOrderKind {
  return value === "market" || value === "limit" ? value : fallback;
}

function normalizePositiveNumber(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

export function normalizePositionRiskPercent(value: number | undefined, fallback: number, max = 100): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0.01, Math.min(max, value));
}

function normalizePositionFeeRate(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(0.02, value));
}

export function normalizePositionRiskSettings(settings: Partial<PositionRiskSettings> | undefined): PositionRiskSettings {
  return {
    accountBalance: normalizePositiveNumber(settings?.accountBalance, DEFAULT_POSITION_RISK_SETTINGS.accountBalance),
    riskPercent: normalizePositionRiskPercent(settings?.riskPercent, DEFAULT_POSITION_RISK_SETTINGS.riskPercent, 100),
    makerFeeRate: normalizePositionFeeRate(settings?.makerFeeRate, DEFAULT_POSITION_RISK_SETTINGS.makerFeeRate),
    takerFeeRate: normalizePositionFeeRate(settings?.takerFeeRate, DEFAULT_POSITION_RISK_SETTINGS.takerFeeRate),
  };
}
