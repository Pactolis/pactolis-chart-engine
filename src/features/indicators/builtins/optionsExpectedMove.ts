import { DAY_MS, MONTH_TOKEN_MS, WEEK_MS, bucketEnd, bucketStart } from "../../../core/time.js";
import { chartLocale } from "../../../core/chartLocale.js";
import { trText } from "../../../core/chartLocaleFallbacks.js";
import { incrementPerformanceCounter } from "../../../core/performanceTelemetry.js";
import { seriesPalette } from "../../../core/ui/seriesPalette.js";
import {
  EXPECTED_MOVE_STALE_MS,
  computeExpectedMoveBand,
  computeExpectedMovePct,
  resolveStrictExpectedMoveBaseAsset,
  type ExpectedMoveHorizon,
  type ExpectedMoveResult,
  type OptionsVolTermSnapshot,
} from "../../../core/analysis/expectedMove.js";
import type { FootprintSeries } from "../../../core/model/footprint.js";
import type { FootprintBar } from "../../../core/types.js";
import type { IndicatorAnalysisExport } from "../../../core/indicatorTypes.js";
import { indicatorDataSource, type IndicatorDataSource } from "../indicatorDataSource.js";
import type {
  IndicatorDefinition,
  IndicatorDrawContext,
  IndicatorHeaderContext,
  IndicatorLegendItem,
  IndicatorPreparedData,
  IndicatorReadout,
  IndicatorSettings,
} from "../types.js";
import { createIndicatorSeriesStateStore } from "./stateRegistry.js";
import { createSharedRequestWaiters, waiterOwner } from "./sharedRequestWaiters.js";

export interface OptionsExpectedMoveSettings extends IndicatorSettings {
  show1d: boolean;
  show1w: boolean;
  show1m: boolean;
  show1Sigma: boolean;
  show2Sigma: boolean;
  color1d: string;
  color1w: string;
  color1m: string;
  showPlotLabel: boolean;
}

export interface ExpectedMoveSigmaLevel {
  readonly sigma: 1 | 2;
  readonly upper: number;
  readonly lower: number;
  readonly movePctScaled: number;
}

export interface ExpectedMovePreparedBand {
  readonly horizon: ExpectedMoveHorizon;
  readonly horizonLabel: string;
  readonly intervalMs: number;
  readonly periodStart: number;
  readonly periodEnd: number;
  readonly startBarIndex: number;
  readonly referencePrice: number;
  readonly color: string;
  readonly expectedMove: ExpectedMoveResult;
  readonly stale: boolean;
  readonly updatedAtMs: number;
  readonly sigmas: readonly ExpectedMoveSigmaLevel[];
}

export interface OptionsExpectedMoveMeta extends Record<string, unknown> {
  base: "BTC" | "ETH" | null;
  stale: boolean;
  updatedAtMs?: number;
  bands: ExpectedMovePreparedBand[];
}

type OptionsExpectedMovePreparedData = IndicatorPreparedData<never, OptionsExpectedMoveMeta> & {
  meta: OptionsExpectedMoveMeta;
};

type CacheEntry =
  | {
    status: "loading";
    promise: Promise<void>;
    snapshot?: OptionsVolTermSnapshot;
    error?: string;
    requestedAt: number;
    sourceRef: IndicatorDataSource;
  }
  | {
    status: "ok";
    snapshot: OptionsVolTermSnapshot;
    requestedAt: number;
    sourceRef: IndicatorDataSource;
  }
  | {
    status: "error";
    error: string;
    requestedAt: number;
    snapshot?: OptionsVolTermSnapshot;
    sourceRef: IndicatorDataSource;
  };

const CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 32;
const DEFAULT_MAX_EXPIRY_DAYS = 45;
const cache = new Map<string, CacheEntry>();
type LoadingEntry = Extract<CacheEntry, { status: "loading" }>;
// CE #640: every chart waiting on an in-flight IV term request is refreshed when it settles.
const volTermWaiters = createSharedRequestWaiters<LoadingEntry>();

function pruneExpiredCache(now: number, keepKey?: string): void {
  for (const [key, entry] of cache) {
    if (key === keepKey) continue;
    if (now - entry.requestedAt >= CACHE_TTL_MS) {
      cache.delete(key);
    }
  }
}

