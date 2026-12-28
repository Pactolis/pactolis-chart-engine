import { tOr } from "../../../core/chartLocaleFallbacks.js";
import type { View } from "../../../core/engine/view.js";
import type { FootprintSeries } from "../../../core/model/footprint.js";
import { incrementPerformanceCounter } from "../../../core/performanceTelemetry.js";
import { tzDateTimeHud } from "../../../core/tzFormat.js";
import type { FootprintBar } from "../../../core/types.js";
import {
  indicatorBadgeBg,
  indicatorBadgeBorder,
  indicatorReadoutTextColor,
  uiColor,
} from "../../../core/ui/seriesPalette.js";
import { indicatorDataSource, type IndicatorDataSource } from "../indicatorDataSource.js";
import type {
  LiveTradeEvent,
  LiveTradeEventKind,
  LiveTradeEventScope,
  LiveTradeThresholdEvaluation,
  LiveTradeThresholdMode,
} from "../metricContracts.js";
import { compactNumber, compactUsd } from "../render/indicatorPaneUi.js";
import type {
  IndicatorDefinition,
  IndicatorDrawContext,
  IndicatorPreparedData,
  IndicatorReadout,
  IndicatorSettings,
} from "../types.js";
import { createIndicatorSeriesStateStore, registerIndicatorCleanup, runIndicatorCleanup } from "./stateRegistry.js";

export const MAX_LIVE_TRADE_EVENTS_PER_MARKET = 5_000;
export const MAX_LIVE_TRADE_MARKETS = 16;
export const MIN_BUBBLE_RADIUS_PX = 3;
export const MAX_BUBBLE_RADIUS_PX = 28;
export const DEFAULT_CLUSTER_CELL_PX = 8;
const RELATIVE_RECENT_WINDOW = 200;
const FIXED_REF_NOTIONAL_USD = 1_000_000;

export type LiveTradeBubblesKindsSetting = "both" | "trades" | "liquidations";
export type LiveTradeBubblesScaleMode = "relative" | "fixed";

export interface LiveTradeBubblesSettings extends IndicatorSettings {
  kinds: LiveTradeBubblesKindsSetting;
  scope: LiveTradeEventScope;
  thresholdMode?: LiveTradeThresholdMode;
  minTradeNotionalUsd: number;
  minLiquidationNotionalUsd: number;
  sizeScale: number;
  scaleMode: LiveTradeBubblesScaleMode;
  opacity: number;
  showLabels: boolean;
  showPlotLabel: boolean;
}

export interface ProjectedBubbleInput {
  event: LiveTradeEvent;
  x: number;
  y: number;
}

export interface ClusteredBubble {
  kind: LiveTradeEventKind;
  side: LiveTradeEvent["side"];
  venue: string;
  x: number;
  y: number;
  time: number;
  price: number;
  qty: number;
  notionalUsd: number;
  count: number;
  sampled: boolean;
  thresholdMode?: LiveTradeThresholdMode;
  appliedThresholdUsd?: number;
  appliedMultiplier?: number;
}

export interface RenderedBubble extends ClusteredBubble {
  radius: number;
  color: string;
}

interface SharedStreamSubscription {
  streamKey: string;
  source: IndicatorDataSource;
  consumers: Map<string, () => void>;
  unsubscribe: () => void;
}

interface ActiveSubscription {
  streamKey: string;
  source: IndicatorDataSource;
}

interface LiveTradeBuffer {
  events: LiveTradeEvent[];
  seenKeys: Set<string>;
  ringKeys: string[];
  revision: number;
}

type LiveTradeBubblesPreparedMeta = Record<string, unknown> & {
  market: string;
  scope: LiveTradeEventScope;
  kinds: LiveTradeEventKind[];
  bubbles: RenderedBubble[];
  hovered: RenderedBubble | null;
  totalEvents: number;
};

type LiveTradeBubblesPreparedData = IndicatorPreparedData<never, LiveTradeBubblesPreparedMeta> & {
  meta: LiveTradeBubblesPreparedMeta;
};

interface LiveTradeStage1Cache {
  readonly market: string;
  readonly scope: LiveTradeEventScope;
  readonly kindsSetting: LiveTradeBubblesKindsSetting;
  readonly thresholdMode: LiveTradeThresholdMode;
  readonly minTradeNotionalUsd: number;
  readonly minLiquidationNotionalUsd: number;
  readonly asOfTime: number | undefined;
  readonly sourceRef: IndicatorDataSource;
  readonly evaluateFnRef: IndicatorDataSource["evaluateLiveTradeThresholds"];
  readonly bufferRef: LiveTradeBuffer | null;
  readonly bufferRevision: number;
  readonly clearEpoch: number;
  readonly kinds: LiveTradeEventKind[];
  readonly filteredEvents: LiveTradeEvent[];
  readonly recentMaxNotionalUsd: number;
  readonly totalEvents: number;
}

interface LiveTradeStage2Cache {
  readonly stage1Ref: LiveTradeStage1Cache;
  readonly seriesRef: FootprintSeries;
  readonly seriesStructureRevision: number;
  readonly seriesResetEpoch: number;
  readonly seriesLength: number;
  readonly firstBarStartTime: number;
  readonly lastBarStartTime: number;
  readonly tradeBarTypeKey: string;
  readonly intervalMs: number;
  readonly viewRef: View;
  readonly xOfIndexRef: View["xOfIndex"];
  readonly yOfPriceRef: View["yOfPrice"];
  readonly offsetX: number;
  readonly colWidth: number;
  readonly priceTop: number;
  readonly pricePerPx: number;
  readonly viewScaleMode: unknown;
  readonly areaLeft: number;
  readonly areaTop: number;
  readonly areaWidth: number;
  readonly areaHeight: number;
  readonly scaleMode: LiveTradeBubblesScaleMode;
  readonly sizeScale: number;
  readonly bubbles: RenderedBubble[];
  readonly noHoverPrepared: LiveTradeBubblesPreparedData;
}

