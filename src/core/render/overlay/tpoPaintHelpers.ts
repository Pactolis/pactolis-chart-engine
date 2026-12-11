import { sessionWindowsKey } from "../../analysis/sessionWindows.js";
import type { View } from "../../engine/view.js";
import type { FootprintSeries } from "../../model/footprint.js";
import { neighbourBin, quantizeToStep } from "../../priceStep.js";
import {
  LEGACY_TPO_PRICE_VIEW,
  anyTpoMarkerEnabled,
  resolveTpoMarkerSettings,
  resolveTpoLayoutSettings,
  DEFAULT_TPO_ORDER_FLOW_PROFILE_WIDTH_RATIO,
  resolveTpoOrderFlowProfileLevels,
  resolveTpoOrderFlowProfileSettings,
  resolveTpoPriceView,
  settings,
  type ChartViewConfig,
  type TpoLayoutSettings,
  type TpoMarkerSettings,
  type TpoOrderFlowProfileLevelSettings,
  type TpoPriceView,
} from "../../settings.js";
import type { VolumeProfileSettings } from "../../analysis/volumeProfile.js";
import {
  formatEffectiveTpoBracketLabel,
  tpoBracketLabel,
  type TpoBracketBar,
  type TpoProfileGroup,
} from "../../analysis/tpoProfile.js";
import {
  updateTpoOrderFlowProfileCache,
  type TpoOrderFlowCacheState,
  type TpoSessionOrderFlowProfile,
} from "../../analysis/tpoOrderFlowProfile.js";
import { profileHistogramParts } from "../orderFlowProfile.js";
import { getTpoCacheBracket, getTpoCacheBracketCount, updateTpoProfileCache } from "./tpoProfileCache.js";
import { loadedTpoMarkerPainter } from "./tpoMarkerPaintLoader.js";
import type { TpoMarkerPainter } from "./tpoMarkerPaint.js";
import { tOr, trText } from "../../chartLocaleFallbacks.js";
import { tpoPalette, uiColor } from "../../ui/seriesPalette.js";
import { isPerformanceTelemetryEnabled, recordPerformanceDuration } from "../../performanceTelemetry.js";

export interface TpoProfileHit {
  sessionStart: number;
  groupSessionStarts: readonly number[];
  canMergeLeft: boolean;
  canUndoMerges: boolean;
}

export interface TpoProfileHitZone extends TpoProfileHit {
  left: number;
  right: number;
}

export interface TpoCacheGroup {
  sessionStarts: number[];
  firstBracketIndex: number;
  lastBracketIndex: number;
  firstIdx: number;
  lastIdx: number;
  firstSpanIndex: number;
  partial: boolean;
  result: TpoProfileGroup["result"];
}

export interface TpoCacheState {
  key: string;
  brackets: TpoBracketBar[];
  groups: TpoCacheGroup[];
}

export interface TpoSessionRenderMeta {
  readonly sessionId: string;
  readonly firstIdx: number;
  readonly lastIdx: number;
  readonly priceView: TpoPriceView;
  readonly left: number;
  readonly right: number;
  readonly profileRect: { left: number; right: number } | null;
  readonly tpoRect: { left: number; right: number };
  readonly labels: readonly string[];
  readonly effectiveBracketLabel: string | null;
  readonly hasMissingFootprint: boolean;
  readonly missingBracketIndices: readonly number[];
  readonly hatchedSliceCount: number;
  /** Order-flow profile volume level lines drawn for this session (CE #571). */
  readonly orderFlowLevels: readonly TpoOrderFlowLevelDraw[];
}

/** One drawn order-flow profile level line and its label (CE #571). */
export interface TpoOrderFlowLevelDraw {
  readonly kind: "poc" | "vah" | "val";
  readonly price: number;
  readonly label: string;
  readonly color: string;
  readonly left: number;
  readonly right: number;
  readonly y: number;
  readonly labelX: number;
  readonly labelY: number;
  readonly labelMaxWidth: number;
  readonly missingData: boolean;
  readonly estimated: boolean;
}

export interface TpoRenderMeta {
  readonly priceView: TpoPriceView;
  readonly orderFlowEnabled: boolean;
  readonly effectiveBracketLabel: string | null;
  readonly sessions: readonly TpoSessionRenderMeta[];
}

export interface TpoRenderHost {
  readonly ctx: CanvasRenderingContext2D;
  readonly chartConfig: ChartViewConfig | null;
  tpoCache: TpoCacheState | null;
  tpoOrderFlowCache?: TpoOrderFlowCacheState | null;
  readonly tpoMergeLeftSessionStarts: ReadonlySet<number>;
  readonly getProfileSettings?: () => VolumeProfileSettings;
  pushTpoProfileHitZone(zone: TpoProfileHitZone): void;
  setTpoRenderMeta?(meta: TpoRenderMeta): void;
}

const TPO_BLOCK_TONES = [-0.2, -0.1, 0.03, -0.15, 0.07, -0.05];
const TPO_MIN_BLOCK_CELL_HEIGHT = 2;
const TPO_MIN_BLOCK_CELL_WIDTH = 1.5;
const valueAreaTones = TPO_BLOCK_TONES.map((tone) => mixHexColor(tpoPalette.valueArea, tone));
const outsideTones = TPO_BLOCK_TONES.map((tone) => mixHexColor(tpoPalette.outside, tone));
const maxCounts = new WeakMap<TpoCacheGroup["result"], number>();

function maxLevelCount(result: TpoCacheGroup["result"]): number {
  let max = maxCounts.get(result);
  if (max !== undefined) return max;
  max = 0;
  if (result.levels.length > 0) {
    for (const { count } of result.levels) max = Math.max(max, count);
  } else if (result.runs) {
    for (const { count } of result.runs) max = Math.max(max, count);
  }
  maxCounts.set(result, max);
  return max;
}

type RetainTpoHistory = (key: string, paint: () => void) => void;

function mixHexColor(hex: string, amount: number): string {
  const raw = hex.startsWith("#") ? hex.slice(1) : hex;
  if (raw.length !== 6) return hex;
  const value = Number.parseInt(raw, 16);
  if (!Number.isFinite(value)) return hex;
  const mix = amount < 0 ? 0 : 255;
  const ratio = Math.min(1, Math.abs(amount));
  const r = ((value >> 16) & 255) + (mix - ((value >> 16) & 255)) * ratio;
  const g = ((value >> 8) & 255) + (mix - ((value >> 8) & 255)) * ratio;
  const b = (value & 255) + (mix - (value & 255)) * ratio;
  return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
}

function toHexByte(value: number): string {
  return Math.round(value).toString(16).padStart(2, "0");
}

/** Smallest price-row height, in CSS px, at which a TPO frame draws letters (CE #531 letter LOD). */
export const TPO_LETTER_MIN_CELL_PX = 9;
/** Smallest bracket width, in CSS px, at which a TPO frame draws letters (CE #531 letter LOD). */
export const TPO_LETTER_MIN_BRACKET_PX = 8;

