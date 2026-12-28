/**
 * Geometry, rendering and hit testing for the drawing tools added in #539:
 * polyline, fibonacci time zones, fibonacci channel and bars pattern. The
 * chart-pattern tools live in patternTools and load with this module.
 *
 * Loaded on first use through extendedDrawingToolsLoader so a chart that never
 * draws one of these tools does not pay for this code. The pure geometry
 * helpers are exported for tests.
 */
import type { View } from "../../core/engine/view.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import type { BarsPatternScale, Drawing, DrawingContext } from "../../core/drawingTypes.js";
import { uiColor } from "../../core/ui/seriesPalette.js";
import {
  channelOffset,
  clamp01,
  drawLine,
  drawObjectName,
  fibonacciLevelTitle,
  isPatternTool,
  normalizeBarsPatternScale,
  pointInConvexQuad,
  screenPoint,
  segmentDistance,
  trendRenderLine,
  visibleFibonacciLevels,
} from "./drawingPrimitives.js";
import { patternHitTest, renderPattern } from "./patternTools.js";

export * from "./patternTools.js";
export * from "./patternOrderflow.js";

type ScreenPoint = { x: number; y: number };
type ScreenLine = { a: ScreenPoint; b: ScreenPoint };

/** Fibonacci numbers used as time-zone multipliers (zone 0 is the first anchor itself). */
export const FIBONACCI_TIME_ZONE_STEPS: readonly number[] = [0, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233, 377, 610, 987];

/** Most source bars one bars pattern copies; a wider range keeps its first bars. */
export const BARS_PATTERN_MAX_BARS = 500;

/**
 * Bar indexes of the fibonacci time zones that start at `startIndex` with one zone unit of
 * `unit` bars. A zero unit gives only the start line. Lines past `maxIndex` are dropped.
 */
export function fibonacciTimeZoneIndexes(startIndex: number, unit: number, maxIndex = Number.POSITIVE_INFINITY): number[] {
  if (!Number.isFinite(startIndex) || !Number.isFinite(unit)) return [];
  if (unit === 0) return [startIndex];
  const indexes: number[] = [];
  for (const step of FIBONACCI_TIME_ZONE_STEPS) {
    const index = startIndex + step * unit;
    if (unit > 0 ? index > maxIndex : index < -maxIndex) break;
    if (indexes[indexes.length - 1] !== index) indexes.push(index);
  }
  return indexes;
}

/** One line of a fibonacci channel per visible level: the base line moved by `level` times the channel offset. */
export function fibonacciChannelLines(
  levels: readonly number[],
  base: ScreenLine,
  offset: ScreenPoint,
): { level: number; line: ScreenLine }[] {
  return levels.map((level) => ({
    level,
    line: {
      a: { x: base.a.x + offset.x * level, y: base.a.y + offset.y * level },
      b: { x: base.b.x + offset.x * level, y: base.b.y + offset.y * level },
    },
  }));
}

export interface BarsPatternSourceBar {
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
}

/**
 * Move copied bars so the first bar opens at `anchorPrice`. `percent` keeps each move's size
 * relative to price (multiplies), `absolute` keeps its size in price units (adds). A first open
 * of zero or below falls back to `absolute`, since a ratio from it means nothing.
 */
export function barsPatternProjection(
  bars: readonly BarsPatternSourceBar[],
  anchorPrice: number,
  scale: BarsPatternScale | undefined,
): BarsPatternSourceBar[] {
  if (!bars.length || !Number.isFinite(anchorPrice)) return [];
  const firstOpen = bars[0].open;
  if (normalizeBarsPatternScale(scale) === "percent" && firstOpen > 0) {
    const factor = anchorPrice / firstOpen;
    return bars.map((bar) => ({ open: bar.open * factor, high: bar.high * factor, low: bar.low * factor, close: bar.close * factor }));
  }
  const shift = anchorPrice - firstOpen;
  return bars.map((bar) => ({ open: bar.open + shift, high: bar.high + shift, low: bar.low + shift, close: bar.close + shift }));
}

function polylineScreenPoints(drawing: Drawing, view: View, time: DrawingContext): ScreenPoint[] {
  return drawing.points.map((point) => screenPoint(point, view, time));
}

function timeZoneScreenXs(drawing: Drawing, view: View, time: DrawingContext): number[] {
  const start = time.indexForTime(drawing.points[0].time);
  const end = time.indexForTime(drawing.points[1].time);
  const unit = end - start;
  const right = view.area.left + view.area.width;
  const maxIndex = unit >= 0 ? view.indexOfX(right) + 1 : Number.POSITIVE_INFINITY;
  return fibonacciTimeZoneIndexes(start, unit, maxIndex)
    .map((index) => view.xOfIndex(index) + view.colWidth / 2)
    .filter((x) => Number.isFinite(x) && x >= view.area.left - 1 && x <= right + 1);
}