interface LiveTradeBubblesInstanceCache {
  stage1: LiveTradeStage1Cache | null;
  stage2: LiveTradeStage2Cache | null;
}

const marketBuffers = new Map<string, LiveTradeBuffer>();
const sharedSubscriptions = new Map<string, SharedStreamSubscription>();
const activeSubscriptions = new Map<string, ActiveSubscription>();
const liveTradeBubblesCaches = createIndicatorSeriesStateStore<LiveTradeBubblesInstanceCache>();
const EMPTY_LIVE_TRADE_EVENTS: readonly LiveTradeEvent[] = [];
let liveTradeBufferRevisionSeq = 0;
let liveTradeBufferClearEpoch = 0;

function normalizeMarketKey(market: string | undefined): string {
  return (market ?? "").trim().toUpperCase();
}

function bufferKeyFor(market: string, scope: LiveTradeEventScope): string {
  return `${normalizeMarketKey(market)}|${normalizeScope(scope)}`;
}

function liveTradeEventDedupKey(event: LiveTradeEvent): string {
  const kind = event.kind === "liquidation" ? "liquidation" : "trade";
  const venue = typeof event.venue === "string" ? event.venue.trim().toLowerCase() : "";
  const id = typeof event.id === "string" ? event.id.trim() : "";
  if (id.length > 0) {
    return `${kind}|${venue}|${id}`;
  }
  return `${kind}|${venue}|${event.time}|${event.price}|${event.qty}|${event.side}`;
}

export function pushLiveTradeEvents(
  market: string,
  events: readonly LiveTradeEvent[],
  scope: LiveTradeEventScope = "base",
): void {
  if (!events.length) return;
  const normalizedMarket = normalizeMarketKey(market);
  if (!normalizedMarket) return;
  const key = bufferKeyFor(normalizedMarket, scope);
  let buffer = marketBuffers.get(key);
  if (buffer) {
    // Refresh LRU order on write so active buffers stay cached.
    marketBuffers.delete(key);
    marketBuffers.set(key, buffer);
  } else {
    buffer = { events: [], seenKeys: new Set(), ringKeys: [], revision: 0 };
    marketBuffers.set(key, buffer);
    while (marketBuffers.size > MAX_LIVE_TRADE_MARKETS) {
      const oldestKey = marketBuffers.keys().next().value;
      if (oldestKey === undefined) break;
      marketBuffers.delete(oldestKey);
    }
  }
  let mutated = false;
  for (const event of events) {
    if (!event || !Number.isFinite(event.time) || !Number.isFinite(event.price) || !Number.isFinite(event.notionalUsd)) {
      continue;
    }
    const dedupKey = liveTradeEventDedupKey(event);
    if (buffer.seenKeys.has(dedupKey)) {
      continue;
    }
    buffer.seenKeys.add(dedupKey);
    buffer.events.push(event);
    buffer.ringKeys.push(dedupKey);
    mutated = true;
  }
  if (buffer.events.length > MAX_LIVE_TRADE_EVENTS_PER_MARKET) {
    const overflow = buffer.events.length - MAX_LIVE_TRADE_EVENTS_PER_MARKET;
    buffer.events.splice(0, overflow);
    const evictedKeys = buffer.ringKeys.splice(0, overflow);
    for (const oldKey of evictedKeys) {
      buffer.seenKeys.delete(oldKey);
    }
    mutated = true;
  }
  if (mutated) {
    buffer.revision = ++liveTradeBufferRevisionSeq;
  }
}

export function getLiveTradeBufferRevision(
  market: string,
  scope: LiveTradeEventScope = "base",
): number {
  const normalizedMarket = normalizeMarketKey(market);
  if (!normalizedMarket) return 0;
  const buffer = marketBuffers.get(bufferKeyFor(normalizedMarket, scope));
  return buffer?.revision ?? 0;
}

export function getLiveTradeEvents(
  market: string,
  scope: LiveTradeEventScope = "base",
): readonly LiveTradeEvent[] {
  const normalizedMarket = normalizeMarketKey(market);
  if (!normalizedMarket) return EMPTY_LIVE_TRADE_EVENTS;
  const key = bufferKeyFor(normalizedMarket, scope);
  const buffer = marketBuffers.get(key);
  if (!buffer || buffer.events.length === 0) return EMPTY_LIVE_TRADE_EVENTS;
  // Refresh LRU order on read so actively queried buffers stay cached.
  marketBuffers.delete(key);
  marketBuffers.set(key, buffer);
  return buffer.events;
}

export function clearLiveTradeEvents(market?: string, scope?: LiveTradeEventScope): void {
  if (market === undefined) {
    for (const buffer of marketBuffers.values()) {
      buffer.events.length = 0;
      buffer.seenKeys.clear();
      buffer.ringKeys.length = 0;
      buffer.revision = ++liveTradeBufferRevisionSeq;
    }
    liveTradeBufferClearEpoch++;
    marketBuffers.clear();
    return;
  }
  const normalizedMarket = normalizeMarketKey(market);
  if (!normalizedMarket) return;
  const scopes: readonly LiveTradeEventScope[] = scope !== undefined ? [scope] : ["base", "market"];
  for (const targetScope of scopes) {
    const buffer = marketBuffers.get(bufferKeyFor(normalizedMarket, targetScope));
    if (!buffer) continue;
    buffer.events.length = 0;
    buffer.seenKeys.clear();
    buffer.ringKeys.length = 0;
    buffer.revision = ++liveTradeBufferRevisionSeq;
  }
}