/**
 * Letter level of detail: in letters mode a frame whose rows or brackets are too small to read
 * draws blocks instead; zooming back in brings the letters back. The saved `tpoMode` never
 * changes, and nothing computed (POC/VAH/VAL, TPO counts, OFP values) depends on it.
 */
export function tpoLettersReadable(cellHeightPx: number, narrowestBracketPx: number): boolean {
  return cellHeightPx >= TPO_LETTER_MIN_CELL_PX && narrowestBracketPx >= TPO_LETTER_MIN_BRACKET_PX;
}

export interface TpoSessionLayout {
  /** Order flow profile lane; `null` when the order flow profile is off. */
  profile: { left: number; right: number } | null;
  tpoLeft: number;
  tpoMaxWidth: number;
}

/**
 * Split one session's width between the order flow profile and the TPO profile (CE #531).
 * The default gap and ratio reproduce the layout from before the settings existed.
 */
export function layoutTpoSession(
  left: number,
  right: number,
  colWidth: number,
  orderFlowEnabled: boolean,
  layout: { profileGapPx: number; orderFlowProfileWidthRatio: number },
): TpoSessionLayout {
  const sessionPx = Math.max(colWidth, right - left);
  if (!orderFlowEnabled) return { profile: null, tpoLeft: left, tpoMaxWidth: Math.max(8, sessionPx) };
  const ratio = layout.orderFlowProfileWidthRatio;
  const rawRight = Math.max(right, left + sessionPx);
  // Narrow sessions have always used a slightly wider share (0.35 against 0.34) without flooring.
  const narrowRatio = ratio === DEFAULT_TPO_ORDER_FLOW_PROFILE_WIDTH_RATIO ? 0.35 : ratio + 0.01;
  const profileW = sessionPx >= 12 ? Math.max(4, Math.floor(sessionPx * ratio)) : Math.max(2, sessionPx * narrowRatio);
  const profileRight = left + profileW;
  const gap = Math.min(layout.profileGapPx, Math.max(0, rawRight - profileRight));
  const tpoLeft = profileRight + gap;
  return { profile: { left, right: profileRight }, tpoLeft, tpoMaxWidth: Math.max(4, rawRight - tpoLeft) };
}

const retainedClosedSessionsMeta = new WeakMap<TpoRenderHost, { key: string; sessions: TpoSessionRenderMeta[] }>();

/**
 * TPO (Market Profile) chart type: one horizontal count-histogram per UTC-day
 * session, anchored in that session's own x-region. Bar length = number of
 * brackets (bars) that touched the price level. POC/VAH/VAL reuse the volume
 * profile level toggles + value-area percent.
 */
export function drawTpo(
  host: TpoRenderHost,
  view: View,
  series: FootprintSeries,
  [from, to]: [number, number],
  retainHistory?: RetainTpoHistory,
): void {
  const chartCfg = host.chartConfig ?? settings;
  if (chartCfg.chartType !== "tpo" || from >= to) return;
  const cfg = host.getProfileSettings?.();
  const vaPercent = cfg?.valueAreaPercent ?? 0.7;
  const step = series.config.priceStep;
  const sessionWindows = chartCfg.tpoProfilePeriod === "session" ? host.chartConfig?.sessionWindows ?? [] : undefined;
  host.tpoCache = updateTpoProfileCache(
    host.tpoCache, series, [from, to], chartCfg, vaPercent, host.tpoMergeLeftSessionStarts, sessionWindows,
  );

  const priceView = resolveTpoPriceView(chartCfg.tpoPriceView, LEGACY_TPO_PRICE_VIEW);
  const ofpSettings = resolveTpoOrderFlowProfileSettings(chartCfg.tpoOrderFlowProfile);
  const tpoLayout = resolveTpoLayoutSettings(host.chartConfig?.tpoLayout);
  const effectiveBracketLabel = formatEffectiveTpoBracketLabel(chartCfg.tpoBracketSize, series.config.intervalMs);

  const cache = host.tpoCache;
  const { groups } = cache;
  host.tpoOrderFlowCache = ofpSettings.enabled
    ? updateTpoOrderFlowProfileCache(
        host.tpoOrderFlowCache ?? null,
        series,
        groups,
        (index) => getTpoCacheBracket(cache, index),
        chartCfg.tpoProfilePeriod,
        ofpSettings,
        vaPercent,
        sessionWindows,
      )
    : null;

  const paintStartedAt = isPerformanceTelemetryEnabled() ? performance.now() : null;
  const midPrice = view.priceOfY(view.area.top + view.area.height / 2);
  const cellH = Math.abs(view.yOfPrice(midPrice) - view.yOfPrice(midPrice + step));
  // Letters need room in both dimensions. Blocks never need the bracket scan.
  let lettersMode = chartCfg.tpoMode === "letters" && tpoLettersReadable(cellH, Infinity);
  if (lettersMode) {
    const bracketCount = getTpoCacheBracketCount(cache);
    for (let i = 0; i < bracketCount; i++) {
      const bracket = getTpoCacheBracket(cache, i);
      if (bracket && !tpoLettersReadable(cellH, view.xOfIndex(bracket.lastIdx + 1) - view.xOfIndex(bracket.firstIdx))) {
        lettersMode = false;
        break;
      }
    }
  }

  // Markers (CE #535) paint only once their on-demand module has loaded; the overlay asks for a
  // repaint when it arrives.
  const panelMarkers = host.chartConfig?.tpoMarkers;
  const markerSettings = anyTpoMarkerEnabled(panelMarkers) ? resolveTpoMarkerSettings(panelMarkers) : null;
  const markerPainter = markerSettings ? loadedTpoMarkerPainter() : null;
  const markerKey = !markerSettings ? "0"
    : !markerPainter ? "pending"
    : `${markerSettings.singlePrints ? 1 : 0}${markerSettings.poorHighLow ? 1 : 0}${markerSettings.initialBalance ? 1 : 0}${markerSettings.ibExtension15x ? 1 : 0}${markerSettings.ibExtension2x ? 1 : 0}:${markerSettings.poorThreshold}:${markerSettings.ibPeriods}`;

  const paintOptions: PaintTpoOptions = {
    priceView,
    orderFlowEnabled: ofpSettings.enabled,
    ofpCache: host.tpoOrderFlowCache ?? null,
    ofpLevels: resolveTpoOrderFlowProfileLevels(ofpSettings.levels),
    layout: tpoLayout,
    effectiveBracketLabel,
    bars: series.listReadonly(),
    markers: markerPainter ? markerSettings : null,
    markerPainter,
  };

  try {
    const sessionsMeta: TpoSessionRenderMeta[] = [];
    if (retainHistory && !lettersMode && !view.isLogScale() && groups.length > 1) {
      // Only the group intersecting the series tail can change in a tail-only frame.
      const closedEnd = groups.at(-1)?.lastIdx === series.length - 1 ? groups.length - 1 : groups.length;
      let mergeKey = "";
      if (host.tpoMergeLeftSessionStarts.size > 0) {
        for (const start of host.tpoMergeLeftSessionStarts) {
          mergeKey = mergeKey ? `${mergeKey},${start}` : `${start}`;
        }
      }
      let hasPartial = false;
      for (let i = 0; i < groups.length; i++) {
        if (groups[i].partial) {
          hasPartial = true;
          break;
        }
      }
      const partialLabel = hasPartial ? tOr("analysis.tpo.partial") : "";
      const ofpKey = ofpSettings.enabled
        ? `1:${ofpSettings.metric}:${ofpSettings.side}:${ofpSettings.allowOhlcvEstimate ? 1 : 0}:${orderFlowLevelKey(ofpSettings.levels)}:${tpoLayout.profileGapPx}:${tpoLayout.orderFlowProfileWidthRatio}`
        : "0";
      const key = `${closedEnd}|${vaPercent}|${series.config.intervalMs}|${chartCfg.tpoProfilePeriod}|${chartCfg.tpoBracketSize}|${mergeKey}|${settings.profilePoc ? 1 : 0}${settings.profileVah ? 1 : 0}${settings.profileVal ? 1 : 0}|${partialLabel}|${priceView}|${ofpKey}|${effectiveBracketLabel ?? ""}|${markerKey}|${sessionWindows ? sessionWindowsKey(sessionWindows) : ""}`;
      let closedRan = false;
      const closedMeta: TpoSessionRenderMeta[] = [];
      retainHistory(key, () => {
        closedRan = true;
        paintTpoGroups(host, cache, view, from, to, step, cellH, false, 0, closedEnd, paintOptions, closedMeta);
      });
      if (closedRan) {
        retainedClosedSessionsMeta.set(host, { key, sessions: closedMeta });
        sessionsMeta.push(...closedMeta);
      } else {
        const cachedMeta = retainedClosedSessionsMeta.get(host);
        if (cachedMeta && cachedMeta.key === key) {
          sessionsMeta.push(...cachedMeta.sessions);
        }
      }
      if (closedEnd < groups.length) {
        paintTpoGroups(host, cache, view, from, to, step, cellH, false, closedEnd, groups.length, paintOptions, sessionsMeta);
      }
    } else {
      paintTpoGroups(host, cache, view, from, to, step, cellH, lettersMode, 0, groups.length, paintOptions, sessionsMeta);
    }
    host.setTpoRenderMeta?.({
      priceView,
      orderFlowEnabled: ofpSettings.enabled,
      effectiveBracketLabel,
      sessions: sessionsMeta,
    });
  } finally {
    if (paintStartedAt !== null) recordPerformanceDuration("chart.tpo.paint.ms", performance.now() - paintStartedAt);
  }
}

