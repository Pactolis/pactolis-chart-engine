import { BoundedCache } from "../../../core/cache/boundedCache.js";
import { trText } from "../../../core/chartLocaleFallbacks.js";
import type { FootprintSeries } from "../../../core/model/footprint.js";
import { bucketEnd } from "../../../core/time.js";
import { tzDateTimeHud } from "../../../core/tzFormat.js";
import type {
  OpenInterestGap,
  OpenInterestPoint,
  OpenInterestSeriesResponse,
  OpenInterestUnit,
  OpenInterestVenue,
  OpenInterestVenueSeries,
} from "../metricContracts.js";
import { indicatorDataSource } from "../indicatorDataSource.js";
import type {
  IndicatorDefinition,
  IndicatorDrawContext,
  IndicatorPreparedData,
  IndicatorReadout,
  IndicatorSettings,
} from "../types.js";
import {
  compactNumber,
  compactUsd,
  drawHoveredVerticalGuide,
  drawIndicatorAxisTicks,
  drawIndicatorBadge,
  drawIndicatorCrosshairValueLabel,
  drawIndicatorLastValueLabel,
  drawIndicatorMessage,
  drawIndicatorReadout,
  indicatorReadoutToText,
  panePlotBounds,
  settingEnabled,
} from "../render/indicatorPaneUi.js";
import { createIndicatorScale, indicatorDisplayRange, indicatorDisplayScaleMode } from "../scale/indicatorScale.js";
import { uiColor, indicatorWarningMessageColor, openInterestLineColorDefault } from "../../../core/ui/seriesPalette.js";
import { buildOiSeriesRevisionKey, parseOiResolutionMs } from "./oiDeltaProfile.js";
import { findLastPointWithData, findPointByIndex } from "./pointLookup.js";
import { resolveIndicatorRequestTimeframe } from "./timeframeSupport.js";

export type CrossExchangeOpenInterestMode = "openInterestUsd" | "openInterestDeltaUsd";

export const OPEN_INTEREST_VENUES: readonly OpenInterestVenue[] = [
  "binance",
  "bybit",
  "okx",
  "hyperliquid",
];

const LEGACY_EXCHANGE_KEY_MAP: Readonly<Record<string, OpenInterestVenue>> = {
  binance: "binance",
  binancef: "binance",
  bybit: "bybit",
  bybitf: "bybit",
  okx: "okx",
  okxf: "okx",
  hyperliquid: "hyperliquid",
};

export interface CrossExchangeOpenInterestSettings extends IndicatorSettings {
  mode: CrossExchangeOpenInterestMode;
  unit: OpenInterestUnit;
  lineWidth: number;
  lineColor: string;
  positiveColor: string;
  negativeColor: string;
  baselineColor: string;
  showScaleLabel?: boolean;
  showLastValueLabel?: boolean;
  showReadout?: boolean;
  showAxisTicks?: boolean;
  showPlotLabel: boolean;
  exchanges: Record<OpenInterestVenue, boolean>;
}

const DEFAULT_EXCHANGES: Record<OpenInterestVenue, boolean> = {
  binance: true,
  bybit: true,
  okx: true,
  hyperliquid: true,
};

export type ChartOpenInterestPoint = {
  index: number;
  candleStart: number;
  candleEnd: number;
  time: number;
  openInterestUsd: number;
  openInterestDeltaUsd: number | null;
  openInterestBase: number;
  openInterestDeltaBase: number | null;
  value: number;
  hasData: boolean;
  hasDelta: boolean;
  overlapVenueCount: number;
  stale: boolean;
  staleVenueCount: number;
  maxSampleAgeMs: number;
};

export type OpenInterestVenueMeta = {
  venue: OpenInterestVenue;
  historyStartedAt?: number | null;
  recordingStartedAt?: number | null;
  source?: "backend" | "browser" | "instant-only";
  instantOnly: boolean;
};

type CrossExchangeOpenInterestMeta = Record<string, unknown> & {
  interval: string;
  mode: CrossExchangeOpenInterestMode;
  unit: OpenInterestUnit;
  truncated: boolean;
  recordingStartedAt: number | null;
  historyStartedAt: number | null;
  venues: OpenInterestVenueMeta[];
  activeVenueCount: number;
  selectedVenueCount: number;
  hasInstantOnlyVenue: boolean;
  stalePointCount?: number;
  hasStaleData?: boolean;
  maxSampleAgeMs?: number;
  latestSampleAgeMs?: number | null;
  resolutionMs?: number;
};

type CrossExchangeOpenInterestData = IndicatorPreparedData<ChartOpenInterestPoint, CrossExchangeOpenInterestMeta> & {
  points: ChartOpenInterestPoint[];
  range: { min: number; max: number; baseline?: number };
  meta: CrossExchangeOpenInterestMeta;
};

interface CachedOiEntry {
  prepared: CrossExchangeOpenInterestData;
  seriesRevision: number;
  nonTailRevision: number;
  lastBarClose: number;
}

const preparedCaches = new WeakMap<FootprintSeries, BoundedCache<CachedOiEntry>>();

function cacheForSeries(series: FootprintSeries): BoundedCache<CachedOiEntry> {
  let cache = preparedCaches.get(series);
  if (!cache) {
    cache = new BoundedCache<CachedOiEntry>({ maxEntries: 64, ttlMs: 60 * 60_000 });
    preparedCaches.set(series, cache);
  }
  return cache;
}

function rememberPreparedEntry(
  series: FootprintSeries,
  key: string,
  entry: CachedOiEntry,
): CrossExchangeOpenInterestData {
  cacheForSeries(series).set(key, entry);
  return entry.prepared;
}

function safeFormatBoundaryTime(ms: number, intervalMs: number): string {
  try {
    return tzDateTimeHud(ms, intervalMs);
  } catch {
    const iso = new Date(ms).toISOString();
    return intervalMs >= 24 * 60 * 60_000 ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
  }
}

