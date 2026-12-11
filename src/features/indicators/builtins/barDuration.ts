import type { IndicatorDefinition, IndicatorDrawContext, IndicatorPreparedData, IndicatorSettings } from "../types.js";
import { barDurationMs, formatBarDuration, summarizeBarDurations, type BarDurationSummary } from "../../../core/tradeBars/barDuration.js";
import { uiColor } from "../../../core/ui/seriesPalette.js";
import { defaultPaneSettings, drawMultiSeries, makeMappedPoints, prepareMultiSeries, standardAppearanceFields, stringSetting, visibleIndexRange, type PlotSeries } from "./taShared.js";

// Bar duration panel (CE #533). On tick, volume and range bars each bar lasts as long as
// it took to fill, so the panel draws that time per bar. The header sums the visible bars;
// a bar lasts from its own open to the next bar's open, so the sum equals the clock time
// from the first visible bar's open to where the last visible bar ends.

export interface BarDurationSettings extends IndicatorSettings {
  color: string;
  lineWidth: number;
  showLastValueLabel: boolean;
  showReadout: boolean;
  showAxisTicks: boolean;
  showPlotLabel: boolean;
}

export interface BarDurationMeta extends Record<string, unknown> {
  barDuration: BarDurationSummary | null;
}

/** Reads the visible-range summary the panel computed, or null. */
export function readBarDurationSummary(prepared: IndicatorPreparedData | undefined): BarDurationSummary | null {
  const summary = (prepared?.meta as Partial<BarDurationMeta> | undefined)?.barDuration;
  return summary ?? null;
}

function nowFor(ctx: IndicatorDrawContext<IndicatorSettings>): number {
  return ctx.chart?.asOfTime ?? Date.now();
}

function prepareBarDuration(ctx: IndicatorDrawContext<BarDurationSettings>): IndicatorPreparedData {
  const { start, end } = visibleIndexRange(ctx);
  const bars = ctx.series.listReadonly();
  const now = nowFor(ctx);
  const series: PlotSeries[] = [{
    key: "duration",
    label: "Duration",
    color: stringSetting(ctx.settings, "color", uiColor.textSecondary),
    style: "histogram",
    points: makeMappedPoints(bars, start, end, (_bar, index) => barDurationMs(bars, index, now)),
  }];
  const prepared = prepareMultiSeries(ctx, series, { scaleMode: "volume", baseline: 0, formatter: formatBarDuration });
  return { ...prepared, meta: { ...prepared.meta, barDuration: summarizeBarDurations(bars, start, end, now) } };
}

export const barDurationIndicatorDefinition: IndicatorDefinition<BarDurationSettings> = {
  type: "bar-duration",
  name: "Bar Duration",
  category: "flow",
  defaultPane: "separate",
  canOverlay: false,
  defaultPlacement: "separate-pane",
  supportedPlacements: ["separate-pane"],
  paneHeight: 96,
  defaultSettings: () => defaultPaneSettings({ color: uiColor.textSecondary }) as BarDurationSettings,
  settingsSchema: {
    sections: [{
      title: "Style",
      titleKey: "indicator.common.section.style",
      fields: [{ kind: "color", key: "color", label: "Histogram Color", labelKey: "indicator.common.histogramColor" }, ...standardAppearanceFields()],
    }],
  },
  getHeaderLabel: ({ settings, prepared }) => {
    if (settings.showPlotLabel === false) return "";
    const summary = readBarDurationSummary(prepared);
    if (!summary) return "Bar Duration";
    return `Bar Duration · Σ ${formatBarDuration(summary.totalMs)} · ${summary.count} bars · avg ${formatBarDuration(summary.averageMs)}`;
  },
  prepareData: prepareBarDuration,
  drawSubPane: drawMultiSeries,
};