function bracketCenterX(view: View, bracket: TpoBracketBar): number {
  return (view.xOfIndex(bracket.firstIdx) + view.xOfIndex(bracket.lastIdx + 1)) / 2;
}

function findVisibleBracketBounds(
  cache: TpoCacheState, view: View, first: number, last: number, visLeft: number, visRight: number,
): [number, number] {
  let lo = first;
  let hi = last + 1;
  while (lo < hi) {
    const mid = lo + ((hi - lo) >>> 1);
    const b = getTpoCacheBracket(cache, mid);
    if (b && bracketCenterX(view, b) < visLeft) lo = mid + 1;
    else hi = mid;
  }
  const start = lo;
  lo = start;
  hi = last + 1;
  while (lo < hi) {
    const mid = lo + ((hi - lo) >>> 1);
    const b = getTpoCacheBracket(cache, mid);
    if (b && bracketCenterX(view, b) <= visRight) lo = mid + 1;
    else hi = mid;
  }
  return [start, lo - 1];
}

function findVisibleLevelBounds(
  levels: readonly TpoProfileGroup["result"]["levels"][number][], minPrice: number, maxPrice: number,
): [number, number] {
  let lo = 0;
  let hi = levels.length;
  while (lo < hi) {
    const mid = lo + ((hi - lo) >>> 1);
    if (levels[mid].priceBin < minPrice) lo = mid + 1;
    else hi = mid;
  }
  const start = lo;
  lo = start;
  hi = levels.length;
  while (lo < hi) {
    const mid = lo + ((hi - lo) >>> 1);
    if (levels[mid].priceBin <= maxPrice) lo = mid + 1;
    else hi = mid;
  }
  return [start, lo - 1];
}

