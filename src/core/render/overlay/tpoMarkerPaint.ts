import type { View } from "../../engine/view.js";
import type { TpoProfileResult } from "../../analysis/tpoProfile.js";
import type { TpoMarkerSettings } from "../../settings.js";

/**
 * TPO profile marker painter (CE #535): single prints, poor high/low and the Initial Balance with
 * its 1.5x / 2x range extensions. Loaded on demand the first time a panel turns a marker on, so a
 * panel that never uses markers does not load this module.
 *
 * Every mark stays inside the TPO area `[left, right]` the profile was painted into, so the side
 * order-flow profile (CE #502) keeps its place.
 */

export const TPO_MARKER_COLORS = {
  singlePrintFill: "rgba(230,200,79,0.16)",
  singlePrintEdge: "#e6c84f",
  poor: "#e06c75",
  initialBalance: "#38bdf8",
  ibExtension15x: "rgba(56,189,248,0.75)",
  ibExtension2x: "rgba(56,189,248,0.5)",
} as const;

const SINGLE_PRINT_EDGE_WIDTH = 2;
const POOR_MARK_MAX_WIDTH = 16;
const POOR_MARK_HEIGHT = 2;
const IB_BAR_WIDTH = 2;
const DASH_ON = 4;
const DASH_PERIOD = 7;

/**
 * Price of the 1.5x / 2x extension above and below the Initial Balance. The multiple is the
 * whole range measured from the opposite IB edge: 1.5x lies half an IB range beyond the IB high
 * (and low), 2x a full IB range beyond it.
 */
export function tpoIbExtensionLevels(
  ib: NonNullable<TpoProfileResult["ib"]>, step: number, multiple: number,
): { up: number; down: number } {
  const top = ib.high + step;
  const bottom = ib.low;
  const extra = (top - bottom) * (multiple - 1);
  return { up: top + extra, down: bottom - extra };
}

function profileTopBin(result: TpoProfileResult): number | null {
  if (result.runs?.length) return result.runs[result.runs.length - 1].endPrice;
  return result.levels.length ? result.levels[result.levels.length - 1].priceBin : null;
}

function profileBottomBin(result: TpoProfileResult): number | null {
  if (result.runs?.length) return result.runs[0].startPrice;
  return result.levels.length ? result.levels[0].priceBin : null;
}

function visibleBand(yA: number, yB: number, plotTop: number, plotBottom: number): [number, number] | null {
  const top = Math.max(plotTop, Math.min(yA, yB));
  const bottom = Math.min(plotBottom, Math.max(yA, yB));
  return bottom > top ? [top, bottom] : null;
}

function hLine(
  ctx: CanvasRenderingContext2D, y: number, left: number, right: number, dashed: boolean,
  plotTop: number, plotBottom: number,
): void {
  if (!(y >= plotTop && y <= plotBottom) || right <= left) return;
  const yPx = Math.round(y) - 0.5;
  if (!dashed) {
    ctx.fillRect(left, yPx, right - left, 1);
    return;
  }
  for (let x = left; x < right; x += DASH_PERIOD) {
    ctx.fillRect(x, yPx, Math.min(DASH_ON, right - x), 1);
  }
}

export type TpoMarkerPainter = typeof paintTpoMarkers;

export function paintTpoMarkers(
  ctx: CanvasRenderingContext2D,
  view: View,
  result: TpoProfileResult,
  step: number,
  markers: Required<TpoMarkerSettings>,
  left: number,
  right: number,
  plotTop: number,
  plotBottom: number,
): void {
  if (!(right > left) || !(step > 0)) return;
  ctx.save();
  ctx.globalAlpha = 1;

  if (markers.singlePrints && result.singlePrints?.length) {
    for (const run of result.singlePrints) {
      const band = visibleBand(view.yOfPrice(run.endPrice + step), view.yOfPrice(run.startPrice), plotTop, plotBottom);
      if (!band) continue;
      const [top, bottom] = band;
      ctx.fillStyle = TPO_MARKER_COLORS.singlePrintFill;
      ctx.fillRect(left, top, right - left, bottom - top);
      ctx.fillStyle = TPO_MARKER_COLORS.singlePrintEdge;
      ctx.fillRect(left, top, Math.min(SINGLE_PRINT_EDGE_WIDTH, right - left), bottom - top);
    }
  }

  if (markers.poorHighLow && (result.poorHigh || result.poorLow)) {
    const markWidth = Math.min(POOR_MARK_MAX_WIDTH, right - left);
    ctx.fillStyle = TPO_MARKER_COLORS.poor;
    const topBin = result.poorHigh ? profileTopBin(result) : null;
    if (topBin !== null) {
      const y = view.yOfPrice(topBin + step);
      if (y >= plotTop && y <= plotBottom) ctx.fillRect(left, y - POOR_MARK_HEIGHT, markWidth, POOR_MARK_HEIGHT);
    }
    const bottomBin = result.poorLow ? profileBottomBin(result) : null;
    if (bottomBin !== null) {
      const y = view.yOfPrice(bottomBin);
      if (y >= plotTop && y <= plotBottom) ctx.fillRect(left, y, markWidth, POOR_MARK_HEIGHT);
    }
  }

  const ib = result.ib;
  if (ib && (markers.initialBalance || markers.ibExtension15x || markers.ibExtension2x)) {
    if (markers.initialBalance) {
      ctx.fillStyle = TPO_MARKER_COLORS.initialBalance;
      const yHigh = view.yOfPrice(ib.high + step);
      const yLow = view.yOfPrice(ib.low);
      const band = visibleBand(yHigh, yLow, plotTop, plotBottom);
      if (band) ctx.fillRect(left, band[0], Math.min(IB_BAR_WIDTH, right - left), band[1] - band[0]);
      hLine(ctx, yHigh, left, right, false, plotTop, plotBottom);
      hLine(ctx, yLow, left, right, false, plotTop, plotBottom);
    }
    for (const [enabled, multiple, color] of [
      [markers.ibExtension15x, 1.5, TPO_MARKER_COLORS.ibExtension15x],
      [markers.ibExtension2x, 2, TPO_MARKER_COLORS.ibExtension2x],
    ] as const) {
      if (!enabled) continue;
      const { up, down } = tpoIbExtensionLevels(ib, step, multiple);
      ctx.fillStyle = color;
      hLine(ctx, view.yOfPrice(up), left, right, true, plotTop, plotBottom);
      hLine(ctx, view.yOfPrice(down), left, right, true, plotTop, plotBottom);
    }
  }

  ctx.restore();
}
