import { DAY_MS, MONTH_TOKEN_MS, WEEK_MS, bucketEnd, bucketStart } from "../../../core/time.js";
import { chartLocale } from "../../../core/chartLocale.js";
import { trText } from "../../../core/chartLocaleFallbacks.js";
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
    return existing;
  }

  const staleSnapshot = existing && existing.sourceRef === source && "snapshot" in existing
    ? existing.snapshot
    : undefined;
  pruneExpiredCache(now);

  const entry: CacheEntry = {
    status: "loading",
    requestedAt: now,
    sourceRef: source,
    snapshot: staleSnapshot,
    promise: fetchFn.call(source, { base, maxExpiryDays })
      .then((snapshot) => {
        setCacheEntry(key, {
          status: "ok",
          snapshot,
          requestedAt: Date.now(),
          sourceRef: source,
        });
        onUpdate();
      })
      .catch((reason) => {
        setCacheEntry(key, {
          status: "error",
          error: reason instanceof Error ? reason.message : "options vol term load failed",
          requestedAt: Date.now(),
          snapshot: staleSnapshot,
          sourceRef: source,
        });
        onUpdate();
      }),
  };
  setCacheEntry(key, entry, now);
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

function formatPrice(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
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

function prepareOptionsExpectedMove(
  ctx: IndicatorDrawContext<OptionsExpectedMoveSettings>,
): OptionsExpectedMovePreparedData {
  if (!ctx.instance.visible) {
    return {
      status: "hidden",
      points: [],
      meta: { base: null, stale: false, bands: [] },
      message: "hidden",
    };
  }

  const base = resolveStrictExpectedMoveBaseAsset(ctx.chart?.market);
  if (!base) {
    return {
      status: "unsupported",
      points: [],
      meta: { base: null, stale: false, bands: [] },
      message: "Options Expected Move is only supported for BTC and ETH markets",
    };
  }

  if (ctx.chart?.asOfTime !== undefined) {
    return {
      status: "unsupported",
      points: [],
      meta: { base, stale: false, bands: [] },
      message: trText("indicator.optionsExpectedMove.liveOnly", "Yalnız canlı grafikte"),
    };
  }

  const horizons = enabledHorizons(ctx.settings);
  if (!horizons.length) {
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
    return {
      status: "no-data",
      points: [],
      meta: { base, stale: false, bands: [] },
      message: "Options IV term source is not configured",
    };
  }

  if (typeof source.fetchOptionsVolTerm !== "function") {
    return {
      status: "no-data",
      points: [],
      meta: { base, stale: false, bands: [] },
      message: "Options IV term source is not configured",
    };
  }

  const entry = requestVolTermSnapshot(source, base, DEFAULT_MAX_EXPIRY_DAYS, ctx.requestRefresh);
  const lastBar = findLatestUsableBar(ctx.series);
  if (!lastBar) {
    return {
      status: "no-data",
      points: [],
      meta: { base, stale: false, bands: [] },
      message: "No price bars available",
    };
  }

  if (!entry.snapshot) {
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
  const localeTag = activeLocale();
  const sigmas = enabledSigmas(ctx.settings);
  const bands: ExpectedMovePreparedBand[] = [];
  let hadPeriodBar = false;

  for (const item of eligibleHorizons) {
    const periodStart = bucketStart(nowMs, item.intervalMs);
    const periodEnd = bucketEnd(periodStart, item.intervalMs);
    if (lastBar.bar.startTime < periodStart || lastBar.bar.startTime >= periodEnd) {
      continue;
    }
    const first = findFirstBarInPeriod(ctx.series, periodStart, periodEnd, lastBar.index);
    if (!first) continue;
    hadPeriodBar = true;
    const referencePrice = first.bar.open;
    const em = computeExpectedMovePct(snapshot.points, nowMs, item.horizon, snapshot.updatedAtMs);
    if (em.unavailable || em.movePct === null) continue;

    const sigmaLevels: ExpectedMoveSigmaLevel[] = [];
    for (const sigma of sigmas) {
      const band = computeExpectedMoveBand(referencePrice, em.movePct, sigma);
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
      horizon: item.horizon,
      horizonLabel: formatHorizonTag(item.horizon, localeTag),
      intervalMs: item.intervalMs,
      periodStart,
      periodEnd,
      startBarIndex: first.index,
      referencePrice,
      color: item.color,
      expectedMove: em,
      stale: bandStale,
      updatedAtMs: snapshot.updatedAtMs,
      sigmas: sigmaLevels,
    });
  }

  const stale =
    entry.status === "error"
    || nowMs - snapshot.updatedAtMs > EXPECTED_MOVE_STALE_MS
    || bands.some((band) => band.stale);

  if (entry.status === "error") {
    return {
      status: "error",
      points: [],
      meta: { base, stale: true, updatedAtMs: snapshot.updatedAtMs, bands },
      message: entry.error,
      error: entry.error,
    };
  }

  if (!bands.length) {
    const noDataMessage = !hadPeriodBar
      ? trText("indicator.optionsExpectedMove.noBarInPeriod", "Aktif periyotta bar yok")
      : "No expected move bands available";
    return {
      status: entry.status === "loading" ? "loading" : "no-data",
      points: [],
      meta: { base, stale, updatedAtMs: snapshot.updatedAtMs, bands },
      message: entry.status === "loading" ? "loading" : noDataMessage,
    };
  }

  return {
    status: "ok",
    points: [],
    meta: { base, stale, updatedAtMs: snapshot.updatedAtMs, bands },
  };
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
    const expiryText = formatUsedExpiries(band.expectedMove);
    const ivTimeText = formatUtcTimestamp(band.updatedAtMs);
    const staleSuffix = band.stale ? " · eski veri" : "";

    // Draw outer sigma first so inner 1σ shading remains visually crisp.
    const sortedSigmas = [...band.sigmas].sort((a, b) => b.sigma - a.sigma);
    for (const sigmaLevel of sortedSigmas) {
      const yUpper = view.yOfPrice(sigmaLevel.upper);
      const yLower = view.yOfPrice(sigmaLevel.lower);
      if (!Number.isFinite(yUpper) || !Number.isFinite(yLower)) continue;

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

      const priority = (band.horizon === "1d" ? 66 : band.horizon === "1w" ? 63 : 60) - (sigmaLevel.sigma - 1) * 4;
      ctx.queuePriceLabel?.(
        sigmaLevel.upper,
        `${band.horizonLabel} +${sigmaLevel.sigma}σ ${formatPrice(sigmaLevel.upper)} · Tahmini${staleSuffix}`,
        band.color,
        priority,
      );
      ctx.queuePriceLabel?.(
        sigmaLevel.lower,
        `${band.horizonLabel} -${sigmaLevel.sigma}σ ${formatPrice(sigmaLevel.lower)} · Tahmini${staleSuffix}`,
        band.color,
        priority,
      );

      if (ctx.settings.showPlotLabel !== false && yUpper >= area.top && yUpper <= areaBottom) {
        const label = `${band.horizonLabel} ±${sigmaLevel.sigma}σ (±${sigmaLevel.movePctScaled.toFixed(2)}%) · Tahmini · ${expiryText} · IV ${ivTimeText}${staleSuffix}`;
        canvas.font = "10px ui-monospace, monospace";
        canvas.fillStyle = band.color;
        canvas.globalAlpha = textAlpha;
        canvas.textAlign = "left";
        canvas.textBaseline = "alphabetic";
        const textW = canvas.measureText(label).width;
        const labelX = clamp(x2 - textW - 6, x1 + 4, Math.max(x1 + 4, areaRight - textW - 4));
        const labelY = clamp(yUpper - 4, area.top + 11, areaBottom - 4);
        canvas.fillText(label, labelX, labelY);
      }
    }
  }

  canvas.restore();
}

