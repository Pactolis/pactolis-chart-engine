import { BoundedCache } from "../../../core/cache/boundedCache.js";
import { trText } from "../../../core/chartLocaleFallbacks.js";
import { parseMarket } from "../../../core/domain/market.js";
import type { FootprintSeries } from "../../../core/model/footprint.js";
import { bucketEnd } from "../../../core/time.js";
import type { FootprintBar } from "../../../core/types.js";
import { tzDateTimeHud } from "../../../core/tzFormat.js";
import { indicatorWarningMessageColor, uiColor } from "../../../core/ui/seriesPalette.js";
import { indicatorDataSource } from "../indicatorDataSource.js";
import type { OpenInterestSeriesResponse, OpenInterestVenue } from "../metricContracts.js";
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
import {
  createIndicatorScale,
  indicatorDisplayRange,
  indicatorDisplayScaleMode,
  type IndicatorDisplayScaleMode,
} from "../scale/indicatorScale.js";
import type {
  IndicatorDefinition,
  IndicatorDrawContext,
  IndicatorPreparedData,
  IndicatorReadout,
  IndicatorSettings,
} from "../types.js";
import {
  buildOiSeriesRevisionKey,
  computeBarOiDeltas,
  type OiDeltaComputationResult,
} from "./oiDeltaProfile.js";
import { findLastPointWithData, findPointByIndex } from "./pointLookup.js";
import { resolveIndicatorRequestTimeframe } from "./timeframeSupport.js";

export const MIN_NEW_MONEY_INTERVAL_MS = 5 * 60_000;
export const OPEN_BAR_MIN_PROGRESS = 1 / 3;

const EXCHANGE_TO_OI_VENUE: Readonly<Record<string, OpenInterestVenue>> = {
  binance_futures: "binance",
  binancef: "binance",
  bybit: "bybit",
  bybit_linear: "bybit",
  bybitf: "bybit",
  okx: "okx",
  okex: "okx",
  okx_swap: "okx",
  okxf: "okx",
  hyperliquid: "hyperliquid",
};

/**
 * Maps a perp chart's market id (`EXCHANGE:symbol`) to the single matching
 * `OpenInterestVenue`, or `null` for non-perp markets and unsupported exchanges.
 */
export function resolveNewMoneyVenue(market: string): OpenInterestVenue | null {
  const parsed = parseMarket(market);
  if (parsed.venue !== "perp") return null;
  return EXCHANGE_TO_OI_VENUE[parsed.exchange.trim().toLowerCase()] ?? null;
}

export interface NewMoneySettings extends IndicatorSettings {
  paneScaleMode: IndicatorDisplayScaleMode;
  positiveColor: string;
  negativeColor: string;
  baselineColor: string;
  showScaleLabel?: boolean;
  showLastValueLabel?: boolean;
  showReadout?: boolean;
  showAxisTicks?: boolean;
  showPlotLabel: boolean;
}

export interface NewMoneyPoint {
  index: number;
  candleStart: number;
  candleEnd: number;
  time: number;
  oiDeltaBase: number | null;
  volumeBase: number;
  value: number;
  hasData: boolean;
}

export interface ComputeNewMoneyOptions {
  intervalMs: number;
  selectedVenues?: readonly OpenInterestVenue[];
  effectiveNow?: number;
  startIndex?: number;
  contextBars?: readonly FootprintBar[];
  market?: string;
}

export interface NewMoneyComputationResult {
  points: NewMoneyPoint[];
  meta: OiDeltaComputationResult;
  unsupportedReason?: "non-perp" | "unsupported-exchange" | "timeframe-too-small";
}

type NewMoneyPreparedMeta = Record<string, unknown> & {
  interval: string;
  resolution: string;
  resolutionMs: number;
  venue: OpenInterestVenue | null;
  activeVenueCount: number;
  selectedVenueCount: number;
  coveragePercent: number;
  truncated: boolean;
};

type NewMoneyPreparedData = IndicatorPreparedData<NewMoneyPoint, NewMoneyPreparedMeta> & {
  points: NewMoneyPoint[];
  range: { min: number; max: number; baseline: number };
  meta: NewMoneyPreparedMeta;
};

interface CachedNewMoneyEntry {
  prepared: NewMoneyPreparedData;
  seriesRevision: number;
  nonTailRevision: number;
  lastBarVolume: number;
  lastBarOpenEarly: boolean;
  resolutionMs: number;
}

