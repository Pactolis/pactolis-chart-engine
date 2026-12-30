import {
  accumulateOrderFlowProfileBar,
  calculateOrderFlowProfileVolumeLevels,
  cloneOrderFlowProfileAccumulator,
  createOrderFlowProfileAccumulator,
  finishOrderFlowProfile,
  type OrderFlowProfileAccumulator,
  type OrderFlowProfileLevel,
  type OrderFlowProfileOptions,
  type OrderFlowProfileResult,
} from "./orderFlowProfile.js";
import type { TpoBracketBar } from "./tpoProfile.js";
import { sessionWindowIndexAt, type SessionWindow } from "./sessionWindows.js";
import { trText } from "../chartLocaleFallbacks.js";
import {
  incrementPerformanceCounter,
  isPerformanceTelemetryEnabled,
  recordPerformanceDuration,
} from "../performanceTelemetry.js";
import {
  DEFAULT_TPO_ORDER_FLOW_PROFILE_SETTINGS,
  TPO_ORDER_FLOW_PROFILE_METRICS,
  TPO_ORDER_FLOW_PROFILE_SIDES,
  resolveTpoOrderFlowProfileSettings,
  type TpoOrderFlowProfileMetric,
  type TpoOrderFlowProfileSettings,
  type TpoOrderFlowProfileSide,
  type TpoProfilePeriod,
} from "../settings.js";
import type { FootprintBar } from "../types.js";

export {
  DEFAULT_TPO_ORDER_FLOW_PROFILE_SETTINGS,
  TPO_ORDER_FLOW_PROFILE_METRICS,
  TPO_ORDER_FLOW_PROFILE_SIDES,
  resolveTpoOrderFlowProfileSettings,
  type TpoOrderFlowProfileMetric,
  type TpoOrderFlowProfileSettings,
  type TpoOrderFlowProfileSide,
};

export interface TpoOrderFlowSeriesLike {
  readonly config: {
    readonly intervalMs: number;
    readonly priceStep: number;
  };
  readonly revision: number;
  readonly structureRevision?: number;
  readonly nonTailRevision?: number;
  readonly cellsRevision?: number;
  readonly nonTailCellsRevision?: number;
  readonly resetEpoch?: number;
  hasEvictedCellsInRange?(from: number, to: number): boolean;
  listReadonly(): readonly FootprintBar[];
}

export interface TpoOrderFlowGroupLike {
  readonly sessionStarts: readonly number[];
  readonly firstBracketIndex: number;
  readonly lastBracketIndex: number;
  readonly firstIdx: number;
  readonly lastIdx: number;
}

/**
 * Volume POC/VAH/VAL of one TPO session's order-flow profile (CE #571). Drawn for every
 * metric; the selected metric only changes the histogram.
 */
export interface TpoOrderFlowVolumeLevels {
  readonly poc: number | null;
  readonly vah: number | null;
  readonly val: number | null;
  /** Levels come from the footprint data that exists; some brackets or cells are missing. */
  readonly missingData: boolean;
  /** Levels come from an OHLCV spread (no exact footprint in the session). */
  readonly estimated: boolean;
}

export interface TpoSessionOrderFlowProfile {
  readonly sessionId: string;
  readonly firstIdx: number;
  readonly lastIdx: number;
  readonly metric: TpoOrderFlowProfileMetric;
  readonly side: TpoOrderFlowProfileSide;
  readonly result: OrderFlowProfileResult;
  readonly maxMagnitude: number;
  readonly missingBracketIndices: readonly number[];
  readonly totalBracketCount: number;
  readonly exactBracketCount: number;
  readonly hasMissingFootprint: boolean;
  readonly unavailable: boolean;
  readonly peakPriceBin: number | null;
  readonly peakValue: number | null;
  readonly label: string;
  /** Volume-based levels, independent of `metric` (CE #571). */
  readonly volumeLevels: TpoOrderFlowVolumeLevels;
}

interface TailBarSnap {
  bar: FootprintBar;
  startTime: number;
  volume: number;
  delta: number;
  count: number;
  cellsSize: number;
  cellRevision: number | undefined;
}

