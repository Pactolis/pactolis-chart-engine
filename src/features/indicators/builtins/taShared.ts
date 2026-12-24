import type { FootprintBar } from "../../../core/types.js";
import type { NumberPoint } from "../../../core/analysis/calc/ta.js";
import { openPolylinePen, type PolylinePen } from "../../../core/render/polylinePen.js";
import type {
  IndicatorDefinition,
  IndicatorDrawContext,
  IndicatorPreparedData,
  IndicatorSettings,
  SettingField,
} from "../types.js";
import {
  compactNumber,
  drawHoveredVerticalGuide,
  drawIndicatorAxisTicks,
  drawIndicatorCrosshairValueLabel,
  drawIndicatorLastValueLabel,
  drawIndicatorMessage,
  drawIndicatorReadout,
  indicatorReadoutToText,
  panePlotBounds,
  settingEnabled,
} from "../render/indicatorPaneUi.js";
import { createIndicatorScale, indicatorDisplayRange, indicatorDisplayScaleMode, type IndicatorScaleMode } from "../scale/indicatorScale.js";
import { tzDateTimeHud } from "../../../core/tzFormat.js";
import { uiColor, taSharedLevelLabelColor } from "../../../core/ui/seriesPalette.js";

export interface SeriesPoint {
  index: number;
  time: number;
  value: number | null;
  color?: string;
}

export interface PlotSeries {
  key: string;
  label: string;
  color: string;
  style?: "line" | "histogram" | "area";
  points: SeriesPoint[];
}

export interface MultiSeriesMeta extends Record<string, unknown> {
  startIndex: number;
  endIndex: number;
  series: PlotSeries[];
  scaleMode: IndicatorScaleMode;
  formatter?: (value: number) => string;
  baseline?: number;
  horizontalLevels?: Array<{ value: number; color?: string; label?: string }>;
  axisTicks?: number[];
  fixedRange?: { min: number; max: number };
  readoutSeries?: PlotSeries[];
}

export type MultiSeriesPreparedData = IndicatorPreparedData<SeriesPoint, MultiSeriesMeta> & {
  points: SeriesPoint[];
  range: { min: number; max: number; baseline?: number };
  meta: MultiSeriesMeta;
};

export interface MultiSeriesIndicatorSettings extends IndicatorSettings {
  lineWidth?: number;
  showLastValueLabel?: boolean;
  showReadout?: boolean;
  showAxisTicks?: boolean;
  showPlotLabel?: boolean;
}