function resolveReliableStartBoundary(
  response: OpenInterestSeriesResponse,
  selected: readonly OpenInterestVenue[],
): { time: number; kind: "history" | "recording" } | null {
  const responseHist = finiteOrNull(response.historyStartedAt);
  const responseRec = finiteOrNull(response.recordingStartedAt);
  if (responseHist !== null || responseRec !== null) {
    if (responseHist !== null && responseRec !== null) {
      return responseHist <= responseRec
        ? { time: responseHist, kind: "history" }
        : { time: responseRec, kind: "recording" };
    }
    return responseHist !== null
      ? { time: responseHist, kind: "history" }
      : { time: responseRec!, kind: "recording" };
  }

  const selectedSet = new Set(selected);
  let best: { time: number; kind: "history" | "recording" } | null = null;
  for (const venueSeries of response.venues) {
    if (selectedSet.size > 0 && !selectedSet.has(venueSeries.venue)) continue;
    const hist = finiteOrNull(venueSeries.historyStartedAt);
    const rec = finiteOrNull(venueSeries.recordingStartedAt);
    const candidate = hist !== null && rec !== null
      ? (hist <= rec ? { time: hist, kind: "history" as const } : { time: rec, kind: "recording" as const })
      : hist !== null
        ? { time: hist, kind: "history" as const }
        : rec !== null
          ? { time: rec, kind: "recording" as const }
          : null;
    if (candidate && (!best || candidate.time < best.time)) {
      best = candidate;
    }
  }
  return best;
}

function emptyRangeMessage(
  response: OpenInterestSeriesResponse,
  selected: readonly OpenInterestVenue[],
  intervalMs: number,
): string {
  // #1564: when every selected venue that answered has only an instant value,
  // there is no history to wait for; say so instead of "no data in this range".
  const answered = buildVenueMeta(response.venues, selected);
  if (answered.length > 0 && answered.every((venue) => venue.instantOnly)) {
    return trText(
      "indicator.crossExchangeOpenInterest.instantOnlyNoHistory",
      "Yalnız anlık OI var; seçili kaynaklarda geçmiş yok",
    );
  }
  const boundary = resolveReliableStartBoundary(response, selected);
  if (boundary) {
    const timeText = safeFormatBoundaryTime(boundary.time, intervalMs);
    const labelKey = boundary.kind === "history"
      ? "indicator.crossExchangeOpenInterest.historyStarted"
      : "indicator.crossExchangeOpenInterest.recordingStarted";
    const fallbackLabel = boundary.kind === "history"
      ? `Geçmiş başlangıcı: ${timeText}`
      : `Kayıt başlangıcı: ${timeText}`;
    const started = trText(labelKey, fallbackLabel, { time: timeText });
    return trText(
      "indicator.crossExchangeOpenInterest.noDataInRangeSince",
      `Bu aralıkta OI verisi yok · ${started}`,
      { started },
    );
  }
  return trText("indicator.crossExchangeOpenInterest.noDataInRange", "Bu aralıkta OI verisi yok");
}

export function normalizeCrossExchangeOpenInterestSettings(
  raw: unknown,
): CrossExchangeOpenInterestSettings {
  const source = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};

  const mode: CrossExchangeOpenInterestMode =
    source.mode === "openInterestUsd" ? "openInterestUsd" : "openInterestDeltaUsd";
  const unit: OpenInterestUnit = source.unit === "base" ? "base" : "usd";

  const exchanges: Record<OpenInterestVenue, boolean> = {
    binance: false,
    bybit: false,
    okx: false,
    hyperliquid: false,
  };

  const explicitVenues = new Set<OpenInterestVenue>();
  const rawExchanges = source.exchanges;
  if (rawExchanges && typeof rawExchanges === "object" && !Array.isArray(rawExchanges)) {
    const legacy = rawExchanges as Record<string, unknown>;
    for (const [key, val] of Object.entries(legacy)) {
      const mapped = LEGACY_EXCHANGE_KEY_MAP[key];
      if (!mapped || typeof val !== "boolean") continue;
      explicitVenues.add(mapped);
      if (key === mapped || !(mapped in legacy)) {
        exchanges[mapped] = val;
      }
    }
  }

  const hasAnyEnabled = OPEN_INTEREST_VENUES.some((venue) => exchanges[venue]);
  const hasAllVenuesExplicitlySet = OPEN_INTEREST_VENUES.every((venue) => explicitVenues.has(venue));
  if (!hasAnyEnabled && !hasAllVenuesExplicitlySet) {
    for (const venue of OPEN_INTEREST_VENUES) {
      exchanges[venue] = true;
    }
  }

  const lineWidth = typeof source.lineWidth === "number" && Number.isFinite(source.lineWidth)
    ? source.lineWidth
    : 2;

  return {
    mode,
    unit,
    lineWidth,
    lineColor: typeof source.lineColor === "string" && source.lineColor ? source.lineColor : openInterestLineColorDefault,
    positiveColor: typeof source.positiveColor === "string" && source.positiveColor ? source.positiveColor : uiColor.buy,
    negativeColor: typeof source.negativeColor === "string" && source.negativeColor ? source.negativeColor : uiColor.sell,
    baselineColor: typeof source.baselineColor === "string" && source.baselineColor ? source.baselineColor : uiColor.separatorStrong,
    showScaleLabel: typeof source.showScaleLabel === "boolean" ? source.showScaleLabel : true,
    showLastValueLabel: typeof source.showLastValueLabel === "boolean" ? source.showLastValueLabel : true,
    showReadout: typeof source.showReadout === "boolean" ? source.showReadout : true,
    showAxisTicks: typeof source.showAxisTicks === "boolean" ? source.showAxisTicks : true,
    showPlotLabel: typeof source.showPlotLabel === "boolean" ? source.showPlotLabel : true,
    exchanges,
  };
}

function selectedVenues(settings: CrossExchangeOpenInterestSettings): OpenInterestVenue[] {
  return OPEN_INTEREST_VENUES.filter((venue) => settings.exchanges[venue] === true);
}

function showLastValueLabel(settings: CrossExchangeOpenInterestSettings): boolean {
  return settingEnabled(settings, "showLastValueLabel", "showScaleLabel", true);
}

function showReadout(settings: CrossExchangeOpenInterestSettings): boolean {
  return settingEnabled(settings, "showReadout", "showScaleLabel", true);
}

function modeLabel(mode: CrossExchangeOpenInterestMode): string {
  return mode === "openInterestDeltaUsd" ? "OI Delta" : "Total OI";
}

function formatOiValue(value: number | null | undefined, unit: OpenInterestUnit): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return unit === "base" ? compactNumber(value) : compactUsd(value);
}