function findFirstVisibleRun(
  runs: NonNullable<TpoProfileGroup["result"]["runs"]>, minPrice: number,
): number {
  let lo = 0;
  let hi = runs.length;
  while (lo < hi) {
    const mid = lo + ((hi - lo) >>> 1);
    if (runs[mid].endPrice < minPrice) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function collectVisibleRowBrackets(
  cache: TpoCacheState, firstBracketIndex: number, lastBracketIndex: number, priceBin: number, step: number, limit: number,
): number[] {
  const indices: number[] = [];
  for (let i = firstBracketIndex; i <= lastBracketIndex && indices.length < limit; i++) {
    const bracket = getTpoCacheBracket(cache, i);
    if (!bracket) continue;
    const lo = quantizeToStep(bracket.bar.low, step);
    const hi = quantizeToStep(bracket.bar.high, step);
    if (priceBin >= lo && priceBin <= hi) indices.push(i - firstBracketIndex);
  }
  return indices;
}

interface PaintTpoOptions {
  priceView: TpoPriceView;
  orderFlowEnabled: boolean;
  ofpCache: TpoOrderFlowCacheState | null;
  ofpLevels: Required<TpoOrderFlowProfileLevelSettings>;
  layout: Required<TpoLayoutSettings>;
  effectiveBracketLabel: string | null;
  bars: readonly import("../../types.js").FootprintBar[];
  markers: Required<TpoMarkerSettings> | null;
  markerPainter: TpoMarkerPainter | null;
}

function paintTpoGroups(
  host: TpoRenderHost, cache: TpoCacheState, view: View, from: number, to: number, step: number,
  cellH: number, lettersMode: boolean, start: number, end: number,
  options: PaintTpoOptions,
  outSessionsMeta?: TpoSessionRenderMeta[],
): void {
  const { groups } = cache;
  const ctx = host.ctx;
  const plotTop = view.area.top;
  const plotBottom = plotTop + view.area.height;
  const plotLeft = view.area.left;
  const plotRight = plotLeft + view.area.width;
  const canvasCssWidth = ctx.canvas && view.pixelRatio && view.pixelRatio > 0
    ? ctx.canvas.width / view.pixelRatio
    : plotRight;
  const cullLeft = Math.min(plotLeft, 0);
  const cullRight = Math.max(plotRight, canvasCssWidth);
  const topPrice = view.priceOfY(plotTop);
  const bottomPrice = view.priceOfY(plotBottom);
  const hasFiniteVisPrice = Number.isFinite(topPrice) && Number.isFinite(bottomPrice) && step > 0;
  const minVisPrice = hasFiniteVisPrice ? Math.min(topPrice, bottomPrice) : -Infinity;
  const maxVisPrice = hasFiniteVisPrice ? Math.max(topPrice, bottomPrice) : Infinity;
  const visLoBin = hasFiniteVisPrice ? quantizeToStep(minVisPrice - step, step) : -Infinity;
  const visHiBin = hasFiniteVisPrice ? quantizeToStep(maxVisPrice + step, step) : Infinity;

  ctx.save();
  if (lettersMode) {
    ctx.font = `${Math.min(11, cellH - 1)}px ui-monospace, Menlo, monospace`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
  }
  for (let groupIndex = start; groupIndex < end; groupIndex++) {
    const g = groups[groupIndex];
    if (g.lastIdx < from || g.firstIdx >= to) continue;
    const result = g.result;
    if (!result.levels.length && !result.runs?.length) continue;

    const left = view.xOfIndex(g.firstIdx);
    const right = view.xOfIndex(g.lastIdx + 1);
    const sessionId = g.sessionStarts.join("|");
    const labelX = right - 2;
    const canUndoMerges = g.sessionStarts.some((sessionStart, index) =>
      index > 0 && host.tpoMergeLeftSessionStarts.has(sessionStart)
    );
    host.pushTpoProfileHitZone({
      left,
      right,
      sessionStart: g.sessionStarts[0],
      groupSessionStarts: [...g.sessionStarts],
      canMergeLeft: g.firstSpanIndex > 0,
      canUndoMerges,
    });

    const sessionLayout = layoutTpoSession(left, right, view.colWidth, options.orderFlowEnabled, options.layout);
    const profileRect = sessionLayout.profile;
    const tpoLeft = sessionLayout.tpoLeft;
    const tpoMaxW = sessionLayout.tpoMaxWidth;

    const sessionLabels: string[] = [];
    const ofpEntry = options.orderFlowEnabled ? options.ofpCache?.profilesBySessionId.get(sessionId) : undefined;
    let hatchedSliceCount = 0;
    const orderFlowLevels: TpoOrderFlowLevelDraw[] = [];

    if (profileRect && ofpEntry) {
      hatchedSliceCount = drawSideOrderFlowProfile(
        ctx, cache, g, ofpEntry, view, step,
        profileRect.left, profileRect.right,
        plotTop, plotBottom, visLoBin, visHiBin, hasFiniteVisPrice,
        sessionLabels,
      );
      if (lettersMode) {
        ctx.font = `${Math.min(11, cellH - 1)}px ui-monospace, Menlo, monospace`;
        ctx.textBaseline = "middle";
        ctx.textAlign = "center";
      }
    }

    // MMT-style red marker: only the latest/current price bin of the session,
    // not every price row touched by the last bracket's full high-low range.
    const lastBar = getTpoCacheBracket(cache, g.lastBracketIndex)?.bar;
    const lastCloseBin = lastBar ? quantizeToStep(lastBar.close, step) : NaN;

    if (lettersMode) {
      const maxLabel = tpoBracketLabel(g.lastBracketIndex - g.firstBracketIndex);
      const maxLabelW = typeof ctx.measureText === "function" ? ctx.measureText(maxLabel).width : maxLabel.length * cellH;
      const margin = Math.max(maxLabelW / 2, cellH) + 2;
      const [iStart, iEnd] = findVisibleBracketBounds(
        cache, view, g.firstBracketIndex, g.lastBracketIndex, cullLeft - margin, cullRight + margin,
      );
      const spanW = Math.max(1, right - left);
      for (let i = iStart; i <= iEnd; i++) {
        const bracket = getTpoCacheBracket(cache, i);
        if (!bracket) continue;
        const bar = bracket.bar;
        const label = tpoBracketLabel(i - g.firstBracketIndex);
        const rawCx = bracketCenterX(view, bracket);
        const cx = profileRect ? tpoLeft + ((rawCx - left) / spanW) * tpoMaxW : rawCx;
        const lo = quantizeToStep(bar.low, step);
        const hi = quantizeToStep(bar.high, step);
        const drawLo = Math.max(lo, visLoBin);
        const drawHi = Math.min(hi, visHiBin);
        if (drawHi < drawLo) continue;
        const isLast = i === g.lastBracketIndex;
        const ticks = Math.max(0, Math.round((drawHi - drawLo) / step));
        let bin = drawLo;
        for (let tick = 0; tick <= ticks; tick++) {
          const yMid = view.yOfPrice(bin + step / 2);
          if (yMid >= plotTop && yMid <= plotBottom) {
            ctx.fillStyle = isLast && bin === lastCloseBin ? tpoPalette.latest : bin === result.poc ? tpoPalette.pocLetters : tpoPalette.letters;
            ctx.fillText(label, cx, yMid);
          }
          bin = neighbourBin(bin, step, 1);
        }
      }
    } else {
      // Market-Profile block columns: each square is one profile-local bracket
      // occurrence. Non-POC squares get a slight bracket-based tone variation.
      const maxCount = maxLevelCount(result);
      if (maxCount <= 0) continue;
      const maxWidth = tpoMaxW;
      const vaLo = result.val;
      const vaHi = result.vah;
      const rawSquare = Math.min(Math.max(cellH, 4), maxWidth / maxCount);
      const blockMode = cellH >= TPO_MIN_BLOCK_CELL_HEIGHT && rawSquare >= TPO_MIN_BLOCK_CELL_WIDTH;

      if (blockMode) {
        const sqH = Math.max(cellH - 1, 1);
        const sqW = Math.max(rawSquare - 1, 1);
        const latestLocalBracketIndex = g.lastBracketIndex - g.firstBracketIndex;
        const kStart = Math.max(0, Math.ceil((cullLeft - tpoLeft - sqW) / rawSquare));
        const kEndMax = Math.min(Math.floor(maxWidth / rawSquare + 1e-9), Math.floor((cullRight - tpoLeft) / rawSquare));
        let previousColor: string | undefined;

        if (kStart <= kEndMax) {
          if (result.levels.length > 0) {
            const [lStart, lEnd] = hasFiniteVisPrice
              ? findVisibleLevelBounds(result.levels, visLoBin, visHiBin)
              : [0, result.levels.length - 1];
            for (let li = lStart; li <= lEnd; li++) {
              const level = result.levels[li];
              const yTop = view.yOfPrice(level.priceBin + step);
              if (yTop > plotBottom || yTop + cellH < plotTop) continue;
              const inVA = vaLo !== null && vaHi !== null && level.priceBin >= vaLo && level.priceBin <= vaHi;
              const isPoc = level.priceBin === result.poc;
              const tones = inVA ? valueAreaTones : outsideTones;
              const latestPriceBin = level.priceBin === lastCloseBin;
              const occurrenceIndices = level.bracketIndices;
              const occurrences = occurrenceIndices.length || level.count;
              const kEnd = Math.min(occurrences - 1, kEndMax);
              for (let k = kStart; k <= kEnd; k++) {
                const bracketIndex = occurrenceIndices[k] ?? k;
                const x = tpoLeft + k * rawSquare;
                if (x - tpoLeft > maxWidth) break;
                const color = latestPriceBin && bracketIndex === latestLocalBracketIndex ? tpoPalette.latest
                  : isPoc ? tpoPalette.poc
                  : tones[Math.abs(bracketIndex) % tones.length];
                if (color !== previousColor) ctx.fillStyle = previousColor = color;
                ctx.fillRect(x, yTop, sqW, sqH);
              }
            }
          } else if (result.runs && hasFiniteVisPrice) {
            for (let r = findFirstVisibleRun(result.runs, visLoBin); r < result.runs.length; r++) {
              const run = result.runs[r];
              if (run.startPrice > visHiBin) break;
              const drawLo = Math.max(run.startPrice, visLoBin);
              const drawHi = Math.min(run.endPrice, visHiBin);
              const ticks = Math.max(0, Math.round((drawHi - drawLo) / step));
              let bin = drawLo;
              for (let tick = 0; tick <= ticks; tick++) {
                const yTop = view.yOfPrice(bin + step);
                if (yTop <= plotBottom && yTop + cellH >= plotTop) {
                  const inVA = vaLo !== null && vaHi !== null && bin >= vaLo && bin <= vaHi;
                  const isPoc = bin === result.poc;
                  const tones = inVA ? valueAreaTones : outsideTones;
                  const latestPriceBin = bin === lastCloseBin;
                  const kEnd = Math.min(run.count - 1, kEndMax);
                  const rowIndices = collectVisibleRowBrackets(cache, g.firstBracketIndex, g.lastBracketIndex, bin, step, kEnd + 1);
                  for (let k = kStart; k <= kEnd; k++) {
                    const bracketIndex = rowIndices[k] ?? k;
                    const x = tpoLeft + k * rawSquare;
                    if (x - tpoLeft > maxWidth) break;
                    const color = latestPriceBin && bracketIndex === latestLocalBracketIndex ? tpoPalette.latest
                      : isPoc ? tpoPalette.poc
                      : tones[Math.abs(bracketIndex) % tones.length];
                    if (color !== previousColor) ctx.fillStyle = previousColor = color;
                    ctx.fillRect(x, yTop, sqW, sqH);
                  }
                }
                bin = neighbourBin(bin, step, 1);
              }
            }
          }
        }
      } else {
        // Rows too small for blocks: keep TPO colors in a collapsed proportional bar.
        ctx.globalAlpha = 0.55;
        let previousColor: string | undefined;
        if (result.levels.length > 0) {
          const [lStart, lEnd] = hasFiniteVisPrice
            ? findVisibleLevelBounds(result.levels, visLoBin, visHiBin)
            : [0, result.levels.length - 1];
          for (let li = lStart; li <= lEnd; li++) {
            const level = result.levels[li];
            const yTop = view.yOfPrice(level.priceBin + step);
            const yBottom = view.yOfPrice(level.priceBin);
            if (yBottom < plotTop || yTop > plotBottom) continue;
            const barW = maxWidth * (level.count / maxCount);
            if (tpoLeft + barW < cullLeft || tpoLeft > cullRight) continue;
            const inVA = vaLo !== null && vaHi !== null && level.priceBin >= vaLo && level.priceBin <= vaHi;
            const latestPriceBin = level.priceBin === lastCloseBin;
            const color = latestPriceBin ? tpoPalette.latest
              : level.priceBin === result.poc ? tpoPalette.poc
              : inVA ? tpoPalette.valueArea
              : tpoPalette.outside;
            if (color !== previousColor) ctx.fillStyle = previousColor = color;
            ctx.fillRect(tpoLeft, yTop, barW, Math.max(1, yBottom - yTop - 1));
          }
        } else if (result.runs && hasFiniteVisPrice) {
          for (let r = findFirstVisibleRun(result.runs, visLoBin); r < result.runs.length; r++) {
            const run = result.runs[r];
            if (run.startPrice > visHiBin) break;
            const drawLo = Math.max(run.startPrice, visLoBin);
            const drawHi = Math.min(run.endPrice, visHiBin);
            const barW = maxWidth * (run.count / maxCount);
            if (tpoLeft + barW < cullLeft || tpoLeft > cullRight) continue;
            if (cellH < 1) {
              const paintCoalescedBand = (bandLo: number, bandHi: number, color: string): void => {
                if (bandHi < bandLo) return;
                const yTop = view.yOfPrice(bandHi + step);
                const yBottom = view.yOfPrice(bandLo);
                if (yBottom < plotTop || yTop > plotBottom) return;
                if (color !== previousColor) ctx.fillStyle = previousColor = color;
                ctx.fillRect(tpoLeft, yTop, barW, Math.max(1, yBottom - yTop));
              };
              if (vaLo !== null && vaHi !== null) {
                paintCoalescedBand(drawLo, Math.min(drawHi, neighbourBin(vaLo, step, -1)), tpoPalette.outside);
                paintCoalescedBand(Math.max(drawLo, vaLo), Math.min(drawHi, vaHi), tpoPalette.valueArea);
                paintCoalescedBand(Math.max(drawLo, neighbourBin(vaHi, step, 1)), drawHi, tpoPalette.outside);
              } else {
                paintCoalescedBand(drawLo, drawHi, tpoPalette.outside);
              }
              if (result.poc !== null && result.poc >= drawLo && result.poc <= drawHi && result.poc !== lastCloseBin) {
                const yTop = view.yOfPrice(result.poc + step);
                const yBottom = view.yOfPrice(result.poc);
                if (yBottom >= plotTop && yTop <= plotBottom) {
                  if (tpoPalette.poc !== previousColor) ctx.fillStyle = previousColor = tpoPalette.poc;
                  ctx.fillRect(tpoLeft, yTop, barW, 1);
                }
              }
              if (Number.isFinite(lastCloseBin) && lastCloseBin >= drawLo && lastCloseBin <= drawHi) {
                const yTop = view.yOfPrice(lastCloseBin + step);
                const yBottom = view.yOfPrice(lastCloseBin);
                if (yBottom >= plotTop && yTop <= plotBottom) {
                  if (tpoPalette.latest !== previousColor) ctx.fillStyle = previousColor = tpoPalette.latest;
                  ctx.fillRect(tpoLeft, yTop, barW, 1);
                }
              }
            } else {
              const ticks = Math.max(0, Math.round((drawHi - drawLo) / step));
              let bin = drawLo;
              for (let tick = 0; tick <= ticks; tick++) {
                const yTop = view.yOfPrice(bin + step);
                const yBottom = view.yOfPrice(bin);
                if (yBottom >= plotTop && yTop <= plotBottom) {
                  const inVA = vaLo !== null && vaHi !== null && bin >= vaLo && bin <= vaHi;
                  const latestPriceBin = bin === lastCloseBin;
                  const color = latestPriceBin ? tpoPalette.latest
                    : bin === result.poc ? tpoPalette.poc
                    : inVA ? tpoPalette.valueArea
                    : tpoPalette.outside;
                  if (color !== previousColor) ctx.fillStyle = previousColor = color;
                  ctx.fillRect(tpoLeft, yTop, barW, Math.max(1, yBottom - yTop - 1));
                }
                bin = neighbourBin(bin, step, 1);
              }
            }
          }
        }
        ctx.globalAlpha = 1;
      }
    }

    if (options.markers && options.markerPainter) {
      options.markerPainter(ctx, view, result, step, options.markers, tpoLeft, tpoLeft + tpoMaxW, plotTop, plotBottom);
    }

    if (options.priceView !== "chart-candles") {
      drawSessionPriceView(ctx, cache, g, options.bars, view, options.priceView, tpoLeft, right, tpoMaxW, plotTop, plotBottom);
    }

    if (g.partial || result.truncated || options.effectiveBracketLabel !== null || (ofpEntry && (ofpEntry.unavailable || ofpEntry.result.isEstimated || ofpEntry.hasMissingFootprint))) {
      const parts: string[] = [];
      if (g.partial) parts.push(tOr("analysis.tpo.partial"));
      if (result.truncated) parts.push("Budget");
      if (options.effectiveBracketLabel) parts.push(options.effectiveBracketLabel);
      if (ofpEntry) {
        if (ofpEntry.unavailable) {
          parts.push(ofpEntry.label);
        } else {
          if (ofpEntry.result.isEstimated) {
            parts.push(trText("analysis.tpo.profile.estimated", "Estimated"));
          }
          if (ofpEntry.hasMissingFootprint) {
            parts.push(`${trText("analysis.tpo.profile.missingFootprint", "Missing footprint")} (${ofpEntry.exactBracketCount}/${ofpEntry.totalBracketCount})`);
          }
        }
      }
      if (parts.length > 0) {
        const badgeText = parts.join(" · ");
        sessionLabels.push(badgeText);
        ctx.save();
        ctx.fillStyle = ofpEntry?.unavailable || ofpEntry?.hasMissingFootprint ? uiColor.warn : tpoPalette.leaderVa;
        ctx.font = "9px ui-monospace, Menlo, monospace";
        ctx.textAlign = "left";
        ctx.fillText(badgeText, Math.max(left + 3, view.area.left + 3), view.area.top + 12);
        ctx.restore();
      }
    }

    // CE #571: order-flow volume levels for every metric, painted over the TPO blocks from the
    // OFP strip to the TPO label column; TPO leaders follow in their own colours.
    if (profileRect && ofpEntry) {
      drawOrderFlowVolumeLevels(ctx, view, step, ofpEntry, profileRect.left, labelX, options.ofpLevels, orderFlowLevels);
    }

    // Level leaders + labels (both modes): solid white POC, dashed VA.
    const leaderLeft = profileRect ? tpoLeft : left;
    if (settings.profilePoc && result.poc !== null) drawTpoLeader(ctx, view, result.poc + step / 2, "POC", tpoPalette.leaderPoc, leaderLeft, labelX, false);
    if (settings.profileVah && result.vah !== null) drawTpoLeader(ctx, view, result.vah + step / 2, "VAH", tpoPalette.leaderVa, leaderLeft, labelX, true);
    if (settings.profileVal && result.val !== null) drawTpoLeader(ctx, view, result.val + step / 2, "VAL", tpoPalette.leaderVa, leaderLeft, labelX, true);

    outSessionsMeta?.push({
      sessionId,
      firstIdx: g.firstIdx,
      lastIdx: g.lastIdx,
      priceView: options.priceView,
      left,
      right,
      profileRect,
      tpoRect: { left: tpoLeft, right: Math.max(right, tpoLeft + tpoMaxW) },
      labels: sessionLabels,
      effectiveBracketLabel: options.effectiveBracketLabel,
      hasMissingFootprint: ofpEntry?.hasMissingFootprint ?? false,
      missingBracketIndices: ofpEntry?.missingBracketIndices ?? [],
      hatchedSliceCount,
      orderFlowLevels,
    });
  }
  ctx.restore();
}

function drawSessionPriceView(
  ctx: CanvasRenderingContext2D,
  cache: TpoCacheState,
  g: TpoCacheGroup,
  bars: readonly import("../../types.js").FootprintBar[],
  view: View,
  priceView: Exclude<TpoPriceView, "chart-candles">,
  tpoLeft: number,
  right: number,
  tpoMaxW: number,
  plotTop: number,
  plotBottom: number,
): void {
  const firstBar = bars[g.firstIdx];
  const lastBar = bars[g.lastIdx];
  if (!firstBar || !lastBar) return;
  const openPrice = firstBar.open;
  const closePrice = lastBar.close;
  const bullish = closePrice >= openPrice;
  const closeColor = bullish ? uiColor.buy : uiColor.sell;

  if (priceView === "open-close") {
    const tickW = Math.min(10, Math.max(4, tpoMaxW * 0.14));
    const yOpen = view.yOfPrice(openPrice);
    if (Number.isFinite(yOpen) && yOpen >= plotTop && yOpen <= plotBottom) {
      ctx.fillStyle = uiColor.warn;
      ctx.fillRect(tpoLeft, yOpen - 1, tickW, 2);
      ctx.fillRect(tpoLeft, yOpen - 2, 3, 4);
    }
    const yClose = view.yOfPrice(closePrice);
    if (Number.isFinite(yClose) && yClose >= plotTop && yClose <= plotBottom) {
      const closeLeft = Math.max(tpoLeft, right - tickW);
      ctx.fillStyle = closeColor;
      ctx.fillRect(closeLeft, yClose - 1, Math.max(2, right - closeLeft), 2);
      ctx.fillRect(Math.max(tpoLeft, right - 3), yClose - 2, 3, 4);
    }
    return;
  }

  // "session-candle": 1 OHLC candle per merged TPO session group.
  let sessionHigh = -Infinity;
  let sessionLow = Infinity;
  for (let i = g.firstBracketIndex; i <= g.lastBracketIndex; i++) {
    const bracket = getTpoCacheBracket(cache, i);
    if (!bracket) continue;
    if (bracket.bar.high > sessionHigh) sessionHigh = bracket.bar.high;
    if (bracket.bar.low < sessionLow) sessionLow = bracket.bar.low;
  }
  if (!Number.isFinite(sessionHigh) || !Number.isFinite(sessionLow)) {
    sessionHigh = Math.max(openPrice, closePrice);
    sessionLow = Math.min(openPrice, closePrice);
  }
  const yHigh = Math.max(plotTop, Math.min(plotBottom, view.yOfPrice(sessionHigh)));
  const yLow = Math.max(plotTop, Math.min(plotBottom, view.yOfPrice(sessionLow)));
  const yOpen = Math.max(plotTop, Math.min(plotBottom, view.yOfPrice(openPrice)));
  const yClose = Math.max(plotTop, Math.min(plotBottom, view.yOfPrice(closePrice)));
  const candleW = Math.min(10, Math.max(3, tpoMaxW * 0.14));
  const candleLeft = tpoLeft + 1;
  const cx = candleLeft + candleW / 2;
  ctx.fillStyle = closeColor;
  const wickTop = Math.min(yHigh, yLow);
  const wickH = Math.max(1, Math.abs(yLow - yHigh));
  ctx.fillRect(cx - 0.5, wickTop, 1, wickH);
  const bodyTop = Math.min(yOpen, yClose);
  const bodyH = Math.max(2, Math.abs(yClose - yOpen));
  const bodyW = Math.max(2, candleW * 0.72);
  ctx.fillRect(cx - bodyW / 2, bodyTop, bodyW, bodyH);
}

function drawHatchedSlices(
  ctx: CanvasRenderingContext2D,
  profileLeft: number,
  profileRight: number,
  spans: readonly { yTop: number; yBottom: number; x0: number; x1: number }[],
  plotTop: number,
  plotBottom: number,
): void {
  if (spans.length === 0 || profileRight <= profileLeft) return;
  const sorted = spans.slice().sort((a, b) => a.yTop - b.yTop);
  const merged: Array<{ yTop: number; yBottom: number }> = [];
  for (const span of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && span.yTop <= prev.yBottom + 1) {
      prev.yBottom = Math.max(prev.yBottom, span.yBottom);
    } else {
      merged.push({ yTop: span.yTop, yBottom: span.yBottom });
    }
  }

  const laneW = profileRight - profileLeft;
  for (const band of merged) {
    const h = Math.max(2, band.yBottom - band.yTop);
    ctx.save();
    ctx.fillStyle = "rgba(230,200,79,0.14)";
    ctx.fillRect(profileLeft, band.yTop, laneW, h);
    if (typeof ctx.rect === "function" && typeof ctx.clip === "function") {
      ctx.beginPath();
      ctx.rect(profileLeft, band.yTop, laneW, h);
      ctx.clip();
    }
    ctx.strokeStyle = uiColor.warn;
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 1;
    const stepPx = 6;
    ctx.beginPath();
    for (let x = profileLeft - h; x < profileRight + h; x += stepPx) {
      ctx.moveTo(x, band.yBottom);
      ctx.lineTo(x + h, band.yTop);
    }
    ctx.stroke();
    ctx.restore();
  }

  // Also mark individual missing bracket time spans when visible width >= 2px.
  for (const span of spans) {
    const bw = span.x1 - span.x0;
    if (bw < 2) continue;
    const stripY = Math.max(plotTop, Math.min(plotBottom - 3, span.yBottom - 3));
    ctx.save();
    ctx.strokeStyle = uiColor.warn;
    ctx.globalAlpha = 0.7;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = span.x0; x < span.x1; x += 4) {
      ctx.moveTo(x, stripY + 3);
      ctx.lineTo(Math.min(span.x1, x + 3), stripY);
    }
    ctx.stroke();
    ctx.restore();
  }
}