interface CachedOrderFlowSession {
  cacheId: string;
  firstIdx: number;
  lastIdx: number;
  firstBracketIndex: number;
  lastBracketIndex: number;
  firstBar: FootprintBar | undefined;
  lastBar: FootprintBar | undefined;
  isTailSession: boolean;
  prefixEndIdx: number;
  prefixAcc: OrderFlowProfileAccumulator | null;
  prefixMissingBracketIndices: number[];
  prefixCheckedThroughBracket: number;
  tailSnap: TailBarSnap | null;
  sourceBars: readonly FootprintBar[] | null;
  sourceCellRevs: readonly (number | undefined)[] | null;
  profile: TpoSessionOrderFlowProfile;
}

export interface TpoOrderFlowCacheState {
  readonly series: TpoOrderFlowSeriesLike;
  readonly period: TpoProfilePeriod;
  readonly settingsKey: string;
  readonly nonTailRevision: number | undefined;
  readonly cellsRevision: number | undefined;
  readonly structureRevision: number | undefined;
  readonly resetEpoch: number | undefined;
  readonly entries: ReadonlyMap<string, CachedOrderFlowSession>;
  readonly profiles: readonly TpoSessionOrderFlowProfile[];
  readonly profilesBySessionId: ReadonlyMap<string, TpoSessionOrderFlowProfile>;
}

function formatMetricValue(value: number): string {
  if (!Number.isFinite(value)) return "0";
  if (Math.abs(value - Math.round(value)) <= 1e-9) {
    return String(Math.round(value));
  }
  return String(Number(value.toFixed(2)));
}

function metricDisplayName(metric: TpoOrderFlowProfileMetric): string {
  switch (metric) {
    case "volume":
      return trText("analysis.tpo.profile.metric.volume", "Volume");
    case "delta":
      return trText("analysis.tpo.profile.metric.delta", "Delta");
    case "trade-count":
      return trText("analysis.tpo.profile.metric.tradeCount", "Trade Count");
    case "average-trade-size":
      return trText("analysis.tpo.profile.metric.averageTradeSize", "Avg Size");
  }
}

function bracketHasExactFootprint(
  bars: readonly FootprintBar[],
  bracket: TpoBracketBar | undefined,
): boolean {
  if (!bracket) return false;
  for (let i = bracket.firstIdx; i <= bracket.lastIdx; i++) {
    const bar = bars[i];
    if (!bar || bar.cells.size === 0) return false;
  }
  return true;
}

function snapTailBar(bar: FootprintBar): TailBarSnap {
  return {
    bar,
    startTime: bar.startTime,
    volume: bar.volume,
    delta: bar.delta,
    count: bar.count,
    cellsSize: bar.cells.size,
    cellRevision: bar.cellRevision,
  };
}

function sameTailBar(snap: TailBarSnap | null, bar: FootprintBar | undefined): boolean {
  if (!snap || !bar) return false;
  return snap.bar === bar
    && snap.startTime === bar.startTime
    && Object.is(snap.volume, bar.volume)
    && Object.is(snap.delta, bar.delta)
    && snap.count === bar.count
    && snap.cellsSize === bar.cells.size
    && snap.cellRevision === bar.cellRevision;
}

function closedBarsMatchWithoutRevision(
  cached: CachedOrderFlowSession,
  bars: readonly FootprintBar[],
  firstIdx: number,
  endIdx: number,
): boolean {
  if (!cached.sourceBars || !cached.sourceCellRevs) return false;
  const expectedLen = endIdx - firstIdx + 1;
  if (expectedLen < 0 || cached.sourceBars.length !== expectedLen) return false;
  for (let i = 0; i < expectedLen; i++) {
    const bar = bars[firstIdx + i];
    if (!bar || bar !== cached.sourceBars[i] || bar.cellRevision !== cached.sourceCellRevs[i]) {
      return false;
    }
  }
  return true;
}