const preparedCaches = new WeakMap<FootprintSeries, BoundedCache<CachedNewMoneyEntry>>();

function cacheForSeries(series: FootprintSeries): BoundedCache<CachedNewMoneyEntry> {
  let cache = preparedCaches.get(series);
  if (!cache) {
    cache = new BoundedCache<CachedNewMoneyEntry>({ maxEntries: 64, ttlMs: 60 * 60_000 });
    preparedCaches.set(series, cache);
  }
  return cache;
}

function rememberPreparedEntry(
  series: FootprintSeries,
  key: string,
  entry: CachedNewMoneyEntry,
): NewMoneyPreparedData {
  cacheForSeries(series).set(key, entry);
  return entry.prepared;
}

function normalizeNewMoneySettings(raw: unknown): NewMoneySettings {
  const src = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  return {
    paneScaleMode: src.paneScaleMode === "log" ? "log" : "linear",
    positiveColor: typeof src.positiveColor === "string" && src.positiveColor ? src.positiveColor : uiColor.buy,
    negativeColor: typeof src.negativeColor === "string" && src.negativeColor ? src.negativeColor : uiColor.sell,
    baselineColor: typeof src.baselineColor === "string" && src.baselineColor ? src.baselineColor : uiColor.separatorStrong,
    showScaleLabel: typeof src.showScaleLabel === "boolean" ? src.showScaleLabel : true,
    showLastValueLabel: typeof src.showLastValueLabel === "boolean" ? src.showLastValueLabel : true,
    showReadout: typeof src.showReadout === "boolean" ? src.showReadout : true,
    showAxisTicks: typeof src.showAxisTicks === "boolean" ? src.showAxisTicks : true,
    showPlotLabel: typeof src.showPlotLabel === "boolean" ? src.showPlotLabel : true,
  };
}

function showLastValueLabel(settings: NewMoneySettings): boolean {
  return settingEnabled(settings, "showLastValueLabel", "showScaleLabel", true);
}

function showReadout(settings: NewMoneySettings): boolean {
  return settingEnabled(settings, "showReadout", "showScaleLabel", true);
}

