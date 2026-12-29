// Shared display/feature flags toggled from the left side panel. Renderers
// read these each frame; the panel flips them and requests a redraw.

/** Which value is printed inside footprint cells. */
export type FootprintCellData =
  | "bidask"
  | "volume"
  | "delta"
  | "deltaPct"
  | "count"
  | "countBidask"
  | "avgTradeSize"
  | "avgTradeSizeBidask";
/**
 * Time span represented by one TPO profile. `"session"` splits profiles by the
 * user session windows that the host passes in (`ChartViewConfig.sessionWindows`).
 */
export type TpoProfilePeriod = "daily" | "weekly" | "monthly" | "visible" | "session";

/**
 * One user session window, in UTC milliseconds: bars whose start time is in
 * `[start, end)` belong to it. The host builds the windows (time zone, trading
 * days, holidays, DST); the engine does no calendar math.
 */
export interface SessionWindow {
  readonly id: string;
  readonly start: number;
  readonly end: number;
}
export type TpoBracketSize = "auto" | "5m" | "15m" | "30m" | "1h";
export type TpoPriceView = "open-close" | "session-candle" | "chart-candles";
export type TpoOrderFlowProfileMetric = "volume" | "delta" | "trade-count" | "average-trade-size";
export type TpoOrderFlowProfileSide = "total" | "buy" | "sell";

/**
 * The order-flow profile's own volume POC/VAH/VAL lines (CE #571). A missing switch is on.
 * TPO's `profilePoc/Vah/Val` settings keep governing only the TPO levels.
 */
export interface TpoOrderFlowProfileLevelSettings {
  poc?: boolean;
  vah?: boolean;
  val?: boolean;
}

export interface TpoOrderFlowProfileSettings {
  enabled: boolean;
  metric: TpoOrderFlowProfileMetric;
  side: TpoOrderFlowProfileSide;
  allowOhlcvEstimate?: boolean;
  /** CE #571: absent (old layouts) means every order-flow level line is on. */
  levels?: TpoOrderFlowProfileLevelSettings;
}

/** Resolved settings: `levels` stays absent when it was absent, so old layouts round-trip unchanged. */
export type ResolvedTpoOrderFlowProfileSettings =
  Required<Omit<TpoOrderFlowProfileSettings, "levels">> & { levels?: Required<TpoOrderFlowProfileLevelSettings> };

export const TPO_PRICE_VIEWS: readonly TpoPriceView[] = ["open-close", "session-candle", "chart-candles"];
export const DEFAULT_NEW_TPO_PRICE_VIEW: TpoPriceView = "open-close";
export const LEGACY_TPO_PRICE_VIEW: TpoPriceView = "chart-candles";

export const TPO_ORDER_FLOW_PROFILE_METRICS: readonly TpoOrderFlowProfileMetric[] = [
  "volume",
  "delta",
  "trade-count",
  "average-trade-size",
];
export const TPO_ORDER_FLOW_PROFILE_SIDES: readonly TpoOrderFlowProfileSide[] = ["total", "buy", "sell"];

export const DEFAULT_TPO_ORDER_FLOW_PROFILE_SETTINGS: Readonly<ResolvedTpoOrderFlowProfileSettings> = {
  enabled: false,
  metric: "volume",
  side: "total",
  allowOhlcvEstimate: false,
};

export function resolveTpoPriceView(
  value: unknown,
  fallback: TpoPriceView = LEGACY_TPO_PRICE_VIEW,
): TpoPriceView {
  return value === "open-close" || value === "session-candle" || value === "chart-candles"
    ? value
    : fallback;
}

/** Every order-flow level switch resolved; a missing or non-boolean-false switch is on. */
export function resolveTpoOrderFlowProfileLevels(
  input: TpoOrderFlowProfileLevelSettings | null | undefined,
): Required<TpoOrderFlowProfileLevelSettings> {
  return {
    poc: input?.poc !== false,
    vah: input?.vah !== false,
    val: input?.val !== false,
  };
}