function summarizeProfileResult(
  sessionId: string,
  group: TpoOrderFlowGroupLike,
  metric: TpoOrderFlowProfileMetric,
  side: TpoOrderFlowProfileSide,
  result: OrderFlowProfileResult,
  missingBracketIndices: readonly number[],
  acc: OrderFlowProfileAccumulator,
  valueAreaPercent: number,
): TpoSessionOrderFlowProfile {
  const rawLevels = calculateOrderFlowProfileVolumeLevels(acc, valueAreaPercent);
  const volumeLevels: TpoOrderFlowVolumeLevels = {
    poc: rawLevels.poc,
    vah: rawLevels.vah,
    val: rawLevels.val,
    estimated: rawLevels.estimated,
    missingData: !rawLevels.estimated && (rawLevels.partial || missingBracketIndices.length > 0),
  };
  let hasAnyFiniteValue = false;
  let maxMagnitude = 0;
  let bestLevel: OrderFlowProfileLevel | null = null;

  for (const level of result.levels) {
    if (level.value !== null && Number.isFinite(level.value)) {
      hasAnyFiniteValue = true;
    }
    if (level.magnitude !== null && Number.isFinite(level.magnitude)) {
      if (bestLevel === null || level.magnitude > maxMagnitude) {
        maxMagnitude = level.magnitude;
        bestLevel = level;
      }
    }
  }

  const unavailable = result.availability === "unavailable"
    || (result.exactBarCount === 0 && !result.isEstimated)
    || !hasAnyFiniteValue;

  const totalBracketCount = Math.max(0, group.lastBracketIndex - group.firstBracketIndex + 1);
  const exactBracketCount = Math.max(0, totalBracketCount - missingBracketIndices.length);

  let peakPriceBin: number | null = null;
  let peakValue: number | null = null;
  let label: string;

  if (unavailable) {
    label = `${metricDisplayName(metric)} · ${trText("analysis.tpo.profile.unavailable", "No footprint")}`;
  } else if (metric === "volume") {
    peakPriceBin = result.poc ?? bestLevel?.priceBin ?? null;
    peakValue = bestLevel?.value ?? null;
    label = result.isEstimated
      ? `VPOC (${trText("analysis.tpo.profile.estimated", "Estimated")})`
      : "VPOC";
  } else if (metric === "delta") {
    peakPriceBin = bestLevel?.priceBin ?? null;
    peakValue = bestLevel?.value ?? null;
    label = peakValue !== null
      ? `|Delta| max ${peakValue > 0 ? `+${formatMetricValue(peakValue)}` : formatMetricValue(peakValue)}`
      : metricDisplayName("delta");
  } else if (metric === "trade-count") {
    peakPriceBin = result.poc ?? bestLevel?.priceBin ?? null;
    peakValue = bestLevel?.value ?? null;
    label = peakValue !== null
      ? `Trades max ${formatMetricValue(peakValue)}`
      : metricDisplayName("trade-count");
  } else {
    peakPriceBin = bestLevel?.priceBin ?? null;
    peakValue = bestLevel?.value ?? null;
    label = peakValue !== null
      ? `Avg max ${formatMetricValue(peakValue)}`
      : metricDisplayName("average-trade-size");
  }

  return {
    sessionId,
    firstIdx: group.firstIdx,
    lastIdx: group.lastIdx,
    metric,
    side,
    result,
    maxMagnitude,
    missingBracketIndices,
    totalBracketCount,
    exactBracketCount,
    hasMissingFootprint: missingBracketIndices.length > 0,
    unavailable,
    peakPriceBin,
    peakValue,
    label,
    volumeLevels,
  };
}

/**
 * Pure per-session calculation helper matching `calculateOrderFlowProfile` over `[group.firstIdx, group.lastIdx]`.
 * Never reads from `TpoBracketBar.bar` (whose `cells` are wiped by `aggregateTpoBrackets`).
 */
