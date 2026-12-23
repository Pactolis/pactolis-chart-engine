// Chart overlay that draws stored orderbook walls as a heatmap under the candles
// and a 5x5 hover table of bucket amounts around the cursor. BTCUSDT perp only.
import type { View } from "../../core/engine/view.js";
import {
  createScratchCanvas,
  getCanvasOwnerDocument,
  getScratch2dContext,
  isOffscreenCanvas,
  type Canvas2dContext,
  type CanvasTarget,
} from "../../core/gpu/canvasTarget.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import type { Crosshair } from "../../core/render/overlay.js";
import { parseMarket } from "../../core/domain/market.js";
import {
  activeOrderbookHeatmapThreshold,
  computeRelativeHeatmapBucketStep,
  isOrderbookHeatmapHistoryMarket,
  isOrderbookHeatmapMarket,
  normalizeOrderbookHeatmapSources,
  resolveOrderbookHeatmapOpacity,
  resolveOrderbookHeatmapPalette,
  shouldRecalculateRelativeBucketStep,
  type OrderbookHeatmapPalette,
  type OrderbookHeatmapSettings,
  type OrderbookHeatmapUnit,
} from "../../core/orderbookHeatmap/settings.js";
import {
  heatmapPaletteKey,
  type HeatmapPaletteDefinition,
  type HeatmapPaletteSpec,
} from "../../core/orderbookHeatmap/heatmapPalette.js";
import { tOr } from "../../core/chartLocaleFallbacks.js";
import {
  incrementPerformanceCounter,
  isPerformanceTelemetryEnabled,
  recordPerformanceDuration,
} from "../../core/performanceTelemetry.js";
import { orderbookHeatmapSettingsSource } from "./heatmapSettingsSource.js";
import type {
  CanonicalHeatmapTailBar,
  LiveHeatmapTailEvent,
  LiveHeatmapTailRequest,
  OrderbookHeatmapBar,
  OrderbookHeatmapCell,
  OrderbookHeatmapRequest,
  OrderbookHeatmapResponse,
  OrderbookHeatmapRuntimeStatus,
  OrderbookHeatmapStoredResolutionKind,
  OrderbookHeatmapStoredResolutionProvenance,
} from "./heatmapContracts.js";
import {
  HEATMAP_HOVER_SPAN,
  HEATMAP_MIN_CEILING_RATIO,
  HEATMAP_WINDOW_MAX_BARS,
  blendPackedRgbaOver,
  formatHeatmapValue,
  getHeatmapColorLut,
  getHeatmapPackedRgbaLut,
  getHeatmapThresholdSparseBar,
  heatmapCellUsd,
  heatmapChunkEnd,
  heatmapChunkStart,
  heatmapCellColor,
  heatmapChunksFor,
  heatmapIntensity,
  heatmapStepDecimalPlaces,
  HEATMAP_TIERS,
  heatmapTierFor,
  heatmapValueInUnit,
  lastHeatmapSubBar,
  liveHeatmapSubBar,
  mergeHeatmapBars,
  mergeHeatmapBarsWithDiff,
  projectCanonicalHeatmapTailBar,
  rebucketHeatmapBar,
  resolveHeatmapColorRange,
  resolveHeatmapColorRangeFromTwoSorted,
  snapHeatmapPriceToBucket,
  visibleHeatmapCellBounds,
  type HeatmapTier,
} from "./heatmapModel.js";
import type { HeatmapGpuCellFrame } from "../chart/heatmap/gpu/heatmapGpuRenderer.js";
import type { GpuNativeHeatmapResidentCell, GpuNativeHeatmapResidentFrame } from "../../core/gpu/gpuBackend.js";
import { setGpuFeaturePath } from "../../core/gpu/gpuDiagnostics.js";
import {
  HeatmapCellRasterCache,
  type HeatmapCellRasterBitmap,
  type HeatmapCellRasterStats,
  type HeatmapCellRasterTarget,
} from "../chart/heatmap/canvas/heatmapCellRasterCache.js";

export type {
  LiveHeatmapTailEvent,
  LiveHeatmapTailRequest,
  OrderbookHeatmapRuntimeStatus,
  OrderbookHeatmapStoredResolutionKind,
  OrderbookHeatmapStoredResolutionProvenance,
} from "./heatmapContracts.js";

export type OrderbookHeatmapFetch = (
  request: OrderbookHeatmapRequest,
  signal?: AbortSignal,
) => Promise<OrderbookHeatmapResponse>;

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

/** Maximum RGBA byte footprint for a single chart's CPU heatmap offscreen raster cache (32 MiB). */
export const HEATMAP_CPU_RASTER_CHART_BUDGET_BYTES = 32 * 1024 * 1024;
/** Maximum combined RGBA byte footprint across all concurrent CPU heatmap raster caches (128 MiB). */
export const HEATMAP_CPU_RASTER_MODULE_BUDGET_BYTES = 128 * 1024 * 1024;

/** Rebuild once after a viewport has been quiet for 150 ms; motion paints directly. */
export const HEATMAP_CPU_RASTER_QUIET_MS = 150;

let moduleCpuRasterReservedBytes = 0;
let nextSeriesIdentityId = 1;
const seriesIdentityIds = new WeakMap<object, number>();

function seriesIdentityId(series: object): number {
  let id = seriesIdentityIds.get(series);
  if (id === undefined) {
    id = nextSeriesIdentityId++;
    seriesIdentityIds.set(series, id);
  }
  return id;
}

/** Computes RGBA8 backing-store byte size (`width * height * 4`) for valid positive dimensions. */
export function heatmapRasterByteSize(width: number, height: number): number | null {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    return null;
  }
  const bytes = width * height * 4;
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return null;
  return bytes;
}

/** Returns total RGBA bytes currently reserved across all active CPU heatmap offscreen raster caches. */
export function getHeatmapCpuRasterModuleReservedBytes(): number {
  return moduleCpuRasterReservedBytes;
}

/** How often the chunk holding "now" is refreshed; the backend fills the bar in progress from the current books. */
const LIVE_REFRESH_MS = 20_000;
/** How often a quiet chart is redrawn so a due live refresh goes out. */
const LIVE_TICK_MS = 5_000;
/** A failed chunk is retried after this long. */
const RETRY_MS = 30_000;
/** Chunk requests in flight at once. */
const MAX_PARALLEL_CHUNKS = 2;
const HOVER_DEBOUNCE_MS = 120;
const HOVER_CACHE_LIMIT = 40;
/** Maximum number of live-pushed 1m tail bars retained outside visible history. */
const MAX_LIVE_TAIL_BARS = 1_000;
/** Maximum total cell records retained across live-pushed tail bars before evicting oldest non-visible bars. */
const MAX_LIVE_TAIL_CELLS = 250_000;
/** Bounded live tail invalidation coalescing window (ms). */
const DEFAULT_LIVE_DEBOUNCE_MS = 200;
/** Timeout after which an idle/silent live-tail subscription falls back to timer refreshes (ms). */
const LIVE_TAIL_IDLE_FALLBACK_MS = 90_000;

/**
 * Known CPU payload per prepared GPU cell (visible entry + main/extension
 * rect objects + their instance floats), charged against the per-chart
 * prototype budget. The GPU prepared lists are bounded BEFORE allocation:
 * larger frames stream the legacy annotation path instead of staging a
 * giant list the budgets cannot cover.
 */
const GPU_PREPARED_CELL_PAYLOAD_BYTES = 352;
const GPU_MAX_PREPARED_CELLS = Math.floor((32 * 1024 * 1024) / GPU_PREPARED_CELL_PAYLOAD_BYTES);
/**
 * Documented conservative upper bounds for the KNOWN logical payload the
 * production prepare allocates per cell, computed BEFORE any allocation:
 * - collection entry object {x, yTop, cellHeight, value, live} + array slot
 * - main rect object {x, yTop, width, height, value} + array slot
 * - extension rect object (adds sourceMainIndex) + array slot
 * - 7 Float32 instance attributes (7 * 4 bytes) per main/extension rect
 * These are logical per-component upper estimates for the objects the
 * prepare path itself creates, not physical heap or VRAM measurements.
 * Renderer-owned staging, GPU copies and retained replacement peaks stay
 * charged inside the renderer's own ledger and are never double-accounted
 * here. A main cell charges 128 + 128 + 28 = 284 bytes and an extension
 * 160 + 28 = 188 bytes, both below the legacy 352-byte per-cell charge.
 */
const PREPARED_ENTRY_PAYLOAD_BYTES = 128;
const PREPARED_MAIN_RECT_PAYLOAD_BYTES = 128;
const PREPARED_INSTANCE_PAYLOAD_BYTES = 7 * 4;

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

/** What `beginFrame` resolves for an active frame: settings, tier, threshold and the visible bar window. */
interface HeatmapFramePreamble {
  settings: OrderbookHeatmapSettings;
  tier: HeatmapTier;
  bucketStep: number;
  threshold: number;
  first: number;
  last: number;
}

/**
 * WebGL2 pan/zoom-in-motion prepare window: the cells of a wider bar range and
 * price band than the viewport, prepared once at an anchor view. While the
 * viewport stays inside it (and the column width, area and data are unchanged)
 * the prepared frame is reused and the shader maps the anchor x/price axes to
 * the current ones, so a pan no longer re-prepares and re-uploads every frame.
 */
interface HeatmapGpuMotionWindow {
  id: number;
  baseKey: string;
  first: number;
  last: number;
  clipTop: number;
  clipHeight: number;
  priceLo: number;
  priceHi: number;
  anchorPriceTop: number;
  anchorPricePerPx: number;
  anchorColWidth: number;
}

/** Overscan on each side of the viewport, as a fraction of its bar span. */
const GPU_MOTION_WINDOW_OVERSCAN_X = 0.5;
/** Overscan above and below the viewport, as a fraction of its price span (autoscale drift). */
const GPU_MOTION_WINDOW_OVERSCAN_Y = 0.25;
/**
 * Quiet time after the last viewport change before the exact frame replaces
 * the motion window. Longer than the CPU raster quiet period so a slow device
 * (100-200 ms frames) or a crosshair-only re-render mid-drag keeps the window.
 */
export const HEATMAP_GPU_MOTION_SETTLE_MS = 400;
/** Price-scale change (either way) beyond which the motion window is re-prepared. */
const GPU_MOTION_WINDOW_MAX_SCALE_RATIO = 2;

interface HoverWindow {
  status: "loading" | "ready" | "error";
  bars: Map<number, OrderbookHeatmapBar>;
}

interface HoverRangeRequest {
  key: string;
  controller: AbortController;
  promise: Promise<OrderbookHeatmapResponse>;
  consumers: Set<string>;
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
  /** The chart's current market; the overlay only draws on the BTCUSDT perp chart. */
  getMarket: () => string;
  /** Optional stable panel identifier for panel-scoped heatmap settings and live-tail routing. */
  getPanelId?: () => string | undefined;
  /** Optional chart bar interval (ms) used to initialize tier before first frame draw. */
  getIntervalMs?: () => number;
  /** Reads replay state from the owning chart coordinator so the live tail stays out of replay. */
  isReplayActive?: () => boolean;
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
  private readonly invalidate: () => void;
  private readonly invalidateHover: () => void;
  /** Validated custom palette (CE #540); null draws the settings palette. */
  private customPalette: HeatmapPaletteDefinition | null = null;
  private readonly now: () => number;
  private readonly getMarket: () => string;
  private readonly getPanelId?: () => string | undefined;
  private readonly getIntervalMs?: () => number;
  private readonly isReplayActive: () => boolean;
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
  private hoverWindows = new Map<string, HoverWindow>();
  private hoverRangeRequests = new Map<string, HoverRangeRequest>();
  private hoverConsumerRanges = new Map<string, Set<string>>();
  private hoverTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingHoverKey = "";
  /** Resolved floor and ceiling of the last drawn/prepared frame. */
  private visibleFloor = 0;
  private visibleCeiling = 0;
  private visibleOpacity = 0.85;
  private scratchValues = new Float64Array(1024);
  private scratchValueCount = 0;
  private liveScratchValues = new Float64Array(256);
  private liveScratchValueCount = 0;
  private explicitVisible = true;
  private needsRedrawOnVisible = false;
  private rasterCacheDisabledForTest = false;
  /** CE #545: cell-resolution Canvas2D raster for the linear price axis. */
  private cellRaster: HeatmapCellRasterCache | null = null;
  private cellRasterOwnerDoc: Document | null = null;
  private cellRasterDisabledForTest = false;
  private liveTickHeldForTest = false;
  private cellRasterBudgetBytesForTest: number | null = null;
  private subpixelImageDataDisabledForTest = false;
  private lastGpuPrepareRejectReason: "cell-cap" | "budget-exceeded" | null = null;
  private pointerDragging = false;
  private lastRasterViewportKey = "";
  private rasterViewportChangedAt = Number.NEGATIVE_INFINITY;
  private gpuMotionLastColWidth = 0;
  private gpuMotionLastPriceTop = Number.NaN;
  private gpuMotionLastPricePerPx = Number.NaN;
  private scratchLowFrames = 0;
  private liveScratchLowFrames = 0;
  private autoScaleStats = {
    frozenHits: 0,
    incrementalLiveHits: 0,
    fullSortMisses: 0,
    quickselectMisses: 0,
    fixedBypassHits: 0,
    lastCellCount: 0,
  };
  private visibilityObservedDoc: Document | null = null;
  private visibilityObservedCanvas: CanvasTarget | null = null;
  private visibilityObserver: IntersectionObserver | null = null;
  private visibilityObservedIntersecting: boolean | null = null;
  private readonly handleDocumentVisibilityChange = (): void => {
    if (this.disposed) return;
    if (this.visibilityObservedDoc?.visibilityState === "hidden") {
      this.releaseRasterCache();
    } else if (
      this.needsRedrawOnVisible
      && !this.isVisibilityHidden(this.visibilityObservedCanvas ?? undefined)
    ) {
      this.needsRedrawOnVisible = false;
      this.invalidate();
    }
  };
  private readonly liveTimer: ReturnType<typeof setInterval>;
  private readonly unsubscribe: () => void;

