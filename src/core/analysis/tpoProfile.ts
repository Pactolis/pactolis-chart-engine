import type { FootprintBar } from "../types.js";
import { bucketEnd, bucketStart, DAY_MS, MONTH_TOKEN_MS, WEEK_MS } from "../time.js";
import {
  DEFAULT_NEW_TPO_PRICE_VIEW,
  DEFAULT_TPO_ORDER_FLOW_PROFILE_SETTINGS,
  LEGACY_TPO_PRICE_VIEW,
  TPO_ORDER_FLOW_PROFILE_METRICS,
  TPO_ORDER_FLOW_PROFILE_SIDES,
  TPO_PRICE_VIEWS,
  mergeTpoOrderFlowProfileSettings,
  resolveTpoOrderFlowProfileLevels,
  resolveTpoOrderFlowProfileSettings,
  resolveTpoPriceView,
  type ResolvedTpoOrderFlowProfileSettings,
  type TpoBracketSize,
  type TpoOrderFlowProfileLevelSettings,
  type TpoOrderFlowProfileMetric,
  type TpoOrderFlowProfileSettings,
  type TpoOrderFlowProfileSide,
  type TpoPriceView,
  type TpoProfilePeriod,
} from "../settings.js";
import { isValidPriceStep, quantizeToStep } from "../priceStep.js";
import { clampValueAreaPercent } from "./valueArea.js";
import { chartLocale } from "../chartLocale.js";
import { sessionWindowIndexAt, sessionWindowIndexAtOrBefore, type SessionWindow } from "./sessionWindows.js";
import { trText } from "../chartLocaleFallbacks.js";

export {
  DEFAULT_NEW_TPO_PRICE_VIEW,
  DEFAULT_TPO_ORDER_FLOW_PROFILE_SETTINGS,
  LEGACY_TPO_PRICE_VIEW,
  TPO_ORDER_FLOW_PROFILE_METRICS,
  TPO_ORDER_FLOW_PROFILE_SIDES,
  TPO_PRICE_VIEWS,
  mergeTpoOrderFlowProfileSettings,
  resolveTpoOrderFlowProfileLevels,
  resolveTpoOrderFlowProfileSettings,
  resolveTpoPriceView,
  type ResolvedTpoOrderFlowProfileSettings,
  type TpoBracketSize,
  type TpoOrderFlowProfileLevelSettings,
  type TpoOrderFlowProfileMetric,
  type TpoOrderFlowProfileSettings,
  type TpoOrderFlowProfileSide,
  type TpoPriceView,
  type TpoProfilePeriod,
};

/**
 * TPO (Time-Price Opportunity / Market Profile) profile.
 *
 * Mirrors `calculateVolumeProfile` but, instead of summing traded volume per
 * price bin, it counts how many time brackets (bars) touched each price level.
 * Each bar is one bracket; a bracket "touches" every price bin spanned by its
 * low..high range, contributing one TPO to each. No per-cell data is needed —
 * only OHLC + priceStep.
 */

export interface TpoProfileLevel {
  priceBin: number;
  /** Number of brackets (bars) that traded at this price level. */
  count: number;
  /** Profile-local bracket indices that touched this price level. */
  bracketIndices: number[];
}

export interface TpoProfileRun {
  startPrice: number;
  endPrice: number;
  count: number;
}

export interface TpoProfileResult {
  levels: TpoProfileLevel[];
  totalCount: number;
  /** Price with the most TPOs (Point of Control). */
  poc: number | null;
  /** Value Area High / Low (bounds of the value-area % of TPOs). */
  vah: number | null;
  val: number | null;
  fromTime: number | null;
  toTime: number | null;
  /** Compact run-length summary of non-zero TPO price bins in ascending order. */
  runs?: readonly TpoProfileRun[];
  /** True when total bracket-bin entries exceed the dense level-table budget. */
  truncated?: boolean;
  /**
   * Single-print ranges (CE #535): consecutive rows with exactly one TPO inside the profile. A
   * one-TPO run that touches the profile's top or bottom row is a tail, not a single print.
   * Ascending by price. `calculateTpoProfile` always fills it.
   */
  singlePrints?: readonly TpoProfileRun[];
  /** Top row holds at least the poor threshold of TPOs (no excess at the high). */
  poorHigh?: boolean;
  /** Bottom row holds at least the poor threshold of TPOs (no excess at the low). */
  poorLow?: boolean;
  /** Initial Balance: price-bin range of the first `ibPeriods` brackets; null without brackets. */
  ib?: TpoInitialBalance | null;
}

export interface TpoInitialBalance {
  /** Highest price bin touched by the Initial Balance brackets. */
  high: number;
  /** Lowest price bin touched by the Initial Balance brackets. */
  low: number;
  /** Brackets that formed it; below the configured period count while the session is still opening. */
  brackets: number;
}

export interface TpoProfileMarkerOptions {
  /** Top/bottom TPO count from which an extreme is poor. Default 2. */
  poorThreshold?: number;
  /** Opening brackets that form the Initial Balance. Default 2. */
  ibPeriods?: number;
}

const DEFAULT_MARKER_POOR_THRESHOLD = 2;
const DEFAULT_MARKER_IB_PERIODS = 2;

export interface TpoSessionSpan {
  sessionStart: number;
  firstIdx: number;
  lastIdx: number;
}

export interface TpoBracketBar {
  bar: FootprintBar;
  firstIdx: number;
  lastIdx: number;
}

export interface TpoBracketSpan {
  sessionStart: number;
  firstBracketIndex: number;
  lastBracketIndex: number;
  firstIdx: number;
  lastIdx: number;
}

export interface TpoMergedSessionGroup {
  sessionStarts: number[];
  firstBracketIndex: number;
  lastBracketIndex: number;
  firstIdx: number;
  lastIdx: number;
  firstSpanIndex: number;
  lastSpanIndex: number;
}

export interface TpoProfileGroup extends TpoMergedSessionGroup {
  /** Whether the loaded bars fail to cover every interval in this profile group. */
  partial: boolean;
  result: TpoProfileResult;
}