export function resolveLiveTradeKinds(setting: LiveTradeBubblesKindsSetting | unknown): LiveTradeEventKind[] {
  if (setting === "trades") return ["trade"];
  if (setting === "liquidations") return ["liquidation"];
  return ["trade", "liquidation"];
}

function normalizeScope(scope: unknown): LiveTradeEventScope {
  return scope === "market" ? "market" : "base";
}

function normalizeScaleMode(mode: unknown): LiveTradeBubblesScaleMode {
  return mode === "fixed" ? "fixed" : "relative";
}

function normalizeThresholdMode(mode: unknown): LiveTradeThresholdMode {
  return mode === "auto" ? "auto" : "fixed";
}

function finiteNonNegative(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function filterLiveTradeEvents(
  events: readonly LiveTradeEvent[],
  settings: Pick<LiveTradeBubblesSettings, "kinds" | "minTradeNotionalUsd" | "minLiquidationNotionalUsd"> & {
    thresholdMode?: LiveTradeThresholdMode;
  },
  evaluations?: readonly LiveTradeThresholdEvaluation[] | null,
): LiveTradeEvent[] {
  const allowTrade = settings.kinds !== "liquidations";
  const allowLiq = settings.kinds !== "trades";
  const minTrade = finiteNonNegative(settings.minTradeNotionalUsd, 0);
  const minLiq = finiteNonNegative(settings.minLiquidationNotionalUsd, 0);
  const mode = normalizeThresholdMode(settings.thresholdMode);
  const hasEvaluations = mode === "auto" && Array.isArray(evaluations) && evaluations.length === events.length;

  const out: LiveTradeEvent[] = [];
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (event.kind === "trade") {
      if (!allowTrade) continue;
      if (hasEvaluations) {
        const evaluation = evaluations[i];
        if (evaluation) {
          if (evaluation.pass) {
            out.push({
              ...event,
              thresholdMode: evaluation.mode,
              appliedThresholdUsd: evaluation.thresholdUsd,
              appliedMultiplier: evaluation.multiplier,
            });
          }
          continue;
        }
      }
      if (event.notionalUsd >= minTrade) out.push(event);
    } else if (event.kind === "liquidation") {
      if (allowLiq && event.notionalUsd >= minLiq) out.push(event);
    }
  }
  return out;
}

/**
 * Maps an event timestamp to an X pixel coordinate proportionally inside its
 * enclosing candle bar. Returns `null` when the event falls outside the bar series.
 */
export function eventXInBars(
  time: number,
  bars: readonly FootprintBar[],
  intervalMs: number,
  xOfIndex: (idx: number) => number,
): number | null {
  if (!bars.length || !(intervalMs > 0) || !Number.isFinite(time)) return null;
  if (time < bars[0].startTime) return null;

  let lo = 0;
  let hi = bars.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid].startTime <= time) lo = mid + 1;
    else hi = mid - 1;
  }
  const index = hi;
  if (index < 0) return null;

  const bar = bars[index];
  const elapsed = time - bar.startTime;
  if (elapsed < 0) return null;
  const nextBar = index + 1 < bars.length ? bars[index + 1] : null;
  if (nextBar) {
    const actualSpan = nextBar.startTime - bar.startTime;
    const barDuration = actualSpan > 0 ? actualSpan : intervalMs;
    if (elapsed >= barDuration) return null;
    return xOfIndex(index + elapsed / barDuration);
  }
  if (elapsed >= intervalMs) {
    // Allow slight live tail lead on the newest bar before the next bar opens.
    if (elapsed <= intervalMs * 1.5) {
      return xOfIndex(index + clamp(elapsed / intervalMs, 0, 1));
    }
    return null;
  }
  return xOfIndex(index + elapsed / intervalMs);
}

export function computeBubbleRadius(
  notionalUsd: number,
  opts: { scaleMode: LiveTradeBubblesScaleMode; sizeScale: number; refMaxNotionalUsd: number },
): number {
  const safeNotional = Math.max(0, Number.isFinite(notionalUsd) ? notionalUsd : 0);
  const scale = clamp(Number.isFinite(opts.sizeScale) ? opts.sizeScale : 1, 0.2, 4);
  const ref = opts.scaleMode === "fixed"
    ? FIXED_REF_NOTIONAL_USD
    : Math.max(1, Number.isFinite(opts.refMaxNotionalUsd) ? opts.refMaxNotionalUsd : 1);
  const norm = Math.sqrt(safeNotional / ref);
  const raw = MIN_BUBBLE_RADIUS_PX + norm * (MAX_BUBBLE_RADIUS_PX - MIN_BUBBLE_RADIUS_PX) * scale;
  return clamp(raw, MIN_BUBBLE_RADIUS_PX, MAX_BUBBLE_RADIUS_PX);
}

