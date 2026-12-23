// What the parts of the heatmap overlay share about one frame.
import type { View } from "../../core/engine/view.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import type { OrderbookHeatmapSettings } from "../../core/orderbookHeatmap/settings.js";
import type { HeatmapTier } from "./heatmapModel.js";

/** Rebuild once after a viewport has been quiet for 150 ms; motion paints directly. */
export const HEATMAP_CPU_RASTER_QUIET_MS = 150;

/** How often the chunk holding "now" is refreshed; the backend fills the bar in progress from the current books. */
export const LIVE_REFRESH_MS = 20_000;

/** What `beginFrame` resolves for an active frame: settings, tier, threshold and the visible bar window. */
export interface HeatmapFramePreamble {
  settings: OrderbookHeatmapSettings;
  tier: HeatmapTier;
  bucketStep: number;
  threshold: number;
  first: number;
  last: number;
}

/** Streams the visible cells of a frame through `visit` and returns their highest value. */
export type HeatmapCellWalk = (
  view: View,
  series: FootprintSeries,
  frame: Omit<HeatmapFramePreamble, "bucketStep"> & { bucketStep?: number },
  cellLimit: number | null,
  visit: (x: number, yTop: number, cellHeight: number, value: number, live: boolean, bucketHeight: number) => void,
  barFirst?: number,
  barLast?: number,
  clipTop?: number,
  clipHeight?: number,
) => number;

/** Threshold, color range and opacity of the last drawn or prepared frame; the hover table reads them. */
export interface HeatmapShownRange {
  floor: number;
  ceiling: number;
  /** 0 before the first draw or prepare. */
  threshold: number;
  opacity: number;
}

let nextSeriesIdentityId = 1;
const seriesIdentityIds = new WeakMap<object, number>();

/** A number that stands for this series object in cache keys. */
export function seriesIdentityId(series: object): number {
  let id = seriesIdentityIds.get(series);
  if (id === undefined) {
    id = nextSeriesIdentityId++;
    seriesIdentityIds.set(series, id);
  }
  return id;
}