export interface TpoProfileGroupSet {
  from: number;
  to: number;
  brackets: TpoBracketBar[];
  groups: TpoProfileGroup[];
}

/** Maximum total bracket-bin entries materialized into dense `levels`. */
const MAX_TPO_LEVEL_ENTRIES = 250_000;

const TPO_BRACKET_MS: Record<Exclude<TpoBracketSize, "auto">, number> = {
  "5m": 5 * 60_000,
  "15m": 15 * 60_000,
  "30m": 30 * 60_000,
  "1h": 60 * 60_000,
};

export function tpoProfilePeriodMs(period: TpoProfilePeriod): number | null {
  if (period === "daily") return DAY_MS;
  if (period === "weekly") return WEEK_MS;
  if (period === "monthly") return MONTH_TOKEN_MS;
  return null;
}

/**
 * First bar index of the `count` most recent loaded profiles, the developing one included
 * (CE #531 first TPO fit). Sessions merged into their left neighbour count as one profile.
 * `null` for the "visible" period, a session period without windows, or no bars.
 */
export function tpoRecentProfilesStartIndex(
  bars: readonly FootprintBar[],
  period: TpoProfilePeriod,
  count: number,
  mergeLeft: ReadonlySet<number> = new Set(),
  sessionWindows?: readonly SessionWindow[],
): number | null {
  if (period === "visible" || !(count > 0) || bars.length === 0) return null;
  const windows = period === "session" ? sessionWindows ?? [] : undefined;
  const sessionMs = tpoProfilePeriodMs(period);
  if (windows ? windows.length === 0 : sessionMs === null) return null;
  let profiles = 0;
  let currentKey: number | null = null;
  let start: number | null = null;
  for (let i = bars.length - 1; i >= 0; i--) {
    let key: number;
    if (windows) {
      const w = sessionWindowIndexAt(windows, bars[i].startTime);
      if (w < 0) continue;
      key = windows[w].start;
    } else {
      key = bucketStart(bars[i].startTime, sessionMs as number);
    }
    if (key !== currentKey) {
      // `currentKey` merged into this older session: still the same profile.
      if (currentKey === null || !mergeLeft.has(currentKey)) {
        if (profiles === count) break;
        profiles++;
      }
      currentKey = key;
    }
    start = i;
  }
  return start;
}

export function tpoRequestedBracketMs(size: TpoBracketSize, chartIntervalMs: number): number {
  if (size === "auto") return chartIntervalMs;
  return TPO_BRACKET_MS[size];
}

export function effectiveTpoBracketMs(size: TpoBracketSize, chartIntervalMs: number): number {
  const requested = tpoRequestedBracketMs(size, chartIntervalMs);
  return Math.max(chartIntervalMs, requested);
}

function isTurkishLocaleTag(localeTag: string): boolean {
  const normalized = localeTag.toLowerCase();
  return normalized === "tr" || normalized.startsWith("tr-") || normalized.startsWith("tr_");
}

