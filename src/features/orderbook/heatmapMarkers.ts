// Draw-only Canvas2D renderer and viewport/replay culling for app-computed heatmap event markers.
import type { View } from "../../core/engine/view.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import type { HeatmapEventMarker } from "./heatmapContracts.js";

/** Maximum number of heatmap event markers painted simultaneously per frame. */
export const MAX_RENDERED_HEATMAP_MARKERS = 64;

const EMPTY_MARKERS: readonly HeatmapEventMarker[] = Object.freeze([]);
const GHOST_LINE_DASH: number[] = [4, 3];
const MIN_ROW_HEIGHT_PX = 3;
const MIN_GHOST_WIDTH_PX = 4;

// Mid-luminance saturated hues keep markers legible on both dark and light chart themes.
const BID_STROKE = "#059669";
const ASK_STROKE = "#e11d48";
const BID_FILL = "rgba(5, 150, 105, 0.14)";
const ASK_FILL = "rgba(225, 29, 72, 0.14)";
const GHOST_HALO_STROKE = "rgba(15, 23, 42, 0.38)";
const REFILL_OUTLINE_STROKE = "rgba(248, 250, 252, 0.88)";

export interface VisibleHeatmapMarker {
  readonly id: string;
  readonly kind: "ghost" | "refill";
  readonly side: "bid" | "ask";
  readonly price: number;
  readonly fromMs: number;
  readonly toMs: number;
}

export interface SelectVisibleHeatmapMarkersOptions {
  readonly fromMs: number;
  readonly toMs: number;
  readonly minPrice: number;
  readonly maxPrice: number;
  readonly replayActive: boolean;
  readonly replayTime: number | null;
  readonly maxCount?: number;
}

export interface DrawHeatmapEventMarkersOptions {
  readonly bucketStep: number;
  readonly replayActive: boolean;
  readonly replayTime: number | null;
  readonly maxCount?: number;
}

/** Validates and copies incoming event markers; returns a shared empty array for null/empty input. */
export function normalizeHeatmapEventMarkers(
  markers: readonly HeatmapEventMarker[] | null | undefined,
): readonly HeatmapEventMarker[] {
  if (!markers || markers.length === 0) return EMPTY_MARKERS;
  const out: HeatmapEventMarker[] = [];
  for (let i = 0; i < markers.length; i++) {
    const raw = markers[i];
    if (!raw || typeof raw !== "object") continue;
    if (typeof raw.id !== "string" || raw.id.length === 0) continue;
    if (raw.kind !== "ghost" && raw.kind !== "refill") continue;
    if (raw.side !== "bid" && raw.side !== "ask") continue;
    if (typeof raw.price !== "number" || !Number.isFinite(raw.price) || raw.price <= 0) continue;
    if (typeof raw.fromMs !== "number" || !Number.isFinite(raw.fromMs)) continue;
    if (typeof raw.toMs !== "number" || !Number.isFinite(raw.toMs) || raw.toMs < raw.fromMs) continue;
    out.push({
      id: raw.id,
      kind: raw.kind,
      side: raw.side,
      price: raw.price,
      fromMs: raw.fromMs,
      toMs: raw.toMs,
    });
  }
  return out.length === 0 ? EMPTY_MARKERS : out;
}

/**
 * Returns true if two normalized marker lists are identical by content so redundant
 * updates can skip chart invalidations.
 */