function drawSideOrderFlowProfile(
  ctx: CanvasRenderingContext2D,
  cache: TpoCacheState,
  g: TpoCacheGroup,
  entry: TpoSessionOrderFlowProfile,
  view: View,
  step: number,
  profileLeft: number,
  profileRight: number,
  plotTop: number,
  plotBottom: number,
  visLoBin: number,
  visHiBin: number,
  hasFiniteVisPrice: boolean,
  sessionLabels: string[],
): number {
  const profileW = Math.max(2, profileRight - profileLeft);
  let hatchedSliceCount = 0;

  if (entry.hasMissingFootprint && entry.missingBracketIndices.length > 0) {
    const spans: Array<{ yTop: number; yBottom: number; x0: number; x1: number }> = [];
    for (const localIdx of entry.missingBracketIndices) {
      const bracket = getTpoCacheBracket(cache, g.firstBracketIndex + localIdx);
      if (!bracket) continue;
      const yTop = Math.max(plotTop, Math.min(plotBottom, view.yOfPrice(bracket.bar.high)));
      const yBottom = Math.max(plotTop, Math.min(plotBottom, view.yOfPrice(bracket.bar.low)));
      if (yBottom <= plotTop || yTop >= plotBottom) continue;
      spans.push({
        yTop,
        yBottom: Math.max(yTop + 4, yBottom),
        x0: view.xOfIndex(bracket.firstIdx),
        x1: view.xOfIndex(bracket.lastIdx + 1),
      });
      hatchedSliceCount++;
    }
    drawHatchedSlices(ctx, profileLeft, profileRight, spans, plotTop, plotBottom);
  }

  if (entry.unavailable) {
    sessionLabels.push(entry.label);
    return hatchedSliceCount;
  }

  const levels = entry.result.levels;
  if (levels.length > 0) {
    const [lStart, lEnd] = hasFiniteVisPrice
      ? findVisibleOrderFlowLevelBounds(levels, visLoBin, visHiBin)
      : [0, levels.length - 1];
    ctx.save();
    ctx.globalAlpha = 0.6;
    if (entry.metric === "delta") {
      const zeroX = profileLeft + profileW / 2;
      ctx.strokeStyle = uiColor.separatorStrong;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(zeroX, plotTop);
      ctx.lineTo(zeroX, plotBottom);
      ctx.stroke();

      if (entry.maxMagnitude > 0) {
        for (let li = lStart; li <= lEnd; li++) {
          const level = levels[li];
          const yTop = view.yOfPrice(level.priceBin + step);
          const yBottom = view.yOfPrice(level.priceBin);
          if (yBottom < plotTop || yTop > plotBottom) continue;
          const rowH = Math.max(1, yBottom - yTop - 1);
          const parts = profileHistogramParts(level, "delta", "total");
          for (const part of parts) {
            const w = (profileW / 2) * (part.value / entry.maxMagnitude);
            if (!(w > 0)) continue;
            ctx.fillStyle = part.signed >= 0 ? uiColor.buy : uiColor.sell;
            ctx.fillRect(part.signed >= 0 ? zeroX : zeroX - w, yTop, w, rowH);
          }
        }
      }
    } else if (entry.maxMagnitude > 0) {
      for (let li = lStart; li <= lEnd; li++) {
        const level = levels[li];
        const yTop = view.yOfPrice(level.priceBin + step);
        const yBottom = view.yOfPrice(level.priceBin);
        if (yBottom < plotTop || yTop > plotBottom) continue;
        const rowH = Math.max(1, yBottom - yTop - 1);
        const parts = profileHistogramParts(level, entry.metric, entry.side);
        let cursor = profileRight;
        const ordered = parts.length > 1 ? [...parts].reverse() : parts;
        for (const part of ordered) {
          const w = profileW * (part.value / entry.maxMagnitude);
          if (!(w > 0)) continue;
          ctx.fillStyle = part.side === "sell"
            ? uiColor.sell
            : part.side === "buy"
              ? uiColor.buy
              : uiColor.info;
          ctx.fillRect(cursor - w, yTop, w, rowH);
          cursor -= w;
        }
      }
    }
    ctx.restore();
  }

  // Metric peak lines. Volume POC/VAH/VAL are drawn for every metric by
  // `drawOrderFlowVolumeLevels` (CE #571), so the volume metric adds no second VPOC here.
  if (entry.metric === "volume") {
    sessionLabels.push(entry.label);
  } else if (entry.metric === "delta") {
    sessionLabels.push(entry.label);
    if (entry.peakPriceBin !== null && entry.peakValue !== null) {
      const color = entry.peakValue >= 0 ? uiColor.buy : uiColor.sell;
      drawSideProfileLeader(ctx, view, entry.peakPriceBin + step / 2, entry.label, color, profileLeft, profileRight, false);
    }
  } else if (entry.metric === "trade-count") {
    sessionLabels.push(entry.label);
    if (entry.peakPriceBin !== null) {
      drawSideProfileLeader(ctx, view, entry.peakPriceBin + step / 2, entry.label, uiColor.special, profileLeft, profileRight, false);
    }
  } else {
    sessionLabels.push(entry.label);
    if (entry.peakPriceBin !== null) {
      drawSideProfileLeader(ctx, view, entry.peakPriceBin + step / 2, entry.label, uiColor.info, profileLeft, profileRight, false);
    }
  }

  return hatchedSliceCount;
}