export function clusterProjectedBubbles(
  items: readonly ProjectedBubbleInput[],
  cellSizePx = DEFAULT_CLUSTER_CELL_PX,
): ClusteredBubble[] {
  if (!items.length) return [];
  const cell = Math.max(1, cellSizePx);
  const buckets = new Map<string, ClusteredBubble>();

  for (const item of items) {
    const { event, x, y } = item;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const cx = Math.floor(x / cell);
    const cy = Math.floor(y / cell);
    const key = `${cx}:${cy}:${event.kind}:${event.side}`;
    const weight = Math.max(0, event.notionalUsd);
    const existing = buckets.get(key);
    if (!existing) {
      const created: ClusteredBubble = {
        kind: event.kind,
        side: event.side,
        venue: event.venue,
        x,
        y,
        time: event.time,
        price: event.price,
        qty: event.qty,
        notionalUsd: event.notionalUsd,
        count: 1,
        sampled: event.sampled === true,
      };
      if (event.thresholdMode !== undefined) created.thresholdMode = event.thresholdMode;
      if (event.appliedThresholdUsd !== undefined) created.appliedThresholdUsd = event.appliedThresholdUsd;
      if (event.appliedMultiplier !== undefined) created.appliedMultiplier = event.appliedMultiplier;
      buckets.set(key, created);
      continue;
    }
    const prevWeight = Math.max(0, existing.notionalUsd);
    const totalWeight = prevWeight + weight;
    if (totalWeight > 0) {
      existing.x = (existing.x * prevWeight + x * weight) / totalWeight;
      existing.y = (existing.y * prevWeight + y * weight) / totalWeight;
      existing.price = (existing.price * prevWeight + event.price * weight) / totalWeight;
    }
    existing.qty += event.qty;
    existing.notionalUsd += event.notionalUsd;
    existing.count += 1;
    const isNewer = event.time >= existing.time;
    if (event.time > existing.time) existing.time = event.time;
    if (event.appliedThresholdUsd !== undefined && (isNewer || existing.appliedThresholdUsd === undefined)) {
      existing.appliedThresholdUsd = event.appliedThresholdUsd;
      if (event.appliedMultiplier !== undefined) existing.appliedMultiplier = event.appliedMultiplier;
      if (event.thresholdMode !== undefined) existing.thresholdMode = event.thresholdMode;
    } else {
      if (event.appliedMultiplier !== undefined && existing.appliedMultiplier === undefined) {
        existing.appliedMultiplier = event.appliedMultiplier;
      }
      if (event.thresholdMode !== undefined && existing.thresholdMode === undefined) {
        existing.thresholdMode = event.thresholdMode;
      }
    }
    if (event.sampled === true) existing.sampled = true;
    if (existing.venue !== event.venue && !existing.venue.includes(event.venue)) {
      existing.venue = `${existing.venue}+`;
    }
  }

  return Array.from(buckets.values());
}

export function bubbleColorFor(kind: LiveTradeEventKind, side: LiveTradeEvent["side"]): string {
  if (kind === "liquidation") {
    return side === "short" || side === "buy" ? uiColor.special : uiColor.warn;
  }
  return side === "buy" || side === "long" ? uiColor.buy : uiColor.sell;
}

export function hitTestBubble(
  bubbles: readonly RenderedBubble[],
  x: number,
  y: number,
): RenderedBubble | null {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  let best: RenderedBubble | null = null;
  let bestDistSq = Infinity;
  for (const bubble of bubbles) {
    const dx = bubble.x - x;
    const dy = bubble.y - y;
    const hitRadius = Math.max(bubble.radius + 4, 10);
    const distSq = dx * dx + dy * dy;
    if (distSq <= hitRadius * hitRadius && distSq < bestDistSq) {
      best = bubble;
      bestDistSq = distSq;
    }
  }
  return best;
}

function formatEventTime(ms: number): string {
  try {
    return tzDateTimeHud(ms, 60_000);
  } catch {
    return new Date(ms).toISOString().slice(11, 19);
  }
}

function safeTranslate(key: string, fallback: string): string {
  try {
    return tOr(key);
  } catch {
    return fallback;
  }
}

function formatMultiplier(multiplier: number): string {
  return `${multiplier.toFixed(2).replace(/\.?0+$/, "")}×`;
}

export function buildBubbleReadout(bubble: RenderedBubble): IndicatorReadout {
  const kindLabel = bubble.kind === "liquidation"
    ? safeTranslate("indicator.liveTradeBubbles.liquidation", "Liquidation")
    : safeTranslate("indicator.liveTradeBubbles.trade", "Trade");
  const sampledNote = bubble.sampled
    ? ` (${safeTranslate("indicator.liveTradeBubbles.sampled", "sampled")})`
    : "";
  const countNote = bubble.count > 1 ? ` ×${bubble.count}` : "";

  const items: IndicatorReadout["items"] = [
    { label: "Side", value: bubble.side.toUpperCase(), color: bubble.color },
    { label: "Notional", value: compactUsd(bubble.notionalUsd), color: bubble.color },
    { label: "Qty", value: compactNumber(bubble.qty) },
    { label: "Price", value: bubble.price.toFixed(2) },
  ];

  if (
    bubble.appliedThresholdUsd !== undefined
    && Number.isFinite(bubble.appliedThresholdUsd)
    && bubble.appliedThresholdUsd > 0
  ) {
    const hasMultiplier = bubble.appliedMultiplier !== undefined
      && Number.isFinite(bubble.appliedMultiplier)
      && bubble.appliedMultiplier > 0;
    const modeLabel = bubble.thresholdMode === "auto"
      ? safeTranslate("indicator.liveTradeBubbles.thresholdMode.auto", "Auto").toLowerCase()
      : "";
    const detailParts: string[] = [];
    if (hasMultiplier) {
      detailParts.push(formatMultiplier(bubble.appliedMultiplier!));
    }
    if (modeLabel) {
      detailParts.push(modeLabel);
    }
    const detailSuffix = detailParts.length > 0 ? ` (${detailParts.join(" ")})` : "";
    items.push({
      label: safeTranslate("indicator.liveTradeBubbles.threshold", "Threshold"),
      value: `${compactUsd(bubble.appliedThresholdUsd)}${detailSuffix}`,
    });
  }

  return {
    title: `${bubble.venue} · ${kindLabel}${sampledNote}${countNote}`,
    time: formatEventTime(bubble.time),
    items,
  };
}

function unsubscribeInstance(id: string): void {
  const active = activeSubscriptions.get(id);
  if (!active) return;
  activeSubscriptions.delete(id);
  const shared = sharedSubscriptions.get(active.streamKey);
  if (!shared || shared.source !== active.source) return;
  shared.consumers.delete(id);
  if (shared.consumers.size > 0) return;
  sharedSubscriptions.delete(active.streamKey);
  try {
    shared.unsubscribe();
  } catch {
    // Host transport may already be disposed.
  }
}