export function sameHeatmapEventMarkers(
  a: readonly HeatmapEventMarker[],
  b: readonly HeatmapEventMarker[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ma = a[i];
    const mb = b[i];
    if (
      ma.id !== mb.id
      || ma.kind !== mb.kind
      || ma.side !== mb.side
      || ma.price !== mb.price
      || ma.fromMs !== mb.fromMs
      || ma.toMs !== mb.toMs
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Applies replay clipping, viewport time/price culling, and the simultaneous render cap
 * (prioritizing the most recent visible markers).
 */
export function selectVisibleHeatmapMarkers(
  markers: readonly HeatmapEventMarker[],
  options: SelectVisibleHeatmapMarkersOptions,
): readonly VisibleHeatmapMarker[] {
  if (markers.length === 0) return EMPTY_MARKERS;
  const maxCount = Math.max(0, Math.floor(options.maxCount ?? MAX_RENDERED_HEATMAP_MARKERS));
  if (maxCount === 0) return EMPTY_MARKERS;
  const { fromMs: viewFromMs, toMs: viewToMs, minPrice, maxPrice, replayActive, replayTime } = options;
  if (
    !Number.isFinite(viewFromMs)
    || !Number.isFinite(viewToMs)
    || viewToMs < viewFromMs
    || !Number.isFinite(minPrice)
    || !Number.isFinite(maxPrice)
    || maxPrice < minPrice
  ) {
    return EMPTY_MARKERS;
  }

  const clipReplay = replayActive && typeof replayTime === "number" && Number.isFinite(replayTime);
  const visible: VisibleHeatmapMarker[] = [];

  for (let i = 0; i < markers.length; i++) {
    const marker = markers[i];
    if (clipReplay && marker.fromMs > replayTime) continue;
    const clippedToMs = clipReplay ? Math.min(marker.toMs, replayTime) : marker.toMs;
    if (clippedToMs < viewFromMs || marker.fromMs > viewToMs) continue;
    if (marker.price < minPrice || marker.price > maxPrice) continue;
    visible.push({
      id: marker.id,
      kind: marker.kind,
      side: marker.side,
      price: marker.price,
      fromMs: marker.fromMs,
      toMs: clippedToMs,
    });
  }

  if (visible.length === 0) return EMPTY_MARKERS;
  if (visible.length <= maxCount) return visible;

  visible.sort((a, b) => {
    if (b.toMs !== a.toMs) return b.toMs - a.toMs;
    if (b.fromMs !== a.fromMs) return b.fromMs - a.fromMs;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return visible.slice(0, maxCount);
}

/**
 * Draws visible heatmap event markers onto `ctx`. Returns immediately with zero canvas
 * work when the marker list is empty or nothing lies inside the viewport.
 */
export function drawHeatmapEventMarkers(
  ctx: CanvasRenderingContext2D,
  view: View,
  series: FootprintSeries,
  range: [number, number],
  markers: readonly HeatmapEventMarker[],
  options: DrawHeatmapEventMarkersOptions,
): number {
  if (markers.length === 0 || series.length === 0) return 0;
  const first = Math.max(0, Math.floor(range[0]));
  const last = Math.min(series.length - 1, Math.ceil(range[1]));
  if (last < first) return 0;

  const { left, top, width, height } = view.area;
  if (!(width > 0) || !(height > 0)) return 0;

  const step = Number.isFinite(options.bucketStep) && options.bucketStep > 0 ? options.bucketStep : 1;
  const viewFromMs = series.timeOfIndex(first);
  const viewToMs = series.timeOfIndex(last + 1);
  const pTop = view.priceOfY(top);
  const pBottom = view.priceOfY(top + height);
  const minPrice = Number.isFinite(pTop) && Number.isFinite(pBottom)
    ? Math.min(pTop, pBottom) - step
    : Number.NEGATIVE_INFINITY;
  const maxPrice = Number.isFinite(pTop) && Number.isFinite(pBottom)
    ? Math.max(pTop, pBottom) + step
    : Number.POSITIVE_INFINITY;

  const visible = selectVisibleHeatmapMarkers(markers, {
    fromMs: viewFromMs,
    toMs: viewToMs,
    minPrice,
    maxPrice,
    replayActive: options.replayActive,
    replayTime: options.replayTime,
    maxCount: options.maxCount,
  });
  if (visible.length === 0) return 0;

  const areaRight = left + width;
  const xOfTime = (timeMs: number): number => view.xOfIndex(series.indexOfTime(timeMs));

  ctx.save();
  try {
    ctx.beginPath();
    ctx.rect(left, top, width, height);
    ctx.clip();

    for (let i = 0; i < visible.length; i++) {
      const marker = visible[i];
      const yTopRaw = view.yOfPrice(marker.price + step);
      const yBottomRaw = view.yOfPrice(marker.price);
      if (!Number.isFinite(yTopRaw) || !Number.isFinite(yBottomRaw)) continue;
      const yMin = Math.min(yTopRaw, yBottomRaw);
      const yMax = Math.max(yTopRaw, yBottomRaw);
      const rowH = Math.max(MIN_ROW_HEIGHT_PX, yMax - yMin);
      const yCenter = (yMin + yMax) * 0.5;
      const yTop = yCenter - rowH * 0.5;

      const xStartRaw = xOfTime(marker.fromMs);
      const xEndRaw = xOfTime(marker.toMs);
      if (!Number.isFinite(xStartRaw) || !Number.isFinite(xEndRaw)) continue;
      const xStart = Math.max(left, Math.min(areaRight, Math.min(xStartRaw, xEndRaw)));
      const xEnd = Math.max(left, Math.min(areaRight, Math.max(xStartRaw, xEndRaw)));
      const stroke = marker.side === "bid" ? BID_STROKE : ASK_STROKE;

      if (marker.kind === "ghost") {
        const boxW = Math.max(MIN_GHOST_WIDTH_PX, xEnd - xStart);
        const boxX = Math.min(xStart, Math.max(left, areaRight - boxW));
        ctx.fillStyle = marker.side === "bid" ? BID_FILL : ASK_FILL;
        ctx.fillRect(boxX, yTop, boxW, rowH);
        if (typeof ctx.setLineDash === "function") ctx.setLineDash(GHOST_LINE_DASH);
        ctx.lineWidth = 2.4;
        ctx.strokeStyle = GHOST_HALO_STROKE;
        ctx.strokeRect(boxX + 0.5, yTop + 0.5, Math.max(1, boxW - 1), Math.max(1, rowH - 1));
        ctx.lineWidth = 1.25;
        ctx.strokeStyle = stroke;
        ctx.strokeRect(boxX + 0.5, yTop + 0.5, Math.max(1, boxW - 1), Math.max(1, rowH - 1));
        if (typeof ctx.setLineDash === "function") ctx.setLineDash([]);
      } else {
        const half = Math.max(2.5, Math.min(5.5, rowH * 0.45));
        const cx = (xStart + xEnd) * 0.5;
        if (xEnd - xStart > half * 2.5) {
          ctx.beginPath();
          ctx.moveTo(xStart, yCenter);
          ctx.lineTo(xEnd, yCenter);
          ctx.lineWidth = 1.2;
          ctx.strokeStyle = stroke;
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.moveTo(cx, yCenter - half);
        ctx.lineTo(cx + half, yCenter);
        ctx.lineTo(cx, yCenter + half);
        ctx.lineTo(cx - half, yCenter);
        ctx.closePath();
        ctx.fillStyle = stroke;
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = REFILL_OUTLINE_STROKE;
        ctx.stroke();
      }
    }
  } finally {
    if (typeof ctx.setLineDash === "function") ctx.setLineDash([]);
    ctx.restore();
  }

  return visible.length;
}