function formatNewMoneyPercent(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  const decimals = abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(decimals)}%`;
}

function isOpenBarTooEarly(barStart: number, barEnd: number, effectiveNow: number | undefined): boolean {
  if (effectiveNow === undefined || effectiveNow >= barEnd) return false;
  const duration = barEnd - barStart;
  if (!(duration > 0)) return true;
  return (effectiveNow - barStart) / duration < OPEN_BAR_MIN_PROGRESS;
}

function emptyNewMoneyPoints(
  bars: readonly FootprintBar[],
  intervalMs: number,
  startIndex: number,
): NewMoneyPoint[] {
  return bars.map((bar, i) => ({
    index: startIndex + i,
    candleStart: bar.startTime,
    candleEnd: bucketEnd(bar.startTime, intervalMs),
    time: bar.startTime,
    oiDeltaBase: null,
    volumeBase: Number.isFinite(bar.volume) && bar.volume > 0 ? bar.volume : 0,
    value: Number.NaN,
    hasData: false,
  }));
}

/**
 * Pure New Money series computation: `100 * ΔOI / bar.volume` (matching base asset units).
 * Reuses `computeBarOiDeltas` as the single source of truth for ΔOI and gap checks,
 * restricted strictly to the single OI venue matching the chart's exchange.
 */
export function computeNewMoneySeries(
  bars: readonly FootprintBar[],
  response: OpenInterestSeriesResponse,
  options: ComputeNewMoneyOptions,
): NewMoneyComputationResult {
  const startIndex = options.startIndex ?? 0;
  const emptyMeta: OiDeltaComputationResult = {
    barDeltas: new Array(bars.length).fill(null),
    resolution: response.resolution || "",
    resolutionMs: options.intervalMs,
    totalBarCount: bars.length,
    coveredBarCount: 0,
    coveragePercent: 0,
    activeVenueCount: 0,
    effectiveRecordingStartedAt: null,
    source: response.source,
  };

  let chartVenue: OpenInterestVenue | null = null;
  if (options.market !== undefined) {
    if (parseMarket(options.market).venue !== "perp") {
      return {
        unsupportedReason: "non-perp",
        meta: emptyMeta,
        points: emptyNewMoneyPoints(bars, options.intervalMs, startIndex),
      };
    }
    chartVenue = resolveNewMoneyVenue(options.market);
    if (!chartVenue) {
      return {
        unsupportedReason: "unsupported-exchange",
        meta: emptyMeta,
        points: emptyNewMoneyPoints(bars, options.intervalMs, startIndex),
      };
    }
  }

  if (!(options.intervalMs >= MIN_NEW_MONEY_INTERVAL_MS)) {
    return {
      unsupportedReason: "timeframe-too-small",
      meta: emptyMeta,
      points: emptyNewMoneyPoints(bars, options.intervalMs, startIndex),
    };
  }

  const singleVenue = chartVenue ?? (options.selectedVenues?.length ? options.selectedVenues[0] : null);
  if (!singleVenue) {
    return {
      unsupportedReason: "unsupported-exchange",
      meta: emptyMeta,
      points: emptyNewMoneyPoints(bars, options.intervalMs, startIndex),
    };
  }

  const oiMeta = computeBarOiDeltas(
    bars,
    options.intervalMs,
    response,
    [singleVenue],
    options.contextBars,
  );

  const points: NewMoneyPoint[] = new Array(bars.length);
  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i];
    const barStart = bar.startTime;
    const barEnd = bucketEnd(barStart, options.intervalMs);
    const barDelta = oiMeta.barDeltas[i];
    const validVolume = typeof bar.volume === "number" && Number.isFinite(bar.volume) && bar.volume > 0;
    const volumeBase = validVolume ? bar.volume : 0;
    const tooEarly = isOpenBarTooEarly(barStart, barEnd, options.effectiveNow);
    const value =
      barDelta !== null && Number.isFinite(barDelta) && validVolume && !tooEarly
        ? (100 * barDelta) / volumeBase
        : Number.NaN;
    points[i] = {
      index: startIndex + i,
      candleStart: barStart,
      candleEnd: barEnd,
      time: barStart,
      oiDeltaBase: barDelta,
      volumeBase,
      value,
      hasData: Number.isFinite(value),
    };
  }

  return { points, meta: oiMeta };
}

function rangeForPoints(points: readonly NewMoneyPoint[]): { min: number; max: number; baseline: number } {
  let min = 0;
  let max = 0;
  let hasFinite = false;
  for (const pt of points) {
    if (!pt.hasData || !Number.isFinite(pt.value)) continue;
    hasFinite = true;
    if (pt.value < min) min = pt.value;
    if (pt.value > max) max = pt.value;
  }
  if (!hasFinite || !(max > min)) {
    return { min: -10, max: 10, baseline: 0 };
  }
  return { min, max, baseline: 0 };
}

function prepareNewMoneyData(ctx: IndicatorDrawContext<NewMoneySettings>): NewMoneyPreparedData {
  const emptyMeta = (interval: string, venue: OpenInterestVenue | null = null): NewMoneyPreparedMeta => ({
    interval,
    resolution: "",
    resolutionMs: ctx.series.config.intervalMs,
    venue,
    activeVenueCount: 0,
    selectedVenueCount: venue ? 1 : 0,
    coveragePercent: 0,
    truncated: false,
  });

  if (!ctx.instance.visible) {
    return {
      status: "hidden",
      points: [],
      range: { min: -10, max: 10, baseline: 0 },
      meta: emptyMeta(ctx.chart?.timeframe ?? ""),
      message: "gizli",
    };
  }

  const chart = ctx.chart;
  if (!chart) {
    return {
      status: "error",
      points: [],
      range: { min: -10, max: 10, baseline: 0 },
      meta: emptyMeta(""),
      message: "chart context yok",
      error: "chart context yok",
    };
  }

  if (parseMarket(chart.market).venue !== "perp") {
    return {
      status: "unsupported",
      points: [],
      range: { min: -10, max: 10, baseline: 0 },
      meta: emptyMeta(chart.timeframe),
      message: trText("indicator.newMoney.perpOnly", "New Money yalnız perp marketlerde kullanılabilir"),
    };
  }

  const chartVenue = resolveNewMoneyVenue(chart.market);
  if (!chartVenue) {
    return {
      status: "unsupported",
      points: [],
      range: { min: -10, max: 10, baseline: 0 },
      meta: emptyMeta(chart.timeframe),
      message: trText(
        "indicator.newMoney.unsupportedExchange",
        "Bu borsa için OI verisi desteklenmiyor (Binance, Bybit, OKX, Hyperliquid)",
      ),
    };
  }

  const intervalMs = chart.intervalMs || ctx.series.config.intervalMs;
  if (!(intervalMs >= MIN_NEW_MONEY_INTERVAL_MS)) {
    return {
      status: "unsupported",
      points: [],
      range: { min: -10, max: 10, baseline: 0 },
      meta: emptyMeta(chart.timeframe, chartVenue),
      message: trText("indicator.newMoney.minTimeframe", "New Money için zaman dilimi en az 5m olmalıdır"),
    };
  }

  const venues: OpenInterestVenue[] = [chartVenue];
  const requestFn = indicatorDataSource().requestOpenInterestSeries;
  if (!requestFn) {
    return {
      status: "no-data",
      points: [],
      range: { min: -10, max: 10, baseline: 0 },
      meta: emptyMeta(chart.timeframe, chartVenue),
      message: trText("indicator.crossExchangeOpenInterest.unrecorded", "OI kaydı yok (bu market kaydedilmiyor)"),
    };
  }

  const requestTf = resolveIndicatorRequestTimeframe(chart.timeframe, intervalMs);
  if (!requestTf) {
    return {
      status: "unsupported",
      points: [],
      range: { min: -10, max: 10, baseline: 0 },
      meta: emptyMeta(chart.timeframe, chartVenue),
      message: `Unsupported timeframe for New Money: ${chart.timeframe}`,
    };
  }

  const state = requestFn({
    market: chart.market,
    timeframe: requestTf.timeframe,
    intervalMs: requestTf.intervalMs,
    venues,
    onUpdate: ctx.requestRefresh,
  });

  if (state.status === "loading" || state.status === "idle") {
    return {
      status: "loading",
      points: [],
      range: { min: -10, max: 10, baseline: 0 },
      meta: emptyMeta(chart.timeframe, chartVenue),
      message: "yukleniyor...",
    };
  }

  if (state.status === "unsupported") {
    return {
      status: "unsupported",
      points: [],
      range: { min: -10, max: 10, baseline: 0 },
      meta: emptyMeta(chart.timeframe, chartVenue),
      message: state.message || trText(
        "indicator.newMoney.unsupportedExchange",
        "Bu borsa için OI verisi desteklenmiyor (Binance, Bybit, OKX, Hyperliquid)",
      ),
    };
  }

  if (state.status === "error") {
    return {
      status: "error",
      points: [],
      range: { min: -10, max: 10, baseline: 0 },
      meta: emptyMeta(chart.timeframe, chartVenue),
      message: state.message,
      error: state.message,
    };
  }

  const response = state.data;
  if (response.status === "unsupported") {
    return {
      status: "unsupported",
      points: [],
      range: { min: -10, max: 10, baseline: 0 },
      meta: emptyMeta(chart.timeframe, chartVenue),
      message: response.message || trText(
        "indicator.newMoney.unsupportedExchange",
        "Bu borsa için OI verisi desteklenmiyor (Binance, Bybit, OKX, Hyperliquid)",
      ),
    };
  }
  if (response.status === "no-data" || response.venues.length === 0) {
    return {
      status: "no-data",
      points: [],
      range: { min: -10, max: 10, baseline: 0 },
      meta: emptyMeta(chart.timeframe, chartVenue),
      message: response.message || trText("indicator.newMoney.noDataInRange", "Bu aralıkta New Money verisi yok"),
    };
  }

  const [fromIdx, toIdx] = ctx.range;
  const startIndex = Math.max(0, Math.floor(fromIdx) - 1);
  const endIndex = Math.min(ctx.series.length, Math.ceil(toIdx) + 1);
  if (startIndex >= endIndex) {
    return {
      status: "no-data",
      points: [],
      range: { min: -10, max: 10, baseline: 0 },
      meta: emptyMeta(chart.timeframe, chartVenue),
      message: trText("indicator.newMoney.noDataInRange", "Bu aralıkta New Money verisi yok"),
    };
  }

  const effectiveNow = chart.asOfTime ?? Date.now();
  const firstCandleStart = ctx.series.at(startIndex)?.startTime ?? "";
  const lastCandleStart = ctx.series.at(endIndex - 1)?.startTime ?? "";

  const oiRevision = buildOiSeriesRevisionKey(response, venues);
  const viewKey = [
    ctx.instance.id,
    chart.market,
    chartVenue,
    ctx.series.structureRevision,
    ctx.series.resetEpoch,
    ctx.series.length,
    intervalMs,
    chart.asOfTime ?? "",
    startIndex,
    endIndex,
    firstCandleStart,
    lastCandleStart,
    oiRevision,
    response.truncated === true ? "trunc" : "full",
  ].join("|");

  const seriesCache = cacheForSeries(ctx.series);
  const cached = seriesCache.get(viewKey);
  if (cached) {
    const cachedPts = cached.prepared.points;
    const cachedLastPt = cachedPts.length > 0 ? cachedPts[cachedPts.length - 1]! : undefined;
    let visLastBar = cachedLastPt ? ctx.series.at(cachedLastPt.index) : undefined;
    if (!visLastBar) {
      for (let i = endIndex - 1; i >= startIndex; i -= 1) {
        const b = ctx.series.at(i);
        if (!b) continue;
        if (chart.asOfTime !== undefined && b.startTime >= chart.asOfTime) continue;
        visLastBar = b;
        break;
      }
    }
    const curEarly = visLastBar
      ? isOpenBarTooEarly(visLastBar.startTime, bucketEnd(visLastBar.startTime, intervalMs), effectiveNow)
      : false;

    if (cached.seriesRevision === ctx.series.revision && curEarly === cached.lastBarOpenEarly) {
      return cached.prepared;
    }

    if (cached.nonTailRevision === ctx.series.nonTailRevision) {
      const tailIdx = ctx.series.length - 1;
      const tailBar = tailIdx >= 0 ? ctx.series.at(tailIdx) : undefined;
      const curTailVol = tailBar && typeof tailBar.volume === "number" && Number.isFinite(tailBar.volume) && tailBar.volume > 0
        ? tailBar.volume
        : 0;

      if (cached.prepared.status !== "ok" || !cachedLastPt || intervalMs < cached.resolutionMs) {
        const visVol = visLastBar && typeof visLastBar.volume === "number" && Number.isFinite(visLastBar.volume) && visLastBar.volume > 0
          ? visLastBar.volume
          : 0;
        if (curEarly === cached.lastBarOpenEarly && visVol === cached.lastBarVolume) {
          cached.seriesRevision = ctx.series.revision;
          return cached.prepared;
        }
      } else if (cachedLastPt.index !== tailIdx) {
        if (curEarly === cached.lastBarOpenEarly) {
          cached.seriesRevision = ctx.series.revision;
          return cached.prepared;
        }
      } else {
        if (curTailVol === cached.lastBarVolume && curEarly === cached.lastBarOpenEarly) {
          cached.seriesRevision = ctx.series.revision;
          return cached.prepared;
        }
        const nextVal =
          cachedLastPt.oiDeltaBase !== null && Number.isFinite(cachedLastPt.oiDeltaBase) && curTailVol > 0 && !curEarly
            ? (100 * cachedLastPt.oiDeltaBase) / curTailVol
            : Number.NaN;
        const nextPoints = cachedPts.slice();
        nextPoints[nextPoints.length - 1] = {
          ...cachedLastPt,
          volumeBase: curTailVol,
          value: nextVal,
          hasData: Number.isFinite(nextVal),
        };
        if (nextPoints.some((p) => p.hasData)) {
          const nextPrepared: NewMoneyPreparedData = {
            ...cached.prepared,
            points: nextPoints,
            range: rangeForPoints(nextPoints),
          };
          cached.prepared = nextPrepared;
          cached.seriesRevision = ctx.series.revision;
          cached.nonTailRevision = ctx.series.nonTailRevision;
          cached.lastBarVolume = curTailVol;
          cached.lastBarOpenEarly = curEarly;
          return rememberPreparedEntry(ctx.series, viewKey, cached);
        }
      }
    }
  }

  const visibleBars: FootprintBar[] = [];
  for (let i = startIndex; i < endIndex; i += 1) {
    const bar = ctx.series.at(i);
    if (!bar) continue;
    if (chart.asOfTime !== undefined && bar.startTime >= chart.asOfTime) break;
    visibleBars.push(bar);
  }
  const lastBar = visibleBars.length ? visibleBars[visibleBars.length - 1] : undefined;
  const lastBarOpenEarly = lastBar
    ? isOpenBarTooEarly(lastBar.startTime, bucketEnd(lastBar.startTime, intervalMs), effectiveNow)
    : false;
  const lastBarVolume = lastBar && typeof lastBar.volume === "number" && Number.isFinite(lastBar.volume) && lastBar.volume > 0
    ? lastBar.volume
    : 0;

  const computed = computeNewMoneySeries(visibleBars, response, {
    intervalMs,
    selectedVenues: venues,
    effectiveNow,
    startIndex,
    contextBars: ctx.series.listReadonly(),
    market: chart.market,
  });

  const meta: NewMoneyPreparedMeta = {
    interval: chart.timeframe,
    resolution: computed.meta.resolution || chart.timeframe,
    resolutionMs: computed.meta.resolutionMs,
    venue: chartVenue,
    activeVenueCount: computed.meta.activeVenueCount,
    selectedVenueCount: 1,
    coveragePercent: computed.meta.coveragePercent,
    truncated: response.truncated === true,
  };

  if (!computed.points.some((p) => p.hasData)) {
    return rememberPreparedEntry(ctx.series, viewKey, {
      prepared: {
        status: "no-data",
        points: [],
        range: { min: -10, max: 10, baseline: 0 },
        meta,
        message: trText("indicator.newMoney.noDataInRange", "Bu aralıkta New Money verisi yok"),
      },
      seriesRevision: ctx.series.revision,
      nonTailRevision: ctx.series.nonTailRevision,
      lastBarVolume,
      lastBarOpenEarly,
      resolutionMs: computed.meta.resolutionMs,
    });
  }

  return rememberPreparedEntry(ctx.series, viewKey, {
    prepared: {
      status: "ok",
      points: computed.points,
      range: rangeForPoints(computed.points),
      meta,
    },
    seriesRevision: ctx.series.revision,
    nonTailRevision: ctx.series.nonTailRevision,
    lastBarVolume,
    lastBarOpenEarly,
    resolutionMs: computed.meta.resolutionMs,
  });
}

function asNewMoneyData(prepared: IndicatorPreparedData | undefined): NewMoneyPreparedData {
  if (prepared?.points && prepared.range && prepared.meta) return prepared as NewMoneyPreparedData;
  return {
    status: prepared?.status ?? "no-data",
    points: [],
    range: { min: -10, max: 10, baseline: 0 },
    meta: {
      interval: "",
      resolution: "",
      resolutionMs: MIN_NEW_MONEY_INTERVAL_MS,
      venue: null,
      activeVenueCount: 0,
      selectedVenueCount: 1,
      coveragePercent: 0,
      truncated: false,
    },
    message: prepared?.message ?? prepared?.error ?? "bu görünümde veri yok",
  };
}

function pointX(ctx: IndicatorDrawContext<NewMoneySettings>, point: NewMoneyPoint): number {
  return ctx.view.xOfIndex(point.index) + ctx.view.colWidth / 2;
}

function focusPoint(data: NewMoneyPreparedData, index: number | null): NewMoneyPoint | null {
  if (!data.points.length) return null;
  if (index !== null) return findPointByIndex(data.points, index);
  return findLastPointWithData(data.points);
}

function formatNewMoneyReadout(
  ctx: IndicatorDrawContext<NewMoneySettings>,
  data: NewMoneyPreparedData,
  point: NewMoneyPoint,
  isLast: boolean,
): IndicatorReadout {
  const intervalMs = ctx.chart?.intervalMs ?? ctx.series.config.intervalMs;
  const items: IndicatorReadout["items"] = [
    { label: "New Money", value: point.hasData ? formatNewMoneyPercent(point.value) : "—" },
    { label: "dOI", value: point.oiDeltaBase !== null ? compactNumber(point.oiDeltaBase) : "—" },
    { label: "Vol", value: compactNumber(point.volumeBase) },
  ];
  if (data.meta.venue) {
    items.push({ label: "venue", value: data.meta.venue });
  }
  return {
    title: isLast ? "Last" : "*",
    time: tzDateTimeHud(point.candleStart, intervalMs),
    items,
  };
}

function newMoneyReadout(
  ctx: IndicatorDrawContext<NewMoneySettings>,
  prepared: IndicatorPreparedData,
  index: number | null,
): IndicatorReadout | null {
  const data = asNewMoneyData(prepared);
  const point = focusPoint(data, index);
  if (!point) return null;
  return formatNewMoneyReadout(ctx, data, point, index === null);
}

function drawStatus(ctx: IndicatorDrawContext<NewMoneySettings>, data: NewMoneyPreparedData): boolean {
  if (data.status === "hidden") {
    drawIndicatorMessage(ctx, data.message ?? "gizli");
    return true;
  }
  if (data.status === "loading") {
    drawIndicatorMessage(ctx, data.message ?? "yukleniyor...");
    return true;
  }
  if (data.status === "error") {
    drawIndicatorMessage(ctx, data.message ?? data.error ?? "New Money verisi yuklenemedi", uiColor.sell);
    return true;
  }
  if (data.status === "unsupported" || data.status === "no-data") {
    drawIndicatorMessage(
      ctx,
      data.message ?? trText("indicator.newMoney.noDataInRange", "Bu aralıkta New Money verisi yok"),
      indicatorWarningMessageColor,
    );
    return true;
  }
  return false;
}

function drawNewMoney(
  ctx: IndicatorDrawContext<NewMoneySettings>,
  prepared?: IndicatorPreparedData,
): void {
  const { ctx: canvas, view, rect } = ctx;
  const settings = normalizeNewMoneySettings(ctx.settings);
  const data = asNewMoneyData(prepared ?? prepareNewMoneyData(ctx));
  if (drawStatus(ctx, data)) return;

  const { top, bottom } = panePlotBounds(rect, 32, 5);
  const displayRange = indicatorDisplayRange(settings, data.range.min, data.range.max);
  const scale = createIndicatorScale({
    mode: "signed-zero",
    min: displayRange.min,
    max: displayRange.max,
    baseline: 0,
    formatter: formatNewMoneyPercent,
    displayMode: indicatorDisplayScaleMode(settings),
    paddingFraction: 0.08,
  }, { top, bottom });

  if (scale.contains(0)) {
    const zeroY = scale.y(0);
    canvas.save();
    canvas.strokeStyle = settings.baselineColor || uiColor.separatorStrong;
    canvas.beginPath();
    canvas.moveTo(view.area.left, zeroY);
    canvas.lineTo(view.area.left + view.area.width, zeroY);
    canvas.stroke();
    canvas.restore();
  }

  canvas.save();
  const zeroY = scale.contains(0) ? scale.y(0) : bottom;
  const barWidth = Math.max(1, Math.min(view.colWidth * 0.58, 18));
  canvas.globalAlpha = 0.82;
  for (const point of data.points) {
    if (!point.hasData || !Number.isFinite(point.value)) continue;
    const y = scale.y(point.value);
    canvas.fillStyle = point.value >= 0
      ? settings.positiveColor || uiColor.buy
      : settings.negativeColor || uiColor.sell;
    canvas.fillRect(
      pointX(ctx, point) - barWidth / 2,
      Math.min(y, zeroY),
      barWidth,
      Math.max(1, Math.abs(zeroY - y)),
    );
  }
  canvas.restore();

  if (settings.showAxisTicks) drawIndicatorAxisTicks(ctx, scale, top, bottom);

  const lastPoint = focusPoint(data, null);
  if (showLastValueLabel(settings) && lastPoint && lastPoint.hasData && Number.isFinite(lastPoint.value)) {
    const labelColor = lastPoint.value >= 0 ? settings.positiveColor : settings.negativeColor;
    const y = Math.max(top + 9, Math.min(bottom - 9, scale.y(lastPoint.value)));
    drawIndicatorLastValueLabel(ctx, { text: scale.format(lastPoint.value), color: labelColor, y });
  }
}

function drawNewMoneyInteraction(
  ctx: IndicatorDrawContext<NewMoneySettings>,
  prepared?: IndicatorPreparedData,
): void {
  const { ctx: canvas, rect } = ctx;
  const settings = normalizeNewMoneySettings(ctx.settings);
  const data = asNewMoneyData(prepared ?? prepareNewMoneyData(ctx));
  if (data.status !== "ok") return;

  const { top, bottom } = panePlotBounds(rect, 32, 5);
  const hoveredPoint = ctx.crosshair?.visible
    ? findPointByIndex(data.points, Math.floor(ctx.view.indexOfX(ctx.crosshair.x)))
    : null;
  const hoverIndex = hoveredPoint ? hoveredPoint.index : null;
  const focus = hoveredPoint ?? findLastPointWithData(data.points);

  if (showReadout(settings) && focus) {
    const readout = formatNewMoneyReadout(ctx, data, focus, hoverIndex === null);
    drawIndicatorReadout(ctx, indicatorReadoutToText(readout));
  }

  const displayRange = indicatorDisplayRange(settings, data.range.min, data.range.max);
  const scale = createIndicatorScale({
    mode: "signed-zero",
    min: displayRange.min,
    max: displayRange.max,
    baseline: 0,
    formatter: formatNewMoneyPercent,
    displayMode: indicatorDisplayScaleMode(settings),
    paddingFraction: 0.08,
  }, { top, bottom });

  if (hoverIndex !== null && focus) drawHoveredVerticalGuide(canvas, pointX(ctx, focus), top, bottom);
  drawIndicatorCrosshairValueLabel(ctx, scale, top, bottom);
}

function newMoneyHeaderLabel(ctx: {
  settings: NewMoneySettings;
  chart?: { market?: string; timeframe: string };
  prepared?: IndicatorPreparedData;
}): string {
  const settings = normalizeNewMoneySettings(ctx.settings);
  if (settings.showPlotLabel === false) return "";
  const timeframe = ctx.chart?.timeframe ? ` ${ctx.chart.timeframe}` : "";
  const meta = ctx.prepared?.meta as NewMoneyPreparedMeta | undefined;
  const venue = meta?.venue ?? (ctx.chart?.market ? resolveNewMoneyVenue(ctx.chart.market) : null);
  const parts = [`New Money${timeframe}`];
  if (venue) parts.push(venue);
  if (meta?.resolution) parts.push(`src ${meta.resolution}`);
  if (meta?.truncated) parts.push("truncated");
  return parts.join(" | ");
}

export const newMoneyIndicatorDefinition: IndicatorDefinition<NewMoneySettings> = {
  type: "new-money",
  name: "New Money",
  category: "derivatives",
  defaultPane: "separate",
  canOverlay: false,
  defaultPlacement: "separate-pane",
  supportedPlacements: ["separate-pane"],
  paneHeight: 112,
  defaultSettings: () => ({
    paneScaleMode: "linear",
    positiveColor: uiColor.buy,
    negativeColor: uiColor.sell,
    baselineColor: uiColor.separatorStrong,
    showScaleLabel: true,
    showLastValueLabel: true,
    showReadout: true,
    showAxisTicks: true,
    showPlotLabel: true,
  }),
  settingsSchema: {
    sections: [
      {
        title: "Display",
        titleKey: "indicator.common.section.display",
        fields: [
          {
            kind: "select",
            key: "paneScaleMode",
            label: "Scale Mode",
            labelKey: "indicator.common.scaleMode",
            options: [
              { label: "Linear", value: "linear" },
              { label: "Log", value: "log" },
            ],
          },
          { kind: "boolean", key: "showLastValueLabel", label: "Show Last Value Label", labelKey: "indicator.common.showLastValueLabel" },
          { kind: "boolean", key: "showReadout", label: "Show Readout", labelKey: "indicator.common.showReadout" },
          { kind: "boolean", key: "showAxisTicks", label: "Show Axis Ticks", labelKey: "indicator.common.showAxisTicks" },
          { kind: "boolean", key: "showPlotLabel", label: "Show Header Label", labelKey: "indicator.common.showPlotLabel" },
        ],
      },
      {
        title: "Colors",
        titleKey: "indicator.common.section.colors",
        fields: [
          { kind: "color", key: "positiveColor", label: "Positive Delta Color", labelKey: "indicator.common.positiveDeltaColor" },
          { kind: "color", key: "negativeColor", label: "Negative Delta Color", labelKey: "indicator.common.negativeDeltaColor" },
          { kind: "color", key: "baselineColor", label: "Baseline Color", labelKey: "indicator.common.baselineColor" },
        ],
      },
    ],
  },
  getHeaderLabel: newMoneyHeaderLabel,
  prepareData: prepareNewMoneyData,
  getReadout: newMoneyReadout,
  drawSubPane: drawNewMoney,
  drawInteraction: drawNewMoneyInteraction,
};

export const newMoneyIndicator = newMoneyIndicatorDefinition;
