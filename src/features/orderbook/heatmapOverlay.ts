// Chart overlay that draws stored orderbook walls as a heatmap under the candles
// and a 5x5 hover table of bucket amounts around the cursor. BTCUSDT perp only.
import type { View } from "../../core/engine/view.js";
import {
  createScratchCanvas,
  getCanvasOwnerDocument,
  type Canvas2dContext,
} from "../../core/gpu/canvasTarget.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import type { Crosshair } from "../../core/render/overlay.js";
import { parseMarket } from "../../core/domain/market.js";
import { activeOrderbookHeatmapThreshold, computeRelativeHeatmapBucketStep, isOrderbookHeatmapHistoryMarket, isOrderbookHeatmapMarket, normalizeOrderbookHeatmapSources, resolveOrderbookHeatmapOpacity, resolveOrderbookHeatmapPalette, shouldRecalculateRelativeBucketStep, type OrderbookHeatmapPalette, type OrderbookHeatmapSettings, type OrderbookHeatmapUnit } from "../../core/orderbookHeatmap/settings.js";
import { computeHeatmapResolutionProvenance, hasOrderbookHeatmapHistoryForMarket, sanitizeHeatmapHistoryBars, takeDueDeferredBars, trimDeferredReplayBars } from "./heatmapHistoryPolicy.js";
import { heatmapPaletteKey, type HeatmapPaletteDefinition, type HeatmapPaletteSpec } from "../../core/orderbookHeatmap/heatmapPalette.js";
import { tOr } from "../../core/chartLocaleFallbacks.js";
import {
  incrementPerformanceCounter,
  isPerformanceTelemetryEnabled,
  recordPerformanceDuration,
} from "../../core/performanceTelemetry.js";
import { orderbookHeatmapSettingsSource } from "./heatmapSettingsSource.js";
import type { CanonicalHeatmapTailBar, HeatmapEventMarker, LiveHeatmapTailEvent, LiveHeatmapTailRequest, OrderbookHeatmapBar, OrderbookHeatmapCell, OrderbookHeatmapFetch, OrderbookHeatmapHistoryPredicate, OrderbookHeatmapRequest, OrderbookHeatmapResponse, OrderbookHeatmapRuntimeStatus, OrderbookHeatmapStoredResolutionProvenance } from "./heatmapContracts.js";
import { drawHeatmapEventMarkers, normalizeHeatmapEventMarkers, sameHeatmapEventMarkers } from "./heatmapMarkers.js";
import {
  getHeatmapThresholdSparseBar,
  heatmapCellUsd,
  heatmapChunkEnd,
  heatmapChunkStart,
  heatmapChunksFor,
  HEATMAP_TIERS,
  heatmapSubBarEndForReplay,
  heatmapTierFor,
  heatmapValueInUnit,
  lastHeatmapSubBar,
  liveHeatmapSubBar,
  mergeHeatmapBarsWithDiff,
  projectCanonicalHeatmapTailBar,
  rebucketHeatmapBar,
  visibleHeatmapCellBounds,
  type HeatmapTier,
} from "./heatmapModel.js";
import type { HeatmapGpuCellFrame } from "../chart/heatmap/gpu/heatmapGpuRenderer.js";
import type { GpuNativeHeatmapResidentFrame } from "../../core/gpu/gpuBackend.js";
import { setGpuFeaturePath } from "../../core/gpu/gpuDiagnostics.js";
import {
  HeatmapCellRasterCache,
  type HeatmapCellRasterBitmap,
  type HeatmapCellRasterStats,
  type HeatmapCellRasterTarget,
} from "../chart/heatmap/canvas/heatmapCellRasterCache.js";
import {
  LIVE_REFRESH_MS,
  seriesIdentityId,
  type HeatmapFramePreamble,
  type HeatmapShownRange,
} from "./heatmapFrame.js";
import { HeatmapAutoScale, type HeatmapAutoScaleHost } from "./heatmapAutoScale.js";
import { HeatmapGpuMotion, type HeatmapGpuMotionHost } from "./heatmapGpuMotion.js";
import { HeatmapGpuCells, type HeatmapGpuCellsHost } from "./heatmapGpuCells.js";
import { HeatmapResidentScene, type HeatmapResidentSceneHost } from "./heatmapResidentScene.js";
import { HeatmapHover, type HeatmapHoverHost } from "./heatmapHover.js";
import { HeatmapScreenRaster, type HeatmapScreenRasterHost } from "./heatmapScreenRaster.js";
import { HeatmapVisibility, type HeatmapVisibilityHost } from "./heatmapVisibility.js";
import { canCreateScratchCanvas } from "../../core/surface/domSurface.js";

export {
  HEATMAP_CPU_RASTER_CHART_BUDGET_BYTES,
  HEATMAP_CPU_RASTER_MODULE_BUDGET_BYTES,
  getHeatmapCpuRasterModuleReservedBytes,
  heatmapRasterByteSize,
} from "./heatmapScreenRaster.js";
export { HEATMAP_CPU_RASTER_QUIET_MS } from "./heatmapFrame.js";
export { HEATMAP_GPU_MOTION_SETTLE_MS } from "./heatmapGpuMotion.js";
export type {
  HeatmapEventMarker,
  LiveHeatmapTailEvent,
  LiveHeatmapTailRequest,
  OrderbookHeatmapFetch,
  OrderbookHeatmapRuntimeStatus,
  OrderbookHeatmapStoredResolutionKind,
  OrderbookHeatmapStoredResolutionProvenance,
} from "./heatmapContracts.js";

export interface OrderbookHeatmapCoverage {
  requestedSources: string[];
  observedSources: string[];
  missingSources: string[];
}

export interface OrderbookHeatmapAutoScaleDiagnostics {
  frozenHits: number;
  incrementalLiveHits: number;
  fullSortMisses: number;
  quickselectMisses: number;
  fixedBypassHits: number;
  lastCellCount: number;
  visibleFloor: number;
  visibleCeiling: number;
}

/**
 * Hard-budget per-bar cell trimming policy: when `storedCells > hardMaxCells`, each bar
 * retains at most `maxCellsPerBar = max(1, floor(hardMaxCells / storedBars))` highest-USD
 * cells (ranked by `heatmapCellUsd(cell)`), preserving peak liquidity walls while dropping
 * lower-value tail levels and signaling `cellsTrimmed = true` / `coverageDegraded = true`.
 */
export const HEATMAP_CELL_TRIM_POLICY = "top-usd-per-bar" as const;

export interface OrderbookHeatmapMemoryBudgetTelemetry {
  softWorkerTargetBars: number;
  hardMaxBars: number;
  softLiveMaxCells: number;
  hardMaxCells: number;
  hardMaxCachedChunks: number;
  storedBars: number;
  storedCells: number;
  storedChunks: number;
  estimatedBytes: number;
  peakBars: number;
  peakCells: number;
  peakEstimatedBytes: number;
  softEvictions: number;
  hardLodCompactions: number;
  lodActive: boolean;
  lodStride: number;
  coverageDegraded: boolean;
  cellsTrimmed: boolean;
  cellTrimPolicy: typeof HEATMAP_CELL_TRIM_POLICY;
  cellTrimMaxPerBar: number;
}

/** How often a quiet chart is redrawn so a due live refresh goes out. */
const LIVE_TICK_MS = 5_000;
/** A failed chunk is retried after this long. */
const RETRY_MS = 30_000;
/** Chunk requests in flight at once. */
const MAX_PARALLEL_CHUNKS = 2;
/** Maximum number of live-pushed 1m tail bars retained outside visible history. */
const MAX_LIVE_TAIL_BARS = 1_000;
/** Maximum total cell records retained across live-pushed tail bars before evicting oldest non-visible bars. */
const MAX_LIVE_TAIL_CELLS = 250_000;
/** Bounded live tail invalidation coalescing window (ms). */
const DEFAULT_LIVE_DEBOUNCE_MS = 200;
/** Timeout after which an idle/silent live-tail subscription falls back to timer refreshes (ms). */
const LIVE_TAIL_IDLE_FALLBACK_MS = 90_000;

interface ChunkState {
  status: "loading" | "ready" | "error";
  /** When the chunk (or its live tail) was last fetched. */
  fetchedAt: number;
  /** Minimum value requested from the backend for the tail or full chunk. */
  threshold: number;
  /** The unit for `threshold`. */
  unit: OrderbookHeatmapUnit;
  /** Minimum value requested for full-chunk coverage (from chunkStart). */
  fullThreshold: number;
  /** The unit for `fullThreshold`. */
  fullUnit: OrderbookHeatmapUnit;
  /** True when bars in this chunk were compacted/trimmed/evicted under hard CPU limits and need full-resolution refetch on zoom-in. */
  stale?: boolean;
}

type HeatmapBarProvenanceSource = "raw-live" | "canonical-tail" | "worker-chunk" | "rest-chunk";

interface HeatmapBarProvenanceEntry {
  source: HeatmapBarProvenanceSource;
  bucketStep: number;
}

/** Resolves the localized status label for browser-sourced (non-BTC) orderbook heatmaps. */
export function getOrderbookHeatmapBrowserSourceLabel(): string {
  try {
    return tOr("orderbook.heatmap.browserLiveSource");
  } catch {
    return "since app opened";
  }
}

export interface OrderbookHeatmapOverlayOptions {
  fetch?: OrderbookHeatmapFetch;
  invalidate: () => void;
  /** Invalidates only the surface that draws the hover table when GPU rendering is active. */
  invalidateHover?: () => void;
  /** Optional predicate declaring which markets have app-provided stored heatmap history. */
  hasOrderbookHeatmapHistory?: OrderbookHeatmapHistoryPredicate;
  /** The chart's current market; falls back to BTCUSDT perp history when predicate is omitted. */
  getMarket: () => string;
  /** Optional stable panel identifier for panel-scoped heatmap settings and live-tail routing. */
  getPanelId?: () => string | undefined;
  /** Optional chart bar interval (ms) used to initialize tier before first frame draw. */
  getIntervalMs?: () => number;
  /** Reads replay state from the owning chart coordinator so the live tail stays out of replay. */
  isReplayActive?: () => boolean;
  /** Reads the owning chart's current replay clock (`virtualTime` in ms), or null when unavailable. */
  getReplayTime?: () => number | null | undefined;
  now?: () => number;
  /**
   * Optional live-tail invalidation or push subscription.
   * Transport-agnostic: frontend WS service or data pipeline delivers events.
   * Returns an unsubscribe function.
   */
  subscribeLiveTail?: (
    listener: (event?: LiveHeatmapTailEvent) => void,
    request?: LiveHeatmapTailRequest,
  ) => () => void;
  /** Bounded coalescing / debounce for live tail invalidations (default 200ms). */
  liveDebounceMs?: number;
  /** Optional hard upper bound for retained heatmap bars in CPU memory. */
  hardMaxBars?: number;
  /** Optional hard upper bound for retained heatmap cells in CPU memory. */
  hardMaxCells?: number;
  /** Optional hard upper bound for retained historical chunk descriptors. */
  hardMaxCachedChunks?: number;
}

export class OrderbookHeatmapOverlay {
  private static readonly MAX_CACHED_CHUNKS = 12;
  private static readonly HARD_MAX_CACHED_CHUNKS = 24;
  private static readonly MAX_WORKER_HEATMAP_BARS = 12_000;
  private static readonly WORKER_HEATMAP_EVICT_TARGET = 10_800;
  private static readonly HARD_MAX_TOTAL_BARS = 12_000;
  private static readonly HARD_MAX_TOTAL_CELLS = 1_500_000;
  private static readonly ESTIMATED_BYTES_PER_BAR = 96;
  private static readonly ESTIMATED_BYTES_PER_CELL = 48;
  private static readonly MAX_EMPTY_CHUNK_KEYS = 64;
  private static readonly MAX_HARD_EVICTED_CHUNKS = 256;
  private readonly fetchHeatmap?: OrderbookHeatmapFetch;
  private readonly hasHistoryMarketFn?: OrderbookHeatmapHistoryPredicate;
  private readonly invalidate: () => void;
  private readonly invalidateHover: () => void;
  /** Validated custom palette (CE #540); null draws the settings palette. */
  private customPalette: HeatmapPaletteDefinition | null = null;
  private eventMarkers: readonly HeatmapEventMarker[] = [];
  private readonly now: () => number;
  private readonly getMarket: () => string;
  private readonly getPanelId?: () => string | undefined;
  private readonly getIntervalMs?: () => number;
  private readonly isReplayActive: () => boolean;
  private readonly getReplayTime?: () => number | null | undefined;
  private wasReplayActive = false;
  private lastReplayUpperExclusive: number | null = null;
  private replayDeferredRestBars = new Map<number, { bar: OrderbookHeatmapBar; provenance: HeatmapBarProvenanceEntry }>();
  private replayDeferredLiveBars = new Map<number, OrderbookHeatmapBar>();
  private replayDeferredRawLiveBars = new Map<number, OrderbookHeatmapBar>();
  private replayDeferredCanonicalBars = new Map<number, CanonicalHeatmapTailBar>();
  private readonly subscribeLiveTail?: (
    listener: (event?: LiveHeatmapTailEvent) => void,
    request?: LiveHeatmapTailRequest,
  ) => () => void;
  private readonly liveDebounceMs: number;
  private unsubscribeLiveTail: (() => void) | null = null;
  private liveTailRequestKey = "";
  private liveTailGeneration = 0;
  private disposed = false;
  private lastMarket = "";
  private liveDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastLiveEventAt = 0;
  private currentTier: HeatmapTier | null = null;
  private lastVisibleFromMs = 0;
  private lastVisibleToMs = 0;
  private relativeStepAnchorPrice = Number.NaN;
  private resolvedRelativeBucketStep = Number.NaN;
  private resolvedRelativeBucketMultiplier = Number.NaN;
  private resolvedRelativePriceStep = Number.NaN;

  /** Identifies what the cached bars were fetched for; any change drops the cache. */
  private dataKey = "";
  private bars = new Map<number, OrderbookHeatmapBar>();
  private rawLiveBars = new Map<number, OrderbookHeatmapBar>();
  private barProvenance = new Map<number, HeatmapBarProvenanceEntry>();
  private chunkBarTimes = new Map<number, Set<number>>();
  private liveBarTimes = new Set<number>();
  private readonly hardMaxBars: number;
  private readonly hardMaxCells: number;
  private readonly hardMaxCachedChunks: number;
  private storedCells = 0;
  private peakBars = 0;
  private peakCells = 0;
  private peakEstimatedBytes = 0;
  private softEvictions = 0;
  private hardLodCompactions = 0;
  private lodActive = false;
  private lodStride = 1;
  private coverageDegraded = false;
  private cellsTrimmed = false;
  private cellTrimMaxPerBar = 0;
  private readonly lodCompactedBarTimes = new Set<number>();
  private readonly trimmedBarTimes = new Set<number>();
  private readonly hardEvictedChunks = new Set<number>();
  private canonicalTailBars = new Map<number, CanonicalHeatmapTailBar>();
  private canonicalProjectionKey = "";
  private chunks = new Map<number, ChunkState>();
  private readonly emptyChunkKeys = new Set<string>();
  private chunkCoverage = new Map<number, OrderbookHeatmapCoverage>();
  private lastErrorCode: string | undefined = undefined;
  private lastErrorMessage: string | undefined = undefined;
  private lastActiveOnChange = false;
  private readonly statusListeners = new Set<(status: OrderbookHeatmapRuntimeStatus) => void>();
  private inFlight = new Set<AbortController>();
  private readonly shown: HeatmapShownRange = { floor: 0, ceiling: 0, threshold: 0, opacity: 0.85 };
  private rasterCacheDisabledForTest = false;
  /** CE #545: cell-resolution Canvas2D raster for the linear price axis. */
  private cellRaster: HeatmapCellRasterCache | null = null;
  private cellRasterOwnerDoc: Document | null = null;
  private cellRasterDisabledForTest = false;
  private liveTickHeldForTest = false;
  private cellRasterBudgetBytesForTest: number | null = null;
  private readonly liveTimer: ReturnType<typeof setInterval>;
  private readonly unsubscribe: () => void;
  private readonly partsHost = this.createPartsHost();
  private readonly hover = new HeatmapHover(this.partsHost);
  private readonly visibility = new HeatmapVisibility(this.partsHost);
  private readonly autoScale = new HeatmapAutoScale(this.partsHost);
  private readonly gpuMotion = new HeatmapGpuMotion(this.partsHost);
  private readonly screenRaster = new HeatmapScreenRaster(this.partsHost);
  private readonly resident = new HeatmapResidentScene(this.partsHost);
  private readonly gpuCells = new HeatmapGpuCells(this.partsHost);