function ensureSubscription(
  ctx: IndicatorDrawContext<LiveTradeBubblesSettings>,
  market: string,
  kinds: LiveTradeEventKind[],
  scope: LiveTradeEventScope,
): IndicatorDataSource | null {
  let source: ReturnType<typeof indicatorDataSource>;
  try {
    source = indicatorDataSource();
  } catch {
    return null;
  }
  if (typeof source.subscribeLiveTradeEvents !== "function") {
    return null;
  }

  const normalizedScope = normalizeScope(scope);
  const sortedKindsKey = [...kinds].sort().join(",");
  const streamKey = `${normalizeMarketKey(market)}|${sortedKindsKey}|${normalizedScope}`;
  const current = activeSubscriptions.get(ctx.instance.id);
  if (current?.streamKey === streamKey && current.source === source) {
    const existingShared = sharedSubscriptions.get(streamKey);
    if (existingShared && existingShared.source === source) {
      existingShared.consumers.set(ctx.instance.id, ctx.requestRefresh);
      return source;
    }
  }

  runIndicatorCleanup(ctx.instance.id);
  unsubscribeInstance(ctx.instance.id);

  let shared = sharedSubscriptions.get(streamKey);
  if (shared && shared.source !== source) {
    sharedSubscriptions.delete(streamKey);
    try {
      shared.unsubscribe();
    } catch {
      // Previous host/test data source replaced cleanly.
    }
    shared = undefined;
  }

  if (!shared) {
    const consumers = new Map<string, () => void>();
    const entry: SharedStreamSubscription = {
      streamKey,
      source,
      consumers,
      unsubscribe: () => {},
    };
    consumers.set(ctx.instance.id, ctx.requestRefresh);
    entry.unsubscribe = source.subscribeLiveTradeEvents({
      market,
      kinds: [...kinds],
      scope: normalizedScope,
      onEvents: (events) => {
        pushLiveTradeEvents(market, events, normalizedScope);
        for (const refresh of [...entry.consumers.values()]) {
          refresh();
        }
      },
    });
    sharedSubscriptions.set(streamKey, entry);
  } else {
    shared.consumers.set(ctx.instance.id, ctx.requestRefresh);
  }

  activeSubscriptions.set(ctx.instance.id, { streamKey, source });
  registerIndicatorCleanup(ctx.instance.id, () => unsubscribeInstance(ctx.instance.id));
  return source;
}

