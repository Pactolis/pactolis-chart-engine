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
import { drawingLabelPillBg, uiColor } from "../../core/ui/seriesPalette.js";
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

/** Default ratios for 3-point Trend-Based Fib Time (`t(C) + ratio * (t(B) - t(A))`). */
export const DEFAULT_TREND_FIB_TIME_RATIOS: readonly number[] = [0.382, 0.5, 0.618, 1.0, 1.272, 1.618, 2.618];

/** Hard cap on visible cycle lines so extreme zoom-out cannot stall rendering. */
export const CYCLE_LINES_MAX_VISIBLE = 200;

/** Cycle lines with interval shorter than this many bars are excluded from time cluster overlap detection. */
export const TIME_CLUSTER_MIN_CYCLE_BARS = 10;

export interface TrendFibTimeProjection {
  readonly ratio: number;
  readonly time: number;
  readonly utcLabel: string;
}

export interface TimeCluster {
  /** Representative UTC timestamp (average of clustered lines). */
  readonly time: number;
  readonly drawingIds: readonly string[];
  readonly lines: readonly { readonly drawingId: string; readonly time: number; readonly label: string }[];
}

export function formatUtcTimeLabel(timestampMs: number): string {
  const d = new Date(timestampMs);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

function configuredTrendFibRatios(drawing: Pick<Drawing, "fibLevels">, override?: readonly number[]): readonly number[] {
  if (override && override.length > 0) return override.filter((v) => Number.isFinite(v) && v >= 0);
  if (Array.isArray(drawing.fibLevels) && drawing.fibLevels.length > 0) {
    const visible = drawing.fibLevels.filter((l) => l.visible !== false && Number.isFinite(l.value) && l.value >= 0).map((l) => l.value);
    if (visible.length > 0) return visible;
  }
  return DEFAULT_TREND_FIB_TIME_RATIOS;
}

/** Projects timestamps for a 3-point `trend-fib-time` tool (`t(C) + ratio * (t(B) - t(A))`). */
export function trendFibTimeProjections(
  drawing: Pick<Drawing, "points" | "fibLevels">,
  ratiosOverride?: readonly number[],
): TrendFibTimeProjection[] {
  if (drawing.points.length < 3) return [];
  const tA = drawing.points[0]!.time;
  const tB = drawing.points[1]!.time;
  const tC = drawing.points[2]!.time;
  const dt = tB - tA;
  if (!Number.isFinite(dt) || dt <= 0 || !Number.isFinite(tC)) return [];
  return configuredTrendFibRatios(drawing, ratiosOverride).map((ratio) => {
    const time = Math.round(tC + ratio * dt);
    return { ratio, time, utcLabel: formatUtcTimeLabel(time) };
  });
}

/** Validates anchor monotonicity (`t(B) > t(A)`) for `trend-fib-time`. */
export function validateTrendFibTime(drawing: Pick<Drawing, "points">): { readonly valid: boolean; readonly warnings: readonly string[] } {
  if (drawing.points.length < 2) return { valid: true, warnings: [] };
  if (!(drawing.points[1]!.time > drawing.points[0]!.time)) {
    return { valid: false, warnings: ["time-not-monotonic"] };
  }
  return { valid: true, warnings: [] };
}

/**
 * Generates viewport-bounded timestamps for a 2-point `cycle-lines` tool.
 * Returns empty when `deltaT <= 0`. Caps output at `maxLines` (`CYCLE_LINES_MAX_VISIBLE` by default).
 */
export function cycleLineTimes(
  t1: number,
  t2: number,
  minTime: number,
  maxTime: number,
  maxLines = CYCLE_LINES_MAX_VISIBLE,
): number[] {
  const deltaT = t2 - t1;
  if (!Number.isFinite(deltaT) || deltaT <= 0 || !Number.isFinite(minTime) || !Number.isFinite(maxTime) || maxTime < minTime) {
    return [];
  }
  const limit = Math.max(0, Math.floor(maxLines));
  if (limit === 0) return [];
  const firstStep = Math.max(0, Math.floor((minTime - t1) / deltaT));
  const out: number[] = [];
  for (let step = firstStep; out.length < limit; step++) {
    const t = t1 + step * deltaT;
    if (t > maxTime) break;
    if (t >= minTime) out.push(t);
  }
  return out;
}

export interface TimeClusterOptions {
  readonly intervalMs: number;
  /** Default: strictly `< 1` bar. */
  readonly toleranceBars?: number;
  /** Visible time window for projecting `cycle-lines`. */
  readonly visibleFrom?: number;
  readonly visibleTo?: number;
  /** Highlight defaults OFF. */
  readonly highlightClusters?: boolean;
}

/**
 * Detects time clusters where projected vertical lines from at least TWO DISTINCT drawings
 * land within `< toleranceBars` (default `< 1` bar) of each other.
 * Lines from the same drawing never cluster with each other, and `cycle-lines` with interval
 * `< 10` bars are excluded.
 */
export function detectTimeClusters(
  drawings: readonly Drawing[],
  options: TimeClusterOptions,
): TimeCluster[] {
  const { intervalMs } = options;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return [];
  const maxGapMs = (options.toleranceBars ?? 1) * intervalMs;
  const minCycleMs = TIME_CLUSTER_MIN_CYCLE_BARS * intervalMs;

  const lines: Array<{ drawingId: string; time: number; label: string }> = [];
  for (const d of drawings) {
    if (!d.visible) continue;
    if (d.type === "trend-fib-time" && d.points.length >= 3) {
      for (const proj of trendFibTimeProjections(d)) {
        lines.push({ drawingId: d.id, time: proj.time, label: `${proj.ratio}` });
      }
    } else if (d.type === "fibonacci-time-zones" && d.points.length >= 2) {
      const t0 = d.points[0]!.time;
      const unit = d.points[1]!.time - t0;
      if (Number.isFinite(t0) && Number.isFinite(unit) && unit !== 0) {
        const cap = options.visibleTo ?? (t0 + Math.abs(unit) * 89);
        for (const step of FIBONACCI_TIME_ZONE_STEPS) {
          const t = t0 + step * unit;
          if (unit > 0 && t > cap) break;
          if (unit < 0 && options.visibleFrom !== undefined && t < options.visibleFrom) break;
          lines.push({ drawingId: d.id, time: t, label: `${step}` });
        }
      }
    } else if (d.type === "cycle-lines" && d.points.length >= 2) {
      const t1 = d.points[0]!.time;
      const t2 = d.points[1]!.time;
      const deltaT = t2 - t1;
      if (deltaT < minCycleMs) continue;
      const from = options.visibleFrom ?? t1;
      const to = options.visibleTo ?? (t1 + deltaT * 20);
      for (const t of cycleLineTimes(t1, t2, from, to)) {
        lines.push({ drawingId: d.id, time: t, label: "C" });
      }
    }
  }

  lines.sort((a, b) => a.time - b.time);
  const clusters: TimeCluster[] = [];
  let i = 0;
  while (i < lines.length) {
    const group = [lines[i]!];
    const distinctIds = new Set([lines[i]!.drawingId]);
    let j = i + 1;
    while (j < lines.length && lines[j]!.time - group[0]!.time < maxGapMs) {
      group.push(lines[j]!);
      distinctIds.add(lines[j]!.drawingId);
      j++;
    }
    if (distinctIds.size >= 2) {
      const avgTime = Math.round(group.reduce((s, item) => s + item.time, 0) / group.length);
      clusters.push({
        time: avgTime,
        drawingIds: [...distinctIds],
        lines: group,
      });
    }
    i = distinctIds.size >= 2 ? j : i + 1;
  }
  return clusters;
}

/** Draws opt-in vertical highlight bands and count pills where >= 2 distinct time tools converge. */
export function renderTimeClusters(
  ctx: CanvasRenderingContext2D,
  drawings: readonly Drawing[],
  view: View,
  time: DrawingContext,
  intervalMs: number,
): void {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0 || drawings.length < 2) return;
  const areaLeft = view.area.left;
  const areaTop = view.area.top;
  const areaRight = areaLeft + view.area.width;
  const areaHeight = view.area.height;
  const rawFrom = time.timeForIndex(Math.floor(view.indexOfX(areaLeft)));
  const rawTo = time.timeForIndex(Math.ceil(view.indexOfX(areaRight)));
  const visibleFrom = Number.isFinite(rawFrom) && Number.isFinite(rawTo)
    ? Math.min(rawFrom, rawTo)
    : (Number.isFinite(rawFrom) ? rawFrom : undefined);
  const visibleTo = Number.isFinite(rawFrom) && Number.isFinite(rawTo)
    ? Math.max(rawFrom, rawTo)
    : (Number.isFinite(rawTo) ? rawTo : undefined);

  const clusters = detectTimeClusters(drawings, {
    intervalMs,
    visibleFrom,
    visibleTo,
    highlightClusters: true,
  });
  if (!clusters.length) return;

  const bandWidth = Math.max(4, Math.min(24, view.colWidth));
  const pillH = 14;
  ctx.save();
  ctx.setLineDash?.([]);
  ctx.font = "10px ui-monospace, monospace";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const cluster of clusters) {
    const x = view.xOfIndex(time.indexForTime(cluster.time)) + view.colWidth / 2;
    if (!Number.isFinite(x) || x + bandWidth / 2 < areaLeft - 1 || x - bandWidth / 2 > areaRight + 1) continue;
    ctx.globalAlpha = 0.14;
    ctx.fillStyle = uiColor.warn;
    ctx.fillRect(x - bandWidth / 2, areaTop, bandWidth, areaHeight);

    const label = `${cluster.drawingIds.length}x`;
    const pillW = Math.max(16, label.length * 6.1 + 8);
    const minPillLeft = areaLeft + 1;
    const maxPillLeft = Math.max(minPillLeft, areaRight - pillW - 1);
    const pillLeft = Math.max(minPillLeft, Math.min(maxPillLeft, x - pillW / 2));
    const pillTop = areaTop + 2;
    ctx.globalAlpha = 1;
    ctx.fillStyle = drawingLabelPillBg;
    ctx.fillRect(pillLeft, pillTop, pillW, pillH);
    ctx.strokeStyle = uiColor.warn;
    ctx.lineWidth = 1;
    ctx.strokeRect(pillLeft, pillTop, pillW, pillH);
    ctx.fillStyle = uiColor.warn;
    ctx.fillText(label, pillLeft + pillW / 2, pillTop + pillH / 2);
  }
  ctx.restore();
}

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