function headerLabel(ctx: IndicatorHeaderContext<OptionsExpectedMoveSettings>): string {
  if (ctx.settings.showPlotLabel === false) return "";
  const data = asData(ctx.prepared);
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

  const stalePart = data?.meta.stale ? " · eski veri" : "";
  const ivPart = data?.meta.updatedAtMs ? ` · IV ${formatUtcTimestamp(data.meta.updatedAtMs)}` : "";
  const statusPart = ctx.prepared?.status && ctx.prepared.status !== "ok"
    ? ` · ${ctx.prepared.status}`
    : "";

  return `Options Expected Move · ${base} · ${horizonPart} · Tahmini${ivPart}${stalePart}${statusPart}`;
}

function buildExpectedMoveReadout(
  _ctx: IndicatorDrawContext<OptionsExpectedMoveSettings>,
  prepared: IndicatorPreparedData,
  _index: number | null,
): IndicatorReadout | null {
  const data = asData(prepared);
  if (!data || !data.meta.bands.length) return null;

  const staleTitle = data.meta.stale ? " · eski veri" : "";
  const items: IndicatorLegendItem[] = [];
  for (const band of data.meta.bands) {
    const expiryText = formatUsedExpiries(band.expectedMove);
    const bandStale = band.stale ? ", eski veri" : "";
    const sigmaText = band.sigmas
      .map((s) => `±${s.sigma}σ ${formatPrice(s.lower)}–${formatPrice(s.upper)} (±${s.movePctScaled.toFixed(2)}%)`)
      .join(" | ");
    items.push({
      label: `${band.horizonLabel} Tahmini (${expiryText}${bandStale})`,
      value: sigmaText,
      color: band.color,
      muted: band.stale,
    });
  }

  return {
    title: `Options Expected Move · ${data.meta.base ?? ""} · Tahmini${staleTitle}`,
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
        label: `${band.horizonLabel} +${sigmaLevel.sigma}σ Tahmini`,
        unit: "price",
        samples: [{ time: band.periodStart, value: sigmaLevel.upper }],
      },
      {
        key: `${band.horizon}_sigma${sigmaLevel.sigma}_lower`,
        label: `${band.horizonLabel} -${sigmaLevel.sigma}σ Tahmini`,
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
