import type { ChartType } from "./chartPanelState.js";
import type { DrawingType } from "./drawingTypes.js";
import type { TpoOrderFlowProfileSettings } from "./settings.js";

/**
 * Footprint cell demand (CE #549).
 *
 * The two-phase history load only fetches footprint cells (phase 2) when something on the
 * chart reads them. This module is the one place that decides it, for the main-thread runtime
 * and the worker runtime alike. Candles, the HUD (delta, trades, volume) and the axes read the
 * bar's own `delta` / `count` / `volume` fields from phase 1 and never need cells.
 *
 * Cell readers found in the code, and the input that switches each one on:
 * - `chart-type`: the footprint and footprint profile chart types draw cells.
 * - `tpo-order-flow-profile`: the TPO chart's order flow profile (`tpoOrderFlowProfile.enabled`).
 * - `indicator`: a visible indicator whose type reads cells (order flow / volume profile,
 *   trade count); see `indicatorReadsFootprintCells` in the indicator registry.
 * - `drawing`: a visible fixed range volume profile drawing on the chart's market.
 * - `drawing-tool`: the fixed range volume profile tool is selected (its preview reads cells).
 * - `magnet`: the drawing magnet is on while a drawing tool or a selected drawing can snap to
 *   the bar's cell POC.
 * - `replay`: replay rebuilds bars from their cells.
 * - `analysis-snapshot`: the host asked for an analysis snapshot, which reports cell profiles.
 * - `host-analysis`: the host's own analysis reads the series' cells (for example
 *   naked POC levels it computes itself); the host reports it through its services.
 */
export type FootprintCellConsumer =
  | "chart-type"
  | "tpo-order-flow-profile"
  | "indicator"
  | "drawing"
  | "drawing-tool"
  | "magnet"
  | "replay"
  | "analysis-snapshot"
  | "host-analysis";

/** Every consumer, in the order `footprintCellConsumers` reports them. */
export const FOOTPRINT_CELL_CONSUMERS: readonly FootprintCellConsumer[] = [
  "chart-type",
  "tpo-order-flow-profile",
  "indicator",
  "drawing",
  "drawing-tool",
  "magnet",
  "replay",
  "analysis-snapshot",
  "host-analysis",
];

/** Drawing types whose values come from footprint cells. */
export const FOOTPRINT_CELL_DRAWING_TYPES: readonly DrawingType[] = ["fixed-range-volume-profile"];

/** Chart types that draw footprint cells. */
export function chartTypeReadsFootprintCells(chartType: ChartType | undefined): boolean {
  return chartType === "footprint" || chartType === "footprintProfile";
}

export interface FootprintCellDemandIndicator {
  readonly type: string;
  readonly visible?: boolean;
}

export interface FootprintCellDemandInput {
  chartType?: ChartType;
  tpoOrderFlowProfile?: Partial<TpoOrderFlowProfileSettings> | null;
  indicators?: ReadonlyArray<FootprintCellDemandIndicator>;
  /** Whether an indicator type reads cells; the indicator registry provides it. */
  indicatorReadsCells?: (type: string) => boolean;
  /** Types of the visible drawings on the chart's market. */
  drawingTypes?: ReadonlyArray<DrawingType>;
  activeDrawingTool?: DrawingType | null;
  /** True when a drawing is selected (its handles snap with the magnet). */
  drawingSelected?: boolean;
  magnetEnabled?: boolean;
  replayActive?: boolean;
  analysisSnapshotRequested?: boolean;
  hostAnalysisReadsCells?: boolean;
  /** False when the chart is zoomed out below footprint LOD (`colWidth < FOOTPRINT_MIN_COL_WIDTH`). */
  footprintCellsVisible?: boolean;
}

function isCellDrawingType(type: DrawingType | null | undefined): boolean {
  return type != null && FOOTPRINT_CELL_DRAWING_TYPES.includes(type);
}

/** The consumers that read cells right now; empty when the chart only needs candles. */
export function footprintCellConsumers(input: FootprintCellDemandInput): FootprintCellConsumer[] {
  const consumers: FootprintCellConsumer[] = [];
  if (chartTypeReadsFootprintCells(input.chartType) && input.footprintCellsVisible !== false) {
    consumers.push("chart-type");
  }
  if (input.chartType === "tpo" && input.tpoOrderFlowProfile?.enabled === true) consumers.push("tpo-order-flow-profile");
  const readsCells = input.indicatorReadsCells;
  if (readsCells && input.indicators?.some((indicator) => indicator.visible !== false && readsCells(indicator.type))) {
    consumers.push("indicator");
  }
  if (input.drawingTypes?.some(isCellDrawingType)) consumers.push("drawing");
  if (isCellDrawingType(input.activeDrawingTool)) consumers.push("drawing-tool");
  if (input.magnetEnabled === true && (input.activeDrawingTool != null || input.drawingSelected === true)) consumers.push("magnet");
  if (input.replayActive === true) consumers.push("replay");
  if (input.analysisSnapshotRequested === true) consumers.push("analysis-snapshot");
  if (input.hostAnalysisReadsCells === true) consumers.push("host-analysis");
  return consumers;
}

/** True when anything on the chart reads footprint cells. */
export function needsFootprintCells(input: FootprintCellDemandInput): boolean {
  return footprintCellConsumers(input).length > 0;
}
