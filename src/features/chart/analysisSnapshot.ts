import { calculateAnchoredVwap } from "../../core/analysis/anchoredVwap.js";
import { calculatePositionEntryLadder } from "../../core/analysis/positionLadder.js";
import { calculateOrderFlowRangeProfile } from "../../core/analysis/rangeProfile.js";
import { tOr } from "../../core/chartLocaleFallbacks.js";
import type { AnalysisContext } from "../../core/analysisContext.js";
import type { AnalysisRevisionSnapshot } from "../../core/analysisRevision.js";
import type {
  AnalysisDrawingSnapshot,
  AnalysisFootprintCellSnapshot,
  AnalysisIndicatorSnapshot,
  AnalysisLevelSnapshot,
  AnalysisOrderFlowProfileLevelSnapshot,
  AnalysisSnapshotOptions,
  AnalysisTpoProfileSnapshot,
  ChartAnalysisSnapshot,
} from "../../core/analysisSnapshot.js";
import { AI_ANALYSIS_POLICY } from "../../core/analysisSnapshotPolicy.js";
import {
  DEFAULT_POSITION_RISK_SETTINGS,
  normalizePositionRiskSettings,
  type Drawing,
  type FibonacciLevel,
  type PositionRiskSettings,
} from "../../core/drawingTypes.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import { normalizeFixedRangeOrderFlowProfileSettings } from "../../core/orderFlowProfileSettings.js";
import { bucketEnd } from "../../core/time.js";
import type { FootprintBar, FootprintCell } from "../../core/types.js";
import { isPatternTool } from "../drawings/drawingPrimitives.js";
import { extendedDrawingTools, requestExtendedDrawingTools } from "../drawings/extendedDrawingToolsLoader.js";

const DEFAULT_MAX_OBJECTS = 50;

function levelStatus(enabled: boolean, visible: boolean): "ok" | "hidden" {
  return enabled && visible ? "ok" : "hidden";
}

function automaticLevels(context: AnalysisContext): AnalysisLevelSnapshot[] {
  const previousWeek = context.previousWeekStrategyLevels.map((level) => ({
    id: level.id,
    source: "previous-week" as const,
    kind: level.kind,
    label: level.label,
    status: levelStatus(context.previousWeekStrategySettings.enabled, context.previousWeekStrategySettings.visible[level.id] !== false),
    ...(typeof level.price === "number" ? { price: level.price } : {}),
    ...(typeof level.fromPrice === "number" && typeof level.toPrice === "number" ? { low: Math.min(level.fromPrice, level.toPrice), high: Math.max(level.fromPrice, level.toPrice) } : {}),
    sourceStart: level.sourceStart,
    sourceEnd: level.sourceEnd,
  }));
  const monday = context.mondayRangeLevels.map((level) => ({
    id: level.id,
    source: "monday-range" as const,
    kind: level.kind,
    label: level.label,
    status: levelStatus(context.mondayRangeSettings.enabled, context.mondayRangeSettings.visible[level.id] !== false),
    ...(typeof level.price === "number" ? { price: level.price } : {}),
    ...(typeof level.fromPrice === "number" && typeof level.toPrice === "number" ? { low: Math.min(level.fromPrice, level.toPrice), high: Math.max(level.fromPrice, level.toPrice) } : {}),
    sourceStart: level.sourceStart,
    sourceEnd: level.sourceEnd,
  }));
  const naked = context.nakedPocs.map((level) => ({
    id: level.id,
    source: "naked-poc" as const,
    kind: "line" as const,
    label: `Naked POC ${level.period}`,
    status: "ok" as const,
    price: level.price,
    sourceStart: level.periodStart,
    sourceEnd: level.periodEnd,
  }));
  const reference = context.referenceLevels.map((level) => ({
    id: level.id,
    source: "reference-level" as const,
    kind: "line" as const,
    label: level.label,
    status: "ok" as const,
    price: level.price,
    sourceStart: level.sourceStart,
    sourceEnd: level.sourceEnd,
    family: level.family,
    period: level.period,
    ...(level.valueAreaKind ? { valueAreaKind: level.valueAreaKind } : {}),
    age: level.age,
    complete: level.complete,
  }));
  return [...previousWeek, ...monday, ...naked, ...reference];
}

const LINE_TYPES = new Set(["horizontal", "horizontal-ray", "partial-price-line"]);
const ZONE_TYPES = new Set(["rectangle", "extended-rectangle", "session-box", "liquidity-zone", "imbalance-zone", "price-range"]);
const TREND_TYPES = new Set(["trend", "trend-ray", "extended-trend"]);
const DEFAULT_FIB_RETRACEMENT: readonly FibonacciLevel[] = [
  { value: 0 }, { value: 0.236 }, { value: 0.382 }, { value: 0.5 }, { value: 0.618 }, { value: 0.786 }, { value: 1 },
];
const DEFAULT_FIB_EXTENSION: readonly FibonacciLevel[] = [
  { value: 0 }, { value: 0.618 }, { value: 1 }, { value: 1.272 }, { value: 1.618 }, { value: 2 }, { value: 2.618 },
];