/** Applies a settings patch; a `levels` patch only changes the switches it names. */
export function mergeTpoOrderFlowProfileSettings(
  current: Partial<TpoOrderFlowProfileSettings> | null | undefined,
  patch: Partial<TpoOrderFlowProfileSettings> | null | undefined,
): ResolvedTpoOrderFlowProfileSettings {
  const merged: Partial<TpoOrderFlowProfileSettings> = { ...(current ?? {}), ...(patch ?? {}) };
  if (patch?.levels && typeof patch.levels === "object") {
    merged.levels = { ...(current?.levels ?? {}), ...patch.levels };
  }
  return resolveTpoOrderFlowProfileSettings(merged);
}

export function resolveTpoOrderFlowProfileSettings(
  input: Partial<TpoOrderFlowProfileSettings> | null | undefined,
): ResolvedTpoOrderFlowProfileSettings {
  const metric: TpoOrderFlowProfileMetric =
    input?.metric === "delta"
    || input?.metric === "trade-count"
    || input?.metric === "average-trade-size"
    || input?.metric === "volume"
      ? input.metric
      : DEFAULT_TPO_ORDER_FLOW_PROFILE_SETTINGS.metric;
  const rawSide: TpoOrderFlowProfileSide =
    input?.side === "buy" || input?.side === "sell" || input?.side === "total"
      ? input.side
      : DEFAULT_TPO_ORDER_FLOW_PROFILE_SETTINGS.side;
  return {
    enabled: input?.enabled === true,
    metric,
    side: metric === "delta" ? "total" : rawSide,
    allowOhlcvEstimate: input?.allowOhlcvEstimate === true,
    ...(input?.levels && typeof input.levels === "object" ? { levels: resolveTpoOrderFlowProfileLevels(input.levels) } : {}),
  };
}
/**
 * How a candlestick chart draws its candles (CE #534). "heikin-ashi" only changes the candle
 * body and wick; axis, crosshair, last price and the bar readout keep the real prices.
 */
export type CandlestickStyle = "standard" | "heikin-ashi";
export const CANDLESTICK_STYLES: readonly CandlestickStyle[] = ["standard", "heikin-ashi"];
export const DEFAULT_CANDLESTICK_STYLE: CandlestickStyle = "standard";

/** Unknown or missing values (old layouts) resolve to the standard candle. */
export function resolveCandlestickStyle(value: unknown): CandlestickStyle {
  return value === "heikin-ashi" ? "heikin-ashi" : DEFAULT_CANDLESTICK_STYLE;
}

/** True when the effective config draws Heikin Ashi candles: a candlestick chart only. */
export function usesHeikinAshiCandles(
  config: Pick<ChartViewConfig, "chartType" | "candleStyle"> | null | undefined,
): boolean {
  return config?.chartType === "candlestick" && config.candleStyle === "heikin-ashi";
}

/**
 * Per-panel TPO profile markers (CE #535). Every marker is off by default; a panel without the
 * field draws exactly as before.
 */
export interface TpoMarkerSettings {
  /** Shade single-print ranges (count === 1 rows inside the profile, tails excluded). */
  singlePrints?: boolean;
  /** Mark a poor high / poor low (top or bottom row with at least `poorThreshold` TPOs). */
  poorHighLow?: boolean;
  /** TPO count on the top/bottom row from which the extreme counts as poor. */
  poorThreshold?: number;
  /** Draw the Initial Balance bar and its high/low lines. */
  initialBalance?: boolean;
  /** Number of opening brackets (periods) that form the Initial Balance. */
  ibPeriods?: number;
  /** Draw the 1.5x Initial Balance range extension levels. */
  ibExtension15x?: boolean;
  /** Draw the 2x Initial Balance range extension levels. */
  ibExtension2x?: boolean;
}

export const DEFAULT_TPO_POOR_THRESHOLD = 2;
export const MIN_TPO_POOR_THRESHOLD = 2;
export const MAX_TPO_POOR_THRESHOLD = 26;
export const DEFAULT_TPO_IB_PERIODS = 2;
export const MIN_TPO_IB_PERIODS = 1;
export const MAX_TPO_IB_PERIODS = 12;