export function numericSetting(settings: IndicatorSettings, key: string, fallback: number, min = -Infinity, max = Infinity): number {
  const value = Number(settings[key]);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

export function stringSetting(settings: IndicatorSettings, key: string, fallback: string): string {
  const value = settings[key];
  return typeof value === "string" && value.trim() ? value : fallback;
}

export function boolSetting(settings: IndicatorSettings, key: string, fallback: boolean): boolean {
  const value = settings[key];
  return typeof value === "boolean" ? value : fallback;
}

export function periodsFromText(value: unknown, fallback: readonly number[], maxCount = 3): number[] {
  if (typeof value !== "string") return [...fallback];
  const parsed = value.split(/[,\s]+/)
    .map((item) => Math.floor(Number(item)))
    .filter((item) => Number.isFinite(item) && item > 0);
  const unique = [...new Set(parsed)];
  return unique.length ? unique.slice(0, maxCount) : [...fallback];
}

export function visibleIndexRange(ctx: IndicatorDrawContext<IndicatorSettings>): { start: number; end: number } {
  const [from, to] = ctx.range;
  return {
    start: Math.max(0, Math.floor(from)),
    end: Math.min(ctx.series.length, Math.ceil(to)),
  };
}

export function makeSeriesPoints(values: readonly (number | null)[], bars: readonly FootprintBar[], start: number, end: number): SeriesPoint[] {
  const points: SeriesPoint[] = [];
  for (let i = start; i < end; i++) {
    const bar = bars[i];
    if (!bar) continue;
    const value = values[i];
    points.push({ index: i, time: bar.startTime, value: value === null || !Number.isFinite(value) ? null : value });
  }
  return points;
}

/**
 * Windowed counterpart of `makeNumberPoints`: evaluates `valueAt` only for the visible
 * `[start, end)` bars instead of materialising a full-series array first. Same null /
 * non-finite handling, so output is identical to mapping the whole series then slicing.
 */
export function makeMappedPoints(bars: readonly FootprintBar[], start: number, end: number, valueAt: (bar: FootprintBar, index: number) => number | null): SeriesPoint[] {
  const visible: SeriesPoint[] = [];
  for (let i = start; i < end; i++) {
    const bar = bars[i];
    if (!bar) continue;
    const value = valueAt(bar, i);
    visible.push({ index: i, time: bar.startTime, value: value === null || !Number.isFinite(value) ? null : value });
  }
  return visible;
}

export function makeNumberPoints(points: readonly NumberPoint[], bars: readonly FootprintBar[], start: number, end: number): SeriesPoint[] {
  const visible: SeriesPoint[] = [];
  for (let i = start; i < end; i++) {
    const bar = bars[i];
    if (!bar) continue;
    const value = points[i]?.value;
    visible.push({ index: i, time: bar.startTime, value: value === null || !Number.isFinite(value) ? null : value });
  }
  return visible;
}

export function prepareMultiSeries(
  ctx: IndicatorDrawContext<IndicatorSettings>,
  series: PlotSeries[],
  options: {
    scaleMode?: IndicatorScaleMode;
    formatter?: (value: number) => string;
    baseline?: number;
    horizontalLevels?: Array<{ value: number; color?: string; label?: string }>;
    axisTicks?: number[];
    fixedRange?: { min: number; max: number };
    readoutSeries?: PlotSeries[];
    message?: string;
  } = {},
): MultiSeriesPreparedData {
  const { start, end } = visibleIndexRange(ctx);
  if (!ctx.instance.visible) return emptyPrepared(start, end, "hidden", "gizli", options);
  if (start >= end || !series.some((item) => item.points.some((point) => point.value !== null))) {
    return emptyPrepared(start, end, "no-data", options.message ?? "bu görünümde veri yok", options);
  }

  // The default pane range fits visible values; bounded oscillators can opt into
  // a fixed domain. Baselines otherwise remain references, except histogram zero.
  let min = Infinity;
  let max = -Infinity;
  let histogram = false;
  for (const item of series) {
    if (item.style === "histogram") histogram = true;
    for (const point of item.points) {
      const value = point.value;
      if (value === null || !Number.isFinite(value)) continue;
      if (value < min) min = value;
      if (value > max) max = value;
    }
  }
  if (!(max > min)) {
    min -= 1;
    max += 1;
  }
  if (histogram) {
    min = Math.min(min, 0);
    max = Math.max(max, 0);
  }
  if (options.fixedRange && options.fixedRange.max > options.fixedRange.min) {
    min = options.fixedRange.min;
    max = options.fixedRange.max;
  }
  const primary = series[0]?.points ?? [];
  return {
    status: "ok",
    points: primary,
    range: { min, max, baseline: options.baseline },
    meta: {
      startIndex: start,
      endIndex: end,
      series,
      scaleMode: options.scaleMode ?? "linear",
      formatter: options.formatter,
      baseline: options.baseline,
      horizontalLevels: options.horizontalLevels,
      axisTicks: options.axisTicks,
      fixedRange: options.fixedRange,
      readoutSeries: options.readoutSeries,
    },
  };
}

export function asMultiSeriesData(prepared: IndicatorPreparedData | undefined): MultiSeriesPreparedData {
  if (prepared?.range && prepared.meta && Array.isArray(prepared.meta.series)) return prepared as MultiSeriesPreparedData;
  return emptyPrepared(0, 0, "no-data", prepared?.message ?? prepared?.error ?? "bu görünümde veri yok");
}

function multiSeriesScale(ctx: IndicatorDrawContext<MultiSeriesIndicatorSettings>, data: MultiSeriesPreparedData) {
  const { top, bottom } = panePlotBounds(ctx.rect, 8, 5);
  const displayRange = data.meta.fixedRange
    ? (ctx.settings.paneScaleAuto === false
      ? indicatorDisplayRange(ctx.settings, data.meta.fixedRange.min, data.meta.fixedRange.max)
      : data.meta.fixedRange)
    : indicatorDisplayRange(ctx.settings, data.range.min, data.range.max);
  const scale = createIndicatorScale({
    mode: data.meta.scaleMode,
    min: displayRange.min,
    max: displayRange.max,
    baseline: data.range.baseline,
    formatter: data.meta.formatter ?? compactNumber,
    paddingFraction: 0.08,
    displayMode: indicatorDisplayScaleMode(ctx.settings),
  }, { top, bottom });
  return { top, bottom, scale };
}

export function drawMultiSeries(ctx: IndicatorDrawContext<MultiSeriesIndicatorSettings>, prepared?: IndicatorPreparedData): void {
  const data = asMultiSeriesData(prepared);
  const { ctx: canvas, view, settings } = ctx;
  if (data.status === "hidden") {
    drawIndicatorMessage(ctx, data.message ?? "gizli");
    return;
  }
  if (data.status !== "ok") {
    drawIndicatorMessage(ctx, data.message ?? data.error ?? "bu görünümde veri yok");
    return;
  }

  const { top, bottom, scale } = multiSeriesScale(ctx, data);

  canvas.save();
  for (const level of data.meta.horizontalLevels ?? []) {
    if (!scale.contains(level.value)) continue;
    const y = scale.y(level.value);
    canvas.strokeStyle = level.color ?? uiColor.separatorStrong;
    canvas.setLineDash([4, 4]);
    canvas.beginPath();
    canvas.moveTo(view.area.left, y + 0.5);
    canvas.lineTo(view.area.left + view.area.width, y + 0.5);
    canvas.stroke();
    canvas.setLineDash([]);
    if (level.label) {
      canvas.font = "10px ui-monospace, monospace";
      canvas.fillStyle = level.color ?? taSharedLevelLabelColor;
      canvas.fillText(level.label, view.area.left + 6, y - 3);
    }
  }
  canvas.restore();

  const lineWidth = Math.max(1, settings.lineWidth ?? 1.5);
  canvas.save();
  canvas.lineJoin = "round";
  canvas.lineCap = "round";
  const pen = openPolylinePen(canvas);
  for (const plot of data.meta.series) {
    if (plot.style === "histogram" || plot.style === "area") pen.flush();
    drawSeriesPath(ctx, plot, scale, bottom, lineWidth, pen);
  }
  pen.flush();
  canvas.restore();

  if (settings.showAxisTicks) drawIndicatorAxisTicks(ctx, scale, top, bottom, 3, data.meta.axisTicks);

  const last = lastVisibleValue(data.meta.series[0]);
  if (last && settingEnabled(settings, "showLastValueLabel", "showScaleLabel", true)) {
    drawIndicatorLastValueLabel(ctx, { text: scale.format(last.value), color: data.meta.series[0].color, y: Math.max(top + 9, Math.min(bottom - 9, scale.y(last.value))) });
  }
}

export function drawMultiSeriesInteraction(ctx: IndicatorDrawContext<MultiSeriesIndicatorSettings>, prepared?: IndicatorPreparedData): void {
  const data = asMultiSeriesData(prepared);
  if (data.status !== "ok") return;
  const { ctx: canvas, view, settings } = ctx;
  const { top, bottom, scale } = multiSeriesScale(ctx, data);
  const hoverIndex = focusIndex(ctx, data);
  const focus = focusValues(data, hoverIndex);
  if (settingEnabled(settings, "showReadout", "showScaleLabel", true) && focus.length) {
    drawIndicatorReadout(ctx, indicatorReadoutToText({
      title: hoverIndex === null ? "Last" : "◆",
      time: tzDateTimeHud(focus[0].time, ctx.chart?.intervalMs ?? ctx.series.config.intervalMs),
      items: focus.map((item) => ({ label: item.label, value: scale.format(item.value) })),
    }));
  }
  if (hoverIndex !== null) drawHoveredVerticalGuide(canvas, view.xOfIndex(hoverIndex) + view.colWidth / 2, top, bottom);
  drawIndicatorCrosshairValueLabel(ctx, scale, top, bottom);
}

export function standardAppearanceFields(): SettingField[] {
  return [
    { kind: "number", key: "lineWidth", label: "Line Thickness", labelKey: "indicator.common.lineWidth", min: 1, max: 8, step: 0.5 },
    { kind: "boolean", key: "showLastValueLabel", label: "Show Last Value Label", labelKey: "indicator.common.showLastValueLabel" },
    { kind: "boolean", key: "showReadout", label: "Show Readout", labelKey: "indicator.common.showReadout" },
    { kind: "boolean", key: "showAxisTicks", label: "Show Axis Ticks", labelKey: "indicator.common.showAxisTicks" },
    { kind: "boolean", key: "showPlotLabel", label: "Show Header Label", labelKey: "indicator.common.showPlotLabel" },
  ];
}

export function defaultPaneSettings(extra: IndicatorSettings = {}): IndicatorSettings {
  return {
    lineWidth: 1.5,
    showLastValueLabel: true,
    showReadout: true,
    showAxisTicks: true,
    showPlotLabel: true,
    ...extra,
  };
}

export function simpleHeader(name: string): NonNullable<IndicatorDefinition["getHeaderLabel"]> {
  return ({ settings }) => settings.showPlotLabel === false ? "" : name;
}

function drawSeriesPath(
  ctx: IndicatorDrawContext<MultiSeriesIndicatorSettings>,
  series: PlotSeries,
  scale: ReturnType<typeof createIndicatorScale>,
  bottom: number,
  lineWidth: number,
  pen: PolylinePen,
): void {
  const { ctx: canvas, view } = ctx;
  const style = series.style ?? "line";
  if (style === "histogram") {
    canvas.save();
    const zeroY = scale.contains(0) ? scale.y(0) : bottom;
    canvas.globalAlpha = 0.72;
    for (const point of series.points) {
      if (point.value === null) continue;
      const x = view.xOfIndex(point.index) + view.colWidth * 0.18;
      const w = Math.max(1, view.colWidth * 0.64);
      const y = scale.y(point.value);
      canvas.fillStyle = point.color ?? series.color;
      canvas.fillRect(x, Math.min(y, zeroY), w, Math.max(1, Math.abs(y - zeroY)));
    }
    canvas.restore();
    return;
  }
  if (style === "area") {
    canvas.save();
    canvas.beginPath();
    const ends = traceSeries(canvas, series, view, scale);
    if (ends) {
      canvas.lineTo(view.xOfIndex(ends.last) + view.colWidth / 2, bottom);
      canvas.lineTo(view.xOfIndex(ends.first) + view.colWidth / 2, bottom);
      canvas.closePath();
      canvas.fillStyle = series.color;
      canvas.globalAlpha = 0.16;
      canvas.fill();
    }
    canvas.restore();
  }
  pen.begin(series.color, lineWidth);
  traceSeries(pen, series, view, scale);
  pen.end();
}

/** Traces the line, broken where a value is missing; returns the bars it starts and ends at. */
function traceSeries(
  path: Pick<PolylinePen, "moveTo" | "lineTo">,
  series: PlotSeries,
  view: IndicatorDrawContext["view"],
  scale: ReturnType<typeof createIndicatorScale>,
): { first: number; last: number } | null {
  let ends: { first: number; last: number } | null = null;
  let started = false;
  for (const point of series.points) {
    if (point.value === null) {
      started = false;
      continue;
    }
    if (ends) ends.last = point.index;
    else ends = { first: point.index, last: point.index };
    const x = view.xOfIndex(point.index) + view.colWidth / 2;
    const y = scale.y(point.value);
    if (started) path.lineTo(x, y);
    else path.moveTo(x, y);
    started = true;
  }
  return ends;
}

function findSeriesPointAt(
  points: readonly SeriesPoint[],
  targetIndex: number,
): (SeriesPoint & { value: number }) | null {
  const len = points.length;
  if (len === 0) return null;
  const directOffset = targetIndex - points[0].index;
  if (directOffset >= 0 && directOffset < len) {
    const candidate = points[directOffset];
    if (candidate.index === targetIndex) {
      return candidate.value !== null ? (candidate as SeriesPoint & { value: number }) : null;
    }
  }
  let lo = 0;
  let hi = len - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const midIdx = points[mid].index;
    if (midIdx === targetIndex) {
      const candidate = points[mid];
      return candidate.value !== null ? (candidate as SeriesPoint & { value: number }) : null;
    }
    if (midIdx < targetIndex) lo = mid + 1;
    else hi = mid - 1;
  }
  for (let i = 0; i < len; i++) {
    const candidate = points[i];
    if (candidate.index === targetIndex && candidate.value !== null) {
      return candidate as SeriesPoint & { value: number };
    }
  }
  return null;
}