function timeZoneScreenItems(drawing: Drawing, view: View, time: DrawingContext): { step: number; x: number }[] {
  const start = time.indexForTime(drawing.points[0].time);
  const end = time.indexForTime(drawing.points[1].time);
  const unit = end - start;
  const right = view.area.left + view.area.width;
  const maxIndex = unit >= 0 ? view.indexOfX(right) + 1 : Number.POSITIVE_INFINITY;
  const indexes = fibonacciTimeZoneIndexes(start, unit, maxIndex);
  const items: { step: number; x: number }[] = [];
  for (let i = 0; i < indexes.length; i++) {
    const x = view.xOfIndex(indexes[i]!) + view.colWidth / 2;
    if (Number.isFinite(x) && x >= view.area.left - 1 && x <= right + 1) {
      items.push({ step: FIBONACCI_TIME_ZONE_STEPS[i] ?? i, x });
    }
  }
  return items;
}

function trendFibTimeScreenItems(drawing: Drawing, view: View, time: DrawingContext): (TrendFibTimeProjection & { x: number })[] {
  const right = view.area.left + view.area.width;
  return trendFibTimeProjections(drawing)
    .map((proj) => ({ ...proj, x: view.xOfIndex(time.indexForTime(proj.time)) + view.colWidth / 2 }))
    .filter((item) => Number.isFinite(item.x) && item.x >= view.area.left - 1 && item.x <= right + 1);
}