function prepareLiveTradeBubbles(ctx: IndicatorDrawContext<LiveTradeBubblesSettings>): LiveTradeBubblesPreparedData {
  const instanceId = ctx.instance.id || "__default__";
  const market = ctx.chart?.market ?? "";
  const kinds = resolveLiveTradeKinds(ctx.settings.kinds);
  const scope = normalizeScope(ctx.settings.scope);

  if (!ctx.instance.visible || ctx.chart?.asOfTime !== undefined || !market) {
    liveTradeBubblesCaches.delete(ctx.series, instanceId);
    runIndicatorCleanup(ctx.instance.id);
    return {
      status: ctx.instance.visible ? "no-data" : "hidden",
      points: [],
      meta: { market, scope, kinds, bubbles: [], hovered: null, totalEvents: 0 },
    };
  }

  const source = ensureSubscription(ctx, market, kinds, scope);
  if (!source) {
    liveTradeBubblesCaches.delete(ctx.series, instanceId);
    return {
      status: "unsupported",
      points: [],
      message: safeTranslate("indicator.liveTradeBubbles.unsupported", "Live trade/liquidation stream is not configured"),
      meta: { market, scope, kinds, bubbles: [], hovered: null, totalEvents: 0 },
    };
  }

  const normalizedMarket = normalizeMarketKey(market);
  const bufferKey = normalizedMarket ? bufferKeyFor(normalizedMarket, scope) : "";
  const buffer = bufferKey ? (marketBuffers.get(bufferKey) ?? null) : null;
  if (buffer && buffer.events.length > 0) {
    // Refresh LRU order on read so actively queried buffers stay cached.
    marketBuffers.delete(bufferKey);
    marketBuffers.set(bufferKey, buffer);
  }
  const bufferRevision = buffer?.revision ?? 0;

  const kindsSetting: LiveTradeBubblesKindsSetting = ctx.settings.kinds === "trades"
    ? "trades"
    : ctx.settings.kinds === "liquidations"
      ? "liquidations"
      : "both";
  const thresholdMode = normalizeThresholdMode(ctx.settings.thresholdMode);
  const minTradeNotionalUsd = finiteNonNegative(ctx.settings.minTradeNotionalUsd, 50_000);
  const minLiquidationNotionalUsd = finiteNonNegative(ctx.settings.minLiquidationNotionalUsd, 25_000);
  const asOfTime = ctx.chart?.asOfTime;
  const evaluateFnRef = source.evaluateLiveTradeThresholds;

  let instanceCache = liveTradeBubblesCaches.get(ctx.series, instanceId);
  let stage1 = instanceCache?.stage1 ?? null;
  if (
    stage1
    && stage1.market === market
    && stage1.scope === scope
    && stage1.kindsSetting === kindsSetting
    && stage1.thresholdMode === thresholdMode
    && stage1.minTradeNotionalUsd === minTradeNotionalUsd
    && stage1.minLiquidationNotionalUsd === minLiquidationNotionalUsd
    && stage1.asOfTime === asOfTime
    && stage1.sourceRef === source
    && stage1.evaluateFnRef === evaluateFnRef
    && stage1.bufferRef === buffer
    && stage1.bufferRevision === bufferRevision
    && stage1.clearEpoch === liveTradeBufferClearEpoch
  ) {
    incrementPerformanceCounter("liveTradeBubbles.stage1.hit");
  } else {
    incrementPerformanceCounter("liveTradeBubbles.stage1.miss");
    const rawEvents = buffer && buffer.events.length > 0 ? buffer.events : EMPTY_LIVE_TRADE_EVENTS;
    let evaluations: readonly LiveTradeThresholdEvaluation[] | null = null;
    if (thresholdMode === "auto" && rawEvents.length > 0 && kinds.includes("trade") && typeof evaluateFnRef === "function") {
      try {
        evaluations = evaluateFnRef.call(source, {
          market,
          scope,
          mode: thresholdMode,
          fixedMinNotionalUsd: minTradeNotionalUsd,
          events: rawEvents,
        });
      } catch {
        evaluations = null;
      }
    }
    const filteredEvents = filterLiveTradeEvents(
      rawEvents,
      {
        kinds: kindsSetting,
        thresholdMode,
        minTradeNotionalUsd,
        minLiquidationNotionalUsd,
      },
      evaluations,
    );
    let recentMaxNotionalUsd = 1;
    const recentStart = Math.max(0, filteredEvents.length - RELATIVE_RECENT_WINDOW);
    for (let i = recentStart; i < filteredEvents.length; i++) {
      const notional = filteredEvents[i].notionalUsd;
      if (notional > recentMaxNotionalUsd) recentMaxNotionalUsd = notional;
    }

    stage1 = {
      market,
      scope,
      kindsSetting,
      thresholdMode,
      minTradeNotionalUsd,
      minLiquidationNotionalUsd,
      asOfTime,
      sourceRef: source,
      evaluateFnRef,
      bufferRef: buffer,
      bufferRevision,
      clearEpoch: liveTradeBufferClearEpoch,
      kinds,
      filteredEvents,
      recentMaxNotionalUsd,
      totalEvents: rawEvents.length,
    };
    if (!instanceCache) {
      instanceCache = { stage1, stage2: null };
      liveTradeBubblesCaches.set(ctx.series, instanceId, instanceCache);
    } else {
      instanceCache.stage1 = stage1;
      instanceCache.stage2 = null;
    }
  }

  const intervalMs = ctx.chart?.intervalMs ?? ctx.series.config.intervalMs;
  const view = ctx.view;
  const area = view.area;
  const viewScaleMode = (view as { priceScaleMode?: unknown; scaleMode?: unknown }).priceScaleMode
    ?? (view as { scaleMode?: unknown }).scaleMode;
  const scaleMode = normalizeScaleMode(ctx.settings.scaleMode);
  const sizeScale = clamp(Number(ctx.settings.sizeScale) || 1, 0.2, 4);

  const seriesLen = ctx.series.length;
  const firstBarStartTime = seriesLen > 0 ? (ctx.series.at(0)?.startTime ?? Number.NaN) : Number.NaN;
  const lastBarStartTime = seriesLen > 0 ? (ctx.series.at(seriesLen - 1)?.startTime ?? Number.NaN) : Number.NaN;
  const tb = ctx.series.tradeBarType;
  const tradeBarTypeKey = tb ? (tb.kind === "tick" ? `tick:${tb.count}` : `${tb.kind}:${tb.amount}`) : "";

  let stage2 = instanceCache!.stage2;
  if (
    stage2
    && stage2.stage1Ref === stage1
    && stage2.seriesRef === ctx.series
    && stage2.seriesStructureRevision === ctx.series.structureRevision
    && stage2.seriesResetEpoch === ctx.series.resetEpoch
    && stage2.seriesLength === seriesLen
    && Object.is(stage2.firstBarStartTime, firstBarStartTime)
    && Object.is(stage2.lastBarStartTime, lastBarStartTime)
    && stage2.tradeBarTypeKey === tradeBarTypeKey
    && stage2.intervalMs === intervalMs
    && stage2.viewRef === view
    && stage2.xOfIndexRef === view.xOfIndex
    && stage2.yOfPriceRef === view.yOfPrice
    && Object.is(stage2.offsetX, view.offsetX)
    && Object.is(stage2.colWidth, view.colWidth)
    && Object.is(stage2.priceTop, view.priceTop)
    && Object.is(stage2.pricePerPx, view.pricePerPx)
    && Object.is(stage2.viewScaleMode, viewScaleMode)
    && Object.is(stage2.areaLeft, area.left)
    && Object.is(stage2.areaTop, area.top)
    && Object.is(stage2.areaWidth, area.width)
    && Object.is(stage2.areaHeight, area.height)
    && stage2.scaleMode === scaleMode
    && stage2.sizeScale === sizeScale
  ) {
    incrementPerformanceCounter("liveTradeBubbles.stage2.hit");
  } else {
    incrementPerformanceCounter("liveTradeBubbles.stage2.miss");
    const bars = ctx.series.listReadonly();
    const projected: ProjectedBubbleInput[] = [];
    const xOfIdx = (idx: number) => view.xOfIndex(idx);

    for (const event of stage1.filteredEvents) {
      const x = eventXInBars(event.time, bars, intervalMs, xOfIdx);
      if (x === null || x < area.left - MAX_BUBBLE_RADIUS_PX || x > area.left + area.width + MAX_BUBBLE_RADIUS_PX) {
        continue;
      }
      const y = view.yOfPrice(event.price);
      if (!Number.isFinite(y) || y < area.top - MAX_BUBBLE_RADIUS_PX || y > area.top + area.height + MAX_BUBBLE_RADIUS_PX) {
        continue;
      }
      projected.push({ event, x, y });
    }

    const clustered = clusterProjectedBubbles(projected, DEFAULT_CLUSTER_CELL_PX);
    let refMaxNotionalUsd = stage1.recentMaxNotionalUsd;
    for (const b of clustered) {
      if (b.notionalUsd > refMaxNotionalUsd) refMaxNotionalUsd = b.notionalUsd;
    }

    const bubbles: RenderedBubble[] = clustered
      .map((cluster) => ({
        ...cluster,
        radius: computeBubbleRadius(cluster.notionalUsd, { scaleMode, sizeScale, refMaxNotionalUsd }),
        color: bubbleColorFor(cluster.kind, cluster.side),
      }))
      .sort((a, b) => b.radius - a.radius);

    const noHoverPrepared: LiveTradeBubblesPreparedData = {
      status: "ok",
      points: [],
      meta: {
        market,
        scope,
        kinds: stage1.kinds,
        bubbles,
        hovered: null,
        totalEvents: stage1.totalEvents,
      },
    };
    stage2 = {
      stage1Ref: stage1,
      seriesRef: ctx.series,
      seriesStructureRevision: ctx.series.structureRevision,
      seriesResetEpoch: ctx.series.resetEpoch,
      seriesLength: seriesLen,
      firstBarStartTime,
      lastBarStartTime,
      tradeBarTypeKey,
      intervalMs,
      viewRef: view,
      xOfIndexRef: view.xOfIndex,
      yOfPriceRef: view.yOfPrice,
      offsetX: view.offsetX,
      colWidth: view.colWidth,
      priceTop: view.priceTop,
      pricePerPx: view.pricePerPx,
      viewScaleMode,
      areaLeft: area.left,
      areaTop: area.top,
      areaWidth: area.width,
      areaHeight: area.height,
      scaleMode,
      sizeScale,
      bubbles,
      noHoverPrepared,
    };
    instanceCache!.stage2 = stage2;
  }

  if (!ctx.crosshair?.visible) {
    return stage2.noHoverPrepared;
  }

  const hovered = hitTestBubble(stage2.bubbles, ctx.crosshair.x, ctx.crosshair.y);
  if (!hovered) {
    return stage2.noHoverPrepared;
  }

  return {
    status: "ok",
    points: [],
    meta: {
      market,
      scope,
      kinds: stage1.kinds,
      bubbles: stage2.bubbles,
      hovered,
      totalEvents: stage1.totalEvents,
    },
  };
}