  constructor(options: OrderbookHeatmapOverlayOptions) {
    this.fetchHeatmap = options.fetch;
    this.hasHistoryMarketFn = options.hasOrderbookHeatmapHistory;
    this.invalidate = options.invalidate;
    this.invalidateHover = options.invalidateHover ?? options.invalidate;
    this.getMarket = options.getMarket;
    this.getPanelId = options.getPanelId;
    this.getIntervalMs = options.getIntervalMs;
    const initialIntervalMs = this.getIntervalMs?.();
    if (typeof initialIntervalMs === "number" && Number.isFinite(initialIntervalMs) && initialIntervalMs > 0) {
      this.currentTier = heatmapTierFor(initialIntervalMs);
    }
    this.isReplayActive = options.isReplayActive ?? (() => false);
    this.getReplayTime = options.getReplayTime;
    this.wasReplayActive = this.isReplayActive();
    this.now = options.now ?? Date.now;
    this.subscribeLiveTail = options.subscribeLiveTail;
    this.liveDebounceMs = Math.max(50, options.liveDebounceMs ?? DEFAULT_LIVE_DEBOUNCE_MS);
    this.hardMaxBars = Math.max(16, Math.floor(options.hardMaxBars ?? OrderbookHeatmapOverlay.HARD_MAX_TOTAL_BARS));
    this.hardMaxCells = Math.max(256, Math.floor(options.hardMaxCells ?? OrderbookHeatmapOverlay.HARD_MAX_TOTAL_CELLS));
    this.hardMaxCachedChunks = Math.max(
      OrderbookHeatmapOverlay.MAX_CACHED_CHUNKS,
      Math.floor(options.hardMaxCachedChunks ?? OrderbookHeatmapOverlay.HARD_MAX_CACHED_CHUNKS),
    );
    this.lastMarket = this.getMarket();
    this.lastActiveOnChange = this.isCurrentlyActive();
    this.unsubscribe = orderbookHeatmapSettingsSource().onChange(() => {
      const nextSettings = this.trySettings();
      const isActive = nextSettings !== null && this.activeFor(nextSettings);
      const wasActive = this.lastActiveOnChange;
      this.lastActiveOnChange = isActive;

      if (!isActive) {
        if (nextSettings?.mode === "custom") {
          if (this.dataKey !== "") this.reset("");
          else this.releaseRasterCache();
        } else {
          for (const controller of this.inFlight) controller.abort();
          this.inFlight.clear();
          this.hover.abortAll();
          for (const [chunkStart, state] of this.chunks) {
            if (state.status !== "ready") this.chunks.delete(chunkStart);
          }
          this.lastErrorCode = undefined;
          this.lastErrorMessage = undefined;
          this.releaseRasterCache();
        }
        this.syncLiveTailSubscription();
        if (wasActive) {
          this.invalidate();
          this.emitStatus();
        }
        return;
      }

      if (this.currentTier) {
        const nextStep = this.resolveBucketStep(nextSettings);
        const nextKey = this.dataKeyFor(nextSettings, this.currentTier, nextStep);
        if (nextKey !== this.dataKey) {
          this.applyBucketStepChangeOrReset(nextKey, nextStep, nextSettings, this.currentTier);
        }
        this.syncCanonicalTailProjection(nextSettings, this.currentTier);
      }
      this.syncLiveTailSubscription();
      this.invalidate();
      this.emitStatus();
    });

    this.syncLiveTailSubscription();

    // Redraws pull the live tail; this keeps it moving on a quiet chart when live tail subscription is inactive/idle.
    this.liveTimer = setInterval(() => {
      if (!this.active() || this.isReplayActive() || this.visibility.isObservedCanvasHidden()) return;
      const now = this.now();
      // If live-tail push/invalidation is active and healthy, suppress unconditional timer redraws
      if (this.isLiveTailHealthy(now)) return;
      if (this.liveTickHeldForTest) {
        incrementPerformanceCounter("chart.cpu.heatmap.liveTick.heldForTest");
        return;
      }
      this.invalidate();
    }, LIVE_TICK_MS);
  }

  /** The live view of this overlay that its parts read; each part declares the members it needs. */
  private createPartsHost(): HeatmapAutoScaleHost
    & HeatmapGpuCellsHost
    & HeatmapGpuMotionHost
    & HeatmapHoverHost
    & HeatmapResidentSceneHost
    & HeatmapScreenRasterHost
    & HeatmapVisibilityHost {
    const overlay = this;
    return {
      shown: overlay.shown,
      get disposed() { return overlay.disposed; },
      get dataKey() { return overlay.dataKey; },
      get settings() { return overlay.settings; },
      get bars() { return overlay.bars; },
      get barsRevision() { return overlay.barsRevision; },
      get historicalBarsRevision() { return overlay.historicalBarsRevision; },
      get fetchHeatmap() { return overlay.fetchHeatmap; },
      get autoScale() { return overlay.autoScale; },
      get gpuMotion() { return overlay.gpuMotion; },
      get rasterCacheDisabledForTest() { return overlay.rasterCacheDisabledForTest; },
      now: () => overlay.now(),
      beginFrame: (series, range) => overlay.beginFrame(series, range),
      getMarket: () => overlay.getMarket(),
      hasHistoryMarket: (market) => overlay.hasHistoryMarket(market),
      active: () => overlay.active(),
      isReplayActive: () => overlay.isReplayActive(),
      getReplayTime: () => overlay.activeReplayTime(),
      isViewportMoving: () => overlay.screenRaster.isViewportMoving(),
      paletteSpecFor: (palette) => overlay.paletteSpecFor(palette),
      baseRequest: (tier) => overlay.baseRequest(tier),
      subBarTimesFor: (series, tier) => overlay.subBarTimesFor(series, tier),
      dataRevisionPartForRange: (series, last, replay) => overlay.dataRevisionPartForRange(series, last, replay),
      frameCacheKey: (view, series, frame) => overlay.frameCacheKey(view, series, frame),
      forEachVisibleCell: (...args) => overlay.forEachVisibleCell(...args),
      invalidate: () => overlay.invalidate(),
      invalidateHover: () => overlay.invalidateHover(),
      releaseRasterCache: () => overlay.releaseRasterCache(),
    };
  }

  /** Shared settings with the mode saved for the chart's current pair (and panel, if any). */
  private get settings(): OrderbookHeatmapSettings {
    return orderbookHeatmapSettingsSource().settingsFor(this.getMarket(), this.getPanelId?.());
  }

  private trySettings(): OrderbookHeatmapSettings | null {
    try {
      return orderbookHeatmapSettingsSource().settingsFor(this.getMarket(), this.getPanelId?.());
    } catch {
      return null;
    }
  }

  /**
   * Price bucket step the heatmap groups levels into for this series, or 0 when no heatmap
   * settings are available. Used by the order book profile so both share one grid.
   */
  currentBucketStep(series?: FootprintSeries): number {
    const settings = this.trySettings();
    if (!settings) return 0;
    const step = this.resolveBucketStep(settings, series);
    return Number.isFinite(step) && step > 0 ? step : 0;
  }

  /** Whether the settings show the heatmap on the current market. */
  isCurrentlyActive(): boolean {
    const settings = this.trySettings();
    return settings !== null && this.activeFor(settings);
  }

  private hasHistoryMarket(market: string): boolean {
    return hasOrderbookHeatmapHistoryForMarket(market, this.hasHistoryMarketFn);
  }

  private resolveBucketStep(settings: OrderbookHeatmapSettings, series?: FootprintSeries): number {
    if (Number.isFinite(settings.bucketStep) && settings.bucketStep > 0) {
      return settings.bucketStep;
    }
    const multiplier = settings.bucketStepMultiplier ?? 1;
    if (series && series.length > 0) {
      const lastBar = series.at(series.length - 1);
      if (lastBar) {
        const lastPrice = lastBar.close;
        const priceStep = series.config.priceStep;
        if (
          !(this.resolvedRelativeBucketStep > 0)
          || this.resolvedRelativeBucketMultiplier !== multiplier
          || this.resolvedRelativePriceStep !== priceStep
          || shouldRecalculateRelativeBucketStep(this.relativeStepAnchorPrice, lastPrice, 0.2)
        ) {
          this.relativeStepAnchorPrice = lastPrice;
          this.resolvedRelativeBucketMultiplier = multiplier;
          this.resolvedRelativePriceStep = priceStep;
          this.resolvedRelativeBucketStep = computeRelativeHeatmapBucketStep({
            lastPrice,
            priceStep,
            multiplier,
          });
        }
      }
      if (this.resolvedRelativeBucketStep > 0) return this.resolvedRelativeBucketStep;
    } else if (
      this.relativeStepAnchorPrice > 0
      && this.resolvedRelativePriceStep > 0
      && this.resolvedRelativeBucketMultiplier !== multiplier
    ) {
      this.resolvedRelativeBucketMultiplier = multiplier;
      this.resolvedRelativeBucketStep = computeRelativeHeatmapBucketStep({
        lastPrice: this.relativeStepAnchorPrice,
        priceStep: this.resolvedRelativePriceStep,
        multiplier,
      });
    }
    return this.resolvedRelativeBucketStep > 0 ? this.resolvedRelativeBucketStep : 1;
  }

  private liveTailKeyFor(market: string, settings: OrderbookHeatmapSettings | null): string {
    if (!settings) return `${market}|unconfigured`;
    if (settings.mode === "custom") return `${market}|canonical`;
    const step = this.resolveBucketStep(settings);
    return `${market}|${settings.mode}|${settings.unit}|${step}|${activeOrderbookHeatmapThreshold(settings)}`;
  }

  /** Synchronizes the active live-tail subscription with current market and heatmap settings. */
  private syncLiveTailSubscription(): void {
    if (this.disposed) return;
    const market = this.getMarket();
    const settings = this.trySettings();
    const customSources = settings?.mode === "custom"
      ? normalizeOrderbookHeatmapSources(settings.customSources ?? [])
      : [];
    const customDisabled = settings?.mode === "custom" && customSources.length === 0;
    const modeDisabled = settings?.mode === "off" || customDisabled;
    if (!settings || modeDisabled || !isOrderbookHeatmapMarket(market)) {
      this.releaseRasterCache();
    }
    if (settings?.mode !== "custom" || customDisabled) {
      this.canonicalTailBars.clear();
      this.canonicalProjectionKey = "";
    }
    if (!this.subscribeLiveTail) return;
    if (modeDisabled) {
      this.liveTailGeneration++;
      this.unsubscribeLiveTail?.();
      this.unsubscribeLiveTail = null;
      if (this.liveDebounceTimer) {
        clearTimeout(this.liveDebounceTimer);
        this.liveDebounceTimer = null;
      }
      this.lastLiveEventAt = 0;
      this.liveTailRequestKey = "";
      return;
    }
    const key = this.liveTailKeyFor(market, settings);
    if (key === this.liveTailRequestKey && this.unsubscribeLiveTail !== null) return;

    this.canonicalTailBars.clear();
    this.canonicalProjectionKey = "";
    this.liveTailGeneration++;
    const generation = this.liveTailGeneration;
    this.unsubscribeLiveTail?.();
    this.unsubscribeLiveTail = null;
    if (this.liveDebounceTimer) {
      clearTimeout(this.liveDebounceTimer);
      this.liveDebounceTimer = null;
    }
    this.lastLiveEventAt = 0;
    this.liveTailRequestKey = key;

    const parsed = parseMarket(market);
    const panelId = this.getPanelId?.();
    const request: LiveHeatmapTailRequest = settings?.mode === "custom"
      ? {
          market,
          ...(panelId ? { panelId } : {}),
          ...(parsed.base ? { base: parsed.base } : {}),
          source: "canonical",
          bucketStep: 25,
        }
      : {
          market,
          ...(panelId ? { panelId } : {}),
          ...(parsed.base ? { base: parsed.base } : {}),
        };
    if (settings && settings.mode !== "custom") {
      request.bucketStep = this.resolveBucketStep(settings);
      if (settings.mode !== "off" && settings.unit === "usd") {
        request.minQuantityUsd = activeOrderbookHeatmapThreshold(settings);
      }
    }

    const listener = (event?: LiveHeatmapTailEvent): void => {
      if (generation !== this.liveTailGeneration || this.disposed) return;
      if (event?.market && event.market !== market) return;
      this.handleLiveTailEvent(event);
    };
    this.unsubscribeLiveTail = this.subscribeLiveTail(listener, request);
  }

  /** Resets cached data and immediately re-subscribes when the chart switches markets. */
  handleMarketChange(): void {
    if (this.disposed) return;
    this.lastMarket = this.getMarket();
    this.currentTier = null;
    this.relativeStepAnchorPrice = Number.NaN;
    this.resolvedRelativeBucketStep = Number.NaN;
    this.resolvedRelativeBucketMultiplier = Number.NaN;
    this.resolvedRelativePriceStep = Number.NaN;
    this.canonicalTailBars.clear();
    this.reset("");
    this.syncLiveTailSubscription();
  }

  /** Whether the live-tail subscription is actively receiving events. */
  private isLiveTailHealthy(now: number): boolean {
    return Boolean(this.subscribeLiveTail && this.lastLiveEventAt > 0 && now - this.lastLiveEventAt < LIVE_TAIL_IDLE_FALLBACK_MS);
  }

  private canonicalProjectionKeyFor(settings: OrderbookHeatmapSettings, tier: HeatmapTier): string {
    return `${this.dataKeyFor(settings, tier)}|${settings.unit}|${activeOrderbookHeatmapThreshold(settings)}`;
  }

  private projectCanonicalBar(bar: CanonicalHeatmapTailBar, settings: OrderbookHeatmapSettings): OrderbookHeatmapBar {
    const bucketStep = this.resolveBucketStep(settings);
    if (!(bucketStep > 0)) return { t: bar.t, cells: [] };
    const threshold = activeOrderbookHeatmapThreshold(settings);
    const source = settings.mode === "custom" ? "custom" : settings.mode === "single" ? "single" : "aggregated";
    return projectCanonicalHeatmapTailBar(bar, {
      source,
      customSources: settings.customSources,
      bucketStep,
      ...(settings.unit === "btc" ? { minBtc: threshold } : { minUsd: threshold }),
    });
  }

  private estimatedBarCacheBytes(): number {
    return (
      this.bars.size * OrderbookHeatmapOverlay.ESTIMATED_BYTES_PER_BAR +
      this.storedCells * OrderbookHeatmapOverlay.ESTIMATED_BYTES_PER_CELL
    );
  }

  private updateMemoryPeaks(): void {
    if (this.bars.size > this.peakBars) this.peakBars = this.bars.size;
    if (this.storedCells > this.peakCells) this.peakCells = this.storedCells;
    const est = this.estimatedBarCacheBytes();
    if (est > this.peakEstimatedBytes) this.peakEstimatedBytes = est;
  }