function fibonacciChannelGeometry(drawing: Drawing, view: View, time: DrawingContext): { level: number; line: ScreenLine }[] {
  const a = screenPoint(drawing.points[0], view, time);
  const b = screenPoint(drawing.points[1], view, time);
  const c = drawing.points[2] ? screenPoint(drawing.points[2], view, time) : b;
  const base = trendRenderLine(drawing, a, b, view);
  const levels = visibleFibonacciLevels(drawing).map((level) => level.value);
  return fibonacciChannelLines(levels, base, channelOffset(a, b, c));
}

function barsPatternSourceRange(
  drawing: Drawing,
  series: FootprintSeries,
  asOfTime: number | undefined,
): { first: number; last: number } | null {
  if (!series.length) return null;
  const from = Math.min(drawing.points[0].time, drawing.points[1].time);
  const rawTo = Math.max(drawing.points[0].time, drawing.points[1].time);
  if (asOfTime !== undefined && from > asOfTime) return null;
  const to = asOfTime === undefined ? rawTo : Math.min(rawTo, asOfTime);
  const first = Math.max(0, Math.round(series.indexOfTime(from)));
  let last = Math.min(series.length - 1, Math.round(series.indexOfTime(to)), first + BARS_PATTERN_MAX_BARS - 1);
  if (asOfTime !== undefined) {
    while (last >= first) {
      const bar = series.at(last);
      if (!bar || bar.startTime <= asOfTime) break;
      last--;
    }
  }
  if (!Number.isFinite(first) || !Number.isFinite(last) || last < first) return null;
  return { first, last };
}

/** Draws the parts of an extended tool that need only its anchors. */
export function renderExtendedDrawing(
  ctx: CanvasRenderingContext2D,
  drawing: Drawing,
  view: View,
  time: DrawingContext,
  displayName: string,
): void {
  if (drawing.points.length < 2) return;
  if (isPatternTool(drawing.type)) {
    renderPattern(ctx, drawing, view, time, displayName);
    return;
  }
  if (drawing.type === "polyline") {
    const points = polylineScreenPoints(drawing, view, time);
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let index = 1; index < points.length; index++) ctx.lineTo(points[index].x, points[index].y);
    ctx.stroke();
    const last = points[points.length - 1];
    if (drawing.showLabel !== false) drawObjectName(ctx, displayName, drawing.color, last.x, last.y);
    return;
  }
  if (drawing.type === "fibonacci-time-zones") {
    const top = view.area.top;
    const bottom = view.area.top + view.area.height;
    const xs = timeZoneScreenXs(drawing, view, time);
    for (const x of xs) drawLine(ctx, x, top, x, bottom);
    if (drawing.showLabel !== false && xs.length) drawObjectName(ctx, displayName, drawing.color, xs[0], top + 14);
    return;
  }
  if (drawing.type === "fibonacci-channel") {
    const lines = fibonacciChannelGeometry(drawing, view, time);
    if (!lines.length) return;
    const ordered = [...lines].sort((left, right) => left.level - right.level);
    const lowest = ordered[0].line;
    const highest = ordered[ordered.length - 1].line;
    ctx.save();
    ctx.globalAlpha = clamp01(drawing.fillOpacity ?? 0.06);
    ctx.beginPath();
    ctx.moveTo(lowest.a.x, lowest.a.y);
    ctx.lineTo(lowest.b.x, lowest.b.y);
    ctx.lineTo(highest.b.x, highest.b.y);
    ctx.lineTo(highest.a.x, highest.a.y);
    if (typeof ctx.closePath === "function") ctx.closePath();
    ctx.fill();
    ctx.restore();
    const levels = visibleFibonacciLevels(drawing);
    for (const { level, line } of lines) {
      drawLine(ctx, line.a.x, line.a.y, line.b.x, line.b.y);
      const source = levels.find((item) => item.value === level);
      if (drawing.showLabel !== false && source) {
        ctx.save();
        ctx.fillStyle = source.color ?? drawing.color;
        ctx.font = "10px ui-monospace, monospace";
        ctx.fillText(fibonacciLevelTitle(source), line.a.x + 4, line.a.y - 4);
        ctx.restore();
      }
    }
    if (drawing.showLabel !== false) drawObjectName(ctx, displayName, drawing.color, highest.b.x, highest.b.y);
    return;
  }
  if (drawing.type === "bars-pattern") {
    const a = screenPoint(drawing.points[0], view, time);
    const b = screenPoint(drawing.points[1], view, time);
    drawLine(ctx, a.x, a.y, b.x, b.y);
    for (const point of [a, b]) drawLine(ctx, point.x, point.y - 5, point.x, point.y + 5);
    if (drawing.points[2]) {
      const c = screenPoint(drawing.points[2], view, time);
      ctx.save();
      ctx.setLineDash?.([2, 3]);
      drawLine(ctx, Math.max(a.x, b.x), a.y, c.x, c.y);
      ctx.restore();
      if (drawing.showLabel !== false) drawObjectName(ctx, displayName, drawing.color, c.x, c.y);
    }
  }
}