function drawingStatus(drawing: Drawing): AnalysisDrawingSnapshot["status"] {
  return drawing.visible === false ? "hidden"
    : drawing.dataState === "loading" ? "loading"
      : drawing.dataState === "error" ? "error"
        : drawing.dataState === "incomplete" ? "no-data"
          : "ok";
}

function fibonacciLevelPrice(drawing: Drawing, level: number): number {
  const a = drawing.points[0]?.price ?? 0;
  const b = drawing.points[1]?.price ?? a;
  if (drawing.type === "fibonacci-extension") {
    const c = drawing.points[2]?.price ?? b;
    const impulse = b - a;
    return drawing.fibReverse === true ? c - impulse * level : c + impulse * level;
  }
  return drawing.fibReverse === true ? a + (b - a) * level : b - (b - a) * level;
}

function fibonacciLevels(drawing: Drawing): AnalysisDrawingSnapshot["levels"] {
  const defaults = drawing.type === "fibonacci-extension" ? DEFAULT_FIB_EXTENSION : DEFAULT_FIB_RETRACEMENT;
  const configured = Array.isArray(drawing.fibLevels) && drawing.fibLevels.length ? drawing.fibLevels : defaults;
  return configured
    .filter((level) => level.visible !== false && Number.isFinite(level.value))
    .map((level) => ({
      key: `fib-${level.value}`,
      label: level.text?.trim() || `${level.value * 100}%`,
      price: fibonacciLevelPrice(drawing, level.value),
      ratio: level.value,
    }))
    .filter((level) => Number.isFinite(level.price));
}

function profileBins(levels: ReturnType<typeof calculateOrderFlowRangeProfile>["levels"]): AnalysisOrderFlowProfileLevelSnapshot[] {
  if (!levels.length) return [];
  const sorted = [...levels].sort((a, b) => a.priceBin - b.priceBin);
  const target = Math.min(AI_ANALYSIS_POLICY.profileTargetBins, AI_ANALYSIS_POLICY.profileMaxBins);
  const groupSize = Math.max(1, Math.ceil(sorted.length / target));
  const bins: AnalysisOrderFlowProfileLevelSnapshot[] = [];
  for (let offset = 0; offset < sorted.length; offset += groupSize) {
    const group = sorted.slice(offset, offset + groupSize);
    const buyVolume = group.reduce((sum, level) => sum + level.buyVol, 0);
    const sellVolume = group.reduce((sum, level) => sum + level.sellVol, 0);
    const totalVolume = buyVolume + sellVolume;
    const weightedPrice = totalVolume > 0
      ? group.reduce((sum, level) => sum + level.priceBin * (level.buyVol + level.sellVol), 0) / totalVolume
      : group.reduce((sum, level) => sum + level.priceBin, 0) / group.length;
    const tradeCount = group.reduce((sum, level) => sum + (level.totalCount ?? 0), 0);
    const buyTradeCount = group.reduce((sum, level) => sum + (level.buyCount ?? 0), 0);
    const sellTradeCount = group.reduce((sum, level) => sum + (level.sellCount ?? 0), 0);
    const value = group.reduce((sum, level) => sum + (level.value ?? 0), 0);
    const magnitude = group.reduce((sum, level) => sum + (level.magnitude ?? 0), 0);
    bins.push({
      price: weightedPrice,
      buyVolume,
      sellVolume,
      totalVolume,
      ...(group.some((level) => typeof level.value === "number" && Number.isFinite(level.value)) ? { value } : {}),
      ...(group.some((level) => typeof level.magnitude === "number" && Number.isFinite(level.magnitude)) ? { magnitude } : {}),
      ...(group.some((level) => typeof level.totalCount === "number" && Number.isFinite(level.totalCount)) ? { tradeCount } : {}),
      ...(group.some((level) => typeof level.buyCount === "number" && Number.isFinite(level.buyCount)) ? { buyTradeCount } : {}),
      ...(group.some((level) => typeof level.sellCount === "number" && Number.isFinite(level.sellCount)) ? { sellTradeCount } : {}),
    });
  }
  return bins.slice(0, AI_ANALYSIS_POLICY.profileMaxBins);
}

