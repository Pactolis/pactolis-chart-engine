import { BoundedCache } from "../../../core/cache/boundedCache.js";
import { trText } from "../../../core/chartLocaleFallbacks.js";
import { evaluateWeightedPercentile } from "../../../core/analysis/rollingPercentile.js";
import { DAY_MS, DEFAULT_ZSCORE_MIN_SPAN_MS } from "../../../core/analysis/rollingZScore.js";
import { bucketEnd } from "../../../core/time.js";
import { tzDateTimeHud } from "../../../core/tzFormat.js";
import type {
  FundingVenue,
  VenueFundingResponse,
  VenueFundingSeries,
  VenueFundingSeriesState,
  VenueFundingSettledPoint,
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
import { createIndicatorScale, indicatorDisplayRange, indicatorDisplayScaleMode } from "../scale/indicatorScale.js";
import { uiColor, indicatorWarningMessageColor, fundingPredictedColorDefault } from "../../../core/ui/seriesPalette.js";
import { findLastPointWithData, findPointByIndex } from "./pointLookup.js";

export const FUNDING_VENUES: readonly FundingVenue[] = ["binancef", "bybitf", "okxf", "hyperliquid"];
const FUNDING_VENUE_SET = new Set<string>(FUNDING_VENUES);
const HOUR_MS = 3_600_000;

export type FundingRegimeMode = "zScore" | "percentile" | "fundingRate" | "predictedFundingRate" | "spread";
export type FundingZSource = "aggregate" | "venues";

export interface FundingRegimeSettings extends IndicatorSettings {
  mode: FundingRegimeMode;
  zWindowDays: number;
  zThreshold: number;
  zSource: FundingZSource;
  lineWidth: number;
  zScoreColor: string;
  thresholdColor: string;
  fundingColor: string;
  predictedColor: string;
  spreadColor: string;
  baselineColor: string;
  showScaleLabel?: boolean;
  showLastValueLabel?: boolean;
  showReadout?: boolean;
  showAxisTicks?: boolean;
  showPlotLabel: boolean;
  exchanges: Record<string, boolean>;
}

const DEFAULT_VENUES: Record<FundingVenue, boolean> = {
  binancef: true,
  bybitf: true,
  okxf: true,
  hyperliquid: true,
};

export function migrateFundingExchanges(
  exchanges: Record<string, boolean> | undefined | null,
): Record<FundingVenue, boolean> {
  if (!exchanges || typeof exchanges !== "object") {
    return { ...DEFAULT_VENUES };
  }
  const migrated: Record<FundingVenue, boolean> = {
    binancef: Boolean(exchanges.binancef),
    bybitf: Boolean(exchanges.bybitf),
    okxf: Boolean(exchanges.okxf),
    hyperliquid: Boolean(exchanges.hyperliquid),
  };
  const anyEnabled = FUNDING_VENUES.some((venue) => migrated[venue]);
  if (!anyEnabled) {
    return { ...DEFAULT_VENUES };
  }
  return migrated;
}

export function activeFundingVenues(exchanges: Record<string, boolean> | undefined | null): FundingVenue[] {
  const migrated = migrateFundingExchanges(exchanges);
  return FUNDING_VENUES.filter((venue) => migrated[venue]);
}

type ChartFundingPoint = {
  index: number;
  candleStart: number;
  candleEnd: number;
  time: number;
  fundingRate: number;
  predictedFundingRate: number;
  spread: number;
  zScore: number;
  percentile: number;
  windowMean: number;
  value: number;
  hasData: boolean;
  insufficientData: boolean;
};

export type FundingRegimeMeta = Record<string, unknown> & {
  interval: string;
  mode: FundingRegimeMode;
  truncated: boolean;
  activeVenues: FundingVenue[];
  excludedVenues: FundingVenue[];
  source: string;
  insufficientData: boolean;
  zWindowDays: number;
  zThreshold: number;
  zSource: FundingZSource;
  zSampleCount?: number;
  zEffectiveSamples?: number;
  zSpanMs?: number;
  zFallbackToVenues?: boolean;
};

type FundingRegimeData = IndicatorPreparedData<ChartFundingPoint, FundingRegimeMeta> & {
  points: ChartFundingPoint[];
  range: { min: number; max: number; baseline: number };
  meta: FundingRegimeMeta;
};

interface HourlyAlignedFunding {
  t: number;
  fundingRate: number;
  predictedFundingRate: number;
  spread: number;
  isEvent?: boolean;
  isLiveOnly?: boolean;
  eventDurationMs?: number;
}

interface HourlyZFunding extends HourlyAlignedFunding {
  zScore: number;
  percentile: number;
  windowMean: number;
  insufficientData: boolean;
  percentileInsufficientData?: boolean;
  sampleCount?: number;
  effectiveSamples?: number;
  spanMs?: number;
}

const MIN_EFFECTIVE_Z_SAMPLES = 14;
const MAX_EVENT_DURATION_MS = 24 * HOUR_MS;

interface NativeFundingEntry {
  hourlyZ: HourlyZFunding[];
  zFallbackToVenues: boolean;
}

interface NativeFundingReplayEntry extends NativeFundingEntry {
  approxBytes: number;
}

interface FundingNativeCacheBucket {
  live: Map<string, NativeFundingEntry>;
  replay: Map<string, NativeFundingReplayEntry>;
  replayBytes: number;
}

const MAX_FUNDING_LIVE_ENTRIES = 8;
const MAX_FUNDING_REPLAY_ENTRIES = 8;
const MAX_FUNDING_REPLAY_BYTES = 4 * 1024 * 1024;
const APPROX_FUNDING_POINT_BYTES = 176;

const preparedCache = new BoundedCache<FundingRegimeData>({ maxEntries: 64, ttlMs: 60 * 60_000 });
let nativeFundingZCache = new WeakMap<object, FundingNativeCacheBucket>();
let nativeFundingComputeCount = 0;
let nativeFundingCacheHitCount = 0;
let nativeFundingLiveEntries = 0;
let nativeFundingReplayEntries = 0;
let nativeFundingReplayBytes = 0;
let fundingCacheGeneration = 0;

function estimateFundingNativeBytes(hourlyZ: readonly HourlyZFunding[]): number {
  return 64 + hourlyZ.length * APPROX_FUNDING_POINT_BYTES;
}

const fundingBucketRegistry = typeof FinalizationRegistry !== "undefined"
  ? new FinalizationRegistry<{ bucket: FundingNativeCacheBucket; generation: number }>((held) => {
      if (held.generation !== fundingCacheGeneration) return;
      nativeFundingLiveEntries = Math.max(0, nativeFundingLiveEntries - held.bucket.live.size);
      nativeFundingReplayEntries = Math.max(0, nativeFundingReplayEntries - held.bucket.replay.size);
      nativeFundingReplayBytes = Math.max(0, nativeFundingReplayBytes - held.bucket.replayBytes);
    })
  : null;

export function getFundingRegimeNativeCacheStats(): {
  computes: number;
  hits: number;
  liveEntries: number;
  replayEntries: number;
  replayBytes: number;
} {
  return {
    computes: nativeFundingComputeCount,
    hits: nativeFundingCacheHitCount,
    liveEntries: nativeFundingLiveEntries,
    replayEntries: nativeFundingReplayEntries,
    replayBytes: nativeFundingReplayBytes,
  };
}

export function resetFundingRegimeCachesForTests(): void {
  preparedCache.clear();
  fundingCacheGeneration += 1;
  nativeFundingZCache = new WeakMap<object, FundingNativeCacheBucket>();
  nativeFundingComputeCount = 0;
  nativeFundingCacheHitCount = 0;
  nativeFundingLiveEntries = 0;
  nativeFundingReplayEntries = 0;
  nativeFundingReplayBytes = 0;
}

function rememberPreparedData(key: string, value: FundingRegimeData): FundingRegimeData {
  preparedCache.set(key, value);
  return value;
}

function showLastValueLabel(settings: FundingRegimeSettings): boolean {
  return settingEnabled(settings, "showLastValueLabel", "showScaleLabel", true);
}

function showReadout(settings: FundingRegimeSettings): boolean {
  return settingEnabled(settings, "showReadout", "showScaleLabel", true);
}

function clampZWindowDays(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 30;
  return Math.max(7, Math.min(90, Math.round(num)));
}

function clampZThreshold(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 2;
  return Math.max(0.5, Math.min(5, num));
}

function modeLabel(mode: FundingRegimeMode): string {
  if (mode === "zScore") return "Z-Score";
  if (mode === "percentile") return trText("indicator.fundingRegime.mode.percentile", "Yüzdelik");
  if (mode === "predictedFundingRate") return "Anlik tahmin";
  if (mode === "spread") return "Anlik - Son odenen";
  return "Odenmis";
}

function valueForMode(point: Omit<ChartFundingPoint, "value">, mode: FundingRegimeMode): number {
  if (mode === "zScore") return point.zScore;
  if (mode === "percentile") return point.percentile;
  if (mode === "predictedFundingRate") return point.predictedFundingRate;
  if (mode === "spread") return point.spread;
  return point.fundingRate;
}

function formatFundingRate(value: number): string {
  if (!Number.isFinite(value)) return "n/a";
  const abs = Math.abs(value);
  if (abs >= 10) return `${value.toFixed(2)}%`;
  if (abs >= 1) return `${value.toFixed(3)}%`;
  return `${value.toFixed(4)}%`;
}

function formatZScore(value: number): string {
  if (!Number.isFinite(value)) return "n/a";
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)}σ`;
}

function formatPercentile(value: number): string {
  if (!Number.isFinite(value)) return "n/a";
  return Math.abs(value - Math.round(value)) < 1e-6 ? `${Math.round(value)}%` : `${value.toFixed(1)}%`;
}

function formatModeValue(mode: FundingRegimeMode, value: number): string {
  if (mode === "zScore") return formatZScore(value);
  if (mode === "percentile") return formatPercentile(value);
  return formatFundingRate(value);
}

/** Formats Z-score sample count, elapsed day span, warm-up status, and venue fallback metadata. */
export function formatFundingRegimeZMetaSummary(
  meta: Pick<FundingRegimeMeta, "mode" | "zEffectiveSamples" | "zSpanMs" | "zFallbackToVenues">,
): string | null {
  if (meta.mode !== "zScore") return null;
  const spanMs = typeof meta.zSpanMs === "number" && Number.isFinite(meta.zSpanMs)
    ? Math.max(0, meta.zSpanMs)
    : 0;
  const rawEff = typeof meta.zEffectiveSamples === "number" && Number.isFinite(meta.zEffectiveSamples)
    ? Math.max(0, meta.zEffectiveSamples)
    : 0;
  const eff = Math.round(rawEff * 10) / 10;
  const effStr = Math.abs(eff - Math.round(eff)) < 0.05 ? String(Math.round(eff)) : eff.toFixed(1);
  const days = Math.floor(spanMs / DAY_MS);
  let summary = trText(
    "indicator.fundingRegime.zSamples",
    "n = {count} etkin settlement · {days} gün",
    { count: effStr, days },
  );
  if (spanMs < DEFAULT_ZSCORE_MIN_SPAN_MS || eff < MIN_EFFECTIVE_Z_SAMPLES) {
    summary += ` (${trText("indicator.fundingRegime.warmingUp", "ısınıyor")})`;
  }
  if (meta.zFallbackToVenues === true) {
    summary += ` · ${trText("indicator.fundingRegime.venueFallback", "borsa bazlı yedek")}`;
  }
  return summary;
}

function colorForMode(settings: FundingRegimeSettings, mode: FundingRegimeMode): string {
  if (mode === "zScore" || mode === "percentile") return settings.zScoreColor || uiColor.info;
  if (mode === "predictedFundingRate") return settings.predictedColor || fundingPredictedColorDefault;
  if (mode === "spread") return settings.spreadColor || uiColor.special;
  return settings.fundingColor || uiColor.buy;
}

function isReadyState(
  state: VenueFundingSeriesState | null | undefined,
): state is { status: "ready"; data: VenueFundingResponse } {
  return state?.status === "ready";
}

function asOfAllowed(t: number, asOfTime: number | undefined): boolean {
  return asOfTime === undefined || t < asOfTime;
}

function isCurrentHourBucket(currentT: number, hourEnd: number): boolean {
  return Number.isFinite(currentT) && Math.ceil(currentT / HOUR_MS) * HOUR_MS === hourEnd;
}

function alignResolvedLastSettled(
  defaultHours: number,
  current: VenueFundingSeries["current"],
  lastSettled: VenueFundingSettledPoint | null,
  hourEnd: number,
  asOfTime: number | undefined,
): {
  rate8h: number;
  settledRate8h: number;
  currentRate8h: number;
  isCurrent: boolean;
  isExactSettlement?: boolean;
  intervalHours?: number;
} | null {
  const validCurrent = current && asOfAllowed(current.t, asOfTime) ? current : null;
  const isLiveBucket = validCurrent !== null && isCurrentHourBucket(validCurrent.t, hourEnd);
  const afterLastSettled = !lastSettled || hourEnd > lastSettled.t;
  if (isLiveBucket && afterLastSettled && validCurrent) {
    return {
      rate8h: validCurrent.rate8h,
      settledRate8h: lastSettled ? lastSettled.rate8h : Number.NaN,
      currentRate8h: validCurrent.rate8h,
      isCurrent: true,
      isExactSettlement: false,
      intervalHours: defaultHours,
    };
  }

  if (lastSettled) {
    const hours = Number.isFinite(lastSettled.intervalHours) && lastSettled.intervalHours > 0
      ? lastSettled.intervalHours
      : defaultHours;
    const carryMs = Math.max(hours, defaultHours) * HOUR_MS;
    if (hourEnd - lastSettled.t <= carryMs) {
      return {
        rate8h: lastSettled.rate8h,
        settledRate8h: lastSettled.rate8h,
        currentRate8h: isLiveBucket && validCurrent ? validCurrent.rate8h : Number.NaN,
        isCurrent: false,
        isExactSettlement: hourEnd - lastSettled.t < HOUR_MS,
        intervalHours: hours,
      };
    }
  }

  return null;
}

export function alignVenueSeriesToHourEnd(
  series: VenueFundingSeries,
  hourEnd: number,
  asOfTime?: number,
): {
  rate8h: number;
  settledRate8h: number;
  currentRate8h: number;
  isCurrent: boolean;
  isExactSettlement?: boolean;
  intervalHours?: number;
} | null {
  const defaultHours = Number.isFinite(series.intervalHours) && (series.intervalHours ?? 0) > 0
    ? Number(series.intervalHours)
    : 8;
  const settledSorted = series.settled;
  let lastSettled: VenueFundingSettledPoint | null = null;
  for (let i = settledSorted.length - 1; i >= 0; i--) {
    if (asOfAllowed(settledSorted[i].t, asOfTime) && settledSorted[i].t <= hourEnd) {
      lastSettled = settledSorted[i];
      break;
    }
  }

  return alignResolvedLastSettled(defaultHours, series.current, lastSettled, hourEnd, asOfTime);
}

interface VenueTimelineCursor {
  venueSeries: VenueFundingSeries;
  settled: readonly VenueFundingSettledPoint[];
  defaultHours: number;
  sorted: boolean;
  effectiveLen: number;
  cursor: number;
}

function createVenueTimelineCursor(
  venueSeries: VenueFundingSeries,
  asOfTime: number | undefined,
): VenueTimelineCursor {
  const settled = venueSeries.settled;
  const defaultHours = Number.isFinite(venueSeries.intervalHours) && (venueSeries.intervalHours ?? 0) > 0
    ? Number(venueSeries.intervalHours)
    : 8;
  let sorted = true;
  let prevT = -Infinity;
  let effectiveLen = 0;
  for (let i = 0; i < settled.length; i++) {
    const t = settled[i].t;
    if (!Number.isFinite(t) || t < prevT) {
      sorted = false;
      break;
    }
    prevT = t;
    if (asOfAllowed(t, asOfTime)) {
      effectiveLen = i + 1;
    }
  }
  return {
    venueSeries,
    settled,
    defaultHours,
    sorted,
    effectiveLen,
    cursor: -1,
  };
}

function advanceVenueTimelineCursor(
  state: VenueTimelineCursor,
  hourEnd: number,
  asOfTime: number | undefined,
): ReturnType<typeof alignVenueSeriesToHourEnd> {
  if (!state.sorted) {
    return alignVenueSeriesToHourEnd(state.venueSeries, hourEnd, asOfTime);
  }
  const { settled, effectiveLen } = state;
  while (state.cursor + 1 < effectiveLen && settled[state.cursor + 1].t <= hourEnd) {
    state.cursor++;
  }
  const lastSettled = state.cursor >= 0 ? settled[state.cursor] : null;
  return alignResolvedLastSettled(
    state.defaultHours,
    state.venueSeries.current,
    lastSettled,
    hourEnd,
    asOfTime,
  );
}

export function buildHourlyFundingTimeline(
  response: VenueFundingResponse,
  selectedVenues: readonly FundingVenue[],
  zSource: FundingZSource,
  fromMs: number,
  toMs: number,
  asOfTime?: number,
): HourlyAlignedFunding[] {
  if (!(toMs > fromMs)) return [];
  const startHourEnd = Math.floor(fromMs / HOUR_MS) * HOUR_MS;
  const endHourEnd = Math.ceil(toMs / HOUR_MS) * HOUR_MS;
  const out: HourlyAlignedFunding[] = [];

  const venueSet = new Set<FundingVenue>(selectedVenues);
  const activeSeries = response.series.filter((s) => venueSet.has(s.venue));

  const aggPoints = response.aggregate?.points?.length
    ? response.aggregate.points.filter((p) => asOfAllowed(p.t, asOfTime))
    : [];
  const aggSpanMs = aggPoints.length >= 2 ? aggPoints[aggPoints.length - 1].t - aggPoints[0].t : 0;

  let minSettledT = Infinity;
  let maxSettledT = -Infinity;
  const checkVenueSpan = zSource === "aggregate" && aggPoints.length > 0 && aggSpanMs < DEFAULT_ZSCORE_MIN_SPAN_MS;
  if (checkVenueSpan) {
    for (const venueSeries of activeSeries) {
      for (const pt of venueSeries.settled) {
        if (!asOfAllowed(pt.t, asOfTime)) continue;
        if (pt.t < minSettledT) minSettledT = pt.t;
        if (pt.t > maxSettledT) maxSettledT = pt.t;
      }
    }
  }
  const seriesSpanMs = Number.isFinite(minSettledT) && Number.isFinite(maxSettledT)
    ? maxSettledT - minSettledT
    : 0;

  const useAggregate = zSource === "aggregate"
    && aggPoints.length > 0
    && (aggSpanMs >= DEFAULT_ZSCORE_MIN_SPAN_MS || seriesSpanMs <= aggSpanMs);
  if (useAggregate && response.aggregate) {
    const aggCurrent = response.aggregate.current && asOfAllowed(response.aggregate.current.t, asOfTime)
      ? response.aggregate.current
      : null;
    const lastAgg = aggPoints[aggPoints.length - 1];
    let cursor = -1;
    let lastSettledAggRate = Number.NaN;

    for (let hourEnd = startHourEnd; hourEnd <= endHourEnd; hourEnd += HOUR_MS) {
      const hourStart = hourEnd - HOUR_MS;
      let matched: VenueFundingSettledPoint | { t: number; rate8h: number } | null = null;
      while (cursor + 1 < aggPoints.length && aggPoints[cursor + 1].t <= hourEnd) {
        cursor++;
        matched = aggPoints[cursor];
      }
      if (!matched && cursor >= 0 && aggPoints[cursor].t === hourStart) {
        matched = aggPoints[cursor];
      }
      const isEvent = matched !== null && matched.t > hourStart && matched.t <= hourEnd;
      if (matched && Number.isFinite(matched.rate8h)) {
        lastSettledAggRate = matched.rate8h;
      }
      const isLiveBucket = aggCurrent !== null && isCurrentHourBucket(aggCurrent.t, hourEnd);
      const isLiveOnly = (!matched || !Number.isFinite(matched.rate8h))
        && isLiveBucket
        && (!lastAgg || hourEnd > lastAgg.t);

      const fundingRate = matched && Number.isFinite(matched.rate8h)
        ? matched.rate8h
        : isLiveOnly && aggCurrent
          ? aggCurrent.rate8h
          : Number.NaN;
      const predictedFundingRate = isLiveBucket && aggCurrent ? aggCurrent.rate8h : Number.NaN;
      const spread = Number.isFinite(predictedFundingRate) && Number.isFinite(lastSettledAggRate)
        ? predictedFundingRate - lastSettledAggRate
        : Number.NaN;
      if (Number.isFinite(fundingRate) || Number.isFinite(predictedFundingRate)) {
        out.push({
          t: hourEnd,
          fundingRate,
          predictedFundingRate,
          spread,
          isEvent: isEvent && Number.isFinite(fundingRate),
          isLiveOnly,
          eventDurationMs: HOUR_MS,
        });
      }
    }
    return out;
  }

  if (!activeSeries.length) return [];
  const venueCursors = activeSeries.map((venueSeries) => createVenueTimelineCursor(venueSeries, asOfTime));

  for (let hourEnd = startHourEnd; hourEnd <= endHourEnd; hourEnd += HOUR_MS) {
    let rateSum = 0;
    let rateCount = 0;
    let settledSum = 0;
    let settledCount = 0;
    let predSum = 0;
    let predCount = 0;
    let hasEvent = false;
    let hasSettledRow = false;
    let minIntervalHours = 8;

    for (const venueCursor of venueCursors) {
      const aligned = advanceVenueTimelineCursor(venueCursor, hourEnd, asOfTime);
      if (!aligned) continue;
      if (aligned.isExactSettlement) hasEvent = true;
      if (!aligned.isCurrent) hasSettledRow = true;
      if (aligned.intervalHours !== undefined && aligned.intervalHours < minIntervalHours) {
        minIntervalHours = aligned.intervalHours;
      }
      if (Number.isFinite(aligned.rate8h)) {
        rateSum += aligned.rate8h;
        rateCount += 1;
      }
      if (Number.isFinite(aligned.settledRate8h)) {
        settledSum += aligned.settledRate8h;
        settledCount += 1;
      }
      if (Number.isFinite(aligned.currentRate8h)) {
        predSum += aligned.currentRate8h;
        predCount += 1;
      }
    }

    if (rateCount === 0 && predCount === 0) continue;
    const fundingRate = rateCount > 0 ? rateSum / rateCount : Number.NaN;
    const settledRate = settledCount > 0 ? settledSum / settledCount : Number.NaN;
    const predictedFundingRate = predCount > 0 ? predSum / predCount : Number.NaN;
    const spread = Number.isFinite(predictedFundingRate) && Number.isFinite(settledRate)
      ? predictedFundingRate - settledRate
      : Number.NaN;
    const isLiveOnly = !hasSettledRow && predCount > 0;
    out.push({
      t: hourEnd,
      fundingRate,
      predictedFundingRate,
      spread,
      isEvent: hasEvent && Number.isFinite(fundingRate),
      isLiveOnly,
      eventDurationMs: minIntervalHours * HOUR_MS,
    });
  }

  return out;
}

interface WeightedEventSample {
  t: number;
  value: number;
  weight: number;
}

function evaluateWeightedWindow(
  queue: readonly WeightedEventSample[],
  head: number,
  evalT: number,
  evalValue: number,
  minSpanMs: number,
): {
  zScore: number;
  percentile: number;
  windowMean: number;
  insufficientData: boolean;
  percentileInsufficientData: boolean;
  sampleCount: number;
  effectiveSamples: number;
  spanMs: number;
} {
  const sampleCount = queue.length - head;
  if (sampleCount <= 0) {
    return {
      zScore: Number.NaN,
      percentile: Number.NaN,
      windowMean: Number.NaN,
      insufficientData: true,
      percentileInsufficientData: true,
      sampleCount: 0,
      effectiveSamples: 0,
      spanMs: 0,
    };
  }
  const spanMs = Math.max(0, evalT - queue[head].t);
  let sumW = 0;
  let sumW2 = 0;
  let sumWX = 0;
  for (let i = head; i < queue.length; i++) {
    const item = queue[i];
    sumW += item.weight;
    sumW2 += item.weight * item.weight;
    sumWX += item.weight * item.value;
  }
  const effectiveSamples = sumW2 > 0 ? (sumW * sumW) / sumW2 : 0;
  const mean = sumW > 0 ? sumWX / sumW : Number.NaN;

  let sumSq = 0;
  for (let i = head; i < queue.length; i++) {
    const diff = queue[i].value - mean;
    sumSq += queue[i].weight * diff * diff;
  }
  const denom = sumW - (sumW > 0 ? sumW2 / sumW : 0);
  const variance = denom > 0 ? sumSq / denom : 0;
  const std = Math.sqrt(Math.max(0, variance));

  const pctEval = evaluateWeightedPercentile(queue, evalT, evalValue, {
    head,
    minSpanMs,
    minEffectiveSamples: MIN_EFFECTIVE_Z_SAMPLES,
  });
  const percentile = pctEval.percentile ?? Number.NaN;
  const percentileInsufficientData = pctEval.insufficientData;

  if (
    !Number.isFinite(evalValue)
    || !Number.isFinite(mean)
    || !(std > 0)
    || spanMs < minSpanMs
    || effectiveSamples < MIN_EFFECTIVE_Z_SAMPLES
  ) {
    return {
      zScore: Number.NaN,
      percentile,
      windowMean: mean,
      insufficientData: true,
      percentileInsufficientData,
      sampleCount,
      effectiveSamples,
      spanMs,
    };
  }

  return {
    zScore: (evalValue - mean) / std,
    percentile,
    windowMean: mean,
    insufficientData: false,
    percentileInsufficientData,
    sampleCount,
    effectiveSamples,
    spanMs,
  };
}

function attachRollingZScores(
  hourly: readonly HourlyAlignedFunding[],
  zWindowDays: number,
): HourlyZFunding[] {
  if (!hourly.length) return [];
  const windowMs = zWindowDays * DAY_MS;
  const minSpanMs = DEFAULT_ZSCORE_MIN_SPAN_MS;
  const queue: WeightedEventSample[] = [];
  let head = 0;
  let prevEventT: number | null = null;
  let lastSettledEval: {
    zScore: number;
    percentile: number;
    windowMean: number;
    insufficientData: boolean;
    percentileInsufficientData: boolean;
    sampleCount: number;
    effectiveSamples: number;
    spanMs: number;
  } = {
    zScore: Number.NaN,
    percentile: Number.NaN,
    windowMean: Number.NaN,
    insufficientData: true,
    percentileInsufficientData: true,
    sampleCount: 0,
    effectiveSamples: 0,
    spanMs: 0,
  };

  const out: HourlyZFunding[] = [];
  for (let i = 0; i < hourly.length; i++) {
    const pt = hourly[i];
    const cutoff = pt.t - windowMs;
    while (head < queue.length && queue[head].t < cutoff) {
      head++;
    }
    if (head > 64 && head * 2 >= queue.length) {
      queue.splice(0, head);
      head = 0;
    }

    if (pt.isEvent && Number.isFinite(pt.fundingRate)) {
      const evaluated = evaluateWeightedWindow(queue, head, pt.t, pt.fundingRate, minSpanMs);
      lastSettledEval = evaluated;
      const elapsed = prevEventT !== null ? pt.t - prevEventT : (pt.eventDurationMs ?? HOUR_MS);
      const weight = Math.min(Math.max(HOUR_MS, elapsed), MAX_EVENT_DURATION_MS);
      queue.push({ t: pt.t, value: pt.fundingRate, weight });
      prevEventT = pt.t;
      out.push({ ...pt, ...evaluated });
    } else if (pt.isLiveOnly && Number.isFinite(pt.fundingRate)) {
      const evaluated = evaluateWeightedWindow(queue, head, pt.t, pt.fundingRate, minSpanMs);
      out.push({ ...pt, ...evaluated });
    } else {
      out.push({ ...pt, ...lastSettledEval });
    }
  }
  return out;
}

function findHourlyPointForCandle(
  hourly: readonly HourlyZFunding[],
  cursorRef: { i: number },
  candleStart: number,
  candleEnd: number,
): HourlyZFunding | null {
  if (!hourly.length) return null;
  while (cursorRef.i < hourly.length && hourly[cursorRef.i].t <= candleStart) {
    cursorRef.i++;
  }
  if (cursorRef.i < hourly.length && hourly[cursorRef.i].t <= candleEnd) {
    let last = hourly[cursorRef.i];
    while (cursorRef.i + 1 < hourly.length && hourly[cursorRef.i + 1].t <= candleEnd) {
      cursorRef.i++;
      last = hourly[cursorRef.i];
    }
    return last;
  }
  return cursorRef.i > 0 ? hourly[cursorRef.i - 1] : null;
}

function mapToVisibleChartCandles(
  ctx: IndicatorDrawContext<FundingRegimeSettings>,
  hourlyZ: readonly HourlyZFunding[],
): ChartFundingPoint[] {
  const [from, to] = ctx.range;
  if (from >= to || ctx.series.length === 0 || !hourlyZ.length) return [];

  const points: ChartFundingPoint[] = [];
  const startIndex = Math.max(0, Math.floor(from) - 1);
  const endIndex = Math.min(ctx.series.length, Math.ceil(to) + 1);
  const cursorRef = { i: 0 };

  for (let index = startIndex; index < endIndex; index++) {
    const bar = ctx.series.at(index);
    if (!bar) continue;
    const candleStart = bar.startTime;
    const candleEnd = bucketEnd(candleStart, ctx.series.config.intervalMs);
    const matched = findHourlyPointForCandle(hourlyZ, cursorRef, candleStart, candleEnd);
    if (!matched) continue;

    const base = {
      index,
      candleStart,
      candleEnd,
      time: matched.t,
      fundingRate: matched.fundingRate,
      predictedFundingRate: matched.predictedFundingRate,
      spread: matched.spread,
      zScore: matched.zScore,
      percentile: matched.percentile,
      windowMean: matched.windowMean,
      hasData: true,
      insufficientData: ctx.settings.mode === "percentile"
        ? (matched.percentileInsufficientData ?? matched.insufficientData)
        : matched.insufficientData,
    };
    const value = valueForMode(base, ctx.settings.mode);
    if (ctx.settings.mode !== "zScore" && ctx.settings.mode !== "percentile" && !Number.isFinite(value)) continue;
    points.push({ ...base, value });
  }

  return points;
}

/** The funding line fits its visible values; the zero line is drawn only when zero is in view. */
export function rangeForPoints(points: readonly Pick<ChartFundingPoint, "value">[]): { min: number; max: number; baseline: number } {
  let min = Infinity;
  let max = -Infinity;
  for (const point of points) {
    if (!Number.isFinite(point.value)) continue;
    min = Math.min(min, point.value);
    max = Math.max(max, point.value);
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: -0.0001, max: 0.0001, baseline: 0 };
  if (!(max > min)) {
    const pad = Math.max(0.0001, Math.abs(max) * 0.1);
    min -= pad;
    max += pad;
  }
  return { min, max, baseline: 0 };
}

function emptyMeta(settings: FundingRegimeSettings, interval: string): FundingRegimeMeta {
  return {
    interval,
    mode: settings.mode,
    truncated: false,
    activeVenues: activeFundingVenues(settings.exchanges),
    excludedVenues: [],
    source: "",
    insufficientData: false,
    zWindowDays: clampZWindowDays(settings.zWindowDays),
    zThreshold: clampZThreshold(settings.zThreshold),
    zSource: settings.zSource === "venues" ? "venues" : "aggregate",
  };
}

function prepareFundingRegimeData(ctx: IndicatorDrawContext<FundingRegimeSettings>): FundingRegimeData {
  const interval = ctx.chart?.timeframe ?? "";
  if (!ctx.instance.visible) {
    return {
      status: "hidden",
      points: [],
      range: { min: -0.0001, max: 0.0001, baseline: 0 },
      meta: emptyMeta(ctx.settings, interval),
      message: "gizli",
    };
  }

  const chart = ctx.chart;
  if (!chart) {
    return {
      status: "error",
      points: [],
      range: { min: -0.0001, max: 0.0001, baseline: 0 },
      meta: emptyMeta(ctx.settings, ""),
      message: "chart context yok",
      error: "chart context yok",
    };
  }

  const ds = indicatorDataSource();
  if (typeof ds.requestVenueFundingSeries !== "function") {
    return {
      status: "unsupported",
      points: [],
      range: { min: -0.0001, max: 0.0001, baseline: 0 },
      meta: emptyMeta(ctx.settings, chart.timeframe),
      message: "Venue funding veri kaynagi desteklenmiyor",
    };
  }

  const selectedVenues = activeFundingVenues(ctx.settings.exchanges);
  const zWindowDays = clampZWindowDays(ctx.settings.zWindowDays);
  const zThreshold = clampZThreshold(ctx.settings.zThreshold);
  const zSource: FundingZSource = ctx.settings.zSource === "venues" ? "venues" : "aggregate";

  const [fromIdx, toIdx] = ctx.range;
  const firstIdx = Math.max(0, Math.floor(fromIdx));
  const lastIdx = Math.min(ctx.series.length - 1, Math.max(firstIdx, Math.ceil(toIdx) - 1));
  const firstBar = ctx.series.at(firstIdx);
  const lastBar = ctx.series.at(lastIdx);
  const visibleFromMs = firstBar ? firstBar.startTime : Date.now() - DAY_MS;
  const rawVisibleToMs = lastBar ? bucketEnd(lastBar.startTime, ctx.series.config.intervalMs) : Date.now();
  const visibleToMs = chart.asOfTime !== undefined ? Math.min(rawVisibleToMs, chart.asOfTime) : rawVisibleToMs;
  const requestFromMs = visibleFromMs - zWindowDays * DAY_MS;

  const state = ds.requestVenueFundingSeries({
    market: chart.market,
    from: requestFromMs,
    to: visibleToMs,
    venues: selectedVenues,
    onUpdate: ctx.requestRefresh,
  });

  if (state.status === "loading" || state.status === "idle") {
    return {
      status: "loading",
      points: [],
      range: { min: -0.0001, max: 0.0001, baseline: 0 },
      meta: emptyMeta(ctx.settings, chart.timeframe),
      message: "yukleniyor...",
    };
  }

  if (state.status === "unsupported" || state.status === "error") {
    return {
      status: state.status,
      points: [],
      range: { min: -0.0001, max: 0.0001, baseline: 0 },
      meta: emptyMeta(ctx.settings, chart.timeframe),
      message: state.message,
      error: state.message,
    };
  }

  if (!isReadyState(state)) {
    return {
      status: "no-data",
      points: [],
      range: { min: -0.0001, max: 0.0001, baseline: 0 },
      meta: emptyMeta(ctx.settings, chart.timeframe),
      message: "Funding verisi yok",
    };
  }

  const response = state.data;
  const excludedVenues = (response.aggregate?.excludedVenues ?? response.excludedVenues ?? [])
    .filter((v): v is FundingVenue => FUNDING_VENUE_SET.has(v));
  const sourceLabel = response.aggregate?.source ?? response.source ?? "";
  const active = response.venues.length ? response.venues : selectedVenues;

  const meta: FundingRegimeMeta = {
    interval: chart.timeframe,
    mode: ctx.settings.mode,
    truncated: response.truncated === true,
    activeVenues: active,
    excludedVenues,
    source: sourceLabel,
    insufficientData: false,
    zWindowDays,
    zThreshold,
    zSource,
  };

  const venueSignature = selectedVenues.map((venue) => {
    const s = response.series.find((item) => item.venue === venue);
    if (!s) return `${venue}:missing`;
    const lastSettled = s.settled.length ? s.settled[s.settled.length - 1] : undefined;
    return `${venue}:${s.settled.length}:${lastSettled ? `${lastSettled.t}:${lastSettled.rate8h}` : "ns"}:${s.current?.t ?? "nc"}:${s.current?.rate8h ?? "nr"}`;
  }).join(";");
  const lastAgg = response.aggregate?.points.length
    ? response.aggregate.points[response.aggregate.points.length - 1]
    : undefined;
  const aggSignature = `${response.aggregate?.points.length ?? 0}:${lastAgg ? `${lastAgg.t}:${lastAgg.rate8h}` : "na"}:${response.aggregate?.current?.t ?? "na"}:${response.aggregate?.current?.rate8h ?? "nr"}`;

  const cacheKey = [
    ctx.instance.id,
    ctx.series.revision,
    ctx.series.length,
    ctx.series.config.intervalMs,
    Math.floor(fromIdx),
    Math.ceil(toIdx),
    ctx.settings.mode,
    zWindowDays,
    zThreshold,
    zSource,
    selectedVenues.join(","),
    chart.asOfTime ?? "live",
    response.from,
    response.to,
    venueSignature,
    aggSignature,
  ].join("|");
  const cached = preparedCache.get(cacheKey);
  if (cached) return cached;

  // Bucket the timeline window so pan/live-tick bar shifts reuse the chart-independent hourly z-series.
  const bucketedFromMs = Math.floor(requestFromMs / DAY_MS) * DAY_MS;
  const bucketedToMs = Math.ceil(visibleToMs / DAY_MS) * DAY_MS;
  const nativeFromMs = Number.isFinite(response.from) ? Math.min(response.from, bucketedFromMs) : bucketedFromMs;
  const rawNativeToMs = Number.isFinite(response.to) ? Math.max(response.to, bucketedToMs) : bucketedToMs;
  const nativeToMs = chart.asOfTime !== undefined ? Math.min(rawNativeToMs, chart.asOfTime) : rawNativeToMs;

  const innerKey = [
    zWindowDays,
    zSource,
    selectedVenues.join(","),
    chart.asOfTime ?? "live",
    nativeFromMs,
    nativeToMs,
    response.from,
    response.to,
    venueSignature,
    aggSignature,
  ].join("|");
  const isReplay = chart.asOfTime !== undefined;
  let responseCache = nativeFundingZCache.get(response);
  let cachedNative: NativeFundingEntry | undefined;
  if (responseCache) {
    if (isReplay) {
      const hit = responseCache.replay.get(innerKey);
      if (hit) {
        responseCache.replay.delete(innerKey);
        responseCache.replay.set(innerKey, hit);
        cachedNative = hit;
      }
    } else {
      const hit = responseCache.live.get(innerKey);
      if (hit) {
        responseCache.live.delete(innerKey);
        responseCache.live.set(innerKey, hit);
        cachedNative = hit;
      }
    }
  }
  if (cachedNative) {
    nativeFundingCacheHitCount += 1;
  } else {
    nativeFundingComputeCount += 1;
    const hourly = buildHourlyFundingTimeline(
      response,
      selectedVenues,
      zSource,
      nativeFromMs,
      nativeToMs,
      chart.asOfTime,
    );
    const hourlyZ = attachRollingZScores(hourly, zWindowDays);
    const aggCount = response.aggregate?.points?.length ?? 0;
    const zFallbackToVenues = zSource === "aggregate" && (aggCount === 0 || (hourlyZ.length > 0 && hourlyZ[0]?.eventDurationMs !== HOUR_MS));
    if (!responseCache) {
      responseCache = { live: new Map(), replay: new Map(), replayBytes: 0 };
      nativeFundingZCache.set(response, responseCache);
      fundingBucketRegistry?.register(response, { bucket: responseCache, generation: fundingCacheGeneration });
    }
    if (isReplay) {
      const approxBytes = estimateFundingNativeBytes(hourlyZ);
      const replayEntry: NativeFundingReplayEntry = { hourlyZ, zFallbackToVenues, approxBytes };
      cachedNative = replayEntry;
      responseCache.replay.set(innerKey, replayEntry);
      responseCache.replayBytes += approxBytes;
      nativeFundingReplayEntries += 1;
      nativeFundingReplayBytes += approxBytes;
      while (
        responseCache.replay.size > MAX_FUNDING_REPLAY_ENTRIES
        || (responseCache.replay.size > 1 && responseCache.replayBytes > MAX_FUNDING_REPLAY_BYTES)
      ) {
        const oldestKey = responseCache.replay.keys().next().value as string | undefined;
        if (oldestKey === undefined) break;
        const evicted = responseCache.replay.get(oldestKey)!;
        responseCache.replay.delete(oldestKey);
        responseCache.replayBytes -= evicted.approxBytes;
        nativeFundingReplayEntries = Math.max(0, nativeFundingReplayEntries - 1);
        nativeFundingReplayBytes = Math.max(0, nativeFundingReplayBytes - evicted.approxBytes);
      }
    } else {
      cachedNative = { hourlyZ, zFallbackToVenues };
      responseCache.live.set(innerKey, cachedNative);
      nativeFundingLiveEntries += 1;
      while (responseCache.live.size > MAX_FUNDING_LIVE_ENTRIES) {
        const oldestKey = responseCache.live.keys().next().value as string | undefined;
        if (oldestKey === undefined) break;
        responseCache.live.delete(oldestKey);
        nativeFundingLiveEntries = Math.max(0, nativeFundingLiveEntries - 1);
      }
    }
  }
  const hourlyZ = cachedNative.hourlyZ;
  const points = mapToVisibleChartCandles(ctx, hourlyZ);

  if (!points.length) {
    return rememberPreparedData(cacheKey, {
      status: "no-data",
      points: [],
      range: { min: -0.0001, max: 0.0001, baseline: 0 },
      meta,
      message: "bu gorunumde funding verisi yok",
    });
  }

  const latestHourly = hourlyZ[hourlyZ.length - 1];
  meta.zSampleCount = latestHourly?.sampleCount ?? 0;
  meta.zEffectiveSamples = latestHourly?.effectiveSamples !== undefined
    ? Math.round(latestHourly.effectiveSamples * 10) / 10
    : 0;
  meta.zSpanMs = latestHourly?.spanMs ?? 0;
  meta.zFallbackToVenues = cachedNative.zFallbackToVenues;

  const hasFiniteNormalized = points.some((p) => Number.isFinite(p.value));
  const insufficientData = (ctx.settings.mode === "zScore" || ctx.settings.mode === "percentile") && !hasFiniteNormalized;
  meta.insufficientData = insufficientData;

  let range = rangeForPoints(points);
  if (ctx.settings.mode === "percentile") {
    range = { min: 0, max: 100, baseline: 50 };
  } else if (ctx.settings.mode === "zScore" && hasFiniteNormalized) {
    range = {
      min: Math.min(range.min, -zThreshold),
      max: Math.max(range.max, zThreshold),
      baseline: 0,
    };
  }

  return rememberPreparedData(cacheKey, {
    status: "ok",
    points,
    range,
    meta,
  });
}

function asFundingRegimeData(prepared: IndicatorPreparedData | undefined, settings?: FundingRegimeSettings): FundingRegimeData {
  if (prepared?.points && prepared.range && prepared.meta) return prepared as FundingRegimeData;
  return {
    status: "no-data",
    points: [],
    range: { min: -0.0001, max: 0.0001, baseline: 0 },
    meta: emptyMeta(settings ?? fundingRegimeIndicatorDefinition.defaultSettings(), ""),
    message: prepared?.message ?? prepared?.error ?? "bu gorunumde veri yok",
  };
}

function pointX(ctx: IndicatorDrawContext<FundingRegimeSettings>, point: ChartFundingPoint): number {
  return ctx.view.xOfIndex(point.index) + ctx.view.colWidth / 2;
}

function focusPoint(data: FundingRegimeData, index: number | null): ChartFundingPoint | null {
  if (!data.points.length) return null;
  if (index !== null) return findPointByIndex(data.points, index);
  return findLastPointWithData(data.points);
}

function formatFundingRegimeReadout(
  ctx: IndicatorDrawContext<FundingRegimeSettings>,
  data: FundingRegimeData,
  point: ChartFundingPoint,
  isLast: boolean,
): IndicatorReadout {
  const items: IndicatorReadout["items"] = [
    { label: modeLabel(data.meta.mode), value: formatModeValue(data.meta.mode, point.value) },
  ];
  if ((data.meta.mode === "zScore" || data.meta.mode === "percentile") && data.meta.insufficientData) {
    items.push({
      label: trText("indicator.fundingRegime.status", "durum"),
      value: trText("indicator.fundingRegime.insufficientData", "yetersiz veri"),
    });
  } else {
    items.push({ label: "Z", value: formatZScore(point.zScore) });
  }
  const activeVenueCount = data.meta.activeVenues?.length ?? activeFundingVenues(ctx.settings.exchanges).length;
  items.push(
    { label: "rate8h", value: formatFundingRate(point.fundingRate) },
    { label: trText("indicator.fundingRegime.mean", "ort"), value: formatFundingRate(point.windowMean) },
    { label: trText("indicator.fundingRegime.venues", "borsa"), value: `${activeVenueCount}/4` },
  );
  if (data.meta.excludedVenues?.length) {
    items.push({ label: trText("indicator.fundingRegime.excluded", "hariç"), value: data.meta.excludedVenues.join(",") });
  }
  if (data.meta.mode === "zScore" && (data.meta.zEffectiveSamples !== undefined || data.meta.zSpanMs !== undefined)) {
    const zMetaSummary = formatFundingRegimeZMetaSummary(data.meta);
    if (zMetaSummary) {
      items.push({ label: trText("indicator.fundingRegime.samplesLabel", "örnek"), value: zMetaSummary });
    }
  }
  if (data.meta.source) {
    items.push({ label: "src", value: data.meta.source });
  }
  return {
    title: isLast ? "Last" : "*",
    time: tzDateTimeHud(point.candleStart, ctx.chart?.intervalMs ?? ctx.series.config.intervalMs),
    items,
  };
}

function fundingRegimeReadout(
  ctx: IndicatorDrawContext<FundingRegimeSettings>,
  prepared: IndicatorPreparedData,
  index: number | null,
): IndicatorReadout | null {
  const data = asFundingRegimeData(prepared, ctx.settings);
  const point = focusPoint(data, index);
  if (!point) return null;
  return formatFundingRegimeReadout(ctx, data, point, index === null);
}

function drawStatus(ctx: IndicatorDrawContext<FundingRegimeSettings>, data: FundingRegimeData): boolean {
  if (data.status === "hidden") {
    drawIndicatorMessage(ctx, data.message ?? "gizli");
    return true;
  }
  if (data.status === "loading") {
    drawIndicatorMessage(ctx, data.message ?? "yukleniyor...");
    return true;
  }
  if (data.status === "error" || data.status === "unsupported") {
    drawIndicatorMessage(ctx, data.message ?? data.error ?? "Funding verisi yuklenemedi", uiColor.sell);
    return true;
  }
  if (data.status === "no-data") {
    drawIndicatorMessage(ctx, data.message ?? "bu gorunumde veri yok", indicatorWarningMessageColor);
    return true;
  }
  return false;
}

function drawDashedHorizontalLine(
  canvas: CanvasRenderingContext2D,
  left: number,
  width: number,
  y: number,
  color: string,
): void {
  canvas.save();
  canvas.strokeStyle = color;
  canvas.lineWidth = 1;
  canvas.setLineDash([4, 4]);
  canvas.beginPath();
  canvas.moveTo(left, y);
  canvas.lineTo(left + width, y);
  canvas.stroke();
  canvas.restore();
}

function drawFundingRegime(ctx: IndicatorDrawContext<FundingRegimeSettings>, prepared?: IndicatorPreparedData): void {
  const { ctx: canvas, view, rect, settings } = ctx;
  const data = asFundingRegimeData(prepared ?? prepareFundingRegimeData(ctx), settings);
  if (drawStatus(ctx, data)) return;

  if ((data.meta.mode === "zScore" || data.meta.mode === "percentile") && data.meta.insufficientData) {
    drawIndicatorMessage(ctx, trText("indicator.fundingRegime.insufficientData", "yetersiz veri"), indicatorWarningMessageColor);
    return;
  }

  const { top, bottom } = panePlotBounds(rect, 32, 5);
  const color = colorForMode(settings, data.meta.mode);
  const displayRange = indicatorDisplayRange(settings, data.range.min, data.range.max);
  const isZ = data.meta.mode === "zScore";
  const isPct = data.meta.mode === "percentile";
  const baselineLevel = isPct ? 50 : 0;
  const scale = createIndicatorScale({
    mode: isZ ? "signed-zero" : isPct ? "linear" : "percent",
    min: displayRange.min,
    max: displayRange.max,
    baseline: baselineLevel,
    formatter: (v) => formatModeValue(data.meta.mode, v),
    displayMode: indicatorDisplayScaleMode(settings),
    paddingFraction: 0.12,
  }, { top, bottom });

  if (scale.contains(baselineLevel)) {
    const baseY = scale.y(baselineLevel);
    canvas.save();
    canvas.strokeStyle = settings.baselineColor || uiColor.separatorStrong;
    canvas.beginPath();
    canvas.moveTo(view.area.left, baseY);
    canvas.lineTo(view.area.left + view.area.width, baseY);
    canvas.stroke();
    canvas.restore();
  }

  if (isZ) {
    const threshold = clampZThreshold(settings.zThreshold);
    const thresholdColor = settings.thresholdColor || uiColor.warn;
    if (scale.contains(threshold)) {
      drawDashedHorizontalLine(canvas, view.area.left, view.area.width, scale.y(threshold), thresholdColor);
    }
    if (scale.contains(-threshold)) {
      drawDashedHorizontalLine(canvas, view.area.left, view.area.width, scale.y(-threshold), thresholdColor);
    }
  } else if (isPct) {
    const unusualColor = settings.thresholdColor || uiColor.warn;
    const extremeColor = uiColor.sell;
    for (const level of [10, 90]) {
      if (scale.contains(level)) {
        drawDashedHorizontalLine(canvas, view.area.left, view.area.width, scale.y(level), unusualColor);
      }
    }
    for (const level of [5, 95]) {
      if (scale.contains(level)) {
        drawDashedHorizontalLine(canvas, view.area.left, view.area.width, scale.y(level), extremeColor);
      }
    }
  }

  canvas.save();
  canvas.strokeStyle = color;
  canvas.fillStyle = color;
  canvas.lineJoin = "round";
  canvas.lineCap = "round";
  const lineWidth = Math.max(1, settings.lineWidth || 1.5);
  canvas.lineWidth = lineWidth;
  canvas.beginPath();
  let penDown = false;
  let segmentCount = 0;
  let singlePoint: { x: number; y: number } | null = null;
  const singlePoints: Array<{ x: number; y: number }> = [];
  for (const point of data.points) {
    if (!Number.isFinite(point.value)) {
      if (penDown && segmentCount === 1 && singlePoint) singlePoints.push(singlePoint);
      penDown = false;
      segmentCount = 0;
      singlePoint = null;
      continue;
    }
    const x = pointX(ctx, point);
    const y = scale.y(point.value);
    if (!penDown) {
      canvas.moveTo(x, y);
      penDown = true;
      segmentCount = 1;
      singlePoint = { x, y };
    } else {
      canvas.lineTo(x, y);
      segmentCount += 1;
      singlePoint = null;
    }
  }
  if (penDown && segmentCount === 1 && singlePoint) singlePoints.push(singlePoint);
  canvas.stroke();
  for (const pt of singlePoints) {
    canvas.beginPath();
    canvas.arc(pt.x, pt.y, Math.max(3, lineWidth + 1), 0, Math.PI * 2);
    canvas.fill();
  }
  canvas.restore();

  if (settings.showAxisTicks) drawIndicatorAxisTicks(ctx, scale, top, bottom);

  const lastPoint = focusPoint(data, null);
  if (showLastValueLabel(settings) && lastPoint && Number.isFinite(lastPoint.value)) {
    const y = Math.max(top + 9, Math.min(bottom - 9, scale.y(lastPoint.value)));
    drawIndicatorLastValueLabel(ctx, { text: scale.format(lastPoint.value), color, y });
  }
}

function drawFundingRegimeInteraction(
  ctx: IndicatorDrawContext<FundingRegimeSettings>,
  prepared?: IndicatorPreparedData,
): void {
  const { ctx: canvas, rect, settings } = ctx;
  const data = asFundingRegimeData(prepared ?? prepareFundingRegimeData(ctx), settings);
  if (data.status !== "ok") return;

  const { top, bottom } = panePlotBounds(rect, 32, 5);
  const hoveredPoint = ctx.crosshair?.visible
    ? findPointByIndex(data.points, Math.floor(ctx.view.indexOfX(ctx.crosshair.x)))
    : null;
  const hoverIndex = hoveredPoint ? hoveredPoint.index : null;
  const focus = hoveredPoint ?? findLastPointWithData(data.points);

  if (showReadout(settings) && focus) {
    const readout = formatFundingRegimeReadout(ctx, data, focus, hoverIndex === null);
    drawIndicatorReadout(ctx, indicatorReadoutToText(readout));
  }

  const displayRange = indicatorDisplayRange(settings, data.range.min, data.range.max);
  const isZ = data.meta.mode === "zScore";
  const isPct = data.meta.mode === "percentile";
  const scale = createIndicatorScale({
    mode: isZ ? "signed-zero" : isPct ? "linear" : "percent",
    min: displayRange.min,
    max: displayRange.max,
    baseline: isPct ? 50 : 0,
    formatter: (v) => formatModeValue(data.meta.mode, v),
    displayMode: indicatorDisplayScaleMode(settings),
    paddingFraction: 0.12,
  }, { top, bottom });

  if (hoverIndex !== null && focus) drawHoveredVerticalGuide(canvas, pointX(ctx, focus), top, bottom);
  drawIndicatorCrosshairValueLabel(ctx, scale, top, bottom);
}

function fundingRegimeHeaderLabel(ctx: {
  settings: FundingRegimeSettings;
  chart?: { timeframe: string };
  prepared?: IndicatorPreparedData;
}): string {
  const timeframe = ctx.chart?.timeframe ? ` ${ctx.chart.timeframe}` : "";
  const meta = ctx.prepared?.meta as FundingRegimeMeta | undefined;
  const venues = meta?.activeVenues ?? activeFundingVenues(ctx.settings.exchanges);
  const parts = [`Funding${timeframe}`, modeLabel(ctx.settings.mode)];
  if (ctx.settings.mode === "zScore" || ctx.settings.mode === "percentile") {
    parts.push(`${clampZWindowDays(ctx.settings.zWindowDays)}d`);
  }
  parts.push(`${venues.length}/4 ${trText("indicator.fundingRegime.venues", "borsa")}`);
  if (meta?.excludedVenues?.length) {
    parts.push(`${trText("indicator.fundingRegime.excluded", "hariç")}:${meta.excludedVenues.join(",")}`);
  }
  if (meta?.source) parts.push(meta.source);
  if (meta?.mode === "zScore" && (meta.zEffectiveSamples !== undefined || meta.zSpanMs !== undefined)) {
    const zMetaSummary = formatFundingRegimeZMetaSummary(meta);
    if (zMetaSummary) parts.push(zMetaSummary);
  }
  if (meta?.insufficientData) parts.push(trText("indicator.fundingRegime.insufficientData", "yetersiz veri"));
  if (meta?.truncated) parts.push(trText("indicator.fundingRegime.truncated", "kırpıldı"));
  return parts.join(" | ");
}

export const fundingRegimeIndicatorDefinition: IndicatorDefinition<FundingRegimeSettings> = {
  type: "funding-regime",
  name: "Funding Regime",
  category: "derivatives",
  defaultPane: "separate",
  canOverlay: false,
  defaultPlacement: "separate-pane",
  supportedPlacements: ["separate-pane"],
  paneHeight: 112,
  defaultSettings: () => ({
    mode: "zScore",
    zWindowDays: 30,
    zThreshold: 2,
    zSource: "aggregate",
    lineWidth: 2,
    zScoreColor: uiColor.info,
    thresholdColor: uiColor.warn,
    fundingColor: uiColor.buy,
    predictedColor: fundingPredictedColorDefault,
    spreadColor: uiColor.special,
    baselineColor: uiColor.separatorStrong,
    showScaleLabel: true,
    showLastValueLabel: true,
    showReadout: true,
    showAxisTicks: true,
    showPlotLabel: true,
    exchanges: { ...DEFAULT_VENUES },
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
              { label: "Z-Score", value: "zScore", labelKey: "indicator.fundingRegime.mode.zScore" },
              { label: "Yüzdelik", value: "percentile", labelKey: "indicator.fundingRegime.mode.percentile" },
              { label: "Ödenmiş", value: "fundingRate", labelKey: "indicator.fundingRegime.mode.funding" },
              { label: "Anlık tahmin", value: "predictedFundingRate", labelKey: "indicator.fundingRegime.mode.predicted" },
              { label: "Anlık − Son ödenen", value: "spread", labelKey: "indicator.fundingRegime.mode.spread" },
            ],
          },
          {
            kind: "number",
            key: "zWindowDays",
            label: "Z-Score Window (Days)",
            min: 7,
            max: 90,
            step: 1,
            requiresRecalc: true,
            visibleWhen: { key: "mode", values: ["zScore", "percentile"] },
          },
          {
            kind: "number",
            key: "zThreshold",
            label: "Z-Score Threshold (±σ)",
            min: 0.5,
            max: 5,
            step: 0.25,
            requiresRecalc: false,
            visibleWhen: { key: "mode", values: ["zScore"] },
          },
          {
            kind: "select",
            key: "zSource",
            label: "Z-Score Source",
            requiresRecalc: true,
            visibleWhen: { key: "mode", values: ["zScore", "percentile"] },
            options: [
              { label: "Aggregate (OI-weighted)", value: "aggregate" },
              { label: "Selected Venues (Equal)", value: "venues" },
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
          { kind: "color", key: "zScoreColor", label: "Z-Score Color", visibleWhen: { key: "mode", values: ["zScore", "percentile"] } },
          { kind: "color", key: "thresholdColor", label: "Threshold Color", visibleWhen: { key: "mode", values: ["zScore", "percentile"] } },
          { kind: "color", key: "fundingColor", label: "Funding Color", labelKey: "indicator.fundingRegime.fundingColor" },
          { kind: "color", key: "predictedColor", label: "Predicted Color", labelKey: "indicator.fundingRegime.predictedColor" },
          { kind: "color", key: "spreadColor", label: "Spread Color", labelKey: "indicator.fundingRegime.spreadColor" },
          { kind: "color", key: "baselineColor", label: "Baseline Color", labelKey: "indicator.common.baselineColor" },
        ],
      },
    ],
  },
  getHeaderLabel: fundingRegimeHeaderLabel,
  prepareData: prepareFundingRegimeData,
  getReadout: fundingRegimeReadout,
  drawSubPane: drawFundingRegime,
  drawInteraction: drawFundingRegimeInteraction,
};