function orderFlowLevelKey(levels: TpoOrderFlowProfileLevelSettings | undefined): string {
  const resolved = resolveTpoOrderFlowProfileLevels(levels);
  return `${resolved.poc ? 1 : 0}${resolved.vah ? 1 : 0}${resolved.val ? 1 : 0}:${orderFlowLevelText("poc")}:${orderFlowLevelText("vah")}:${orderFlowLevelText("val")}:${trText("analysis.tpo.profile.level.missing", "missing")}:${trText("analysis.tpo.profile.level.estimated", "estimated")}`;
}

function orderFlowLevelText(kind: "poc" | "vah" | "val"): string {
  return kind === "poc"
    ? trText("analysis.tpo.profile.level.poc", "VPOC")
    : kind === "vah"
      ? trText("analysis.tpo.profile.level.vah", "VAH (V)")
      : trText("analysis.tpo.profile.level.val", "VAL (V)");
}

const ORDER_FLOW_LEVEL_LABEL_H = 10;

/**
 * Volume POC/VAH/VAL of the session's order-flow profile (CE #571), drawn whatever metric the
 * histogram shows. The line runs from the OFP strip to the TPO label column; the label sits at
 * the strip's left edge above the line and is capped before the TPO label column, so it never
 * overlaps the TPO label at the same price. Labels of the three lines stack upward when close.
 * Missing or estimated data still draws, marked `eksik`/`tahmini`.
 */
