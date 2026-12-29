/** Persisted state of a chart panel, as the chart engine reads and writes it. */

import type { IndicatorInstance } from "./indicatorTypes.js";
import type { OrderbookHeatmapMode } from "./orderbookHeatmap/settings.js";
import {
  CANDLESTICK_STYLES,
  DEFAULT_CANDLESTICK_STYLE,
  resolveCandlestickStyle,
  DEFAULT_NEW_TPO_PRICE_VIEW,
  DEFAULT_TPO_ORDER_FLOW_PROFILE_SETTINGS,
  DEFAULT_TPO_MARKER_SETTINGS,
  LEGACY_TPO_PRICE_VIEW,
  TPO_ORDER_FLOW_PROFILE_METRICS,
  TPO_ORDER_FLOW_PROFILE_SIDES,
  TPO_PRICE_VIEWS,
  resolveTpoMarkerSettings,
  resolveTpoLayoutSettings,
  DEFAULT_TPO_LAYOUT_SETTINGS,
  mergeTpoOrderFlowProfileSettings,
  resolveTpoOrderFlowProfileLevels,
  resolveTpoOrderFlowProfileSettings,
  resolveTpoPriceView,
  type FootprintCellData,
  type FootprintWheelZoomMode,
  type CandlestickStyle,
  type ImbalanceRatio,
  type TpoBracketSize,
  type TpoMarkerSettings,
  type TpoLayoutSettings,
  type ResolvedTpoOrderFlowProfileSettings,
  type TpoOrderFlowProfileLevelSettings,
  type TpoOrderFlowProfileMetric,
  type TpoOrderFlowProfileSettings,
  type TpoOrderFlowProfileSide,
  type TpoPriceView,
  type TpoProfilePeriod,
} from "./settings.js";

export {
  CANDLESTICK_STYLES,
  DEFAULT_CANDLESTICK_STYLE,
  resolveCandlestickStyle,
  type CandlestickStyle,
  DEFAULT_NEW_TPO_PRICE_VIEW,
  DEFAULT_TPO_ORDER_FLOW_PROFILE_SETTINGS,
  DEFAULT_TPO_MARKER_SETTINGS,
  LEGACY_TPO_PRICE_VIEW,
  TPO_ORDER_FLOW_PROFILE_METRICS,
  TPO_ORDER_FLOW_PROFILE_SIDES,
  TPO_PRICE_VIEWS,
  resolveTpoMarkerSettings,
  resolveTpoLayoutSettings,
  DEFAULT_TPO_LAYOUT_SETTINGS,
  mergeTpoOrderFlowProfileSettings,
  resolveTpoOrderFlowProfileLevels,
  resolveTpoOrderFlowProfileSettings,
  resolveTpoPriceView,
  type ResolvedTpoOrderFlowProfileSettings,
  type TpoOrderFlowProfileLevelSettings,
  type TpoMarkerSettings,
  type TpoLayoutSettings,
  type TpoOrderFlowProfileMetric,
  type TpoOrderFlowProfileSettings,
  type TpoOrderFlowProfileSide,
  type TpoPriceView,
};
import type { ChartHorizontalViews } from "./engine/horizontalViewModes.js";
import type { AnalysisPeriod } from "./analysis/periods.js";

export type { ChartHorizontalViews, ModeHorizontalView } from "./engine/horizontalViewModes.js";
import type { ReferenceLevelFamily } from "./analysis/referenceLevels.js";
import type { PreviousWeekStrategyId } from "./analysis/previousWeekStrategy.js";
import type { MondayRangeId } from "./analysis/mondayRange.js";

export type ChartType = "footprint" | "footprintProfile" | "candlestick" | "tpo";
export type TpoMode = "blocks" | "letters";