export const DEFAULT_TPO_MARKER_SETTINGS: Readonly<Required<TpoMarkerSettings>> = {
  singlePrints: false,
  poorHighLow: false,
  poorThreshold: DEFAULT_TPO_POOR_THRESHOLD,
  initialBalance: false,
  ibPeriods: DEFAULT_TPO_IB_PERIODS,
  ibExtension15x: false,
  ibExtension2x: false,
};

function resolveBoundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function resolveTpoMarkerSettings(
  input: Partial<TpoMarkerSettings> | null | undefined,
): Required<TpoMarkerSettings> {
  return {
    singlePrints: input?.singlePrints === true,
    poorHighLow: input?.poorHighLow === true,
    poorThreshold: resolveBoundedInteger(input?.poorThreshold, DEFAULT_TPO_POOR_THRESHOLD, MIN_TPO_POOR_THRESHOLD, MAX_TPO_POOR_THRESHOLD),
    initialBalance: input?.initialBalance === true,
    ibPeriods: resolveBoundedInteger(input?.ibPeriods, DEFAULT_TPO_IB_PERIODS, MIN_TPO_IB_PERIODS, MAX_TPO_IB_PERIODS),
    ibExtension15x: input?.ibExtension15x === true,
    ibExtension2x: input?.ibExtension2x === true,
  };
}

/**
 * Per-panel TPO layout (CE #531): how the order flow profile and the TPO profile share a
 * session's width. A panel without the field lays out exactly as before.
 */
export interface TpoLayoutSettings {
  /** Gap between the order flow profile and the TPO profile, in CSS px. */
  profileGapPx?: number;
  /** Share of the session width the order flow profile takes. */
  orderFlowProfileWidthRatio?: number;
}

export const DEFAULT_TPO_PROFILE_GAP_PX = 4;
export const MIN_TPO_PROFILE_GAP_PX = 0;
export const MAX_TPO_PROFILE_GAP_PX = 16;
export const DEFAULT_TPO_ORDER_FLOW_PROFILE_WIDTH_RATIO = 0.34;
export const MIN_TPO_ORDER_FLOW_PROFILE_WIDTH_RATIO = 0.2;
export const MAX_TPO_ORDER_FLOW_PROFILE_WIDTH_RATIO = 0.5;

export const DEFAULT_TPO_LAYOUT_SETTINGS: Readonly<Required<TpoLayoutSettings>> = Object.freeze({
  profileGapPx: DEFAULT_TPO_PROFILE_GAP_PX,
  orderFlowProfileWidthRatio: DEFAULT_TPO_ORDER_FLOW_PROFILE_WIDTH_RATIO,
});

function resolveBoundedNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function resolveTpoLayoutSettings(input: Partial<TpoLayoutSettings> | null | undefined): Required<TpoLayoutSettings> {
  return {
    profileGapPx: resolveBoundedNumber(input?.profileGapPx, DEFAULT_TPO_PROFILE_GAP_PX, MIN_TPO_PROFILE_GAP_PX, MAX_TPO_PROFILE_GAP_PX),
    orderFlowProfileWidthRatio: resolveBoundedNumber(
      input?.orderFlowProfileWidthRatio,
      DEFAULT_TPO_ORDER_FLOW_PROFILE_WIDTH_RATIO,
      MIN_TPO_ORDER_FLOW_PROFILE_WIDTH_RATIO,
      MAX_TPO_ORDER_FLOW_PROFILE_WIDTH_RATIO,
    ),
  };
}

/** True when at least one TPO marker is switched on. */
export function anyTpoMarkerEnabled(markers: TpoMarkerSettings | null | undefined): boolean {
  return markers?.singlePrints === true
    || markers?.poorHighLow === true
    || markers?.initialBalance === true
    || markers?.ibExtension15x === true
    || markers?.ibExtension2x === true;
}

export type MagnetMode = "weak" | "strong";
export type FootprintWheelZoomMode = "horizontal" | "dual";
export type ImbalanceRatio = 2 | 3 | 4;

