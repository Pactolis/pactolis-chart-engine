import type { IndicatorDefinition, IndicatorDrawContext, IndicatorSettings } from "../types.js";
import { bollingerBands, seriesOhlcv } from "../../../core/analysis/calc/ta.js";
import { TwoStackWelfordQueue, windowSumAdvance, windowSumFull, type WindowSumState } from "../../../core/analysis/calc/tailState.js";
import { addCompensated } from "../../../core/analysis/calc/ta.js";
import { resolveIncremental, type IncrementalBase } from "./incrementalSeries.js";
import { drawPriceOverlayLines, makeOverlayPoints, overlayAppearanceFields, prepareOverlayData } from "./priceOverlayShared.js";
import { numericSetting, stringSetting, visibleIndexRange, type PlotSeries } from "./taShared.js";
import { uiColor, bollingerBasisColorDefault } from "../../../core/ui/seriesPalette.js";

export interface BollingerSettings extends IndicatorSettings {
  period: number;
  multiplier: number;
  basisColor: string;
  bandColor: string;
  lineWidth: number;
  showLastValueLabel: boolean;
  showPlotLabel: boolean;
}

interface BollingerState extends IncrementalBase {
  period: number;
  multiplier: number;
  closes: number[];
  upper: Array<number | null>;
  middle: Array<number | null>;
  lower: Array<number | null>;
  before: WindowSumState | null;
  welford: TwoStackWelfordQueue;
}

function updateBollingerTail(cached: BollingerState, tail: number, close: number, period: number, multiplier: number): boolean {
  cached.closes[tail] = close;
  const stats = cached.welford.previewTail(close);
  if (!stats) {
    cached.middle[tail] = null;
    cached.upper[tail] = null;
    cached.lower[tail] = null;
    return true;
  }
  const n = Math.max(1, Math.floor(period));
  const sum = cached.before ? windowSumAdvance(cached.closes, period, cached.before) : null;
  const mid = sum === null ? stats.mean : sum / n;
  const spread = stats.stdDev * multiplier;
  cached.middle[tail] = mid;
  cached.upper[tail] = mid + spread;
  cached.lower[tail] = mid - spread;
  return true;
}

function prepareBollinger(ctx: IndicatorDrawContext<BollingerSettings>) {
  const { start, end } = visibleIndexRange(ctx);
  const bars = ctx.series.listReadonly();
  const period = numericSetting(ctx.settings, "period", 20, 1, 500);
  const multiplier = numericSetting(ctx.settings, "multiplier", 2, 0.1, 10);
  const state = resolveIncremental<BollingerState>("bollinger", ctx, `${period}|${multiplier}`, () => {
    const points = bollingerBands(seriesOhlcv(ctx.series), period, multiplier);
    const closes = bars.map((bar) => bar.close);
    const welford = new TwoStackWelfordQueue(Math.max(1, Math.floor(period)));
    for (let i = 0; i < closes.length - 1; i++) {
      welford.pushClosed(closes[i]!);
    }
    return {
      period,
      multiplier,
      closes,
      upper: points.map((p) => p.upper),
      middle: points.map((p) => p.middle),
      lower: points.map((p) => p.lower),
      before: windowSumFull(closes, period).before,
      welford,
    };
  }, (cached) => {
    const tail = bars.length - 1;
    if (!cached.before) return false;
    return updateBollingerTail(cached, tail, bars[tail].close, period, multiplier);
  }, (cached) => {
    const tail = bars.length - 1;
    const prev = tail - 1;
    if (prev < 0 || !cached.before) return false;
    // Commit the finalized previous bar in O(1) before computing the newly appended tail.
    updateBollingerTail(cached, prev, bars[prev].close, period, multiplier);
    cached.welford.pushClosed(cached.closes[prev]!);
    const n = Math.max(1, Math.floor(period));
    const rolling = { sum: cached.before.sum, correction: cached.before.correction };
    let valid = cached.before.valid;
    const entered = cached.closes[prev]!;
    if (Number.isFinite(entered)) { addCompensated(rolling, entered); valid++; }
    if (prev >= n) {
      const evicted = cached.closes[prev - n]!;
      if (Number.isFinite(evicted)) { addCompensated(rolling, -evicted); valid--; }
    }
    cached.before = { sum: rolling.sum, correction: rolling.correction, valid };
    cached.closes.push(bars[tail].close);
    cached.middle.push(null);
    cached.upper.push(null);
    cached.lower.push(null);
    return updateBollingerTail(cached, tail, bars[tail].close, period, multiplier);
  });
  const series: PlotSeries[] = [
    { key: "upper", label: "BB U", color: stringSetting(ctx.settings, "bandColor", uiColor.info), points: makeOverlayPoints(state.upper, bars, start, end) },
    { key: "middle", label: "BB M", color: stringSetting(ctx.settings, "basisColor", bollingerBasisColorDefault), points: makeOverlayPoints(state.middle, bars, start, end) },
    { key: "lower", label: "BB L", color: stringSetting(ctx.settings, "bandColor", uiColor.info), points: makeOverlayPoints(state.lower, bars, start, end) },
  ];
  return prepareOverlayData(ctx, series);
}

export const bollingerIndicatorDefinition: IndicatorDefinition<BollingerSettings> = {
  type: "bollinger-bands",
  name: "Bollinger Bands",
  category: "custom",
  defaultPane: "overlay",
  canOverlay: true,
  defaultPlacement: "price-overlay",
  supportedPlacements: ["price-overlay"],
  paneHeight: 0,
  defaultSettings: () => ({ period: 20, multiplier: 2, basisColor: bollingerBasisColorDefault, bandColor: uiColor.info, lineWidth: 1.3, showLastValueLabel: true, showPlotLabel: true }),
  settingsSchema: { sections: [
    { title: "Calculation", titleKey: "indicator.common.section.calculation", fields: [{ kind: "number", key: "period", label: "Period", labelKey: "indicator.common.period", min: 1, max: 500, step: 1, requiresRecalc: true }, { kind: "number", key: "multiplier", label: "StdDev Multiplier", labelKey: "indicator.bollinger.multiplier", min: 0.1, max: 10, step: 0.1, requiresRecalc: true }] },
    { title: "Style", titleKey: "indicator.common.section.style", fields: [{ kind: "color", key: "basisColor", label: "Basis Color", labelKey: "indicator.bollinger.basisColor" }, { kind: "color", key: "bandColor", label: "Band Color", labelKey: "indicator.bollinger.bandColor" }, ...overlayAppearanceFields()] },
  ] },
  getHeaderLabel: ({ settings }) => settings.showPlotLabel === false ? "" : `BB ${settings.period ?? 20}×${settings.multiplier ?? 2}`,
  prepareCache: "series-range", prepareData: prepareBollinger,
  drawPriceOverlay: drawPriceOverlayLines,
};