export function calculateTpoSessionOrderFlowProfile(
  bars: readonly FootprintBar[],
  group: TpoOrderFlowGroupLike,
  getBracket: (index: number) => TpoBracketBar | undefined,
  options: {
    metric: TpoOrderFlowProfileMetric;
    side: TpoOrderFlowProfileSide;
    priceStep: number;
    valueAreaPercent?: number;
    allowOhlcvEstimate?: boolean;
    /** TPO `"session"` period: only bars inside these windows count. */
    sessionWindows?: readonly SessionWindow[];
  },
): TpoSessionOrderFlowProfile {
  const effectiveSide: TpoOrderFlowProfileSide = options.metric === "delta" ? "total" : options.side;
  const profileOptions: OrderFlowProfileOptions = {
    profileMetric: options.metric,
    profileSide: effectiveSide,
    priceStep: options.priceStep,
    valueAreaPercent: options.valueAreaPercent ?? 0.7,
    allowOhlcvEstimate: options.allowOhlcvEstimate === true,
    trackLevelVolume: true,
  };

  const acc = createOrderFlowProfileAccumulator();
  const windows = options.sessionWindows;
  for (let i = group.firstIdx; i <= group.lastIdx; i++) {
    const bar = bars[i];
    if (bar && (!windows || sessionWindowIndexAt(windows, bar.startTime) >= 0)) {
      accumulateOrderFlowProfileBar(acc, bar, profileOptions);
    }
  }
  const missingBracketIndices: number[] = [];
  for (let bi = group.firstBracketIndex; bi <= group.lastBracketIndex; bi++) {
    if (!bracketHasExactFootprint(bars, getBracket(bi))) {
      missingBracketIndices.push(bi - group.firstBracketIndex);
    }
  }
  const sessionId = group.sessionStarts.join("|");
  return summarizeProfileResult(
    sessionId,
    group,
    options.metric,
    effectiveSide,
    finishOrderFlowProfile(acc, profileOptions),
    missingBracketIndices,
    acc,
    profileOptions.valueAreaPercent ?? 0.7,
  );
}

/**
 * Companion cache for TPO session-bound Order Flow Profiles.
 * When `profileSettings.enabled` is false, returns `null` immediately with zero bar accumulation.
 */