function focusIndex(ctx: IndicatorDrawContext<MultiSeriesIndicatorSettings>, data: MultiSeriesPreparedData): number | null {
  const crosshair = ctx.crosshair;
  if (!crosshair?.visible) return null;
  const hoverIndex = Math.floor(ctx.view.indexOfX(crosshair.x));
  for (const series of data.meta.series) {
    if (findSeriesPointAt(series.points, hoverIndex) !== null) return hoverIndex;
  }
  return null;
}

function focusValues(data: MultiSeriesPreparedData, index: number | null): Array<{ label: string; value: number; time: number }> {
  const items: Array<{ label: string; value: number; time: number }> = [];
  for (const series of data.meta.readoutSeries ?? data.meta.series) {
    const point = index === null ? lastVisibleValue(series) : findSeriesPointAt(series.points, index);
    if (point) items.push({ label: series.label, value: point.value, time: point.time });
  }
  return items;
}

function lastVisibleValue(series: PlotSeries | undefined): (SeriesPoint & { value: number }) | null {
  if (!series) return null;
  for (let i = series.points.length - 1; i >= 0; i--) {
    const point = series.points[i];
    if (point.value !== null) return point as SeriesPoint & { value: number };
  }
  return null;
}

function emptyPrepared(
  startIndex: number,
  endIndex: number,
  status: "hidden" | "no-data",
  message: string,
  options: { scaleMode?: IndicatorScaleMode; formatter?: (value: number) => string; baseline?: number; horizontalLevels?: Array<{ value: number; color?: string; label?: string }>; axisTicks?: number[]; fixedRange?: { min: number; max: number } } = {},
): MultiSeriesPreparedData {
  return {
    status,
    points: [],
    range: { min: options.fixedRange?.min ?? 0, max: options.fixedRange?.max ?? 1, baseline: options.baseline },
    meta: {
      startIndex,
      endIndex,
      series: [],
      scaleMode: options.scaleMode ?? "linear",
      formatter: options.formatter,
      baseline: options.baseline,
      horizontalLevels: options.horizontalLevels,
      axisTicks: options.axisTicks,
      fixedRange: options.fixedRange,
    },
    message,
  };
}