  private recomputeStoredCells(): void {
    let total = 0;
    for (const bar of this.bars.values()) {
      total += bar.cells.length;
    }
    this.storedCells = total;
    this.updateMemoryPeaks();
  }

  private indexBarTime(barTime: number, tier: HeatmapTier | null = this.currentTier): void {
    if (!tier) return;
    const chunkStart = heatmapChunkStart(barTime, tier);
    let times = this.chunkBarTimes.get(chunkStart);
    if (!times) {
      times = new Set();
      this.chunkBarTimes.set(chunkStart, times);
    }
    times.add(barTime);
  }

  private deleteBarTime(barTime: number, tier: HeatmapTier | null = this.currentTier): boolean {
    const existing = this.bars.get(barTime);
    this.lodCompactedBarTimes.delete(barTime);
    this.trimmedBarTimes.delete(barTime);
    const removed = this.bars.delete(barTime);
    if (existing) {
      this.storedCells = Math.max(0, this.storedCells - existing.cells.length);
    }
    this.rawLiveBars.delete(barTime);
    this.barProvenance.delete(barTime);
    this.liveBarTimes.delete(barTime);
    if (tier) {
      const chunkStart = heatmapChunkStart(barTime, tier);
      const times = this.chunkBarTimes.get(chunkStart);
      if (times) {
        times.delete(barTime);
        if (times.size === 0) {
          this.chunkBarTimes.delete(chunkStart);
        }
      }
    }
    return removed;
  }

  private deleteBarsInChunk(chunkStart: number, tier: HeatmapTier): number {
    const chunkEnd = heatmapChunkEnd(chunkStart, tier);
    let deleted = 0;
    const indexedTimes = this.chunkBarTimes.get(chunkStart);
    if (indexedTimes) {
      for (const barTime of [...indexedTimes]) {
        if (barTime >= chunkStart && barTime <= chunkEnd) {
          if (this.deleteBarTime(barTime, tier)) deleted++;
        }
      }
      this.chunkBarTimes.delete(chunkStart);
    }
    return deleted;
  }

  private markChunksStaleForTimes(times: Iterable<number>, tier: HeatmapTier | null): void {
    if (!tier) return;
    const seen = new Set<number>();
    for (const t of times) {
      const cs = heatmapChunkStart(t, tier);
      if (seen.has(cs)) continue;
      seen.add(cs);
      const state = this.chunks.get(cs);
      if (state) state.stale = true;
    }
  }

  private mergeStrideGroup(times: readonly number[], start: number, end: number): OrderbookHeatmapCell[] {
    const mergedByPrice = new Map<number, OrderbookHeatmapCell>();
    for (let j = start; j < end; j++) {
      const bar = this.bars.get(times[j]!);
      if (!bar) continue;
      for (const cell of bar.cells) {
        const existing = mergedByPrice.get(cell[0]);
        if (!existing) {
          mergedByPrice.set(cell[0], [cell[0], cell[1], cell[2]]);
        } else {
          if (cell[1] > existing[1]) existing[1] = cell[1];
          if (cell[2] > existing[2]) existing[2] = cell[2];
        }
      }
    }
    return Array.from(mergedByPrice.values()).sort((a, b) => a[0] - b[0]);
  }

  private refreshDegradationFlags(emitOnChange = true): void {
    const prevLod = this.lodActive;
    const prevTrimmed = this.cellsTrimmed;
    const prevDegraded = this.coverageDegraded;

    const underHardBudget =
      this.bars.size <= this.hardMaxBars &&
      this.storedCells <= this.hardMaxCells &&
      this.chunks.size <= this.hardMaxCachedChunks;

    const hasVisibleRange =
      Number.isFinite(this.lastVisibleFromMs) &&
      Number.isFinite(this.lastVisibleToMs) &&
      this.lastVisibleToMs >= this.lastVisibleFromMs;

    let hasVisibleLodBar = false;
    for (const t of this.lodCompactedBarTimes) {
      if (!this.bars.has(t)) {
        this.lodCompactedBarTimes.delete(t);
        continue;
      }
      if (!hasVisibleRange || (t >= this.lastVisibleFromMs && t <= this.lastVisibleToMs)) {
        hasVisibleLodBar = true;
        break;
      }
    }

    let hasVisibleTrimmedBar = false;
    for (const t of this.trimmedBarTimes) {
      if (!this.bars.has(t)) {
        this.trimmedBarTimes.delete(t);
        continue;
      }
      if (!hasVisibleRange || (t >= this.lastVisibleFromMs && t <= this.lastVisibleToMs)) {
        hasVisibleTrimmedBar = true;
        break;
      }
    }

    let hasVisibleStaleOrEvictedChunk = false;
    if (this.currentTier) {
      for (const [chunkStart, state] of this.chunks) {
        if (!state.stale) continue;
        if (!hasVisibleRange) {
          hasVisibleStaleOrEvictedChunk = true;
          break;
        }
        const chunkEnd = heatmapChunkEnd(chunkStart, this.currentTier);
        if (chunkEnd >= this.lastVisibleFromMs && chunkStart <= this.lastVisibleToMs) {
          hasVisibleStaleOrEvictedChunk = true;
          break;
        }
      }
      if (!hasVisibleStaleOrEvictedChunk && this.hardEvictedChunks.size > 0) {
        for (const chunkStart of this.hardEvictedChunks) {
          if (!hasVisibleRange) {
            hasVisibleStaleOrEvictedChunk = true;
            break;
          }
          const chunkEnd = heatmapChunkEnd(chunkStart, this.currentTier);
          if (chunkEnd >= this.lastVisibleFromMs && chunkStart <= this.lastVisibleToMs) {
            hasVisibleStaleOrEvictedChunk = true;
            break;
          }
        }
      }
    }

    if (underHardBudget && !hasVisibleLodBar && !hasVisibleTrimmedBar && !hasVisibleStaleOrEvictedChunk) {
      this.lodActive = false;
      this.lodStride = 1;
      this.cellsTrimmed = false;
      this.cellTrimMaxPerBar = 0;
      this.coverageDegraded = false;
    } else {
      this.lodActive = this.lodCompactedBarTimes.size > 0;
      if (!this.lodActive) this.lodStride = 1;
      this.cellsTrimmed = this.trimmedBarTimes.size > 0;
      if (!this.cellsTrimmed) this.cellTrimMaxPerBar = 0;
    }

    if (
      emitOnChange &&
      (prevLod !== this.lodActive || prevTrimmed !== this.cellsTrimmed || prevDegraded !== this.coverageDegraded)
    ) {
      this.emitStatus();
    }
  }

  private mergeIntoBars(
    bars: readonly OrderbookHeatmapBar[],
    provenance?: HeatmapBarProvenanceEntry,
  ): OrderbookHeatmapBar[] {
    const prevSize = this.bars.size;
    const touched = new Set<number>();
    let prevCells = 0;
    for (const bar of bars) {
      if (touched.has(bar.t)) continue;
      touched.add(bar.t);
      this.lodCompactedBarTimes.delete(bar.t);
      this.trimmedBarTimes.delete(bar.t);
      const existing = this.bars.get(bar.t);
      if (existing) prevCells += existing.cells.length;
    }
    const changed = mergeHeatmapBarsWithDiff(this.bars, bars);
    let nextCells = 0;
    for (const t of touched) {
      const updated = this.bars.get(t);
      if (updated) nextCells += updated.cells.length;
    }
    this.storedCells = Math.max(0, this.storedCells - prevCells + nextCells);
    this.updateMemoryPeaks();
    for (const bar of bars) {
      this.indexBarTime(bar.t);
      if (provenance) {
        this.barProvenance.set(bar.t, { ...provenance });
        if (provenance.source !== "raw-live") {
          this.rawLiveBars.delete(bar.t);
        }
      }
    }
    if (this.bars.size !== prevSize) {
      this.barKeysRevision++;
    }
    return changed;
  }

  private bumpBarsRevision(bars?: readonly OrderbookHeatmapBar[], allowLiveOnly = false): void {
    if (bars !== undefined && bars.length === 0) return;
    let minChangedTime = Number.POSITIVE_INFINITY;
    let maxChangedTime = Number.NEGATIVE_INFINITY;
    if (bars !== undefined) {
      for (const bar of bars) {
        if (bar.t < minChangedTime) minChangedTime = bar.t;
        if (bar.t > maxChangedTime) maxChangedTime = bar.t;
      }
    }
    if (
      allowLiveOnly &&
      this.lastSeriesLiveBarTime > Number.NEGATIVE_INFINITY &&
      bars !== undefined
    ) {
      this.barsRevision++;
      if (bars.every((bar) => bar.t >= this.lastSeriesLiveBarTime)) {
        this.resident.noteTail(minChangedTime);
        return;
      }
      if (
        this.currentTier &&
        minChangedTime >= this.lastSeriesLiveBarTime - 8 * this.currentTier.periodMs
      ) {
        this.resident.noteTail(minChangedTime);
        this.historicalBarsRevision++;
        return;
      }
    }
    this.barsRevision++;
    this.historicalBarsRevision++;
    if (bars !== undefined) this.resident.noteRange(minChangedTime, maxChangedTime);
    else this.resident.noteRebuild();
  }

  /** Stored bars in these time ranges were evicted; the bars around them are unchanged. */
  private bumpEvictedBars(ranges: ReadonlyArray<readonly [number, number]>): void {
    this.barsRevision++;
    this.historicalBarsRevision++;
    for (const [from, to] of ranges) this.resident.noteRange(from, to);
  }

  private reprojectCanonicalTailBars(
    settings: OrderbookHeatmapSettings,
    tier: HeatmapTier,
    extraChangedBars: readonly OrderbookHeatmapBar[] = [],
    allowLiveOnly = true,
  ): void {
    if (this.canonicalTailBars.size === 0) {
      this.bumpBarsRevision(extraChangedBars, allowLiveOnly);
      return;
    }
    const projected: OrderbookHeatmapBar[] = [];
    for (const bar of this.canonicalTailBars.values()) {
      projected.push(this.projectCanonicalBar(bar, settings));
    }
    const reprojectedChanged = this.mergeIntoBars(projected, { source: "canonical-tail", bucketStep: 25 });
    this.canonicalProjectionKey = this.canonicalProjectionKeyFor(settings, tier);
    const threshold = activeOrderbookHeatmapThreshold(settings);
    this.resident.raiseCoverage(threshold);
    let combinedChanged: readonly OrderbookHeatmapBar[];
    if (extraChangedBars.length === 0) {
      combinedChanged = reprojectedChanged;
    } else if (reprojectedChanged.length === 0) {
      combinedChanged = extraChangedBars;
    } else {
      const seenTimes = new Set<number>();
      const merged: OrderbookHeatmapBar[] = [];
      for (const bar of extraChangedBars) {
        if (seenTimes.has(bar.t)) continue;
        seenTimes.add(bar.t);
        merged.push(bar);
      }
      for (const bar of reprojectedChanged) {
        if (seenTimes.has(bar.t)) continue;
        seenTimes.add(bar.t);
        merged.push(bar);
      }
      combinedChanged = merged;
    }
    this.bumpBarsRevision(combinedChanged, allowLiveOnly);
  }

  private syncCanonicalTailProjection(settings: OrderbookHeatmapSettings, tier: HeatmapTier): void {
    if (
      settings.mode !== "custom"
      || (isOrderbookHeatmapHistoryMarket(this.getMarket()) && tier.name !== "1m")
      || this.canonicalTailBars.size === 0
    ) {
      return;
    }
    const nextKey = this.canonicalProjectionKeyFor(settings, tier);
    if (nextKey === this.canonicalProjectionKey) return;
    this.reprojectCanonicalTailBars(settings, tier);
  }

  private activeReplayTime(): number | null {
    if (!this.isReplayActive()) return null;
    const t = this.getReplayTime?.();
    return typeof t === "number" && Number.isFinite(t) ? t : null;
  }

  private isFutureForReplay(barTime: number, tier: HeatmapTier): boolean {
    if (!this.isReplayActive()) return false;
    const replayTime = this.activeReplayTime();
    if (replayTime !== null) return barTime >= replayTime;
    if (Number.isFinite(this.lastSeriesLiveBarTime)) {
      return barTime >= this.lastSeriesLiveBarTime + tier.periodMs;
    }
    return false;
  }

  private hasDeferredReplayBars(): boolean {
    return (
      this.replayDeferredRestBars.size > 0
      || this.replayDeferredLiveBars.size > 0
      || this.replayDeferredRawLiveBars.size > 0
      || this.replayDeferredCanonicalBars.size > 0
    );
  }

  private replayUpperExclusive(tier: HeatmapTier | null): number | null {
    const replayTime = this.activeReplayTime();
    if (replayTime !== null) return replayTime;
    if (tier && Number.isFinite(this.lastSeriesLiveBarTime)) return this.lastSeriesLiveBarTime + tier.periodMs;
    return null;
  }

  private deferRestBarForReplay(bar: OrderbookHeatmapBar, provenance: HeatmapBarProvenanceEntry): void {
    this.replayDeferredRestBars.set(bar.t, { bar, provenance });
    const evicted = trimDeferredReplayBars(this.replayDeferredRestBars, this.hardMaxBars);
    if (evicted.length > 0) this.markChunksStaleForTimes(evicted, this.currentTier);
  }