function drawTooltip(
  ctx: IndicatorDrawContext<LiveTradeBubblesSettings>,
  bubble: RenderedBubble,
): void {
  const readout = buildBubbleReadout(bubble);
  const lines = [
    `${readout.title ?? ""} · ${readout.time ?? ""}`,
    ...readout.items.map((item) => `${item.label}: ${item.value ?? ""}`),
  ];

  const canvas = ctx.ctx;
  const area = ctx.view.area;
  canvas.save();
  canvas.font = "11px ui-monospace, monospace";
  const padX = 8;
  const padY = 6;
  const lineH = 15;
  let maxW = 0;
  for (const line of lines) {
    const w = canvas.measureText(line).width;
    if (w > maxW) maxW = w;
  }
  const boxW = Math.ceil(maxW + padX * 2);
  const boxH = lines.length * lineH + padY * 2;
  const rawX = bubble.x + bubble.radius + 10;
  const rawY = bubble.y - boxH / 2;
  const boxX = clamp(rawX + boxW > area.left + area.width ? bubble.x - bubble.radius - 10 - boxW : rawX, area.left + 4, area.left + area.width - boxW - 4);
  const boxY = clamp(rawY, area.top + 4, area.top + area.height - boxH - 4);

  canvas.fillStyle = indicatorBadgeBg;
  canvas.strokeStyle = indicatorBadgeBorder;
  canvas.lineWidth = 1;
  if (typeof canvas.roundRect === "function") {
    canvas.beginPath();
    canvas.roundRect(boxX, boxY, boxW, boxH, 4);
    canvas.fill();
    canvas.stroke();
  } else {
    canvas.fillRect(boxX, boxY, boxW, boxH);
    canvas.strokeRect(boxX + 0.5, boxY + 0.5, boxW - 1, boxH - 1);
  }

  canvas.fillStyle = bubble.color;
  canvas.fillRect(boxX + 1, boxY + 4, 2, boxH - 8);

  canvas.fillStyle = indicatorReadoutTextColor;
  canvas.textAlign = "left";
  canvas.textBaseline = "middle";
  for (let i = 0; i < lines.length; i++) {
    canvas.fillText(lines[i], boxX + padX + 2, boxY + padY + lineH * i + lineH / 2);
  }
  canvas.restore();
}

function drawLiveTradeBubbles(
  ctx: IndicatorDrawContext<LiveTradeBubblesSettings>,
  prepared?: IndicatorPreparedData,
): void {
  const data = (prepared ?? prepareLiveTradeBubbles(ctx)) as LiveTradeBubblesPreparedData;
  if (data.status !== "ok" || !data.meta.bubbles.length) return;

  const canvas = ctx.ctx;
  const area = ctx.view.area;
  const opacity = clamp(Number(ctx.settings.opacity) || 0.78, 0.1, 1);
  const showLabels = ctx.settings.showLabels !== false;

  canvas.save();
  canvas.beginPath();
  canvas.rect(area.left, area.top, area.width, area.height);
  canvas.clip();

  canvas.font = "10px ui-monospace, monospace";
  canvas.textAlign = "center";
  canvas.textBaseline = "middle";

  for (const bubble of data.meta.bubbles) {
    canvas.beginPath();
    canvas.arc(bubble.x, bubble.y, bubble.radius, 0, Math.PI * 2);

    if (bubble.kind === "liquidation") {
      canvas.globalAlpha = clamp(opacity + 0.12, 0.1, 1);
      canvas.strokeStyle = bubble.color;
      canvas.lineWidth = Math.max(1.5, Math.min(3, bubble.radius * 0.22));
      canvas.stroke();
    } else {
      canvas.globalAlpha = opacity;
      canvas.fillStyle = bubble.color;
      canvas.fill();
      canvas.globalAlpha = clamp(opacity + 0.15, 0.1, 1);
      canvas.strokeStyle = bubble.color;
      canvas.lineWidth = 1;
      canvas.stroke();
    }

    if (showLabels && bubble.radius >= 10) {
      const label = compactUsd(bubble.notionalUsd);
      canvas.globalAlpha = 0.95;
      canvas.lineWidth = 2.5;
      canvas.strokeStyle = indicatorBadgeBg;
      canvas.strokeText(label, bubble.x, bubble.y);
      canvas.fillStyle = indicatorReadoutTextColor;
      canvas.fillText(label, bubble.x, bubble.y);
    }
  }

  if (data.meta.hovered) {
    canvas.globalAlpha = 1;
    drawTooltip(ctx, data.meta.hovered);
  }

  canvas.restore();
}