function drawingSnapshot(
  drawing: Drawing,
  series: FootprintSeries,
  positionRiskSettings: PositionRiskSettings,
): AnalysisDrawingSnapshot {
  const points = drawing.points.filter((point) => Number.isFinite(point.time) && Number.isFinite(point.price)).map((point) => ({ time: point.time, price: point.price }));
  const base: AnalysisDrawingSnapshot = {
    id: drawing.id,
    type: drawing.type,
    ...(drawing.text?.trim() ? { label: drawing.text.trim() } : {}),
    status: drawingStatus(drawing),
    points,
    numericallySupported: false,
  };
  if (LINE_TYPES.has(drawing.type) && points[0]) return { ...base, numericallySupported: true, price: points[0].price };
  if (ZONE_TYPES.has(drawing.type) && points.length >= 2) {
    return { ...base, numericallySupported: true, low: Math.min(points[0].price, points[1].price), high: Math.max(points[0].price, points[1].price) };
  }
  if (TREND_TYPES.has(drawing.type) && points.length >= 2) return { ...base, numericallySupported: true };
  if ((drawing.type === "long-position" || drawing.type === "short-position") && points.length >= 2) {
    const positionBase: AnalysisDrawingSnapshot = {
      ...base,
      numericallySupported: true,
      entry: points[0].price,
      stop: points[1].price,
      ...(points[2] ? { target: points[2].price } : {}),
    };
    if (drawing.ladder !== undefined) {
      const ladderResult = calculatePositionEntryLadder(drawing, positionRiskSettings);
      if (ladderResult.valid) {
        return {
          ...positionBase,
          summary: {
            ladderValid: true,
            ladderCount: ladderResult.count,
            ladderSizeMode: ladderResult.sizeMode,
            ladderSizeBasis: ladderResult.sizeBasis,
            ladderRangeEnd: ladderResult.rangeEnd,
            ladderAvgEntry: ladderResult.avgEntry,
            ladderTotalUsd: ladderResult.totalUsd,
            ladderTotalQty: ladderResult.totalQty,
            ladderTotalStopLoss: ladderResult.totalStopLoss,
            ladderNetReward: ladderResult.netReward,
            ladderRiskReward: ladderResult.riskReward,
            ladderNetRiskReward: ladderResult.netRiskReward,
          },
        };
      }
      return {
        ...positionBase,
        status: "error",
        warnings: [ladderResult.errorMessage],
        summary: {
          ladderValid: false,
          ladderErrorCode: ladderResult.errorCode,
        },
      };
    }
    return positionBase;
  }
  if ((drawing.type === "fibonacci-retracement" && points.length >= 2)
    || (drawing.type === "fibonacci-extension" && points.length >= 3)) {
    return { ...base, numericallySupported: true, levels: fibonacciLevels(drawing) };
  }
  if (drawing.type === "anchored-vwap" && points[0]) {
    const result = calculateAnchoredVwap(series.listReadonly(), points[0].time);
    const samples = result.points
      .filter((point): point is { time: number; value: number } => typeof point.value === "number" && Number.isFinite(point.value))
      .slice(-AI_ANALYSIS_POLICY.anchoredVwapSamples)
      .map((point) => ({ time: point.time, value: point.value }));
    const lastValue = samples.at(-1)?.value ?? null;
    return {
      ...base,
      status: base.status === "ok" && !samples.length ? "no-data" : base.status,
      numericallySupported: true,
      series: samples.length ? [{ key: "avwap", label: "Anchored VWAP", unit: "price", samples }] : [],
      summary: { anchorTime: points[0].time, lastValue },
      ...(!samples.length ? { warnings: ["Anchored VWAP has no numeric value in loaded history"] } : {}),
    };
  }
  if (drawing.type === "fixed-range-volume-profile" && points.length >= 2) {
    const from = Math.min(points[0].time, points[1].time);
    const to = Math.max(points[0].time, points[1].time);
    const settings = normalizeFixedRangeOrderFlowProfileSettings(drawing as unknown as Record<string, unknown>);
    const result = calculateOrderFlowRangeProfile(series.listReadonly(), from, to, {
      profileMetric: settings.profileMetric,
      profileSide: settings.profileSide,
      valueAreaPercent: settings.valueAreaPercent ?? 0.7,
      developing: false,
      priceStep: series.config.priceStep,
      allowOhlcvEstimate: true,
    });
    const hasData = result.levels.length > 0;
    const estimatedLabel = result.isEstimated ? tOr("indicator.volumeProfile.estimated") : undefined;
    const unavailableLabel = result.availability === "unavailable"
      ? tOr("indicator.volumeProfile.estimatedMetricUnsupported")
      : undefined;
    const hasIncompleteCoverage = !result.complete || !result.dataComplete;
    return {
      ...base,
      status: base.status === "ok" && result.availability === "unavailable"
        ? "unsupported"
        : base.status === "ok" && !hasData
          ? "no-data"
          : base.status,
      numericallySupported: true,
      profile: {
        metric: result.profileMetric,
        side: result.profileSide,
        ...(result.availability ? { availability: result.availability } : {}),
        ...(result.unavailableReason ? { unavailableReason: result.unavailableReason } : {}),
        ...(result.capabilities ? {
          capabilities: {
            metrics: { ...result.capabilities.metrics },
            sides: { ...result.capabilities.sides },
          },
        } : {}),
        ...(estimatedLabel ? { provenance: result.provenance, sourceLabel: estimatedLabel } : {}),
        valueAreaPercent: settings.valueAreaPercent ?? 0.7,
        requestedFrom: result.requestedFrom,
        requestedTo: result.requestedTo,
        coverage: result.coverage,
        complete: result.complete,
        dataComplete: result.dataComplete,
        poc: result.poc,
        vah: result.vah,
        val: result.val,
        totalVolume: result.totalVolume,
        ...(typeof result.totalTradeCount === "number" && Number.isFinite(result.totalTradeCount) ? { totalTradeCount: result.totalTradeCount } : {}),
        bins: profileBins(result.levels),
      },
      ...(estimatedLabel || unavailableLabel || hasIncompleteCoverage ? {
        warnings: [
          ...(estimatedLabel ? [estimatedLabel] : []),
          ...(unavailableLabel ? [unavailableLabel] : []),
          ...(hasIncompleteCoverage ? [`Fixed range profile coverage ${(result.coverage * 100).toFixed(1)}%; footprint data may be incomplete`] : []),
        ],
      } : {}),
    };
  }
  if (isPatternTool(drawing.type)) {
    const tools = extendedDrawingTools();
    if (tools) return { ...base, numericallySupported: true, pattern: tools.patternSnapshot(drawing) };
    requestExtendedDrawingTools();
    return { ...base, warnings: ["Chart pattern ratios and labels are not loaded yet"] };
  }
  return base;
}