  private trimBoundedMap<V>(map: Map<number, V>, maxEntries: number): void {
    while (map.size > maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  private deferLiveBarForReplay(
    bar: OrderbookHeatmapBar,
    rawBar?: OrderbookHeatmapBar,
    canonicalBar?: CanonicalHeatmapTailBar,
  ): void {
    this.replayDeferredLiveBars.set(bar.t, bar);
    this.trimBoundedMap(this.replayDeferredLiveBars, MAX_LIVE_TAIL_BARS);
    if (rawBar) {
      this.replayDeferredRawLiveBars.set(rawBar.t, rawBar);
      this.trimBoundedMap(this.replayDeferredRawLiveBars, MAX_LIVE_TAIL_BARS);
    }
    if (canonicalBar) {
      this.replayDeferredCanonicalBars.set(canonicalBar.t, canonicalBar);
      this.trimBoundedMap(this.replayDeferredCanonicalBars, MAX_LIVE_TAIL_BARS);
    }
  }

  /** Synchronizes replay transitions: hides future bars on rewind, reveals due bars as replay advances, and flushes all on exit. */
  syncReplayState(notify = true): void {
    if (this.disposed) return;
    const replayActive = this.isReplayActive();
    const wasActive = this.wasReplayActive;
    this.wasReplayActive = replayActive;
    if (!replayActive) {
      this.lastReplayUpperExclusive = null;
      if (wasActive || this.hasDeferredReplayBars()) this.flushDeferredReplayBars(notify);
      return;
    }
    const tier = this.currentTier ?? (this.getIntervalMs ? heatmapTierFor(this.getIntervalMs()) : null);
    const upper = this.replayUpperExclusive(tier);
    if (upper === null || (wasActive && upper === this.lastReplayUpperExclusive)) return;
    const prevUpper = this.lastReplayUpperExclusive;
    this.lastReplayUpperExclusive = upper;
    let mutated = false;
    if (!wasActive || prevUpper === null || upper < prevUpper) mutated = this.hideFutureBarsForReplay(upper, tier) || mutated;
    if (this.hasDeferredReplayBars() && (prevUpper === null || upper > prevUpper)) mutated = this.revealDeferredReplayBars(upper, tier) || mutated;
    if (mutated && notify) this.invalidate();
  }

  private hideFutureBarsForReplay(upperExclusive: number, tier: HeatmapTier | null): boolean {
    const toHide: number[] = [];
    for (const t of this.bars.keys()) {
      if (t >= upperExclusive) toHide.push(t);
    }
    if (toHide.length === 0) return false;
    const fallbackStep = this.resolveBucketStep(this.settings);
    for (const t of toHide) {
      const bar = this.bars.get(t);
      if (!bar) continue;
      if (this.liveBarTimes.has(t)) {
        this.deferLiveBarForReplay(bar, this.rawLiveBars.get(t), this.canonicalTailBars.get(t));
      } else {
        this.deferRestBarForReplay(bar, this.barProvenance.get(t) ?? { source: "rest-chunk", bucketStep: fallbackStep });
      }
      this.deleteBarTime(t, tier);
    }
    this.barKeysRevision++;
    this.bumpBarsRevision();
    this.autoScale.invalidate();
    return true;
  }

  private revealDeferredReplayBars(upperExclusive: number, tier: HeatmapTier | null): boolean {
    let changedCount = 0;
    const revealed: OrderbookHeatmapBar[] = [];
    const settings = this.settings;
    const isBuiltInHistory = isOrderbookHeatmapHistoryMarket(this.getMarket());
    const currentStep = !isBuiltInHistory ? this.resolveBucketStep(settings) : 0;
    for (const entry of takeDueDeferredBars(this.replayDeferredRestBars, upperExclusive)) {
      const restBar = currentStep > 0 ? rebucketHeatmapBar(entry.bar, currentStep) : entry.bar;
      changedCount += this.mergeIntoBars([restBar], entry.provenance).length;
      revealed.push(restBar);
    }
    const liveToMerge = takeDueDeferredBars(this.replayDeferredLiveBars, upperExclusive);
    for (const raw of takeDueDeferredBars(this.replayDeferredRawLiveBars, upperExclusive)) this.rawLiveBars.set(raw.t, raw);
    const dueCanonical = takeDueDeferredBars(this.replayDeferredCanonicalBars, upperExclusive);
    const canonicalTimes = new Set(dueCanonical.map((cBar) => cBar.t));
    for (const cBar of dueCanonical) {
      this.canonicalTailBars.set(cBar.t, cBar);
      if (settings.mode === "custom") liveToMerge.push(this.projectCanonicalBar(cBar, settings));
    }
    if (liveToMerge.length > 0) {
      const prov: HeatmapBarProvenanceEntry = dueCanonical.length > 0 && settings.mode === "custom"
        ? { source: "canonical-tail", bucketStep: 25 }
        : isBuiltInHistory ? { source: "rest-chunk", bucketStep: this.resolveBucketStep(settings) } : { source: "raw-live", bucketStep: 0 };
      const byTime = new Map<number, OrderbookHeatmapBar>();
      for (const b of liveToMerge) byTime.set(b.t, currentStep > 0 && !canonicalTimes.has(b.t) ? rebucketHeatmapBar(this.rawLiveBars.get(b.t) ?? b, currentStep) : b);
      const unique = Array.from(byTime.values());
      changedCount += this.mergeIntoBars(unique, prov).length;
      for (const b of unique) { this.liveBarTimes.add(b.t); revealed.push(b); }
      if (dueCanonical.length > 0 && settings.mode === "custom" && tier) {
        this.trimBoundedMap(this.canonicalTailBars, MAX_LIVE_TAIL_BARS);
        this.canonicalProjectionKey = this.canonicalProjectionKeyFor(settings, tier);
      }
    }
    if (revealed.length === 0) return false;
    this.bumpBarsRevision(revealed, true);
    this.autoScale.invalidate();
    return changedCount > 0;
  }

  private flushDeferredReplayBars(notify = true): void {
    if (!this.hasDeferredReplayBars()) return;
    const tier = this.currentTier ?? (this.getIntervalMs ? heatmapTierFor(this.getIntervalMs()) : null);
    if (!tier) return;
    this.currentTier = tier;
    const hadBarsBefore = this.bars.size > 0;
    const mutated = this.revealDeferredReplayBars(Number.POSITIVE_INFINITY, tier);
    const evicted = this.evictStaleLiveBars(tier);
    if (!hadBarsBefore && this.bars.size > 0) this.emitStatus();
    if (notify && (mutated || evicted)) this.invalidate();
  }

  /** Handles incoming transport-agnostic live-tail invalidation or bars push. */
  handleLiveTailEvent(event?: LiveHeatmapTailEvent): void {
    if (this.disposed || !this.active()) return;
    this.syncReplayState();
    const currentMarket = this.getMarket();
    if (event?.market && event.market !== currentMarket) return;

    // Direct push: history markets only accept 1m live-tail bars so coarse REST tiers (>= 5m) stay uncontaminated;
    // non-BTC browser markets snap incoming live bars to the active chart tier slot.
    if (event?.bars !== undefined || event?.canonicalBars !== undefined) {
      if (!this.currentTier && this.getIntervalMs) {
        const intervalMs = this.getIntervalMs();
        if (Number.isFinite(intervalMs) && intervalMs > 0) {
          this.currentTier = heatmapTierFor(intervalMs);
        }
      }
      if (!this.currentTier) return;
      const isBuiltInHistoryMarket = isOrderbookHeatmapHistoryMarket(currentMarket);
      if (isBuiltInHistoryMarket && this.currentTier.name !== "1m") return;
      const settings = this.settings;
      const replayActive = this.isReplayActive();
      const now = this.now();
      let barsToMerge = event.bars;
      let mergeProvenance: HeatmapBarProvenanceEntry | undefined;
      const periodMs = this.currentTier.periodMs;
      if (barsToMerge === undefined && event.canonicalBars !== undefined) {
        const projectedIncoming: OrderbookHeatmapBar[] = [];
        for (const rawBar of event.canonicalBars) {
          const snappedT = isBuiltInHistoryMarket ? rawBar.t : Math.floor(rawBar.t / periodMs) * periodMs;
          const bar = snappedT === rawBar.t ? rawBar : { ...rawBar, t: snappedT };
          const projected = this.projectCanonicalBar(bar, settings);
          if (replayActive && this.isFutureForReplay(snappedT, this.currentTier)) {
            this.deferLiveBarForReplay(projected, undefined, bar);
            continue;
          }
          this.canonicalTailBars.set(snappedT, bar);
          projectedIncoming.push(projected);
        }
        this.trimBoundedMap(this.canonicalTailBars, MAX_LIVE_TAIL_BARS);
        barsToMerge = projectedIncoming;
        if (barsToMerge.length === 0) return;
        this.canonicalProjectionKey = this.canonicalProjectionKeyFor(settings, this.currentTier);
        mergeProvenance = { source: "canonical-tail", bucketStep: 25 };
      } else if (barsToMerge && !isBuiltInHistoryMarket) {
        const hasStep =
          (Number.isFinite(settings.bucketStep) && settings.bucketStep > 0)
          || this.resolvedRelativeBucketStep > 0;
        const resolvedStep = hasStep ? this.resolveBucketStep(settings) : 0;
        const alignedByTime = new Map<number, OrderbookHeatmapBar>();
        for (const bar of barsToMerge) {
          const snappedT = Math.floor(bar.t / periodMs) * periodMs;
          const rawBar = snappedT === bar.t ? bar : { t: snappedT, cells: bar.cells };
          const normalized = resolvedStep > 0
            ? rebucketHeatmapBar(rawBar, resolvedStep)
            : rawBar;
          if (replayActive && this.isFutureForReplay(snappedT, this.currentTier)) {
            this.deferLiveBarForReplay(normalized, rawBar);
            continue;
          }
          this.rawLiveBars.set(snappedT, rawBar);
          alignedByTime.set(snappedT, normalized);
        }
        barsToMerge = Array.from(alignedByTime.values());
        if (barsToMerge.length === 0) return;
        mergeProvenance = { source: "raw-live", bucketStep: 0 };
      } else if (barsToMerge) {
        const immediateBars: OrderbookHeatmapBar[] = [];
        for (const bar of barsToMerge) {
          if (replayActive && this.isFutureForReplay(bar.t, this.currentTier)) {
            this.deferLiveBarForReplay(bar);
            continue;
          }
          immediateBars.push(bar);
        }
        barsToMerge = immediateBars;
        if (barsToMerge.length === 0) return;
        mergeProvenance = { source: "rest-chunk", bucketStep: this.resolveBucketStep(settings) };
      }
      if (this.dataKey === "") {
        this.dataKey = this.dataKeyFor(settings, this.currentTier);
      }
      this.lastLiveEventAt = now;
      if (this.liveDebounceTimer) {
        clearTimeout(this.liveDebounceTimer);
        this.liveDebounceTimer = null;
      }
      if (barsToMerge && barsToMerge.length > 0) {
        const hadBarsBefore = this.bars.size > 0;
        const changed = this.mergeIntoBars(barsToMerge, mergeProvenance);
        for (const bar of barsToMerge) {
          this.liveBarTimes.add(bar.t);
        }
        this.bumpBarsRevision(changed, true);
        const evicted = this.evictStaleLiveBars(this.currentTier);
        // Mark current live chunk as refreshed if loaded
        if (!replayActive) {
          const liveChunkStart = heatmapChunkStart(now, this.currentTier);
          const existing = this.chunks.get(liveChunkStart);
          if (existing && existing.status === "ready") {
            existing.fetchedAt = now;
          }
        }
        if (!hadBarsBefore && this.bars.size > 0) {
          this.emitStatus();
        }
        if (changed.length > 0 || evicted) this.invalidate();
      }
      return;
    }

    // Invalidation signal without bars (Stage 1 health ping): suppress live refresh during replay
    if (this.isReplayActive()) return;
    this.lastLiveEventAt = this.now();
    this.scheduleLiveTailRefresh();
  }

  /** Public seam: triggers a live-tail invalidation or push. */
  invalidateLiveTail(event?: LiveHeatmapTailEvent): void {
    this.handleLiveTailEvent(event);
  }

  /** Public seam: directly merges live-tail bars. */
  applyLiveTailBars(bars: OrderbookHeatmapBar[], market?: string): void {
    this.handleLiveTailEvent({ market, bars });
  }

  /** Public DOM-free seam: ingests a pre-fetched heatmap history chunk in worker/headless mode. */
  ingestWorkerHeatmapChunk(
    response: Pick<OrderbookHeatmapResponse, "bars"> & Partial<OrderbookHeatmapResponse>,
  ): number {
    if (this.disposed || !this.active()) return 0;
    const settings = this.settings;
    this.currentTier ??= this.workerTierFor(response.resolution);
    if (this.dataKey === "") {
      this.dataKey = this.dataKeyFor(settings, this.currentTier);
    }
    if (response.bars.length === 0) return 0;
    const hadBarsBefore = this.bars.size > 0;
    const resolvedStep =
      response.bucketStep !== undefined && Number.isFinite(response.bucketStep) && response.bucketStep > 0
        ? response.bucketStep
        : this.resolveBucketStep(settings);
    const changed = this.mergeIntoBars(response.bars, { source: "worker-chunk", bucketStep: resolvedStep });
    const evicted = this.evictExcessWorkerBars();
    this.bumpBarsRevision(changed, true);
    if (!hadBarsBefore && this.bars.size > 0) {
      this.emitStatus();
    }
    if (changed.length > 0 || evicted) {
      this.invalidate();
    }
    return changed.length;
  }

  /** Public DOM-free seam: ingests a live heatmap tail push in worker/headless mode. */
  ingestWorkerHeatmapTail(event: LiveHeatmapTailEvent): void {
    if (this.disposed || !this.active()) return;
    this.currentTier ??= this.workerTierFor();
    if (this.dataKey === "") {
      this.dataKey = this.dataKeyFor(this.settings, this.currentTier);
    }
    this.handleLiveTailEvent(event);
    this.evictExcessWorkerBars();
  }

  /** Tier of worker-fed bars: their own resolution, else the chart interval, else the finest. */
  private workerTierFor(resolution?: HeatmapTier["name"]): HeatmapTier {
    const named = HEATMAP_TIERS.find((tier) => tier.name === resolution);
    if (named) return named;
    const intervalMs = this.getIntervalMs?.();
    return heatmapTierFor(intervalMs !== undefined && Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 60_000);
  }

  private evictExcessWorkerBars(): boolean {
    if (
      this.bars.size <= OrderbookHeatmapOverlay.MAX_WORKER_HEATMAP_BARS &&
      this.bars.size <= this.hardMaxBars &&
      this.storedCells <= this.hardMaxCells &&
      this.chunks.size <= this.hardMaxCachedChunks
    ) {
      return false;
    }
    let count = 0;
    if (this.bars.size > OrderbookHeatmapOverlay.MAX_WORKER_HEATMAP_BARS) {
      const target = OrderbookHeatmapOverlay.WORKER_HEATMAP_EVICT_TARGET;
      const toRemove = this.bars.size - target;
      const hasVisible =
        Number.isFinite(this.lastVisibleFromMs) &&
        Number.isFinite(this.lastVisibleToMs) &&
        this.lastVisibleToMs >= this.lastVisibleFromMs;
      const candidates: number[] = [];
      for (const t of this.bars.keys()) {
        if (hasVisible && t >= this.lastVisibleFromMs && t <= this.lastVisibleToMs) continue;
        candidates.push(t);
      }
      if (candidates.length > 0) {
        if (hasVisible) {
          const center = (this.lastVisibleFromMs + this.lastVisibleToMs) * 0.5;
          candidates.sort((a, b) => {
            const distDiff = Math.abs(b - center) - Math.abs(a - center);
            return distDiff !== 0 ? distDiff : a - b;
          });
        } else {
          candidates.sort((a, b) => a - b);
        }
        const limit = Math.min(toRemove, candidates.length);
        for (let i = 0; i < limit; i++) {
          const t = candidates[i]!;
          if (!this.deleteBarTime(t)) continue;
          this.resident.noteRemoved(t, t);
          count++;
        }
        if (count > 0) {
          this.softEvictions += count;
          this.barKeysRevision++;
        }
      }
    }
    const hardCompacted = this.enforceHardMemoryBudget();
    this.refreshDegradationFlags(true);
    return count > 0 || hardCompacted;
  }

  private scheduleLiveTailRefresh(): void {
    if (this.liveDebounceTimer || this.isReplayActive()) return;
    this.liveDebounceTimer = setTimeout(() => {
      this.liveDebounceTimer = null;
      if (!this.active() || this.isReplayActive()) return;
      this.refreshLiveTailOnly();
    }, this.liveDebounceMs);
  }

  /** Re-fetches only the newest tail of the live chunk holding "now"; never drops or re-reads historical chunks. */
  private refreshLiveTailOnly(): void {
    if (!this.active() || this.isReplayActive() || !this.currentTier) return;
    if (!this.hasHistoryMarket(this.getMarket()) || !this.fetchHeatmap) return;
    const tier = this.currentTier;
    const now = this.now();
    const chunkStart = heatmapChunkStart(now, tier);
    const chunkEnd = heatmapChunkEnd(chunkStart, tier);
    const state = this.chunks.get(chunkStart);
    if (state?.status === "loading") return;
    if (this.inFlight.size >= MAX_PARALLEL_CHUNKS) return;
    const threshold = activeOrderbookHeatmapThreshold(this.settings);
    const unit = this.settings.unit;
    const isSameUnit = state?.unit === unit;
    const needsFullRefetch = state?.status === "ready" && (!isSameUnit || state.fullThreshold > threshold);

    const refreshFrom = state?.status === "ready" && !needsFullRefetch
      ? Math.max(chunkStart, Math.floor(now / tier.periodMs) * tier.periodMs - 2 * tier.periodMs)
      : chunkStart;

    const key = this.dataKey;
    const fullThreshold = refreshFrom === chunkStart ? threshold : (state?.fullThreshold ?? threshold);
    const fullUnit = refreshFrom === chunkStart ? unit : (state?.fullUnit ?? unit);
    this.chunks.set(chunkStart, {
      status: "loading",
      fetchedAt: state?.fetchedAt ?? 0,
      threshold,
      unit,
      fullThreshold,
      fullUnit,
      ...(state?.stale ? { stale: true } : {}),
    });
    const controller = new AbortController();
    this.inFlight.add(controller);
    this.fetchHeatmap({
      ...this.baseRequest(tier),
      ...this.thresholdParams(),
      from: refreshFrom,
      to: chunkEnd,
    }, controller.signal).then((response) => {
      if (key !== this.dataKey || controller.signal.aborted) return;
      const chunkStep =
        response.bucketStep !== undefined && Number.isFinite(response.bucketStep) && response.bucketStep > 0
          ? response.bucketStep
          : this.resolveBucketStep(this.settings);
      const changed = this.mergeIntoBars(response.bars, { source: "rest-chunk", bucketStep: chunkStep });
      this.recordChunkCoverage(chunkStart, response);
      const liveSettings = this.settings;
      let dataChanged = changed.length > 0;
      if (liveSettings.mode === "custom" && tier.name === "1m" && this.canonicalTailBars.size > 0 && this.isLiveTailHealthy(this.now())) {
        const prevRev = this.barsRevision;
        this.reprojectCanonicalTailBars(liveSettings, tier, changed, refreshFrom > chunkStart);
        dataChanged = dataChanged || this.barsRevision !== prevRev;
      } else {
        this.bumpBarsRevision(changed, refreshFrom > chunkStart);
      }
      this.chunks.set(chunkStart, {
        status: "ready",
        fetchedAt: this.now(),
        threshold,
        unit,
        fullThreshold,
        fullUnit,
        // A tail read leaves the compacted part as it was; only a full read restores it.
        stale: refreshFrom > chunkStart && Boolean(this.chunks.get(chunkStart)?.stale),
      });
      this.evictStaleChunks(tier);
      if (dataChanged || state?.status !== "ready") this.invalidate();
    }, () => {
      if (key !== this.dataKey || controller.signal.aborted) return;
      this.chunks.set(chunkStart, {
        status: state?.status === "ready" ? "ready" : "error",
        fetchedAt: this.now(),
        threshold: state?.threshold ?? threshold,
        unit: state?.unit ?? unit,
        fullThreshold: state?.fullThreshold ?? fullThreshold,
        fullUnit: state?.fullUnit ?? fullUnit,
        stale: Boolean(this.chunks.get(chunkStart)?.stale),
      });
    }).finally(() => {
      this.inFlight.delete(controller);
    });
  }

  dispose(): void {
    this.disposed = true;
    this.liveTailGeneration++;
    clearInterval(this.liveTimer);
    if (this.liveDebounceTimer) clearTimeout(this.liveDebounceTimer);
    this.unsubscribe();
    this.unsubscribeLiveTail?.();
    this.unsubscribeLiveTail = null;
    this.liveTailRequestKey = "";
    this.visibility.release();
    this.canonicalTailBars.clear();
    this.reset("");
    this.autoScale.dispose();
    this.screenRaster.dispose();
    this.statusListeners.clear();
  }

  private activeFor(settings: OrderbookHeatmapSettings): boolean {
    if (settings.mode === "off") return false;
    if (settings.mode === "custom" && normalizeOrderbookHeatmapSources(settings.customSources ?? []).length === 0) {
      return false;
    }
    return isOrderbookHeatmapMarket(this.getMarket());
  }

  private active(): boolean {
    return this.activeFor(this.settings);
  }

  private dataKeyPrefixFor(settings: OrderbookHeatmapSettings, tier: HeatmapTier): string {
    const sourceKey = settings.mode === "custom"
      ? normalizeOrderbookHeatmapSources(settings.customSources ?? []).join(",")
      : "";
    return `${settings.mode}|${sourceKey}|${tier.name}`;
  }

  private dataKeyFor(
    settings: OrderbookHeatmapSettings,
    tier: HeatmapTier,
    bucketStep = this.resolveBucketStep(settings),
  ): string {
    return `${this.dataKeyPrefixFor(settings, tier)}|${bucketStep}`;
  }

  private applyBucketStepChangeOrReset(
    nextKey: string,
    nextStep: number,
    settings: OrderbookHeatmapSettings,
    tier: HeatmapTier,
  ): void {
    const prefix = `${this.dataKeyPrefixFor(settings, tier)}|`;
    if (
      !this.hasHistoryMarket(this.getMarket())
      && this.dataKey.startsWith(prefix)
      && (this.bars.size > 0 || this.rawLiveBars.size > 0 || this.replayDeferredLiveBars.size > 0 || this.replayDeferredRawLiveBars.size > 0)
      && nextStep > 0
    ) {
      // Time-based union over bars ∪ rawLiveBars: prefer rawLiveBars when present so live bars
      // rebucket losslessly without dropping worker chunk / canonical / REST bars lacking raw copies.
      const unionTimes = new Set<number>();
      for (const t of this.bars.keys()) unionTimes.add(t);
      for (const t of this.rawLiveBars.keys()) unionTimes.add(t);
      const sortedUnionTimes = Array.from(unionTimes).sort((a, b) => a - b);
      const nextBars = new Map<number, OrderbookHeatmapBar>();
      this.chunkBarTimes.clear();
      for (const t of sortedUnionTimes) {
        const raw = this.rawLiveBars.get(t);
        const sourceBar = raw ?? this.bars.get(t);
        if (!sourceBar) continue;
        const rebucketedBar = rebucketHeatmapBar(sourceBar, nextStep);
        nextBars.set(t, rebucketedBar);
        this.indexBarTime(t, tier);
        if (raw) {
          this.barProvenance.set(t, { source: "raw-live", bucketStep: 0 });
        } else {
          const prevProv = this.barProvenance.get(t);
          if (prevProv?.source === "canonical-tail" || this.canonicalTailBars.has(t)) {
            this.barProvenance.set(t, { source: "canonical-tail", bucketStep: 25 });
          } else {
            const prevStep = prevProv?.bucketStep ?? 0;
            this.barProvenance.set(t, {
              source: prevProv?.source ?? "worker-chunk",
              bucketStep: prevStep > 0 ? Math.max(prevStep, nextStep) : nextStep,
            });
          }
        }
      }
      this.bars = nextBars;
      this.recomputeStoredCells();
      this.dataKey = nextKey;
      this.hover.dropWindows();
      this.autoScale.invalidate();
      this.gpuMotion.drop();
      this.resident.dropPriceOrigin();
      this.releaseRasterCache();
      this.barKeysRevision++;
      this.evictStaleLiveBars(tier);
      this.bumpBarsRevision();
      this.emitStatus();
      return;
    }
    this.reset(nextKey);
  }

  private reset(key: string): void {
    if (this.liveDebounceTimer) {
      clearTimeout(this.liveDebounceTimer);
      this.liveDebounceTimer = null;
    }
    this.hover.reset();
    this.autoScale.reset();
    this.gpuMotion.reset();
    this.gpuCells.historyCache = null;
    this.resident.reset();
    this.sortedBarTimes = [];
    this.barKeysRevision++;
    this.sortedBarTimesKeysRevision = -1;
    this.lastLiveEventAt = 0;
    for (const controller of this.inFlight) controller.abort();
    this.inFlight.clear();
    this.dataKey = key;
    this.bars = new Map();
    this.rawLiveBars.clear();
    this.lastReplayUpperExclusive = null;
    this.replayDeferredRestBars.clear();
    this.replayDeferredLiveBars.clear();
    this.replayDeferredRawLiveBars.clear();
    this.replayDeferredCanonicalBars.clear();
    this.barProvenance.clear();
    this.chunkBarTimes.clear();
    this.liveBarTimes.clear();
    this.storedCells = 0;
    this.lodActive = false;
    this.lodStride = 1;
    this.coverageDegraded = false;
    this.cellsTrimmed = false;
    this.cellTrimMaxPerBar = 0;
    this.lodCompactedBarTimes.clear();
    this.trimmedBarTimes.clear();
    this.hardEvictedChunks.clear();
    this.canonicalProjectionKey = "";
    this.chunks = new Map();
    this.emptyChunkKeys.clear();
    this.chunkCoverage = new Map();
    this.lastErrorCode = undefined;
    this.lastErrorMessage = undefined;
    this.lastSeriesLiveBarTime = Number.NEGATIVE_INFINITY;
    this.releaseRasterCache();
    this.bumpBarsRevision();
    this.emitStatus();
  }

  private baseRequest(tier: HeatmapTier): Pick<OrderbookHeatmapRequest, "source" | "sources" | "resolution" | "bucketStep"> {
    const settings = this.settings;
    const bucketStep = this.resolveBucketStep(settings);
    if (settings.mode === "custom") {
      return {
        source: "custom",
        sources: normalizeOrderbookHeatmapSources(settings.customSources ?? []),
        resolution: tier.name,
        bucketStep,
      };
    }
    return {
      source: settings.mode === "single" ? "single" : "aggregated",
      resolution: tier.name,
      bucketStep,
    };
  }

  private recordChunkCoverage(chunkStart: number, response: OrderbookHeatmapResponse): void {
    const hasCoverage = response.requestedSources !== undefined
      || response.observedSources !== undefined
      || response.missingSources !== undefined;
    if (!hasCoverage) {
      this.chunkCoverage.delete(chunkStart);
      return;
    }
    this.chunkCoverage.set(chunkStart, {
      requestedSources: normalizeOrderbookHeatmapSources(response.requestedSources ?? []),
      observedSources: normalizeOrderbookHeatmapSources(response.observedSources ?? []),
      missingSources: normalizeOrderbookHeatmapSources(response.missingSources ?? []),
    });
  }

  /** Summarizes requested, observed, and missing sources across active chunk responses. */
  getCoverage(): OrderbookHeatmapCoverage {
    const requested = new Set<string>();
    const observed = new Set<string>();
    const explicitMissing = new Set<string>();
    for (const coverage of this.chunkCoverage.values()) {
      for (const source of coverage.requestedSources) requested.add(source);
      for (const source of coverage.observedSources) observed.add(source);
      for (const source of coverage.missingSources) explicitMissing.add(source);
    }
    const missing = new Set<string>();
    for (const source of requested) {
      if (!observed.has(source)) missing.add(source);
    }
    for (const source of explicitMissing) {
      if (!observed.has(source)) missing.add(source);
    }
    return {
      requestedSources: Array.from(requested).sort(),
      observedSources: Array.from(observed).sort(),
      missingSources: Array.from(missing).sort(),
    };
  }

  /** Returns stored bar resolution provenance and live-tail raw-copy RAM budget accounting. */
  getResolutionProvenance(): OrderbookHeatmapStoredResolutionProvenance {
    return computeHeatmapResolutionProvenance(
      this.bars,
      this.rawLiveBars,
      this.barProvenance,
      this.canonicalTailBars,
      this.liveBarTimes,
      MAX_LIVE_TAIL_CELLS,
    );
  }

  /** Returns current loading, error, and source-coverage status for this overlay instance. */
  getStatus(): OrderbookHeatmapRuntimeStatus {
    const isHistoryMarket = this.hasHistoryMarket(this.getMarket());
    if (!this.isCurrentlyActive()) {
      return {
        state: "idle",
        requestedSources: [],
        observedSources: [],
        missingSources: [],
        hasBars: false,
      };
    }
    let hasLoading = false;
    let hasReady = false;
    let hasError = false;
    for (const chunk of this.chunks.values()) {
      if (chunk.status === "loading") hasLoading = true;
      else if (chunk.status === "ready") hasReady = true;
      else if (chunk.status === "error") hasError = true;
    }
    const state: OrderbookHeatmapRuntimeStatus["state"] = hasLoading
      ? "loading"
      : hasError && !hasReady
        ? "error"
        : hasReady || this.bars.size > 0
          ? "ready"
          : hasError
            ? "error"
            : "idle";
    const coverage = this.getCoverage();
    return {
      state,
      ...(hasError && this.lastErrorCode ? { errorCode: this.lastErrorCode } : {}),
      ...(hasError && this.lastErrorMessage ? { errorMessage: this.lastErrorMessage } : {}),
      requestedSources: coverage.requestedSources,
      observedSources: coverage.observedSources,
      missingSources: coverage.missingSources,
      hasBars: this.bars.size > 0,
      ...(isHistoryMarket
        ? {}
        : {
            sourceKind: "browser" as const,
            sourceLabel: getOrderbookHeatmapBrowserSourceLabel(),
            ...(this.bars.size > 0 ? { storedResolution: this.getResolutionProvenance() } : {}),
          }),
      ...(this.coverageDegraded ? { coverageDegraded: true } : {}),
      ...(this.lodActive ? { lodActive: true } : {}),
      ...(this.cellsTrimmed ? { cellsTrimmed: true } : {}),
    };
  }

  /** Subscribes to status transitions (`loading`, `ready`, `error`, `idle`) and returns an unsubscribe function. */
  subscribeStatus(listener: (status: OrderbookHeatmapRuntimeStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  private emitStatus(): void {
    if (this.statusListeners.size === 0) return;
    const snapshot = this.getStatus();
    for (const listener of [...this.statusListeners]) {
      try {
        listener(snapshot);
      } catch {
        // Listener errors must not disrupt overlay state transitions.
      }
    }
  }

  private thresholdParams(): Pick<OrderbookHeatmapRequest, "minUsd" | "minBtc"> {
    const threshold = activeOrderbookHeatmapThreshold(this.settings);
    return this.settings.unit === "btc" ? { minBtc: threshold } : { minUsd: threshold };
  }

  /** Updates explicit panel visibility; hiding immediately releases the CPU raster cache. */
  setVisible(visible: boolean): void {
    this.visibility.setVisible(visible);
  }

  /** Test-only seam: every WebGL2 GPU frame takes the exact prepare, so cold prepare cost can be measured during motion. */
  setGpuMotionReuseDisabledForTest(disabled: boolean): void {
    this.gpuMotionReuseDisabledForTest = disabled;
    if (disabled) this.gpuMotion.window = null;
  }

  /** Test-only seam: bypasses CPU raster caching so direct painting can be measured on identical viewports. */
  setRasterCacheDisabledForTest(disabled: boolean): void {
    this.rasterCacheDisabledForTest = disabled;
    if (disabled) {
      this.releaseRasterCache();
    }
  }

  /**
   * Test-only seam: the quiet-chart live tick (a redraw every `LIVE_TICK_MS`) does not
   * redraw, so a measured run of frames holds only the frames the test asked for.
   */
  setLiveTickHeldForTest(held: boolean): void {
    this.liveTickHeldForTest = held;
  }

  /** Test-only seam: the Canvas2D cell raster (CE #545) is skipped, so the device-pixel raster draws every frame. */
  setCellRasterDisabledForTest(disabled: boolean): void {
    this.cellRasterDisabledForTest = disabled;
    if (disabled) this.cellRaster?.release();
  }

  /** Test-only seam: byte budget of the Canvas2D cell raster. */
  setCellRasterBudgetBytesForTest(bytes: number | null): void {
    this.cellRasterBudgetBytesForTest = bytes;
    if (bytes !== null) this.cellRaster?.setBudgetBytesForTest(bytes);
  }

  /** Read-only seam / diagnostics: Canvas2D cell raster counters, or null before its first frame. */
  getCellRasterStats(): HeatmapCellRasterStats | null {
    return this.cellRaster?.getStats() ?? null;
  }

  /** Read-only seam / diagnostics: bytes held by the Canvas2D cell raster. */
  reservedCellRasterBytes(): number {
    return this.cellRaster?.reservedBytes() ?? 0;
  }

  /** Test-only seam: draws every cell of bars below 1 px on its own (overlaps blend), to benchmark legacy fillRect. */
  setSubpixelImageDataDisabledForTest(disabled: boolean): void {
    this.screenRaster.subpixelImageDataDisabledForTest = disabled;
  }

  /** Suppresses hover fetches while the pointer is actively dragging the chart. */
  setPointerDragging(active: boolean): void {
    this.hover.setDragging(active);
  }

  /** Releases this overlay's CPU raster memory (screen raster and cell raster) and returns reserved bytes once. */
  releaseRasterCache(): void {
    this.cellRaster?.release();
    this.screenRaster.release();
  }

  /** Returns lightweight CPU raster paint and cache diagnostics for telemetry/tests. */
  getRasterDiagnostics(): {
    imageDataPaints: number;
    fillRectPaints: number;
    lastPaintedCells: number;
    lastFillRectCalls: number;
    totalPaintedCells: number;
    totalFillRectCalls: number;
    cacheHits: number;
    cacheMisses: number;
    motionReuses: number;
    tailPatches: number;
    storedBars: number;
  } {
    return { ...this.screenRaster.stats, storedBars: this.bars.size };
  }

  /** Bytes reserved by this overlay's CPU raster cache canvas. */
  getRasterCacheBytes(): number {
    return this.screenRaster.reservedBytes;
  }

  /** Returns soft vs hard CPU cache bounds, active utilization, and LOD degradation telemetry. */
  getMemoryBudgetTelemetry(): OrderbookHeatmapMemoryBudgetTelemetry {
    return {
      softWorkerTargetBars: OrderbookHeatmapOverlay.WORKER_HEATMAP_EVICT_TARGET,
      hardMaxBars: this.hardMaxBars,
      softLiveMaxCells: MAX_LIVE_TAIL_CELLS,
      hardMaxCells: this.hardMaxCells,
      hardMaxCachedChunks: this.hardMaxCachedChunks,
      storedBars: this.bars.size,
      storedCells: this.storedCells,
      storedChunks: this.chunks.size,
      estimatedBytes: this.estimatedBarCacheBytes(),
      peakBars: this.peakBars,
      peakCells: this.peakCells,
      peakEstimatedBytes: this.peakEstimatedBytes,
      softEvictions: this.softEvictions,
      hardLodCompactions: this.hardLodCompactions,
      lodActive: this.lodActive,
      lodStride: this.lodStride,
      coverageDegraded: this.coverageDegraded,
      cellsTrimmed: this.cellsTrimmed,
      cellTrimPolicy: HEATMAP_CELL_TRIM_POLICY,
      cellTrimMaxPerBar: this.cellTrimMaxPerBar,
    };
  }

  /** Returns auto-scale cache hit/miss and quantile algorithm diagnostics. */
  getAutoScaleDiagnostics(): OrderbookHeatmapAutoScaleDiagnostics {
    return {
      ...this.autoScale.stats,
      visibleFloor: this.shown.floor,
      visibleCeiling: this.shown.ceiling,
    };
  }

  /** Draws cells for the visible bars and requests any chunk they still need. */
  draw(ctx: CanvasRenderingContext2D, view: View, series: FootprintSeries, range: [number, number]): void {
    this.visibility.track(ctx.canvas);
    const hidden = this.visibility.isHidden(ctx.canvas);
    if (hidden) {
      this.releaseRasterCache();
      this.visibility.needsRedrawOnVisible = true;
      this.beginFrame(series, range);
      return;
    }
    this.visibility.needsRedrawOnVisible = false;
    const frame = this.beginFrame(series, range);
    if (!frame) {
      setGpuFeaturePath("heatmap", this.active() ? "cpu-raster" : "off");
      return;
    }
    setGpuFeaturePath("heatmap", "cpu-raster");
    const startedAt = isPerformanceTelemetryEnabled() ? performance.now() : null;
    try {
      if (!this.tryCellRaster(ctx, view, series, frame)) this.screenRaster.draw(ctx, view, series, frame);
      if (this.eventMarkers.length > 0) this.drawMarkers(ctx, view, series, range);
    } finally {
      if (startedAt !== null) recordPerformanceDuration("chart.cpu.heatmap.draw.ms", performance.now() - startedAt);
    }
  }

  /**
   * CE #545: draws the frame from the cell-resolution raster (one drawImage per
   * chunk). Returns false when the view or data needs the device-pixel raster:
   * log axis, non-linear x, a rotated or skewed context, no offscreen canvas,
   * or a frame the cache skipped.
   */
  private tryCellRaster(
    ctx: CanvasRenderingContext2D,
    view: View,
    series: FootprintSeries,
    frame: HeatmapFramePreamble,
  ): boolean {
    if (this.cellRasterDisabledForTest || this.rasterCacheDisabledForTest) return false;
    if (typeof ctx.drawImage !== "function" || typeof ctx.clip !== "function" || typeof ctx.rect !== "function") return false;
    if (typeof view.isLogScale === "function" && view.isLogScale()) return false;
    if (Object.hasOwn(view, "yOfPrice") || Object.hasOwn(view, "priceOfY")) return false;
    if (!Number.isFinite(view.priceTop) || !(view.pricePerPx > 0) || !(view.colWidth > 0)) return false;
    if (typeof view.xOfIndex !== "function") return false;
    const x0 = view.area.left + view.offsetX;
    const x100 = x0 + 100 * view.colWidth;
    const tolerance = 1e-6 * Math.max(1, Math.abs(x0), Math.abs(x100));
    if (Math.abs(view.xOfIndex(0) - x0) > tolerance || Math.abs(view.xOfIndex(100) - x100) > tolerance) return false;
    const transform = typeof ctx.getTransform === "function" ? ctx.getTransform() : null;
    if (transform && (transform.b !== 0 || transform.c !== 0 || !(transform.a > 0) || !(transform.d > 0))) return false;
    const ownerDoc = getCanvasOwnerDocument(ctx.canvas);
    if (!canCreateScratchCanvas(ownerDoc)) return false;
    this.cellRasterOwnerDoc = ownerDoc;
    if (!this.cellRaster) {
      this.cellRaster = new HeatmapCellRasterCache((width, height) => this.createCellRasterBitmap(width, height));
      if (this.cellRasterBudgetBytesForTest !== null) this.cellRaster.setBudgetBytesForTest(this.cellRasterBudgetBytesForTest);
    }
    const scene = this.resident.build(view, series, frame, true, "cell");
    const result = this.cellRaster.draw(ctx as unknown as HeatmapCellRasterTarget, scene, view.area);
    if (result !== "drawn") return false;
    // The cell raster holds the picture now; the screen raster would only hold memory.
    if (this.screenRaster.canvas || this.screenRaster.reservedBytes > 0) this.screenRaster.release();
    return true;
  }

  private createCellRasterBitmap(width: number, height: number): HeatmapCellRasterBitmap | null {
    const canvas = typeof OffscreenCanvas === "function"
      ? new OffscreenCanvas(width, height)
      : createScratchCanvas(width, height, this.cellRasterOwnerDoc);
    if (!canvas) return null;
    const ctx = canvas.getContext("2d") as Canvas2dContext | null;
    if (!ctx || typeof ctx.createImageData !== "function" || typeof ctx.putImageData !== "function") return null;
    return canvas as unknown as HeatmapCellRasterBitmap;
  }

  /**
   * Shared frame preamble for the streaming draw and the bounded collection:
   * activity check, tier/settings/threshold resolution, data-key reset, the
   * visible bar window and chunk scheduling. Returns null when nothing can
   * be drawn.
   */
  private beginFrame(
    series: FootprintSeries,
    range: [number, number],
  ): HeatmapFramePreamble | null {
    const market = this.getMarket();
    if (this.lastMarket !== "" && market !== this.lastMarket) {
      this.currentTier = null;
      this.relativeStepAnchorPrice = Number.NaN;
      this.resolvedRelativeBucketStep = Number.NaN;
      this.resolvedRelativeBucketMultiplier = Number.NaN;
      this.resolvedRelativePriceStep = Number.NaN;
      this.canonicalTailBars.clear();
      this.reset("");
    }
    this.lastMarket = market;
    this.syncLiveTailSubscription();
    if (!this.active() || series.length === 0) {
      if (this.settings.mode === "custom" && this.dataKey !== "") {
        this.reset("");
      } else {
        this.releaseRasterCache();
      }
      return null;
    }
    this.lastSeriesLiveBarTime = series.timeOfIndex(series.length - 1);
    const tier = heatmapTierFor(series.config.intervalMs);
    this.currentTier = tier;
    this.syncReplayState(false);
    const settings = this.settings;
    const prevRelativeStep = this.resolvedRelativeBucketStep;
    const bucketStep = this.resolveBucketStep(settings, series);
    if (!this.hasHistoryMarket(market) && bucketStep !== prevRelativeStep) {
      this.syncLiveTailSubscription();
    }
    const threshold = activeOrderbookHeatmapThreshold(settings);
    // Threshold and unit only filter or convert a compatible mode/sources/tier/step
    // dataset. Raising threshold or switching visual settings reuses the compatible cache.
    const key = this.dataKeyFor(settings, tier, bucketStep);
    if (key !== this.dataKey) {
      this.applyBucketStepChangeOrReset(key, bucketStep, settings, tier);
    }
    this.syncCanonicalTailProjection(settings, tier);
    const first = Math.max(0, Math.floor(range[0]));
    const last = Math.min(series.length - 1, Math.ceil(range[1]));
    if (last < first) {
      this.releaseRasterCache();
      return null;
    }
    this.lastVisibleFromMs = series.timeOfIndex(first);
    this.lastVisibleToMs = series.timeOfIndex(last + 1) - 1;
    // Chunk scheduling runs every frame so a quiet chart still honors the
    // live-refresh TTL and error retries.
    this.ensureChunks(this.lastVisibleFromMs, this.lastVisibleToMs, tier);
    this.refreshDegradationFlags(true);
    return { settings, tier, bucketStep, threshold, first, last };
  }

  /**
   * Streams the visible density cells through `visit` with primitive args (zero
   * per-cell object allocations). Returns the visible ceiling. With `cellLimit`
   * the scan stops as soon as the limit is reached.
   */
  private forEachVisibleCell(
    view: View,
    series: FootprintSeries,
    frame: { settings: OrderbookHeatmapSettings; tier: HeatmapTier; bucketStep?: number; threshold: number; first: number; last: number },
    cellLimit: number | null,
    visit: (x: number, yTop: number, cellHeight: number, value: number, live: boolean, bucketHeight: number) => void,
    barFirst = frame.first,
    barLast = frame.last,
    clipTop = view.area.top,
    clipHeight = view.area.height,
  ): number {
    const step = frame.bucketStep ?? this.resolveBucketStep(frame.settings, series);
    const clipBottom = clipTop + clipHeight;
    let minVisPrice = Number.NEGATIVE_INFINITY;
    let maxVisPrice = Number.POSITIVE_INFINITY;
    if (typeof view.priceOfY === "function") {
      const pTop = view.priceOfY(clipTop);
      const pBottom = view.priceOfY(clipBottom);
      if (Number.isFinite(pTop) && Number.isFinite(pBottom)) {
        minVisPrice = Math.min(pTop, pBottom);
        maxVisPrice = Math.max(pTop, pBottom);
      }
    }
    const threshold = frame.threshold;
    const unit = frame.settings.unit;
    const replayActive = this.isReplayActive();
    const replayTime = replayActive ? this.activeReplayTime() : null;
    const liveIndex = replayActive ? -1 : series.length - 1;
    const sortedTimes = this.subBarTimesFor(series, frame.tier);
    const isLinearFast =
      !(typeof view.isLogScale === "function" && view.isLogScale()) &&
      !Object.hasOwn(view, "yOfPrice") &&
      Number.isFinite(view.priceTop) &&
      view.pricePerPx > 0;
    const areaTop = view.area.top;
    const priceTop = view.priceTop;
    const pricePerPx = view.pricePerPx;
    let ceiling = 0;
    let emitted = 0;
    for (let index = barFirst; index <= barLast; index++) {
      const live = index === liveIndex;
      const barStart = series.timeOfIndex(index);
      const barEnd = replayActive
        ? heatmapSubBarEndForReplay(barStart, series.timeOfIndex(index + 1), frame.tier, replayTime)
        : series.timeOfIndex(index + 1);
      const bar = (live ? liveHeatmapSubBar : lastHeatmapSubBar)(
        this.bars, barStart, barEnd, frame.tier, sortedTimes);
      if (!bar || bar.cells.length === 0) continue;
      let cells: readonly OrderbookHeatmapCell[] = bar.cells;
      let sparseValues: readonly number[] | null = null;
      if (threshold > 0) {
        const sparse = getHeatmapThresholdSparseBar(bar, unit, threshold, step);
        if (sparse.maxValue < threshold || sparse.cells.length === 0) continue;
        cells = sparse.cells;
        sparseValues = sparse.values;
      }
      const x = view.xOfIndex(index);
      const { start: cStart, end: cEnd } = visibleHeatmapCellBounds(cells, minVisPrice, maxVisPrice, step);
      for (let c = cStart; c < cEnd; c++) {
        const cell = cells[c];
        const priceStart = cell[0];
        if (priceStart + step < minVisPrice || priceStart > maxVisPrice) continue;
        const yTop = isLinearFast
          ? areaTop + (priceTop - (priceStart + step)) / pricePerPx
          : view.yOfPrice(priceStart + step);
        const yBottom = isLinearFast
          ? areaTop + (priceTop - priceStart) / pricePerPx
          : view.yOfPrice(priceStart);
        if (yBottom < clipTop || yTop > clipBottom) continue;
        const value = sparseValues ? sparseValues[c] : heatmapValueInUnit(heatmapCellUsd(cell), priceStart, step, unit);
        // One bad cell would fail the GPU frame's validation or push the ceiling to infinity.
        if (!Number.isFinite(value)) continue;
        if (threshold > 0 && value < threshold) continue;
        if (value > ceiling) ceiling = value;
        if (cellLimit !== null && emitted >= cellLimit) return ceiling;
        const bucketHeight = yBottom - yTop;
        visit(x, yTop, Math.max(1, bucketHeight), value, live, bucketHeight);
        emitted++;
      }
    }
    return ceiling;
  }

  /**
   * CPU prepare for the private GPU density prototype: the exact cells, values
   * and ceiling the canvas path would draw, as GPU instance geometry (main
   * columns plus the live bar's extension). No new fetch: it reuses the same
   * acknowledged cache and chunk scheduling as `draw`.
   */
  prepareGpuCells(
    view: View,
    series: FootprintSeries,
    range: [number, number],
    reserve?: (logicalBytes: number) => { release(): void } | null,
    motionReuse = false,
    runPixelRatio?: number,
  ): HeatmapGpuCellFrame | null {
    return this.gpuCells.prepare(view, series, range, reserve, motionReuse, runPixelRatio);
  }

  getLastGpuPrepareRejectReason(): "cell-cap" | "budget-exceeded" | null {
    return this.gpuCells.lastRejectReason;
  }

  getGpuPrepareStats(): {
    fullPrepares: number;
    liveTailReuses: number;
    countedCells: number;
    earlyCapStops: number;
  } {
    return { ...this.gpuCells.stats };
  }

  /**
   * Builds a lightweight descriptor for the WebGPU resident vertex-projected heatmap pipeline.
   * Skips `prepareReservedGpuCells` and cell-rect array allocations entirely, freezing Auto P96
   * range computation during active viewport motion (within `HEATMAP_CPU_RASTER_QUIET_MS`) and
   * scanning raw `bar.cells` once settled or when visible/data inputs change.
   */
  prepareResidentGpuScene(
    view: View,
    series: FootprintSeries,
    range: [number, number],
  ): GpuNativeHeatmapResidentFrame | null {
    return this.prepareResidentScene(view, series, range, false);
  }

  /**
   * The WebGL2 data-texture scene (CE #542): the same descriptor as
   * `prepareResidentGpuScene`, but its cells keep present zeros exactly like
   * the canvas path, so an empty bucket and a zero-size bucket stay distinct
   * (CE #543). No cell is read here; the renderer reads only the bars it
   * (re)packs.
   */
  prepareHeatmapTextureScene(
    view: View,
    series: FootprintSeries,
    range: [number, number],
  ): GpuNativeHeatmapResidentFrame | null {
    return this.prepareResidentScene(view, series, range, true);
  }

  private prepareResidentScene(
    view: View,
    series: FootprintSeries,
    range: [number, number],
    keepPresentZero: boolean,
  ): GpuNativeHeatmapResidentFrame | null {
    const preamble = this.beginFrame(series, range);
    if (!preamble) return null;
    return this.resident.build(view, series, preamble, keepPresentZero, "gpu");
  }

  /** Returns the palette identifier saved in the heatmap settings. */
  getActivePalette(): OrderbookHeatmapPalette {
    return resolveOrderbookHeatmapPalette(this.settings.palette);
  }

  /**
   * Returns the palette actually drawn: the custom palette set through
   * `setCustomPalette`, otherwise the settings palette id (CE #540).
   */
  getActivePaletteSpec(): HeatmapPaletteSpec {
    return this.paletteSpecFor(this.settings.palette);
  }

  /**
   * Draws the heatmap with a validated palette definition instead of the
   * settings palette; `null` returns to the settings palette. The palette is
   * data: GPU paths re-upload one LUT texture and compile no shader.
   */
  setCustomPalette(palette: HeatmapPaletteDefinition | null): void {
    const nextKey = palette ? heatmapPaletteKey(palette) : "";
    const currentKey = this.customPalette ? heatmapPaletteKey(this.customPalette) : "";
    if (nextKey === currentKey) return;
    this.customPalette = palette;
    if (!this.disposed) this.invalidate();
  }

  private paletteSpecFor(settingsPalette: unknown): HeatmapPaletteSpec {
    return this.customPalette ?? resolveOrderbookHeatmapPalette(settingsPalette);
  }

  /** Returns the currently active heatmap opacity. */
  getActiveOpacity(): number {
    return resolveOrderbookHeatmapOpacity(this.settings.opacity);
  }

  /** Identifies what the cached bars were fetched for; used for GPU/annotation frame agreement. */
  currentDataKey(): string {
    return this.dataKey;
  }

  /**
   * Returns a deterministic cache key for GPU prepare inputs (while running
   * `beginFrame` chunk TTL and error retry scheduling), or `null` when nothing can be drawn.
   */
  getPrepareCacheKey(
    view: View,
    series: FootprintSeries,
    range: [number, number],
    includeOffsetX = false,
    motionReuse = false,
  ): string | null {
    const frame = this.beginFrame(series, range);
    if (!frame) return null;
    const exactKey = this.frameCacheKey(view, series, frame, false, false, includeOffsetX);
    if (motionReuse && !this.gpuMotionReuseDisabledForTest) {
      // A sub-bar pan that keeps the exact key keeps reusing the exact frame;
      // a window is only prepared once the exact frame would be re-prepared.
      const allowCreate = this.gpuMotion.window !== null || exactKey !== this.gpuMotion.lastExactKey;
      this.gpuMotion.lastExactKey = exactKey;
      const window = this.gpuMotion.resolve(view, series, frame, allowCreate);
      if (window) return `motion|${window.id}|${window.baseKey}`;
    } else {
      this.gpuMotion.window = null;
    }
    return exactKey;
  }

  private subBarTimesFor(series: FootprintSeries, tier: HeatmapTier): readonly number[] | undefined {
    if (series.config.intervalMs <= tier.periodMs) return undefined;
    if (this.sortedBarTimesKeysRevision !== this.barKeysRevision) {
      const times = Array.from(this.bars.keys());
      times.sort((a, b) => a - b);
      this.sortedBarTimes = times;
      this.sortedBarTimesKeysRevision = this.barKeysRevision;
    }
    return this.sortedBarTimes;
  }

  /** Bumped whenever acknowledged book data merges; part of the collection memo key. */
  private barsRevision = 0;
  /** Bumped only when bar timestamp keys are added, deleted, evicted, or reset. */
  private barKeysRevision = 0;
  /** Bumped only when non-live historical bars or resets/evictions change. */
  private historicalBarsRevision = 0;
  private sortedBarTimes: number[] = [];
  private sortedBarTimesKeysRevision = -1;
  private gpuMotionReuseDisabledForTest = false;
  private lastSeriesLiveBarTime = Number.NEGATIVE_INFINITY;

  private dataRevisionPartForRange(series: FootprintSeries, rangeLast: number, replayActive: boolean): string {
    if (replayActive) return `a:${this.barsRevision}`;
    const liveIndex = series.length - 1;
    const includesLive = liveIndex >= 0 && rangeLast >= liveIndex;
    return includesLive ? `a:${this.barsRevision}` : `h:${this.historicalBarsRevision}`;
  }

  private frameCacheKey(
    view: View,
    series: FootprintSeries,
    frame: HeatmapFramePreamble,
    includePalette = true,
    includeOpacity = true,
    includeOffsetX = true,
  ): string {
    const opacityPart = includeOpacity ? resolveOrderbookHeatmapOpacity(frame.settings.opacity) : "";
    const scaleMode = frame.settings.scaleMode ?? "auto";
    const fixedCeiling = scaleMode === "fixed" ? (frame.settings.fixedCeiling?.[frame.settings.unit] ?? 0) : 0;
    const contrast = frame.settings.contrast ?? "medium";
    const palettePart = includePalette ? heatmapPaletteKey(this.paletteSpecFor(frame.settings.palette)) : "";
    const offsetXPart = includeOffsetX ? view.offsetX : "";
    const seriesStructRev = (series as { structureRevision?: number }).structureRevision ?? 0;
    const replayActive = this.isReplayActive();
    const replayTime = replayActive ? this.activeReplayTime() : null;
    const dataRevPart = this.dataRevisionPartForRange(series, frame.last, replayActive);
    return `${this.dataKey}|${frame.settings.unit}|${frame.threshold}|${opacityPart}|${scaleMode}|${fixedCeiling}|${contrast}|${palettePart}|${dataRevPart}|${seriesIdentityId(series)}|${seriesStructRev}|${series.length}|${frame.first}|${frame.last}|${replayActive}|${replayTime ?? ""}|${view.colWidth}|${offsetXPart}|${view.area.left}|${view.area.top}|${view.area.width}|${view.area.height}|${view.priceTop}|${view.pricePerPx}|${view.priceScaleMode}`;
  }

  private evictStaleChunks(tier: HeatmapTier): void {
    if (this.chunks.size <= OrderbookHeatmapOverlay.MAX_CACHED_CHUNKS) {
      this.evictStaleLiveBars(tier);
      return;
    }
    const now = this.now();
    const candidates: Array<{ chunkStart: number; chunkEnd: number; fetchedAt: number }> = [];

    for (const [chunkStart, state] of this.chunks) {
      if (state.status === "loading") continue;
      const chunkEnd = heatmapChunkEnd(chunkStart, tier);
      const isLive = now <= chunkEnd + tier.periodMs;
      if (isLive) continue;
      const isVisible = chunkEnd >= this.lastVisibleFromMs && chunkStart <= this.lastVisibleToMs;
      if (isVisible) continue;
      candidates.push({ chunkStart, chunkEnd, fetchedAt: state.fetchedAt });
    }

    candidates.sort((a, b) => a.fetchedAt - b.fetchedAt);

    let evictedCount = 0;
    const evictedRanges: Array<readonly [number, number]> = [];
    for (let i = 0; i < candidates.length && this.chunks.size > OrderbookHeatmapOverlay.MAX_CACHED_CHUNKS; i++) {
      const { chunkStart, chunkEnd } = candidates[i]!;
      this.chunks.delete(chunkStart);
      this.chunkCoverage.delete(chunkStart);
      evictedCount += this.deleteBarsInChunk(chunkStart, tier);
      evictedRanges.push([chunkStart, chunkEnd]);
    }

    if (evictedCount > 0) {
      this.softEvictions += evictedCount;
      this.barKeysRevision++;
      this.bumpEvictedBars(evictedRanges);
    }
    this.evictStaleLiveBars(tier);
  }

  private evictStaleLiveBars(tier: HeatmapTier): boolean {
    if (this.liveBarTimes.size === 0 && this.rawLiveBars.size === 0) {
      return this.enforceHardMemoryBudget();
    }
    const hasVisibleRange = this.lastVisibleToMs > this.lastVisibleFromMs;
    const nonVisibleLiveTimes: number[] = [];
    let totalLiveCells = 0;

    for (const barTime of [...this.liveBarTimes]) {
      const bar = this.bars.get(barTime);
      const rawBar = this.rawLiveBars.get(barTime);
      if (!bar && !rawBar) {
        this.liveBarTimes.delete(barTime);
        continue;
      }
      totalLiveCells += (bar?.cells.length ?? 0) + (rawBar?.cells.length ?? 0);
      const isVisible = hasVisibleRange && barTime >= this.lastVisibleFromMs && barTime <= this.lastVisibleToMs;
      if (!isVisible) {
        nonVisibleLiveTimes.push(barTime);
      }
    }

    if (nonVisibleLiveTimes.length <= MAX_LIVE_TAIL_BARS && totalLiveCells <= MAX_LIVE_TAIL_CELLS) {
      return this.enforceHardMemoryBudget();
    }

    nonVisibleLiveTimes.sort((a, b) => a - b);
    let remainingNonVisible = nonVisibleLiveTimes.length;
    let remainingCells = totalLiveCells;
    const now = this.now();
    const touchedChunks = new Set<number>();
    let evictedCount = 0;
    let firstEvicted = Number.POSITIVE_INFINITY;
    let lastEvicted = Number.NEGATIVE_INFINITY;

    for (const barTime of nonVisibleLiveTimes) {
      if (remainingNonVisible <= 1) break;
      if (remainingNonVisible <= MAX_LIVE_TAIL_BARS && remainingCells <= MAX_LIVE_TAIL_CELLS) break;
      const bar = this.bars.get(barTime);
      const rawBar = this.rawLiveBars.get(barTime);
      if (bar) {
        remainingCells -= bar.cells.length;
      }
      if (rawBar) {
        remainingCells -= rawBar.cells.length;
      }
      if (this.deleteBarTime(barTime, tier)) {
        evictedCount++;
        firstEvicted = Math.min(firstEvicted, barTime);
        lastEvicted = Math.max(lastEvicted, barTime);
      }
      remainingNonVisible--;
      touchedChunks.add(heatmapChunkStart(barTime, tier));
    }

    for (const chunkStart of touchedChunks) {
      const state = this.chunks.get(chunkStart);
      if (!state || state.status === "loading") continue;
      const chunkEnd = heatmapChunkEnd(chunkStart, tier);
      const isLiveChunk = now <= chunkEnd + tier.periodMs;
      const isVisibleChunk = hasVisibleRange && chunkEnd >= this.lastVisibleFromMs && chunkStart <= this.lastVisibleToMs;
      if (!isLiveChunk && !isVisibleChunk) {
        this.chunks.delete(chunkStart);
        this.chunkCoverage.delete(chunkStart);
      }
    }

    const hardCompacted = this.enforceHardMemoryBudget();
    if (evictedCount > 0) {
      this.softEvictions += evictedCount;
      if (!hardCompacted) {
        this.barKeysRevision++;
        this.bumpEvictedBars([[firstEvicted, lastEvicted]]);
      }
    }
    return evictedCount > 0 || hardCompacted;
  }

  /**
   * Enforces hard CPU cache bounds even when soft non-visible eviction is blocked by a
   * wide zoomed-out visible span:
   * 1. Compacts or drops non-visible bars first so the active viewport stays at full
   *    resolution whenever `visibleBars <= hardMaxBars`; only if visible bars themselves
   *    exceed `hardMaxBars` does it apply peak-preserving stride LOD across historical
   *    bars, marking all compacted chunks `stale = true` so zooming back in automatically
   *    refetches full resolution.
   * 2. Trims excess per-bar cells under {@link HEATMAP_CELL_TRIM_POLICY} (`"top-usd-per-bar"`),
   *    retaining up to `max(1, floor(hardMaxCells / storedBars))` highest-USD cells per bar.
   * 3. Evicts oldest non-visible (then oldest visible) cached chunk headers and all bars
   *    in `[chunkStart, chunkEnd]` (inclusive) when `chunks.size > hardMaxCachedChunks`.
   */
  private enforceHardMemoryBudget(): boolean {
    if (
      this.bars.size <= this.hardMaxBars &&
      this.storedCells <= this.hardMaxCells &&
      this.chunks.size <= this.hardMaxCachedChunks
    ) {
      return false;
    }

    let mutated = false;
    const tier = this.currentTier;

    if (this.bars.size > this.hardMaxBars) {
      const sortedTimes = Array.from(this.bars.keys()).sort((a, b) => a - b);
      const hasVisible =
        Number.isFinite(this.lastVisibleFromMs) &&
        Number.isFinite(this.lastVisibleToMs) &&
        this.lastVisibleToMs >= this.lastVisibleFromMs;
      const visibleTimes: number[] = [];
      const nonVisibleTimes: number[] = [];
      for (const t of sortedTimes) {
        if (hasVisible && t >= this.lastVisibleFromMs && t <= this.lastVisibleToMs) {
          visibleTimes.push(t);
        } else {
          nonVisibleTimes.push(t);
        }
      }

      const targetTotalBars = Math.max(2, Math.floor(this.hardMaxBars * 0.8));

      if (nonVisibleTimes.length > 0 && visibleTimes.length <= this.hardMaxBars) {
        const nextBars = new Map<number, OrderbookHeatmapBar>();
        for (const t of visibleTimes) {
          const bar = this.bars.get(t);
          if (bar) nextBars.set(t, bar);
        }
        const nonVisibleBudget =
          visibleTimes.length < targetTotalBars
            ? targetTotalBars - visibleTimes.length
            : Math.max(0, this.hardMaxBars - visibleTimes.length);
        let appliedStride = 1;
        if (nonVisibleBudget > 0 && nonVisibleTimes.length > nonVisibleBudget) {
          const stride = Math.max(2, Math.ceil(nonVisibleTimes.length / nonVisibleBudget));
          appliedStride = stride;
          for (let i = 0; i < nonVisibleTimes.length; i += stride) {
            const end = Math.min(nonVisibleTimes.length, i + stride);
            const repTime = nonVisibleTimes[end - 1]!;
            const mergedCells = this.mergeStrideGroup(nonVisibleTimes, i, end);
            nextBars.set(repTime, { t: repTime, cells: mergedCells });
            this.lodCompactedBarTimes.add(repTime);
          }
        }
        for (const t of nonVisibleTimes) {
          this.rawLiveBars.delete(t);
          if (!nextBars.has(t)) {
            this.liveBarTimes.delete(t);
            this.barProvenance.delete(t);
            this.lodCompactedBarTimes.delete(t);
            this.trimmedBarTimes.delete(t);
          }
        }
        this.bars = nextBars;
        this.chunkBarTimes.clear();
        if (tier) {
          for (const t of nextBars.keys()) this.indexBarTime(t, tier);
        }
        this.recomputeStoredCells();
        this.markChunksStaleForTimes(nonVisibleTimes, tier);
        this.lodActive = true;
        this.coverageDegraded = true;
        this.lodStride = Math.max(this.lodStride, appliedStride);
        this.hardLodCompactions++;
        mutated = true;
      }

      if (this.bars.size > this.hardMaxBars) {
        const remTimes = Array.from(this.bars.keys()).sort((a, b) => a - b);
        const newestTime = remTimes[remTimes.length - 1]!;
        const newestBar = this.bars.get(newestTime);
        const historicalCount = Math.max(0, remTimes.length - 1);
        const stride = Math.max(2, Math.ceil(historicalCount / Math.max(1, targetTotalBars - 1)));
        const nextBars = new Map<number, OrderbookHeatmapBar>();
        const touchedTimes: number[] = [];

        for (let i = 0; i < historicalCount; i += stride) {
          const end = Math.min(historicalCount, i + stride);
          const repTime = remTimes[end - 1]!;
          const mergedCells = this.mergeStrideGroup(remTimes, i, end);
          nextBars.set(repTime, { t: repTime, cells: mergedCells });
          this.lodCompactedBarTimes.add(repTime);
          for (let j = i; j < end; j++) touchedTimes.push(remTimes[j]!);
        }
        if (newestBar) {
          nextBars.set(newestTime, newestBar);
        }

        for (const t of touchedTimes) {
          this.rawLiveBars.delete(t);
          if (!nextBars.has(t)) {
            this.liveBarTimes.delete(t);
            this.barProvenance.delete(t);
            this.lodCompactedBarTimes.delete(t);
            this.trimmedBarTimes.delete(t);
          }
        }
        this.bars = nextBars;
        this.chunkBarTimes.clear();
        if (tier) {
          for (const t of nextBars.keys()) this.indexBarTime(t, tier);
        }
        this.recomputeStoredCells();
        this.markChunksStaleForTimes(touchedTimes, tier);
        this.lodActive = true;
        this.coverageDegraded = true;
        this.lodStride = Math.max(this.lodStride, stride);
        this.hardLodCompactions++;
        mutated = true;
      }
    }

    if (this.storedCells > this.hardMaxCells && this.bars.size > 0) {
      const maxCellsPerBar = Math.max(1, Math.floor(this.hardMaxCells / this.bars.size));
      const trimmedTimes: number[] = [];
      for (const [t, bar] of this.bars) {
        if (bar.cells.length <= maxCellsPerBar) continue;
        const kept = bar.cells
          .slice()
          .sort((a, b) => heatmapCellUsd(b) - heatmapCellUsd(a))
          .slice(0, maxCellsPerBar)
          .sort((a, b) => a[0] - b[0]);
        this.bars.set(t, { t, cells: kept });
        this.rawLiveBars.delete(t);
        this.trimmedBarTimes.add(t);
        trimmedTimes.push(t);
      }
      if (trimmedTimes.length > 0) {
        this.recomputeStoredCells();
        this.markChunksStaleForTimes(trimmedTimes, tier);
        this.cellsTrimmed = true;
        this.cellTrimMaxPerBar = maxCellsPerBar;
        this.lodActive = true;
        this.coverageDegraded = true;
        this.hardLodCompactions++;
        mutated = true;
      }
    }

    if (this.chunks.size > this.hardMaxCachedChunks) {
      const hasVisible =
        Number.isFinite(this.lastVisibleFromMs) &&
        Number.isFinite(this.lastVisibleToMs) &&
        this.lastVisibleToMs >= this.lastVisibleFromMs;
      const chunkCandidates: Array<{ chunkStart: number; fetchedAt: number; visible: boolean }> = [];
      for (const [chunkStart, state] of this.chunks) {
        if (state.status === "loading") continue;
        const chunkEnd = tier ? heatmapChunkEnd(chunkStart, tier) : chunkStart;
        const visible = hasVisible && chunkEnd >= this.lastVisibleFromMs && chunkStart <= this.lastVisibleToMs;
        chunkCandidates.push({ chunkStart, fetchedAt: state.fetchedAt, visible });
      }
      // Evict non-visible chunks before touching visible chunks, oldest fetched first.
      chunkCandidates.sort((a, b) => {
        if (a.visible !== b.visible) return a.visible ? 1 : -1;
        return a.fetchedAt - b.fetchedAt;
      });
      while (this.chunks.size > this.hardMaxCachedChunks && chunkCandidates.length > 0) {
        const { chunkStart } = chunkCandidates.shift()!;
        this.chunks.delete(chunkStart);
        this.chunkCoverage.delete(chunkStart);
        if (tier) {
          this.deleteBarsInChunk(chunkStart, tier);
        }
        // Scanned on every frame, so keep only the most recent evictions.
        this.hardEvictedChunks.delete(chunkStart);
        this.hardEvictedChunks.add(chunkStart);
        if (this.hardEvictedChunks.size > OrderbookHeatmapOverlay.MAX_HARD_EVICTED_CHUNKS) {
          const oldest = this.hardEvictedChunks.values().next().value;
          if (oldest !== undefined) this.hardEvictedChunks.delete(oldest);
        }
        this.coverageDegraded = true;
        mutated = true;
      }
    }

    if (mutated) {
      this.barKeysRevision++;
      this.bumpBarsRevision();
      this.updateMemoryPeaks();
      this.refreshDegradationFlags(false);
      this.emitStatus();
    }
    return mutated;
  }

  private ensureChunks(from: number, to: number, tier: HeatmapTier): void {
    if (!this.hasHistoryMarket(this.getMarket()) || !this.fetchHeatmap) return;
    const now = this.now();
    const key = this.dataKey;
    const threshold = activeOrderbookHeatmapThreshold(this.settings);
    const unit = this.settings.unit;
    const replayActive = this.isReplayActive();
    const replayTime = replayActive ? this.activeReplayTime() : null;
    const replayUpperBound = replayActive
      ? (replayTime !== null
        ? Math.min(now, replayTime - 1)
        : (Number.isFinite(this.lastSeriesLiveBarTime)
          ? Math.min(now, this.lastSeriesLiveBarTime + tier.periodMs - 1)
          : now))
      : now;
    const boundedTo = Math.min(to, replayUpperBound);
    if (boundedTo < from) return;
    const chunkStarts = heatmapChunksFor(from, boundedTo, tier);
    const visibleSpanBars = Math.max(1, Math.floor((boundedTo - from) / tier.periodMs) + 1);
    const viewportFitsHardBudget =
      visibleSpanBars <= this.hardMaxBars &&
      chunkStarts.length <= this.hardMaxCachedChunks;
    for (const chunkStart of chunkStarts) {
      const chunkEnd = heatmapChunkEnd(chunkStart, tier);
      const state = this.chunks.get(chunkStart);
      const live = !replayActive && now <= chunkEnd + tier.periodMs;
      const emptyKey = `${key}|${unit}|${threshold}|${chunkStart}`;
      if (!live && this.emptyChunkKeys.has(emptyKey)) continue;
      if (state?.status === "loading") continue;
      if (state?.status === "error" && now - state.fetchedAt < RETRY_MS) continue;

      const isSameUnit = state?.unit === unit;
      const isStaleRefetch = state?.status === "ready" && state.stale === true && viewportFitsHardBudget;
      const needsFullRefetch =
        (state?.status === "ready" && (!isSameUnit || state.fullThreshold > threshold)) ||
        isStaleRefetch;
      const needsLowerTailThreshold = state?.status === "ready" && isSameUnit && state.threshold > threshold;
      const needsLowerThresholdData = needsFullRefetch || needsLowerTailThreshold;

      // Live chunk: when live-tail subscription is healthy, suppress blind 20s REST refresh; otherwise refresh every 20s
      if (state?.status === "ready") {
        if (needsLowerThresholdData) {
          // Keep old compatible cells visible while the chunk refreshes.
        } else {
          if (!live) continue;
          if (this.isLiveTailHealthy(now)) continue;
          if (now - state.fetchedAt < LIVE_REFRESH_MS) continue;
        }
      }
      if (this.inFlight.size >= MAX_PARALLEL_CHUNKS) return;
      // A live chunk that is already loaded only re-reads its last few bars unless its full-chunk coverage needs lowering or unit changed.
      const refreshFrom = state?.status === "ready" && !needsFullRefetch
        ? Math.max(chunkStart, Math.floor(now / tier.periodMs) * tier.periodMs - 2 * tier.periodMs)
        : chunkStart;
      const fullThreshold = refreshFrom === chunkStart ? threshold : (state?.fullThreshold ?? threshold);
      const fullUnit = refreshFrom === chunkStart ? unit : (state?.fullUnit ?? unit);
      this.chunks.set(chunkStart, {
        status: "loading",
        fetchedAt: state?.fetchedAt ?? 0,
        threshold,
        unit,
        fullThreshold,
        fullUnit,
        ...(state?.stale ? { stale: true } : {}),
      });
      this.emitStatus();
      const controller = new AbortController();
      this.inFlight.add(controller);
      this.fetchHeatmap({
        ...this.baseRequest(tier),
        ...this.thresholdParams(),
        from: refreshFrom,
        to: chunkEnd,
      }, controller.signal).then((response) => {
        if (key !== this.dataKey || controller.signal.aborted) return;
        if (refreshFrom === chunkStart && state?.stale) {
          this.deleteBarsInChunk(chunkStart, tier);
          // The reply may lack some of the dropped bars.
          this.resident.noteRemoved(chunkStart, chunkEnd);
        }
        const chunkStep =
          response.bucketStep !== undefined && Number.isFinite(response.bucketStep) && response.bucketStep > 0
            ? response.bucketStep
            : this.resolveBucketStep(this.settings);
        const nowReplayActive = this.isReplayActive();
        const restProv: HeatmapBarProvenanceEntry = { source: "rest-chunk", bucketStep: chunkStep };
        const sanitized = sanitizeHeatmapHistoryBars(
          response.bars,
          nowReplayActive,
          nowReplayActive ? this.activeReplayTime() : null,
          Number.isFinite(this.lastSeriesLiveBarTime) ? this.lastSeriesLiveBarTime + tier.periodMs : undefined,
        );
        if (nowReplayActive) {
          for (const bar of sanitized.deferred) this.deferRestBarForReplay(bar, restProv);
        }
        const incomingBars = sanitized.allowed;
        const changed = this.mergeIntoBars(incomingBars, restProv);
        this.hardEvictedChunks.delete(chunkStart);
        this.recordChunkCoverage(chunkStart, response);
        const liveSettings = this.settings;
        let dataChanged = changed.length > 0;
        if (liveSettings.mode === "custom" && tier.name === "1m" && this.canonicalTailBars.size > 0 && this.isLiveTailHealthy(this.now())) {
          const prevRev = this.barsRevision;
          this.reprojectCanonicalTailBars(liveSettings, tier, changed, refreshFrom > chunkStart);
          dataChanged = dataChanged || this.barsRevision !== prevRev;
        } else {
          this.bumpBarsRevision(changed, refreshFrom > chunkStart);
        }
        this.lastErrorCode = undefined;
        this.lastErrorMessage = undefined;
        if (!live && refreshFrom === chunkStart && response.bars.length === 0) {
          this.chunks.delete(chunkStart);
          if (this.emptyChunkKeys.size >= OrderbookHeatmapOverlay.MAX_EMPTY_CHUNK_KEYS) {
            const oldest = this.emptyChunkKeys.values().next().value;
            if (oldest !== undefined) this.emptyChunkKeys.delete(oldest);
          }
          this.emptyChunkKeys.add(emptyKey);
          this.refreshDegradationFlags(false);
        } else {
          this.emptyChunkKeys.delete(emptyKey);
          this.chunks.set(chunkStart, {
            status: "ready",
            fetchedAt: this.now(),
            threshold,
            unit,
            fullThreshold,
            fullUnit,
            stale: refreshFrom === chunkStart ? false : Boolean(state?.stale),
          });
          this.evictStaleChunks(tier);
          this.refreshDegradationFlags(false);
        }
        this.emitStatus();
        if (dataChanged || state?.status !== "ready") this.invalidate();
      }, (error: unknown) => {
        if (key !== this.dataKey || controller.signal.aborted) return;
        const code = error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
          ? (error as { code: string }).code
          : undefined;
        const message = error instanceof Error
          ? error.message
          : typeof error === "string"
            ? error
            : undefined;
        this.lastErrorCode = code;
        this.lastErrorMessage = message;
        this.chunks.set(chunkStart, {
          status: state?.status === "ready" ? "ready" : "error",
          fetchedAt: this.now(),
          threshold: state?.threshold ?? threshold,
          unit: state?.unit ?? unit,
          fullThreshold: state?.fullThreshold ?? fullThreshold,
          fullUnit: state?.fullUnit ?? fullUnit,
          ...(state?.stale ? { stale: true } : {}),
        });
        this.emitStatus();
      }).finally(() => {
        this.inFlight.delete(controller);
      });
    }
  }

  /** Sets app-computed event markers drawn on top of the heatmap (`null` or `[]` clears). */
  setEventMarkers(markers: readonly HeatmapEventMarker[] | null): void {
    const next = normalizeHeatmapEventMarkers(markers);
    if (sameHeatmapEventMarkers(this.eventMarkers, next)) return;
    this.eventMarkers = next;
    if (!this.disposed) this.invalidate();
  }

  /** Draws active event markers; skips all canvas work when empty or heatmap is inactive. */
  drawMarkers(ctx: CanvasRenderingContext2D, view: View, series: FootprintSeries, range: [number, number]): void {
    if (this.eventMarkers.length === 0 || !this.active() || series.length === 0) return;
    const replayActive = this.isReplayActive();
    drawHeatmapEventMarkers(ctx, view, series, range, this.eventMarkers, {
      bucketStep: this.resolveBucketStep(this.settings, series),
      replayActive,
      replayTime: replayActive ? this.activeReplayTime() : null,
    });
  }

  /** Draws the hover table: bid+ask per bucket around the cursor, colored or not. */
  drawHover(ctx: CanvasRenderingContext2D, view: View, series: FootprintSeries, crosshair: Crosshair): void {
    if (!this.active() || !crosshair.visible || series.length === 0) return;
    const { left, top, width, height } = view.area;
    if (crosshair.x < left || crosshair.x > left + width || crosshair.y < top || crosshair.y > top + height) return;
    const tier = heatmapTierFor(series.config.intervalMs);
    const settings = this.settings;
    const step = this.resolveBucketStep(settings, series);
    const expectedKey = this.dataKeyFor(settings, tier, step);
    if (expectedKey !== this.dataKey) {
      this.applyBucketStepChangeOrReset(expectedKey, step, settings, tier);
    }
    this.syncCanonicalTailProjection(settings, tier);
    this.hover.draw(ctx, view, series, crosshair, settings, tier, step);
  }

  /** Read-only test seam: returns cached bars count. */
  cachedBarsCount(): number {
    return this.bars.size;
  }

  /** Read-only test seam: returns cached chunks count. */
  cachedChunksCount(): number {
    return this.chunks.size;
  }

  /** Read-only test seam: returns chunk status for a chunk start time. */
  chunkStatus(chunkStart: number): "loading" | "ready" | "error" | undefined {
    return this.chunks.get(chunkStart)?.status;
  }

  /** Read-only seam / diagnostics: returns RGBA bytes held by this overlay's CPU raster cache. */
  reservedRasterBytes(): number {
    return this.screenRaster.reservedBytes;
  }

  /** Read-only test seam: returns whether live tail is considered healthy. */
  isLiveTailHealthyForTest(): boolean {
    return this.isLiveTailHealthy(this.now());
  }
}