export function updateTpoOrderFlowProfileCache(
  previous: TpoOrderFlowCacheState | null,
  series: TpoOrderFlowSeriesLike,
  groups: readonly TpoOrderFlowGroupLike[],
  getBracket: (index: number) => TpoBracketBar | undefined,
  period: TpoProfilePeriod,
  profileSettings: Partial<TpoOrderFlowProfileSettings> | null | undefined,
  vaPercent: number,
  sessionWindows?: readonly SessionWindow[],
): TpoOrderFlowCacheState | null {
  const resolved = resolveTpoOrderFlowProfileSettings(profileSettings);
  if (!resolved.enabled) {
    return null;
  }

  const telemetryEnabled = isPerformanceTelemetryEnabled();
  const startedAt = telemetryEnabled ? performance.now() : null;
  if (telemetryEnabled) {
    incrementPerformanceCounter("chart.tpo.orderflow.prepare.calls", 1);
  }

  const bars = series.listReadonly();
  const priceStep = series.config.priceStep;
  // Session windows: bars between windows of a merged group stay out of its profile.
  const windows = period === "session" ? sessionWindows ?? [] : null;
  const inProfile = (bar: FootprintBar | undefined): bar is FootprintBar =>
    bar !== undefined && (windows === null || sessionWindowIndexAt(windows, bar.startTime) >= 0);
  const settingsKey = `${resolved.metric}|${resolved.side}|${resolved.allowOhlcvEstimate ? 1 : 0}|${vaPercent}|${priceStep}|${period}`;
  // In session mode a profile is cached under its windows' ids and ranges, so a change to
  // one window leaves the profiles of the other windows cached.
  const windowKeyByStart = windows ? new Map(windows.map((w) => [w.start, `${w.id}@${w.start}-${w.end}`])) : null;
  const nonTailRevision = series.nonTailRevision;
  const cellsRevision = series.nonTailCellsRevision ?? series.cellsRevision;
  const structureRevision = series.structureRevision;
  const resetEpoch = series.resetEpoch;
  const lastBarIdx = bars.length - 1;

  const canReuseCache = previous !== null
    && previous.series === series
    && previous.period === period
    && previous.settingsKey === settingsKey
    && previous.resetEpoch === resetEpoch;

  const hasNumericNonTailRev = typeof nonTailRevision === "number" && typeof previous?.nonTailRevision === "number";
  const hasNumericCellsRev = typeof cellsRevision === "number" && typeof previous?.cellsRevision === "number";
  const nonTailUnchanged = canReuseCache
    && hasNumericNonTailRev
    && previous.nonTailRevision === nonTailRevision
    && (!hasNumericCellsRev || previous.cellsRevision === cellsRevision);

  const profileOptions: OrderFlowProfileOptions = {
    profileMetric: resolved.metric,
    profileSide: resolved.side,
    priceStep,
    valueAreaPercent: vaPercent,
    allowOhlcvEstimate: resolved.allowOhlcvEstimate,
    trackLevelVolume: true,
  };

  const nextEntries = new Map<string, CachedOrderFlowSession>();
  const profiles: TpoSessionOrderFlowProfile[] = [];
  const profilesBySessionId = new Map<string, TpoSessionOrderFlowProfile>();

  for (const group of groups) {
    const sessionId = group.sessionStarts.join("|");
    const cacheId = period === "visible"
      ? `visible:${group.firstIdx}:${group.lastIdx}`
      : windowKeyByStart
        ? group.sessionStarts.map((start) => windowKeyByStart.get(start) ?? String(start)).join("|")
        : sessionId;
    const isTailSession = group.lastIdx === lastBarIdx && lastBarIdx >= 0;
    const sessionStartBar = bars[group.firstIdx];
    const sessionEndBar = bars[group.lastIdx];
    const sessionHasEvictedCells = Boolean(
      sessionStartBar
      && sessionEndBar
      && series.hasEvictedCellsInRange?.(sessionStartBar.startTime, sessionEndBar.startTime),
    );
    const cached = canReuseCache && !sessionHasEvictedCells ? previous.entries.get(cacheId) : undefined;

    let entry: CachedOrderFlowSession | null = null;

    if (!isTailSession && period !== "visible" && cached && !cached.isTailSession) {
      const boundsMatch = cached.firstIdx === group.firstIdx
        && cached.lastIdx === group.lastIdx
        && cached.firstBracketIndex === group.firstBracketIndex
        && cached.lastBracketIndex === group.lastBracketIndex
        && cached.firstBar === bars[group.firstIdx]
        && cached.lastBar === bars[group.lastIdx];
      const closedOk = boundsMatch && (
        nonTailUnchanged
        || (!hasNumericNonTailRev && closedBarsMatchWithoutRevision(cached, bars, group.firstIdx, group.lastIdx))
      );
      if (closedOk) {
        if (telemetryEnabled) incrementPerformanceCounter("chart.tpo.orderflow.cache.hit", 1);
        entry = cached;
      }
    } else if (isTailSession && period !== "visible" && cached && cached.prefixAcc !== null) {
      const prefixEndIdx = group.lastIdx - 1;
      const prefixCompatible = cached.firstIdx === group.firstIdx
        && cached.firstBracketIndex === group.firstBracketIndex
        && cached.firstBar === bars[group.firstIdx]
        && (
          nonTailUnchanged
          || (!hasNumericNonTailRev && closedBarsMatchWithoutRevision(cached, bars, group.firstIdx, cached.prefixEndIdx))
        );

      if (prefixCompatible && cached.prefixEndIdx === prefixEndIdx && sameTailBar(cached.tailSnap, bars[group.lastIdx])) {
        // Exact tail hit (e.g., viewport pan/zoom without tail bar mutation).
        if (cached.lastBracketIndex === group.lastBracketIndex) {
          if (telemetryEnabled) incrementPerformanceCounter("chart.tpo.orderflow.cache.hit", 1);
          entry = cached;
        }
      }

      if (!entry && prefixCompatible && (cached.prefixEndIdx === prefixEndIdx || cached.prefixEndIdx === prefixEndIdx - 1)) {
        // Incremental tail update (or 1-bar rollover at tail close).
        let prefixAcc = cached.prefixAcc;
        let nextPrefixEndIdx = cached.prefixEndIdx;
        let accumulatedBars = 0;

        if (nextPrefixEndIdx === prefixEndIdx - 1 && prefixEndIdx >= group.firstIdx) {
          prefixAcc = cloneOrderFlowProfileAccumulator(prefixAcc);
          const newlyClosed = bars[prefixEndIdx];
          if (inProfile(newlyClosed)) {
            accumulateOrderFlowProfileBar(prefixAcc, newlyClosed, profileOptions);
            accumulatedBars++;
          }
          nextPrefixEndIdx = prefixEndIdx;
        }

        const prefixMissing = cached.prefixMissingBracketIndices.slice();
        let prefixCheckedThrough = Math.min(cached.prefixCheckedThroughBracket, group.lastBracketIndex - 1);
        for (let bi = prefixCheckedThrough + 1; bi <= group.lastBracketIndex - 1; bi++) {
          if (!bracketHasExactFootprint(bars, getBracket(bi))) {
            prefixMissing.push(bi - group.firstBracketIndex);
          }
          prefixCheckedThrough = bi;
        }

        const finalAcc = cloneOrderFlowProfileAccumulator(prefixAcc);
        const tailBar = bars[group.lastIdx];
        if (inProfile(tailBar)) {
          accumulateOrderFlowProfileBar(finalAcc, tailBar, profileOptions);
          accumulatedBars++;
        }

        const missingIndices = prefixMissing.slice();
        if (group.lastBracketIndex >= group.firstBracketIndex) {
          if (!bracketHasExactFootprint(bars, getBracket(group.lastBracketIndex))) {
            missingIndices.push(group.lastBracketIndex - group.firstBracketIndex);
          }
        }

        if (telemetryEnabled) {
          incrementPerformanceCounter("chart.tpo.orderflow.cache.tailIncremental", 1);
          incrementPerformanceCounter("chart.tpo.orderflow.accumulate.bars", accumulatedBars);
        }

        const profile = summarizeProfileResult(
          sessionId,
          group,
          resolved.metric,
          resolved.side,
          finishOrderFlowProfile(finalAcc, profileOptions),
          missingIndices,
          finalAcc,
          vaPercent,
        );
        entry = {
          cacheId,
          firstIdx: group.firstIdx,
          lastIdx: group.lastIdx,
          firstBracketIndex: group.firstBracketIndex,
          lastBracketIndex: group.lastBracketIndex,
          firstBar: bars[group.firstIdx],
          lastBar: tailBar,
          isTailSession: true,
          prefixEndIdx: nextPrefixEndIdx,
          prefixAcc,
          prefixMissingBracketIndices: prefixMissing,
          prefixCheckedThroughBracket: prefixCheckedThrough,
          tailSnap: tailBar ? snapTailBar(tailBar) : null,
          sourceBars: hasNumericNonTailRev ? null : bars.slice(group.firstIdx, Math.max(group.firstIdx, nextPrefixEndIdx + 1)),
          sourceCellRevs: hasNumericNonTailRev
            ? null
            : bars.slice(group.firstIdx, Math.max(group.firstIdx, nextPrefixEndIdx + 1)).map((b) => b.cellRevision),
          profile,
        };
      }
    } else if (period === "visible" && cached && cached.firstIdx === group.firstIdx && cached.lastIdx === group.lastIdx) {
      const sameVisible = (nonTailUnchanged || (!hasNumericNonTailRev && closedBarsMatchWithoutRevision(cached, bars, group.firstIdx, group.lastIdx - (isTailSession ? 1 : 0))))
        && (!isTailSession || sameTailBar(cached.tailSnap, bars[group.lastIdx]))
        && cached.firstBracketIndex === group.firstBracketIndex
        && cached.lastBracketIndex === group.lastBracketIndex;
      if (sameVisible) {
        if (telemetryEnabled) incrementPerformanceCounter("chart.tpo.orderflow.cache.hit", 1);
        entry = cached;
      }
    }

    if (!entry && sessionHasEvictedCells) {
      const emptyAcc = createOrderFlowProfileAccumulator();
      const emptyRes = finishOrderFlowProfile(emptyAcc, { ...profileOptions, allowOhlcvEstimate: false });
      const missingIndices: number[] = [];
      for (let bi = group.firstBracketIndex; bi <= group.lastBracketIndex; bi++) {
        missingIndices.push(bi - group.firstBracketIndex);
      }
      const profile = summarizeProfileResult(
        sessionId,
        group,
        resolved.metric,
        resolved.side,
        { ...emptyRes, availability: "unavailable" },
        missingIndices,
        emptyAcc,
        vaPercent,
      );
      entry = {
        cacheId,
        firstIdx: group.firstIdx,
        lastIdx: group.lastIdx,
        firstBracketIndex: group.firstBracketIndex,
        lastBracketIndex: group.lastBracketIndex,
        firstBar: bars[group.firstIdx],
        lastBar: bars[group.lastIdx],
        isTailSession,
        prefixEndIdx: group.lastIdx - 1,
        prefixAcc: null,
        prefixMissingBracketIndices: missingIndices,
        prefixCheckedThroughBracket: group.lastBracketIndex,
        tailSnap: null,
        sourceBars: null,
        sourceCellRevs: null,
        profile,
      };
    }

    if (!entry) {
      // Full session accumulation over raw series bars [group.firstIdx, group.lastIdx].
      const prefixAcc = createOrderFlowProfileAccumulator();
      const prefixEndIdx = isTailSession ? group.lastIdx - 1 : group.lastIdx;
      let accumulatedBars = 0;

      for (let i = group.firstIdx; i <= prefixEndIdx; i++) {
        const bar = bars[i];
        if (inProfile(bar)) {
          accumulateOrderFlowProfileBar(prefixAcc, bar, profileOptions);
          accumulatedBars++;
        }
      }

      const finalAcc = isTailSession ? cloneOrderFlowProfileAccumulator(prefixAcc) : prefixAcc;
      const tailBar = isTailSession ? bars[group.lastIdx] : undefined;
      if (isTailSession && inProfile(tailBar)) {
        accumulateOrderFlowProfileBar(finalAcc, tailBar, profileOptions);
        accumulatedBars++;
      }

      const prefixMissing: number[] = [];
      const prefixBracketEnd = isTailSession ? group.lastBracketIndex - 1 : group.lastBracketIndex;
      for (let bi = group.firstBracketIndex; bi <= prefixBracketEnd; bi++) {
        if (!bracketHasExactFootprint(bars, getBracket(bi))) {
          prefixMissing.push(bi - group.firstBracketIndex);
        }
      }
      const missingIndices = prefixMissing.slice();
      if (isTailSession && group.lastBracketIndex >= group.firstBracketIndex) {
        if (!bracketHasExactFootprint(bars, getBracket(group.lastBracketIndex))) {
          missingIndices.push(group.lastBracketIndex - group.firstBracketIndex);
        }
      }

      if (telemetryEnabled) {
        incrementPerformanceCounter("chart.tpo.orderflow.cache.miss", 1);
        incrementPerformanceCounter("chart.tpo.orderflow.accumulate.bars", accumulatedBars);
      }

      const profile = summarizeProfileResult(
        sessionId,
        group,
        resolved.metric,
        resolved.side,
        finishOrderFlowProfile(finalAcc, profileOptions),
        missingIndices,
        finalAcc,
        vaPercent,
      );
      entry = {
        cacheId,
        firstIdx: group.firstIdx,
        lastIdx: group.lastIdx,
        firstBracketIndex: group.firstBracketIndex,
        lastBracketIndex: group.lastBracketIndex,
        firstBar: bars[group.firstIdx],
        lastBar: bars[group.lastIdx],
        isTailSession,
        prefixEndIdx,
        prefixAcc: isTailSession ? prefixAcc : null,
        prefixMissingBracketIndices: prefixMissing,
        prefixCheckedThroughBracket: prefixBracketEnd,
        tailSnap: isTailSession && tailBar ? snapTailBar(tailBar) : null,
        sourceBars: hasNumericNonTailRev ? null : bars.slice(group.firstIdx, Math.max(group.firstIdx, prefixEndIdx + 1)),
        sourceCellRevs: hasNumericNonTailRev
          ? null
          : bars.slice(group.firstIdx, Math.max(group.firstIdx, prefixEndIdx + 1)).map((b) => b.cellRevision),
        profile,
      };
    }

    nextEntries.set(cacheId, entry);
    profiles.push(entry.profile);
    profilesBySessionId.set(sessionId, entry.profile);
  }

  if (startedAt !== null) {
    recordPerformanceDuration("chart.tpo.orderflow.compute.ms", performance.now() - startedAt);
  }

  return {
    series,
    period,
    settingsKey,
    nonTailRevision,
    cellsRevision,
    structureRevision,
    resetEpoch,
    entries: nextEntries,
    profiles,
    profilesBySessionId,
  };
}
