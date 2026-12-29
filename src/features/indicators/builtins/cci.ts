import type { IndicatorDefinition, IndicatorDrawContext, IndicatorSettings } from "../types.js";
import { seriesOhlcv, cci } from "../../../core/analysis/calc/ta.js";
import { windowSumAdvance, windowSumFull, type WindowSumState } from "../../../core/analysis/calc/tailState.js";
import { addCompensated } from "../../../core/analysis/calc/ta.js";
import { resolveIncremental, type IncrementalBase } from "./incrementalSeries.js";
import { defaultPaneSettings, drawMultiSeries, makeSeriesPoints, numericSetting, prepareMultiSeries, simpleHeader, standardAppearanceFields, stringSetting, visibleIndexRange, type PlotSeries } from "./taShared.js";
import { cciColorDefault } from "../../../core/ui/seriesPalette.js";

export interface CciSettings extends IndicatorSettings { period: number; color: string; lineWidth: number; showLastValueLabel: boolean; showReadout: boolean; showAxisTicks: boolean; showPlotLabel: boolean; }
interface CciState extends IncrementalBase { typical: number[]; values: Array<number | null>; before: WindowSumState | null }
function computeCciAtTail(typical: readonly number[], tail: number, period: number, before: WindowSumState): number | null {
  const sum = windowSumAdvance(typical, period, before);
  const n = Math.max(1, Math.floor(period));
  const middle = sum === null ? null : sum / n;
  if (middle === null || tail + 1 < n) return null;
  let deviationSum = 0;
  for (let k = tail + 1 - n; k <= tail; k++) deviationSum += Math.abs(typical[k] - middle);
  const meanDeviation = deviationSum / n;
  return meanDeviation > 0 ? (typical[tail] - middle) / (0.015 * meanDeviation) : null;
}

function advanceWindowSumState(before: WindowSumState, values: readonly number[], index: number, period: number): WindowSumState {
  const n = Math.max(1, Math.floor(period));
  const rolling = { sum: before.sum, correction: before.correction };
  let valid = before.valid;
  const next = values[index];
  if (Number.isFinite(next)) { addCompensated(rolling, next); valid++; }
  if (index >= n) {
    const old = values[index - n];
    if (Number.isFinite(old)) { addCompensated(rolling, -old); valid--; }
  }
  return { sum: rolling.sum, correction: rolling.correction, valid };
}

function prepareCci(ctx: IndicatorDrawContext<CciSettings>) {
  const { start, end } = visibleIndexRange(ctx); const bars = ctx.series.listReadonly();
  const period = numericSetting(ctx.settings, "period", 20, 1, 300);
  const state = resolveIncremental<CciState>("cci", ctx, `${period}`, () => {
    const typical = bars.map((bar) => (bar.high + bar.low + bar.close) / 3);
    return { typical, values: cci(seriesOhlcv(ctx.series), period).map((point) => point.value), before: windowSumFull(typical, period).before };
  }, (cached) => {
    const tail = bars.length - 1;
    if (!cached.before) return false;
    const bar = bars[tail];
    cached.typical[tail] = (bar.high + bar.low + bar.close) / 3;
    cached.values[tail] = computeCciAtTail(cached.typical, tail, period, cached.before);
    return true;
  }, (cached) => {
    const tail = bars.length - 1;
    const prev = tail - 1;
    if (prev < 0 || !cached.before) return false;
    const prevBar = bars[prev];
    cached.typical[prev] = (prevBar.high + prevBar.low + prevBar.close) / 3;
    cached.values[prev] = computeCciAtTail(cached.typical, prev, period, cached.before);
    cached.before = advanceWindowSumState(cached.before, cached.typical, prev, period);
    const tailBar = bars[tail];
    cached.typical.push((tailBar.high + tailBar.low + tailBar.close) / 3);
    cached.values.push(computeCciAtTail(cached.typical, tail, period, cached.before));
    return true;
  });
  const series: PlotSeries[] = [{ key: "cci", label: "CCI", color: stringSetting(ctx.settings, "color", cciColorDefault), points: makeSeriesPoints(state.values, bars, start, end) }];
  return prepareMultiSeries(ctx, series, { scaleMode: "signed-zero", baseline: 0, horizontalLevels: [{ value: 100, label: "+100" }, { value: -100, label: "-100" }] });
}
export const cciIndicatorDefinition: IndicatorDefinition<CciSettings> = {
  type: "cci", name: "CCI", category: "custom", defaultPane: "separate", canOverlay: false, defaultPlacement: "separate-pane", supportedPlacements: ["separate-pane"], paneHeight: 112,
  defaultSettings: () => defaultPaneSettings({ period: 20, color: cciColorDefault }) as CciSettings,
  settingsSchema: { sections: [{ title: "Calculation", titleKey: "indicator.common.section.calculation", fields: [{ kind: "number", key: "period", label: "Period", labelKey: "indicator.common.period", min: 1, max: 300, step: 1, requiresRecalc: true }] }, { title: "Style", titleKey: "indicator.common.section.style", fields: [{ kind: "color", key: "color", label: "Line Color", labelKey: "indicator.common.lineColor" }, ...standardAppearanceFields()] }] },
  getHeaderLabel: simpleHeader("CCI"), prepareCache: "series-range", prepareData: prepareCci, drawSubPane: drawMultiSeries,
};