  constructor(options: OrderbookHeatmapOverlayOptions) {
    this.fetchHeatmap = options.fetch;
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
          this.abortAllHoverRequests();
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
      if (!this.active() || this.isReplayActive() || this.isVisibilityHidden(this.visibilityObservedCanvas ?? undefined)) return;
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

  private isCurrentlyActive(): boolean {
    const settings = this.trySettings();
    return settings !== null && this.activeFor(settings);
  }

  private resolveBucketStep(settings: OrderbookHeatmapSettings, series?: FootprintSeries): number {
    if (isOrderbookHeatmapHistoryMarket(this.getMarket())) {
      return settings.bucketStep;
    }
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
    if (bars !== undefined) {
      for (const bar of bars) {
        if (bar.t < minChangedTime) minChangedTime = bar.t;
      }
    }
    if (
      allowLiveOnly &&
      this.lastSeriesLiveBarTime > Number.NEGATIVE_INFINITY &&
      bars !== undefined
    ) {
      this.barsRevision++;
      if (bars.every((bar) => bar.t >= this.lastSeriesLiveBarTime)) {
        this.residentDirtyFromTime = Math.min(this.residentDirtyFromTime, minChangedTime);
        this.cellRasterDirtyFromTime = Math.min(this.cellRasterDirtyFromTime, minChangedTime);
        this.liveTailSyncRevision++;
        return;
      }
      if (
        this.currentTier &&
        minChangedTime >= this.lastSeriesLiveBarTime - 8 * this.currentTier.periodMs
      ) {
        this.residentDirtyFromTime = Math.min(this.residentDirtyFromTime, minChangedTime);
        this.cellRasterDirtyFromTime = Math.min(this.cellRasterDirtyFromTime, minChangedTime);
        this.historicalBarsRevision++;
        this.liveTailSyncRevision++;
        return;
      }
    }
    this.barsRevision++;
    this.historicalBarsRevision++;
    this.gpuSyncGeneration++;
    this.residentDirtyFromTime = Number.POSITIVE_INFINITY;
    this.cellRasterDirtyFromTime = Number.POSITIVE_INFINITY;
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
    if (Number.isFinite(this.residentCoverageThreshold) && threshold > this.residentCoverageThreshold) {
      this.residentCoverageThreshold = threshold;
    }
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

  /** Handles incoming transport-agnostic live-tail invalidation or bars push. */
  handleLiveTailEvent(event?: LiveHeatmapTailEvent): void {
    if (this.disposed || !this.active()) return;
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
      const isHistoryMarket = isOrderbookHeatmapHistoryMarket(currentMarket);
      if (isHistoryMarket && this.currentTier.name !== "1m") return;
      const settings = this.settings;
      if (this.dataKey === "") {
        this.dataKey = this.dataKeyFor(settings, this.currentTier);
      }
      const now = this.now();
      this.lastLiveEventAt = now;
      if (this.liveDebounceTimer) {
        clearTimeout(this.liveDebounceTimer);
        this.liveDebounceTimer = null;
      }
      let barsToMerge = event.bars;
      let mergeProvenance: HeatmapBarProvenanceEntry | undefined;
      const periodMs = this.currentTier.periodMs;
      if (barsToMerge === undefined && event.canonicalBars !== undefined) {
        const projectedIncoming: OrderbookHeatmapBar[] = [];
        for (const rawBar of event.canonicalBars) {
          const snappedT = isHistoryMarket ? rawBar.t : Math.floor(rawBar.t / periodMs) * periodMs;
          const bar = snappedT === rawBar.t ? rawBar : { ...rawBar, t: snappedT };
          this.canonicalTailBars.set(snappedT, bar);
          projectedIncoming.push(this.projectCanonicalBar(bar, settings));
        }
        while (this.canonicalTailBars.size > 1000) {
          const oldest = this.canonicalTailBars.keys().next().value;
          if (oldest === undefined) break;
          this.canonicalTailBars.delete(oldest);
        }
        barsToMerge = projectedIncoming;
        this.canonicalProjectionKey = this.canonicalProjectionKeyFor(settings, this.currentTier);
        mergeProvenance = { source: "canonical-tail", bucketStep: 25 };
      } else if (barsToMerge && !isHistoryMarket) {
        const hasStep =
          (Number.isFinite(settings.bucketStep) && settings.bucketStep > 0)
          || this.resolvedRelativeBucketStep > 0;
        const resolvedStep = hasStep ? this.resolveBucketStep(settings) : 0;
        const alignedByTime = new Map<number, OrderbookHeatmapBar>();
        for (const bar of barsToMerge) {
          const snappedT = Math.floor(bar.t / periodMs) * periodMs;
          const rawBar = snappedT === bar.t ? bar : { t: snappedT, cells: bar.cells };
          this.rawLiveBars.set(snappedT, rawBar);
          const normalized = resolvedStep > 0
            ? rebucketHeatmapBar(rawBar, resolvedStep)
            : rawBar;
          alignedByTime.set(snappedT, normalized);
        }
        barsToMerge = Array.from(alignedByTime.values());
        mergeProvenance = { source: "raw-live", bucketStep: 0 };
      } else if (barsToMerge) {
        mergeProvenance = { source: "rest-chunk", bucketStep: this.resolveBucketStep(settings) };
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
        const liveChunkStart = heatmapChunkStart(now, this.currentTier);
        const existing = this.chunks.get(liveChunkStart);
        if (existing && existing.status === "ready") {
          existing.fetchedAt = now;
        }
        if (!hadBarsBefore && this.bars.size > 0) {
          this.emitStatus();
        }
        if (changed.length > 0 || evicted) this.invalidate();
      }
      return;
    }

    // Invalidation signal without bars (Stage 1 health ping): coalesce and refresh only the live tail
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
          if (this.deleteBarTime(t)) count++;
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
    if (this.liveDebounceTimer) return;
    this.liveDebounceTimer = setTimeout(() => {
      this.liveDebounceTimer = null;
      if (!this.active()) return;
      this.refreshLiveTailOnly();
    }, this.liveDebounceMs);
  }

  /** Re-fetches only the newest tail of the live chunk holding "now"; never drops or re-reads historical chunks. */
  private refreshLiveTailOnly(): void {
    if (!this.active() || !this.currentTier) return;
    if (!isOrderbookHeatmapHistoryMarket(this.getMarket()) || !this.fetchHeatmap) return;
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
    if (this.hoverTimer) clearTimeout(this.hoverTimer);
    if (this.liveDebounceTimer) clearTimeout(this.liveDebounceTimer);
    if (this.scaleSettleTimer) {
      clearTimeout(this.scaleSettleTimer);
      this.scaleSettleTimer = null;
    }
    if (this.gpuMotionSettleTimer) {
      clearTimeout(this.gpuMotionSettleTimer);
      this.gpuMotionSettleTimer = null;
    }
    this.unsubscribe();
    this.unsubscribeLiveTail?.();
    this.unsubscribeLiveTail = null;
    this.liveTailRequestKey = "";
    this.releaseVisibilityTracking();
    this.canonicalTailBars.clear();
    this.scratchValueCount = 0;
    if (this.scratchValues.length > 65_536) {
      this.scratchValues = new Float64Array(1024);
    }
    this.subpixelColMaxVal = null;
    this.subpixelColActiveYs = null;
    this.reset("");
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
      !isOrderbookHeatmapHistoryMarket(this.getMarket())
      && this.dataKey.startsWith(prefix)
      && (this.bars.size > 0 || this.rawLiveBars.size > 0)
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
      this.hoverWindows = new Map();
      this.lastCollectedKey = "";
      this.lastCollected = null;
      this.lastCollectedRange = null;
      this.autoScaleCache = null;
      this.autoScaleHistCache = null;
      this.autoScaleInputSig = "";
      this.autoScaleViewportKey = "";
      this.autoScaleBarsRevision = -1;
      this.gpuMotionWindow = null;
      this.lastGpuExactPrepareKey = "";
      this.residentPriceOrigin = Number.NaN;
      this.residentPriceOriginInitializedFromBars = false;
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
    if (this.hoverTimer) {
      clearTimeout(this.hoverTimer);
      this.hoverTimer = null;
    }
    if (this.scaleSettleTimer) {
      clearTimeout(this.scaleSettleTimer);
      this.scaleSettleTimer = null;
    }
    if (this.gpuMotionSettleTimer) {
      clearTimeout(this.gpuMotionSettleTimer);
      this.gpuMotionSettleTimer = null;
    }
    this.scaleViewportKey = "";
    this.scaleViewportChangedAt = Number.NEGATIVE_INFINITY;
    this.gpuMotionViewportKey = "";
    this.gpuMotionChangedAt = Number.NEGATIVE_INFINITY;
    this.gpuMotionWindow = null;
    this.gpuMotionWindowDisabled = false;
    this.gpuMotionLastColWidth = 0;
    this.gpuMotionLastPriceTop = Number.NaN;
    this.gpuMotionLastPricePerPx = Number.NaN;
    this.lastGpuExactPrepareKey = "";
    this.gpuHistReuseCache = null;
    this.scratchLowFrames = 0;
    this.liveScratchLowFrames = 0;
    this.autoScaleCache = null;
    this.autoScaleHistCache = null;
    this.autoScaleInputSig = "";
    this.autoScaleViewportKey = "";
    this.autoScaleBarsRevision = -1;
    this.residentDirtyFromTime = Number.POSITIVE_INFINITY;
    this.cellRasterDirtyFromTime = Number.POSITIVE_INFINITY;
    this.sortedBarTimes = [];
    this.barKeysRevision++;
    this.sortedBarTimesKeysRevision = -1;
    this.residentCoverageThreshold = Number.NaN;
    this.lastResidentSeries = null;
    this.lastResidentSeriesStructureRevision = -1;
    this.lastResidentPrevLastBarTime = Number.NaN;
    this.pendingHoverKey = "";
    this.lastLiveEventAt = 0;
    for (const controller of this.inFlight) controller.abort();
    this.inFlight.clear();
    this.abortAllHoverRequests();
    this.dataKey = key;
    this.bars = new Map();
    this.rawLiveBars.clear();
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
    this.hoverWindows = new Map();
    // Dropping the data identity also releases the owned same-frame visible list.
    this.lastCollectedKey = "";
    this.lastCollected = null;
    this.lastCollectedRange = null;
    this.lastSeriesLiveBarTime = Number.NEGATIVE_INFINITY;
    this.residentPriceOrigin = Number.NaN;
    this.residentPriceOriginInitializedFromBars = false;
    this.releaseRasterCache();
    this.bumpBarsRevision();
    this.emitStatus();
  }

  private baseRequest(tier: HeatmapTier): Pick<OrderbookHeatmapRequest, "source" | "sources" | "resolution" | "bucketStep"> {
    const settings = this.settings;
    if (settings.mode === "custom") {
      return {
        source: "custom",
        sources: normalizeOrderbookHeatmapSources(settings.customSources ?? []),
        resolution: tier.name,
        bucketStep: settings.bucketStep,
      };
    }
    return {
      source: settings.mode === "single" ? "single" : "aggregated",
      resolution: tier.name,
      bucketStep: settings.bucketStep,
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
    let rawLiveBars = 0;
    let canonicalTailBars = 0;
    let workerChunkBars = 0;
    let restChunkBars = 0;
    let nonRawBars = 0;
    let coarsestNonRawStep: number | null = null;
    let barsCells = 0;
    let rawLiveCells = 0;

    for (const [t, bar] of this.bars) {
      barsCells += bar.cells.length;
      if (this.rawLiveBars.has(t)) {
        rawLiveBars++;
        continue;
      }
      nonRawBars++;
      const prov = this.barProvenance.get(t);
      const source = prov?.source ?? (this.canonicalTailBars.has(t) ? "canonical-tail" : "worker-chunk");
      const step = source === "canonical-tail" ? 25 : (prov && prov.bucketStep > 0 ? prov.bucketStep : null);
      if (source === "canonical-tail") {
        canonicalTailBars++;
      } else if (source === "rest-chunk") {
        restChunkBars++;
      } else {
        workerChunkBars++;
      }
      if (step !== null && (coarsestNonRawStep === null || step > coarsestNonRawStep)) {
        coarsestNonRawStep = step;
      }
    }

    for (const rawBar of this.rawLiveBars.values()) {
      rawLiveCells += rawBar.cells.length;
    }

    let totalLiveBudgetCells = rawLiveCells;
    for (const barTime of this.liveBarTimes) {
      const bar = this.bars.get(barTime);
      if (bar) totalLiveBudgetCells += bar.cells.length;
    }

    let kind: OrderbookHeatmapStoredResolutionKind;
    if (this.bars.size === 0 && this.rawLiveBars.size === 0) {
      kind = "empty";
    } else if (nonRawBars === 0) {
      kind = "raw-lossless";
    } else if (rawLiveBars > 0 || (canonicalTailBars > 0 && (workerChunkBars > 0 || restChunkBars > 0))) {
      kind = "mixed";
    } else if (canonicalTailBars > 0) {
      kind = "canonical-25";
    } else {
      kind = "stored-bucketed";
    }

    return {
      kind,
      losslessRebucket: nonRawBars === 0,
      hasNonRawBars: nonRawBars > 0,
      storedBucketStep: coarsestNonRawStep,
      totalBars: this.bars.size,
      rawLiveBars,
      canonicalTailBars,
      workerChunkBars,
      restChunkBars,
      nonRawBars,
      rawLiveCells,
      barsCells,
      totalLiveBudgetCells,
      maxLiveTailCells: MAX_LIVE_TAIL_CELLS,
      rawEstimatedBytes: this.rawLiveBars.size * 64 + rawLiveCells * 48,
    };
  }

  /** Returns current loading, error, and source-coverage status for this overlay instance. */
  getStatus(): OrderbookHeatmapRuntimeStatus {
    const isHistoryMarket = isOrderbookHeatmapHistoryMarket(this.getMarket());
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
    this.explicitVisible = visible;
    if (!visible) {
      this.releaseRasterCache();
    } else if (
      this.needsRedrawOnVisible
      && !this.isVisibilityHidden(this.visibilityObservedCanvas ?? undefined)
    ) {
      this.needsRedrawOnVisible = false;
      this.invalidate();
    }
  }

  /** Test-only seam: every WebGL2 GPU frame takes the exact prepare, so cold prepare cost can be measured during motion. */
  setGpuMotionReuseDisabledForTest(disabled: boolean): void {
    this.gpuMotionReuseDisabledForTest = disabled;
    if (disabled) this.gpuMotionWindow = null;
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

  /** Test-only seam: disables ImageData column aggregation for colWidth < 0.5 to benchmark legacy fillRect. */
  setSubpixelImageDataDisabledForTest(disabled: boolean): void {
    this.subpixelImageDataDisabledForTest = disabled;
  }

  /** Suppresses hover fetches while the pointer is actively dragging the chart. */
  setPointerDragging(active: boolean): void {
    this.pointerDragging = active;
    if (active && this.hoverTimer) {
      clearTimeout(this.hoverTimer);
      this.hoverTimer = null;
      this.pendingHoverKey = "";
    }
  }

  private isViewportMoving(): boolean {
    return this.now() - this.rasterViewportChangedAt < HEATMAP_CPU_RASTER_QUIET_MS;
  }

  /** Releases this overlay's CPU raster memory (screen raster and cell raster) and returns reserved bytes once. */
  releaseRasterCache(): void {
    this.cellRaster?.release();
    this.releaseScreenRasterCache();
  }

  /** Releases the device-pixel screen raster only. */
  private releaseScreenRasterCache(): void {
    this.lastRasterKey = "";
    this.lastRasterViewportKey = "";
    this.rasterViewportChangedAt = Number.NEGATIVE_INFINITY;
    this.rasterCacheHasCells = false;
    this.rasterCacheFloor = 0;
    this.rasterCacheCeiling = 0;
    this.rasterCacheThreshold = 0;
    this.rasterCacheOpacity = 0.85;
    this.rasterCacheDataSig = "";
    this.rasterCacheView = null;
    this.rasterCacheHistRightCss = 0;
    this.rasterCacheOriginX = 0;
    this.rasterCacheOriginY = 0;
    this.rasterCacheBlitBounds = null;
    this.rasterImageData = null;
    this.rasterImageDataU32 = null;
    if (this.rasterCacheCanvas) {
      try {
        this.rasterCacheCanvas.width = 0;
        this.rasterCacheCanvas.height = 0;
      } catch {
        // Ignore mock canvases with readonly dimensions on teardown.
      }
      this.rasterCacheCanvas = null;
    }
    if (this.rasterReservedBytes > 0) {
      moduleCpuRasterReservedBytes = Math.max(0, moduleCpuRasterReservedBytes - this.rasterReservedBytes);
      this.rasterReservedBytes = 0;
    }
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
    return { ...this.rasterStats, storedBars: this.bars.size };
  }

  /** Bytes reserved by this overlay's CPU raster cache canvas. */
  getRasterCacheBytes(): number {
    return this.rasterReservedBytes;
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
      ...this.autoScaleStats,
      visibleFloor: this.visibleFloor,
      visibleCeiling: this.visibleCeiling,
    };
  }

  private syncVisibilityTracking(canvas: CanvasTarget | undefined): void {
    if (this.disposed) return;
    const nextDoc = getCanvasOwnerDocument(canvas);
    if (nextDoc !== this.visibilityObservedDoc) {
      if (this.visibilityObservedDoc && typeof this.visibilityObservedDoc.removeEventListener === "function") {
        this.visibilityObservedDoc.removeEventListener("visibilitychange", this.handleDocumentVisibilityChange);
      }
      this.visibilityObservedDoc = nextDoc;
      if (nextDoc && typeof nextDoc.addEventListener === "function") {
        nextDoc.addEventListener("visibilitychange", this.handleDocumentVisibilityChange);
      }
    }

    const nextCanvas = canvas ?? null;
    if (nextCanvas !== this.visibilityObservedCanvas) {
      if (this.visibilityObserver) {
        try {
          this.visibilityObserver.disconnect();
        } catch {
          // Ignore mock observer teardown failures.
        }
        this.visibilityObserver = null;
      }
      this.visibilityObservedCanvas = nextCanvas;
      this.visibilityObservedIntersecting = null;
      if (nextCanvas && nextDoc && !isOffscreenCanvas(nextCanvas)) {
        const ObserverCtor =
          (nextDoc as { defaultView?: { IntersectionObserver?: typeof IntersectionObserver } | null } | null)
            ?.defaultView?.IntersectionObserver
          ?? (typeof IntersectionObserver === "function" ? IntersectionObserver : undefined);
        if (typeof ObserverCtor === "function") {
          try {
            const observer = new ObserverCtor((entries) => {
              if (this.disposed || this.visibilityObserver !== observer) return;
              const entry = entries[entries.length - 1];
              if (!entry) return;
              this.visibilityObservedIntersecting = entry.isIntersecting;
              if (!entry.isIntersecting) {
                this.releaseRasterCache();
              } else if (
                this.needsRedrawOnVisible
                && !this.isVisibilityHidden(this.visibilityObservedCanvas ?? undefined)
              ) {
                this.needsRedrawOnVisible = false;
                this.invalidate();
              }
            });
            observer.observe(nextCanvas);
            this.visibilityObserver = observer;
          } catch {
            // Non-Element mock targets are ignored when native IntersectionObserver exists.
            this.visibilityObserver = null;
          }
        }
      }
    }
  }

  private isVisibilityHidden(canvas: CanvasTarget | undefined): boolean {
    if (!this.explicitVisible) return true;
    const doc = getCanvasOwnerDocument(canvas) ?? this.visibilityObservedDoc;
    if (doc?.visibilityState === "hidden") return true;
    if ((canvas as { isConnected?: boolean } | undefined)?.isConnected === false) return true;
    if (canvas && canvas === this.visibilityObservedCanvas && this.visibilityObservedIntersecting === false) {
      return true;
    }
    return false;
  }

  private releaseVisibilityTracking(): void {
    if (this.visibilityObserver) {
      try {
        this.visibilityObserver.disconnect();
      } catch {
        // Ignore mock observer teardown failures.
      }
      this.visibilityObserver = null;
    }
    this.visibilityObservedCanvas = null;
    this.visibilityObservedIntersecting = null;
    if (this.visibilityObservedDoc && typeof this.visibilityObservedDoc.removeEventListener === "function") {
      this.visibilityObservedDoc.removeEventListener("visibilitychange", this.handleDocumentVisibilityChange);
    }
    this.visibilityObservedDoc = null;
  }

  /** Draws cells for the visible bars and requests any chunk they still need. */
  draw(ctx: CanvasRenderingContext2D, view: View, series: FootprintSeries, range: [number, number]): void {
    this.syncVisibilityTracking(ctx.canvas);
    const hidden = this.isVisibilityHidden(ctx.canvas);
    if (hidden) {
      this.releaseRasterCache();
      this.needsRedrawOnVisible = true;
      this.beginFrame(series, range);
      return;
    }
    this.needsRedrawOnVisible = false;
    const frame = this.beginFrame(series, range);
    if (!frame) {
      setGpuFeaturePath("heatmap", this.active() ? "cpu-raster" : "off");
      return;
    }
    setGpuFeaturePath("heatmap", "cpu-raster");
    const startedAt = isPerformanceTelemetryEnabled() ? performance.now() : null;
    try {
      if (this.tryCellRaster(ctx, view, series, frame)) return;
      const canvasWidth = ctx.canvas?.width ?? 0;
      const canvasHeight = ctx.canvas?.height ?? 0;
      const rasterKey = `${this.frameCacheKey(view, series, frame)}|${canvasWidth}|${canvasHeight}`;
      const rasterDataSig = this.rasterDataSignature(view, series, frame, canvasWidth, canvasHeight);
      const viewportKey = `${view.offsetX}|${view.colWidth}|${view.priceTop}|${view.pricePerPx}`;
      const now = this.now();
      if (this.lastRasterViewportKey && this.lastRasterViewportKey !== viewportKey) {
        this.rasterViewportChangedAt = now;
      }
      this.lastRasterViewportKey = viewportKey;
      const viewportMoving = now - this.rasterViewportChangedAt < HEATMAP_CPU_RASTER_QUIET_MS;
      const ownerDoc = getCanvasOwnerDocument(ctx.canvas);
      const rasterEligible =
        !this.rasterCacheDisabledForTest &&
        !hidden &&
        canvasWidth > 0 &&
        canvasHeight > 0 &&
        (typeof ownerDoc?.createElement === "function" || typeof OffscreenCanvas === "function") &&
        typeof ctx.drawImage === "function";

      const canUseRasterCache = rasterEligible && !viewportMoving;
      if (rasterEligible && viewportMoving) {
        incrementPerformanceCounter("chart.cpu.heatmap.raster.skip");
        const transform = this.resolveCtxTransform(ctx, view);
        if (this.tryMotionRasterReuse(ctx, view, series, frame, rasterDataSig, canvasWidth, canvasHeight, transform)) {
          return;
        }
      }
      if (!rasterEligible && (this.rasterCacheCanvas || this.rasterReservedBytes > 0)) {
        this.releaseRasterCache();
      }

      if (
        canUseRasterCache &&
        this.lastRasterKey === rasterKey &&
        (!this.rasterCacheHasCells || this.rasterCacheCanvas)
      ) {
        this.visibleFloor = this.rasterCacheFloor;
        this.visibleCeiling = this.rasterCacheCeiling;
        this.visibleThreshold = this.rasterCacheThreshold;
        this.visibleOpacity = this.rasterCacheOpacity;
        if (this.rasterCacheHasCells) {
          this.blitRasterCache(ctx);
        }
        this.rasterStats.cacheHits++;
        incrementPerformanceCounter("chart.cpu.heatmap.raster.hit");
        return;
      }

      // Streaming CPU path: reuse frozen/settled range when available (1 pass),
      // otherwise resolve Auto P96 incrementally from cached history + live tail.
      const fixedCeiling = this.resolveFixedCeiling(frame.settings);
      const replayActive = this.isReplayActive();
      const scalePlan = this.evaluateAutoScale(view, series, frame.settings, frame.threshold, fixedCeiling, replayActive);
      let resolved: { floor: number; ceiling: number; opacity: number };
      let knownCellCount: number | null = null;
      if (scalePlan.needsScan) {
        const scanned = this.resolveAutoScaleValues(
          view,
          series,
          frame,
          scalePlan,
          fixedCeiling,
          replayActive,
        );
        resolved = scanned.resolved;
        knownCellCount = scanned.knownCellCount;
      } else {
        resolved = {
          floor: scalePlan.floor,
          ceiling: scalePlan.ceiling,
          opacity: resolveOrderbookHeatmapOpacity(frame.settings.opacity),
        };
      }
      this.visibleFloor = resolved.floor;
      this.visibleCeiling = resolved.ceiling;
      this.visibleThreshold = frame.threshold;
      this.visibleOpacity = resolved.opacity;
      if (knownCellCount === 0) {
        this.releaseRasterCache();
        if (canUseRasterCache) {
          this.lastRasterKey = rasterKey;
          this.rasterCacheHasCells = false;
          this.rasterCacheFloor = resolved.floor;
          this.rasterCacheCeiling = resolved.ceiling;
          this.rasterCacheThreshold = frame.threshold;
          this.rasterCacheOpacity = resolved.opacity;
        }
        return;
      }

      if (rasterEligible) {
        const transform = this.resolveCtxTransform(ctx, view);
        if (
          canUseRasterCache &&
          this.tryStaticLiveTailPatch(
            ctx,
            view,
            series,
            frame,
            rasterKey,
            rasterDataSig,
            canvasWidth,
            canvasHeight,
            transform,
            resolved,
          )
        ) {
          return;
        }
        let budgetExceeded = false;
        const offCtx = this.ensureRasterCacheCanvas(
          ownerDoc,
          canvasWidth,
          canvasHeight,
          true,
          () => { budgetExceeded = true; },
        );
        const canMotionImageDataReanchor =
          !viewportMoving
          || (
            offCtx !== null
            && (view.colWidth >= 1 || (view.colWidth < 0.5 && !this.subpixelImageDataDisabledForTest))
            && transform.b === 0
            && transform.c === 0
            && transform.a > 0
            && transform.d > 0
            && typeof offCtx.createImageData === "function"
            && typeof offCtx.putImageData === "function"
          );
        if (offCtx && canMotionImageDataReanchor) {
          const paintBounds = {
            minX: Number.POSITIVE_INFINITY,
            minY: Number.POSITIVE_INFINITY,
            maxX: Number.NEGATIVE_INFINITY,
            maxY: Number.NEGATIVE_INFINITY,
          };
          offCtx.save();
          offCtx.setTransform?.(1, 0, 0, 1, 0, 0);
          offCtx.clearRect(0, 0, canvasWidth, canvasHeight);
          offCtx.setTransform?.(
            transform.a,
            transform.b,
            transform.c,
            transform.d,
            transform.e,
            transform.f,
          );
          const paintedCells = this.paintCellsToContext(
            offCtx,
            view,
            series,
            frame,
            frame.first,
            frame.last,
            undefined,
            paintBounds,
            transform,
          );
          offCtx.restore();
          if (paintedCells === 0) {
            this.releaseRasterCache();
            if (canUseRasterCache) {
              this.lastRasterKey = rasterKey;
              this.rasterCacheHasCells = false;
              this.rasterCacheFloor = resolved.floor;
              this.rasterCacheCeiling = resolved.ceiling;
              this.rasterCacheThreshold = frame.threshold;
              this.rasterCacheOpacity = resolved.opacity;
            }
            return;
          }
          this.rasterCacheOriginX = 0;
          this.rasterCacheOriginY = 0;
          if (
            transform.b === 0
            && transform.c === 0
            && Number.isFinite(paintBounds.minX)
            && Number.isFinite(paintBounds.maxX)
          ) {
            const bx = Math.max(0, Math.floor(paintBounds.minX * transform.a + transform.e));
            const by = Math.max(0, Math.floor(paintBounds.minY * transform.d + transform.f));
            const br = Math.min(canvasWidth, Math.ceil(paintBounds.maxX * transform.a + transform.e));
            const bb = Math.min(canvasHeight, Math.ceil(paintBounds.maxY * transform.d + transform.f));
            this.rasterCacheBlitBounds = br > bx && bb > by ? { x: bx, y: by, w: br - bx, h: bb - by } : null;
          } else {
            this.rasterCacheBlitBounds = null;
          }
          this.recordRasterCacheMeta(
            view,
            series,
            viewportMoving ? "" : rasterKey,
            rasterDataSig,
            resolved,
            frame.threshold,
            transform,
          );
          this.blitRasterCache(ctx);
          if (!viewportMoving) {
            this.rasterStats.cacheMisses++;
          }
          incrementPerformanceCounter(
            viewportMoving ? "chart.cpu.heatmap.raster.direct" : "chart.cpu.heatmap.raster.miss",
          );
          return;
        }
        if (budgetExceeded && transform.b === 0 && transform.c === 0) {
          const denseThreshold = 256;
          let denseCount = knownCellCount;
          if (denseCount === null) {
            let count = 0;
            this.forEachVisibleCell(view, series, frame, denseThreshold, () => {
              count++;
            });
            denseCount = count;
          }
          if (denseCount >= denseThreshold) {
            const drawWidth = Math.max(1, view.colWidth);
            const xStart = view.xOfIndex(frame.first);
            const xEnd = view.xOfIndex(frame.last) + drawWidth;
            const occLeft = Math.max(view.area.left, Math.min(xStart, xEnd));
            const occRight = Math.min(view.area.left + view.area.width, Math.max(xStart, xEnd));
            const occTop = view.area.top;
            const occBottom = view.area.top + view.area.height;
            const rx = Math.max(0, Math.floor(occLeft * transform.a + transform.e));
            const ry = Math.max(0, Math.floor(occTop * transform.d + transform.f));
            const rr = Math.min(canvasWidth, Math.ceil(occRight * transform.a + transform.e));
            const rb = Math.min(canvasHeight, Math.ceil(occBottom * transform.d + transform.f));
            const rw = rr - rx;
            const rh = rb - ry;
            if (rw > 0 && rh > 0 && (rw < canvasWidth || rh < canvasHeight)) {
              const croppedCtx = this.ensureRasterCacheCanvas(ownerDoc, rw, rh, true);
              if (croppedCtx) {
                croppedCtx.save();
                croppedCtx.setTransform?.(1, 0, 0, 1, 0, 0);
                croppedCtx.clearRect(0, 0, rw, rh);
                const croppedTransform = {
                  a: transform.a,
                  b: transform.b,
                  c: transform.c,
                  d: transform.d,
                  e: transform.e - rx,
                  f: transform.f - ry,
                };
                croppedCtx.setTransform?.(
                  croppedTransform.a,
                  croppedTransform.b,
                  croppedTransform.c,
                  croppedTransform.d,
                  croppedTransform.e,
                  croppedTransform.f,
                );
                const paintedCells = this.paintCellsToContext(
                  croppedCtx,
                  view,
                  series,
                  frame,
                  frame.first,
                  frame.last,
                  undefined,
                  undefined,
                  croppedTransform,
                );
                croppedCtx.restore();
                if (paintedCells === 0) {
                  this.releaseRasterCache();
                  if (canUseRasterCache) {
                    this.lastRasterKey = rasterKey;
                    this.rasterCacheHasCells = false;
                    this.rasterCacheFloor = resolved.floor;
                    this.rasterCacheCeiling = resolved.ceiling;
                    this.rasterCacheThreshold = frame.threshold;
                    this.rasterCacheOpacity = resolved.opacity;
                  }
                  return;
                }
                this.rasterCacheOriginX = rx;
                this.rasterCacheOriginY = ry;
                this.rasterCacheBlitBounds = null;
                this.recordRasterCacheMeta(view, series, rasterKey, rasterDataSig, resolved, frame.threshold, transform);
                this.blitRasterCache(ctx);
                this.rasterStats.cacheMisses++;
                incrementPerformanceCounter("chart.cpu.heatmap.raster.miss");
                return;
              }
            }
          }
          incrementPerformanceCounter("chart.cpu.heatmap.raster.budgetFallback");
        } else if (budgetExceeded) {
          incrementPerformanceCounter("chart.cpu.heatmap.raster.budgetFallback");
        }
      }

      incrementPerformanceCounter("chart.cpu.heatmap.raster.direct");
      const paintedCells = this.paintCellsToContext(ctx, view, series, frame);
      if (paintedCells === 0) {
        this.releaseRasterCache();
      }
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
    if (typeof OffscreenCanvas !== "function" && typeof ownerDoc?.createElement !== "function") return false;
    this.cellRasterOwnerDoc = ownerDoc;
    if (!this.cellRaster) {
      this.cellRaster = new HeatmapCellRasterCache((width, height) => this.createCellRasterBitmap(width, height));
      if (this.cellRasterBudgetBytesForTest !== null) this.cellRaster.setBudgetBytesForTest(this.cellRasterBudgetBytesForTest);
    }
    const scene = this.buildResidentScene(view, series, frame, true, "cell");
    const result = this.cellRaster.draw(ctx as unknown as HeatmapCellRasterTarget, scene, view.area);
    if (result !== "drawn") return false;
    // The cell raster holds the picture now; the screen raster would only hold memory.
    if (this.rasterCacheCanvas || this.rasterReservedBytes > 0) this.releaseScreenRasterCache();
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

  private resolveCtxTransform(ctx: CanvasRenderingContext2D, view: View): {
    a: number;
    b: number;
    c: number;
    d: number;
    e: number;
    f: number;
  } {
    const transform = typeof ctx.getTransform === "function" ? ctx.getTransform() : null;
    if (
      transform &&
      Number.isFinite(transform.a) &&
      Number.isFinite(transform.b) &&
      Number.isFinite(transform.c) &&
      Number.isFinite(transform.d) &&
      Number.isFinite(transform.e) &&
      Number.isFinite(transform.f)
    ) {
      return {
        a: transform.a,
        b: transform.b,
        c: transform.c,
        d: transform.d,
        e: transform.e,
        f: transform.f,
      };
    }
    const dpr = view.pixelRatio !== null && view.pixelRatio !== undefined && view.pixelRatio > 0
      ? view.pixelRatio
      : 1;
    return { a: dpr, b: 0, c: 0, d: dpr, e: 0, f: 0 };
  }

  private rasterDataSignature(
    view: View,
    series: FootprintSeries,
    frame: HeatmapFramePreamble,
    canvasWidth: number,
    canvasHeight: number,
  ): string {
    const opacity = resolveOrderbookHeatmapOpacity(frame.settings.opacity);
    const scaleMode = frame.settings.scaleMode ?? "auto";
    const fixedCeiling = scaleMode === "fixed" ? (frame.settings.fixedCeiling?.[frame.settings.unit] ?? 0) : 0;
    const contrast = frame.settings.contrast ?? "medium";
    const palette = heatmapPaletteKey(this.paletteSpecFor(frame.settings.palette));
    const replayActive = this.isReplayActive();
    const priceScaleMode = view.priceScaleMode ?? 0;
    const seriesStructRev = (series as { structureRevision?: number }).structureRevision ?? 0;
    return `${this.dataKey}|${frame.settings.unit}|${frame.threshold}|${opacity}|${scaleMode}|${fixedCeiling}|${contrast}|${palette}|${this.historicalBarsRevision}|${seriesIdentityId(series)}|${seriesStructRev}|${series.length}|${replayActive}|${priceScaleMode}|${canvasWidth}|${canvasHeight}`;
  }

  private recordRasterCacheMeta(
    view: View,
    series: FootprintSeries,
    rasterKey: string,
    rasterDataSig: string,
    resolved: { floor: number; ceiling: number; opacity: number },
    threshold: number,
    transform: { a: number; d: number; e: number; f: number },
  ): void {
    const replayActive = this.isReplayActive();
    const areaRight = view.area.left + view.area.width;
    const oldLiveX = series.length > 0 ? view.xOfIndex(series.length - 1) : areaRight;
    this.lastRasterKey = rasterKey;
    this.rasterCacheHasCells = true;
    this.rasterCacheFloor = resolved.floor;
    this.rasterCacheCeiling = resolved.ceiling;
    this.rasterCacheThreshold = threshold;
    this.rasterCacheOpacity = resolved.opacity;
    this.rasterCacheDataSig = rasterDataSig;
    this.rasterCacheHistRightCss = !replayActive && series.length > 0 ? Math.min(areaRight, oldLiveX) : areaRight;
    this.rasterCacheView = {
      offsetX: view.offsetX,
      colWidth: view.colWidth,
      priceTop: view.priceTop,
      pricePerPx: view.pricePerPx,
      areaLeft: view.area.left,
      areaTop: view.area.top,
      areaWidth: view.area.width,
      areaHeight: view.area.height,
      transformA: transform.a,
      transformD: transform.d,
      transformE: transform.e,
      transformF: transform.f,
    };
  }

  private rasterCacheViewMatches(
    view: View,
    transform: { a: number; b: number; c: number; d: number; e: number; f: number },
  ): boolean {
    const cached = this.rasterCacheView;
    if (!cached || transform.b !== 0 || transform.c !== 0) return false;
    return (
      cached.offsetX === view.offsetX &&
      cached.colWidth === view.colWidth &&
      cached.priceTop === view.priceTop &&
      cached.pricePerPx === view.pricePerPx &&
      cached.areaLeft === view.area.left &&
      cached.areaTop === view.area.top &&
      cached.areaWidth === view.area.width &&
      cached.areaHeight === view.area.height &&
      cached.transformA === transform.a &&
      cached.transformD === transform.d &&
      cached.transformE === transform.e &&
      cached.transformF === transform.f
    );
  }

  /**
   * Reuses the cached historical raster during pan/zoom (`viewportMoving === true`).
   * Trade-offs while moving:
   * - In Auto (P96) mode, cached `floor`/`ceiling` are held until motion settles and full redraw updates them.
   * - `0.5-2x` zoom blitting (`imageSmoothingEnabled = false`) is transient until the post-quiet full rebuild runs.
   */
  private tryMotionRasterReuse(
    ctx: CanvasRenderingContext2D,
    view: View,
    series: FootprintSeries,
    frame: HeatmapFramePreamble,
    rasterDataSig: string,
    canvasWidth: number,
    canvasHeight: number,
    transform: { a: number; b: number; c: number; d: number; e: number; f: number },
  ): boolean {
    const cachedView = this.rasterCacheView;
    const isLog = typeof view.isLogScale === "function" && view.isLogScale();
    const hasCroppedOrigin = this.rasterCacheOriginX !== 0 || this.rasterCacheOriginY !== 0;
    if (
      !this.rasterCacheCanvas ||
      !this.rasterCacheHasCells ||
      isLog ||
      this.rasterCacheDataSig !== rasterDataSig ||
      !cachedView ||
      transform.b !== 0 ||
      transform.c !== 0 ||
      !(transform.a > 0 && transform.d > 0) ||
      !(cachedView.colWidth > 0 && view.colWidth > 0) ||
      !(cachedView.pricePerPx > 0 && view.pricePerPx > 0) ||
      (!hasCroppedOrigin && (
        this.rasterCacheCanvas.width !== canvasWidth ||
        this.rasterCacheCanvas.height !== canvasHeight
      )) ||
      cachedView.transformA !== transform.a ||
      cachedView.transformD !== transform.d ||
      cachedView.transformE !== transform.e ||
      cachedView.transformF !== transform.f
    ) {
      return false;
    }

    const scaleX = view.colWidth / cachedView.colWidth;
    const scaleY = cachedView.pricePerPx / view.pricePerPx;
    if (
      !Number.isFinite(scaleX) ||
      !Number.isFinite(scaleY) ||
      scaleX < 0.5 ||
      scaleX > 2.0 ||
      scaleY < 0.5 ||
      scaleY > 2.0
    ) {
      return false;
    }

    const { left: areaLeft, top: areaTop, width: areaWidth, height: areaHeight } = view.area;
    if (!(areaWidth > 0 && areaHeight > 0)) return false;
    const areaRight = areaLeft + areaWidth;
    const areaBottom = areaTop + areaHeight;
    const oldHistLeft = cachedView.areaLeft;
    const oldHistRight = this.rasterCacheHistRightCss;
    if (!(oldHistRight > oldHistLeft)) return false;

    const mappedLeftCss = areaLeft + view.offsetX + ((oldHistLeft - cachedView.areaLeft - cachedView.offsetX) / cachedView.colWidth) * view.colWidth;
    const mappedRightCss = areaLeft + view.offsetX + ((oldHistRight - cachedView.areaLeft - cachedView.offsetX) / cachedView.colWidth) * view.colWidth;
    const mappedTopCss = areaTop + (view.priceTop - cachedView.priceTop) / view.pricePerPx;
    const mappedBottomCss = areaTop + (view.priceTop - (cachedView.priceTop - cachedView.areaHeight * cachedView.pricePerPx)) / view.pricePerPx;

    const rawDestLeft = Math.max(areaLeft, mappedLeftCss);
    const rawDestRight = Math.min(areaRight, mappedRightCss);
    const rawDestTop = Math.max(areaTop, mappedTopCss);
    const rawDestBottom = Math.min(areaBottom, mappedBottomCss);

    const { a, d, e, f } = transform;
    const pxLeft = Math.ceil(rawDestLeft * a + e);
    const pxRight = Math.floor(rawDestRight * a + e);
    const pxTop = Math.ceil(rawDestTop * d + f);
    const pxBottom = Math.floor(rawDestBottom * d + f);
    const pxWidth = pxRight - pxLeft;
    const pxHeight = pxBottom - pxTop;
    if (!(pxWidth > 0 && pxHeight > 0)) return false;

    const destLeft = (pxLeft - e) / a;
    const destRight = (pxRight - e) / a;
    const destTop = (pxTop - f) / d;
    const destBottom = (pxBottom - f) / d;
    const destWidth = destRight - destLeft;
    const destHeight = destBottom - destTop;
    if (destWidth < areaWidth * 0.25 || destHeight < areaHeight * 0.25) return false;

    const srcLeftCss = cachedView.areaLeft + cachedView.offsetX + (destLeft - areaLeft - view.offsetX) / scaleX;
    const srcRightCss = cachedView.areaLeft + cachedView.offsetX + (destRight - areaLeft - view.offsetX) / scaleX;
    const srcTopCss = cachedView.areaTop + (cachedView.priceTop - view.priceTop) / cachedView.pricePerPx + (destTop - areaTop) / scaleY;
    const srcBottomCss = cachedView.areaTop + (cachedView.priceTop - view.priceTop) / cachedView.pricePerPx + (destBottom - areaTop) / scaleY;

    const sxRaw = srcLeftCss * cachedView.transformA + cachedView.transformE - this.rasterCacheOriginX;
    const syRaw = srcTopCss * cachedView.transformD + cachedView.transformF - this.rasterCacheOriginY;
    const swRaw = (srcRightCss - srcLeftCss) * cachedView.transformA;
    const shRaw = (srcBottomCss - srcTopCss) * cachedView.transformD;
    if (!(swRaw > 0 && shRaw > 0)) return false;
    const cacheWidth = this.rasterCacheCanvas.width;
    const cacheHeight = this.rasterCacheCanvas.height;
    const sx = Math.max(0, sxRaw);
    const sy = Math.max(0, syRaw);
    const sw = Math.min(cacheWidth - sx, swRaw - (sx - sxRaw));
    const sh = Math.min(cacheHeight - sy, shRaw - (sy - syRaw));
    if (!(sw > 0 && sh > 0)) return false;

    const fixedCeiling = this.resolveFixedCeiling(frame.settings);
    if (
      frame.settings.scaleMode === "fixed" &&
      frame.threshold > 0 &&
      fixedCeiling !== undefined &&
      Number.isFinite(fixedCeiling) &&
      fixedCeiling > 0
    ) {
      this.visibleFloor = frame.threshold;
      this.visibleCeiling = Math.max(fixedCeiling, frame.threshold * HEATMAP_MIN_CEILING_RATIO);
    } else {
      this.visibleFloor = this.rasterCacheFloor;
      this.visibleCeiling = this.rasterCacheCeiling;
    }
    this.visibleThreshold = frame.threshold;
    this.visibleOpacity = this.rasterCacheOpacity;

    const areaMatches =
      cachedView.areaLeft === areaLeft &&
      cachedView.areaTop === areaTop &&
      cachedView.areaWidth === areaWidth &&
      cachedView.areaHeight === areaHeight;
    const rawShiftXPx = (view.offsetX - cachedView.offsetX) * a;
    const rawShiftYPx = ((view.priceTop - cachedView.priceTop) / view.pricePerPx) * d;
    const isIntegerPan =
      !hasCroppedOrigin &&
      scaleX === 1 &&
      scaleY === 1 &&
      areaMatches &&
      Math.abs(rawShiftXPx - Math.round(rawShiftXPx)) < 1e-4 &&
      Math.abs(rawShiftYPx - Math.round(rawShiftYPx)) < 1e-4;
    const offCtx = isIntegerPan ? (this.rasterCacheCanvas.getContext?.("2d") ?? null) : null;
    const canScrollInPlace = Boolean(
      offCtx && typeof offCtx.drawImage === "function" && typeof offCtx.clearRect === "function",
    );
    if (!canScrollInPlace && view.colWidth >= 1) {
      const cacheCtx = offCtx ?? (this.rasterCacheCanvas.getContext?.("2d") ?? null);
      if (
        cacheCtx &&
        typeof cacheCtx.createImageData === "function" &&
        typeof cacheCtx.putImageData === "function"
      ) {
        const retainedAreaRatio = (destWidth * destHeight) / Math.max(1, areaWidth * areaHeight);
        if (retainedAreaRatio < 0.72) {
          return false;
        }
      }
    }

    const drawWidth = Math.max(1, view.colWidth);
    const colPad = view.colWidth < 1 ? 1 : 0;
    const leftFirst = Math.max(frame.first, Math.floor(view.indexOfX(areaLeft - colPad)) - 1);
    let leftLast = Math.min(frame.last, Math.ceil(view.indexOfX(destLeft)));
    while (leftLast >= leftFirst && view.xOfIndex(leftLast) >= destLeft) leftLast--;

    let rightFirst = Math.max(frame.first, Math.floor(view.indexOfX(destRight - colPad)) - 1);
    while (rightFirst <= frame.last && view.xOfIndex(rightFirst) + drawWidth <= destRight) rightFirst++;
    const rightLast = frame.last;

    const topFirst = Math.max(frame.first, Math.floor(view.indexOfX(destLeft - colPad)) - 1);
    const topLast = Math.min(frame.last, Math.ceil(view.indexOfX(destRight)));

    if (canScrollInPlace && offCtx) {
      offCtx.save();
      offCtx.setTransform?.(1, 0, 0, 1, 0, 0);
      offCtx.beginPath();
      offCtx.rect(pxLeft, pxTop, pxWidth, pxHeight);
      offCtx.clip();
      offCtx.globalCompositeOperation = "copy";
      offCtx.imageSmoothingEnabled = false;
      offCtx.drawImage(this.rasterCacheCanvas, sx, sy, sw, sh, pxLeft, pxTop, pxWidth, pxHeight);
      offCtx.restore();

      const clearDeviceStrip = (cssLeft: number, cssTop: number, cssWidth: number, cssHeight: number): void => {
        const dx = Math.floor(cssLeft * a + e);
        const dy = Math.floor(cssTop * d + f);
        const dr = Math.ceil((cssLeft + cssWidth) * a + e);
        const db = Math.ceil((cssTop + cssHeight) * d + f);
        offCtx.save();
        offCtx.setTransform?.(1, 0, 0, 1, 0, 0);
        offCtx.clearRect(dx, dy, Math.max(0, dr - dx), Math.max(0, db - dy));
        offCtx.restore();
      };

      offCtx.save();
      offCtx.setTransform?.(a, 0, 0, d, e, f);
      if (destLeft > areaLeft) {
        clearDeviceStrip(areaLeft, areaTop, destLeft - areaLeft, areaHeight);
        this.paintCellsToContext(offCtx, view, series, frame, leftFirst, leftLast, {
          left: areaLeft,
          top: areaTop,
          width: destLeft - areaLeft,
          height: areaHeight,
        }, undefined, transform);
      }
      if (destRight < areaRight) {
        clearDeviceStrip(destRight, areaTop, areaRight - destRight, areaHeight);
        this.paintCellsToContext(offCtx, view, series, frame, rightFirst, rightLast, {
          left: destRight,
          top: areaTop,
          width: areaRight - destRight,
          height: areaHeight,
        }, undefined, transform);
      }
      if (destTop > areaTop) {
        clearDeviceStrip(destLeft, areaTop, destRight - destLeft, destTop - areaTop);
        this.paintCellsToContext(offCtx, view, series, frame, topFirst, topLast, {
          left: destLeft,
          top: areaTop,
          width: destRight - destLeft,
          height: destTop - areaTop,
        }, undefined, transform);
      }
      if (destBottom < areaBottom) {
        clearDeviceStrip(destLeft, destBottom, destRight - destLeft, areaBottom - destBottom);
        this.paintCellsToContext(offCtx, view, series, frame, topFirst, topLast, {
          left: destLeft,
          top: destBottom,
          width: destRight - destLeft,
          height: areaBottom - destBottom,
        }, undefined, transform);
      }
      offCtx.restore();

      const replayActive = this.isReplayActive();
      const liveX = series.length > 0 ? view.xOfIndex(series.length - 1) : areaRight;
      cachedView.offsetX = view.offsetX;
      cachedView.priceTop = view.priceTop;
      this.rasterCacheHistRightCss = !replayActive && series.length > 0 ? Math.min(areaRight, liveX) : areaRight;
      const plotPxX = Math.max(0, Math.floor(areaLeft * a + e));
      const plotPxY = Math.max(0, Math.floor(areaTop * d + f));
      const plotPxR = Math.min(canvasWidth, Math.ceil(areaRight * a + e));
      const plotPxB = Math.min(canvasHeight, Math.ceil(areaBottom * d + f));
      this.rasterCacheBlitBounds = plotPxR > plotPxX && plotPxB > plotPxY
        ? { x: plotPxX, y: plotPxY, w: plotPxR - plotPxX, h: plotPxB - plotPxY }
        : null;
      this.blitRasterCache(ctx);

      this.rasterStats.motionReuses++;
      incrementPerformanceCounter("chart.cpu.heatmap.raster.direct");
      incrementPerformanceCounter("chart.cpu.heatmap.raster.motionReuse");
      return true;
    }

    ctx.save();
    ctx.setTransform?.(1, 0, 0, 1, 0, 0);
    ctx.beginPath();
    ctx.rect(pxLeft, pxTop, pxWidth, pxHeight);
    ctx.clip();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(this.rasterCacheCanvas, sx, sy, sw, sh, pxLeft, pxTop, pxWidth, pxHeight);
    ctx.restore();

    const stripTransform =
      view.colWidth >= 1 &&
      a > 0 &&
      d > 0 &&
      ctx.canvas?.width === canvasWidth &&
      ctx.canvas?.height === canvasHeight &&
      typeof ctx.createImageData === "function" &&
      typeof ctx.putImageData === "function"
        ? transform
        : undefined;
    // Nudge strip rects by 1 device-pixel sub-epsilon so ImageData strips never overlap the
    // already-blitted drawImage rectangle and double-blend along 1px seam boundaries.
    const epsX = stripTransform ? 1e-9 / a : 0;
    const epsY = stripTransform ? 1e-9 / d : 0;

    if (destLeft > areaLeft) {
      this.paintCellsToContext(ctx, view, series, frame, leftFirst, leftLast, {
        left: areaLeft,
        top: areaTop,
        width: Math.max(0, destLeft - areaLeft - epsX),
        height: areaHeight,
      }, undefined, stripTransform);
    }
    if (destRight < areaRight) {
      const rightStart = destRight + epsX;
      this.paintCellsToContext(ctx, view, series, frame, rightFirst, rightLast, {
        left: rightStart,
        top: areaTop,
        width: Math.max(0, areaRight - rightStart),
        height: areaHeight,
      }, undefined, stripTransform);
    }
    if (destTop > areaTop) {
      this.paintCellsToContext(ctx, view, series, frame, topFirst, topLast, {
        left: destLeft,
        top: areaTop,
        width: destRight - destLeft,
        height: Math.max(0, destTop - areaTop - epsY),
      }, undefined, stripTransform);
    }
    if (destBottom < areaBottom) {
      const bottomStart = destBottom + epsY;
      this.paintCellsToContext(ctx, view, series, frame, topFirst, topLast, {
        left: destLeft,
        top: bottomStart,
        width: destRight - destLeft,
        height: Math.max(0, areaBottom - bottomStart),
      }, undefined, stripTransform);
    }

    this.rasterStats.motionReuses++;
    incrementPerformanceCounter("chart.cpu.heatmap.raster.direct");
    incrementPerformanceCounter("chart.cpu.heatmap.raster.motionReuse");
    return true;
  }

  private tryStaticLiveTailPatch(
    ctx: CanvasRenderingContext2D,
    view: View,
    series: FootprintSeries,
    frame: HeatmapFramePreamble,
    rasterKey: string,
    rasterDataSig: string,
    canvasWidth: number,
    canvasHeight: number,
    transform: { a: number; b: number; c: number; d: number; e: number; f: number },
    resolved: { floor: number; ceiling: number; opacity: number },
  ): boolean {
    if (
      !this.rasterCacheCanvas ||
      !this.rasterCacheHasCells ||
      this.rasterCacheOriginX !== 0 ||
      this.rasterCacheOriginY !== 0 ||
      this.isReplayActive() ||
      series.length === 0 ||
      this.rasterCacheDataSig !== rasterDataSig ||
      !this.rasterCacheViewMatches(view, transform) ||
      this.rasterCacheCanvas.width !== canvasWidth ||
      this.rasterCacheCanvas.height !== canvasHeight
    ) {
      return false;
    }
    if (
      Math.abs(resolved.floor - this.rasterCacheFloor) > 1e-6 ||
      Math.abs(resolved.ceiling - this.rasterCacheCeiling) > 1e-6
    ) {
      return false;
    }

    const liveIndex = series.length - 1;
    const { left, top, width, height } = view.area;
    const right = left + width;
    const liveX = view.xOfIndex(liveIndex);
    if (liveX < left) return false;

    this.visibleFloor = this.rasterCacheFloor;
    this.visibleCeiling = this.rasterCacheCeiling;

    if (liveX < right) {
      const offCtx = this.ensureRasterCacheCanvas(getCanvasOwnerDocument(ctx.canvas), canvasWidth, canvasHeight);
      if (!offCtx) return false;
      const { a, d, e, f } = transform;
      const pxClearLeft = Math.max(Math.floor(left * a + e), Math.floor(liveX * a + e));
      const clearLeftCss = (pxClearLeft - e) / a;
      const clearWidthCss = right - clearLeftCss;
      if (clearWidthCss > 0) {
        const patchFirst = liveIndex > frame.first && (clearLeftCss < liveX || view.colWidth < 1)
          ? liveIndex - 1
          : liveIndex;
        offCtx.save();
        offCtx.setTransform?.(a, 0, 0, d, e, f);
        offCtx.beginPath();
        offCtx.rect(clearLeftCss, top, clearWidthCss, height);
        offCtx.clip();
        offCtx.clearRect(clearLeftCss, top, clearWidthCss, height);
        this.paintCellsToContext(offCtx, view, series, frame, patchFirst, liveIndex, {
          left: clearLeftCss,
          top,
          width: clearWidthCss,
          height,
        }, undefined, transform);
        offCtx.restore();
        const bounds = this.rasterCacheBlitBounds;
        if (bounds) {
          // The repainted tail can reach past the cells the cache was built with.
          const x = Math.max(0, Math.min(bounds.x, pxClearLeft));
          const y = Math.max(0, Math.min(bounds.y, Math.floor(top * d + f)));
          const pxRight = Math.min(canvasWidth, Math.max(bounds.x + bounds.w, Math.ceil(right * a + e)));
          const pxBottom = Math.min(canvasHeight, Math.max(bounds.y + bounds.h, Math.ceil((top + height) * d + f)));
          this.rasterCacheBlitBounds = { x, y, w: pxRight - x, h: pxBottom - y };
        }
      }
    }

    this.lastRasterKey = rasterKey;
    this.blitRasterCache(ctx);
    this.rasterStats.tailPatches++;
    incrementPerformanceCounter("chart.cpu.heatmap.raster.tailPatch");
    return true;
  }

  private ensureRasterCacheCanvas(
    doc: Document | null,
    width: number,
    height: number,
    suppressBudgetCounter = false,
    onBudgetExceeded?: () => void,
  ): CanvasRenderingContext2D | null {
    const requiredBytes = heatmapRasterByteSize(width, height);
    if (requiredBytes === null) {
      this.releaseRasterCache();
      return null;
    }
    if (requiredBytes > HEATMAP_CPU_RASTER_CHART_BUDGET_BYTES) {
      this.releaseRasterCache();
      if (!suppressBudgetCounter) incrementPerformanceCounter("chart.cpu.heatmap.raster.budgetFallback");
      onBudgetExceeded?.();
      return null;
    }

    const otherModuleBytes = Math.max(0, moduleCpuRasterReservedBytes - this.rasterReservedBytes);
    if (otherModuleBytes + requiredBytes > HEATMAP_CPU_RASTER_MODULE_BUDGET_BYTES) {
      this.releaseRasterCache();
      if (!suppressBudgetCounter) incrementPerformanceCounter("chart.cpu.heatmap.raster.budgetFallback");
      onBudgetExceeded?.();
      return null;
    }

    const existing = this.rasterCacheCanvas;
    if (
      existing &&
      existing.width === width &&
      existing.height === height &&
      this.rasterReservedBytes === requiredBytes
    ) {
      const existingCtx = (getScratch2dContext(existing) as CanvasRenderingContext2D | null) ?? null;
      if (existingCtx) return existingCtx;
      this.releaseRasterCache();
      return null;
    }

    // Release prior reservation before resizing/creating so module byte accounting
    // stays exact and a failed resize/context acquisition never leaks bytes.
    if (this.rasterReservedBytes > 0) {
      moduleCpuRasterReservedBytes = Math.max(0, moduleCpuRasterReservedBytes - this.rasterReservedBytes);
      this.rasterReservedBytes = 0;
    }
    this.lastRasterKey = "";
    this.rasterCacheHasCells = false;
    this.rasterCacheDataSig = "";
    this.rasterCacheView = null;
    this.rasterCacheHistRightCss = 0;
    this.rasterCacheOriginX = 0;
    this.rasterCacheOriginY = 0;
    this.rasterCacheBlitBounds = null;

    let canvas = this.rasterCacheCanvas;
    if (!canvas) {
      try {
        canvas = createScratchCanvas(width, height, doc);
      } catch {
        return null;
      }
      if (!canvas) return null;
      this.rasterCacheCanvas = canvas;
    }

    let offCtx: CanvasRenderingContext2D | null = null;
    try {
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      offCtx = (getScratch2dContext(canvas) as CanvasRenderingContext2D | null) ?? null;
    } catch {
      offCtx = null;
    }
    if (!offCtx) {
      this.releaseRasterCache();
      return null;
    }

    this.rasterReservedBytes = requiredBytes;
    moduleCpuRasterReservedBytes += requiredBytes;
    return offCtx;
  }

  private blitRasterCache(ctx: CanvasRenderingContext2D): void {
    const cache = this.rasterCacheCanvas;
    if (!cache) return;
    ctx.save();
    ctx.setTransform?.(1, 0, 0, 1, 0, 0);
    if (this.rasterCacheOriginX !== 0 || this.rasterCacheOriginY !== 0) {
      ctx.drawImage(
        cache,
        0,
        0,
        cache.width,
        cache.height,
        this.rasterCacheOriginX,
        this.rasterCacheOriginY,
        cache.width,
        cache.height,
      );
    } else if (
      this.rasterCacheBlitBounds
      && cache.width > 0
      && cache.height > 0
      && this.rasterCacheBlitBounds.w * this.rasterCacheBlitBounds.h < cache.width * cache.height * 0.85
    ) {
      const { x, y, w, h } = this.rasterCacheBlitBounds;
      ctx.drawImage(cache, x, y, w, h, x, y, w, h);
    } else {
      ctx.drawImage(cache, 0, 0);
    }
    ctx.restore();
  }

  private shrinkScratchBuffer(buf: Float64Array<ArrayBuffer>, used: number, minLen: number): Float64Array<ArrayBuffer> {
    if (buf.length <= 16_384 || used * 4 >= buf.length) return buf;
    let targetLen = minLen;
    while (targetLen < used * 2) targetLen *= 2;
    return targetLen < buf.length ? new Float64Array(targetLen) : buf;
  }

  private shrinkScratchWithHysteresis(live: boolean, used: number, minLen: number): void {
    const buf = live ? this.liveScratchValues : this.scratchValues;
    if (buf.length <= 16_384 || used * 4 >= buf.length) {
      if (live) this.liveScratchLowFrames = 0;
      else this.scratchLowFrames = 0;
      return;
    }
    const low = (live ? this.liveScratchLowFrames : this.scratchLowFrames) + 1;
    if (low < 60) {
      if (live) this.liveScratchLowFrames = low;
      else this.scratchLowFrames = low;
      return;
    }
    if (live) {
      this.liveScratchValues = this.shrinkScratchBuffer(this.liveScratchValues, used, minLen);
      this.liveScratchLowFrames = 0;
    } else {
      this.scratchValues = this.shrinkScratchBuffer(this.scratchValues, used, minLen);
      this.scratchLowFrames = 0;
    }
  }

  private pushScratchValue(value: number): void {
    if (this.scratchValueCount === this.scratchValues.length) {
      const next = new Float64Array(this.scratchValues.length * 2);
      next.set(this.scratchValues);
      this.scratchValues = next;
    }
    this.scratchValues[this.scratchValueCount++] = value;
  }

  private resolveFixedCeiling(settings: OrderbookHeatmapSettings): number | undefined {
    return settings.scaleMode === "fixed" ? settings.fixedCeiling?.[settings.unit] : undefined;
  }

  private needsRangeValues(threshold: number, fixedCeiling: number | undefined): boolean {
    return !(threshold > 0 && fixedCeiling !== undefined && Number.isFinite(fixedCeiling) && fixedCeiling > 0);
  }

  private resolveRangeForValues(
    values: ArrayLike<number>,
    settings: OrderbookHeatmapSettings,
    threshold: number,
    fixedCeiling: number | undefined = this.resolveFixedCeiling(settings),
    contrast: OrderbookHeatmapSettings["contrast"] = settings.contrast,
  ): { floor: number; ceiling: number; opacity: number } {
    const { floor, ceiling } = resolveHeatmapColorRange({
      values,
      threshold,
      scaleMode: settings.scaleMode,
      fixedCeiling,
      contrast,
      inPlace: true,
    });
    return {
      floor,
      ceiling,
      opacity: resolveOrderbookHeatmapOpacity(settings.opacity),
    };
  }

  private paintCellsToContext(
    targetCtx: Canvas2dContext,
    view: View,
    series: FootprintSeries,
    frame: HeatmapFramePreamble,
    barFirst = frame.first,
    barLast = frame.last,
    clipRect?: { left: number; top: number; width: number; height: number },
    outBounds?: { minX: number; minY: number; maxX: number; maxY: number },
    imageDataTransform?: { a: number; b: number; c: number; d: number; e: number; f: number },
  ): number {
    const { left, top, width, height } = view.area;
    const clipLeft = clipRect ? clipRect.left : left;
    const clipTop = clipRect ? clipRect.top : top;
    const clipWidth = clipRect ? clipRect.width : width;
    const clipHeight = clipRect ? clipRect.height : height;
    if (!(clipWidth > 0 && clipHeight > 0) || barLast < barFirst) return 0;

    const palette = this.paletteSpecFor(frame.settings.palette);
    const floor = this.visibleFloor;
    const ceiling = this.visibleCeiling;
    const colWidth = view.colWidth;
    const drawWidth = Math.max(1, colWidth);
    const hasPositiveFloor = floor > 0;
    const effectiveCeiling = hasPositiveFloor ? Math.max(ceiling, floor * HEATMAP_MIN_CEILING_RATIO) : ceiling;
    const logSpan = hasPositiveFloor ? Math.log10(effectiveCeiling / floor) : 0;
    const log10_101 = Math.log10(101);
    let lastFillStyle = "";
    let paintedCount = 0;
    let fillRectCalls = 0;

    const canvasW = targetCtx.canvas?.width ?? 0;
    const canvasH = targetCtx.canvas?.height ?? 0;
    let imgData: ImageData | null = null;
    let u32: Uint32Array | null = null;
    let ta = 1;
    let td = 1;
    let te = 0;
    let tf = 0;
    let clipPxLeft = 0;
    let clipPxTop = 0;
    let clipPxRight = 0;
    let clipPxBottom = 0;
    let dirtyW = 0;
    let dirtyH = 0;
    // Standard columns (colWidth >= 1) use per-cell ImageData rasterization; dense subpixel
    // zoom-outs (colWidth < 0.5) use column-first bucket max aggregation via ImageData;
    // moderate overlapping subpixel columns (0.5 <= colWidth < 1) fall back to fillRect to
    // preserve exact Skia 8-bit premultiplied multi-layer coverage parity.
    const useSubpixelImageData = colWidth < 0.5 && !this.subpixelImageDataDisabledForTest;
    if (
      imageDataTransform &&
      (colWidth >= 1 || useSubpixelImageData) &&
      imageDataTransform.b === 0 &&
      imageDataTransform.c === 0 &&
      imageDataTransform.a > 0 &&
      imageDataTransform.d > 0 &&
      canvasW > 0 &&
      canvasH > 0 &&
      typeof targetCtx.createImageData === "function" &&
      typeof targetCtx.putImageData === "function"
    ) {
      let cached = this.rasterImageData;
      if (!cached || cached.width !== canvasW || cached.height !== canvasH) {
        try {
          cached = targetCtx.createImageData(canvasW, canvasH);
        } catch {
          cached = null;
        }
        if (cached && cached.data && cached.data.buffer) {
          this.rasterImageData = cached;
          this.rasterImageDataU32 = new Uint32Array(
            cached.data.buffer,
            cached.data.byteOffset,
            cached.data.byteLength >>> 2,
          );
        } else {
          cached = null;
        }
      }
      if (cached && this.rasterImageDataU32) {
        ta = imageDataTransform.a;
        td = imageDataTransform.d;
        te = imageDataTransform.e;
        tf = imageDataTransform.f;
        clipPxLeft = Math.max(0, Math.floor(clipLeft * ta + te));
        clipPxTop = Math.max(0, Math.floor(clipTop * td + tf));
        clipPxRight = Math.min(canvasW, Math.ceil((clipLeft + clipWidth) * ta + te));
        clipPxBottom = Math.min(canvasH, Math.ceil((clipTop + clipHeight) * td + tf));
        dirtyW = clipPxRight - clipPxLeft;
        dirtyH = clipPxBottom - clipPxTop;
        if (dirtyW <= 0 || dirtyH <= 0) {
          return 0;
        }
        imgData = cached;
        u32 = this.rasterImageDataU32;
        if (clipRect) {
          for (let py = clipPxTop; py < clipPxBottom; py++) {
            const rowOffset = py * canvasW;
            u32.fill(0, rowOffset + clipPxLeft, rowOffset + clipPxRight);
          }
        } else {
          u32.fill(0);
        }
      }
    }

    const packedLut = u32 ? getHeatmapPackedRgbaLut(1, this.visibleOpacity, palette) : null;
    const mainLut = u32 ? null : getHeatmapColorLut(1, this.visibleOpacity, palette);
    const useColumnBucket = Boolean(u32 && packedLut && useSubpixelImageData);

    let colMaxVal: Float64Array | null = null;
    let colActiveYs: Int32Array | null = null;
    let colActiveCount = 0;
    let curPx = -1;
    let curPxEnd = -1;
    if (useColumnBucket) {
      const scratch = this.ensureSubpixelScratchBuffers(canvasH);
      colMaxVal = scratch.colMaxVal;
      colActiveYs = scratch.colActiveYs;
      colMaxVal.fill(-1, clipPxTop, clipPxBottom);
    }

    const flushColumn = (): void => {
      if (colActiveCount === 0 || curPx < 0 || !u32 || !packedLut || !colMaxVal || !colActiveYs) {
        colActiveCount = 0;
        return;
      }
      const pxStart = curPx;
      const pxEnd = curPxEnd;
      let packedVal = -1;
      let srcPacked = 0;
      for (let i = 0; i < colActiveCount; i++) {
        const py = colActiveYs[i];
        const val = colMaxVal[py];
        colMaxVal[py] = -1;
        // Rows of one cell follow each other, so its color is resolved once.
        if (val !== packedVal) {
          packedVal = val;
          let k = 0;
          if (val > 0) {
            if (hasPositiveFloor) {
              if (logSpan > 0) {
                const ratio = Math.log10(val / floor) / logSpan;
                k = ratio <= 0 ? 0 : ratio >= 1 ? 1 : ratio;
              }
            } else if (ceiling > 0) {
              const ratio = Math.log10(1 + (val / ceiling) * 100) / log10_101;
              k = ratio <= 0 ? 0 : ratio >= 1 ? 1 : ratio;
            } else {
              const ratio = Math.log10(1 + val) / 8;
              k = ratio <= 0 ? 0 : ratio >= 1 ? 1 : ratio;
            }
          }
          srcPacked = packedLut[Math.round(k * 1000)];
        }
        if (srcPacked === 0) continue;
        const rowOffset = py * canvasW;
        for (let px = pxStart; px < pxEnd; px++) {
          u32[rowOffset + px] = srcPacked;
        }
      }
      colActiveCount = 0;
    };

    if (!u32) {
      targetCtx.save();
      targetCtx.beginPath();
      targetCtx.rect(clipLeft, clipTop, clipWidth, clipHeight);
      targetCtx.clip();
    }
    this.forEachVisibleCell(
      view,
      series,
      frame,
      null,
      (x, yTop, cellHeight, value) => {
        if (useColumnBucket && colMaxVal && colActiveYs) {
          const px0 = x * ta + te;
          const px1 = (x + drawWidth) * ta + te;
          const py0 = yTop * td + tf;
          const py1 = (yTop + cellHeight) * td + tf;
          let ix0 = Math.round(px0);
          let ix1 = Math.round(px1);
          if (ix1 <= ix0 && px1 > px0) ix1 = ix0 + 1;
          if (ix0 < clipPxLeft) ix0 = clipPxLeft;
          if (ix1 > clipPxRight) ix1 = clipPxRight;
          let iy0 = Math.round(py0);
          let iy1 = Math.round(py1);
          if (iy1 <= iy0 && py1 > py0) iy1 = iy0 + 1;
          if (iy0 < clipPxTop) iy0 = clipPxTop;
          if (iy1 > clipPxBottom) iy1 = clipPxBottom;
          if (ix1 > ix0 && iy1 > iy0) {
            if (ix0 !== curPx) {
              if (colActiveCount > 0) flushColumn();
              curPx = ix0;
              curPxEnd = ix1;
            } else if (ix1 > curPxEnd) {
              curPxEnd = ix1;
            }
            for (let py = iy0; py < iy1; py++) {
              const rowMax = colMaxVal[py];
              if (rowMax < 0) colActiveYs[colActiveCount++] = py;
              if (value > rowMax) colMaxVal[py] = value;
            }
          }
        } else {
          let k = 0;
          if (value > 0) {
            if (hasPositiveFloor) {
              if (logSpan > 0) {
                const ratio = Math.log10(value / floor) / logSpan;
                k = ratio <= 0 ? 0 : ratio >= 1 ? 1 : ratio;
              }
            } else if (ceiling > 0) {
              const ratio = Math.log10(1 + (value / ceiling) * 100) / log10_101;
              k = ratio <= 0 ? 0 : ratio >= 1 ? 1 : ratio;
            } else {
              const ratio = Math.log10(1 + value) / 8;
              k = ratio <= 0 ? 0 : ratio >= 1 ? 1 : ratio;
            }
          }
          const q = Math.round(k * 1000);
          if (u32 && packedLut) {
            const srcPacked = packedLut[q];
            if (srcPacked !== 0) {
              const px0 = x * ta + te;
              const px1 = (x + drawWidth) * ta + te;
              const py0 = yTop * td + tf;
              const py1 = (yTop + cellHeight) * td + tf;
              let ix0 = Math.round(px0);
              let ix1 = Math.round(px1);
              let iy0 = Math.round(py0);
              let iy1 = Math.round(py1);
              if (ix1 <= ix0 && px1 > px0) ix1 = ix0 + 1;
              if (iy1 <= iy0 && py1 > py0) iy1 = iy0 + 1;
              if (ix0 < clipPxLeft) ix0 = clipPxLeft;
              if (ix1 > clipPxRight) ix1 = clipPxRight;
              if (iy0 < clipPxTop) iy0 = clipPxTop;
              if (iy1 > clipPxBottom) iy1 = clipPxBottom;
              for (let py = iy0; py < iy1; py++) {
                const rowOffset = py * canvasW;
                for (let px = ix0; px < ix1; px++) {
                  const idx = rowOffset + px;
                  const dstPacked = u32[idx];
                  u32[idx] = dstPacked === 0 ? srcPacked : blendPackedRgbaOver(dstPacked, srcPacked);
                }
              }
            }
          } else if (mainLut) {
            const mainColor = mainLut[q];
            if (mainColor !== lastFillStyle) {
              targetCtx.fillStyle = mainColor;
              lastFillStyle = mainColor;
            }
            targetCtx.fillRect(x, yTop, drawWidth, cellHeight);
            fillRectCalls++;
          }
        }
        if (outBounds) {
          const cx0 = Math.max(clipLeft, x);
          const cy0 = Math.max(clipTop, yTop);
          const cx1 = Math.min(clipLeft + clipWidth, x + drawWidth);
          const cy1 = Math.min(clipTop + clipHeight, yTop + cellHeight);
          if (cx1 > cx0 && cy1 > cy0) {
            if (cx0 < outBounds.minX) outBounds.minX = cx0;
            if (cy0 < outBounds.minY) outBounds.minY = cy0;
            if (cx1 > outBounds.maxX) outBounds.maxX = cx1;
            if (cy1 > outBounds.maxY) outBounds.maxY = cy1;
          }
        }
        paintedCount++;
      },
      barFirst,
      barLast,
      clipTop,
      clipHeight,
    );
    if (useColumnBucket && colActiveCount > 0) {
      flushColumn();
    }
    this.rasterStats.lastPaintedCells = paintedCount;
    this.rasterStats.lastFillRectCalls = fillRectCalls;
    this.rasterStats.totalPaintedCells += paintedCount;
    this.rasterStats.totalFillRectCalls += fillRectCalls;
    if (paintedCount > 0) {
      incrementPerformanceCounter("chart.cpu.heatmap.density.cells", paintedCount);
    }
    if (fillRectCalls > 0) {
      incrementPerformanceCounter("chart.cpu.heatmap.density.fillRects", fillRectCalls);
    }
    if (u32 && imgData) {
      if (paintedCount > 0) {
        if (clipRect) {
          targetCtx.putImageData(imgData, 0, 0, clipPxLeft, clipPxTop, dirtyW, dirtyH);
        } else {
          targetCtx.putImageData(imgData, 0, 0);
        }
        this.rasterStats.imageDataPaints++;
        incrementPerformanceCounter("chart.cpu.heatmap.density.imageDataPaints");
      }
    } else {
      targetCtx.restore();
      if (fillRectCalls > 0) {
        this.rasterStats.fillRectPaints++;
      }
    }
    return paintedCount;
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
    const settings = this.settings;
    const prevRelativeStep = this.resolvedRelativeBucketStep;
    const bucketStep = this.resolveBucketStep(settings, series);
    if (!isOrderbookHeatmapHistoryMarket(market) && bucketStep !== prevRelativeStep) {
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
    const liveIndex = this.isReplayActive() ? -1 : series.length - 1;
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
      const bar = (live ? liveHeatmapSubBar : lastHeatmapSubBar)(
        this.bars, series.timeOfIndex(index), series.timeOfIndex(index + 1), frame.tier, sortedTimes);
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
    this.lastGpuPrepareRejectReason = null;
    if (!reserve) {
      const visible = this.collectVisibleCells(view, series, range, GPU_MAX_PREPARED_CELLS);
      if (!visible) return null;
      if (visible.length >= GPU_MAX_PREPARED_CELLS) {
        this.lastGpuPrepareRejectReason = "cell-cap";
        return null;
      }
      return this.buildGpuFrame(visible, view);
    }
    const preamble = this.beginFrame(series, range);
    if (!preamble) return null;
    const startedAt = isPerformanceTelemetryEnabled() ? performance.now() : null;
    try {
      // The window is the one `getPrepareCacheKey(..., motionReuse)` resolved for this frame.
      const window = motionReuse ? this.gpuMotionWindow : null;
      if (window) {
        const prepared = this.prepareReservedGpuCells(preamble, view, series, reserve, window, runPixelRatio);
        if (prepared) return prepared;
        // Too many cells or no budget for the wider window: exact prepares until the motion settles.
        this.gpuMotionWindow = null;
        this.gpuMotionWindowDisabled = true;
        this.lastGpuPrepareRejectReason = null;
      }
      return this.prepareReservedGpuCells(preamble, view, series, reserve, null, runPixelRatio);
    } finally {
      if (startedAt !== null) recordPerformanceDuration("chart.gpu.heatmap.prepare.ms", performance.now() - startedAt);
    }
  }

  getLastGpuPrepareRejectReason(): "cell-cap" | "budget-exceeded" | null {
    return this.lastGpuPrepareRejectReason;
  }

  getGpuPrepareStats(): {
    fullPrepares: number;
    liveTailReuses: number;
    countedCells: number;
    earlyCapStops: number;
  } {
    return { ...this.gpuPrepareStats };
  }

  /** The production (reserved) prepare after the shared frame preamble; see `prepareGpuCells`. */
  private prepareReservedGpuCells(
    preamble: HeatmapFramePreamble,
    view: View,
    series: FootprintSeries,
    reserve: (logicalBytes: number) => { release(): void } | null,
    window: HeatmapGpuMotionWindow | null = null,
    runPixelRatio?: number,
  ): HeatmapGpuCellFrame | null {
    // Scale and chunk scheduling follow the visible preamble; only the
    // collected cells widen to the motion window.
    const top = window ? window.clipTop : view.area.top;
    const height = window ? window.clipHeight : view.area.height;
    const cellFirst = window ? window.first : preamble.first;
    const cellLast = window ? window.last : preamble.last;
    const step = preamble.bucketStep;
    const fixedCeiling = this.resolveFixedCeiling(preamble.settings);
    const replayActive = this.isReplayActive();
    const scalePlan = this.evaluateAutoScale(view, series, preamble.settings, preamble.threshold, fixedCeiling, replayActive);
    const sortedTimes = this.subBarTimesFor(series, preamble.tier);
    let minVisPrice = Number.NEGATIVE_INFINITY;
    let maxVisPrice = Number.POSITIVE_INFINITY;
    if (typeof view.priceOfY === "function") {
      const pTop = view.priceOfY(top);
      const pBottom = view.priceOfY(top + height);
      if (Number.isFinite(pTop) && Number.isFinite(pBottom)) {
        minVisPrice = Math.min(pTop, pBottom);
        maxVisPrice = Math.max(pTop, pBottom);
      }
    }
    let resolved: { floor: number; ceiling: number; opacity: number };
    if (scalePlan.needsScan) {
      const scanned = this.resolveAutoScaleValues(
        view,
        series,
        preamble,
        scalePlan,
        fixedCeiling,
        replayActive,
      );
      resolved = scanned.resolved;
    } else {
      resolved = {
        floor: scalePlan.floor,
        ceiling: scalePlan.ceiling,
        opacity: resolveOrderbookHeatmapOpacity(preamble.settings.opacity),
      };
    }

    const liveIndex = replayActive ? -1 : series.length - 1;
    const isLogScale = typeof view.isLogScale === "function" && view.isLogScale();
    const hasCustomX = Boolean((view as { hasNonLinearX?: boolean }).hasNonLinearX) || Object.hasOwn(view, "xOfIndex");
    const isLinearFast =
      !isLogScale &&
      !Object.hasOwn(view, "yOfPrice") &&
      Number.isFinite(view.priceTop) &&
      view.pricePerPx > 0;
    const canUseHistReuse =
      window === null &&
      !replayActive &&
      !isLogScale &&
      !hasCustomX &&
      !Object.hasOwn(view, "yOfPrice") &&
      liveIndex >= 0 &&
      cellLast === liveIndex &&
      cellFirst < liveIndex &&
      view.colWidth >= 1;
    const seriesStructRev = (series as { structureRevision?: number }).structureRevision ?? 0;
    const histReuseSig = canUseHistReuse
      ? `${this.dataKey}|${preamble.settings.unit}|${preamble.threshold}|${step}|${this.historicalBarsRevision}|${seriesIdentityId(series)}|${seriesStructRev}|${series.length}|${cellFirst}|${liveIndex}|${view.colWidth}|${view.offsetX}|${view.area.left}|${view.area.top}|${view.area.width}|${view.area.height}|${view.priceTop}|${view.pricePerPx}|${view.priceScaleMode}|${runPixelRatio ?? ""}`
      : "";
    const histHit = canUseHistReuse && this.gpuHistReuseCache !== null && this.gpuHistReuseCache.sig === histReuseSig
      ? this.gpuHistReuseCache
      : null;

    let mainCount = histHit ? histHit.histCellCount : 0;
    let histCellCount = histHit ? histHit.histCellCount : 0;
    let capped = false;
    const countStart = histHit ? liveIndex : cellFirst;
    const areaTop = view.area.top;
    const priceTop = view.priceTop;
    const pricePerPx = view.pricePerPx;
    countLoop: for (let index = countStart; index <= cellLast; index++) {
      const live = index === liveIndex;
      const bar = (live ? liveHeatmapSubBar : lastHeatmapSubBar)(
        this.bars, series.timeOfIndex(index), series.timeOfIndex(index + 1), preamble.tier, sortedTimes);
      if (!bar || bar.cells.length === 0) continue;
      let cells: readonly OrderbookHeatmapCell[] = bar.cells;
      if (preamble.threshold > 0) {
        const sparse = getHeatmapThresholdSparseBar(bar, preamble.settings.unit, preamble.threshold, step);
        if (sparse.maxValue < preamble.threshold || sparse.cells.length === 0) continue;
        cells = sparse.cells;
      }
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
        if (yBottom < top || yTop > top + height) continue;
        mainCount++;
        this.gpuPrepareStats.countedCells++;
        if (!histHit && !live) {
          histCellCount++;
        }
        if (mainCount >= GPU_MAX_PREPARED_CELLS) {
          this.gpuPrepareStats.earlyCapStops++;
          capped = true;
          break countLoop;
        }
      }
    }
    this.visibleFloor = resolved.floor;
    this.visibleCeiling = resolved.ceiling;
    this.visibleThreshold = preamble.threshold;
    this.visibleOpacity = resolved.opacity;
    const palette = this.paletteSpecFor(preamble.settings.palette);
    if (mainCount === 0) {
      if (!canUseHistReuse) {
        this.gpuHistReuseCache = null;
      } else if (!histHit) {
        this.gpuHistReuseCache = {
          sig: histReuseSig,
          histMain: [],
          histCellCount: 0,
          pixelAlignedRows: false,
        };
      }
      if (histHit) {
        this.gpuPrepareStats.liveTailReuses++;
      } else {
        this.gpuPrepareStats.fullPrepares++;
      }
      return {
        main: [],
        extension: [],
        ceiling: resolved.ceiling,
        threshold: preamble.threshold,
        floor: resolved.floor,
        opacity: resolved.opacity,
        palette,
        dataKey: this.dataKey,
        contentRevision: ++this.gpuFrameContentRevision,
        anchorOffsetX: view.offsetX,
        panOffsetX: 0,
        anchorPriceTop: view.priceTop,
        anchorPricePerPx: view.pricePerPx,
      };
    }
    if (capped || mainCount >= GPU_MAX_PREPARED_CELLS) {
      this.gpuHistReuseCache = null;
      this.lastGpuPrepareRejectReason = "cell-cap";
      return null;
    }
    const logicalBytes = mainCount * (PREPARED_ENTRY_PAYLOAD_BYTES + PREPARED_MAIN_RECT_PAYLOAD_BYTES
      + PREPARED_INSTANCE_PAYLOAD_BYTES);
    if (!Number.isSafeInteger(logicalBytes) || logicalBytes <= 0) {
      this.gpuHistReuseCache = null;
      this.lastGpuPrepareRejectReason = "budget-exceeded";
      return null;
    }
    const lease = reserve(logicalBytes);
    if (!lease) {
      this.gpuHistReuseCache = null;
      this.lastGpuPrepareRejectReason = "budget-exceeded";
      return null;
    }
    try {
      const mainWidth = Math.max(1, view.colWidth);
      const main: HeatmapGpuCellFrame["main"] = histHit ? histHit.histMain.slice() : [];
      let pixelRows: Map<number, number> | undefined;
      let columnX = 0;
      let visited = 0;
      let histMainEnd = -1;
      let histHadPixelRows = false;
      const flushPixelRows = (): void => {
        if (!pixelRows?.size || runPixelRatio === undefined) return;
        const rows = [...pixelRows.keys()].sort((a, b) => b - a);
        let bottom = rows[0];
        let first = bottom;
        let peak = pixelRows.get(first)!;
        const emit = (): void => {
          main.push({
            x: columnX, yTop: first / runPixelRatio, width: mainWidth,
            height: (bottom - first + 1) / runPixelRatio, value: peak,
          });
        };
        for (let index = 1; index < rows.length; index++) {
          const row = rows[index];
          const value = pixelRows.get(row)!;
          if (row !== first - 1 || value !== peak) {
            emit();
            bottom = row;
            peak = value;
          }
          first = row;
        }
        emit();
        pixelRows.clear();
      };
      this.forEachVisibleCell(view, series, preamble, GPU_MAX_PREPARED_CELLS, (x, yTop, cellHeight, value, live, bucketHeight) => {
        if (!histHit && canUseHistReuse && live && histMainEnd < 0) {
          flushPixelRows();
          histHadPixelRows = pixelRows !== undefined;
          histMainEnd = main.length;
        }
        visited++;
        if (runPixelRatio === undefined || bucketHeight >= 1) {
          if (pixelRows) flushPixelRows();
          main.push({ x, yTop, width: mainWidth, height: cellHeight, value });
          return;
        }
        // The 1 CSS px minimum makes subpixel buckets overlap as separate
        // quads, especially on a log axis. Reduce their original device-pixel
        // coverage by column before it reaches the alpha-blended run renderer.
        if (columnX !== x) {
          flushPixelRows();
          columnX = x;
        }
        pixelRows ??= new Map();
        const first = Math.ceil(yTop * runPixelRatio - 0.5);
        const end = Math.ceil((yTop + cellHeight) * runPixelRatio - 0.5);
        for (let row = first; row < end; row++) {
          pixelRows.set(row, Math.max(pixelRows.get(row) ?? 0, value > 0 ? value : 0));
        }
      }, countStart, cellLast, top, height);
      flushPixelRows();
      if (!histHit && canUseHistReuse && histMainEnd < 0) {
        histHadPixelRows = pixelRows !== undefined;
        histMainEnd = main.length;
      }
      const expectedVisited = histHit ? (mainCount - histHit.histCellCount) : mainCount;
      if (visited !== expectedVisited || main.length > mainCount) {
        lease.release();
        this.gpuHistReuseCache = null;
        this.lastGpuPrepareRejectReason = "cell-cap";
        return null;
      }
      if (histHit) {
        this.gpuPrepareStats.liveTailReuses++;
      } else {
        this.gpuPrepareStats.fullPrepares++;
      }
      if (!canUseHistReuse) {
        this.gpuHistReuseCache = null;
      } else if (!histHit) {
        this.gpuHistReuseCache = {
          sig: histReuseSig,
          histMain: main.slice(0, histMainEnd),
          histCellCount,
          pixelAlignedRows: histHadPixelRows,
        };
      }
      const frame = this.wrapGpuFrame(main, view);
      const anyPixelRows = (histHit ? histHit.pixelAlignedRows : false) || Boolean(pixelRows);
      if (anyPixelRows) return { ...frame, preparedLease: lease, pixelAlignedRows: true };
      frame.preparedLease = lease;
      return frame;
    } catch (error) {
      lease.release();
      throw error;
    }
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
    return this.buildResidentScene(view, series, preamble, keepPresentZero, "gpu");
  }

  /**
   * The resident scene for an already begun frame. `consumer` picks whose
   * dirty-bar marker is read and cleared: the GPU scenes and the Canvas2D cell
   * raster each keep their own, so one never eats the other's live update.
   */
  private buildResidentScene(
    view: View,
    series: FootprintSeries,
    preamble: HeatmapFramePreamble,
    keepPresentZero: boolean,
    consumer: "gpu" | "cell",
  ): GpuNativeHeatmapResidentFrame {
    const startedAt = isPerformanceTelemetryEnabled() ? performance.now() : null;
    try {
      const unit = preamble.settings.unit;
      const step = preamble.bucketStep;
      const threshold = preamble.threshold;
      const replayActive = this.isReplayActive();
      const seriesStartTime = series.length > 0 ? series.timeOfIndex(0) : Number.NaN;
      const seriesStructRev = (series as { structureRevision?: number }).structureRevision ?? 0;
      const prevLastBarTime = series.length >= 2 ? series.timeOfIndex(series.length - 2) : Number.NaN;

      const findSampleBarPrice = (): number | null => {
        const candidates = [
          series.length > 0 ? this.bars.get(series.timeOfIndex(preamble.first)) : undefined,
          series.length > 0 ? this.bars.get(seriesStartTime) : undefined,
          this.bars.values().next().value,
        ];
        for (const bar of candidates) {
          const samplePrice = bar?.cells?.[0]?.[0];
          if (typeof samplePrice === "number" && Number.isFinite(samplePrice)) {
            return samplePrice;
          }
        }
        return null;
      };

      const structureReset =
        !Number.isFinite(this.residentPriceOrigin)
        || (!this.residentPriceOriginInitializedFromBars && this.bars.size > 0)
        || this.lastResidentSeries !== series
        || this.lastResidentUnit !== unit
        || !Number.isFinite(this.residentCoverageThreshold)
        || threshold < this.residentCoverageThreshold
        || this.lastResidentReplayActive !== replayActive
        || this.lastResidentSeriesStartTime !== seriesStartTime
        || (series.length === this.lastResidentSeriesLength && seriesStructRev !== this.lastResidentSeriesStructureRevision)
        || (series.length === this.lastResidentSeriesLength + 1 && series.length >= 2 && prevLastBarTime !== this.lastResidentPrevLastBarTime)
        || series.length < this.lastResidentSeriesLength
        || series.length > this.lastResidentSeriesLength + 1;

      if (structureReset) {
        this.gpuSyncGeneration++;
        this.residentDirtyFromTime = Number.POSITIVE_INFINITY;
        this.cellRasterDirtyFromTime = Number.POSITIVE_INFINITY;
        this.residentCoverageThreshold = threshold;
        const sampleOrigin = findSampleBarPrice();
        if (sampleOrigin !== null) {
          this.residentPriceOrigin = sampleOrigin;
          this.residentPriceOriginInitializedFromBars = true;
        } else {
          this.residentPriceOrigin = Number.isFinite(view.priceTop) ? Math.floor(view.priceTop) : 0;
          this.residentPriceOriginInitializedFromBars = false;
        }
        this.autoScaleCache = null;
        this.autoScaleHistCache = null;
      } else if (series.length === this.lastResidentSeriesLength + 1) {
        this.liveTailSyncRevision++;
      }

      this.lastResidentSeries = series;
      this.lastResidentSeriesStructureRevision = seriesStructRev;
      this.lastResidentPrevLastBarTime = series.length > 0 ? series.timeOfIndex(series.length - 1) : Number.NaN;
      this.lastResidentUnit = unit;
      this.lastResidentReplayActive = replayActive;
      this.lastResidentSeriesStartTime = seriesStartTime;
      this.lastResidentSeriesLength = series.length;

      const fixedCeiling = this.resolveFixedCeiling(preamble.settings);
      const opacity = resolveOrderbookHeatmapOpacity(preamble.settings.opacity);
      const palette = this.paletteSpecFor(preamble.settings.palette);
      const scalePlan = this.evaluateAutoScale(view, series, preamble.settings, threshold, fixedCeiling, replayActive);
      let resolved: { floor: number; ceiling: number; opacity: number };
      if (scalePlan.needsScan) {
        const scanned = this.resolveAutoScaleValues(
          view,
          series,
          preamble,
          scalePlan,
          fixedCeiling,
          replayActive,
        );
        resolved = scanned.resolved;
      } else {
        resolved = {
          floor: scalePlan.floor,
          ceiling: scalePlan.ceiling,
          opacity,
        };
      }

      this.visibleFloor = resolved.floor;
      this.visibleCeiling = resolved.ceiling;
      this.visibleThreshold = threshold;
      this.visibleOpacity = resolved.opacity;

      let dirtyFromBarIndex: number | undefined;
      const dirtyFromTime = consumer === "gpu" ? this.residentDirtyFromTime : this.cellRasterDirtyFromTime;
      if (Number.isFinite(dirtyFromTime) && series.length > 0) {
        const searchStart = Math.max(0, series.length - 12);
        if (searchStart > 0 && dirtyFromTime < series.timeOfIndex(searchStart)) {
          this.gpuSyncGeneration++;
        } else {
          for (let i = searchStart; i < series.length; i++) {
            if (series.timeOfIndex(i + 1) > dirtyFromTime) {
              dirtyFromBarIndex = i;
              break;
            }
          }
        }
        if (consumer === "gpu") this.residentDirtyFromTime = Number.POSITIVE_INFINITY;
        else this.cellRasterDirtyFromTime = Number.POSITIVE_INFINITY;
      }

      const liveIndex = replayActive ? -1 : series.length - 1;
      const tier = preamble.tier;
      const bars = this.bars;
      const sortedTimes = this.subBarTimesFor(series, tier);
      const uploadThreshold = this.residentCoverageThreshold;
      // The WebGPU scene drops zero cells; the texture scene keeps them as the
      // canvas path does (a present zero is drawn, an absent bucket is not).
      const skipValue = keepPresentZero
        ? (value: number): boolean => !(value >= 0 && value < Infinity) || (uploadThreshold > 0 && value < uploadThreshold)
        : (value: number): boolean => !(value > 0 && value < Infinity) || (uploadThreshold > 0 && value < uploadThreshold);
      return {
        syncGeneration: this.gpuSyncGeneration,
        tailSyncRevision: this.liveTailSyncRevision,
        barCount: series.length,
        priceOrigin: this.residentPriceOrigin,
        bucketStep: step,
        liveBarIndex: liveIndex,
        dataKey: this.dataKey,
        view: {
          offsetX: view.offsetX,
          colWidth: view.colWidth,
          priceTop: view.priceTop,
          pricePerPx: view.pricePerPx,
        },
        floor: resolved.floor,
        ceiling: resolved.ceiling,
        threshold,
        opacity: resolved.opacity,
        palette,
        ...(dirtyFromBarIndex !== undefined ? { dirtyFromBarIndex } : {}),
        visibleRange: [preamble.first, preamble.last],
        readBarCells: (barIndex: number): readonly GpuNativeHeatmapResidentCell[] => {
          if (barIndex < 0 || barIndex >= series.length) return [];
          const isLive = barIndex === liveIndex;
          const bar = (isLive ? liveHeatmapSubBar : lastHeatmapSubBar)(
            bars, series.timeOfIndex(barIndex), series.timeOfIndex(barIndex + 1), tier, sortedTimes);
          if (!bar || bar.cells.length === 0) return [];
          const out: GpuNativeHeatmapResidentCell[] = [];
          for (const cell of bar.cells) {
            const priceStart = cell[0];
            const value = heatmapValueInUnit(heatmapCellUsd(cell), priceStart, step, unit);
            if (skipValue(value)) continue;
            out.push({ priceStart, value, liveEligible: isLive });
          }
          return out;
        },
        forEachBarCell: (
          barIndex: number,
          visit: (priceStart: number, value: number, liveEligible: boolean) => void,
        ): number => {
          if (barIndex < 0 || barIndex >= series.length) return 0;
          const isLive = barIndex === liveIndex;
          const bar = (isLive ? liveHeatmapSubBar : lastHeatmapSubBar)(
            bars, series.timeOfIndex(barIndex), series.timeOfIndex(barIndex + 1), tier, sortedTimes);
          if (!bar || bar.cells.length === 0) return 0;
          let count = 0;
          for (const cell of bar.cells) {
            const priceStart = cell[0];
            const value = heatmapValueInUnit(heatmapCellUsd(cell), priceStart, step, unit);
            if (skipValue(value)) continue;
            visit(priceStart, value, isLive);
            count++;
          }
          return count;
        },
      };
    } finally {
      if (startedAt !== null) {
        recordPerformanceDuration("chart.gpu.heatmap.residentPrepare.ms", performance.now() - startedAt);
      }
    }
  }

  private wrapGpuFrame(main: HeatmapGpuCellFrame["main"], view: View): HeatmapGpuCellFrame {
    return {
      main,
      extension: [],
      ceiling: this.visibleCeiling,
      threshold: this.visibleThreshold,
      floor: this.visibleFloor,
      opacity: this.visibleOpacity,
      palette: this.paletteSpecFor(this.settings.palette),
      dataKey: this.dataKey,
      contentRevision: ++this.gpuFrameContentRevision,
      anchorOffsetX: view.offsetX,
      anchorColWidth: view.colWidth,
      panScaleX: 1,
      panOffsetX: 0,
      anchorPriceTop: view.priceTop,
      anchorPricePerPx: view.pricePerPx,
    };
  }

  /** Builds the GPU instance frame from an already collected visible list. */
  private buildGpuFrame(
    visible: Array<{ x: number; yTop: number; cellHeight: number; value: number; live: boolean }>,
    view: View,
  ): HeatmapGpuCellFrame {
    const mainWidth = Math.max(1, view.colWidth);
    const main: HeatmapGpuCellFrame["main"] = [];
    for (const cell of visible) {
      main.push({ x: cell.x, yTop: cell.yTop, width: mainWidth, height: cell.cellHeight, value: cell.value });
    }
    return this.wrapGpuFrame(main, view);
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
      const allowCreate = this.gpuMotionWindow !== null || exactKey !== this.lastGpuExactPrepareKey;
      this.lastGpuExactPrepareKey = exactKey;
      const window = this.resolveGpuMotionWindow(view, series, frame, allowCreate);
      if (window) return `motion|${window.id}|${window.baseKey}`;
    } else {
      this.gpuMotionWindow = null;
    }
    return exactKey;
  }

  /**
   * While the viewport is moving (changed within `HEATMAP_GPU_MOTION_SETTLE_MS`)
   * on a linear price axis, returns the motion window covering it, creating a
   * new one when the viewport left the current window. Returns `null` when the
   * viewport is still (the exact prepare is used, so live updates and Auto
   * scale stay exact) or the window had to be dropped this motion.
   */
  private resolveGpuMotionWindow(
    view: View,
    series: FootprintSeries,
    frame: HeatmapFramePreamble,
    allowCreate: boolean,
  ): HeatmapGpuMotionWindow | null {
    const { top, height, left, width } = view.area;
    const viewportKey = `${view.offsetX}|${view.colWidth}|${view.priceTop}|${view.pricePerPx}|${left}|${top}|${width}|${height}`;
    const colWidthChanged = this.gpuMotionLastColWidth > 0 && view.colWidth !== this.gpuMotionLastColWidth;
    this.gpuMotionLastColWidth = view.colWidth;
    const yTransformChanged =
      Number.isFinite(this.gpuMotionLastPriceTop) &&
      Number.isFinite(this.gpuMotionLastPricePerPx) &&
      (view.priceTop !== this.gpuMotionLastPriceTop || view.pricePerPx !== this.gpuMotionLastPricePerPx);
    this.gpuMotionLastPriceTop = view.priceTop;
    this.gpuMotionLastPricePerPx = view.pricePerPx;
    const now = this.now();
    if (this.gpuMotionViewportKey !== "" && this.gpuMotionViewportKey !== viewportKey) {
      this.gpuMotionChangedAt = now;
      this.scheduleGpuMotionSettleTimer();
    }
    this.gpuMotionViewportKey = viewportKey;
    const moving = this.gpuMotionChangedAt > Number.NEGATIVE_INFINITY
      && now - this.gpuMotionChangedAt < HEATMAP_GPU_MOTION_SETTLE_MS;
    if (!moving) {
      this.gpuMotionWindow = null;
      this.gpuMotionWindowDisabled = false;
      return null;
    }
    const isLogScale = typeof view.isLogScale === "function" && view.isLogScale();
    if (isLogScale && yTransformChanged) {
      this.gpuMotionWindow = null;
      return null;
    }
    const hasCustomY = Object.hasOwn(view, "yOfPrice");
    const linear =
      !isLogScale &&
      !hasCustomY &&
      Number.isFinite(view.priceTop) &&
      view.pricePerPx > 0 &&
      height > 0;
    const logHorizontal =
      isLogScale &&
      !hasCustomY &&
      Number.isFinite(view.priceTop) &&
      view.pricePerPx > 0 &&
      height > 0;
    if ((!linear && !logHorizontal) || this.gpuMotionWindowDisabled) {
      this.gpuMotionWindow = null;
      return null;
    }
    const scaleMode = frame.settings.scaleMode ?? "auto";
    const fixedCeiling = scaleMode === "fixed" ? (frame.settings.fixedCeiling?.[frame.settings.unit] ?? 0) : 0;
    const seriesStructRev = (series as { structureRevision?: number }).structureRevision ?? 0;
    const hasNonLinearX = Boolean((view as { hasNonLinearX?: boolean }).hasNonLinearX) || Object.hasOwn(view, "xOfIndex");
    const canScaleX = linear && view.colWidth >= 1 && !hasNonLinearX;
    const yAxisPart = logHorizontal ? `|${view.priceTop}|${view.pricePerPx}` : "";
    const replayActive = this.isReplayActive();
    const staticBaseKey = `${this.dataKey}|${frame.settings.unit}|${frame.threshold}|${scaleMode}|${fixedCeiling}|${frame.settings.contrast ?? "medium"}|${seriesIdentityId(series)}|${seriesStructRev}|${series.length}|${replayActive}|${canScaleX ? "w>=1" : view.colWidth}|${left}|${top}|${width}|${height}|${view.priceScaleMode}${yAxisPart}`;
    const priceHi = view.priceTop;
    const priceLo = view.priceTop - height * view.pricePerPx;
    const current = this.gpuMotionWindow;
    if (
      current &&
      current.baseKey === `${staticBaseKey}|${this.dataRevisionPartForRange(series, current.last, replayActive)}` &&
      frame.first >= current.first &&
      frame.last <= current.last &&
      (logHorizontal
        ? current.anchorPriceTop === view.priceTop &&
          current.anchorPricePerPx === view.pricePerPx &&
          current.anchorColWidth === view.colWidth
        : priceHi <= current.priceHi &&
          priceLo >= current.priceLo &&
          current.anchorPricePerPx / view.pricePerPx <= GPU_MOTION_WINDOW_MAX_SCALE_RATIO &&
          view.pricePerPx / current.anchorPricePerPx <= GPU_MOTION_WINDOW_MAX_SCALE_RATIO &&
          (canScaleX
            ? current.anchorColWidth >= 1
              && current.anchorColWidth / view.colWidth <= GPU_MOTION_WINDOW_MAX_SCALE_RATIO
              && view.colWidth / current.anchorColWidth <= GPU_MOTION_WINDOW_MAX_SCALE_RATIO
            : current.anchorColWidth === view.colWidth))
    ) {
      return current;
    }
    if (colWidthChanged || !allowCreate) {
      this.gpuMotionWindow = null;
      return null;
    }
    const barMargin = Math.ceil((frame.last - frame.first + 1) * GPU_MOTION_WINDOW_OVERSCAN_X);
    const pxMargin = logHorizontal ? 0 : height * GPU_MOTION_WINDOW_OVERSCAN_Y;
    const winFirst = Math.max(0, frame.first - barMargin);
    const winLast = Math.min(series.length - 1, frame.last + barMargin);
    const window: HeatmapGpuMotionWindow = {
      id: ++this.gpuMotionWindowSeq,
      baseKey: `${staticBaseKey}|${this.dataRevisionPartForRange(series, winLast, replayActive)}`,
      first: winFirst,
      last: winLast,
      clipTop: top - pxMargin,
      clipHeight: height + 2 * pxMargin,
      priceHi: priceHi + pxMargin * view.pricePerPx,
      priceLo: priceLo - pxMargin * view.pricePerPx,
      anchorPriceTop: view.priceTop,
      anchorPricePerPx: view.pricePerPx,
      anchorColWidth: view.colWidth,
    };
    this.gpuMotionWindow = window;
    return window;
  }

  /** Re-renders once the motion settles so the exact frame replaces the motion window. */
  private scheduleGpuMotionSettleTimer(): void {
    if (this.gpuMotionSettleTimer) clearTimeout(this.gpuMotionSettleTimer);
    this.gpuMotionSettleTimer = setTimeout(() => {
      this.gpuMotionSettleTimer = null;
      if (!this.disposed && this.gpuMotionWindow !== null) this.invalidate();
    }, HEATMAP_GPU_MOTION_SETTLE_MS);
  }

  private scheduleScaleSettleTimer(): void {
    if (this.scaleSettleTimer) clearTimeout(this.scaleSettleTimer);
    this.scaleSettleTimer = setTimeout(() => {
      this.scaleSettleTimer = null;
      if (!this.disposed && this.active()) {
        this.invalidate();
      }
    }, HEATMAP_CPU_RASTER_QUIET_MS);
  }

  private evaluateAutoScale(
    view: View,
    series: FootprintSeries,
    settings: OrderbookHeatmapSettings,
    threshold: number,
    fixedCeiling: number | undefined,
    replayActive: boolean,
  ):
    | { needsScan: false; floor: number; ceiling: number }
    | { needsScan: true; scaleInputSig: string; viewportKey: string; contrast: NonNullable<OrderbookHeatmapSettings["contrast"]> } {
    const viewportKey =
      `${view.offsetX}|${view.colWidth}|${view.priceTop}|${view.pricePerPx}|${view.area.left}|${view.area.top}|${view.area.width}|${view.area.height}`;
    const needsRange = this.needsRangeValues(threshold, fixedCeiling);
    const contrast = needsRange ? (settings.contrast ?? "medium") : "medium";
    const seriesStructRev = (series as { structureRevision?: number }).structureRevision ?? 0;
    const scaleInputSig =
      `${this.dataKey}|${settings.unit}|${threshold}|${settings.scaleMode ?? "auto"}|${fixedCeiling ?? ""}|${contrast}|${replayActive}|${seriesIdentityId(series)}|${seriesStructRev}`;
    const now = this.now();
    if (this.scaleViewportKey !== "" && this.scaleViewportKey !== viewportKey) {
      this.scaleViewportChangedAt = now;
      if (needsRange) {
        this.scheduleScaleSettleTimer();
      }
    }
    this.scaleViewportKey = viewportKey;

    if (!needsRange) {
      this.autoScaleStats.fixedBypassHits++;
      return {
        needsScan: false,
        floor: threshold,
        ceiling: Math.max(fixedCeiling!, threshold * HEATMAP_MIN_CEILING_RATIO),
      };
    }

    const isMoving =
      this.scaleViewportChangedAt > Number.NEGATIVE_INFINITY
      && (now - this.scaleViewportChangedAt) < HEATMAP_CPU_RASTER_QUIET_MS;
    const canReuseFrozen =
      this.autoScaleCache !== null
      && this.autoScaleInputSig === scaleInputSig
      && (this.autoScaleCache.hadCells || this.bars.size === 0)
      && (isMoving || (this.autoScaleViewportKey === viewportKey && this.autoScaleBarsRevision === this.barsRevision));
    if (canReuseFrozen) {
      this.autoScaleStats.frozenHits++;
      return {
        needsScan: false,
        floor: this.autoScaleCache!.floor,
        ceiling: this.autoScaleCache!.ceiling,
      };
    }
    return {
      needsScan: true,
      scaleInputSig,
      viewportKey,
      contrast,
    };
  }

  private commitAutoScale(
    scaleInputSig: string,
    viewportKey: string,
    floor: number,
    ceiling: number,
    scannedCellCount: number,
    scanMs: number | null,
    totalKnownCellCount: number = scannedCellCount,
  ): void {
    this.autoScaleCache = { floor, ceiling, hadCells: totalKnownCellCount > 0 };
    this.autoScaleInputSig = scaleInputSig;
    this.autoScaleViewportKey = viewportKey;
    this.autoScaleBarsRevision = this.barsRevision;
    incrementPerformanceCounter("chart.heatmap.scale.scan.count");
    incrementPerformanceCounter("chart.heatmap.scale.scan.cells", scannedCellCount);
    if (scanMs !== null) {
      recordPerformanceDuration("chart.heatmap.scale.scan.ms", scanMs);
    }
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

  private pushLiveScratchValue(value: number): void {
    if (this.liveScratchValueCount === this.liveScratchValues.length) {
      const next = new Float64Array(this.liveScratchValues.length * 2);
      next.set(this.liveScratchValues);
      this.liveScratchValues = next;
    }
    this.liveScratchValues[this.liveScratchValueCount++] = value;
  }

  private resolveAutoScaleValues(
    view: View,
    series: FootprintSeries,
    frame: HeatmapFramePreamble,
    scalePlan: { scaleInputSig: string; viewportKey: string; contrast: NonNullable<OrderbookHeatmapSettings["contrast"]> },
    fixedCeiling: number | undefined,
    replayActive: boolean,
  ): { resolved: { floor: number; ceiling: number; opacity: number }; knownCellCount: number } {
    const scanStart = isPerformanceTelemetryEnabled() ? performance.now() : null;
    const liveIndex = replayActive ? -1 : series.length - 1;
    const step = frame.bucketStep;
    const unit = frame.settings.unit;
    const threshold = frame.threshold;
    const sortedTimes = this.subBarTimesFor(series, frame.tier);

    let minVisPrice = Number.NEGATIVE_INFINITY;
    let maxVisPrice = Number.POSITIVE_INFINITY;
    if (typeof view.priceOfY === "function") {
      const pTop = view.priceOfY(view.area.top);
      const pBottom = view.priceOfY(view.area.top + view.area.height);
      if (Number.isFinite(pTop) && Number.isFinite(pBottom)) {
        minVisPrice = Math.min(pTop, pBottom);
        maxVisPrice = Math.max(pTop, pBottom);
      }
    }

    const histCache = this.autoScaleHistCache;
    const canIncrementalLive =
      !replayActive
      && histCache !== null
      && histCache.scaleInputSig === scalePlan.scaleInputSig
      && histCache.viewportKey === scalePlan.viewportKey
      && histCache.historicalBarsRevision === this.historicalBarsRevision
      && histCache.first === frame.first
      && histCache.last === frame.last
      && histCache.liveIndex === liveIndex;

    if (canIncrementalLive) {
      this.autoScaleStats.incrementalLiveHits++;
      this.liveScratchValueCount = 0;
      let liveCells = 0;
      if (liveIndex >= frame.first && liveIndex <= frame.last) {
        const bar = liveHeatmapSubBar(
          this.bars,
          series.timeOfIndex(liveIndex),
          series.timeOfIndex(liveIndex + 1),
          frame.tier,
          sortedTimes,
        );
        if (bar && bar.cells.length > 0) {
          const { start: cStart, end: cEnd } = visibleHeatmapCellBounds(bar.cells, minVisPrice, maxVisPrice, step);
          for (let c = cStart; c < cEnd; c++) {
            const cell = bar.cells[c];
            const priceStart = cell[0];
            if (priceStart + step < minVisPrice || priceStart > maxVisPrice) continue;
            const yTop = view.yOfPrice(priceStart + step);
            const yBottom = view.yOfPrice(priceStart);
            if (yBottom < view.area.top || yTop > view.area.top + view.area.height) continue;
            const value = heatmapValueInUnit(heatmapCellUsd(cell), priceStart, step, unit);
            if (!Number.isFinite(value) || (threshold > 0 && value < threshold)) continue;
            liveCells++;
            if (value > 0) this.pushLiveScratchValue(value);
          }
        }
      }
      const liveSlice = this.liveScratchValues.subarray(0, this.liveScratchValueCount);
      liveSlice.sort();
      const rangeRes = resolveHeatmapColorRangeFromTwoSorted({
        histSorted: histCache.histSorted,
        histCount: histCache.histCount,
        liveSorted: liveSlice,
        liveCount: this.liveScratchValueCount,
        threshold,
        scaleMode: frame.settings.scaleMode,
        fixedCeiling,
        contrast: scalePlan.contrast,
      });
      this.liveScratchValueCount = 0;
      const resolved = {
        floor: rangeRes.floor,
        ceiling: rangeRes.ceiling,
        opacity: resolveOrderbookHeatmapOpacity(frame.settings.opacity),
      };
      const knownCellCount = histCache.histCells + liveCells;
      this.autoScaleStats.lastCellCount = knownCellCount;
      this.commitAutoScale(
        scalePlan.scaleInputSig,
        scalePlan.viewportKey,
        resolved.floor,
        resolved.ceiling,
        liveCells,
        scanStart !== null ? performance.now() - scanStart : null,
        knownCellCount,
      );
      return { resolved, knownCellCount };
    }

    this.scratchValueCount = 0;
    this.liveScratchValueCount = 0;
    let histCells = 0;
    let liveCells = 0;
    for (let index = frame.first; index <= frame.last; index++) {
      const live = index === liveIndex;
      const bar = (live ? liveHeatmapSubBar : lastHeatmapSubBar)(
        this.bars,
        series.timeOfIndex(index),
        series.timeOfIndex(index + 1),
        frame.tier,
        sortedTimes,
      );
      if (!bar || bar.cells.length === 0) continue;
      const { start: cStart, end: cEnd } = visibleHeatmapCellBounds(bar.cells, minVisPrice, maxVisPrice, step);
      for (let c = cStart; c < cEnd; c++) {
        const cell = bar.cells[c];
        const priceStart = cell[0];
        if (priceStart + step < minVisPrice || priceStart > maxVisPrice) continue;
        const yTop = view.yOfPrice(priceStart + step);
        const yBottom = view.yOfPrice(priceStart);
        if (yBottom < view.area.top || yTop > view.area.top + view.area.height) continue;
        const value = heatmapValueInUnit(heatmapCellUsd(cell), priceStart, step, unit);
        if (!Number.isFinite(value) || (threshold > 0 && value < threshold)) continue;
        if (live) {
          liveCells++;
          if (value > 0) this.pushLiveScratchValue(value);
        } else {
          histCells++;
          if (value > 0) this.pushScratchValue(value);
        }
      }
    }

    const histCount = this.scratchValueCount;
    const liveCount = this.liveScratchValueCount;
    let rangeRes: { floor: number; ceiling: number };
    if (!replayActive && histCount <= 250_000) {
      const histSlice = this.scratchValues.subarray(0, histCount);
      const liveSlice = this.liveScratchValues.subarray(0, liveCount);
      histSlice.sort();
      liveSlice.sort();
      this.autoScaleStats.fullSortMisses++;
      this.autoScaleHistCache = {
        scaleInputSig: scalePlan.scaleInputSig,
        viewportKey: scalePlan.viewportKey,
        historicalBarsRevision: this.historicalBarsRevision,
        first: frame.first,
        last: frame.last,
        liveIndex,
        histSorted: histSlice.slice(),
        histCount,
        histCells,
      };
      rangeRes = resolveHeatmapColorRangeFromTwoSorted({
        histSorted: histSlice,
        histCount,
        liveSorted: liveSlice,
        liveCount,
        threshold,
        scaleMode: frame.settings.scaleMode,
        fixedCeiling,
        contrast: scalePlan.contrast,
      });
    } else {
      // Uncached or replay scans do not retain a reusable sorted historical array,
      // so compute exact percentiles via O(N) in-place Quickselect instead of O(N log N) sort.
      this.autoScaleHistCache = null;
      this.autoScaleStats.quickselectMisses++;
      for (let i = 0; i < liveCount; i++) {
        this.pushScratchValue(this.liveScratchValues[i]);
      }
      rangeRes = resolveHeatmapColorRange({
        values: this.scratchValues.subarray(0, this.scratchValueCount),
        threshold,
        scaleMode: frame.settings.scaleMode,
        fixedCeiling,
        contrast: scalePlan.contrast,
        inPlace: true,
      });
    }
    this.autoScaleStats.lastCellCount = histCells + liveCells;
    this.scratchValueCount = 0;
    this.liveScratchValueCount = 0;
    this.shrinkScratchWithHysteresis(false, histCount, 1024);
    this.shrinkScratchWithHysteresis(true, liveCount, 256);
    const resolved = {
      floor: rangeRes.floor,
      ceiling: rangeRes.ceiling,
      opacity: resolveOrderbookHeatmapOpacity(frame.settings.opacity),
    };
    const totalCells = histCells + liveCells;
    this.commitAutoScale(
      scalePlan.scaleInputSig,
      scalePlan.viewportKey,
      resolved.floor,
      resolved.ceiling,
      totalCells,
      scanStart !== null ? performance.now() - scanStart : null,
    );
    return { resolved, knownCellCount: totalCells };
  }

  /** Threshold of the last collected frame; 0 before the first draw/prepare. */
  private visibleThreshold = 0;
  /** Bumped whenever acknowledged book data merges; part of the collection memo key. */
  private barsRevision = 0;
  /** Bumped only when bar timestamp keys are added, deleted, evicted, or reset. */
  private barKeysRevision = 0;
  /** Bumped only when non-live historical bars or resets/evictions change. */
  private historicalBarsRevision = 0;
  /** Bumped when GPU-resident dataset must rebuild (reset, eviction, history shift, unit/threshold change). */
  private gpuSyncGeneration = 0;
  /** Bumped when only live tail bars or rollover bar update. */
  private liveTailSyncRevision = 0;
  private lastResidentUnit: OrderbookHeatmapUnit | null = null;
  private residentCoverageThreshold = Number.NaN;
  private lastResidentReplayActive: boolean | null = null;
  private lastResidentSeries: FootprintSeries | null = null;
  private lastResidentSeriesStructureRevision = -1;
  private lastResidentPrevLastBarTime = Number.NaN;
  private lastResidentSeriesStartTime = Number.NaN;
  private lastResidentSeriesLength = 0;
  private residentPriceOrigin = Number.NaN;
  private residentPriceOriginInitializedFromBars = false;
  private residentDirtyFromTime = Number.POSITIVE_INFINITY;
  /** Same as residentDirtyFromTime, read by the Canvas2D cell raster (each consumer keeps its own). */
  private cellRasterDirtyFromTime = Number.POSITIVE_INFINITY;
  private sortedBarTimes: number[] = [];
  private sortedBarTimesKeysRevision = -1;
  private gpuFrameContentRevision = 0;
  private gpuPrepareStats = { fullPrepares: 0, liveTailReuses: 0, countedCells: 0, earlyCapStops: 0 };
  private gpuHistReuseCache: {
    sig: string;
    histMain: HeatmapGpuCellFrame["main"];
    histCellCount: number;
    pixelAlignedRows: boolean;
  } | null = null;
  private scaleViewportKey = "";
  private gpuMotionViewportKey = "";
  private gpuMotionChangedAt = Number.NEGATIVE_INFINITY;
  private gpuMotionWindow: HeatmapGpuMotionWindow | null = null;
  private gpuMotionWindowDisabled = false;
  private gpuMotionWindowSeq = 0;
  private lastGpuExactPrepareKey = "";
  private gpuMotionReuseDisabledForTest = false;
  private gpuMotionSettleTimer: ReturnType<typeof setTimeout> | null = null;
  private scaleViewportChangedAt = Number.NEGATIVE_INFINITY;
  private scaleSettleTimer: ReturnType<typeof setTimeout> | null = null;
  private autoScaleCache: { floor: number; ceiling: number; hadCells: boolean } | null = null;
  private autoScaleHistCache: {
    scaleInputSig: string;
    viewportKey: string;
    historicalBarsRevision: number;
    first: number;
    last: number;
    liveIndex: number;
    histSorted: Float64Array;
    histCount: number;
    histCells: number;
  } | null = null;
  private autoScaleInputSig = "";
  private autoScaleViewportKey = "";
  private autoScaleBarsRevision = -1;
  private lastSeriesLiveBarTime = Number.NEGATIVE_INFINITY;
  /** Same-frame collection memo: one visible list per frame shared by the GPU prepare and the legacy draw. */
  private lastCollectedKey = "";
  private lastCollected: Array<{ x: number; yTop: number; cellHeight: number; value: number; live: boolean }> | null = null;
  private lastCollectedRange: { floor: number; ceiling: number; threshold: number; opacity: number } | null = null;
  private lastRasterKey = "";
  private rasterCacheCanvas: CanvasTarget | null = null;
  private rasterStats = {
    imageDataPaints: 0,
    fillRectPaints: 0,
    lastPaintedCells: 0,
    lastFillRectCalls: 0,
    totalPaintedCells: 0,
    totalFillRectCalls: 0,
    cacheHits: 0,
    cacheMisses: 0,
    motionReuses: 0,
    tailPatches: 0,
  };
  private rasterReservedBytes = 0;
  private rasterCacheHasCells = false;
  private rasterCacheFloor = 0;
  private rasterCacheCeiling = 0;
  private rasterCacheThreshold = 0;
  private rasterCacheOpacity = 0.85;
  private rasterCacheDataSig = "";
  private rasterCacheView: {
    offsetX: number;
    colWidth: number;
    priceTop: number;
    pricePerPx: number;
    areaLeft: number;
    areaTop: number;
    areaWidth: number;
    areaHeight: number;
    transformA: number;
    transformD: number;
    transformE: number;
    transformF: number;
  } | null = null;
  private rasterCacheHistRightCss = 0;
  private rasterCacheOriginX = 0;
  private rasterCacheOriginY = 0;
  private rasterCacheBlitBounds: { x: number; y: number; w: number; h: number } | null = null;
  private rasterImageData: ImageData | null = null;
  private rasterImageDataU32: Uint32Array | null = null;
  private subpixelColMaxVal: Float64Array | null = null;
  private subpixelColActiveYs: Int32Array | null = null;

  private ensureSubpixelScratchBuffers(canvasH: number): {
    colMaxVal: Float64Array;
    colActiveYs: Int32Array;
  } {
    if (!this.subpixelColMaxVal || this.subpixelColMaxVal.length < canvasH) {
      this.subpixelColMaxVal = new Float64Array(canvasH);
      this.subpixelColActiveYs = new Int32Array(canvasH);
    }
    return {
      colMaxVal: this.subpixelColMaxVal,
      colActiveYs: this.subpixelColActiveYs!,
    };
  }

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
    const dataRevPart = this.dataRevisionPartForRange(series, frame.last, replayActive);
    return `${this.dataKey}|${frame.settings.unit}|${frame.threshold}|${opacityPart}|${scaleMode}|${fixedCeiling}|${contrast}|${palettePart}|${dataRevPart}|${seriesIdentityId(series)}|${seriesStructRev}|${series.length}|${frame.first}|${frame.last}|${replayActive}|${view.colWidth}|${offsetXPart}|${view.area.left}|${view.area.top}|${view.area.width}|${view.area.height}|${view.priceTop}|${view.pricePerPx}|${view.priceScaleMode}`;
  }

  /** Collects the visible density cells and refreshes chunk requests/ceiling. */
  private collectVisibleCells(
    view: View,
    series: FootprintSeries,
    range: [number, number],
    cellLimit: number | null = null,
  ): Array<{ x: number; yTop: number; cellHeight: number; value: number; live: boolean }> | null {
    const frame = this.beginFrame(series, range);
    if (!frame) return null;
    const collectKey = this.frameCacheKey(view, series, frame);
    if (cellLimit === null && this.lastCollectedKey === collectKey && this.lastCollected && this.lastCollectedRange) {
      this.visibleFloor = this.lastCollectedRange.floor;
      this.visibleCeiling = this.lastCollectedRange.ceiling;
      this.visibleThreshold = this.lastCollectedRange.threshold;
      this.visibleOpacity = this.lastCollectedRange.opacity;
      return this.lastCollected;
    }
    const visible: Array<{ x: number; yTop: number; cellHeight: number; value: number; live: boolean }> = [];
    const fixedCeiling = this.resolveFixedCeiling(frame.settings);
    const collectRangeValues = this.needsRangeValues(frame.threshold, fixedCeiling);
    this.scratchValueCount = 0;
    this.forEachVisibleCell(view, series, frame, cellLimit, (x, yTop, cellHeight, value, live) => {
      visible.push({ x, yTop, cellHeight, value, live });
      if (collectRangeValues && value > 0) this.pushScratchValue(value);
    });
    const resolved = this.resolveRangeForValues(
      this.scratchValues.subarray(0, this.scratchValueCount),
      frame.settings,
      frame.threshold,
      fixedCeiling,
    );
    const collectedCount = this.scratchValueCount;
    this.scratchValueCount = 0;
    this.shrinkScratchWithHysteresis(false, collectedCount, 1024);
    this.visibleFloor = resolved.floor;
    this.visibleCeiling = resolved.ceiling;
    this.visibleThreshold = frame.threshold;
    this.visibleOpacity = resolved.opacity;
    if (cellLimit === null) {
      this.lastCollectedKey = collectKey;
      this.lastCollected = visible;
      this.lastCollectedRange = {
        floor: resolved.floor,
        ceiling: resolved.ceiling,
        threshold: frame.threshold,
        opacity: resolved.opacity,
      };
    }
    return visible;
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
    for (let i = 0; i < candidates.length && this.chunks.size > OrderbookHeatmapOverlay.MAX_CACHED_CHUNKS; i++) {
      const { chunkStart } = candidates[i]!;
      this.chunks.delete(chunkStart);
      this.chunkCoverage.delete(chunkStart);
      evictedCount += this.deleteBarsInChunk(chunkStart, tier);
    }

    if (evictedCount > 0) {
      this.softEvictions += evictedCount;
      this.barKeysRevision++;
      this.bumpBarsRevision();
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
        this.bumpBarsRevision();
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
    if (!isOrderbookHeatmapHistoryMarket(this.getMarket()) || !this.fetchHeatmap) return;
    const now = this.now();
    const key = this.dataKey;
    const threshold = activeOrderbookHeatmapThreshold(this.settings);
    const unit = this.settings.unit;
    const boundedTo = Math.min(to, now);
    const chunkStarts = heatmapChunksFor(from, boundedTo, tier);
    const visibleSpanBars = Math.max(1, Math.floor((boundedTo - from) / tier.periodMs) + 1);
    const viewportFitsHardBudget =
      visibleSpanBars <= this.hardMaxBars &&
      chunkStarts.length <= this.hardMaxCachedChunks;
    for (const chunkStart of chunkStarts) {
      const chunkEnd = heatmapChunkEnd(chunkStart, tier);
      const state = this.chunks.get(chunkStart);
      const live = now <= chunkEnd + tier.periodMs;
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
        }
        const chunkStep =
          response.bucketStep !== undefined && Number.isFinite(response.bucketStep) && response.bucketStep > 0
            ? response.bucketStep
            : this.resolveBucketStep(this.settings);
        const changed = this.mergeIntoBars(response.bars, { source: "rest-chunk", bucketStep: chunkStep });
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
    const center = Math.floor(view.indexOfX(crosshair.x));
    if (center < 0 || center > series.length - 1) return;
    const bucket = snapHeatmapPriceToBucket(view.priceOfY(crosshair.y), step);
    if (!(bucket > 0)) return;
    const half = Math.floor(HEATMAP_HOVER_SPAN / 2);
    const columns = Array.from({ length: HEATMAP_HOVER_SPAN }, (_, offset) => center - half + offset)
      .filter((index) => index >= 0 && index <= series.length - 1);
    const rows = Array.from({ length: HEATMAP_HOVER_SPAN }, (_, offset) =>
      snapHeatmapPriceToBucket(bucket + (half - offset) * step, step));
    const windowFrom = series.timeOfIndex(columns[0]);
    const windowTo = series.timeOfIndex(columns[columns.length - 1] + 1);
    const replayActive = this.isReplayActive();
    const liveSlot = !replayActive && columns[columns.length - 1] === series.length - 1
      ? Math.floor(this.now() / LIVE_REFRESH_MS)
      : 0;
    const sourcesKey = settings.mode === "custom"
      ? normalizeOrderbookHeatmapSources(settings.customSources ?? []).join(",")
      : "";
    const hoverKey = `${this.dataKey}|${sourcesKey}|${windowFrom}|${windowTo}|${bucket}|${replayActive}|${liveSlot}`;
    const isHistoryMarket = isOrderbookHeatmapHistoryMarket(this.getMarket());
    const hover = isHistoryMarket ? this.hoverWindows.get(hoverKey) : undefined;
    if (isHistoryMarket && this.fetchHeatmap) {
      if (this.pointerDragging || this.isViewportMoving()) {
        if (this.hoverTimer) {
          clearTimeout(this.hoverTimer);
          this.hoverTimer = null;
          this.pendingHoverKey = "";
        }
      } else if (!hover) {
        this.scheduleHover(hoverKey, series, columns, rows, tier);
      }
    }

    const threshold = activeOrderbookHeatmapThreshold(settings);
    const sourceBars = isHistoryMarket ? (hover?.status === "ready" ? hover.bars : null) : this.bars;
    const cellTol = step * 1e-6;
    const values = rows.map((price) => columns.map((index) => {
      if (!sourceBars) return null;
      const live = !replayActive && index === series.length - 1;
      const bar = (live ? liveHeatmapSubBar : lastHeatmapSubBar)(
        sourceBars, series.timeOfIndex(index), series.timeOfIndex(index + 1), tier);
      const cell = bar?.cells.find((candidate) => Math.abs(candidate[0] - price) <= cellTol);
      return heatmapValueInUnit(cell ? heatmapCellUsd(cell) : 0, price, step, settings.unit);
    }));
    drawHoverTable(ctx, view, crosshair, {
      rows,
      values,
      centerColumn: columns.indexOf(center),
      centerRow: half,
      threshold,
      floor: this.visibleFloor > 0 ? this.visibleFloor : threshold,
      ceiling: this.visibleCeiling,
      opacity: resolveOrderbookHeatmapOpacity(settings.opacity),
      palette: this.paletteSpecFor(settings.palette),
      unit: settings.unit,
      failed: isHistoryMarket && hover?.status === "error",
      pricePrecision: Math.min(8, Math.max(1, heatmapStepDecimalPlaces(step))),
    });
  }

  private abortAllHoverRequests(): void {
    for (const req of this.hoverRangeRequests.values()) {
      req.controller.abort();
    }
    this.hoverRangeRequests.clear();
    for (const [hoverKey, hover] of this.hoverWindows) {
      if (hover.status === "loading") {
        this.hoverWindows.delete(hoverKey);
      }
    }
    this.hoverConsumerRanges.clear();
  }

  private scheduleHover(
    hoverKey: string,
    series: FootprintSeries,
    columns: number[],
    rows: number[],
    tier: HeatmapTier,
  ): void {
    const fetchHeatmap = this.fetchHeatmap;
    if (!fetchHeatmap || !isOrderbookHeatmapHistoryMarket(this.getMarket())) return;
    if (this.pendingHoverKey === hoverKey) return;
    this.pendingHoverKey = hoverKey;
    if (this.hoverTimer) clearTimeout(this.hoverTimer);
    const ranges = hoverRanges(series, columns, tier);
    const step = this.settings.bucketStep;
    const priceFrom = rows[rows.length - 1];
    const priceTo = rows[0] + step - 1;
    const base = this.baseRequest(tier);
    const key = this.dataKey;
    this.hoverTimer = setTimeout(() => {
      this.hoverTimer = null;
      if (key !== this.dataKey || !this.active()) {
        if (this.pendingHoverKey === hoverKey) this.pendingHoverKey = "";
        return;
      }
      const market = this.getMarket();
      const rangeKeys = ranges.map(([from, to]) => `${market}|${key}|${priceFrom}|${priceTo}|${tier.name}|${from}|${to}`);
      const neededKeys = new Set(rangeKeys);

      // Drop superseded hover consumers and abort only unshared old range requests first so the new hover is prioritized.
      for (const [otherHoverKey, otherRanges] of [...this.hoverConsumerRanges]) {
        if (otherHoverKey === hoverKey) continue;
        for (const rKey of otherRanges) {
          const req = this.hoverRangeRequests.get(rKey);
          if (!req) continue;
          req.consumers.delete(otherHoverKey);
          if (req.consumers.size === 0 && !neededKeys.has(rKey)) {
            req.controller.abort();
            this.hoverRangeRequests.delete(rKey);
          }
        }
        this.hoverConsumerRanges.delete(otherHoverKey);
        const otherHover = this.hoverWindows.get(otherHoverKey);
        if (otherHover?.status === "loading") {
          this.hoverWindows.delete(otherHoverKey);
        }
      }

      const hover: HoverWindow = { status: "loading", bars: new Map() };
      this.rememberHover(hoverKey, hover);
      this.hoverConsumerRanges.set(hoverKey, new Set(rangeKeys));

      const rangePromises = ranges.map(([from, to], idx) => {
        const rKey = rangeKeys[idx];
        const existing = this.hoverRangeRequests.get(rKey);
        if (existing && !existing.controller.signal.aborted) {
          existing.consumers.add(hoverKey);
          return existing.promise;
        }
        const controller = new AbortController();
        const req: HoverRangeRequest = {
          key: rKey,
          controller,
          promise: null as unknown as Promise<OrderbookHeatmapResponse>,
          consumers: new Set([hoverKey]),
        };
        const promise = fetchHeatmap({ ...base, from, to, priceFrom, priceTo }, controller.signal)
          .finally(() => {
            if (this.hoverRangeRequests.get(rKey) === req) {
              this.hoverRangeRequests.delete(rKey);
            }
          });
        req.promise = promise;
        this.hoverRangeRequests.set(rKey, req);
        return promise;
      });

      Promise.all(rangePromises)
        .then((responses) => {
          if (key !== this.dataKey || market !== this.getMarket() || this.disposed) return;
          if (this.hoverWindows.get(hoverKey) !== hover) return;
          for (const response of responses) mergeHeatmapBars(hover.bars, response.bars);
          hover.status = "ready";
        }, () => {
          if (key !== this.dataKey || market !== this.getMarket() || this.disposed) return;
          if (this.hoverWindows.get(hoverKey) !== hover) return;
          hover.status = "error";
        })
        .finally(() => {
          this.hoverConsumerRanges.delete(hoverKey);
          if (this.pendingHoverKey === hoverKey) this.pendingHoverKey = "";
          if (key === this.dataKey && market === this.getMarket() && !this.disposed && this.hoverWindows.get(hoverKey) === hover) {
            this.invalidateHover();
          }
        });
    }, HOVER_DEBOUNCE_MS);
  }

  private rememberHover(key: string, hover: HoverWindow): void {
    this.hoverWindows.set(key, hover);
    while (this.hoverWindows.size > HOVER_CACHE_LIMIT) {
      const oldest = this.hoverWindows.keys().next().value;
      if (oldest === undefined) break;
      this.hoverWindows.delete(oldest);
    }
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
    return this.rasterReservedBytes;
  }

  /** Read-only test seam: returns whether live tail is considered healthy. */
  isLiveTailHealthyForTest(): boolean {
    return this.isLiveTailHealthy(this.now());
  }
}

/**
 * Tier-bar ranges for the hover columns: one request when they fit the
 * backend's unthresholded bar cap, else one per chart bar (e.g. monthly bars).
 */
function hoverRanges(series: FootprintSeries, columns: number[], tier: HeatmapTier): Array<[number, number]> {
  const from = series.timeOfIndex(columns[0]);
  const to = series.timeOfIndex(columns[columns.length - 1] + 1) - 1;
  if ((to - from) / tier.periodMs < HEATMAP_WINDOW_MAX_BARS) return [[from, to]];
  return columns.map((index) => [series.timeOfIndex(index), series.timeOfIndex(index + 1) - 1]);
}

interface HoverTable {
  rows: number[];
  values: Array<Array<number | null>>;
  centerColumn: number;
  centerRow: number;
  threshold: number;
  floor: number;
  ceiling: number;
  opacity: number;
  palette: HeatmapPaletteSpec;
  unit: "usd" | "btc";
  failed: boolean;
  pricePrecision: number;
}

const HOVER_CELL_W = 62;
const HOVER_PRICE_W = 70;
const HOVER_ROW_H = 20;
const HOVER_OFFSET = 18;

function drawHoverTable(ctx: CanvasRenderingContext2D, view: View, crosshair: Crosshair, table: HoverTable): void {
  const columns = table.values[0]?.length ?? 0;
  const tableW = columns * HOVER_CELL_W + HOVER_PRICE_W;
  const tableH = table.rows.length * HOVER_ROW_H;
  const { left, top, width, height } = view.area;
  let x = crosshair.x + HOVER_OFFSET;
  if (x + tableW > left + width) x = crosshair.x - HOVER_OFFSET - tableW;
  let y = crosshair.y + HOVER_OFFSET;
  if (y + tableH > top + height) y = crosshair.y - HOVER_OFFSET - tableH;
  x = Math.max(left, x);
  y = Math.max(top, y);

  ctx.save();
  ctx.fillStyle = "rgba(11, 16, 24, 0.95)";
  ctx.strokeStyle = "rgba(148, 163, 184, 0.28)";
  ctx.lineWidth = 1;
  if (typeof ctx.roundRect === "function" && typeof ctx.fill === "function") {
    ctx.beginPath();
    ctx.roundRect(x, y, tableW, tableH, 6);
    ctx.fill();
    ctx.beginPath();
    ctx.roundRect(x + 0.5, y + 0.5, Math.max(0, tableW - 1), Math.max(0, tableH - 1), 5.5);
    ctx.stroke();
  } else {
    ctx.fillRect(x, y, tableW, tableH);
    ctx.strokeRect(x + 0.5, y + 0.5, tableW - 1, tableH - 1);
  }
  const priceColX = x + columns * HOVER_CELL_W;
  ctx.strokeStyle = "rgba(148, 163, 184, 0.18)";
  ctx.beginPath();
  ctx.moveTo(priceColX + 0.5, y + 1);
  ctx.lineTo(priceColX + 0.5, y + tableH - 1);
  ctx.stroke();
  ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  table.rows.forEach((price, row) => {
    const rowY = y + row * HOVER_ROW_H;
    table.values[row].forEach((value, column) => {
      const cellX = x + column * HOVER_CELL_W;
      if (value !== null && value > 0 && (table.threshold === 0 || value >= table.threshold)) {
        const floor = table.floor > 0 ? table.floor : table.threshold;
        ctx.fillStyle = heatmapCellColor(
          heatmapIntensity(value, floor, Math.max(table.ceiling, value)),
          1,
          table.opacity,
          table.palette,
        );
        ctx.fillRect(cellX + 1, rowY + 1, HOVER_CELL_W - 2, HOVER_ROW_H - 2);
      }
      if (row === table.centerRow && column === table.centerColumn) {
        ctx.strokeStyle = "rgba(56, 189, 248, 0.92)";
        ctx.strokeRect(cellX + 1.5, rowY + 1.5, HOVER_CELL_W - 3, HOVER_ROW_H - 3);
      }
      ctx.fillStyle = "#eef2fb";
      const text = value === null ? (table.failed ? "–" : "…") : formatHeatmapValue(value, table.unit);
      ctx.fillText(text, cellX + HOVER_CELL_W / 2, rowY + HOVER_ROW_H / 2);
    });
    ctx.fillStyle = "#94a3b8";
    ctx.fillText(price.toFixed(table.pricePrecision), priceColX + HOVER_PRICE_W / 2, rowY + HOVER_ROW_H / 2);
  });
  ctx.restore();
}