export interface ChartPanelState {
  type: "chart";
  market: string;
  timeframe: string;
  scaleMode: "linear" | "log";
  indicators?: IndicatorInstance[];
  linkGroup?: LinkGroupColor;
  chartType?: ChartType;
  clusterCellData?: FootprintCellData;
  profileCellData?: FootprintCellData;
  tpoMode?: TpoMode;
  tpoProfilePeriod?: TpoProfilePeriod;
  tpoBracketSize?: TpoBracketSize;
  tpoPriceView?: TpoPriceView;
  tpoOrderFlowProfile?: TpoOrderFlowProfileSettings;
  /** Candlestick sub-mode (CE #534). Absent in old layouts, which keep the standard candle. */
  candleStyle?: CandlestickStyle;
  /**
   * Bar type (CE #533): `"time"` (the default), `"tick:N"`, `"volume:V"` or `"range:R"`.
   * Absent in old layouts, which open as time bars. Tick, volume and range bars apply to
   * candlestick and footprint charts only; other chart types keep time bars.
   */
  barType?: string;
  /** TPO single print / poor high-low / Initial Balance markers (CE #535); absent means all off. */
  tpoMarkers?: TpoMarkerSettings;
  /** OFP/TPO gap and OFP width share (CE #531); absent keeps the default layout. */
  tpoLayout?: TpoLayoutSettings;
  /**
   * Horizontal zoom of the views this panel has left (CE #531): candle-family and TPO keep
   * their own bar spacing. Absent: the first TPO entry fits the latest profiles.
   */
  horizontalViews?: ChartHorizontalViews;
  candles?: boolean;
  heat?: boolean;
  cellNumbers?: boolean;
  poc?: boolean;
  stackedImbalance?: boolean;
  /** Opt-in extended stacked imbalance zone bands (default off). */
  stackedImbalanceZones?: boolean;
  /** Opt-in unfinished auction extreme ray markers (default off). */
  unfinishedAuction?: boolean;
  /** Opt-in high-volume opposite-close absorption frames (non-L2 proxy, default off). */
  absorptionFrames?: boolean;
  imbalanceRatio?: ImbalanceRatio;
  imbalanceMinShare?: number;
  /** Per-panel Footprint Cluster mouse-wheel zoom mode ("dual" | "horizontal"). */
  footprintWheelZoomMode?: FootprintWheelZoomMode;
  /** Per-panel orderbook heatmap mode (frontend #1123). */
  orderbookHeatmapMode?: OrderbookHeatmapMode;
  /** Opt-in highlight bands where projected time tools converge within a bar. Absent means off. */
  showTimeClusters?: boolean;
  /** Per-chart automatic-object visibility. Added in workspace schema v14. */
  previousWeekStrategyVisibility?: Partial<Record<PreviousWeekStrategyId, boolean>>;
  mondayRangeVisibility?: Partial<Record<MondayRangeId, boolean>>;
  hiddenNakedPocIds?: string[];
  nakedPocVisibility?: Partial<Record<AnalysisPeriod, boolean>>;
  hiddenReferenceLevelIds?: string[];
  referenceVisibility?: Partial<Record<ReferenceLevelFamily, Partial<Record<AnalysisPeriod, boolean>>>>;
}

export function hasChartAutomaticVisibility(state: ChartPanelState): boolean {
  return state.previousWeekStrategyVisibility !== undefined
    || state.mondayRangeVisibility !== undefined
    || state.hiddenNakedPocIds !== undefined
    || state.nakedPocVisibility !== undefined
    || state.hiddenReferenceLevelIds !== undefined
    || state.referenceVisibility !== undefined;
}

export function resolveTpoPanelState(state: ChartPanelState): ChartPanelState & {
  tpoPriceView: TpoPriceView;
  tpoOrderFlowProfile: ResolvedTpoOrderFlowProfileSettings;
} {
  return {
    ...state,
    tpoPriceView: resolveTpoPriceView(state.tpoPriceView, LEGACY_TPO_PRICE_VIEW),
    tpoOrderFlowProfile: resolveTpoOrderFlowProfileSettings(state.tpoOrderFlowProfile),
  };
}

export type LinkGroupColor = "red" | "blue" | "green" | "orange" | "purple";