export const liveTradeBubblesIndicatorDefinition: IndicatorDefinition<LiveTradeBubblesSettings> = {
  type: "live-trade-bubbles",
  name: "Live Trade Bubbles",
  category: "flow",
  defaultPane: "overlay",
  canOverlay: true,
  paneHeight: 96,
  defaultPlacement: "price-overlay",
  supportedPlacements: ["price-overlay"],
  defaultSettings: () => ({
    kinds: "both",
    scope: "base",
    thresholdMode: "fixed",
    minTradeNotionalUsd: 50_000,
    minLiquidationNotionalUsd: 25_000,
    sizeScale: 1,
    scaleMode: "relative",
    opacity: 0.78,
    showLabels: true,
    showPlotLabel: true,
  }),
  settingsSchema: {
    sections: [{
      title: "Live Trade & Liquidation Bubbles",
      titleKey: "indicator.liveTradeBubbles.section.main",
      fields: [
        {
          kind: "select",
          key: "kinds",
          label: "Events",
          labelKey: "indicator.liveTradeBubbles.kinds",
          description: "Binance liquidations are 1/s sampled; Hyperliquid lacks a public liquidation stream.",
          descriptionKey: "indicator.liveTradeBubbles.kindsDescription",
          options: [
            { label: "Trades + Liquidations", value: "both", labelKey: "indicator.liveTradeBubbles.kinds.both" },
            { label: "Trades Only", value: "trades", labelKey: "indicator.liveTradeBubbles.kinds.trades" },
            { label: "Liquidations Only", value: "liquidations", labelKey: "indicator.liveTradeBubbles.kinds.liquidations" },
          ],
          requiresRecalc: true,
        },
        {
          kind: "select",
          key: "scope",
          label: "Scope",
          labelKey: "indicator.liveTradeBubbles.scope",
          options: [
            { label: "Base (All Venues)", value: "base", labelKey: "indicator.liveTradeBubbles.scope.base" },
            { label: "Chart Market", value: "market", labelKey: "indicator.liveTradeBubbles.scope.market" },
          ],
          requiresRecalc: true,
        },
        {
          kind: "select",
          key: "thresholdMode",
          label: "Threshold Mode",
          labelKey: "indicator.liveTradeBubbles.thresholdMode",
          options: [
            { label: "Fixed", value: "fixed", labelKey: "indicator.liveTradeBubbles.thresholdMode.fixed" },
            { label: "Auto", value: "auto", labelKey: "indicator.liveTradeBubbles.thresholdMode.auto" },
          ],
          requiresRecalc: true,
        },
        {
          kind: "number",
          key: "minTradeNotionalUsd",
          label: "Min Trade ($)",
          labelKey: "indicator.liveTradeBubbles.minTradeNotionalUsd",
          min: 0,
          step: 1000,
        },
        {
          kind: "number",
          key: "minLiquidationNotionalUsd",
          label: "Min Liquidation ($)",
          labelKey: "indicator.liveTradeBubbles.minLiquidationNotionalUsd",
          min: 0,
          step: 1000,
        },
        {
          kind: "select",
          key: "scaleMode",
          label: "Size Scale Mode",
          labelKey: "indicator.liveTradeBubbles.scaleMode",
          options: [
            { label: "Relative (Recent)", value: "relative", labelKey: "indicator.liveTradeBubbles.scaleMode.relative" },
            { label: "Fixed ($1M)", value: "fixed", labelKey: "indicator.liveTradeBubbles.scaleMode.fixed" },
          ],
        },
        {
          kind: "number",
          key: "sizeScale",
          label: "Size Multiplier",
          labelKey: "indicator.liveTradeBubbles.sizeScale",
          min: 0.4,
          max: 2.5,
          step: 0.1,
        },
        {
          kind: "number",
          key: "opacity",
          label: "Opacity",
          labelKey: "indicator.liveTradeBubbles.opacity",
          min: 0.1,
          max: 1,
          step: 0.01,
        },
        {
          kind: "boolean",
          key: "showLabels",
          label: "Show Notional Labels",
          labelKey: "indicator.liveTradeBubbles.showLabels",
        },
        {
          kind: "boolean",
          key: "showPlotLabel",
          label: "Show Header Label",
          labelKey: "indicator.common.showPlotLabel",
        },
      ],
    }],
  },
  getHeaderLabel(ctx) {
    if (ctx.settings.showPlotLabel === false) return "";
    const scope = normalizeScope(ctx.settings.scope);
    const kinds = ctx.settings.kinds === "trades" ? "trades" : ctx.settings.kinds === "liquidations" ? "liqs" : "all";
    return `Live Bubbles · ${kinds} · ${scope}`;
  },
  prepareData: prepareLiveTradeBubbles,
  getReadout(_ctx, prepared) {
    const data = prepared as LiveTradeBubblesPreparedData | undefined;
    const target = data?.meta?.hovered ?? data?.meta?.bubbles?.[0] ?? null;
    return target ? buildBubbleReadout(target) : null;
  },
  drawPriceOverlay: drawLiveTradeBubbles,
};