function setCacheEntry(key: string, entry: CacheEntry, now = entry.requestedAt): void {
  pruneExpiredCache(now, key);
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value as string | undefined;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

function requestVolTermSnapshot(
  source: IndicatorDataSource,
  base: "BTC" | "ETH",
  maxExpiryDays: number,
  owner: ReturnType<typeof waiterOwner>,
  onUpdate: () => void,
): CacheEntry {
  const fetchFn = source.fetchOptionsVolTerm!;
  const key = `${base}:${maxExpiryDays}`;
  const now = Date.now();
  const existing = cache.get(key);
  if (
    existing
    && existing.sourceRef === source
    && now - existing.requestedAt < CACHE_TTL_MS
  ) {
    cache.delete(key);
    cache.set(key, existing);
    pruneExpiredCache(now, key);
    if (existing.status === "loading") volTermWaiters.wait(owner, existing, onUpdate);
    else volTermWaiters.release(owner);
    return existing;
  }

  const staleSnapshot = existing && existing.sourceRef === source && "snapshot" in existing
    ? existing.snapshot
    : undefined;
  pruneExpiredCache(now);

  // A newer request (another data source, or a refetch after the TTL) may own the key by the
  // time this one settles; its result is then not written over it (CE #640).
  const storeResult = (result: CacheEntry): void => {
    const current = cache.get(key);
    if (current === undefined || current === entry) setCacheEntry(key, result);
  };
  const entry: LoadingEntry = {
    status: "loading",
    requestedAt: now,
    sourceRef: source,
    snapshot: staleSnapshot,
    promise: fetchFn.call(source, { base, maxExpiryDays })
      .then(
        (snapshot) => {
          storeResult({
            status: "ok",
            snapshot,
            requestedAt: Date.now(),
            sourceRef: source,
          });
        },
        (reason) => {
          storeResult({
            status: "error",
            error: reason instanceof Error ? reason.message : "options vol term load failed",
            requestedAt: Date.now(),
            snapshot: staleSnapshot,
            sourceRef: source,
          });
        },
      )
      .then(() => volTermWaiters.settle(entry)),
  };
  setCacheEntry(key, entry, now);
  volTermWaiters.wait(owner, entry, onUpdate);
  return entry;
}

function activeLocale(): string {
  try {
    return chartLocale().locale();
  } catch {
    return "en-US";
  }
}

function formatHorizonTag(horizon: ExpectedMoveHorizon, localeTag: string): string {
  if (localeTag.toLowerCase().startsWith("tr")) {
    return horizon === "1d" ? "1G" : horizon === "1w" ? "1H" : "1A";
  }
  return horizon === "1d" ? "1D" : horizon === "1w" ? "1W" : "1M";
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatUtcTimestamp(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "--";
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} UTC`;
}

function formatUtcDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function formatUsedExpiries(em: ExpectedMoveResult): string {
  if (em.usedExpiries.length > 0) return em.usedExpiries.join("/");
  if (em.usedExpiryTs.length > 0) return em.usedExpiryTs.map(formatUtcDate).join("/");
  return "--";
}

const PRICE_FORMATTER = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

function formatPrice(value: number): string {
  return PRICE_FORMATTER.format(value);
}

function isUsableBar(bar: FootprintBar | undefined): bar is FootprintBar {
  return Boolean(
    bar
    && bar.hasRef !== false
    && Number.isFinite(bar.startTime)
    && Number.isFinite(bar.open)
    && bar.open > 0,
  );
}

function findLatestUsableBar(
  series: FootprintSeries,
): { index: number; bar: FootprintBar } | null {
  for (let i = series.length - 1; i >= 0; i--) {
    const bar = series.at(i);
    if (isUsableBar(bar)) {
      return { index: i, bar };
    }
  }
  return null;
}

function findFirstBarInPeriod(
  series: FootprintSeries,
  periodStart: number,
  periodEnd: number,
  maxIndex: number,
): { index: number; bar: FootprintBar } | null {
  if (maxIndex < 0 || series.length === 0) return null;
  let lo = 0;
  let hi = maxIndex;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const bar = series.at(mid);
    if (!bar || bar.startTime < periodStart) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i <= maxIndex; i++) {
    const bar = series.at(i);
    if (!bar) continue;
    if (bar.startTime >= periodEnd) break;
    if (bar.startTime >= periodStart && isUsableBar(bar)) {
      return { index: i, bar };
    }
  }
  return null;
}

function enabledHorizons(settings: OptionsExpectedMoveSettings): Array<{
  horizon: ExpectedMoveHorizon;
  intervalMs: number;
  color: string;
}> {
  const list: Array<{ horizon: ExpectedMoveHorizon; intervalMs: number; color: string }> = [];
  if (settings.show1d !== false) {
    list.push({
      horizon: "1d",
      intervalMs: DAY_MS,
      color: typeof settings.color1d === "string" && settings.color1d ? settings.color1d : seriesPalette[0],
    });
  }
  if (settings.show1w !== false) {
    list.push({
      horizon: "1w",
      intervalMs: WEEK_MS,
      color: typeof settings.color1w === "string" && settings.color1w ? settings.color1w : seriesPalette[1],
    });
  }
  if (settings.show1m === true) {
    list.push({
      horizon: "1m",
      intervalMs: MONTH_TOKEN_MS,
      color: typeof settings.color1m === "string" && settings.color1m ? settings.color1m : seriesPalette[2],
    });
  }
  return list;
}

function enabledSigmas(settings: OptionsExpectedMoveSettings): Array<1 | 2> {
  const sigmas: Array<1 | 2> = [];
  if (settings.show1Sigma !== false) sigmas.push(1);
  if (settings.show2Sigma === true) sigmas.push(2);
  return sigmas;
}

interface PreparedSigmaRenderCache {
  readonly sigmaLevel: ExpectedMoveSigmaLevel;
  readonly priority: number;
  readonly upperPriceLabel: string;
  readonly lowerPriceLabel: string;
  readonly plotLabel: string;
}

interface PreparedBandRenderCache {
  readonly drawSigmas: readonly PreparedSigmaRenderCache[];
  readonly readoutLabel: string;
  readonly readoutValue: string;
}

interface PreparedDataRenderCache {
  readonly headerText: string | null;
  readonly readoutTime: string | undefined;
  readonly readoutTitle: string;
  readonly bandCaches: readonly PreparedBandRenderCache[];
}

interface ExpectedMoveMemoEntry {
  readonly base: "BTC" | "ETH";
  readonly chartIntervalMs: number;
  readonly entryStatus: CacheEntry["status"];
  readonly entryError: string | undefined;
  readonly snapshotRef: OptionsVolTermSnapshot;
  readonly snapshotUpdatedAtMs: number;
  readonly minuteBucket: number;
  readonly staleByAge: boolean;
  readonly nonTailRevision: number;
  readonly resetEpoch: number;
  readonly lastBarIndex: number;
  readonly lastBarStartTime: number;
  readonly locale: string;
  readonly show1d: boolean;
  readonly show1w: boolean;
  readonly show1m: boolean;
  readonly show1Sigma: boolean;
  readonly show2Sigma: boolean;
  readonly color1d: string;
  readonly color1w: string;
  readonly color1m: string;
  readonly showPlotLabel: boolean;
  readonly periodStart1d: number;
  readonly startIdx1d: number;
  readonly open1d: number;
  readonly periodStart1w: number;
  readonly startIdx1w: number;
  readonly open1w: number;
  readonly periodStart1m: number;
  readonly startIdx1m: number;
  readonly open1m: number;
  readonly prepared: OptionsExpectedMovePreparedData;
}

const bandRenderCaches = new WeakMap<ExpectedMovePreparedBand, PreparedBandRenderCache>();
const preparedRenderCaches = new WeakMap<OptionsExpectedMovePreparedData, PreparedDataRenderCache>();
const optionsExpectedMoveCaches = createIndicatorSeriesStateStore<ExpectedMoveMemoEntry>();

interface ResolvedHorizonAnchor {
  readonly horizon: ExpectedMoveHorizon;
  readonly intervalMs: number;
  readonly color: string;
  readonly periodStart: number;
  readonly periodEnd: number;
  readonly startBarIndex: number;
  readonly referencePrice: number;
  readonly hasPeriodBar: boolean;
}

const estimatedText = (): string => trText("indicator.optionsExpectedMove.estimated", "Estimated");
const staleText = (): string => trText("indicator.optionsExpectedMove.stale", "stale data");

function buildPreparedRenderCaches(
  data: OptionsExpectedMovePreparedData,
  base: "BTC" | "ETH",
  stale: boolean,
  updatedAtMs: number,
  localeTag: string,
): void {
  const ivTimeText = formatUtcTimestamp(updatedAtMs);
  const bandCaches: PreparedBandRenderCache[] = [];

  for (const band of data.meta.bands) {
    const expiryText = formatUsedExpiries(band.expectedMove);
    const staleSuffix = band.stale ? ` · ${staleText()}` : "";
    const bandStale = band.stale ? `, ${staleText()}` : "";

    // Pre-sort descending so drawOptionsExpectedMove paints outer 2σ before inner 1σ with zero per-frame sort.
    const drawSigmas: PreparedSigmaRenderCache[] = [...band.sigmas]
      .sort((a, b) => b.sigma - a.sigma)
      .map((sigmaLevel) => ({
        sigmaLevel,
        priority: (band.horizon === "1d" ? 66 : band.horizon === "1w" ? 63 : 60) - (sigmaLevel.sigma - 1) * 4,
        upperPriceLabel: `${band.horizonLabel} +${sigmaLevel.sigma}σ ${formatPrice(sigmaLevel.upper)} · ${estimatedText()}${staleSuffix}`,
        lowerPriceLabel: `${band.horizonLabel} -${sigmaLevel.sigma}σ ${formatPrice(sigmaLevel.lower)} · ${estimatedText()}${staleSuffix}`,
        plotLabel: `${band.horizonLabel} ±${sigmaLevel.sigma}σ (±${sigmaLevel.movePctScaled.toFixed(2)}%) · ${estimatedText()} · ${expiryText} · IV ${ivTimeText}${staleSuffix}`,
      }));

    const readoutValue = band.sigmas
      .map((s) => `±${s.sigma}σ ${formatPrice(s.lower)}–${formatPrice(s.upper)} (±${s.movePctScaled.toFixed(2)}%)`)
      .join(" | ");
    const bandCache: PreparedBandRenderCache = {
      drawSigmas,
      readoutLabel: `${band.horizonLabel} ${estimatedText()} (${expiryText}${bandStale})`,
      readoutValue,
    };
    bandRenderCaches.set(band, bandCache);
    bandCaches.push(bandCache);
  }

  let headerText: string | null = null;
  if (data.meta.bands.length > 0) {
    const horizonPart = data.meta.bands.map((band) => band.horizonLabel).join("/") || formatHorizonTag("1d", localeTag);
    const stalePart = stale ? ` · ${staleText()}` : "";
    const ivPart = updatedAtMs ? ` · IV ${ivTimeText}` : "";
    const statusPart = data.status && data.status !== "ok" ? ` · ${data.status}` : "";
    headerText = `Options Expected Move · ${base} · ${horizonPart} · ${estimatedText()}${ivPart}${stalePart}${statusPart}`;
  }

  const staleTitle = stale ? ` · ${staleText()}` : "";
  preparedRenderCaches.set(data, {
    headerText,
    readoutTime: updatedAtMs ? `IV: ${ivTimeText}` : undefined,
    readoutTitle: `Options Expected Move · ${base} · ${estimatedText()}${staleTitle}`,
    bandCaches,
  });
}

function prepareOptionsExpectedMove(
  ctx: IndicatorDrawContext<OptionsExpectedMoveSettings>,
): OptionsExpectedMovePreparedData {
  const instanceId = ctx.instance.id || "__default__";
  const owner = waiterOwner(ctx.instance.id, ctx.requestRefresh);
  // Paths that return before the request below no longer wait on any request (CE #640).
  volTermWaiters.release(owner);

  if (!ctx.instance.visible) {
    optionsExpectedMoveCaches.delete(ctx.series, instanceId);
    return {
      status: "hidden",
      points: [],
      meta: { base: null, stale: false, bands: [] },
      message: "hidden",
    };
  }

  const base = resolveStrictExpectedMoveBaseAsset(ctx.chart?.market);
  if (!base) {
    optionsExpectedMoveCaches.delete(ctx.series, instanceId);
    return {
      status: "unsupported",
      points: [],
      meta: { base: null, stale: false, bands: [] },
      message: "Options Expected Move is only supported for BTC and ETH markets",
    };
  }

  if (ctx.chart?.asOfTime !== undefined) {
    optionsExpectedMoveCaches.delete(ctx.series, instanceId);
    return {
      status: "unsupported",
      points: [],
      meta: { base, stale: false, bands: [] },
      message: trText("indicator.optionsExpectedMove.liveOnly", "Yalnız canlı grafikte"),
    };
  }

  const show1d = ctx.settings.show1d !== false;
  const show1w = ctx.settings.show1w !== false;
  const show1m = ctx.settings.show1m === true;
  const show1Sigma = ctx.settings.show1Sigma !== false;
  const show2Sigma = ctx.settings.show2Sigma === true;
  const color1d = typeof ctx.settings.color1d === "string" && ctx.settings.color1d ? ctx.settings.color1d : seriesPalette[0];
  const color1w = typeof ctx.settings.color1w === "string" && ctx.settings.color1w ? ctx.settings.color1w : seriesPalette[1];
  const color1m = typeof ctx.settings.color1m === "string" && ctx.settings.color1m ? ctx.settings.color1m : seriesPalette[2];
  const showPlotLabel = ctx.settings.showPlotLabel !== false;

  const horizons = enabledHorizons(ctx.settings);
  if (!horizons.length) {
    optionsExpectedMoveCaches.delete(ctx.series, instanceId);
    return {
      status: "no-data",
      points: [],
      meta: { base, stale: false, bands: [] },
      message: "No expected move horizons enabled",
    };
  }

  const chartIntervalMs = ctx.chart?.intervalMs ?? ctx.series.config.intervalMs ?? 60_000;
  const eligibleHorizons = horizons.filter((item) => chartIntervalMs <= item.intervalMs);
  if (!eligibleHorizons.length) {
    optionsExpectedMoveCaches.delete(ctx.series, instanceId);
    return {
      status: "unsupported",
      points: [],
      meta: { base, stale: false, bands: [] },
      message: trText(
        "indicator.optionsExpectedMove.timeframeTooLarge",
        "Grafik zaman dilimi seçili ufuklardan büyük",
      ),
    };
  }

  let source: IndicatorDataSource;
  try {
    source = indicatorDataSource();
  } catch {
    optionsExpectedMoveCaches.delete(ctx.series, instanceId);
    return {
      status: "no-data",
      points: [],
      meta: { base, stale: false, bands: [] },
      message: "Options IV term source is not configured",
    };
  }

  if (typeof source.fetchOptionsVolTerm !== "function") {
    optionsExpectedMoveCaches.delete(ctx.series, instanceId);
    return {
      status: "no-data",
      points: [],
      meta: { base, stale: false, bands: [] },
      message: "Options IV term source is not configured",
    };
  }

  const entry = requestVolTermSnapshot(source, base, DEFAULT_MAX_EXPIRY_DAYS, owner, ctx.requestRefresh);
  const lastBar = findLatestUsableBar(ctx.series);
  if (!lastBar) {
    optionsExpectedMoveCaches.delete(ctx.series, instanceId);
    return {
      status: "no-data",
      points: [],
      meta: { base, stale: false, bands: [] },
      message: "No price bars available",
    };
  }

  if (!entry.snapshot) {
    optionsExpectedMoveCaches.delete(ctx.series, instanceId);
    return {
      status: entry.status === "error" ? "error" : "loading",
      points: [],
      meta: { base, stale: entry.status === "error", bands: [] },
      message: entry.status === "error" ? entry.error : "loading",
      error: entry.status === "error" ? entry.error : undefined,
    };
  }

  const snapshot = entry.snapshot;
  const nowMs = Date.now();
  const minuteBucket = Math.floor(nowMs / 60_000);
  const staleByAge = nowMs - snapshot.updatedAtMs > EXPECTED_MOVE_STALE_MS;
  const localeTag = activeLocale();
  const entryError = entry.status === "error" ? entry.error : undefined;

  let periodStart1d = 0;
  let startIdx1d = -1;
  let open1d = NaN;
  let periodStart1w = 0;
  let startIdx1w = -1;
  let open1w = NaN;
  let periodStart1m = 0;
  let startIdx1m = -1;
  let open1m = NaN;

  const anchors: ResolvedHorizonAnchor[] = [];
  let hadPeriodBar = false;
  for (const item of eligibleHorizons) {
    const periodStart = bucketStart(nowMs, item.intervalMs);
    const periodEnd = bucketEnd(periodStart, item.intervalMs);
    const inPeriod = lastBar.bar.startTime >= periodStart && lastBar.bar.startTime < periodEnd;
    const first = inPeriod ? findFirstBarInPeriod(ctx.series, periodStart, periodEnd, lastBar.index) : null;
    const startBarIndex = first ? first.index : -1;
    const referencePrice = first ? first.bar.open : NaN;
    if (first) {
      hadPeriodBar = true;
      anchors.push({
        horizon: item.horizon,
        intervalMs: item.intervalMs,
        color: item.color,
        periodStart,
        periodEnd,
        startBarIndex,
        referencePrice,
        hasPeriodBar: true,
      });
    }
    if (item.horizon === "1d") {
      periodStart1d = periodStart;
      startIdx1d = startBarIndex;
      open1d = referencePrice;
    } else if (item.horizon === "1w") {
      periodStart1w = periodStart;
      startIdx1w = startBarIndex;
      open1w = referencePrice;
    } else {
      periodStart1m = periodStart;
      startIdx1m = startBarIndex;
      open1m = referencePrice;
    }
  }

  const cached = optionsExpectedMoveCaches.get(ctx.series, instanceId);
  if (
    cached
    && cached.base === base
    && cached.chartIntervalMs === chartIntervalMs
    && cached.entryStatus === entry.status
    && cached.entryError === entryError
    && cached.snapshotRef === snapshot
    && cached.snapshotUpdatedAtMs === snapshot.updatedAtMs
    && cached.minuteBucket === minuteBucket
    && cached.staleByAge === staleByAge
    && cached.nonTailRevision === ctx.series.nonTailRevision
    && cached.resetEpoch === ctx.series.resetEpoch
    && cached.lastBarIndex === lastBar.index
    && cached.lastBarStartTime === lastBar.bar.startTime
    && cached.locale === localeTag
    && cached.show1d === show1d
    && cached.show1w === show1w
    && cached.show1m === show1m
    && cached.show1Sigma === show1Sigma
    && cached.show2Sigma === show2Sigma
    && cached.color1d === color1d
    && cached.color1w === color1w
    && cached.color1m === color1m
    && cached.showPlotLabel === showPlotLabel
    && cached.periodStart1d === periodStart1d
    && cached.startIdx1d === startIdx1d
    && Object.is(cached.open1d, open1d)
    && cached.periodStart1w === periodStart1w
    && cached.startIdx1w === startIdx1w
    && Object.is(cached.open1w, open1w)
    && cached.periodStart1m === periodStart1m
    && cached.startIdx1m === startIdx1m
    && Object.is(cached.open1m, open1m)
  ) {
    incrementPerformanceCounter("optionsExpectedMove.prepare.hit");
    return cached.prepared;
  }

  incrementPerformanceCounter("optionsExpectedMove.prepare.miss");

  const sigmas = enabledSigmas(ctx.settings);
  const bands: ExpectedMovePreparedBand[] = [];

  for (const anchor of anchors) {
    incrementPerformanceCounter("optionsExpectedMove.band.compute");
    const em = computeExpectedMovePct(snapshot.points, nowMs, anchor.horizon, snapshot.updatedAtMs);
    if (em.unavailable || em.movePct === null) continue;

    const sigmaLevels: ExpectedMoveSigmaLevel[] = [];
    for (const sigma of sigmas) {
      const band = computeExpectedMoveBand(anchor.referencePrice, em.movePct, sigma);
      if (band) {
        sigmaLevels.push({
          sigma,
          upper: band.upper,
          lower: band.lower,
          movePctScaled: band.movePctScaled,
        });
      }
    }
    if (!sigmaLevels.length) continue;

    const bandStale = em.stale || entry.status === "error";
    bands.push({
      horizon: anchor.horizon,
      horizonLabel: formatHorizonTag(anchor.horizon, localeTag),
      intervalMs: anchor.intervalMs,
      periodStart: anchor.periodStart,
      periodEnd: anchor.periodEnd,
      startBarIndex: anchor.startBarIndex,
      referencePrice: anchor.referencePrice,
      color: anchor.color,
      expectedMove: em,
      stale: bandStale,
      updatedAtMs: snapshot.updatedAtMs,
      sigmas: sigmaLevels,
    });
  }

  const stale =
    entry.status === "error"
    || staleByAge
    || bands.some((band) => band.stale);

  let prepared: OptionsExpectedMovePreparedData;
  if (entry.status === "error") {
    prepared = {
      status: "error",
      points: [],
      meta: { base, stale: true, updatedAtMs: snapshot.updatedAtMs, bands },
      message: entry.error,
      error: entry.error,
    };
  } else if (!bands.length) {
    const noDataMessage = !hadPeriodBar
      ? trText("indicator.optionsExpectedMove.noBarInPeriod", "Aktif periyotta bar yok")
      : "No expected move bands available";
    prepared = {
      status: entry.status === "loading" ? "loading" : "no-data",
      points: [],
      meta: { base, stale, updatedAtMs: snapshot.updatedAtMs, bands },
      message: entry.status === "loading" ? "loading" : noDataMessage,
    };
  } else {
    prepared = {
      status: "ok",
      points: [],
      meta: { base, stale, updatedAtMs: snapshot.updatedAtMs, bands },
    };
  }

  buildPreparedRenderCaches(prepared, base, stale, snapshot.updatedAtMs, localeTag);
  optionsExpectedMoveCaches.set(ctx.series, instanceId, {
    base,
    chartIntervalMs,
    entryStatus: entry.status,
    entryError,
    snapshotRef: snapshot,
    snapshotUpdatedAtMs: snapshot.updatedAtMs,
    minuteBucket,
    staleByAge,
    nonTailRevision: ctx.series.nonTailRevision,
    resetEpoch: ctx.series.resetEpoch,
    lastBarIndex: lastBar.index,
    lastBarStartTime: lastBar.bar.startTime,
    locale: localeTag,
    show1d,
    show1w,
    show1m,
    show1Sigma,
    show2Sigma,
    color1d,
    color1w,
    color1m,
    showPlotLabel,
    periodStart1d,
    startIdx1d,
    open1d,
    periodStart1w,
    startIdx1w,
    open1w,
    periodStart1m,
    startIdx1m,
    open1m,
    prepared,
  });

  return prepared;
}

function asData(prepared: IndicatorPreparedData | undefined): OptionsExpectedMovePreparedData | undefined {
  if (!prepared?.meta || !Array.isArray((prepared.meta as OptionsExpectedMoveMeta).bands)) {
    return undefined;
  }
  return prepared as OptionsExpectedMovePreparedData;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function resolveBandHorizontalSpan(
  ctx: IndicatorDrawContext<OptionsExpectedMoveSettings>,
  band: ExpectedMovePreparedBand,
): { x1: number; x2: number } | null {
  const area = ctx.view.area;
  const rightEdge = area.left + area.width;
  if (typeof ctx.view.xOfIndex !== "function") {
    return area.width > 0 ? { x1: area.left, x2: rightEdge } : null;
  }

  const colW = Number.isFinite(ctx.view.colWidth) && ctx.view.colWidth > 0 ? ctx.view.colWidth : 8;
  const rawStartX = ctx.view.xOfIndex(band.startBarIndex);
  const series = ctx.series as FootprintSeries & { indexOfTime?: (time: number) => number };
  const barInterval = Math.max(1, ctx.chart?.intervalMs ?? ctx.series.config.intervalMs ?? 60_000);
  const endIdx = typeof series.indexOfTime === "function"
    ? series.indexOfTime(band.periodEnd)
    : band.startBarIndex + Math.max(1, (band.periodEnd - band.periodStart) / barInterval);
  const rawEndX = Math.max(rawStartX + colW, ctx.view.xOfIndex(endIdx));

  const x1 = Math.max(area.left, rawStartX);
  const x2 = Math.min(rightEdge, rawEndX);
  if (x2 <= area.left || x1 >= rightEdge || x2 <= x1) {
    return null;
  }
  return { x1, x2 };
}

function drawSigmaLevel(
  ctx: IndicatorDrawContext<OptionsExpectedMoveSettings>,
  band: ExpectedMovePreparedBand,
  sigmaLevel: ExpectedMoveSigmaLevel,
  x1: number,
  x2: number,
  areaBottom: number,
  areaRight: number,
  priority: number,
  upperPriceLabel: string,
  lowerPriceLabel: string,
  plotLabel: string,
): void {
  const { ctx: canvas, view } = ctx;
  const area = view.area;
  const yUpper = view.yOfPrice(sigmaLevel.upper);
  const yLower = view.yOfPrice(sigmaLevel.lower);
  if (!Number.isFinite(yUpper) || !Number.isFinite(yLower)) return;

  const fillAlpha = band.stale
    ? (sigmaLevel.sigma === 1 ? 0.025 : 0.015)
    : (sigmaLevel.sigma === 1 ? 0.06 : 0.03);
  const strokeAlpha = band.stale
    ? (sigmaLevel.sigma === 1 ? 0.38 : 0.25)
    : (sigmaLevel.sigma === 1 ? 0.85 : 0.55);
  const textAlpha = band.stale ? 0.62 : 0.95;

  const fillTop = Math.max(area.top, Math.min(yUpper, yLower));
  const fillBottom = Math.min(areaBottom, Math.max(yUpper, yLower));
  if (fillBottom > fillTop) {
    canvas.fillStyle = band.color;
    canvas.globalAlpha = fillAlpha;
    canvas.fillRect(x1, fillTop, x2 - x1, fillBottom - fillTop);
  }

  canvas.strokeStyle = band.color;
  canvas.lineWidth = sigmaLevel.sigma === 1 ? 1.25 : 1;
  canvas.globalAlpha = strokeAlpha;
  canvas.setLineDash(sigmaLevel.sigma === 1 ? [6, 4] : [3, 3]);

  for (const y of [yUpper, yLower]) {
    if (y < area.top || y > areaBottom) continue;
    canvas.beginPath();
    canvas.moveTo(x1, y + 0.5);
    canvas.lineTo(x2, y + 0.5);
    canvas.stroke();
  }
  canvas.setLineDash([]);

  ctx.queuePriceLabel?.(sigmaLevel.upper, upperPriceLabel, band.color, priority);
  ctx.queuePriceLabel?.(sigmaLevel.lower, lowerPriceLabel, band.color, priority);

  if (ctx.settings.showPlotLabel !== false && yUpper >= area.top && yUpper <= areaBottom) {
    canvas.font = "10px ui-monospace, monospace";
    canvas.fillStyle = band.color;
    canvas.globalAlpha = textAlpha;
    canvas.textAlign = "left";
    canvas.textBaseline = "alphabetic";
    const textW = canvas.measureText(plotLabel).width;
    const labelX = clamp(x2 - textW - 6, x1 + 4, Math.max(x1 + 4, areaRight - textW - 4));
    const labelY = clamp(yUpper - 4, area.top + 11, areaBottom - 4);
    canvas.fillText(plotLabel, labelX, labelY);
  }
}

function drawOptionsExpectedMove(
  ctx: IndicatorDrawContext<OptionsExpectedMoveSettings>,
  prepared?: IndicatorPreparedData,
): void {
  const data = asData(prepared ?? prepareOptionsExpectedMove(ctx));
  if (!data || !data.meta.bands.length) return;

  const { ctx: canvas, view } = ctx;
  const area = view.area;
  const areaBottom = area.top + area.height;
  const areaRight = area.left + area.width;

  canvas.save();
  canvas.beginPath();
  canvas.rect(area.left, area.top, area.width, area.height);
  canvas.clip();

  for (const band of data.meta.bands) {
    const span = resolveBandHorizontalSpan(ctx, band);
    if (!span) continue;
    const { x1, x2 } = span;
    const bandCache = bandRenderCaches.get(band);
    if (bandCache) {
      for (const entry of bandCache.drawSigmas) {
        drawSigmaLevel(
          ctx,
          band,
          entry.sigmaLevel,
          x1,
          x2,
          areaBottom,
          areaRight,
          entry.priority,
          entry.upperPriceLabel,
          entry.lowerPriceLabel,
          entry.plotLabel,
        );
      }
      continue;
    }

    const expiryText = formatUsedExpiries(band.expectedMove);
    const ivTimeText = formatUtcTimestamp(band.updatedAtMs);
    const staleSuffix = band.stale ? ` · ${staleText()}` : "";
    // Draw outer sigma first so inner 1σ shading remains visually crisp.
    const sortedSigmas = [...band.sigmas].sort((a, b) => b.sigma - a.sigma);
    for (const sigmaLevel of sortedSigmas) {
      const priority = (band.horizon === "1d" ? 66 : band.horizon === "1w" ? 63 : 60) - (sigmaLevel.sigma - 1) * 4;
      drawSigmaLevel(
        ctx,
        band,
        sigmaLevel,
        x1,
        x2,
        areaBottom,
        areaRight,
        priority,
        `${band.horizonLabel} +${sigmaLevel.sigma}σ ${formatPrice(sigmaLevel.upper)} · ${estimatedText()}${staleSuffix}`,
        `${band.horizonLabel} -${sigmaLevel.sigma}σ ${formatPrice(sigmaLevel.lower)} · ${estimatedText()}${staleSuffix}`,
        `${band.horizonLabel} ±${sigmaLevel.sigma}σ (±${sigmaLevel.movePctScaled.toFixed(2)}%) · ${estimatedText()} · ${expiryText} · IV ${ivTimeText}${staleSuffix}`,
      );
    }
  }

  canvas.restore();
}

function headerLabel(ctx: IndicatorHeaderContext<OptionsExpectedMoveSettings>): string {
  if (ctx.settings.showPlotLabel === false) return "";
  const data = asData(ctx.prepared);
  if (data) {
    const cachedRender = preparedRenderCaches.get(data);
    if (cachedRender?.headerText) return cachedRender.headerText;
  }

  const base = data?.meta.base ?? resolveStrictExpectedMoveBaseAsset(ctx.chart?.market);
  const localeTag = activeLocale();
  const activeTags = enabledHorizons(ctx.settings).map((item) => formatHorizonTag(item.horizon, localeTag));
  const displayTags = data?.meta.bands.length
    ? data.meta.bands.map((band) => band.horizonLabel)
    : activeTags;
  const horizonPart = displayTags.length ? displayTags.join("/") : formatHorizonTag("1d", localeTag);

  if (!base) {
    return `Options Expected Move · ${ctx.prepared?.message || "unsupported"}`;
  }

  if (ctx.prepared?.status === "unsupported" || ctx.prepared?.status === "no-data") {
    const detail = ctx.prepared.message || ctx.prepared.status;
    return `Options Expected Move · ${base} · ${detail}`;
  }

  const stalePart = data?.meta.stale ? ` · ${staleText()}` : "";
  const ivPart = data?.meta.updatedAtMs ? ` · IV ${formatUtcTimestamp(data.meta.updatedAtMs)}` : "";
  const statusPart = ctx.prepared?.status && ctx.prepared.status !== "ok"
    ? ` · ${ctx.prepared.status}`
    : "";

  return `Options Expected Move · ${base} · ${horizonPart} · ${estimatedText()}${ivPart}${stalePart}${statusPart}`;
}

function buildExpectedMoveReadout(
  _ctx: IndicatorDrawContext<OptionsExpectedMoveSettings>,
  prepared: IndicatorPreparedData,
  _index: number | null,
): IndicatorReadout | null {
  const data = asData(prepared);
  if (!data || !data.meta.bands.length) return null;

  const cachedRender = preparedRenderCaches.get(data);
  if (cachedRender) {
    const items: IndicatorLegendItem[] = data.meta.bands.map((band, index) => ({
      label: cachedRender.bandCaches[index].readoutLabel,
      value: cachedRender.bandCaches[index].readoutValue,
      color: band.color,
      muted: band.stale,
    }));
    return {
      title: cachedRender.readoutTitle,
      time: cachedRender.readoutTime,
      items,
    };
  }

  const staleTitle = data.meta.stale ? ` · ${staleText()}` : "";
  const items: IndicatorLegendItem[] = [];
  for (const band of data.meta.bands) {
    const expiryText = formatUsedExpiries(band.expectedMove);
    const bandStale = band.stale ? `, ${staleText()}` : "";
    const sigmaText = band.sigmas
      .map((s) => `±${s.sigma}σ ${formatPrice(s.lower)}–${formatPrice(s.upper)} (±${s.movePctScaled.toFixed(2)}%)`)
      .join(" | ");
    items.push({
      label: `${band.horizonLabel} ${estimatedText()} (${expiryText}${bandStale})`,
      value: sigmaText,
      color: band.color,
      muted: band.stale,
    });
  }

  return {
    title: `Options Expected Move · ${data.meta.base ?? ""} · ${estimatedText()}${staleTitle}`,
    time: data.meta.updatedAtMs ? `IV: ${formatUtcTimestamp(data.meta.updatedAtMs)}` : undefined,
    items,
  };
}

function exportExpectedMoveAnalysis(
  _ctx: IndicatorDrawContext<OptionsExpectedMoveSettings>,
  prepared: IndicatorPreparedData | undefined,
): IndicatorAnalysisExport {
  const data = asData(prepared);
  if (!data) {
    return {
      status: prepared?.status ?? "no-data",
      scope: "closed-bars",
      series: [],
      summary: {},
      warnings: prepared?.message ? [prepared.message] : [],
    };
  }

  const series = data.meta.bands.flatMap((band) =>
    band.sigmas.flatMap((sigmaLevel) => [
      {
        key: `${band.horizon}_sigma${sigmaLevel.sigma}_upper`,
        label: `${band.horizonLabel} +${sigmaLevel.sigma}σ ${estimatedText()}`,
        unit: "price",
        samples: [{ time: band.periodStart, value: sigmaLevel.upper }],
      },
      {
        key: `${band.horizon}_sigma${sigmaLevel.sigma}_lower`,
        label: `${band.horizonLabel} -${sigmaLevel.sigma}σ ${estimatedText()}`,
        unit: "price",
        samples: [{ time: band.periodStart, value: sigmaLevel.lower }],
      },
    ]),
  );

  const primary = data.meta.bands[0];
  return {
    status: data.status,
    scope: "closed-bars",
    series,
    summary: {
      base: data.meta.base,
      stale: data.meta.stale,
      updatedAtMs: data.meta.updatedAtMs ?? null,
      referencePrice: primary?.referencePrice ?? null,
      movePct1Sigma: primary?.expectedMove.movePct ?? null,
      usedExpiries: primary ? formatUsedExpiries(primary.expectedMove) : null,
    },
    warnings: data.message ? [data.message] : [],
  };
}

export const optionsExpectedMoveIndicatorDefinition: IndicatorDefinition<OptionsExpectedMoveSettings> = {
  type: "options-expected-move",
  name: "Options Expected Move",
  category: "derivatives",
  defaultPane: "overlay",
  canOverlay: true,
  paneHeight: 0,
  defaultPlacement: "price-overlay",
  supportedPlacements: ["price-overlay"],
  defaultSettings: () => ({
    show1d: true,
    show1w: true,
    show1m: false,
    show1Sigma: true,
    show2Sigma: false,
    color1d: seriesPalette[0],
    color1w: seriesPalette[1],
    color1m: seriesPalette[2],
    showPlotLabel: true,
  }),
  settingsSchema: {
    sections: [
      {
        title: "Horizons",
        titleKey: "indicator.optionsExpectedMove.section.horizons",
        fields: [
          { kind: "boolean", key: "show1d", label: "1D Expected Move", labelKey: "indicator.optionsExpectedMove.show1d" },
          { kind: "boolean", key: "show1w", label: "1W Expected Move", labelKey: "indicator.optionsExpectedMove.show1w" },
          { kind: "boolean", key: "show1m", label: "1M (30d) Expected Move", labelKey: "indicator.optionsExpectedMove.show1m" },
        ],
      },
      {
        title: "Bands & Style",
        titleKey: "indicator.optionsExpectedMove.section.style",
        fields: [
          { kind: "boolean", key: "show1Sigma", label: "±1σ Band", labelKey: "indicator.optionsExpectedMove.show1Sigma" },
          { kind: "boolean", key: "show2Sigma", label: "±2σ Band", labelKey: "indicator.optionsExpectedMove.show2Sigma" },
          { kind: "color", key: "color1d", label: "1D Color", labelKey: "indicator.optionsExpectedMove.color1d" },
          { kind: "color", key: "color1w", label: "1W Color", labelKey: "indicator.optionsExpectedMove.color1w" },
          { kind: "color", key: "color1m", label: "1M Color", labelKey: "indicator.optionsExpectedMove.color1m" },
          { kind: "boolean", key: "showPlotLabel", label: "Show Header Label", labelKey: "indicator.common.showPlotLabel" },
        ],
      },
    ],
  },
  getHeaderLabel: headerLabel,
  prepareData: prepareOptionsExpectedMove,
  getReadout: buildExpectedMoveReadout,
  analysisExport: exportExpectedMoveAnalysis,
  drawPriceOverlay: drawOptionsExpectedMove,
};