export const DEFAULT_FOOTPRINT_WHEEL_ZOOM_MODE: FootprintWheelZoomMode = "dual";
export const DEFAULT_IMBALANCE_RATIO: ImbalanceRatio = 3;
export const DEFAULT_IMBALANCE_MIN_SHARE = 0.05;

export function resolveFootprintWheelZoomMode(value: unknown): FootprintWheelZoomMode {
  return value === "horizontal" ? "horizontal" : DEFAULT_FOOTPRINT_WHEEL_ZOOM_MODE;
}

export function resolveImbalanceRatio(value: unknown): ImbalanceRatio {
  return value === 2 || value === 3 || value === 4 ? value : DEFAULT_IMBALANCE_RATIO;
}

export function resolveImbalanceMinShare(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_IMBALANCE_MIN_SHARE;
  }
  return Math.min(1, Math.max(0, value));
}

/**
 * Per-chart görünüm ayarlarının çözülmüş (effective) hali. Alan adları
 * `DisplaySettings`'in ilgili alanlarıyla birebir aynı; bu sayede renderer/overlay
 * read site'ları `const cfg = this.chartConfig ?? settings` deyip `cfg.chartType`
 * yazabiliyor. Runtime bunu `ChartPanelState`'ten (fallback global settings) üretip
 * her chart'ın renderer'ına ve overlay'ine iter.
 */
export interface ChartViewConfig {
  chartType: "footprint" | "footprintProfile" | "candlestick" | "tpo";
  tpoMode: "blocks" | "letters";
  tpoProfilePeriod: TpoProfilePeriod;
  tpoBracketSize: TpoBracketSize;
  tpoPriceView?: TpoPriceView;
  tpoOrderFlowProfile?: TpoOrderFlowProfileSettings;
  /** Candlestick chart candle style (CE #534); absent means "standard". */
  candleStyle?: CandlestickStyle;
  /** Per-panel TPO markers (CE #535); absent means every marker is off. */
  tpoMarkers?: TpoMarkerSettings;
  /** Per-panel TPO layout (CE #531); absent means the default gap and order flow profile width. */
  tpoLayout?: TpoLayoutSettings;
  /**
   * User session windows for TPO `"session"` profiles and session-mode volume
   * profiles. Absent: volume profile sessions stay UTC days and TPO `"session"`
   * has no profiles to draw.
   */
  sessionWindows?: readonly SessionWindow[];
  clusterCellData: FootprintCellData;
  profileCellData: FootprintCellData;
  // Footprint visibility toggles. These used to be read straight off the global
  // `settings` inside the renderer and overlay while chartType came from here, so
  // toggling heat/POC/imbalance on one panel silently affected every other one.
  candles: boolean;
  heat: boolean;
  cellNumbers: boolean;
  poc: boolean;
  stackedImbalance: boolean;
  imbalanceRatio?: ImbalanceRatio;
  imbalanceMinShare?: number;
  /** Opt-in extended stacked imbalance zone bands (default off). */
  stackedImbalanceZones?: boolean;
  /** Opt-in unfinished auction extreme ray markers (default off). */
  unfinishedAuction?: boolean;
  /** Opt-in high-volume opposite-close absorption frames (non-L2 proxy, default off). */
  absorptionFrames?: boolean;
}

