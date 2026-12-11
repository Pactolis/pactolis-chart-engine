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
import { quantizeToStep } from "../priceStep.js";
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

export function buildTpoSessionSpans(
  bars: readonly FootprintBar[],
  from: number,
  to: number,
  sessionMs: number
): TpoSessionSpan[] {
  const spans: TpoSessionSpan[] = [];
  let cur: TpoSessionSpan | null = null;
  const start = Math.max(0, Math.floor(from));
  const end = Math.min(bars.length, Math.max(start, Math.floor(to)));
  for (let i = start; i < end; i++) {
    const bar = bars[i];
    if (!bar) continue;
    const sessionStart = bucketStart(bar.startTime, sessionMs);
    if (!cur || cur.sessionStart !== sessionStart) {
      cur = { sessionStart, firstIdx: i, lastIdx: i };
      spans.push(cur);
    } else {
      cur.lastIdx = i;
    }
  }
  return spans;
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

  if (!(priceStep > 0) || !Number.isFinite(priceStep) || bars.length === 0) {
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

  let pocRunIdx = 0;
  for (let i = 1; i < runsInternal.length; i++) {
    if (runsInternal[i].count > runsInternal[pocRunIdx].count) pocRunIdx = i;
  }

  const target = totalCount * clamp(valueAreaPercent, 0.5, 0.99);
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

  const poc = binAtOffset(refBin, priceStep, runsInternal[pocRunIdx].startIdx);
  const val = binAtOffset(refBin, priceStep, runsInternal[lowRun].startIdx + lowOffset);
  const vah = binAtOffset(refBin, priceStep, runsInternal[highRun].startIdx + highOffset);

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

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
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
