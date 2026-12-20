import type { View } from "../engine/view.js";
import type { FootprintSeries } from "../model/footprint.js";
import { TickMarkWeight, TimeScaleModel } from "../model/timeScale.js";
import { alignLabelCenter, axisLayoutForChartView } from "../model/axisLayout.js";
import { tzDateTimeHud, tzDateTimeSeconds, tzDay, tzHM, tzMonth, tzYear } from "../tzFormat.js";
import { barOpenTime } from "../tradeBars/barType.js";
import type { Crosshair } from "./overlay.js";
import { uiColor, axisMajorLabelColor, axisLabelBorderColor, axisMajorTickColor, timeAxisCrosshairLabelBg } from "../ui/seriesPalette.js";

/** The strip is designed for 22px; a taller one (compact density) moves its labels down to stay centered. */
const DESIGNED_AXIS_HEIGHT = 22;
function labelInset(axis: { height: number }): number {
  return axis.height > DESIGNED_AXIS_HEIGHT + 2 ? Math.round((axis.height - DESIGNED_AXIS_HEIGHT) / 2) : 0;
}

const TIME_AXIS_LABEL_WIDTH_CACHE_MAX = 512;
const timeAxisLabelWidthCacheByCtx = new WeakMap<CanvasRenderingContext2D, Map<string, number>>();

function measureTimeAxisLabelWidth(ctx: CanvasRenderingContext2D, font: string, label: string): number {
  let cache = timeAxisLabelWidthCacheByCtx.get(ctx);
  if (!cache) {
    cache = new Map();
    timeAxisLabelWidthCacheByCtx.set(ctx, cache);
  }
  const key = `${font}|${label}`;
  let width = cache.get(key);
  if (width === undefined) {
    width = ctx.measureText(label).width;
    if (cache.size >= TIME_AXIS_LABEL_WIDTH_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, width);
  }
  return width;
}

export interface TimeMarker {
  time: number;
  text: string;
  color: string;
  priority: number;
}

export function drawTimeAxis(
  ctx: CanvasRenderingContext2D,
  view: View,
  series: FootprintSeries,
  crosshair?: Crosshair,
  timeMarkers: readonly TimeMarker[] = []
): void {
  const layout = axisLayoutForChartView(view);
  const axis = layout.timeAxisRect;
  const corner = layout.cornerRect;
  const axisY = axis.top;
  ctx.fillStyle = uiColor.bgApp;
  ctx.fillRect(axis.left, axis.top, axis.width, axis.height);
  ctx.fillRect(corner.left, corner.top, corner.width, corner.height);
  ctx.strokeStyle = uiColor.separator;
  ctx.beginPath();
  ctx.moveTo(axis.left, axisY + 0.5);
  ctx.lineTo(axis.left + axis.width, axisY + 0.5);
  ctx.moveTo(corner.left + 0.5, corner.top);
  ctx.lineTo(corner.left + 0.5, corner.top + corner.height);
  ctx.stroke();

  if (series.length === 0 || axis.width <= 0 || axis.height <= 0) return;

  const timeScale = TimeScaleModel.fromSeries(series);
  const marks = timeScale.marks(view, { formatLabel: formatTimeAxisTick });
  const tickH = 3;
  const inset = labelInset(axis);

  ctx.save();
  ctx.beginPath();
  ctx.rect(axis.left, axis.top, axis.width, axis.height);
  ctx.clip();
  const tickFont = `${view.timeScaleOptions.tickMarkFontSize}px ui-monospace, monospace`;
  ctx.font = tickFont;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";

  const minorTickXs: number[] = [];
  const majorTickXs: number[] = [];
  for (const mark of marks) {
    const x = mark.coord;
    const labelW = measureTimeAxisLabelWidth(ctx, tickFont, mark.label);
    if (x < axis.left - labelW / 2 || x > axis.left + axis.width + labelW / 2) continue;
    const isMajor = mark.weight >= TickMarkWeight.Day;
    const tickX = Math.max(axis.left, Math.min(axis.left + axis.width, x));
    if (isMajor) majorTickXs.push(tickX);
    else minorTickXs.push(tickX);
    ctx.fillStyle = isMajor ? axisMajorLabelColor : uiColor.textSecondary;
    ctx.fillText(mark.label, alignLabelCenter(x, labelW, axis), axisY + inset + tickH + 2);
  }
  if (minorTickXs.length > 0) {
    ctx.strokeStyle = uiColor.separator;
    ctx.beginPath();
    for (const tickX of minorTickXs) {
      ctx.moveTo(tickX, axisY);
      ctx.lineTo(tickX, axisY + tickH);
    }
    ctx.stroke();
  }
  if (majorTickXs.length > 0) {
    ctx.strokeStyle = axisMajorTickColor;
    ctx.beginPath();
    for (const tickX of majorTickXs) {
      ctx.moveTo(tickX, axisY);
      ctx.lineTo(tickX, axisY + tickH + 1);
    }
    ctx.stroke();
  }

  drawTimeMarkers(ctx, view, series, axis, timeMarkers);

  if (crosshair?.visible) drawCrosshairTimeLabel(ctx, view, series, crosshair);
  ctx.restore();
}