export interface DisplaySettings {
  /** Mini candlestick (wick + body) in the footprint strip. */
  candles: boolean;
  /**
   * Chart type.
   *  - `footprint`: bid×ask cluster heatmap cells + mini candle strip.
   *  - `footprintProfile`: per-bar horizontal volume histogram (length = total
   *    volume, color = delta sign) + mini candle strip.
   *  - `candlestick`: plain full-width candles with no footprint.
   *  - `tpo`: per-session Market Profile (TPO count histogram), drawn in overlay.
   */
  chartType: "footprint" | "footprintProfile" | "candlestick" | "tpo";
  /** TPO rendering: Market-Profile block columns or classic A/B/C letters. */
  tpoMode: "blocks" | "letters";
  /** Time span represented by one TPO profile. */
  tpoProfilePeriod: TpoProfilePeriod;
  /** Time span represented by one TPO bracket inside a profile. */
  tpoBracketSize: TpoBracketSize;
  /** How price is displayed on a TPO chart ("open-close" | "session-candle" | "chart-candles"). */
  tpoPriceView?: TpoPriceView;
  /** Session-bound side Order Flow Profile settings on TPO charts. */
  tpoOrderFlowProfile?: TpoOrderFlowProfileSettings;
  /** Buy/sell volume heat behind each footprint cell. */
  heat: boolean;
  /** Buy/sell volume numbers inside each cell. */
  cellNumbers: boolean;
  /** Text shown inside footprint Cluster cells (separate memory per type). */
  clusterCellData: FootprintCellData;
  /** Text shown inside footprint Profile cells (separate memory per type). */
  profileCellData: FootprintCellData;
  /** Point-of-control (busiest price) row highlight. */
  poc: boolean;
  /** Horizontal line + axis label at the latest price. */
  lastPrice: boolean;
  /** Global chart grid (time + price lines). Strict bool, default true; persisted under its own key, never per chart or layout. */
  grid: boolean;
  /** Show the OHLC legend only while the pointer (or a touch inspect) is over the chart. Global, default false. */
  hudHoverOnly: boolean;
  /** Highlight stacked diagonal buy/sell imbalances in the footprint. */
  stackedImbalance: boolean;
  /** Diagonal imbalance ratio threshold (2, 3, or 4). */
  imbalanceRatio: ImbalanceRatio;
  /** Minimum share of total bar volume required for a cell to trigger an imbalance (0..1). */
  imbalanceMinShare: number;
  volumeProfile: boolean;
  profilePoc: boolean;
  profileVah: boolean;
  profileVal: boolean;
  /** Auto-scale top margin ratio (0–0.49). Default 0.2. */
  scaleMarginTop: number;
  /** Auto-scale bottom margin ratio (0–0.49). Default 0.1. */
  scaleMarginBottom: number;
  /** Snap drawing points to nearby OHLC prices. */
  magnet: boolean;
  /** Magnet sensitivity mode: "weak" snaps within threshold, "strong" forces snap to nearest level. Default "weak". */
  magnetMode: MagnetMode;
  /** Wheel behavior over Footprint Cluster plot: "dual" zooms both X & Y around pointer; "horizontal" zooms X only. */
  footprintWheelZoomMode: FootprintWheelZoomMode;
}

export const DEFAULT_SCALE_MARGINS = { top: 0.2, bottom: 0.1 } as const;

/**
 * Display settings shared by every chart. The host may restore persisted values
 * into this object before charts mount and persist changes itself; the engine
 * does not read or write browser storage.
 */
export const settings: DisplaySettings = {
  candles: true,
  chartType: "footprint",
  tpoMode: "blocks",
  tpoProfilePeriod: "daily",
  tpoBracketSize: "30m",
  tpoPriceView: LEGACY_TPO_PRICE_VIEW,
  tpoOrderFlowProfile: { ...DEFAULT_TPO_ORDER_FLOW_PROFILE_SETTINGS },
  heat: true,
  cellNumbers: true,
  clusterCellData: "bidask",
  profileCellData: "volume",
  poc: true,
  lastPrice: true,
  grid: true,
  hudHoverOnly: false,
  stackedImbalance: false,
  imbalanceRatio: DEFAULT_IMBALANCE_RATIO,
  imbalanceMinShare: DEFAULT_IMBALANCE_MIN_SHARE,
  volumeProfile: false,
  profilePoc: true,
  profileVah: true,
  profileVal: true,
  scaleMarginTop: DEFAULT_SCALE_MARGINS.top,
  scaleMarginBottom: DEFAULT_SCALE_MARGINS.bottom,
  magnet: false,
  magnetMode: "weak",
  footprintWheelZoomMode: DEFAULT_FOOTPRINT_WHEEL_ZOOM_MODE,
};