function drawOrderFlowVolumeLevels(
  ctx: CanvasRenderingContext2D,
  view: View,
  step: number,
  entry: TpoSessionOrderFlowProfile,
  left: number,
  right: number,
  enabled: Required<TpoOrderFlowProfileLevelSettings>,
  out: TpoOrderFlowLevelDraw[],
): void {
  const lv = entry.volumeLevels;
  if (!lv) return;
  const suffix = lv.estimated
    ? ` · ${trText("analysis.tpo.profile.level.estimated", "estimated")}`
    : lv.missingData
      ? ` · ${trText("analysis.tpo.profile.level.missing", "missing")}`
      : "";
  const areaTop = view.area.top;
  const areaBottom = view.area.top + view.area.height;
  const labelX = left + 2;
  const labelMaxWidth = Math.max(1, right - labelX - 2);
  const usedLabelYs: number[] = [];
  const items: Array<["poc" | "vah" | "val", number | null]> = [["poc", lv.poc], ["vah", lv.vah], ["val", lv.val]];
  for (const [kind, price] of items) {
    if (!enabled[kind] || price === null) continue;
    const y = view.yOfPrice(price + step / 2);
    if (!(y >= areaTop && y <= areaBottom)) continue;
    const color = kind === "poc" ? tpoPalette.ofpPoc : tpoPalette.ofpVa;
    const label = `${orderFlowLevelText(kind)}${suffix}`;
    // textBaseline "bottom": the label occupies [labelY - H, labelY], clear of a TPO label
    // centred on the same line.
    let labelY = y - 5;
    while (usedLabelYs.some((used) => Math.abs(used - labelY) < ORDER_FLOW_LEVEL_LABEL_H)) {
      labelY -= ORDER_FLOW_LEVEL_LABEL_H;
    }
    usedLabelYs.push(labelY);
    ctx.save();
    ctx.strokeStyle = color;
    ctx.globalAlpha = kind === "poc" ? 0.95 : 0.85;
    ctx.lineWidth = 1;
    ctx.setLineDash(kind === "poc" ? [] : [6, 2]);
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
    ctx.font = "9px ui-monospace, Menlo, monospace";
    ctx.textBaseline = "bottom";
    ctx.textAlign = "left";
    ctx.fillStyle = color;
    ctx.fillText(label, labelX, labelY, labelMaxWidth);
    ctx.restore();
    out.push({
      kind,
      price,
      label,
      color,
      left,
      right,
      y,
      labelX,
      labelY,
      labelMaxWidth,
      missingData: lv.missingData,
      estimated: lv.estimated,
    });
  }
}