export function formatTpoDurationToken(ms: number, localeTag?: string): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0m";
  let lang = localeTag ?? "";
  if (!lang) {
    try {
      lang = chartLocale().locale();
    } catch {
      lang = "en";
    }
  }
  const tr = isTurkishLocaleTag(lang);
  if (ms >= DAY_MS && ms % DAY_MS === 0) return `${ms / DAY_MS}${tr ? "g" : "d"}`;
  if (ms >= 60 * 60_000 && ms % (60 * 60_000) === 0) return `${ms / (60 * 60_000)}${tr ? "s" : "h"}`;
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000}${tr ? "dk" : "m"}`;
  return `${Math.max(1, Math.round(ms / 1000))}${tr ? "sn" : "s"}`;
}

export function formatEffectiveTpoBracketLabel(
  requestedBracketSize: TpoBracketSize,
  chartIntervalMs: number,
): string | null {
  if (requestedBracketSize === "auto" || !Number.isFinite(chartIntervalMs) || chartIntervalMs <= 0) {
    return null;
  }
  const requestedMs = tpoRequestedBracketMs(requestedBracketSize, chartIntervalMs);
  const effectiveMs = effectiveTpoBracketMs(requestedBracketSize, chartIntervalMs);
  if (effectiveMs <= requestedMs) return null;

  let lang = "en";
  try {
    lang = chartLocale().locale();
  } catch {
    lang = "en";
  }
  const requested = formatTpoDurationToken(requestedMs, lang);
  const effective = formatTpoDurationToken(effectiveMs, lang);
  const fallback = isTurkishLocaleTag(lang) ? "{requested} -> fiilen {effective}" : "{requested} -> {effective}";
  return trText("analysis.tpo.effectiveBracket", fallback, { requested, effective });
}

function lowerBoundStartTime(bars: readonly FootprintBar[], lo: number, hi: number, targetTime: number): number {
  let low = lo;
  let high = hi;
  while (low < high) {
    const mid = low + ((high - low) >>> 1);
    if (bars[mid].startTime < targetTime) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Expand a viewport to complete loaded sessions, including connected user merges.
 * The input series is already the replay as-of projection: never read another series.
 */
export function tpoSessionRange(
  bars: readonly FootprintBar[], from: number, to: number, period: TpoProfilePeriod,
  mergeLeft: ReadonlySet<number> = new Set(),
  sessionWindows?: readonly SessionWindow[],
): [number, number] {
  let first = Math.max(0, Math.min(bars.length, Math.floor(from)));
  let end = Math.max(first, Math.min(bars.length, Math.ceil(to)));
  if (period === "session") return sessionWindowRange(bars, first, end, sessionWindows ?? [], mergeLeft);
  const sessionMs = tpoProfilePeriodMs(period);
  if (sessionMs === null || first === end) return [first, end];

  const sessionAt = (index: number): number => bucketStart(bars[index].startTime, sessionMs);

  let curSession = sessionAt(first);
  if (first > 0) {
    first = lowerBoundStartTime(bars, 0, first, curSession);
    while (first > 0 && mergeLeft.has(curSession)) {
      curSession = sessionAt(first - 1);
      first = lowerBoundStartTime(bars, 0, first, curSession);
    }
  }

  if (end < bars.length) {
    const prevSession = sessionAt(end - 1);
    end = lowerBoundStartTime(bars, end, bars.length, bucketEnd(prevSession, sessionMs));
    while (end < bars.length) {
      const nextSession = sessionAt(end);
      if (!mergeLeft.has(nextSession)) break;
      end = lowerBoundStartTime(bars, end + 1, bars.length, bucketEnd(nextSession, sessionMs));
    }
  }

  return [first, end];
}

/**
 * Session-window variant of `tpoSessionRange`: widen `[first, end)` to the whole windows
 * at its edges and to windows merged into them. Bars between windows stay in the range;
 * span building skips them.
 */
function sessionWindowRange(
  bars: readonly FootprintBar[], first: number, end: number, windows: readonly SessionWindow[],
  mergeLeft: ReadonlySet<number>,
): [number, number] {
  if (first === end || windows.length === 0) return [first, end];
  let w = sessionWindowIndexAt(windows, bars[first].startTime);
  if (w >= 0) {
    first = lowerBoundStartTime(bars, 0, first, windows[w].start);
    while (first > 0 && mergeLeft.has(windows[w].start)) {
      // The span to the left is the closest earlier window that has loaded bars.
      let prev = sessionWindowIndexAtOrBefore(windows, bars[first - 1].startTime);
      while (prev >= 0 && bars[lowerBoundStartTime(bars, 0, first, windows[prev].start)]?.startTime >= windows[prev].end) prev--;
      if (prev < 0) break;
      w = prev;
      first = lowerBoundStartTime(bars, 0, first, windows[w].start);
    }
  }

  if (end < bars.length) {
    const lastWindow = sessionWindowIndexAt(windows, bars[end - 1].startTime);
    if (lastWindow >= 0) end = lowerBoundStartTime(bars, end, bars.length, windows[lastWindow].end);
    let next = sessionWindowIndexAtOrBefore(windows, bars[end - 1].startTime) + 1;
    while (end < bars.length && next < windows.length) {
      const at = lowerBoundStartTime(bars, end, bars.length, windows[next].start);
      if (at >= bars.length) break;
      if (bars[at].startTime >= windows[next].end) {
        next++;
        continue;
      }
      if (!mergeLeft.has(windows[next].start)) break;
      end = lowerBoundStartTime(bars, at, bars.length, windows[next].end);
      next++;
    }
  }
  return [first, end];
}

export function tpoSessionPartial(
  bars: readonly FootprintBar[], first: number, last: number, period: TpoProfilePeriod, intervalMs: number,
  sessionWindows?: readonly SessionWindow[],
): boolean {
  if (period === "session") return sessionWindowPartial(bars, first, last, intervalMs, sessionWindows ?? []);
  const sessionMs = tpoProfilePeriodMs(period);
  if (sessionMs === null || !bars[first] || !bars[last]) return false;
  const sessionStart = bucketStart(bars[first].startTime, sessionMs);
  const sessionEnd = bucketEnd(bucketStart(bars[last].startTime, sessionMs), sessionMs);
  if (bars[first].startTime > sessionStart || bucketEnd(bars[last].startTime, intervalMs) < sessionEnd) return true;
  for (let i = first + 1; i <= last; i++) {
    if (bars[i].startTime > bucketEnd(bars[i - 1].startTime, intervalMs)) return true;
  }
  return false;
}

/** True when a window of the group misses loaded bars at its start, its end or in between. */
function sessionWindowPartial(
  bars: readonly FootprintBar[], first: number, last: number, intervalMs: number, windows: readonly SessionWindow[],
): boolean {
  if (!bars[first] || !bars[last]) return false;
  let window = -1;
  let prevStart = 0;
  for (let i = first; i <= last; i++) {
    const w = sessionWindowIndexAt(windows, bars[i].startTime);
    if (w < 0) continue;
    if (w !== window) {
      if (window >= 0 && bucketEnd(prevStart, intervalMs) < windows[window].end) return true;
      // The first slot that starts inside the window.
      const firstSlot = bucketStart(windows[w].start + intervalMs - 1, intervalMs);
      if (bars[i].startTime > firstSlot) return true;
      window = w;
    } else if (bars[i].startTime > bucketEnd(prevStart, intervalMs)) {
      return true;
    }
    prevStart = bars[i].startTime;
  }
  return window >= 0 && bucketEnd(prevStart, intervalMs) < windows[window].end;
}

export function aggregateTpoBrackets(
  bars: readonly FootprintBar[],
  from: number,
  to: number,
  bracketMs: number,
  sessionWindows?: readonly SessionWindow[],
): TpoBracketBar[] {
  const brackets: TpoBracketBar[] = [];
  const start = Math.max(0, Math.floor(from));
  const end = Math.min(bars.length, Math.max(start, Math.floor(to)));
  let current: TpoBracketBar | null = null;

  for (let i = start; i < end; i++) {
    const bar = bars[i];
    if (!bar) continue;
    let startTime = bucketStart(bar.startTime, bracketMs);
    if (sessionWindows) {
      // Session windows: bars outside every window are left out, and a bracket
      // never reaches back before the start of its window.
      const w = sessionWindowIndexAt(sessionWindows, bar.startTime);
      if (w < 0) continue;
      if (startTime < sessionWindows[w].start) startTime = sessionWindows[w].start;
    }
    if (!current || current.bar.startTime !== startTime) {
      current = {
        firstIdx: i,
        lastIdx: i,
        bar: {
          ...bar,
          startTime,
          cells: new Map(),
          sources: bar.sources ? bar.sources.slice() : undefined,
        },
      };
      brackets.push(current);
      continue;
    }
    current.lastIdx = i;
    current.bar.high = Math.max(current.bar.high, bar.high);
    current.bar.low = Math.min(current.bar.low, bar.low);
    current.bar.close = bar.close;
    current.bar.volume += bar.volume;
    current.bar.delta += bar.delta;
    current.bar.count += bar.count;
    current.bar.liquidationBuyVol = (current.bar.liquidationBuyVol ?? 0) + (bar.liquidationBuyVol ?? 0);
    current.bar.liquidationSellVol = (current.bar.liquidationSellVol ?? 0) + (bar.liquidationSellVol ?? 0);
    current.bar.hasRef = current.bar.hasRef || bar.hasRef;
    current.bar.updatedAt = Math.max(current.bar.updatedAt ?? 0, bar.updatedAt ?? 0);
    if (bar.sources?.length) {
      let targetSources = current.bar.sources;
      if (!targetSources) {
        current.bar.sources = bar.sources.slice();
      } else {
        for (let s = 0; s < bar.sources.length; s++) {
          const src = bar.sources[s];
          if (!targetSources.includes(src)) targetSources.push(src);
        }
      }
    }
  }

  return brackets;
}

export function buildTpoBracketSpans(
  brackets: readonly TpoBracketBar[],
  profilePeriod: TpoProfilePeriod,
  sessionWindows?: readonly SessionWindow[],
): TpoBracketSpan[] {
  if (!brackets.length) return [];
  if (profilePeriod === "session") return sessionWindowBracketSpans(brackets, sessionWindows ?? []);
  if (profilePeriod === "visible") {
    return [{
      sessionStart: brackets[0].bar.startTime,
      firstBracketIndex: 0,
      lastBracketIndex: brackets.length - 1,
      firstIdx: brackets[0].firstIdx,
      lastIdx: brackets[brackets.length - 1].lastIdx,
    }];
  }

  const sessionMs = tpoProfilePeriodMs(profilePeriod) ?? DAY_MS;
  const spans: TpoBracketSpan[] = [];
  let cur: TpoBracketSpan | null = null;
  for (let i = 0; i < brackets.length; i++) {
    const bracket = brackets[i];
    const sessionStart = bucketStart(bracket.bar.startTime, sessionMs);
    if (!cur || cur.sessionStart !== sessionStart) {
      cur = {
        sessionStart,
        firstBracketIndex: i,
        lastBracketIndex: i,
        firstIdx: bracket.firstIdx,
        lastIdx: bracket.lastIdx,
      };
      spans.push(cur);
    } else {
      cur.lastBracketIndex = i;
      cur.lastIdx = bracket.lastIdx;
    }
  }
  return spans;
}

function sessionWindowBracketSpans(brackets: readonly TpoBracketBar[], windows: readonly SessionWindow[]): TpoBracketSpan[] {
  const spans: TpoBracketSpan[] = [];
  let cur: TpoBracketSpan | null = null;
  for (let i = 0; i < brackets.length; i++) {
    const bracket = brackets[i];
    const w = sessionWindowIndexAt(windows, bracket.bar.startTime);
    if (w < 0) {
      cur = null;
      continue;
    }
    const sessionStart = windows[w].start;
    if (!cur || cur.sessionStart !== sessionStart) {
      cur = {
        sessionStart,
        firstBracketIndex: i,
        lastBracketIndex: i,
        firstIdx: bracket.firstIdx,
        lastIdx: bracket.lastIdx,
      };
      spans.push(cur);
    } else {
      cur.lastBracketIndex = i;
      cur.lastIdx = bracket.lastIdx;
    }
  }
  return spans;
}

export function mergeTpoSessionSpans(
  spans: readonly (TpoSessionSpan | TpoBracketSpan)[],
  mergeLeftSessionStarts: ReadonlySet<number>
): TpoMergedSessionGroup[] {
  const groups: TpoMergedSessionGroup[] = [];
  spans.forEach((span, spanIndex) => {
    const previous = groups[groups.length - 1];
    if (previous && mergeLeftSessionStarts.has(span.sessionStart)) {
      previous.sessionStarts.push(span.sessionStart);
      previous.lastIdx = span.lastIdx;
      previous.lastBracketIndex = "lastBracketIndex" in span ? span.lastBracketIndex : span.lastIdx;
      previous.lastSpanIndex = spanIndex;
      return;
    }
    groups.push({
      sessionStarts: [span.sessionStart],
      firstBracketIndex: "firstBracketIndex" in span ? span.firstBracketIndex : span.firstIdx,
      lastBracketIndex: "lastBracketIndex" in span ? span.lastBracketIndex : span.lastIdx,
      firstIdx: span.firstIdx,
      lastIdx: span.lastIdx,
      firstSpanIndex: spanIndex,
      lastSpanIndex: spanIndex,
    });
  });
  return groups;
}

/** Build the exact profile groups shared by the chart renderer and analysis snapshots. */
export function buildTpoProfileGroups(
  bars: readonly FootprintBar[],
  from: number,
  to: number,
  period: TpoProfilePeriod,
  bracketMs: number,
  intervalMs: number,
  priceStep: number,
  valueAreaPercent = 0.7,
  mergeLeftSessionStarts: ReadonlySet<number> = new Set(),
  sessionWindows?: readonly SessionWindow[],
  markerOptions?: TpoProfileMarkerOptions,
): TpoProfileGroupSet {
  const windows = period === "session" ? sessionWindows ?? [] : undefined;
  const [sessionFrom, sessionTo] = tpoSessionRange(bars, from, to, period, mergeLeftSessionStarts, windows);
  const brackets = aggregateTpoBrackets(bars, sessionFrom, sessionTo, bracketMs, windows);
  const spans = buildTpoBracketSpans(brackets, period, windows);
  const groups = mergeTpoSessionSpans(spans, mergeLeftSessionStarts).map((group) => ({
    ...group,
    partial: tpoSessionPartial(bars, group.firstIdx, group.lastIdx, period, intervalMs, windows),
    result: calculateTpoProfile(
      brackets.slice(group.firstBracketIndex, group.lastBracketIndex + 1).map((bracket) => bracket.bar),
      priceStep,
      valueAreaPercent,
      markerOptions,
    ),
  }));
  return { from: sessionFrom, to: sessionTo, brackets, groups };
}

const EMPTY_MARKERS: Pick<TpoProfileResult, "singlePrints" | "poorHigh" | "poorLow" | "ib"> = Object.freeze({
  singlePrints: Object.freeze([]) as readonly TpoProfileRun[],
  poorHigh: false,
  poorLow: false,
  ib: null,
});

function binAtOffset(refBin: number, priceStep: number, offset: number): number {
  return offset === 0 ? refBin : quantizeToStep(refBin + offset * priceStep, priceStep);
}

export function calculateTpoProfile(
  bars: readonly FootprintBar[],
  priceStep: number,
  valueAreaPercent = 0.7,
  markerOptions?: TpoProfileMarkerOptions,
): TpoProfileResult {
  let fromTime: number | null = null;
  let toTime: number | null = null;

  if (!isValidPriceStep(priceStep) || bars.length === 0) {
    return { levels: [], totalCount: 0, poc: null, vah: null, val: null, fromTime, toTime, truncated: false, ...EMPTY_MARKERS };
  }

  let refBin: number | null = null;
  const validBrackets: { bracketIndex: number; loIdx: number; hiIdx: number }[] = [];
  const events: { pos: number; delta: number }[] = [];

  for (let bracketIndex = 0; bracketIndex < bars.length; bracketIndex++) {
    const bar = bars[bracketIndex];
    fromTime = fromTime === null ? bar.startTime : Math.min(fromTime, bar.startTime);
    toTime = toTime === null ? bar.startTime : Math.max(toTime, bar.startTime);

    const lo = quantizeToStep(bar.low, priceStep);
    const hi = quantizeToStep(bar.high, priceStep);
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo) continue;
    if (refBin === null) refBin = lo;

    const loIdx = Math.round((lo - refBin) / priceStep);
    const spanBins = Math.round((hi - lo) / priceStep);
    const hiIdx = loIdx + spanBins;
    if (!Number.isSafeInteger(loIdx) || !Number.isSafeInteger(hiIdx) || spanBins < 0) continue;

    validBrackets.push({ bracketIndex, loIdx, hiIdx });
    events.push({ pos: loIdx, delta: 1 }, { pos: hiIdx + 1, delta: -1 });
  }

  if (refBin === null || events.length === 0) {
    return { levels: [], totalCount: 0, poc: null, vah: null, val: null, fromTime, toTime, truncated: false, ...EMPTY_MARKERS };
  }

  events.sort((a, b) => a.pos - b.pos);

  const runsInternal: { startIdx: number; endIdx: number; len: number; count: number; levelStart: number }[] = [];
  let activeCount = 0;
  let totalCount = 0;
  let totalBins = 0;
  let eventIdx = 0;
  while (eventIdx < events.length) {
    const pos = events[eventIdx].pos;
    while (eventIdx < events.length && events[eventIdx].pos === pos) {
      activeCount += events[eventIdx].delta;
      eventIdx++;
    }
    if (eventIdx < events.length && activeCount > 0) {
      const nextPos = events[eventIdx].pos;
      const len = nextPos - pos;
      if (len > 0) {
        totalCount += activeCount * len;
        runsInternal.push({ startIdx: pos, endIdx: nextPos - 1, len, count: activeCount, levelStart: totalBins });
        totalBins += len;
      }
    }
  }

  if (!runsInternal.length || totalCount <= 0) {
    return { levels: [], totalCount: 0, poc: null, vah: null, val: null, fromTime, toTime, truncated: false, ...EMPTY_MARKERS };
  }

  const { poc, val, vah } = computePocAndValueAreaFromRuns(runsInternal, totalCount, refBin, priceStep, valueAreaPercent);

  // Markers (CE #535): one pass over the run table, no extra data.
  const poorThreshold = markerOptions?.poorThreshold ?? DEFAULT_MARKER_POOR_THRESHOLD;
  const lowestIdx = runsInternal[0].startIdx;
  const highestIdx = runsInternal[runsInternal.length - 1].endIdx;
  const singlePrints: TpoProfileRun[] = [];
  for (const run of runsInternal) {
    if (run.count !== 1 || run.startIdx === lowestIdx || run.endIdx === highestIdx) continue;
    singlePrints.push({
      startPrice: binAtOffset(refBin, priceStep, run.startIdx),
      endPrice: binAtOffset(refBin, priceStep, run.endIdx),
      count: 1,
    });
  }
  const poorLow = runsInternal[0].count >= poorThreshold;
  const poorHigh = runsInternal[runsInternal.length - 1].count >= poorThreshold;
  const ibPeriods = Math.max(1, Math.floor(markerOptions?.ibPeriods ?? DEFAULT_MARKER_IB_PERIODS));
  let ibLoIdx = Infinity;
  let ibHiIdx = -Infinity;
  let ibBrackets = 0;
  for (const bracket of validBrackets) {
    if (bracket.bracketIndex >= ibPeriods) break;
    ibLoIdx = Math.min(ibLoIdx, bracket.loIdx);
    ibHiIdx = Math.max(ibHiIdx, bracket.hiIdx);
    ibBrackets++;
  }
  const ib: TpoInitialBalance | null = ibBrackets > 0
    ? { high: binAtOffset(refBin, priceStep, ibHiIdx), low: binAtOffset(refBin, priceStep, ibLoIdx), brackets: ibBrackets }
    : null;
  const markers = { singlePrints, poorHigh, poorLow, ib };

  const runs: TpoProfileRun[] = runsInternal.map((run) => ({
    startPrice: binAtOffset(refBin, priceStep, run.startIdx),
    endPrice: binAtOffset(refBin, priceStep, run.endIdx),
    count: run.count,
  }));

  const truncated = totalCount > MAX_TPO_LEVEL_ENTRIES;
  if (truncated) {
    return { levels: [], totalCount, poc, vah, val, fromTime, toTime, runs, truncated: true, ...markers };
  }

  const levels = new Array<TpoProfileLevel>(totalBins);
  for (const run of runsInternal) {
    for (let k = 0; k < run.len; k++) {
      levels[run.levelStart + k] = {
        priceBin: binAtOffset(refBin, priceStep, run.startIdx + k),
        count: run.count,
        bracketIndices: [],
      };
    }
  }

  for (const { bracketIndex, loIdx, hiIdx } of validBrackets) {
    let lo = 0;
    let hi = runsInternal.length;
    while (lo < hi) {
      const mid = lo + ((hi - lo) >>> 1);
      if (runsInternal[mid].endIdx < loIdx) lo = mid + 1;
      else hi = mid;
    }
    for (let rIdx = lo; rIdx < runsInternal.length && runsInternal[rIdx].startIdx <= hiIdx; rIdx++) {
      const run = runsInternal[rIdx];
      const fromOff = Math.max(loIdx, run.startIdx) - run.startIdx;
      const toOff = Math.min(hiIdx, run.endIdx) - run.startIdx;
      for (let off = fromOff; off <= toOff; off++) {
        levels[run.levelStart + off].bracketIndices.push(bracketIndex);
      }
    }
  }

  return {
    levels,
    totalCount,
    poc,
    vah,
    val,
    fromTime,
    toTime,
    runs,
    truncated: false,
    ...markers,
  };
}

export interface TpoDevelopingPoint {
  bracketIndex: number;
  startTime: number;
  poc: number | null;
  vah: number | null;
  val: number | null;
}

export type TpoValueMigration = "higher" | "lower" | "overlapping";

export interface TpoValueMigrationResult {
  relation: TpoValueMigration;
  pocShift: number;
  overlapRatio: number;
  gap: boolean;
}

export type NakedTpoLevelKind = "single-print" | "poor-high" | "poor-low";

export interface NakedTpoSessionInput {
  sessionStart: number;
  lastIdx: number;
  result: Pick<TpoProfileResult, "levels" | "runs" | "singlePrints" | "poorHigh" | "poorLow">;
}

export interface NakedTpoLevel {
  kind: NakedTpoLevelKind;
  sessionStart: number;
  originLastIdx: number;
  startPrice: number;
  endPrice: number;
  mitigatedAtIdx: number | null;
  mitigatedAtTime: number | null;
}

export interface Tpo80PercentRuleSessionInput {
  sessionStart: number;
  vah: number | null;
  val: number | null;
  brackets: readonly Pick<FootprintBar, "startTime" | "open" | "high" | "low" | "close">[];
}

export interface Tpo80PercentRuleOptions {
  /** Maximum number of consecutive session pairs to evaluate from the tail. Default 30. */
  lookbackSessions?: number;
  /** Number of consecutive brackets that must close inside prior VA to trigger. Default 2. */
  confirmBrackets?: number;
}

export interface Tpo80PercentRuleEvent {
  sessionStart: number;
  entrySide: "above" | "below";
  triggerBracketIndex: number;
  rotated: boolean;
  rotationBracketIndex: number | null;
  rotationBrackets: number | null;
  rotationMs: number | null;
}

export interface Tpo80PercentRuleStats {
  sessionsEvaluated: number;
  triggeredCount: number;
  rotatedCount: number;
  rotationRate: number | null;
  medianRotationBrackets: number | null;
  medianRotationMs: number | null;
  events: readonly Tpo80PercentRuleEvent[];
}

interface TpoInternalRun {
  startIdx: number;
  endIdx: number;
  len: number;
  count: number;
}

function computePocAndValueAreaFromRuns(
  runsInternal: readonly TpoInternalRun[],
  totalCount: number,
  refBin: number,
  priceStep: number,
  valueAreaPercent: number,
): { poc: number; vah: number; val: number } {
  let pocRunIdx = 0;
  for (let i = 1; i < runsInternal.length; i++) {
    if (runsInternal[i].count > runsInternal[pocRunIdx].count) pocRunIdx = i;
  }

  const target = totalCount * clampValueAreaPercent(valueAreaPercent);
  let lowRun = pocRunIdx;
  let lowOffset = 0;
  let highRun = pocRunIdx;
  let highOffset = 0;
  let included = runsInternal[pocRunIdx].count;

  while (included < target) {
    const below = lowOffset > 0
      ? runsInternal[lowRun].count
      : (lowRun > 0 ? runsInternal[lowRun - 1].count : -1);
    const above = highOffset < runsInternal[highRun].len - 1
      ? runsInternal[highRun].count
      : (highRun < runsInternal.length - 1 ? runsInternal[highRun + 1].count : -1);
    if (below < 0 && above < 0) break;

    if (above > below) {
      if (highOffset < runsInternal[highRun].len - 1) {
        const stepCount = runsInternal[highRun].count;
        const avail = runsInternal[highRun].len - 1 - highOffset;
        const take = Math.min(avail, Math.ceil((target - included) / stepCount));
        highOffset += take;
        included += take * stepCount;
      } else {
        highRun++;
        highOffset = 0;
        included += runsInternal[highRun].count;
      }
    } else {
      if (lowOffset > 0) {
        const stepCount = runsInternal[lowRun].count;
        const take = Math.min(lowOffset, Math.ceil((target - included) / stepCount));
        lowOffset -= take;
        included += take * stepCount;
      } else {
        lowRun--;
        lowOffset = runsInternal[lowRun].len - 1;
        included += runsInternal[lowRun].count;
      }
    }
  }

  return {
    poc: binAtOffset(refBin, priceStep, runsInternal[pocRunIdx].startIdx),
    val: binAtOffset(refBin, priceStep, runsInternal[lowRun].startIdx + lowOffset),
    vah: binAtOffset(refBin, priceStep, runsInternal[highRun].startIdx + highOffset),
  };
}

function medianNumber(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >>> 1;
  return (sorted.length & 1) === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function profileExtremeBin(
  result: Pick<TpoProfileResult, "levels" | "runs">,
  side: "high" | "low",
): number | null {
  if (result.runs?.length) {
    return side === "high" ? result.runs[result.runs.length - 1].endPrice : result.runs[0].startPrice;
  }
  if (result.levels.length > 0) {
    return side === "high" ? result.levels[result.levels.length - 1].priceBin : result.levels[0].priceBin;
  }
  return null;
}

/**
 * Computes bracket-by-bracket developing POC, VAH, and VAL within a single session.
 * Uses the same interval-run representation and value-area tie-breaking as
 * `calculateTpoProfile`, so the final point matches the completed session profile.
 */
export function calculateTpoDevelopingLevels(
  bars: readonly FootprintBar[],
  priceStep: number,
  valueAreaPercent = 0.7,
): TpoDevelopingPoint[] {
  if (!isValidPriceStep(priceStep) || bars.length === 0) return [];

  let refBin: number | null = null;
  let totalCount = 0;
  let runs: TpoInternalRun[] = [];
  const points: TpoDevelopingPoint[] = [];

  for (let bracketIndex = 0; bracketIndex < bars.length; bracketIndex++) {
    const bar = bars[bracketIndex];
    const lo = quantizeToStep(bar.low, priceStep);
    const hi = quantizeToStep(bar.high, priceStep);
    if (Number.isFinite(lo) && Number.isFinite(hi) && hi >= lo) {
      if (refBin === null) refBin = lo;
      const loIdx = Math.round((lo - refBin) / priceStep);
      const spanBins = Math.round((hi - lo) / priceStep);
      const hiIdx = loIdx + spanBins;
      if (Number.isSafeInteger(loIdx) && Number.isSafeInteger(hiIdx) && spanBins >= 0) {
        totalCount += spanBins + 1;
        if (runs.length === 0) {
          runs.push({ startIdx: loIdx, endIdx: hiIdx, len: spanBins + 1, count: 1 });
        } else {
          const next: TpoInternalRun[] = [];
          const pushRun = (startIdx: number, endIdx: number, count: number): void => {
            const prev = next[next.length - 1];
            if (prev && prev.endIdx + 1 === startIdx && prev.count === count) {
              prev.endIdx = endIdx;
              prev.len = endIdx - prev.startIdx + 1;
            } else {
              next.push({ startIdx, endIdx, len: endIdx - startIdx + 1, count });
            }
          };
          let cursor = loIdx;
          let inserted = false;
          for (let r = 0; r < runs.length; r++) {
            const run = runs[r];
            if (run.endIdx < cursor) {
              pushRun(run.startIdx, run.endIdx, run.count);
              continue;
            }
            if (run.startIdx > hiIdx) {
              if (!inserted && cursor <= hiIdx) {
                pushRun(cursor, hiIdx, 1);
                cursor = hiIdx + 1;
                inserted = true;
              }
              pushRun(run.startIdx, run.endIdx, run.count);
              continue;
            }
            if (cursor < run.startIdx) {
              pushRun(cursor, run.startIdx - 1, 1);
              cursor = run.startIdx;
            }
            if (run.startIdx < cursor) {
              pushRun(run.startIdx, cursor - 1, run.count);
            }
            const overlapEnd = Math.min(run.endIdx, hiIdx);
            pushRun(cursor, overlapEnd, run.count + 1);
            if (overlapEnd < run.endIdx) {
              pushRun(overlapEnd + 1, run.endIdx, run.count);
            }
            cursor = overlapEnd + 1;
            if (cursor > hiIdx) inserted = true;
          }
          if (!inserted && cursor <= hiIdx) {
            pushRun(cursor, hiIdx, 1);
          }
          runs = next;
        }
      }
    }

    if (refBin === null || runs.length === 0 || totalCount <= 0) {
      points.push({ bracketIndex, startTime: bar.startTime, poc: null, vah: null, val: null });
    } else {
      const { poc, vah, val } = computePocAndValueAreaFromRuns(runs, totalCount, refBin, priceStep, valueAreaPercent);
      points.push({ bracketIndex, startTime: bar.startTime, poc, vah, val });
    }
  }

  return points;
}

/**
 * Classifies value-area migration from the previous session profile to the current session profile.
 */
export function classifyTpoValueMigration(
  prev: Pick<TpoProfileResult, "poc" | "vah" | "val">,
  current: Pick<TpoProfileResult, "poc" | "vah" | "val">,
): TpoValueMigrationResult | null {
  if (
    prev.poc === null || prev.vah === null || prev.val === null
    || current.poc === null || current.vah === null || current.val === null
    || !Number.isFinite(prev.poc) || !Number.isFinite(prev.vah) || !Number.isFinite(prev.val)
    || !Number.isFinite(current.poc) || !Number.isFinite(current.vah) || !Number.isFinite(current.val)
  ) {
    return null;
  }

  const prevLo = Math.min(prev.val, prev.vah);
  const prevHi = Math.max(prev.val, prev.vah);
  const curLo = Math.min(current.val, current.vah);
  const curHi = Math.max(current.val, current.vah);

  const relation: TpoValueMigration = curLo > prevLo && curHi > prevHi
    ? "higher"
    : curLo < prevLo && curHi < prevHi
      ? "lower"
      : "overlapping";
  const gap = curLo > prevHi || curHi < prevLo;
  const prevSpan = prevHi - prevLo;
  const overlap = Math.max(0, Math.min(prevHi, curHi) - Math.max(prevLo, curLo));
  const overlapRatio = prevSpan > 0
    ? Math.min(1, Math.max(0, overlap / prevSpan))
    : (curLo === prevLo && curHi === prevHi ? 1 : 0);

  return {
    relation,
    pocShift: current.poc - prev.poc,
    overlapRatio,
    gap,
  };
}

/**
 * Extends single-print bands and poor high/low extremes into subsequent bars until
 * price touches the level. When `priceStep` is provided, bar extremes are quantized
 * to the same price bins used by `calculateTpoProfile`.
 */
export function computeNakedTpoLevels(
  sessions: readonly NakedTpoSessionInput[],
  bars: readonly Pick<FootprintBar, "startTime" | "low" | "high">[],
  priceStep?: number,
): NakedTpoLevel[] {
  const levels: NakedTpoLevel[] = [];
  const step = priceStep !== undefined && isValidPriceStep(priceStep) ? priceStep : null;

  const barTouchesRange = (bar: Pick<FootprintBar, "low" | "high">, startPrice: number, endPrice: number): boolean => {
    if (!Number.isFinite(bar.low) || !Number.isFinite(bar.high)) return false;
    if (step !== null) {
      const lo = quantizeToStep(bar.low, step);
      const hi = quantizeToStep(bar.high, step);
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) return false;
      return lo <= endPrice && hi >= startPrice;
    }
    return bar.low <= endPrice && bar.high >= startPrice;
  };

  const pushLevel = (
    kind: NakedTpoLevelKind,
    session: NakedTpoSessionInput,
    startPrice: number,
    endPrice: number,
  ): void => {
    const lo = Math.min(startPrice, endPrice);
    const hi = Math.max(startPrice, endPrice);
    let mitigatedAtIdx: number | null = null;
    let mitigatedAtTime: number | null = null;
    for (let i = Math.max(0, session.lastIdx + 1); i < bars.length; i++) {
      const bar = bars[i];
      if (!bar) continue;
      if (barTouchesRange(bar, lo, hi)) {
        mitigatedAtIdx = i;
        mitigatedAtTime = bar.startTime;
        break;
      }
    }
    levels.push({
      kind,
      sessionStart: session.sessionStart,
      originLastIdx: session.lastIdx,
      startPrice: lo,
      endPrice: hi,
      mitigatedAtIdx,
      mitigatedAtTime,
    });
  };

  for (const session of sessions) {
    if (session.result.singlePrints?.length) {
      for (const run of session.result.singlePrints) {
        pushLevel("single-print", session, run.startPrice, run.endPrice);
      }
    }
    if (session.result.poorHigh) {
      const highBin = profileExtremeBin(session.result, "high");
      if (highBin !== null) pushLevel("poor-high", session, highBin, highBin);
    }
    if (session.result.poorLow) {
      const lowBin = profileExtremeBin(session.result, "low");
      if (lowBin !== null) pushLevel("poor-low", session, lowBin, lowBin);
    }
  }

  return levels;
}

/**
 * Descriptive 80% Rule summary across consecutive sessions (no buy/sell signals).
 * A session triggers when it opens strictly outside the previous session's value area
 * and then records `confirmBrackets` (default 2) consecutive brackets closing inside
 * `[prevVal, prevVah]`. It counts as rotated if a bracket from the trigger onward
 * reaches the opposite value-area boundary.
 */
export function computeTpo80PercentRuleStats(
  sessions: readonly Tpo80PercentRuleSessionInput[],
  options?: Tpo80PercentRuleOptions,
): Tpo80PercentRuleStats {
  const lookback = Math.max(1, Math.floor(options?.lookbackSessions ?? 30));
  const confirmBrackets = Math.max(1, Math.floor(options?.confirmBrackets ?? 2));
  const events: Tpo80PercentRuleEvent[] = [];
  const rotationBracketCounts: number[] = [];
  const rotationDurationsMs: number[] = [];

  if (sessions.length < 2) {
    return {
      sessionsEvaluated: 0,
      triggeredCount: 0,
      rotatedCount: 0,
      rotationRate: null,
      medianRotationBrackets: null,
      medianRotationMs: null,
      events,
    };
  }

  const startPair = Math.max(1, sessions.length - lookback);
  let sessionsEvaluated = 0;

  for (let i = startPair; i < sessions.length; i++) {
    const prev = sessions[i - 1];
    const curr = sessions[i];
    if (
      prev.vah === null || prev.val === null
      || !Number.isFinite(prev.vah) || !Number.isFinite(prev.val)
      || curr.brackets.length === 0
    ) {
      continue;
    }
    const prevLo = Math.min(prev.val, prev.vah);
    const prevHi = Math.max(prev.val, prev.vah);
    const first = curr.brackets[0];
    if (!first || !Number.isFinite(first.open)) continue;

    sessionsEvaluated++;
    const entrySide: "above" | "below" | null = first.open > prevHi
      ? "above"
      : first.open < prevLo
        ? "below"
        : null;
    if (entrySide === null) continue;

    let streak = 0;
    let triggerBracketIndex = -1;
    for (let b = 0; b < curr.brackets.length; b++) {
      const close = curr.brackets[b].close;
      if (Number.isFinite(close) && close >= prevLo && close <= prevHi) {
        streak++;
        if (streak >= confirmBrackets) {
          triggerBracketIndex = b;
          break;
        }
      } else {
        streak = 0;
      }
    }
    if (triggerBracketIndex < 0) continue;

    let rotationBracketIndex: number | null = null;
    for (let b = triggerBracketIndex; b < curr.brackets.length; b++) {
      const bracket = curr.brackets[b];
      const hitOpposite = entrySide === "above"
        ? bracket.low <= prevLo
        : bracket.high >= prevHi;
      if (hitOpposite) {
        rotationBracketIndex = b;
        break;
      }
    }

    const rotationBrackets = rotationBracketIndex !== null ? rotationBracketIndex - triggerBracketIndex : null;
    const rotationMs = rotationBracketIndex !== null
      ? curr.brackets[rotationBracketIndex].startTime - curr.brackets[triggerBracketIndex].startTime
      : null;
    const rotated = rotationBracketIndex !== null;
    if (rotationBrackets !== null && rotationMs !== null) {
      rotationBracketCounts.push(rotationBrackets);
      rotationDurationsMs.push(rotationMs);
    }

    events.push({
      sessionStart: curr.sessionStart,
      entrySide,
      triggerBracketIndex,
      rotated,
      rotationBracketIndex,
      rotationBrackets,
      rotationMs,
    });
  }

  const triggeredCount = events.length;
  const rotatedCount = rotationBracketCounts.length;
  return {
    sessionsEvaluated,
    triggeredCount,
    rotatedCount,
    rotationRate: triggeredCount > 0 ? rotatedCount / triggeredCount : null,
    medianRotationBrackets: medianNumber(rotationBracketCounts),
    medianRotationMs: medianNumber(rotationDurationsMs),
    events,
  };
}

/**
 * Classic TPO bracket label for a session-relative bracket index:
 * 0..25 → A..Z, 26..51 → a..z, beyond → the raw index as text.
 */
export function tpoBracketLabel(index: number): string {
  if (index < 0) return "";
  if (index < 26) return String.fromCharCode(65 + index);
  if (index < 52) return String.fromCharCode(97 + (index - 26));
  return String(index);
}