function cycleLineScreenXs(drawing: Drawing, view: View, time: DrawingContext): number[] {
  const t1 = drawing.points[0].time;
  const t2 = drawing.points[1].time;
  if (!(t2 > t1)) return [];
  const right = view.area.left + view.area.width;
  const minTime = time.timeForIndex(Math.floor(view.indexOfX(view.area.left)));
  const maxTime = time.timeForIndex(Math.ceil(view.indexOfX(right)));
  return cycleLineTimes(t1, t2, minTime, maxTime)
    .map((t) => view.xOfIndex(time.indexForTime(t)) + view.colWidth / 2)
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
    const items = timeZoneScreenItems(drawing, view, time);
    for (const item of items) {
      drawLine(ctx, item.x, top, item.x, bottom);
      if (drawing.showRatios === true) {
        ctx.save();
        ctx.font = "10px ui-monospace, monospace";
        ctx.fillStyle = drawing.color;
        ctx.fillText(String(item.step), item.x + 3, top + 26);
        ctx.restore();
      }
    }
    if (drawing.showLabel !== false && items.length) drawObjectName(ctx, displayName, drawing.color, items[0]!.x, top + 14);
    return;
  }
  if (drawing.type === "trend-fib-time") {
    const top = view.area.top;
    const bottom = view.area.top + view.area.height;
    const items = trendFibTimeScreenItems(drawing, view, time);
    for (const item of items) {
      drawLine(ctx, item.x, top, item.x, bottom);
      if (drawing.showRatios !== false) {
        ctx.save();
        ctx.font = "10px ui-monospace, monospace";
        ctx.fillStyle = drawing.color;
        ctx.fillText(String(item.ratio), item.x + 3, top + 14);
        ctx.fillText(item.utcLabel, item.x + 3, top + 26);
        ctx.restore();
      }
    }
    if (drawing.showLabel !== false && items.length) drawObjectName(ctx, displayName, drawing.color, items[0]!.x, top + 14);
    return;
  }
  if (drawing.type === "cycle-lines") {
    const top = view.area.top;
    const bottom = view.area.top + view.area.height;
    const xs = cycleLineScreenXs(drawing, view, time);
    ctx.save();
    ctx.setLineDash?.([4, 4]);
    for (const x of xs) drawLine(ctx, x, top, x, bottom);
    ctx.restore();
    if (drawing.showLabel !== false && xs.length) drawObjectName(ctx, displayName, drawing.color, xs[0]!, top + 14);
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
    return timeZoneScreenItems(drawing, view, time).some((item) => Math.abs(p.x - item.x) <= tolerance);
  }
  if (drawing.type === "trend-fib-time") {
    return trendFibTimeScreenItems(drawing, view, time).some((item) => Math.abs(p.x - item.x) <= tolerance);
  }
  if (drawing.type === "cycle-lines") {
    return cycleLineScreenXs(drawing, view, time).some((x) => Math.abs(p.x - x) <= tolerance);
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