/** Draw only the high-frequency crosshair label over an already-painted time axis. */
export function drawCrosshairTimeLabel(
  ctx: CanvasRenderingContext2D,
  view: View,
  series: FootprintSeries,
  crosshair: Crosshair,
): void {
  if (!crosshair.visible || series.length === 0) return;
  const layout = axisLayoutForChartView(view);
  const axis = layout.timeAxisRect;
  if (axis.width <= 0 || axis.height <= 0) return;
  const hovIdx = Math.floor(view.indexOfX(crosshair.x));
  const hx = view.xOfIndex(hovIdx) + view.colWidth / 2;
  const timeLabel = crosshairTimeLabel(series, hovIdx);
  if (!timeLabel || hx < axis.left || hx > axis.left + axis.width) return;

  ctx.save();
  const font = `${view.timeScaleOptions.tickMarkFontSize}px ui-monospace, monospace`;
  ctx.font = font;
  const labelW = measureTimeAxisLabelWidth(ctx, font, timeLabel) + 10;
  const labelX = alignLabelCenter(hx, labelW, axis);
  const labelY = axis.top + 1 + labelInset(axis);
  const boxLeft = labelX - labelW / 2;
  ctx.fillStyle = timeAxisCrosshairLabelBg;
  if (typeof ctx.roundRect === "function" && typeof ctx.fill === "function") {
    ctx.beginPath();
    ctx.roundRect(boxLeft, labelY, labelW, 16, 3.5);
    ctx.fill();
    ctx.strokeStyle = axisLabelBorderColor;
    ctx.beginPath();
    ctx.roundRect(boxLeft + 0.5, labelY + 0.5, Math.max(0, labelW - 1), 15, 3);
    ctx.stroke();
  } else {
    ctx.fillRect(boxLeft, labelY, labelW, 16);
    ctx.strokeStyle = axisLabelBorderColor;
    ctx.strokeRect(boxLeft + 0.5, labelY + 0.5, labelW - 1, 15);
  }
  ctx.fillStyle = uiColor.textHeading;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.fillText(timeLabel, labelX, labelY + 3);
  ctx.restore();
}

/**
 * The crosshair's time: the bucket time on time bars; on tick, volume and range bars
 * (CE #533) the hovered bar's open time to the second, and nothing past the bars.
 */
export function crosshairTimeLabel(series: FootprintSeries, index: number): string | null {
  if (series.tradeBarType !== null) {
    const bar = series.at(index);
    return bar ? tzDateTimeSeconds(barOpenTime(bar)) : null;
  }
  const time = TimeScaleModel.fromSeries(series).timeAtIndex(index);
  return time !== null && Number.isFinite(time) ? tzDateTimeHud(time, series.config.intervalMs) : null;
}

function drawTimeMarkers(
  ctx: CanvasRenderingContext2D,
  view: View,
  series: FootprintSeries,
  axis: { left: number; top: number; width: number; height: number },
  markers: readonly TimeMarker[],
): void {
  if (!markers.length) return;
  const intervalMs = series.config.intervalMs;
  const axisY = axis.top;
  const inset = labelInset(axis);
  const sorted: TimeMarker[] = [];
  for (let i = 0; i < markers.length; i++) {
    const marker = markers[i];
    if (Number.isFinite(marker.time)) sorted.push(marker);
  }
  if (!sorted.length) return;
  if (sorted.length > 1) {
    sorted.sort((a, b) => b.priority - a.priority);
  }
  const placed: Array<{ left: number; right: number }> = [];
  ctx.save();
  const font = `${view.timeScaleOptions.tickMarkFontSize}px ui-monospace, monospace`;
  ctx.font = font;
  ctx.textBaseline = "top";
  ctx.textAlign = "center";
  for (const marker of sorted) {
    const index = series.indexOfTime(marker.time);
    const x = view.xOfIndex(index) + view.colWidth / 2;
    if (x < axis.left || x > axis.left + axis.width) continue;
    const timeText = formatTimeAxisTick(marker.time, TickMarkWeight.Minute1, intervalMs);
    const label = marker.text ? `${timeText}` : timeText;
    const boxW = Math.min(120, Math.max(34, measureTimeAxisLabelWidth(ctx, font, label) + 10));
    const labelX = alignLabelCenter(x, boxW, axis);
    const left = labelX - boxW / 2;
    const right = labelX + boxW / 2;
    if (placed.some((item) => left <= item.right + 2 && right >= item.left - 2)) continue;
    placed.push({ left, right });
    ctx.strokeStyle = marker.color;
    ctx.beginPath();
    ctx.moveTo(x, axisY);
    ctx.lineTo(x, axisY + 6);
    ctx.stroke();
    ctx.fillStyle = marker.color;
    if (typeof ctx.roundRect === "function" && typeof ctx.fill === "function") {
      ctx.beginPath();
      ctx.roundRect(left, axisY + 1 + inset, boxW, 16, 3.5);
      ctx.fill();
    } else {
      ctx.fillRect(left, axisY + 1 + inset, boxW, 16);
    }
    ctx.fillStyle = uiColor.bgApp;
    ctx.fillText(label, labelX, axisY + 4 + inset);
  }
  ctx.restore();
}

/** Format a time-scale tick in the active chart timezone. */
function formatTimeAxisTick(time: number, weight: TickMarkWeight, intervalMs: number): string {
  if (weight >= TickMarkWeight.Year) return tzYear(time);
  if (weight >= TickMarkWeight.Month) return tzMonth(time);
  if (weight >= TickMarkWeight.Day || intervalMs >= 24 * 60 * 60_000) return tzDay(time);
  return tzHM(time);
}