/** Draws the copied candles of a bars pattern. Needs the series, so it runs in the analysis pass. */
export function renderBarsPatternGhosts(
  ctx: CanvasRenderingContext2D,
  drawing: Drawing,
  view: View,
  series: FootprintSeries,
  time: DrawingContext,
): void {
  if (drawing.type !== "bars-pattern" || drawing.points.length < 3) return;
  const range = barsPatternSourceRange(drawing, series, time.asOfTime);
  if (!range) return;
  const source: BarsPatternSourceBar[] = [];
  for (let index = range.first; index <= range.last; index++) {
    const bar = series.at(index);
    if (!bar) continue;
    if (time.asOfTime !== undefined && bar.startTime > time.asOfTime) break;
    source.push(bar);
  }
  const projected = barsPatternProjection(source, drawing.points[2].price, drawing.barsPatternScale);
  if (!projected.length) return;
  const startIndex = time.indexForTime(drawing.points[2].time);
  const half = Math.max(0.5, view.colWidth * 0.35);
  const left = view.area.left;
  const right = view.area.left + view.area.width;
  ctx.save();
  ctx.setLineDash?.([]);
  ctx.lineWidth = 1;
  const alpha = clamp01(drawing.fillOpacity ?? 0.35);
  for (let offset = 0; offset < projected.length; offset++) {
    const x = view.xOfIndex(startIndex + offset) + view.colWidth / 2;
    if (x < left - view.colWidth || x > right + view.colWidth) continue;
    const bar = projected[offset];
    const up = bar.close >= bar.open;
    const color = up ? uiColor.buy : uiColor.sell;
    const yOpen = view.yOfPrice(bar.open);
    const yClose = view.yOfPrice(bar.close);
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    drawLine(ctx, x, view.yOfPrice(bar.high), x, view.yOfPrice(bar.low));
    const top = Math.min(yOpen, yClose);
    const height = Math.max(1, Math.abs(yClose - yOpen));
    if (view.colWidth >= 3) ctx.fillRect(x - half, top, half * 2, height);
  }
  ctx.restore();
}

/** True when the screen point is on the drawing, within `tolerance` pixels. */
export function extendedDrawingHitTest(
  drawing: Drawing,
  p: ScreenPoint,
  view: View,
  time: DrawingContext,
  tolerance: number,
): boolean {
  if (drawing.points.length < 2) return false;
  if (isPatternTool(drawing.type)) return patternHitTest(drawing, p, view, time, tolerance);
  if (drawing.type === "polyline") {
    const points = polylineScreenPoints(drawing, view, time);
    for (let index = 1; index < points.length; index++) {
      if (segmentDistance(p, points[index - 1], points[index]) <= tolerance) return true;
    }
    return false;
  }
  if (drawing.type === "fibonacci-time-zones") {
    return timeZoneScreenXs(drawing, view, time).some((x) => Math.abs(p.x - x) <= tolerance);
  }
  if (drawing.type === "fibonacci-channel") {
    const lines = fibonacciChannelGeometry(drawing, view, time);
    if (lines.some(({ line }) => segmentDistance(p, line.a, line.b) <= tolerance)) return true;
    if (lines.length < 2) return false;
    const ordered = [...lines].sort((left, right) => left.level - right.level);
    const lowest = ordered[0].line;
    const highest = ordered[ordered.length - 1].line;
    return pointInConvexQuad(p, [lowest.a, lowest.b, highest.b, highest.a]);
  }
  if (drawing.type === "bars-pattern") {
    const a = screenPoint(drawing.points[0], view, time);
    const b = screenPoint(drawing.points[1], view, time);
    if (segmentDistance(p, a, b) <= tolerance) return true;
    if (!drawing.points[2]) return false;
    const c = screenPoint(drawing.points[2], view, time);
    return segmentDistance(p, { x: Math.max(a.x, b.x), y: a.y }, c) <= tolerance;
  }
  return false;
}