function findVisibleOrderFlowLevelBounds(
  levels: readonly { priceBin: number }[],
  minPrice: number,
  maxPrice: number,
): [number, number] {
  let lo = 0;
  let hi = levels.length;
  while (lo < hi) {
    const mid = lo + ((hi - lo) >>> 1);
    if (levels[mid].priceBin < minPrice) lo = mid + 1;
    else hi = mid;
  }
  const start = lo;
  lo = start;
  hi = levels.length;
  while (lo < hi) {
    const mid = lo + ((hi - lo) >>> 1);
    if (levels[mid].priceBin <= maxPrice) lo = mid + 1;
    else hi = mid;
  }
  return [start, lo - 1];
}

function drawSideProfileLeader(
  ctx: CanvasRenderingContext2D,
  view: View,
  centerPrice: number,
  label: string,
  color: string,
  left: number,
  right: number,
  dashed: boolean,
): void {
  const y = view.yOfPrice(centerPrice);
  if (y < view.area.top || y > view.area.top + view.area.height) return;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.globalAlpha = dashed ? 0.65 : 0.9;
  ctx.setLineDash(dashed ? [3, 3] : []);
  ctx.beginPath();
  ctx.moveTo(left, y);
  ctx.lineTo(right, y);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
  ctx.font = "9px ui-monospace, Menlo, monospace";
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.fillStyle = color;
  ctx.fillText(label, left + 2, y - 6);
  ctx.restore();
}

/** Level leader line (left→labelX) plus a text label, inside one TPO session. */
function drawTpoLeader(
  ctx: CanvasRenderingContext2D,
  view: View,
  centerPrice: number,
  label: string,
  color: string,
  left: number,
  labelX: number,
  dashed: boolean
): void {
  const y = view.yOfPrice(centerPrice);
  if (y < view.area.top || y > view.area.top + view.area.height) return;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.globalAlpha = dashed ? 0.7 : 0.9;
  ctx.setLineDash(dashed ? [4, 3] : []);
  ctx.beginPath();
  ctx.moveTo(left, y);
  ctx.lineTo(labelX, y);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
  ctx.font = "9px ui-monospace, Menlo, monospace";
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.fillStyle = color;
  ctx.fillText(label, labelX + 3, y);
  ctx.restore();
}