function formatAgeMs(ageMs: number): string {
  if (!Number.isFinite(ageMs) || ageMs <= 0) return "0s";
  if (ageMs < 60_000) return `${Math.round(ageMs / 1000)}s`;
  if (ageMs < 3_600_000) return `${Math.round(ageMs / 60_000)}m`;
  return `${Math.round(ageMs / 3_600_000)}h`;
}

function scaleFormatter(unit: OpenInterestUnit): (value: number) => string {
  return unit === "base" ? compactNumber : compactUsd;
}

function valueForMode(
  point: Omit<ChartOpenInterestPoint, "value">,
  mode: CrossExchangeOpenInterestMode,
  unit: OpenInterestUnit,
): number {
  const val = unit === "base"
    ? (mode === "openInterestDeltaUsd" ? point.openInterestDeltaBase : point.openInterestBase)
    : (mode === "openInterestDeltaUsd" ? point.openInterestDeltaUsd : point.openInterestUsd);
  return val === null ? Number.NaN : val;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isInGap(time: number, gaps: readonly OpenInterestGap[] | undefined): boolean {
  if (!gaps || !gaps.length) return false;
  for (const gap of gaps) {
    if (time >= gap.from && time < gap.to) return true;
  }
  return false;
}

function intervalOverlapsGap(start: number, end: number, gaps: readonly OpenInterestGap[] | undefined): boolean {
  if (!gaps || !gaps.length) return false;
  for (const gap of gaps) {
    if (gap.from < end && gap.to > start) return true;
  }
  return false;
}

function effectiveStartBoundary(
  historyStartedAt: number | null | undefined,
  recordingStartedAt: number | null | undefined,
): number | null {
  const hist = finiteOrNull(historyStartedAt);
  const rec = finiteOrNull(recordingStartedAt);
  if (hist !== null && rec !== null) return Math.min(hist, rec);
  return hist ?? rec;
}

type VenueCursorState = {
  venue: OpenInterestVenue;
  sorted: OpenInterestPoint[];
  cursor: number;
  lastSeen: OpenInterestPoint | null;
  startBoundary: number | null;
  gaps: readonly OpenInterestGap[] | undefined;
};

function createVenueCursor(series: OpenInterestVenueSeries): VenueCursorState {
  const sorted = [...series.points].sort((a, b) => a.time - b.time);
  return {
    venue: series.venue,
    sorted,
    cursor: 0,
    lastSeen: null,
    startBoundary: effectiveStartBoundary(series.historyStartedAt, series.recordingStartedAt),
    gaps: series.gaps,
  };
}

function sampleVenueForCandle(
  state: VenueCursorState,
  candleStart: number,
  candleEnd: number,
  asOfTime: number | undefined,
  resolutionMs: number,
  responseGaps: readonly OpenInterestGap[] | undefined,
): { value: number; time: number; hasNewSample: boolean; ageMs: number; stale: boolean } | null {
  const upperBound = asOfTime !== undefined ? Math.min(candleEnd, asOfTime) : candleEnd;

  while (state.cursor < state.sorted.length && state.sorted[state.cursor].time < candleStart) {
    const pt = state.sorted[state.cursor];
    if (!isInGap(pt.time, state.gaps)) {
      state.lastSeen = pt;
    }
    state.cursor++;
  }

  let latestInCandle: OpenInterestPoint | null = null;
  while (state.cursor < state.sorted.length && state.sorted[state.cursor].time < upperBound) {
    const pt = state.sorted[state.cursor];
    if (!isInGap(pt.time, state.gaps)) {
      latestInCandle = pt;
    }
    state.cursor++;
  }

  if (state.startBoundary !== null && candleStart < state.startBoundary) {
    return null;
  }

  if (isInGap(candleStart, state.gaps)) {
    state.lastSeen = null;
    return null;
  }

  if (latestInCandle) {
    state.lastSeen = latestInCandle;
  }

  const chosen = latestInCandle ?? state.lastSeen;
  if (!chosen || !Number.isFinite(chosen.value)) return null;
  if (!latestInCandle) {
    if (state.startBoundary !== null && chosen.time < state.startBoundary) {
      return null;
    }
    if (intervalOverlapsGap(chosen.time, upperBound, state.gaps) || intervalOverlapsGap(chosen.time, upperBound, responseGaps)) {
      state.lastSeen = null;
      return null;
    }
  }

  const elapsedEndMs = Math.max(0, upperBound - chosen.time);
  const maxCarryAgeMs = resolutionMs * 2;
  if (!latestInCandle && elapsedEndMs > maxCarryAgeMs) {
    return null;
  }

  return {
    value: chosen.value,
    time: chosen.time,
    hasNewSample: latestInCandle !== null,
    ageMs: latestInCandle ? 0 : Math.max(0, candleStart - chosen.time),
    stale: !latestInCandle && elapsedEndMs > resolutionMs,
  };
}

export function aggregateOpenInterestToChartCandles(
  ctx: IndicatorDrawContext<CrossExchangeOpenInterestSettings>,
  response: OpenInterestSeriesResponse,
  settings: CrossExchangeOpenInterestSettings,
): ChartOpenInterestPoint[] {
  const [from, to] = ctx.range;
  if (from >= to || ctx.series.length === 0) return [];

  const enabledSet = new Set(selectedVenues(settings));
  const venueCursors = response.venues
    .filter((venueSeries) => enabledSet.has(venueSeries.venue))
    .map(createVenueCursor);

  if (!venueCursors.length) return [];

  const seriesStart = effectiveStartBoundary(response.historyStartedAt, response.recordingStartedAt);
  const asOfTime = ctx.chart?.asOfTime;
  const intervalMs = ctx.series.config.intervalMs;
  const resolutionMs = parseOiResolutionMs(response.resolution, intervalMs);
  const startIndex = Math.max(0, Math.floor(from) - 1);
  const endIndex = Math.min(ctx.series.length, Math.ceil(to) + 1);
  const seedIndex = Math.max(0, startIndex - 1);

  let prevByVenue = new Map<OpenInterestVenue, number>();
  const points: ChartOpenInterestPoint[] = [];

  for (let index = seedIndex; index < endIndex; index++) {
    const bar = ctx.series.at(index);
    if (!bar) continue;
    const candleStart = bar.startTime;
    const candleEnd = bucketEnd(candleStart, intervalMs);

    if (asOfTime !== undefined && candleStart >= asOfTime) {
      break;
    }

    const beforeSeriesStart = seriesStart !== null && candleStart < seriesStart;
    const inResponseGap = isInGap(candleStart, response.gaps);

    const currentByVenue = new Map<OpenInterestVenue, number>();
    // #1564: venues with a new observation inside this candle. A sample carried
    // from an earlier candle (for example 1h data on a 15m chart) is not a new
    // observation, so it must not produce a "zero change" delta.
    const freshVenues = new Set<OpenInterestVenue>();
    let latestTime = candleStart;
    let anyNewSample = false;
    let staleVenueCount = 0;
    let maxSampleAgeMs = 0;

    for (const cursor of venueCursors) {
      const sample = sampleVenueForCandle(
        cursor,
        candleStart,
        candleEnd,
        asOfTime,
        resolutionMs,
        response.gaps,
      );
      if (beforeSeriesStart || inResponseGap || !sample) continue;
      currentByVenue.set(cursor.venue, sample.value);
      if (sample.time > latestTime) latestTime = sample.time;
      if (sample.hasNewSample) {
        anyNewSample = true;
        freshVenues.add(cursor.venue);
      }
      if (sample.stale) staleVenueCount += 1;
      if (sample.ageMs > maxSampleAgeMs) maxSampleAgeMs = sample.ageMs;
    }

    if (beforeSeriesStart || inResponseGap || currentByVenue.size === 0) {
      prevByVenue = new Map();
      continue;
    }

    let totalCoin = 0;
    for (const val of currentByVenue.values()) {
      totalCoin += val;
    }

    let coinDelta = 0;
    let overlapCount = 0;
    for (const [venue, currentVal] of currentByVenue.entries()) {
      if (!freshVenues.has(venue)) continue;
      const prevVal = prevByVenue.get(venue);
      if (prevVal !== undefined && Number.isFinite(prevVal)) {
        coinDelta += currentVal - prevVal;
        overlapCount++;
      }
    }

    prevByVenue = currentByVenue;

    if (index < startIndex) continue;

    const hasDelta = overlapCount > 0;
    const closePrice = Number.isFinite(bar.close) ? bar.close : 0;
    const openInterestUsd = totalCoin * closePrice;
    const openInterestDeltaBase = hasDelta ? coinDelta : null;
    const openInterestDeltaUsd = hasDelta ? coinDelta * closePrice : null;
    const hasData = settings.mode === "openInterestDeltaUsd"
      ? hasDelta
      : (anyNewSample || currentByVenue.size > 0);

    const base = {
      index,
      candleStart,
      candleEnd,
      time: latestTime,
      openInterestUsd,
      openInterestDeltaUsd,
      openInterestBase: totalCoin,
      openInterestDeltaBase,
      hasData,
      hasDelta,
      overlapVenueCount: overlapCount,
      stale: staleVenueCount > 0,
      staleVenueCount,
      maxSampleAgeMs,
    };

    points.push({
      ...base,
      value: valueForMode(base, settings.mode, settings.unit),
    });
  }

  return points;
}

function rangeForPoints(
  points: ChartOpenInterestPoint[],
  mode: CrossExchangeOpenInterestMode,
): { min: number; max: number; baseline?: number } {
  const baseline = mode === "openInterestDeltaUsd" ? 0 : undefined;
  let min = baseline ?? Infinity;
  let max = baseline ?? -Infinity;
  for (const point of points) {
    if (!Number.isFinite(point.value)) continue;
    min = Math.min(min, point.value);
    max = Math.max(max, point.value);
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, max: 1, baseline };
  if (!(max > min)) {
    const pad = Math.max(1, Math.abs(max) * 0.01);
    min -= pad;
    max += pad;
  }
  return { min, max, baseline };
}

function isVenueInstantOnly(venueSeries: OpenInterestVenueSeries): boolean {
  if (venueSeries.source === "instant-only") return true;
  return (
    venueSeries.venue === "hyperliquid"
    && venueSeries.source !== "backend"
    && finiteOrNull(venueSeries.historyStartedAt) === null
    && venueSeries.points.length <= 1
  );
}

function buildVenueMeta(
  venues: readonly OpenInterestVenueSeries[],
  selected: readonly OpenInterestVenue[],
): OpenInterestVenueMeta[] {
  const selectedSet = new Set(selected);
  return venues
    .filter((v) => selectedSet.has(v.venue))
    .map((v) => ({
      venue: v.venue,
      historyStartedAt: finiteOrNull(v.historyStartedAt),
      recordingStartedAt: finiteOrNull(v.recordingStartedAt),
      source: v.source,
      instantOnly: isVenueInstantOnly(v),
    }));
}

function prepareCrossExchangeOpenInterestData(
  ctx: IndicatorDrawContext<CrossExchangeOpenInterestSettings>,
): CrossExchangeOpenInterestData {
  const settings = normalizeCrossExchangeOpenInterestSettings(ctx.settings);
  const venues = selectedVenues(settings);

  const emptyMeta = (interval: string): CrossExchangeOpenInterestMeta => ({
    interval,
    mode: settings.mode,
    unit: settings.unit,
    truncated: false,
    recordingStartedAt: null,
    historyStartedAt: null,
    venues: [],
    activeVenueCount: 0,
    selectedVenueCount: venues.length,
    hasInstantOnlyVenue: false,
  });

  if (!ctx.instance.visible) {
    return {
      status: "hidden",
      points: [],
      range: { min: 0, max: 1 },
      meta: emptyMeta(ctx.chart?.timeframe ?? ""),
      message: "gizli",
    };
  }

  const chart = ctx.chart;
  if (!chart) {
    return {
      status: "error",
      points: [],
      range: { min: 0, max: 1 },
      meta: emptyMeta(""),
      message: "chart context yok",
      error: "chart context yok",
    };
  }

  if (venues.length === 0) {
    const msg = trText(
      "indicator.crossExchangeOpenInterest.noExchangeSelected",
      "OI için en az bir borsa seçilmelidir",
    );
    return {
      status: "no-data",
      points: [],
      range: { min: 0, max: 1 },
      meta: emptyMeta(chart.timeframe),
      message: msg,
    };
  }

  const requestFn = indicatorDataSource().requestOpenInterestSeries;
  if (!requestFn) {
    const msg = trText("indicator.crossExchangeOpenInterest.unrecorded", "OI kaydı yok (bu market kaydedilmiyor)");
    return {
      status: "no-data",
      points: [],
      range: { min: 0, max: 1 },
      meta: emptyMeta(chart.timeframe),
      message: msg,
    };
  }

  const requestTf = resolveIndicatorRequestTimeframe(chart.timeframe, chart.intervalMs);
  if (!requestTf) {
    return {
      status: "unsupported",
      points: [],
      range: { min: 0, max: 1 },
      meta: emptyMeta(chart.timeframe),
      message: `Unsupported timeframe for Open Interest: ${chart.timeframe}`,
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
      range: { min: 0, max: 1 },
      meta: emptyMeta(chart.timeframe),
      message: "yukleniyor...",
    };
  }

  if (state.status === "unsupported") {
    const msg = state.message || trText("indicator.crossExchangeOpenInterest.unrecorded", "OI kaydı yok (bu market kaydedilmiyor)");
    return {
      status: "no-data",
      points: [],
      range: { min: 0, max: 1 },
      meta: emptyMeta(chart.timeframe),
      message: msg,
    };
  }

  if (state.status === "error") {
    return {
      status: "error",
      points: [],
      range: { min: 0, max: 1 },
      meta: emptyMeta(chart.timeframe),
      message: state.message,
      error: state.message,
    };
  }

  const response = state.data;
  const venueMeta = buildVenueMeta(response.venues, venues);
  const hasInstantOnlyVenue = venueMeta.some((v) => v.instantOnly);
  const meta: CrossExchangeOpenInterestMeta = {
    interval: response.resolution || chart.timeframe,
    mode: settings.mode,
    unit: settings.unit,
    truncated: response.truncated === true,
    recordingStartedAt: finiteOrNull(response.recordingStartedAt),
    historyStartedAt: finiteOrNull(response.historyStartedAt),
    venues: venueMeta,
    activeVenueCount: venueMeta.length,
    selectedVenueCount: venues.length,
    hasInstantOnlyVenue,
  };

  const intervalMs = ctx.chart?.intervalMs ?? ctx.series.config.intervalMs;

  if (response.status === "unsupported") {
    const msg = response.message || trText("indicator.crossExchangeOpenInterest.unrecorded", "OI kaydı yok (bu market kaydedilmiyor)");
    return {
      status: "no-data",
      points: [],
      range: { min: 0, max: 1 },
      meta,
      message: msg,
    };
  }

  if (response.status === "no-data" || response.venues.length === 0) {
    const msg = response.message || emptyRangeMessage(response, venues, intervalMs);
    return {
      status: "no-data",
      points: [],
      range: { min: 0, max: 1 },
      meta,
      message: msg,
    };
  }

  const [fromIdx, toIdx] = ctx.range;
  const startIndex = Math.max(0, Math.floor(fromIdx) - 1);
  const endIndex = Math.min(ctx.series.length, Math.ceil(toIdx) + 1);
  const firstCandleStart = endIndex > startIndex ? (ctx.series.at(startIndex)?.startTime ?? "") : "";
  const lastCandleStart = endIndex > startIndex ? (ctx.series.at(endIndex - 1)?.startTime ?? "") : "";

  const oiRevision = buildOiSeriesRevisionKey(response, venues);
  const viewKey = [
    ctx.instance.id,
    chart.market,
    ctx.series.structureRevision,
    ctx.series.resetEpoch,
    ctx.series.length,
    ctx.series.config.intervalMs,
    ctx.chart?.asOfTime ?? "",
    startIndex,
    endIndex,
    firstCandleStart,
    lastCandleStart,
    oiRevision,
    response.truncated === true ? "trunc" : "full",
    settings.mode,
    settings.unit,
  ].join("|");

  const seriesCache = cacheForSeries(ctx.series);
  const cached = seriesCache.get(viewKey);
  if (cached) {
    if (cached.seriesRevision === ctx.series.revision) {
      return cached.prepared;
    }
    if (cached.nonTailRevision === ctx.series.nonTailRevision) {
      if (cached.prepared.status !== "ok" || cached.prepared.points.length === 0 || settings.unit === "base") {
        cached.seriesRevision = ctx.series.revision;
        return cached.prepared;
      }
      const tailIdx = ctx.series.length - 1;
      const lastPoint = cached.prepared.points[cached.prepared.points.length - 1]!;
      if (lastPoint.index !== tailIdx) {
        cached.seriesRevision = ctx.series.revision;
        return cached.prepared;
      }
      const tailBar = ctx.series.at(tailIdx);
      const closePrice = tailBar && Number.isFinite(tailBar.close) ? tailBar.close : 0;
      if (closePrice === cached.lastBarClose) {
        cached.seriesRevision = ctx.series.revision;
        return cached.prepared;
      }
      const nextPoints = cached.prepared.points.slice();
      const updatedBase = {
        ...lastPoint,
        openInterestUsd: lastPoint.openInterestBase * closePrice,
        openInterestDeltaUsd: lastPoint.openInterestDeltaBase !== null
          ? lastPoint.openInterestDeltaBase * closePrice
          : null,
      };
      nextPoints[nextPoints.length - 1] = {
        ...updatedBase,
        value: valueForMode(updatedBase, settings.mode, settings.unit),
      };
      const nextPrepared: CrossExchangeOpenInterestData = {
        ...cached.prepared,
        points: nextPoints,
        range: rangeForPoints(nextPoints, settings.mode),
      };
      cached.prepared = nextPrepared;
      cached.seriesRevision = ctx.series.revision;
      cached.nonTailRevision = ctx.series.nonTailRevision;
      cached.lastBarClose = closePrice;
      return rememberPreparedEntry(ctx.series, viewKey, cached);
    }
  }

  const tailIdx = ctx.series.length - 1;
  const tailBar = tailIdx >= 0 ? ctx.series.at(tailIdx) : undefined;
  const tailClose = tailBar && Number.isFinite(tailBar.close) ? tailBar.close : 0;

  const resolutionMs = parseOiResolutionMs(response.resolution, intervalMs);
  const points = aggregateOpenInterestToChartCandles(ctx, response, settings);
  if (!points.length) {
    return rememberPreparedEntry(ctx.series, viewKey, {
      prepared: {
        status: "no-data",
        points: [],
        range: { min: 0, max: 1 },
        meta: { ...meta, stalePointCount: 0, hasStaleData: false, maxSampleAgeMs: 0, latestSampleAgeMs: null, resolutionMs },
        message: emptyRangeMessage(response, venues, intervalMs),
      },
      seriesRevision: ctx.series.revision,
      nonTailRevision: ctx.series.nonTailRevision,
      lastBarClose: tailClose,
    });
  }

  let stalePointCount = 0;
  let maxSampleAgeMs = 0;
  for (const pt of points) {
    if (pt.stale) stalePointCount += 1;
    if (pt.maxSampleAgeMs > maxSampleAgeMs) maxSampleAgeMs = pt.maxSampleAgeMs;
  }
  const enrichedMeta: CrossExchangeOpenInterestMeta = {
    ...meta,
    stalePointCount,
    hasStaleData: stalePointCount > 0,
    maxSampleAgeMs,
    latestSampleAgeMs: points[points.length - 1]?.maxSampleAgeMs ?? null,
    resolutionMs,
  };

  return rememberPreparedEntry(ctx.series, viewKey, {
    prepared: {
      status: "ok",
      points,
      range: rangeForPoints(points, settings.mode),
      meta: enrichedMeta,
    },
    seriesRevision: ctx.series.revision,
    nonTailRevision: ctx.series.nonTailRevision,
    lastBarClose: tailClose,
  });
}

function asCrossExchangeOpenInterestData(prepared: IndicatorPreparedData | undefined): CrossExchangeOpenInterestData {
  if (prepared?.points && prepared.range && prepared.meta) return prepared as CrossExchangeOpenInterestData;
  return {
    status: "no-data",
    points: [],
    range: { min: 0, max: 1 },
    meta: {
      interval: "",
      mode: "openInterestDeltaUsd",
      unit: "usd",
      truncated: false,
      recordingStartedAt: null,
      historyStartedAt: null,
      venues: [],
      activeVenueCount: 0,
      selectedVenueCount: 4,
      hasInstantOnlyVenue: false,
    },
    message: prepared?.message ?? prepared?.error ?? "bu gorunumde veri yok",
  };
}

function pointX(ctx: IndicatorDrawContext<CrossExchangeOpenInterestSettings>, point: ChartOpenInterestPoint): number {
  return ctx.view.xOfIndex(point.index) + ctx.view.colWidth / 2;
}

function focusPoint(data: CrossExchangeOpenInterestData, index: number | null): ChartOpenInterestPoint | null {
  if (!data.points.length) return null;
  if (index !== null) return findPointByIndex(data.points, index);
  return findLastPointWithData(data.points);
}

function formatCrossExchangeOpenInterestReadout(
  ctx: IndicatorDrawContext<CrossExchangeOpenInterestSettings>,
  data: CrossExchangeOpenInterestData,
  point: ChartOpenInterestPoint,
  isLast: boolean,
): IndicatorReadout {
  const unit: OpenInterestUnit = data.meta.unit === "base" ? "base" : "usd";
  const intervalMs = ctx.chart?.intervalMs ?? ctx.series.config.intervalMs;
  const totalValue = unit === "base" && Number.isFinite(point.openInterestBase)
    ? point.openInterestBase
    : point.openInterestUsd;
  const deltaValue = unit === "base"
    ? (typeof point.openInterestDeltaBase === "number" && Number.isFinite(point.openInterestDeltaBase) ? point.openInterestDeltaBase : null)
    : (typeof point.openInterestDeltaUsd === "number" && Number.isFinite(point.openInterestDeltaUsd) ? point.openInterestDeltaUsd : null);
  const deltaAvailable = point.hasDelta !== undefined ? point.hasDelta : deltaValue !== null;
  const primaryValue = point.hasData !== false && Number.isFinite(point.value) ? point.value : null;

  const items: IndicatorReadout["items"] = [
    { label: modeLabel(data.meta.mode), value: formatOiValue(primaryValue, unit) },
    { label: "OI", value: formatOiValue(totalValue, unit) },
    { label: "dOI", value: formatOiValue(deltaAvailable ? deltaValue : null, unit) },
  ];

  const venueCount = data.meta.activeVenueCount ?? 0;
  if (venueCount > 0) {
    items.push({ label: "venues", value: String(venueCount) });
  }

  if (point.stale) {
    items.push({
      label: trText("indicator.crossExchangeOpenInterest.stale", "stale"),
      value: formatAgeMs(point.maxSampleAgeMs ?? 0),
    });
  }

  const venueList = Array.isArray(data.meta.venues) ? data.meta.venues : [];
  const hlVenue = venueList.find((v) => v.venue === "hyperliquid");
  if (hlVenue?.instantOnly) {
    items.push({ label: "HL", value: trText("indicator.crossExchangeOpenInterest.instantOnly", "instant-only") });
  }

  return {
    title: isLast ? "Last" : "*",
    time: tzDateTimeHud(point.candleStart, intervalMs),
    items,
  };
}

function crossExchangeOpenInterestReadout(
  ctx: IndicatorDrawContext<CrossExchangeOpenInterestSettings>,
  prepared: IndicatorPreparedData,
  index: number | null,
): IndicatorReadout | null {
  const data = asCrossExchangeOpenInterestData(prepared);
  const point = focusPoint(data, index);
  if (!point) return null;
  return formatCrossExchangeOpenInterestReadout(ctx, data, point, index === null);
}

function drawStatus(ctx: IndicatorDrawContext<CrossExchangeOpenInterestSettings>, data: CrossExchangeOpenInterestData): boolean {
  if (data.status === "hidden") {
    drawIndicatorMessage(ctx, data.message ?? "gizli");
    return true;
  }
  if (data.status === "loading") {
    drawIndicatorMessage(ctx, data.message ?? "yukleniyor...");
    return true;
  }
  if (data.status === "error") {
    drawIndicatorMessage(ctx, data.message ?? data.error ?? "OI verisi yuklenemedi", uiColor.sell);
    return true;
  }
  if (data.status === "unsupported" || data.status === "no-data") {
    drawIndicatorMessage(
      ctx,
      data.message ?? trText("indicator.crossExchangeOpenInterest.noDataInRange", "Bu aralıkta OI verisi yok"),
      indicatorWarningMessageColor,
    );
    return true;
  }
  return false;
}

function findBoundaryIndex(
  ctx: IndicatorDrawContext<CrossExchangeOpenInterestSettings>,
  boundaryTime: number,
): number | null {
  if (!ctx.series || ctx.series.length === 0) return null;
  const [from, to] = ctx.range;
  const start = Math.max(0, Math.floor(from));
  const end = Math.min(ctx.series.length - 1, Math.ceil(to));
  for (let i = start; i <= end; i++) {
    const bar = ctx.series.at(i);
    if (bar && bar.startTime >= boundaryTime) {
      return i;
    }
  }
  return null;
}

function drawStartBoundary(
  ctx: IndicatorDrawContext<CrossExchangeOpenInterestSettings>,
  data: CrossExchangeOpenInterestData,
  top: number,
  bottom: number,
): void {
  const boundaryTime = data.meta.historyStartedAt ?? data.meta.recordingStartedAt;
  if (boundaryTime === null || boundaryTime === undefined || !Number.isFinite(boundaryTime)) return;
  const boundaryIndex = findBoundaryIndex(ctx, boundaryTime);
  if (boundaryIndex === null) return;

  const x = ctx.view.xOfIndex(boundaryIndex);
  const { ctx: canvas, view } = ctx;
  if (x < view.area.left || x > view.area.left + view.area.width) return;

  canvas.save();
  canvas.strokeStyle = uiColor.separatorStrong;
  canvas.lineWidth = 1;
  canvas.setLineDash([4, 4]);
  canvas.beginPath();
  canvas.moveTo(x, top);
  canvas.lineTo(x, bottom);
  canvas.stroke();
  canvas.restore();

  const intervalMs = ctx.chart?.intervalMs ?? ctx.series.config.intervalMs;
  const timeText = tzDateTimeHud(boundaryTime, intervalMs);
  const labelKey = data.meta.historyStartedAt !== null && data.meta.historyStartedAt !== undefined
    ? "indicator.crossExchangeOpenInterest.historyStarted"
    : "indicator.crossExchangeOpenInterest.recordingStarted";
  const label = trText(labelKey, `Start: ${timeText}`, { time: timeText });
  drawIndicatorBadge(canvas, label, x + 4, top + 12, {
    color: uiColor.info,
    align: "left",
    maxWidth: 220,
  });
}

function drawCrossExchangeOpenInterest(
  ctx: IndicatorDrawContext<CrossExchangeOpenInterestSettings>,
  prepared?: IndicatorPreparedData,
): void {
  const { ctx: canvas, view, rect } = ctx;
  const settings = normalizeCrossExchangeOpenInterestSettings(ctx.settings);
  const data = asCrossExchangeOpenInterestData(prepared ?? prepareCrossExchangeOpenInterestData(ctx));
  if (drawStatus(ctx, data)) return;

  const { top, bottom } = panePlotBounds(rect, 32, 5);
  const mode = data.meta.mode;
  const unit: OpenInterestUnit = data.meta.unit === "base" ? "base" : "usd";
  const formatter = scaleFormatter(unit);
  const displayRange = indicatorDisplayRange(settings, data.range.min, data.range.max);
  const scale = createIndicatorScale({
    mode: mode === "openInterestDeltaUsd" ? "signed-zero" : (unit === "base" ? "linear" : "usd"),
    min: displayRange.min,
    max: displayRange.max,
    baseline: data.range.baseline,
    formatter,
    displayMode: indicatorDisplayScaleMode(settings),
    paddingFraction: 0.08,
  }, { top, bottom });

  if (mode === "openInterestDeltaUsd" && scale.contains(0)) {
    const zeroY = scale.y(0);
    canvas.save();
    canvas.strokeStyle = settings.baselineColor || uiColor.separatorStrong;
    canvas.beginPath();
    canvas.moveTo(view.area.left, zeroY);
    canvas.lineTo(view.area.left + view.area.width, zeroY);
    canvas.stroke();
    canvas.restore();
  }

  drawStartBoundary(ctx, data, top, bottom);

  canvas.save();
  canvas.lineJoin = "round";
  canvas.lineCap = "round";
  canvas.lineWidth = Math.max(1, settings.lineWidth || 1.5);
  if (mode === "openInterestDeltaUsd") {
    const zeroY = scale.contains(0) ? scale.y(0) : bottom;
    const barWidth = Math.max(1, Math.min(view.colWidth * 0.58, 18));
    for (const point of data.points) {
      if (!point.hasData || !Number.isFinite(point.value)) continue;
      const y = scale.y(point.value);
      canvas.fillStyle = point.value >= 0
        ? settings.positiveColor || uiColor.buy
        : settings.negativeColor || uiColor.sell;
      canvas.globalAlpha = 0.82;
      canvas.fillRect(pointX(ctx, point) - barWidth / 2, Math.min(y, zeroY), barWidth, Math.max(1, Math.abs(zeroY - y)));
    }
    canvas.globalAlpha = 1;
  } else {
    canvas.strokeStyle = settings.lineColor || openInterestLineColorDefault;
    canvas.beginPath();
    let drawing = false;
    let prevIndex = -2;
    for (const point of data.points) {
      if (!point.hasData || !Number.isFinite(point.value)) {
        drawing = false;
        continue;
      }
      const x = pointX(ctx, point);
      const y = scale.y(point.value);
      if (!drawing || point.index !== prevIndex + 1) {
        canvas.moveTo(x, y);
        drawing = true;
      } else {
        canvas.lineTo(x, y);
      }
      prevIndex = point.index;
    }
    canvas.stroke();
  }
  canvas.restore();

  if (settings.showAxisTicks) drawIndicatorAxisTicks(ctx, scale, top, bottom);

  const lastPoint = focusPoint(data, null);
  if (showLastValueLabel(settings) && lastPoint && lastPoint.hasData && Number.isFinite(lastPoint.value)) {
    const labelColor = mode === "openInterestDeltaUsd"
      ? lastPoint.value >= 0 ? settings.positiveColor : settings.negativeColor
      : settings.lineColor;
    const y = Math.max(top + 9, Math.min(bottom - 9, scale.y(lastPoint.value)));
    drawIndicatorLastValueLabel(ctx, { text: scale.format(lastPoint.value), color: labelColor || openInterestLineColorDefault, y });
  }
}

function drawCrossExchangeOpenInterestInteraction(
  ctx: IndicatorDrawContext<CrossExchangeOpenInterestSettings>,
  prepared?: IndicatorPreparedData,
): void {
  const { ctx: canvas, rect } = ctx;
  const settings = normalizeCrossExchangeOpenInterestSettings(ctx.settings);
  const data = asCrossExchangeOpenInterestData(prepared ?? prepareCrossExchangeOpenInterestData(ctx));
  if (data.status !== "ok") return;

  const { top, bottom } = panePlotBounds(rect, 32, 5);
  const hoveredPoint = ctx.crosshair?.visible
    ? findPointByIndex(data.points, Math.floor(ctx.view.indexOfX(ctx.crosshair.x)))
    : null;
  const hoverIndex = hoveredPoint ? hoveredPoint.index : null;
  const focus = hoveredPoint ?? findLastPointWithData(data.points);

  if (showReadout(settings) && focus) {
    const readout = formatCrossExchangeOpenInterestReadout(ctx, data, focus, hoverIndex === null);
    drawIndicatorReadout(ctx, indicatorReadoutToText(readout));
  }

  const mode = data.meta.mode;
  const unit: OpenInterestUnit = data.meta.unit === "base" ? "base" : "usd";
  const displayRange = indicatorDisplayRange(settings, data.range.min, data.range.max);
  const scale = createIndicatorScale({
    mode: mode === "openInterestDeltaUsd" ? "signed-zero" : (unit === "base" ? "linear" : "usd"),
    min: displayRange.min,
    max: displayRange.max,
    baseline: data.range.baseline,
    formatter: scaleFormatter(unit),
    displayMode: indicatorDisplayScaleMode(settings),
    paddingFraction: 0.08,
  }, { top, bottom });

  if (hoverIndex !== null && focus) drawHoveredVerticalGuide(canvas, pointX(ctx, focus), top, bottom);
  drawIndicatorCrosshairValueLabel(ctx, scale, top, bottom);
}

function crossExchangeOpenInterestHeaderLabel(ctx: {
  settings: CrossExchangeOpenInterestSettings;
  chart?: { timeframe: string };
  prepared?: IndicatorPreparedData;
}): string {
  const settings = normalizeCrossExchangeOpenInterestSettings(ctx.settings);
  const timeframe = ctx.chart?.timeframe ? ` ${ctx.chart.timeframe}` : "";
  const meta = ctx.prepared?.meta as CrossExchangeOpenInterestMeta | undefined;
  const interval = meta?.interval || ctx.chart?.timeframe || "";
  const unitLabel = settings.unit === "base" ? "BASE" : "USD";
  const parts = [`Cross OI${timeframe}`, modeLabel(settings.mode), unitLabel];
  if (interval) parts.push(`src ${interval}`);
  parts.push(`${selectedVenues(settings).length}ex`);
  if (meta?.hasInstantOnlyVenue) {
    parts.push(`HL ${trText("indicator.crossExchangeOpenInterest.instantOnly", "instant-only")}`);
  }
  if (meta?.truncated) parts.push("truncated");
  return parts.join(" | ");
}

export const crossExchangeOpenInterestIndicatorDefinition: IndicatorDefinition<CrossExchangeOpenInterestSettings> = {
  type: "cross-exchange-open-interest",
  name: "Cross-Exchange OI",
  category: "derivatives",
  defaultPane: "separate",
  canOverlay: false,
  defaultPlacement: "separate-pane",
  supportedPlacements: ["separate-pane"],
  paneHeight: 120,
  defaultSettings: () => ({
    mode: "openInterestDeltaUsd",
    unit: "usd",
    lineWidth: 2,
    lineColor: openInterestLineColorDefault,
    positiveColor: uiColor.buy,
    negativeColor: uiColor.sell,
    baselineColor: uiColor.separatorStrong,
    showScaleLabel: true,
    showLastValueLabel: true,
    showReadout: true,
    showAxisTicks: true,
    showPlotLabel: true,
    exchanges: structuredClone(DEFAULT_EXCHANGES),
  }),
  settingsSchema: {
    sections: [
      {
        title: "Data",
        titleKey: "indicator.common.section.data",
        fields: [
          {
            kind: "select",
            key: "mode",
            label: "Mode",
            labelKey: "indicator.common.mode",
            requiresRecalc: true,
            options: [
              { label: "OI Delta", value: "openInterestDeltaUsd", labelKey: "indicator.crossExchangeOpenInterest.mode.delta" },
              { label: "Total OI", value: "openInterestUsd", labelKey: "indicator.crossExchangeOpenInterest.mode.total" },
            ],
          },
          {
            kind: "select",
            key: "unit",
            label: "Unit",
            labelKey: "indicator.common.unit",
            requiresRecalc: true,
            options: [
              { label: "USD", value: "usd", labelKey: "indicator.crossExchangeOpenInterest.unit.usd" },
              { label: "Base (Coin)", value: "base", labelKey: "indicator.crossExchangeOpenInterest.unit.base" },
            ],
          },
          { kind: "exchange-matrix", key: "exchangeMatrix", label: "Aggregate Exchanges", labelKey: "indicator.common.aggregateExchanges", requiresRecalc: true },
        ],
      },
      {
        title: "Display",
        titleKey: "indicator.common.section.display",
        fields: [
          { kind: "number", key: "lineWidth", label: "Line Thickness", labelKey: "indicator.common.lineWidth", min: 1, max: 8, step: 0.5 },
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
          { kind: "color", key: "lineColor", label: "OI Line Color", labelKey: "indicator.crossExchangeOpenInterest.lineColor" },
          { kind: "color", key: "positiveColor", label: "Positive Delta Color", labelKey: "indicator.common.positiveDeltaColor" },
          { kind: "color", key: "negativeColor", label: "Negative Delta Color", labelKey: "indicator.common.negativeDeltaColor" },
          { kind: "color", key: "baselineColor", label: "Baseline Color", labelKey: "indicator.common.baselineColor" },
        ],
      },
    ],
  },
  getHeaderLabel: crossExchangeOpenInterestHeaderLabel,
  prepareData: prepareCrossExchangeOpenInterestData,
  getReadout: crossExchangeOpenInterestReadout,
  drawSubPane: drawCrossExchangeOpenInterest,
  drawInteraction: drawCrossExchangeOpenInterestInteraction,
};
