import type { ChartContextMenuAction } from "./contextMenuModel.js";

/** Internal owner-document route from WindowOverlayRoot back to the originating canvas. */
export const CHART_OVERLAY_ACTION_EVENT = "footprint-internal-chart-overlay-action";
export interface ChartOverlayActionEventDetail {
  action: ChartContextMenuAction;
}