function sizeOf(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

// Conservative upper bound: ten numeric fields (at most 24 JSON bytes each), keys, and separators.
const ESTIMATED_FOOTPRINT_BYTES_PER_CELL = 402;

function snapshotFootprintArrayByteLength(cells: readonly AnalysisFootprintCellSnapshot[]): number {
  // Footprint snapshots contain only numeric values and ASCII property names, so string length is byte length.
  return JSON.stringify(cells)?.length ?? 2;
}

function footprintPropertyByteLength(candle: object, footprintBytes: number): number {
  // "footprint": is 12 ASCII bytes; JSON adds one comma if the candle has another key.
  return footprintBytes + 12 + (Object.keys(candle).length > 1 ? 1 : 0);
}

function shrinkProfileBins(snapshot: ChartAnalysisSnapshot, minimum: number, factor: number): boolean {
  let changed = false;
  for (const drawing of snapshot.drawings) {
    const bins = drawing.profile?.bins;
    if (!bins || bins.length <= minimum) continue;
    const nextLength = Math.max(minimum, Math.floor(bins.length * factor));
    const groupSize = Math.max(1, Math.ceil(bins.length / nextLength));
    const merged: AnalysisOrderFlowProfileLevelSnapshot[] = [];
    for (let offset = 0; offset < bins.length; offset += groupSize) {
      const group = bins.slice(offset, offset + groupSize);
      const buyVolume = group.reduce((sum, item) => sum + item.buyVolume, 0);
      const sellVolume = group.reduce((sum, item) => sum + item.sellVolume, 0);
      const totalVolume = buyVolume + sellVolume;
      const price = totalVolume > 0
        ? group.reduce((sum, item) => sum + item.price * item.totalVolume, 0) / totalVolume
        : group.reduce((sum, item) => sum + item.price, 0) / group.length;
      merged.push({
        price,
        buyVolume,
        sellVolume,
        totalVolume,
        ...(group.some((item) => typeof item.value === "number") ? { value: group.reduce((sum, item) => sum + (item.value ?? 0), 0) } : {}),
        ...(group.some((item) => typeof item.magnitude === "number") ? { magnitude: group.reduce((sum, item) => sum + (item.magnitude ?? 0), 0) } : {}),
        ...(group.some((item) => typeof item.tradeCount === "number") ? { tradeCount: group.reduce((sum, item) => sum + (item.tradeCount ?? 0), 0) } : {}),
        ...(group.some((item) => typeof item.buyTradeCount === "number") ? { buyTradeCount: group.reduce((sum, item) => sum + (item.buyTradeCount ?? 0), 0) } : {}),
        ...(group.some((item) => typeof item.sellTradeCount === "number") ? { sellTradeCount: group.reduce((sum, item) => sum + (item.sellTradeCount ?? 0), 0) } : {}),
      });
    }
    drawing.profile!.bins = merged.slice(-nextLength);
    changed = true;
  }
  return changed;
}

function dropOldestFootprintDetails(snapshot: ChartAnalysisSnapshot, bytesNeeded: number): boolean {
  let bytesRemoved = 0;
  for (const candle of snapshot.candles) {
    if (!candle.footprint?.length) continue;
    bytesRemoved += footprintPropertyByteLength(candle, snapshotFootprintArrayByteLength(candle.footprint));
    delete candle.footprint;
    if (bytesRemoved >= bytesNeeded) break;
  }
  return bytesRemoved > 0;
}

function shrinkDrawingSeries(snapshot: ChartAnalysisSnapshot, minimum: number, factor: number): boolean {
  let changed = false;
  for (const drawing of snapshot.drawings) {
    for (const series of drawing.series ?? []) {
      if (series.samples.length <= minimum) continue;
      const nextLength = Math.max(minimum, Math.floor(series.samples.length * factor));
      series.samples = series.samples.slice(-nextLength);
      changed = true;
    }
  }
  return changed;
}

function shrinkIndicatorSamples(snapshot: ChartAnalysisSnapshot, minimum: number, factor: number): boolean {
  let changed = false;
  for (const indicator of snapshot.indicators) {
    for (const series of indicator.series) {
      if (series.samples.length <= minimum) continue;
      const nextLength = Math.max(minimum, Math.floor(series.samples.length * factor));
      series.samples = series.samples.slice(-nextLength);
      changed = true;
    }
  }
  return changed;
}

function shrinkObjects(snapshot: ChartAnalysisSnapshot, minimum: number, factor: number): boolean {
  const total = snapshot.levels.length + snapshot.drawings.length;
  if (total <= minimum) return false;
  const nextTotal = Math.max(minimum, Math.floor(total * factor));
  const keepLevels = Math.min(snapshot.levels.length, nextTotal);
  snapshot.levels = snapshot.levels.slice(0, keepLevels);
  snapshot.drawings = snapshot.drawings.slice(0, Math.max(0, nextTotal - keepLevels));
  return nextTotal < total;
}

export function fitAnalysisSnapshotToBytes(snapshot: ChartAnalysisSnapshot, maxBytes: number): void {
  let bytes = sizeOf(snapshot);
  if (bytes <= maxBytes) return;
  const richDetailWarning = `Analysis input exceeded ${maxBytes} bytes; oldest rich detail was reduced first`;
  let warningBytes = 0;
  if (!snapshot.warnings.includes(richDetailWarning)) {
    warningBytes = JSON.stringify(richDetailWarning).length + (snapshot.warnings.length > 0 ? 1 : 0);
    snapshot.warnings.push(richDetailWarning);
    bytes += warningBytes;
  }

  while (bytes > maxBytes && shrinkProfileBins(snapshot, 48, 0.75)) bytes = sizeOf(snapshot);
  if (bytes > maxBytes && dropOldestFootprintDetails(snapshot, bytes - maxBytes)) bytes = sizeOf(snapshot);
  while (bytes > maxBytes && shrinkDrawingSeries(snapshot, 32, 0.75)) bytes = sizeOf(snapshot);
  while (bytes > maxBytes && shrinkIndicatorSamples(snapshot, 64, 0.75)) bytes = sizeOf(snapshot);

  while (bytes > maxBytes && snapshot.candles.length > 64) {
    snapshot.candles = snapshot.candles.slice(-Math.max(64, Math.floor(snapshot.candles.length * 0.75)));
    bytes = sizeOf(snapshot);
  }
  while (bytes > maxBytes && shrinkIndicatorSamples(snapshot, 16, 0.75)) bytes = sizeOf(snapshot);
  while (bytes > maxBytes && shrinkObjects(snapshot, 20, 0.75)) bytes = sizeOf(snapshot);
  while (bytes > maxBytes && snapshot.candles.length > 1) {
    snapshot.candles = snapshot.candles.slice(-Math.max(1, Math.floor(snapshot.candles.length / 2)));
    bytes = sizeOf(snapshot);
  }
  while (bytes > maxBytes && shrinkIndicatorSamples(snapshot, 1, 0.5)) bytes = sizeOf(snapshot);
  while (bytes > maxBytes && shrinkObjects(snapshot, 0, 0.5)) bytes = sizeOf(snapshot);
  while (bytes > maxBytes && snapshot.indicators.length) {
    snapshot.indicators.pop();
    bytes = sizeOf(snapshot);
  }

  if (bytes > maxBytes && snapshot.warnings.length > 1) {
    snapshot.warnings = ["Analysis input reduced to byte limit while preserving the newest market context and viewport metadata"];
  }
}

function footprintCell(cell: FootprintCell): AnalysisFootprintCellSnapshot {
  return {
    price: cell.priceBin,
    buyVolume: cell.buyVol,
    sellVolume: cell.sellVol,
    totalVolume: cell.buyVol + cell.sellVol,
    delta: cell.buyVol - cell.sellVol,
    ...(typeof cell.count === "number" && Number.isFinite(cell.count) ? { tradeCount: cell.count } : {}),
    ...(typeof cell.buyCount === "number" && Number.isFinite(cell.buyCount) ? { buyTradeCount: cell.buyCount } : {}),
    ...(typeof cell.sellCount === "number" && Number.isFinite(cell.sellCount) ? { sellTradeCount: cell.sellCount } : {}),
    ...(typeof cell.liquidationBuyVol === "number" && Number.isFinite(cell.liquidationBuyVol) ? { liquidationBuyVolume: cell.liquidationBuyVol } : {}),
    ...(typeof cell.liquidationSellVol === "number" && Number.isFinite(cell.liquidationSellVol) ? { liquidationSellVolume: cell.liquidationSellVol } : {}),
  };
}

function fullFootprintCells(bar: FootprintBar): AnalysisFootprintCellSnapshot[] {
  return [...bar.cells.values()].sort((a, b) => a.priceBin - b.priceBin).map(footprintCell);
}

function normalizeTimeRange(range: AnalysisSnapshotOptions["visibleTimeRange"]): { from: number; to: number } | null {
  if (!range || !Number.isFinite(range.from) || !Number.isFinite(range.to)) return null;
  return { from: Math.min(range.from, range.to), to: Math.max(range.from, range.to) };
}

function normalizePriceRange(range: AnalysisSnapshotOptions["visiblePriceRange"]): { low: number; high: number } | null {
  if (!range || !Number.isFinite(range.low) || !Number.isFinite(range.high)) return null;
  return { low: Math.min(range.low, range.high), high: Math.max(range.low, range.high) };
}

function levelIntersectsPriceRange(level: AnalysisLevelSnapshot, range: { low: number; high: number }): boolean {
  if (typeof level.price === "number") return level.price >= range.low && level.price <= range.high;
  if (typeof level.low === "number" && typeof level.high === "number") return level.high >= range.low && level.low <= range.high;
  return true;
}

export function countClosedBars(bars: readonly FootprintBar[], intervalMs: number, now: number): number {
  const len = bars.length;
  if (len === 0) return 0;
  if (bucketEnd(bars[len - 1].startTime, intervalMs) <= now) return len;
  if (len >= 2 && bucketEnd(bars[len - 2].startTime, intervalMs) <= now) return len - 1;
  let low = 0;
  let high = len - 2;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (bucketEnd(bars[mid].startTime, intervalMs) <= now) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

/**
 * The snapshot a caller may edit: its lists and their entries are copies, so trimming a list or
 * changing a field does not reach the cached one. Data nested deeper (footprint cells, indicator
 * samples, profile bins) is shared and read-only.
 */
export function copyAnalysisSnapshot(snapshot: ChartAnalysisSnapshot, capturedAt: number): ChartAnalysisSnapshot {
  return {
    ...snapshot,
    capturedAt,
    candles: snapshot.candles.map((candle) => ({ ...candle })),
    levels: snapshot.levels.map((level) => ({ ...level })),
    drawings: snapshot.drawings.map((drawing) => ({ ...drawing })),
    indicators: snapshot.indicators.map((indicator) => ({ ...indicator })),
    ...(snapshot.tpoProfiles ? { tpoProfiles: snapshot.tpoProfiles.map(cloneTpoProfileSnapshot) } : {}),
    warnings: snapshot.warnings.slice(),
  };
}

/** Copies a TPO profile entry so a cached snapshot never shares arrays or objects with a caller. */
export function cloneTpoProfileSnapshot(profile: AnalysisTpoProfileSnapshot): AnalysisTpoProfileSnapshot {
  return {
    ...profile,
    sessionStarts: [...profile.sessionStarts],
    ...(profile.orderFlowLevels ? { orderFlowLevels: { ...profile.orderFlowLevels } } : {}),
  };
}

export function buildChartAnalysisSnapshot(args: {
  panelId: string;
  market: string;
  timeframe: string;
  intervalMs: number;
  selectionGeneration: number;
  series: FootprintSeries;
  analysis: AnalysisContext;
  analysisRevision: AnalysisRevisionSnapshot;
  indicators: AnalysisIndicatorSnapshot[];
  tpoProfiles?: AnalysisTpoProfileSnapshot[];
  positionRiskSettings?: PositionRiskSettings;
  options?: AnalysisSnapshotOptions;
}): ChartAnalysisSnapshot {
  const now = args.options?.now ?? Date.now();
  const timeRange = normalizeTimeRange(args.options?.visibleTimeRange);
  const priceRange = normalizePriceRange(args.options?.visiblePriceRange);
  const maxCandles = Math.max(0, Math.floor(args.options?.maxCandles ?? AI_ANALYSIS_POLICY.candleBars));
  const maxObjects = args.options?.maxLevelsAndDrawings ?? DEFAULT_MAX_OBJECTS;
  const excluded = args.options?.excludedSourceIds ?? new Set<string>();
  const includeHidden = args.options?.includeHiddenSources === true;
  const allBars = args.series.listReadonly();
  const closedCount = countClosedBars(allBars, args.intervalMs, now);

  let scopedCount = 0;
  let selectedBars: readonly FootprintBar[] = [];

  if (!timeRange) {
    scopedCount = closedCount;
    selectedBars = allBars.slice(Math.max(0, closedCount - maxCandles), closedCount);
  } else {
    let lowStart = 0;
    let highStart = closedCount;
    while (lowStart < highStart) {
      const mid = (lowStart + highStart) >>> 1;
      if (bucketEnd(allBars[mid].startTime, args.intervalMs) <= timeRange.from) {
        lowStart = mid + 1;
      } else {
        highStart = mid;
      }
    }
    const rangeStart = lowStart;

    let lowEnd = rangeStart;
    let highEnd = closedCount;
    while (lowEnd < highEnd) {
      const mid = (lowEnd + highEnd) >>> 1;
      if (allBars[mid].startTime <= timeRange.to) {
        lowEnd = mid + 1;
      } else {
        highEnd = mid;
      }
    }
    const rangeEnd = Math.max(rangeStart, lowEnd);
    scopedCount = rangeEnd - rangeStart;
    selectedBars = allBars.slice(Math.max(rangeStart, rangeEnd - maxCandles), rangeEnd);
  }

  const warnings: string[] = [];
  let detailedFootprintBars = 0;
  const footprintCandidates: { bar: FootprintBar; candleIndex: number }[] = [];
  const candles = selectedBars.map((bar, index) => {
    const barsFromEnd = selectedBars.length - index;
    const footprintMeasured = bar.cells.size > 0;
    const includeOrderFlowSummary = footprintMeasured && barsFromEnd <= AI_ANALYSIS_POLICY.orderFlowSummaryBars;
    const includeDeltaBySize = barsFromEnd <= AI_ANALYSIS_POLICY.deltaBySizeBars;
    const includeFootprint = footprintMeasured && barsFromEnd <= AI_ANALYSIS_POLICY.fullFootprintBars;
    if (includeFootprint) {
      detailedFootprintBars++;
      footprintCandidates.push({ bar, candleIndex: index });
    }
    return {
      time: bar.startTime,
      endTime: bucketEnd(bar.startTime, args.intervalMs),
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
      volume: bar.volume,
      ...(includeOrderFlowSummary && Number.isFinite(bar.delta) ? { delta: bar.delta } : {}),
      ...(includeOrderFlowSummary && Number.isFinite(bar.count) ? { count: bar.count } : {}),
      ...(includeDeltaBySize && Array.isArray(bar.deltaBySize) && bar.deltaBySize.every(Number.isFinite) ? { deltaBySize: [...bar.deltaBySize] } : {}),
      ...(includeOrderFlowSummary && typeof bar.liquidationBuyVol === "number" && Number.isFinite(bar.liquidationBuyVol) ? { liquidationBuyVolume: bar.liquidationBuyVol } : {}),
      ...(includeOrderFlowSummary && typeof bar.liquidationSellVol === "number" && Number.isFinite(bar.liquidationSellVol) ? { liquidationSellVolume: bar.liquidationSellVol } : {}),
    };
  });
  const measuredFootprintBars = selectedBars.filter((bar) => bar.cells.size > 0).length;
  if (measuredFootprintBars > detailedFootprintBars) warnings.push(`Detailed footprint cells are limited to the latest ${AI_ANALYSIS_POLICY.fullFootprintBars} contiguous candles`);
  if (scopedCount > selectedBars.length) warnings.push(`Candle context is limited to the latest ${selectedBars.length} contiguous bars`);
  if (timeRange && !selectedBars.length) warnings.push("No closed candles intersect the visible time range");

  let levels = automaticLevels(args.analysis)
    .filter((item) => (includeHidden || item.status !== "hidden") && !excluded.has(`level:${item.id}`))
    .filter((item) => !priceRange || levelIntersectsPriceRange(item, priceRange));
  const riskSettings = normalizePositionRiskSettings(
    args.positionRiskSettings
    ?? args.analysis.drawings?.getPositionRiskSettings?.()
    ?? DEFAULT_POSITION_RISK_SETTINGS,
  );
  let drawings = args.analysis.drawings.listForMarket(args.market)
    .filter((drawing) => (includeHidden || drawing.visible !== false) && !excluded.has(`drawing:${drawing.id}`))
    .map((drawing) => drawingSnapshot(drawing, args.series, riskSettings));
  const totalObjects = levels.length + drawings.length;
  if (totalObjects > maxObjects) {
    warnings.push(`Level/drawing scope was reduced from ${totalObjects} to ${maxObjects}`);
    const keepLevels = Math.min(levels.length, maxObjects);
    levels = levels.slice(0, keepLevels);
    drawings = drawings.slice(0, Math.max(0, maxObjects - keepLevels));
  }
  const indicators = args.indicators.filter((item) => (includeHidden || item.status !== "hidden") && !excluded.has(`indicator:${item.instanceId}`));
  for (const indicator of indicators) if (indicator.status !== "ok" && indicator.status !== "hidden") warnings.push(`${indicator.name}: ${indicator.status}`);

  const snapshot: ChartAnalysisSnapshot = {
    schemaVersion: 1,
    panelId: args.panelId,
    market: args.market,
    timeframe: args.timeframe,
    intervalMs: args.intervalMs,
    selectionGeneration: args.selectionGeneration,
    capturedAt: now,
    lastClosedBarEnd: candles.at(-1)?.endTime ?? null,
    historyStatus: allBars.length ? "ready" : "empty",
    automaticAnalysisStatus: args.analysisRevision.canonical.status,
    ...(timeRange && priceRange ? { viewport: { timeFrom: timeRange.from, timeTo: timeRange.to, priceLow: priceRange.low, priceHigh: priceRange.high } } : {}),
    candles,
    levels,
    drawings,
    indicators,
    ...(args.tpoProfiles?.length ? { tpoProfiles: args.tpoProfiles.map(cloneTpoProfileSnapshot) } : {}),
    warnings,
  };
  const maxBytes = args.options?.maxBytes ?? AI_ANALYSIS_POLICY.snapshotTargetBytes;
  const hasShrinkableProfileBins = snapshot.drawings.some((drawing) => (drawing.profile?.bins.length ?? 0) > 48);
  if (footprintCandidates.length > 0 && !hasShrinkableProfileBins) {
    const baseBytes = sizeOf(snapshot);
    const candidates = footprintCandidates.map(({ bar, candleIndex }) => ({
      bar,
      candle: snapshot.candles[candleIndex],
      estimatedBytes: bar.cells.size * ESTIMATED_FOOTPRINT_BYTES_PER_CELL + 15,
    }));
    const estimatedTotal = candidates.reduce((sum, candidate) => sum + candidate.estimatedBytes, 0);
    let firstKept = 0;
    if (baseBytes + estimatedTotal > maxBytes) {
      let estimatedBytes = 0;
      firstKept = candidates.length;
      for (let index = candidates.length - 1; index >= 0; index--) {
        if (estimatedBytes + candidates[index].estimatedBytes > maxBytes - baseBytes) break;
        estimatedBytes += candidates[index].estimatedBytes;
        firstKept = index;
      }
    }

    let exactDetailBytes = 0;
    const attach = (index: number): number => {
      const candidate = candidates[index];
      const cells = fullFootprintCells(candidate.bar);
      candidate.candle.footprint = cells;
      return footprintPropertyByteLength(candidate.candle, JSON.stringify(cells)?.length ?? 2);
    };
    const costs = new Array<number>(candidates.length).fill(0);
    for (let index = firstKept; index < candidates.length; index++) {
      costs[index] = attach(index);
      exactDetailBytes += costs[index];
    }

    let exceedsLimit = baseBytes + exactDetailBytes > maxBytes;
    while (!exceedsLimit && firstKept > 0) {
      const index = firstKept - 1;
      const cost = attach(index);
      if (baseBytes + exactDetailBytes + cost > maxBytes) {
        delete candidates[index].candle.footprint;
        exceedsLimit = true;
        break;
      }
      costs[index] = cost;
      exactDetailBytes += cost;
      firstKept = index;
    }

    if (exceedsLimit) {
      const richDetailWarning = `Analysis input exceeded ${maxBytes} bytes; oldest rich detail was reduced first`;
      const warningBytes = JSON.stringify(richDetailWarning).length + (snapshot.warnings.length > 0 ? 1 : 0);
      snapshot.warnings.push(richDetailWarning);
      exactDetailBytes += warningBytes;
      while (baseBytes + exactDetailBytes > maxBytes && firstKept < candidates.length) {
        delete candidates[firstKept].candle.footprint;
        exactDetailBytes -= costs[firstKept];
        firstKept++;
      }
    }
  } else {
    for (const { bar, candleIndex } of footprintCandidates) {
      snapshot.candles[candleIndex].footprint = fullFootprintCells(bar);
    }
  }
  fitAnalysisSnapshotToBytes(snapshot, maxBytes);
  return snapshot;
}
