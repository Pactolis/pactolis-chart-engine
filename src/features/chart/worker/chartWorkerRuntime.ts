/**
 * Strictly DOM-free chart worker runtime (`ChartWorkerPanelRuntime`) and
 * multi-panel pool (`ChartWorkerHostPool`).
 *
 * Runs inside a DedicatedWorker (or headless Node test) over `WorkerChartEndpoint`
 * with zero main-thread tick/history relay.
 */

import { formatBarType, panelTradeBarType, parseBarType, sameBarType } from "../../../core/tradeBars/barType.js";
import type { HeatmapTier } from "../../orderbook/heatmapModel.js";
import type { TradeBarModules } from "../../../core/tradeBars/tradeBarModules.js";
import { loadWorkerTradeBarModules } from "../tradeBarModuleLoader.js";
import { decideLiveSameBarAutoFit, type LiveAutoFitSnapshot } from "../liveAutoFit.js";
import {
  resolveHeatmapPaletteUpdate,
  type HeatmapPaletteDefinition,
} from "../../../core/orderbookHeatmap/heatmapPalette.js";
import { ChartChange, ChartSurfaceDirty, surfaceDirtyForChanges } from "../../../core/render/scene/chartScene.js";
import { resolveBuiltInLayerPreset, type BuiltInChartType } from "../../../core/render/scene/chartLayerPreset.js";
import { View } from "../../../core/engine/view.js";
import type { Canvas2dContext, CanvasTarget } from "../../../core/gpu/canvasTarget.js";
import type { GpuBackendKind, GpuSurface } from "../../../core/gpu/gpuBackend.js";
import { getGpuDiagnostics, type GpuDiagnosticsSnapshot } from "../../../core/gpu/gpuDiagnostics.js";
import { normalizeHeatmapStorage, readGpuSettings, type GpuBackendPreference, type HeatmapStorageMode } from "../../../core/gpu/gpuSettings.js";
import { createGpuSurfaceAsync, isWebGpuSessionFallbackLatched } from "../../../core/gpu/selectBackend.js";
import { FootprintSeries, type TradeBarGap } from "../../../core/model/footprint.js";
import { dedupeAndAggregateFootprintBars, shouldReplaceDedupedBar } from "../../../core/model/aggregateFootprintBars.js";
import { bucketStart } from "../../../core/time.js";
import { resolveTimeframeSpec, timeframeLabelForInterval } from "../../../core/timeframes.js";
import {
  DEFAULT_ORDERBOOK_HEATMAP_SETTINGS,
  isOrderbookHeatmapMarket,
  type OrderbookHeatmapMode,
  type OrderbookHeatmapSettings,
} from "../../../core/orderbookHeatmap/settings.js";
import {
  configurePerformanceTelemetry,
  incrementPerformanceCounter,
  isPerformanceTelemetryEnabled,
  recordPerformanceDuration,
  snapshotPerformanceTelemetry,
} from "../../../core/performanceTelemetry.js";
import { FootprintRenderer } from "../../../core/render/footprintRenderer.js";
import {
  InteractionQualityController,
  type InteractionQualityPolicy,
} from "../../../core/render/interactionQuality.js";
import { Overlay, type Crosshair } from "../../../core/render/overlay.js";
import {
  DEFAULT_CANDLESTICK_STYLE,
  LEGACY_TPO_PRICE_VIEW,
  resolveCandlestickStyle,
  resolveImbalanceMinShare,
  resolveImbalanceRatio,
  resolveTpoMarkerSettings,
  resolveTpoLayoutSettings,
  mergeTpoOrderFlowProfileSettings,
  resolveTpoOrderFlowProfileSettings,
  resolveTpoPriceView,
  settings,
  usesHeikinAshiCandles,
  type CandlestickStyle,
  type ChartViewConfig,
  type ImbalanceRatio,
  type TpoMarkerSettings,
  type TpoLayoutSettings,
  type ResolvedTpoOrderFlowProfileSettings,
  type TpoPriceView,
  type SessionWindow,
} from "../../../core/settings.js";
import { normalizeSessionWindows, sessionWindowsKey } from "../../../core/analysis/sessionWindows.js";
import { tpoRecentProfilesStartIndex } from "../../../core/analysis/tpoProfile.js";
import {
  HorizontalViewMemory,
  applyBarSpacingAt,
  chooseHorizontalAnchor,
  horizontalViewModeOf,
  latestRightOffsetBars,
  recentRangeBarSpacing,
  tpoFirstEntryProfileCount,
  type ChartHorizontalViews,
  type HorizontalViewMode,
} from "../../../core/engine/horizontalViewModes.js";
import type { AggTrade, FootprintBar, FootprintCell } from "../../../core/types.js";
import { ChartHeatmapGpuCoordinator } from "../ChartHeatmapGpuCoordinator.js";
import type { HeatmapGpuCellFrame } from "../heatmap/gpu/heatmapGpuRenderer.js";
import { IndicatorManager, drawIndicatorPaneBackground } from "../../indicators/IndicatorManager.js";
import type { HigherTimeframe, HigherTimeframeCandle } from "../../indicators/higherTimeframeOhlc.js";
import { indicatorReadsFootprintCells } from "../../indicators/registry.js";
import { chartLodForSpacing } from "../../../core/render/chartLod.js";
import { footprintCellConsumers, type FootprintCellConsumer } from "../../../core/footprintCellDemand.js";
import type { HeatmapEventMarker, OrderbookHeatmapRequest, OrderbookHeatmapResponse } from "../../orderbook/heatmapContracts.js";
import type { OrderbookHeatmapOverlay } from "../../orderbook/heatmapOverlay.js";
import type { BookProfileController } from "../../orderbook/bookProfileController.js";
import type { BookProfileSettings, BookProfileSnapshot } from "../../orderbook/bookProfileContracts.js";
import {
  loadedOptionalModule,
  loadOptionalModule,
  requestOptionalModule,
  type OptionalModule,
} from "../optionalModules.js";
import { resolveChartWheelAction } from "../wheelPolicy.js";
import type { ChartMemoryDiagnostics, ChartMemoryPeakTracker } from "../chartMemoryDiagnostics.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
  type OrderbookHeatmapSettingsSource,
} from "../../orderbook/heatmapSettingsSource.js";
import {
  decodeHeatmapBarsFromBuffer,
  HISTORY_PACKED_V1_BAR_STRIDE,
  HISTORY_PACKED_V2_BAR_STRIDE,
  HISTORY_PACKED_V2_CELL_STRIDE,
  INGRESS_TICK_LIQUIDATION,
  INGRESS_TICKS_STRIDE,
  INGRESS_TICKS_STRIDE_V2,
  type HeatmapProtocolBar,
  type HistoryPackedSchema2,
  type HistoryWorkerMessage,
  type IngressTicksPayload,
  type WorkerChartInit,
  type WorkerChartStatePatch,
  type WorkerHistoryBar,
  type WorkerInputEvent,
  type WorkerSurfaceDescriptor,
  type WorkerSurfaceRole,
} from "./workerProtocol.js";
import {
  WorkerChartEndpoint,
  type MessagePortLike,
  type WorkerEndpointStats,
} from "./workerRuntimeAdapter.js";
import { ORDERED_SURFACE_ROLES } from "./offscreenSurfaceAdapter.js";

const NO_DEDUPE_ADD_OPTIONS = { dedupe: false } as const;
const PACKED_BAR_STRIDE = HISTORY_PACKED_V1_BAR_STRIDE; // [time, open, high, low, close, volume]
const DEFAULT_TIME_AXIS_HEIGHT = 24;

const workerHeatmapPanelModes = new Map<string, OrderbookHeatmapMode>();
const workerHeatmapPanelSettings = new Map<string, OrderbookHeatmapSettings>();
const workerHeatmapListeners = new Set<() => void>();
let installedFallbackSource: OrderbookHeatmapSettingsSource | null = null;

const workerHeatmapSettingsSource: OrderbookHeatmapSettingsSource = {
  settingsFor: (market, panelId) => {
    const key = `${panelId ?? ""}:${market}`;
    const stored = workerHeatmapPanelSettings.get(key);
    const mode = workerHeatmapPanelModes.get(key);
    if (stored !== undefined || mode !== undefined) {
      return {
        ...DEFAULT_ORDERBOOK_HEATMAP_SETTINGS,
        ...stored,
        mode: mode ?? stored?.mode ?? "off",
      };
    }
    return installedFallbackSource?.settingsFor(market, panelId) ?? {
      ...DEFAULT_ORDERBOOK_HEATMAP_SETTINGS,
      mode: "off",
    };
  },
  onChange: (listener) => {
    workerHeatmapListeners.add(listener);
    const unsubFallback = installedFallbackSource?.onChange(listener);
    return () => {
      workerHeatmapListeners.delete(listener);
      unsubFallback?.();
    };
  },
};

function ensureWorkerHeatmapSettingsSource(): void {
  let current: OrderbookHeatmapSettingsSource | null = null;
  try {
    current = orderbookHeatmapSettingsSource();
  } catch {
    current = null;
  }
  if (current === workerHeatmapSettingsSource) return;
  installedFallbackSource = current;
  configureOrderbookHeatmapSettingsSource(workerHeatmapSettingsSource);
}

export type WorkerFramePriority = "interactive" | "visible" | "passive";

export interface WorkerFrameSchedulerClock {
  requestAnimationFrame(callback: (timestamp: number) => void): number;
  cancelAnimationFrame(handle: number): void;
  now(): number;
}

interface WorkerScheduledEntry {
  token: object;
  callback: () => void;
  priority: WorkerFramePriority;
  isPaused: () => boolean;
  onError: (error: unknown) => void;
}

const WORKER_PRIORITY_ORDER: Record<WorkerFramePriority, number> = {
  interactive: 0,
  visible: 1,
  passive: 2,
};

const WORKER_VSYNC_EMA_ALPHA = 0.25;
const WORKER_FRAME_COST_EMA_ALPHA = 0.25;
const WORKER_VSYNC_MAX_DT_MS = 50;
const WORKER_PASSIVE_THROTTLE_RATIO = 0.85;

function defaultWorkerFrameClock(): WorkerFrameSchedulerClock | null {
  const raf = (globalThis as { requestAnimationFrame?: (cb: (ts: number) => void) => number }).requestAnimationFrame;
  const caf = (globalThis as { cancelAnimationFrame?: (id: number) => void }).cancelAnimationFrame;
  if (typeof raf !== "function") return null;
  return {
    requestAnimationFrame: (cb) => raf(cb),
    cancelAnimationFrame: (id) => { caf?.(id); },
    now: () => (typeof globalThis.performance?.now === "function" ? globalThis.performance.now() : Date.now()),
  };
}

/**
 * Single central vsync scheduler shared by all panels in a `ChartWorkerHostPool`.
 * Dispatches dirty panels in `interactive > visible > passive` order, skips paused/hidden
 * panels with zero work, and halves passive-panel cadence when EMA frame cost exceeds
 * `0.85 * vsyncMs` (supporting 60/120/240 Hz displays).
 */
export class ChartWorkerFrameScheduler {
  private readonly clock: WorkerFrameSchedulerClock | null;
  private readonly pending = new Map<object, WorkerScheduledEntry>();
  private rafId: number | null = null;
  private timerId: ReturnType<typeof setTimeout> | null = null;
  private lastRafTimestamp: number | null = null;
  private vsyncEmaMs = 1000 / 60;
  private frameCostEmaMs = 0;
  private lastFrameMs = 0;
  private passiveSkipNext = false;
  private disposed = false;

  constructor(clock?: WorkerFrameSchedulerClock | null) {
    this.clock = clock === undefined ? defaultWorkerFrameClock() : clock;
  }

  getVsyncEmaMs(): number {
    return this.vsyncEmaMs;
  }

  getFrameCostEmaMs(): number {
    return this.frameCostEmaMs;
  }

  getLastFrameMs(): number {
    return this.lastFrameMs;
  }

  isPassiveThrottled(): boolean {
    return this.frameCostEmaMs > this.vsyncEmaMs * WORKER_PASSIVE_THROTTLE_RATIO;
  }

  hasPending(token: object): boolean {
    return this.pending.has(token);
  }

  isScheduled(): boolean {
    return this.rafId !== null || this.timerId !== null;
  }

  schedule(
    token: object,
    callback: () => void,
    priority: WorkerFramePriority,
    isPaused: () => boolean,
    onError: (error: unknown) => void = (error) => console.error("[chart worker] frame failed", error),
  ): { cancel: () => void } | null {
    if (this.disposed || isPaused()) {
      return null;
    }
    this.pending.set(token, { token, callback, priority, isPaused, onError });
    this.ensureScheduled();
    return {
      cancel: () => {
        this.cancel(token);
      },
    };
  }

  cancel(token: object): void {
    this.pending.delete(token);
    if (this.pending.size === 0) {
      this.cancelHandle();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.pending.clear();
    this.cancelHandle();
  }

  private cancelHandle(): void {
    if (this.rafId !== null) {
      this.clock?.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
  }

  private ensureScheduled(): void {
    if (this.disposed || this.pending.size === 0 || this.isScheduled()) return;
    if (this.clock) {
      this.rafId = this.clock.requestAnimationFrame((ts) => {
        this.rafId = null;
        this.flush(ts);
      });
      return;
    }
    const delayMs = Math.max(0, Math.min(16, Math.round(this.vsyncEmaMs - this.frameCostEmaMs)));
    this.timerId = setTimeout(() => {
      this.timerId = null;
      this.flush(typeof globalThis.performance?.now === "function" ? globalThis.performance.now() : Date.now());
    }, delayMs);
  }

  private flush(rafTimestamp?: number): void {
    if (this.disposed || this.pending.size === 0) return;

    if (typeof rafTimestamp === "number" && Number.isFinite(rafTimestamp)) {
      if (this.lastRafTimestamp !== null) {
        const dt = rafTimestamp - this.lastRafTimestamp;
        if (dt > 0 && dt <= WORKER_VSYNC_MAX_DT_MS) {
          this.vsyncEmaMs = this.vsyncEmaMs * (1 - WORKER_VSYNC_EMA_ALPHA) + dt * WORKER_VSYNC_EMA_ALPHA;
        }
      }
      this.lastRafTimestamp = rafTimestamp;
    }

    let throttlePassive = false;
    if (this.isPassiveThrottled()) {
      throttlePassive = this.passiveSkipNext;
      this.passiveSkipNext = !this.passiveSkipNext;
    } else {
      this.passiveSkipNext = false;
    }
    const now = this.clock ? this.clock.now() : (typeof globalThis.performance?.now === "function" ? globalThis.performance.now() : Date.now());

    const snapshot = [...this.pending.values()];
    snapshot.sort((a, b) => WORKER_PRIORITY_ORDER[a.priority] - WORKER_PRIORITY_ORDER[b.priority]);

    let executedCallbacks = 0;
    try {
      for (let i = 0; i < snapshot.length; i++) {
        const entry = snapshot[i]!;
        if (!this.pending.has(entry.token)) continue;
        if (entry.isPaused()) {
          this.pending.delete(entry.token);
          continue;
        }
        // Left pending: the next frame takes it.
        if (throttlePassive && entry.priority === "passive") continue;
        this.pending.delete(entry.token);
        executedCallbacks++;
        try {
          entry.callback();
        } catch (error) {
          // The panels share this loop; one that fails must not cost the others their frame (CE #859).
          entry.onError(error);
        }
      }
    } finally {
      if (executedCallbacks > 0) {
        const endNow = this.clock ? this.clock.now() : (typeof globalThis.performance?.now === "function" ? globalThis.performance.now() : Date.now());
        const frameMs = Math.max(0, endNow - now);
        this.lastFrameMs = frameMs;
        this.frameCostEmaMs = this.frameCostEmaMs === 0
          ? frameMs
          : this.frameCostEmaMs * (1 - WORKER_FRAME_COST_EMA_ALPHA) + frameMs * WORKER_FRAME_COST_EMA_ALPHA;
      }
      this.ensureScheduled();
    }
  }
}

export interface ChartWorkerPanelOptions {
  panelId: string;
  marketId: string;
  timeframe?: string;
  intervalMs?: number;
  priceStep?: number;
  pricePrecision?: number;
  backendPreference?: GpuBackendPreference;
  residentHeatmap?: boolean;
  residentHeatmapExplicit?: boolean;
  /** WebGL2 heatmap storage (CE #566); same meaning as `GpuSettings.heatmapStorage`. */
  heatmapStorage?: HeatmapStorageMode;
  /** Footprint cell deferral (CE #549), default `true`; same meaning as the main-thread mount option. */
  deferFootprintCells?: boolean;
  interactionQuality?: boolean | Partial<InteractionQualityPolicy>;
  initialGeneration?: number;
  createScratchCanvas?: () => CanvasTarget;
  getWebGl2Context?: (canvas: CanvasTarget) => WebGL2RenderingContext | null;
  fetchOrderbookHeatmap?: (req: OrderbookHeatmapRequest, signal?: AbortSignal) => Promise<OrderbookHeatmapResponse>;
  /** Optional central frame scheduler supplied by `ChartWorkerHostPool`. */
  frameScheduler?: ChartWorkerFrameScheduler;
  /** Optional callback invoked once after the panel completes disposal. */
  onDispose?: () => void;
}

export interface ChartWorkerDiagnostics {
  readonly renderMode: "worker";
  readonly panelId: string;
  readonly marketId: string;
  readonly requestedBackend: GpuBackendPreference;
  readonly activeBackend: GpuBackendKind | null;
  readonly chartType: BuiltInChartType;
  readonly tpoProfilePeriod: ChartViewConfig["tpoProfilePeriod"];
  readonly tpoBracketSize: ChartViewConfig["tpoBracketSize"];
  readonly tpoPriceView: TpoPriceView;
  readonly tpoOrderFlowProfile: ResolvedTpoOrderFlowProfileSettings;
  readonly candleStyle: CandlestickStyle;
  /** Bar type the series draws (CE #533): `"time"`, or `"tick:N"`, `"volume:V"`, `"range:R"`. */
  readonly barType: string;
  readonly tpoMarkers: Required<TpoMarkerSettings>;
  readonly tpoLayout: Required<TpoLayoutSettings>;
  /** Current bar spacing in CSS px. */
  readonly barSpacing: number;
  /** Saved per-view horizontal zoom (CE #531), the current view included. */
  readonly horizontalViews: ChartHorizontalViews;
  /** Number of session windows in use; `null` when the host passed none. */
  readonly sessionWindowCount: number | null;
  readonly scaleMode: "linear" | "log";
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly intervalMs: number;
  readonly priceStep: number;
  readonly pricePrecision: number;
  readonly barCount: number;
  readonly cellCount: number;
  readonly oldestBarTime: number | null;
  readonly visibleRange: [number, number];
  readonly indicatorCount: number;
  readonly frameCount: number;
  readonly paused: boolean;
  readonly disposed: boolean;
  readonly endpointStats: WorkerEndpointStats;
  readonly gpuDiagnostics: GpuDiagnosticsSnapshot;
  readonly heatmap: ReturnType<ChartHeatmapGpuCoordinator["getDiagnostics"]> | null;
  readonly heatmapRaster: ReturnType<OrderbookHeatmapOverlay["getRasterDiagnostics"]> | null;
  readonly telemetry?: ReturnType<typeof snapshotPerformanceTelemetry>;
  /** Per-resource memory estimates; present only for `getDiagnostics({ memory: true })`. */
  readonly memory?: ChartMemoryDiagnostics;
}

function toFootprintBar(bar: WorkerHistoryBar, intervalMs: number): FootprintBar {
  const safeInterval = intervalMs > 0 ? intervalMs : 60_000;
  const cells = new Map<number, FootprintCell>();
  let computedDelta = 0;
  if (bar.cells) {
    for (const [priceBin, buyVol, sellVol] of bar.cells) {
      cells.set(priceBin, { priceBin, buyVol, sellVol });
      computedDelta += buyVol - sellVol;
    }
  }
  return {
    startTime: bucketStart(bar.time, safeInterval),
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
    delta: bar.delta ?? computedDelta,
    count: bar.count ?? (cells.size > 0 ? cells.size : 1),
    cells,
    hasRef: true,
    completeness: "complete",
    sources: ["history"],
  };
}

function packedBufferToFootprintBars(buffer: ArrayBuffer, intervalMs: number): FootprintBar[] {
  const safeInterval = intervalMs > 0 ? intervalMs : 60_000;
  const view = new Float64Array(buffer);
  const count = Math.floor(view.length / PACKED_BAR_STRIDE);
  const bars: FootprintBar[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const base = i * PACKED_BAR_STRIDE;
    bars[i] = {
      startTime: bucketStart(view[base]!, safeInterval),
      open: view[base + 1]!,
      high: view[base + 2]!,
      low: view[base + 3]!,
      close: view[base + 4]!,
      volume: view[base + 5]!,
      delta: 0,
      count: 1,
      cells: new Map<number, FootprintCell>(),
      hasRef: true,
      completeness: "complete",
      sources: ["history"],
    };
  }
  return bars;
}

function packedSchema2ToFootprintBars(
  barsBuffer: ArrayBuffer,
  cellsBuffer: ArrayBuffer,
  intervalMs: number,
): FootprintBar[] {
  const safeInterval = intervalMs > 0 ? intervalMs : 60_000;
  const barsView = new Float64Array(barsBuffer);
  const barCount = Math.floor(barsView.length / HISTORY_PACKED_V2_BAR_STRIDE);
  const bars: FootprintBar[] = new Array(barCount);
  for (let i = 0; i < barCount; i++) {
    const base = i * HISTORY_PACKED_V2_BAR_STRIDE;
    bars[i] = {
      startTime: bucketStart(barsView[base]!, safeInterval),
      open: barsView[base + 1]!,
      high: barsView[base + 2]!,
      low: barsView[base + 3]!,
      close: barsView[base + 4]!,
      volume: barsView[base + 5]!,
      delta: barsView[base + 6]!,
      count: barsView[base + 7]!,
      cells: new Map<number, FootprintCell>(),
      hasRef: true,
      completeness: "complete",
      sources: ["history"],
    };
  }

  // cells stride-4: [barIndex, price, bidVolume (sellVol), askVolume (buyVol)], ordered by bar
  const cellsView = new Float64Array(cellsBuffer);
  const cellCount = Math.floor(cellsView.length / HISTORY_PACKED_V2_CELL_STRIDE);
  for (let c = 0; c < cellCount; c++) {
    const cBase = c * HISTORY_PACKED_V2_CELL_STRIDE;
    const barIndex = Math.trunc(cellsView[cBase]!);
    if (barIndex < 0 || barIndex >= barCount) continue;
    const priceBin = cellsView[cBase + 1]!;
    const bidVolume = cellsView[cBase + 2]!;
    const askVolume = cellsView[cBase + 3]!;
    bars[barIndex]!.cells.set(priceBin, {
      priceBin,
      buyVol: askVolume,
      sellVol: bidVolume,
    });
  }

  return bars;
}

type DecodedWorkerHeatmapBar = { t: number; cells: Array<[number, number, number]> };

function decodeWorkerHeatmapBars(
  rawBars: ReadonlyArray<HeatmapProtocolBar> | ArrayBuffer,
): DecodedWorkerHeatmapBar[];
function decodeWorkerHeatmapBars(
  rawBars: ReadonlyArray<HeatmapProtocolBar> | ArrayBuffer | undefined,
): DecodedWorkerHeatmapBar[] | undefined;
function decodeWorkerHeatmapBars(
  rawBars: ReadonlyArray<HeatmapProtocolBar> | ArrayBuffer | undefined,
): DecodedWorkerHeatmapBar[] | undefined {
  if (rawBars === undefined) return undefined;
  if (rawBars instanceof ArrayBuffer) {
    return decodeHeatmapBarsFromBuffer(rawBars);
  }
  const barCount = rawBars.length;
  const bars: DecodedWorkerHeatmapBar[] = new Array(barCount);
  for (let i = 0; i < barCount; i++) {
    const bar = rawBars[i]!;
    const srcCells = bar.cells;
    const cellCount = srcCells.length;
    const cells: Array<[number, number, number]> = new Array(cellCount);
    for (let c = 0; c < cellCount; c++) {
      const cell = srcCells[c]!;
      cells[c] = [cell[0], cell[1], cell[2]];
    }
    bars[i] = { t: bar.t, cells };
  }
  return bars;
}

function scheduleWorkerFrame(callback: () => void, targetDelayMs = 16): { cancel: () => void } {
  const raf = (globalThis as { requestAnimationFrame?: (cb: () => void) => number }).requestAnimationFrame;
  const caf = (globalThis as { cancelAnimationFrame?: (id: number) => void }).cancelAnimationFrame;
  if (typeof raf === "function") {
    const id = raf(callback);
    return {
      cancel: () => {
        caf?.(id);
      },
    };
  }
  const delayMs = Math.max(0, Math.min(16, Math.round(targetDelayMs)));
  const timerId = setTimeout(callback, delayMs);
  return {
    cancel: () => {
      clearTimeout(timerId);
    },
  };
}

export class ChartWorkerPanelRuntime {
  readonly panelId: string;
  readonly marketId: string;
  readonly endpoint: WorkerChartEndpoint;
  readonly view: View;
  readonly series: FootprintSeries;

  private requestedBackend: GpuBackendPreference;
  private fallbackBackendOverride: "webgl2" | "canvas2d" | null = null;
  private timeframe: string;
  private readonly createScratchCanvas?: () => CanvasTarget;
  private readonly getWebGl2Context?: (canvas: CanvasTarget) => WebGL2RenderingContext | null;
  private readonly onDisposeCallback?: () => void;
  private readonly frameScheduler?: ChartWorkerFrameScheduler;

  private annotationCanvas: CanvasTarget | null = null;
  private interactionCanvas: CanvasTarget | null = null;
  private annotationCtx: Canvas2dContext | null = null;
  private interactionCtx: Canvas2dContext | null = null;
  private gpuSurface: GpuSurface | null = null;
  private surfaceLostUnsubscribe: (() => void) | null = null;
  private renderer: FootprintRenderer | null = null;
  private overlay: Overlay | null = null;
  private indicatorManager: IndicatorManager | null = null;
  /** Indicator warm-up mode (CE #541), mirrored from the host. */
  private indicatorWarmup = false;
  /** Footprint cell deferral (CE #549); on by default. */
  private deferFootprintCellsEnabled = true;
  private lastFootprintDemandKey: string | null = null;
  private orderbookHeatmap: OrderbookHeatmapOverlay | null = null;
  /** Created with the memory module on first use (CE #574). */
  private memoryPeaks: ChartMemoryPeakTracker | null = null;
  private orderbookHeatmapPromise: Promise<OrderbookHeatmapOverlay | null> | null = null;
  /** Validated custom heatmap palette (CE #540), mirrored from the main thread. */
  private heatmapCustomPalette: HeatmapPaletteDefinition | null = null;
  /** Lower-timeframe bars by target bucket (CE #668), so a bucket split over chunks is rebuilt whole. */
  private readonly aggregatedHistoryBuckets = new Map<number, Map<number, FootprintBar>>();
  private aggregatedHistorySourceMs = 0;
  private readonly pendingHeatmapChunks: Array<{
    resolution?: HeatmapTier["name"];
    bucketStep?: number;
    from?: number;
    to?: number;
    bars: Array<{ t: number; cells: Array<[number, number, number]> }>;
  }> = [];
  private readonly pendingHeatmapTails: Array<{
    market?: string;
    timestamp?: number;
    bars?: Array<{ t: number; cells: Array<[number, number, number]> }>;
  }> = [];
  private readonly fetchOrderbookHeatmapOption: ChartWorkerPanelOptions["fetchOrderbookHeatmap"];
  private heatmapGpuCoordinator: ChartHeatmapGpuCoordinator | null = null;
  private offscreenCanvases?: Partial<Record<WorkerSurfaceRole, OffscreenCanvas>>;
  private surfaceSetupId = 0;
  private cachedGpuLayersChartType: BuiltInChartType | null = null;
  private cachedGpuLayers: Set<ReturnType<typeof resolveBuiltInLayerPreset>["gpu"][number]> | null = null;

  private chartType: BuiltInChartType = "footprint";
  private cellData: ChartViewConfig["clusterCellData"] = settings.clusterCellData;
  private tpoMode: ChartViewConfig["tpoMode"] = settings.tpoMode;
  private tpoProfilePeriod: ChartViewConfig["tpoProfilePeriod"] = settings.tpoProfilePeriod;
  private tpoBracketSize: ChartViewConfig["tpoBracketSize"] = settings.tpoBracketSize;
  private tpoPriceView: TpoPriceView = LEGACY_TPO_PRICE_VIEW;
  private tpoOrderFlowProfile: ResolvedTpoOrderFlowProfileSettings = resolveTpoOrderFlowProfileSettings(settings.tpoOrderFlowProfile);
  private candleStyle: CandlestickStyle = DEFAULT_CANDLESTICK_STYLE;
  /** The panel's saved bar type (CE #533); absent means time. */
  private barTypeSetting: string | undefined = undefined;
  private tpoMarkers: Required<TpoMarkerSettings> = resolveTpoMarkerSettings(undefined);
  private tpoLayout: Required<TpoLayoutSettings> = resolveTpoLayoutSettings(undefined);
  /** Candle-family and TPO bar spacing, kept apart like the main-thread runtime (CE #531). */
  private readonly horizontalViews = new HorizontalViewMemory();
  private sessionWindows: readonly SessionWindow[] | null = null;
  private scaleMode: "linear" | "log" = "linear";
  private orderbookHeatmapMode: OrderbookHeatmapMode = "off";
  private residentHeatmapEnabled: boolean = readGpuSettings().residentHeatmap;
  private residentHeatmapExplicit: boolean = readGpuSettings().residentHeatmapExplicit === true;
  private heatmapStorage: HeatmapStorageMode = normalizeHeatmapStorage(readGpuSettings().heatmapStorage);
  private candlesVisible: boolean = settings.candles;
  private heatVisible: boolean = settings.heat;
  private cellNumbersVisible: boolean = settings.cellNumbers;
  private pocVisible: boolean = settings.poc;
  private stackedImbalanceVisible: boolean = settings.stackedImbalance;
  private stackedImbalanceZonesVisible = false;
  private unfinishedAuctionVisible = false;
  private absorptionFramesVisible = false;
  private imbalanceRatio: ImbalanceRatio = resolveImbalanceRatio(settings.imbalanceRatio);
  private imbalanceMinShare: number = resolveImbalanceMinShare(settings.imbalanceMinShare);

  private width = 640;
  private height = 360;
  private dpr = 1;
  private frameCount = 0;
  private paused = false;
  private disposed = false;
  /** Tick, volume and range bar code (CE #533), loaded the first time this panel uses it. */
  private tradeBarModules: TradeBarModules | null = null;
  private tradeBarModulesLoading = false;
  /** Trade-bar history pages that came while that code loaded, applied in order once it has. */
  private queuedTradeBarPages: Array<{
    payload: Extract<HistoryWorkerMessage, { kind: "history:trade-bars" }>["payload"];
    envelope?: { generation: number; seq: number };
  }> = [];
  private pendingChanges: number = ChartChange.None;
  /** Surfaces dirty without data changes. */
  private pendingSurfaces: number = ChartSurfaceDirty.None;
  /** Order book profile (CE #537); its controller loads when the profile is first enabled (CE #574). */
  private bookProfile: BookProfileController | null = null;
  private bookProfileSettings: Partial<BookProfileSettings> = {};
  private bookProfileSnapshot: BookProfileSnapshot | null = null;
  private replayActive = false;
  private replayTime: number | null = null;
  private userZoomedOut = false;
  /** Higher-timeframe seeds waiting for their module (CE #574), applied in arrival order. */
  private readonly pendingHigherTimeframeSeeds: Array<{
    market: string;
    timeframe: HigherTimeframe;
    candles: ReadonlyArray<HigherTimeframeCandle>;
  }> = [];
  private readonly retainedHigherTimeframeTimeframes = new Set<HigherTimeframe>();
  private scheduledFrame: { cancel: () => void } | null = null;
  private flushingInputs = false;
  /** The frame being drawn is read back by `handleCapture`. */
  private renderingCapture = false;
  /** What the frame being drawn took from the pending changes, for one more try if it fails. */
  private frameUnderWay: { changes: number; surfaces: number } | null = null;
  /** Scheduled frames that failed since the last one that did not. */
  private failedFrames = 0;
  private initPromise: Promise<void> = Promise.resolve();
  /** Async tails of state updates (overlay load, surface swap), run one at a time in arrival order. */
  private stateUpdateTail: Promise<void> = Promise.resolve();
  private lastRenderDurationMs = 0;
  private lastAutoFitSnapshot: LiveAutoFitSnapshot | null = null;
  private lastAutoFitTailTime: number | null = null;
  private lastAutoFitSeriesLength = 0;
  private lastAutoFitNonTailRevision = -1;
  private lastAutoFitCache: {
    from: number;
    to: number;
    seriesRevision: number;
    areaHeight: number;
    priceScaleMode: string;
    priceTop: number;
    pricePerPx: number;
  } | null = null;
  private hasInitialFit = false;
  private expectedNextTickSeq: number | null = null;
  private dragging = false;
  private lastPointerX = 0;
  private interactionQualityController: InteractionQualityController | null = null;
  private interactionQualityUnsubscribe: (() => void) | null = null;
  private lastMotionAt: number | null = null;
  private lastWheelAt: number | null = null;
  private wheelIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly crosshair: Crosshair = { x: 0, y: 0, visible: false };
  private readonly scratchLiveTrade: {
    time: number;
    price: number;
    qty: number;
    isBuy: boolean;
    id: string | undefined;
    tradeCount: number | undefined;
    liquidation: boolean;
    market: string;
    source: "live";
  } = {
    time: 0,
    price: 0,
    qty: 0,
    isBuy: true,
    id: undefined,
    tradeCount: undefined,
    liquidation: false,
    market: "",
    source: "live",
  };
  private readonly singleTickTrade: AggTrade[] = [];
  private reportedTradeBarGap: TradeBarGap | null = null;

  constructor(options: ChartWorkerPanelOptions) {
    this.panelId = options.panelId;
    this.marketId = options.marketId;
    const resolvedSpec = options.timeframe !== undefined ? resolveTimeframeSpec(options.timeframe) : null;
    const resolvedIntervalMs = options.intervalMs ?? resolvedSpec?.ms ?? 60_000;
    this.timeframe = options.timeframe ?? timeframeLabelForInterval(resolvedIntervalMs);
    this.requestedBackend = options.backendPreference ?? "auto";
    this.createScratchCanvas = options.createScratchCanvas;
    this.getWebGl2Context = options.getWebGl2Context;
    this.frameScheduler = options.frameScheduler;
    this.onDisposeCallback = options.onDispose;

    ensureWorkerHeatmapSettingsSource();

    this.view = new View();
    this.series = new FootprintSeries({
      intervalMs: resolvedIntervalMs,
      priceStep: options.priceStep ?? 1,
      pricePrecision: options.pricePrecision ?? 2,
      referenceMarket: options.marketId,
    });

    this.indicatorManager = new IndicatorManager({
      initial: [],
      onChange: () => {
        // Authoritative indicator state is pushed from main thread via main:state-update.
      },
      onLayoutChange: () => {
        if (this.disposed) return;
        this.updateViewLayout();
        this.invalidateAutoFitCache();
        this.invalidate(ChartChange.Layout | ChartChange.Viewport);
      },
      onInvalidate: (changes) => {
        if (!this.disposed) this.invalidate(changes ?? ChartChange.All);
      },
      getChartContext: () => ({
        market: this.marketId,
        timeframe: this.timeframe,
        intervalMs: this.series.config.intervalMs,
        ...(this.indicatorWarmup ? { indicatorWarmup: true } : {}),
        ...(this.sessionWindows ? { sessionWindows: this.sessionWindows } : {}),
        ...(this.series.tradeBarType ? { barType: formatBarType(this.series.tradeBarType) } : {}),
      }),
      queuePriceLabel: (price, text, color, priority) => {
        this.overlay?.queuePriceAxisLabel(price, text, color, priority);
      },
    });

    this.fetchOrderbookHeatmapOption = options.fetchOrderbookHeatmap;

    if (options.residentHeatmap !== undefined) {
      this.residentHeatmapEnabled = options.residentHeatmap;
    }
    if (options.residentHeatmapExplicit !== undefined) {
      this.residentHeatmapExplicit = options.residentHeatmapExplicit === true;
    }
    if (options.heatmapStorage !== undefined) {
      this.heatmapStorage = normalizeHeatmapStorage(options.heatmapStorage);
    }
    if (options.deferFootprintCells !== undefined) {
      this.deferFootprintCellsEnabled = options.deferFootprintCells !== false;
    }
    if (options.interactionQuality !== undefined) {
      this.setInteractionQuality(options.interactionQuality);
    }

    const self = this;
    this.heatmapGpuCoordinator = new ChartHeatmapGpuCoordinator({
      get backendKind() { return self.gpuSurface?.kind ?? "canvas2d"; },
      get orderbookHeatmap() { return self.drawnOrderbookHeatmap; },
      get renderCoordinator() {
        return {
          getAnnotationLayerOrder: () => resolveBuiltInLayerPreset(self.chartType).annotation,
        };
      },
      get renderer() { return self.renderer!; },
      invalidateSession: () => {
        if (!this.disposed) this.invalidate(ChartChange.All);
      },
      isCapturePending: () => this.renderingCapture,
    });
    this.heatmapGpuCoordinator.setHeatmapStorage(this.heatmapStorage);
    this.heatmapGpuCoordinator.setResidentHeatmapEnabled(this.residentHeatmapEnabled, this.residentHeatmapExplicit);

    this.endpoint = new WorkerChartEndpoint({
      panelId: options.panelId,
      marketId: options.marketId,
      initialGeneration: options.initialGeneration,
      handlers: {
        onInit: (payload) => {
          this.initPromise = this.handleInit(payload);
          this.reportRejection("main:init", this.initPromise);
        },
        onResize: (payload) => {
          this.handleResize(payload.width, payload.height, payload.dpr);
        },
        onInput: (event) => {
          this.handleInputEvent(event);
        },
        onInputQueued: () => {
          this.scheduleInputFlushFrame();
        },
        onStateUpdate: (payload) => {
          this.reportRejection("main:state-update", this.handleStateUpdate(payload));
        },
        onTick: (payload) => {
          this.handleTick(payload);
        },
        onTicks: (payload) => {
          this.handleTicks(payload);
        },
        onBar: (payload) => {
          this.handleBar(payload);
        },
        onHeatmapTail: (payload) => {
          this.handleHeatmapTail(payload);
        },
        onHistoryChunk: (payload, envelope) => {
          this.answerHistory("history:chunk", envelope, () => this.handleHistoryChunk(payload, envelope));
        },
        onHeatmapChunk: (payload) => {
          this.handleHeatmapChunk(payload);
        },
        onTradeBarsHistory: (payload, envelope) => {
          this.answerHistory("history:trade-bars", envelope, () => this.handleTradeBarsHistory(payload, envelope));
        },
        onHitTest: (payload) => this.handleHitTest(payload.x, payload.y),
        onTooltip: (payload) => this.handleTooltip(payload.x, payload.y),
        onMemoryDiagnostics: (payload) => this.requestMemoryDiagnostics(payload),
        onCapture: (payload) => this.handleCapture(payload),
        onLifecycle: (payload) => {
          this.handleLifecycle(payload);
        },
      },
    });
  }

  attachPorts(ports: {
    mainPort: MessagePortLike;
    ingressPort?: MessagePortLike;
    historyPort?: MessagePortLike;
  }): void {
    this.endpoint.attachPorts(ports);
  }

  /** A handler that finishes later fails later, past the endpoint's own guard (CE #854). */
  private reportRejection(kind: string, work: Promise<void>): void {
    work.catch((error: unknown) => this.endpoint.reportError("WORKER_HANDLER_FAILED", kind, error));
  }

  /** A history message that fails is answered all the same: the sender waits for it before it sends more. */
  private answerHistory(kind: string, envelope: { generation: number; seq: number } | undefined, apply: () => void): void {
    try {
      apply();
    } catch (error) {
      this.endpoint.reportError("WORKER_HANDLER_FAILED", kind, error);
      if (envelope) this.endpoint.sendHistoryAck(envelope.seq, envelope.generation);
    }
  }

  async waitUntilReady(): Promise<void> {
    await this.initPromise;
  }

  renderNow(fromScheduledFrame = false): boolean {
    if (this.disposed || this.paused || !this.gpuSurface || !this.renderer) {
      return false;
    }

    const frameStartedAt = performance.now();
    this.flushingInputs = true;
    try {
      this.endpoint.flushInputs();
    } finally {
      this.flushingInputs = false;
    }

    if (
      fromScheduledFrame
      && this.pendingChanges === ChartChange.None
      && this.pendingSurfaces === ChartSurfaceDirty.None
    ) {
      return false;
    }

    if (!fromScheduledFrame && this.scheduledFrame) {
      this.scheduledFrame.cancel();
      this.scheduledFrame = null;
    }

    const surfaceOnly = this.pendingChanges === ChartChange.None && this.pendingSurfaces !== ChartSurfaceDirty.None;
    const changes = surfaceOnly
      ? ChartChange.None
      : this.pendingChanges === ChartChange.None ? ChartChange.All : this.pendingChanges;
    const pendingSurfaces = this.pendingSurfaces;
    this.frameUnderWay = { changes: this.pendingChanges, surfaces: pendingSurfaces };
    this.pendingChanges = ChartChange.None;
    this.pendingSurfaces = ChartSurfaceDirty.None;

    const preset = resolveBuiltInLayerPreset(this.chartType);
    let dirty = surfaceDirtyForChanges(changes, {
      annotation: true,
      interaction: this.overlay?.hasTailDependentInteractionContent(
        this.view,
        this.series,
        this.crosshair,
        this.renderer.visibleRange(this.view, this.series.length),
        preset.interaction,
      ) ?? false,
    });
    if (
      (changes & ChartChange.Interaction)
      && (
        (this.indicatorManager?.requiresAnnotationInteractionRedraw() ?? false)
        || (this.overlay?.hasInteractionDependentHudContent(this.crosshair) ?? false)
      )
    ) {
      dirty |= ChartSurfaceDirty.Annotation;
    }
    dirty |= pendingSurfaces;

    if (dirty & ChartSurfaceDirty.GpuScene) {
      this.heatmapGpuCoordinator?.beginFrameAttempt();
      let heatmapFrame: HeatmapGpuCellFrame | null = null;
      const gpuStartedAt = performance.now();
      try {
        heatmapFrame = this.heatmapGpuCoordinator?.prepareHeatmapGpuCells(this.view, this.series) ?? null;
        const isOrderbookHeatmapActive =
          this.drawnOrderbookHeatmap !== null
          && isOrderbookHeatmapMarket(this.marketId)
          && this.orderbookHeatmapMode !== "off";
        this.renderer.setAllowNativeFootprintText(!isOrderbookHeatmapActive);
        if (this.cachedGpuLayersChartType !== this.chartType || !this.cachedGpuLayers) {
          this.cachedGpuLayersChartType = this.chartType;
          this.cachedGpuLayers = new Set(preset.gpu);
        }
        this.gpuSurface.beginNativeComposite?.();
        try {
          this.renderer.renderLayers(this.view, this.series, this.cachedGpuLayers);
          this.heatmapGpuCoordinator?.renderHeatmapGpuCells(heatmapFrame, this.view, this.series);
        } finally {
          this.gpuSurface.flushNativeComposite?.();
        }
      } catch (error) {
        heatmapFrame?.preparedLease?.release();
        heatmapFrame = null;
        throw error;
      }
      recordPerformanceDuration("chart.surface.gpu.draw.ms", performance.now() - gpuStartedAt);
    }

    if (this.overlay && (dirty & (ChartSurfaceDirty.Annotation | ChartSurfaceDirty.Interaction))) {
      const range = this.renderer.visibleRange(this.view, this.series.length);
      if (dirty & ChartSurfaceDirty.Annotation) {
        const annotationStartedAt = performance.now();
        this.overlay.renderAnnotations(
          this.view,
          this.series,
          this.crosshair,
          range,
          preset.annotation,
          changes as ChartChange,
        );
        recordPerformanceDuration("chart.surface.annotation.draw.ms", performance.now() - annotationStartedAt);
      }
      if (dirty & ChartSurfaceDirty.Interaction) {
        const interactionStartedAt = performance.now();
        this.overlay.renderInteraction(
          this.view,
          this.series,
          this.crosshair,
          range,
          preset.interaction,
        );
        if (this.interactionCtx && this.indicatorManager) {
          this.indicatorManager.renderPaneInteractions(
            this.interactionCtx,
            this.view,
            this.series,
            range,
            this.crosshair,
          );
        }
        recordPerformanceDuration("chart.surface.interaction.draw.ms", performance.now() - interactionStartedAt);
      }
    }

    const renderMs = performance.now() - frameStartedAt;
    this.lastRenderDurationMs = renderMs;
    recordPerformanceDuration("chart.frame.render.ms", renderMs);
    incrementPerformanceCounter("chart.raf.frames");
    if (dirty & ChartSurfaceDirty.GpuScene) {
      this.heatmapGpuCoordinator?.observeRenderedFrame({
        renderMs,
        rafLatencyMs: null,
        visible: true,
      });
    }

    this.frameCount++;
    return true;
  }

  /**
   * Per-resource memory estimates from counters, with peaks across calls. Computed only here.
   * Undefined until the memory module has loaded (CE #574); the first call starts the load.
   */
  getMemoryDiagnostics(): ChartMemoryDiagnostics | undefined {
    const module = requestOptionalModule("memory-diagnostics", () => {});
    return module ? this.memoryDiagnosticsWith(module) : undefined;
  }

  /** Memory estimates and peaks, loading the memory module first if needed (CE #574). */
  async requestMemoryDiagnostics(options?: { resetPeaks?: boolean }): Promise<ChartMemoryDiagnostics> {
    const memory = this.memoryDiagnosticsWith(await loadOptionalModule("memory-diagnostics"));
    if (options?.resetPeaks === true) this.resetMemoryPeaks();
    return memory;
  }

  private memoryDiagnosticsWith(module: OptionalModule<"memory-diagnostics">): ChartMemoryDiagnostics {
    this.memoryPeaks ??= new module.ChartMemoryPeakTracker();
    const footprint = module.countFootprintSeries(this.series);
    const heatmap = this.orderbookHeatmap;
    const heatmapBudget = heatmap?.getMemoryBudgetTelemetry() ?? null;
    return this.memoryPeaks.observe(module.estimateChartMemory({
      footprintBars: footprint.bars,
      footprintCells: footprint.cells,
      heatmap: heatmapBudget
        ? { bars: heatmapBudget.storedBars, cells: heatmapBudget.storedCells, estimatedBytes: heatmapBudget.estimatedBytes }
        : null,
      heatmapRasterBytes: heatmap ? heatmap.getRasterCacheBytes() : null,
      heatmapGpuBytes: heatmap ? this.heatmapGpuCoordinator?.getGpuReservedBytes() ?? 0 : null,
      indicators: this.indicatorManager?.getCacheStats() ?? { entries: 0, samples: 0 },
      // The worker runtime keeps no drawing store; drawings stay on the main thread.
      drawings: null,
    }));
  }

  /** Forget the memory peaks reported by `getMemoryDiagnostics()`. */
  resetMemoryPeaks(): void {
    this.memoryPeaks?.reset();
  }

  getDiagnostics(options?: { memory?: boolean }): ChartWorkerDiagnostics {
    let cellCount = 0;
    for (let i = 0; i < this.series.length; i++) {
      cellCount += this.series.at(i)?.cells.size ?? 0;
    }
    const visibleRange: [number, number] = this.renderer
      ? this.renderer.visibleRange(this.view, this.series.length)
      : [0, 0];
    const indicatorCount = this.indicatorManager?.peekInstances().length ?? 0;
    const telemetry = isPerformanceTelemetryEnabled() ? snapshotPerformanceTelemetry() : undefined;
    return {
      renderMode: "worker",
      panelId: this.panelId,
      marketId: this.marketId,
      requestedBackend: this.requestedBackend,
      activeBackend: this.gpuSurface?.kind ?? null,
      chartType: this.chartType,
      tpoProfilePeriod: this.tpoProfilePeriod,
      tpoBracketSize: this.tpoBracketSize,
      tpoPriceView: this.tpoPriceView,
      tpoOrderFlowProfile: { ...this.tpoOrderFlowProfile },
      candleStyle: this.candleStyle,
      barType: this.series.tradeBarType ? formatBarType(this.series.tradeBarType) : "time",
      tpoMarkers: { ...this.tpoMarkers },
      tpoLayout: { ...this.tpoLayout },
      barSpacing: this.view.colWidth,
      horizontalViews: this.currentHorizontalViews(),
      sessionWindowCount: this.sessionWindows?.length ?? null,
      scaleMode: this.scaleMode,
      width: this.width,
      height: this.height,
      dpr: this.dpr,
      intervalMs: this.series.config.intervalMs,
      priceStep: this.series.config.priceStep,
      pricePrecision: this.series.config.pricePrecision ?? 2,
      barCount: this.series.length,
      cellCount,
      oldestBarTime: this.series.length > 0 ? this.series.at(0)?.startTime ?? null : null,
      visibleRange,
      indicatorCount,
      frameCount: this.frameCount,
      paused: this.paused,
      disposed: this.disposed,
      endpointStats: this.endpoint.getStats(),
      gpuDiagnostics: getGpuDiagnostics(),
      heatmap: this.heatmapGpuCoordinator?.getDiagnostics() ?? null,
      heatmapRaster: this.orderbookHeatmap?.getRasterDiagnostics() ?? null,
      ...(telemetry !== undefined ? { telemetry } : {}),
      ...(options?.memory === true ? { memory: this.getMemoryDiagnostics() } : {}),
    };
  }

  setInteractionQuality(option: boolean | Partial<InteractionQualityPolicy>): void {
    if (this.disposed) return;
    const enabled = option === true || (typeof option === "object" && option !== null && option.enabled === true);
    if (!enabled) {
      this.clearWheelIdleTimer();
      this.interactionQualityUnsubscribe?.();
      this.interactionQualityUnsubscribe = null;
      this.overlay?.setInteractionQualityController(null);
      this.interactionQualityController?.dispose();
      this.interactionQualityController = null;
      return;
    }
    const policyPatch: Partial<InteractionQualityPolicy> =
      option === true ? { enabled: true } : { ...option, enabled: true };
    if (!this.interactionQualityController) {
      const controller = new InteractionQualityController({ policy: policyPatch });
      this.interactionQualityController = controller;
      this.interactionQualityUnsubscribe = controller.onSettle(() => {
        if (!this.disposed && !this.paused && this.interactionQualityController === controller) {
          this.invalidate(ChartChange.Style);
        }
      });
      this.overlay?.setInteractionQualityController(controller);
    } else {
      this.interactionQualityController.setPolicy(policyPatch);
    }
  }

  getInteractionQualityController(): InteractionQualityController | null {
    return this.interactionQualityController;
  }

  private clearWheelIdleTimer(): void {
    if (this.wheelIdleTimer !== null) {
      clearTimeout(this.wheelIdleTimer);
      this.wheelIdleTimer = null;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearWheelIdleTimer();
    this.interactionQualityUnsubscribe?.();
    this.interactionQualityUnsubscribe = null;
    this.overlay?.setInteractionQualityController(null);
    this.interactionQualityController?.dispose();
    this.interactionQualityController = null;
    this.scheduledFrame?.cancel();
    this.scheduledFrame = null;
    const heatmapKey = `${this.panelId}:${this.marketId}`;
    workerHeatmapPanelModes.delete(heatmapKey);
    workerHeatmapPanelSettings.delete(heatmapKey);
    this.indicatorManager?.dispose();
    this.indicatorManager = null;
    this.heatmapGpuCoordinator?.dispose();
    this.heatmapGpuCoordinator = null;
    this.pendingHeatmapChunks.length = 0;
    this.pendingHeatmapTails.length = 0;
    this.aggregatedHistoryBuckets.clear();
    this.series.clear();
    this.orderbookHeatmap?.dispose();
    this.orderbookHeatmap = null;
    this.bookProfile?.dispose();
    this.bookProfile = null;
    this.bookProfileSnapshot = null;
    this.pendingHigherTimeframeSeeds.length = 0;
    this.retainedHigherTimeframeTimeframes.clear();
    loadedOptionalModule("higher-timeframe-ohlc")?.releaseHigherTimeframeCandles(this, { pruneUnpinned: true });
    this.overlay?.dispose();
    this.overlay = null;
    this.renderer?.dispose();
    this.renderer = null;
    this.surfaceLostUnsubscribe?.();
    this.surfaceLostUnsubscribe = null;
    this.gpuSurface?.dispose();
    this.gpuSurface = null;
    this.annotationCanvas = null;
    this.interactionCanvas = null;
    this.annotationCtx = null;
    this.interactionCtx = null;
    this.offscreenCanvases = undefined;
    this.endpoint.dispose();
    this.onDisposeCallback?.();
  }

  private chartViewConfig(): ChartViewConfig {
    return {
      chartType: this.chartType,
      tpoMode: this.tpoMode,
      tpoProfilePeriod: this.tpoProfilePeriod,
      tpoBracketSize: this.tpoBracketSize,
      tpoPriceView: this.tpoPriceView,
      tpoOrderFlowProfile: this.tpoOrderFlowProfile,
      candleStyle: this.candleStyle,
      tpoMarkers: this.tpoMarkers,
      tpoLayout: this.tpoLayout,
      ...(this.sessionWindows ? { sessionWindows: this.sessionWindows } : {}),
      clusterCellData: this.cellData,
      profileCellData: this.cellData,
      candles: this.candlesVisible,
      heat: this.heatVisible,
      cellNumbers: this.cellNumbersVisible,
      poc: this.pocVisible,
      stackedImbalance: this.stackedImbalanceVisible,
      ...(this.stackedImbalanceZonesVisible ? { stackedImbalanceZones: true } : {}),
      ...(this.unfinishedAuctionVisible ? { unfinishedAuction: true } : {}),
      ...(this.absorptionFramesVisible ? { absorptionFrames: true } : {}),
      imbalanceRatio: this.imbalanceRatio,
      imbalanceMinShare: this.imbalanceMinShare,
    };
  }

  private applyChartConfig(): void {
    this.invalidateAutoFitCache();
    const cfg = this.chartViewConfig();
    this.renderer?.setChartConfig(cfg);
    this.overlay?.setChartConfig(cfg);
    // Heikin Ashi (CE #534) loads on first use (CE #574), as on the main thread.
    if (usesHeikinAshiCandles(cfg)) {
      requestOptionalModule("heikin-ashi", () => {
        if (!this.disposed) this.invalidate(ChartChange.Style);
      });
    }
  }

  private async handleInit(payload: WorkerChartInit): Promise<void> {
    if (this.disposed) return;
    this.fallbackBackendOverride = null;
    if (payload.backendPreference) {
      this.requestedBackend = payload.backendPreference;
    }
    if (payload.interactionQuality !== undefined) {
      this.setInteractionQuality(payload.interactionQuality);
    }
    this.offscreenCanvases = payload.offscreenCanvases;

    await this.setupSurfaces(
      payload.viewport.width,
      payload.viewport.height,
      payload.viewport.dpr,
      payload.offscreenCanvases,
    );

    if (this.series.length > 0 && !this.hasInitialFit) {
      this.fitViewToSeries();
    }
    this.invalidate(ChartChange.All);
    this.reportFootprintCellDemand();
  }

  /**
   * The worker's cell readers (CE #549), from the same rule as `ChartRuntime.getFootprintCellConsumers`.
   * The worker has no drawings, replay or analysis snapshot of its own; the host that loads its
   * history adds those.
   */
  getFootprintCellConsumers(): FootprintCellConsumer[] {
    const colWidth = this.view.colWidth;
    const footprintCellsVisible = this.userZoomedOut && Number.isFinite(colWidth) && colWidth > 0
      ? chartLodForSpacing(colWidth) === "footprint"
      : undefined;
    return footprintCellConsumers({
      chartType: this.chartType,
      tpoOrderFlowProfile: this.chartType === "tpo" ? this.tpoOrderFlowProfile : null,
      indicators: this.indicatorManager?.peekInstances() ?? [],
      indicatorReadsCells: indicatorReadsFootprintCells,
      footprintCellsVisible,
    });
  }

  needsFootprintCells(): boolean {
    return this.getFootprintCellConsumers().length > 0;
  }

  getDeferFootprintCells(): boolean { return this.deferFootprintCellsEnabled; }

  /** Tells the host whether this panel reads cells, once per change (CE #549). */
  private reportFootprintCellDemand(): void {
    if (this.disposed) return;
    const consumers = this.getFootprintCellConsumers();
    const deferCells = this.deferFootprintCellsEnabled && consumers.length === 0;
    const key = `${deferCells}:${consumers.join(",")}`;
    if (key === this.lastFootprintDemandKey) return;
    this.lastFootprintDemandKey = key;
    this.endpoint.emitDiagnostic({ type: "footprint-cell-demand", needed: consumers.length > 0, consumers, deferCells });
  }

  private async setupSurfaces(
    width: number,
    height: number,
    dpr: number,
    offscreenCanvases?: Partial<Record<WorkerSurfaceRole, OffscreenCanvas>>,
  ): Promise<void> {
    const safeW = Math.max(1, Math.floor(width) || 1);
    const safeH = Math.max(1, Math.floor(height) || 1);
    const safeDpr = dpr > 0 && Number.isFinite(dpr) ? dpr : 1;
    const bitmapW = Math.max(1, Math.round(safeW * safeDpr));
    const bitmapH = Math.max(1, Math.round(safeH * safeDpr));

    this.width = safeW;
    this.height = safeH;
    this.dpr = safeDpr;
    this.updateViewLayout();
    this.invalidateAutoFitCache();

    const makeCanvas = (role: WorkerSurfaceRole): CanvasTarget => {
      const provided = offscreenCanvases?.[role];
      if (provided) {
        provided.width = bitmapW;
        provided.height = bitmapH;
        return provided;
      }
      if (typeof OffscreenCanvas === "function") {
        return new OffscreenCanvas(bitmapW, bitmapH);
      }
      if (this.createScratchCanvas) {
        const created = this.createScratchCanvas();
        created.width = bitmapW;
        created.height = bitmapH;
        return created;
      }
      throw new Error(`ChartWorkerPanelRuntime: no canvas available for role "${role}"`);
    };

    const setupId = ++this.surfaceSetupId;
    const nextGpuCanvas = makeCanvas("gpu-scene");
    const nextAnnotationCanvas = makeCanvas("annotation");
    const nextInteractionCanvas = makeCanvas("interaction");

    const effectiveBackend = this.fallbackBackendOverride ?? this.requestedBackend;
    const webGpuLatchedBefore = isWebGpuSessionFallbackLatched();
    let nextSurface: GpuSurface;
    try {
      nextSurface = await createGpuSurfaceAsync(
        nextGpuCanvas,
        effectiveBackend,
        undefined,
        this.getWebGl2Context,
        { createCanvas: this.createScratchCanvas },
      );
    } catch (err) {
      if (offscreenCanvases?.["gpu-scene"] && !this.disposed && setupId === this.surfaceSetupId) {
        const webGpuJustLatched =
          effectiveBackend === "auto"
          && !webGpuLatchedBefore
          && isWebGpuSessionFallbackLatched();
        let nextFallback: "webgl2" | "canvas2d" | null = null;
        if (effectiveBackend === "webgpu" || webGpuJustLatched) {
          nextFallback = "webgl2";
        } else if (effectiveBackend === "webgl2" || effectiveBackend === "auto") {
          nextFallback = "canvas2d";
        }
        if (nextFallback !== null) {
          this.fallbackBackendOverride = nextFallback;
          this.endpoint.emitDiagnostic({
            type: "surface-lost",
            reason: "context-locked-fallback",
            backend: this.gpuSurface?.kind ?? (effectiveBackend === "webgpu" || webGpuJustLatched ? "webgpu" : "webgl2"),
            roles: ORDERED_SURFACE_ROLES,
          });
          return;
        }
      }
      throw err;
    }

    if (this.disposed || setupId !== this.surfaceSetupId) {
      nextSurface.dispose();
      return;
    }

    nextSurface.resize(bitmapW, bitmapH, safeDpr);

    this.surfaceLostUnsubscribe?.();
    this.surfaceLostUnsubscribe = null;
    this.gpuSurface?.dispose();
    this.annotationCanvas = nextAnnotationCanvas;
    this.interactionCanvas = nextInteractionCanvas;
    this.gpuSurface = nextSurface;
    this.surfaceLostUnsubscribe = nextSurface.onLost((reason) => {
      if (this.disposed || this.gpuSurface !== nextSurface) return;
      this.scheduledFrame?.cancel();
      this.scheduledFrame = null;
      this.endpoint.emitDiagnostic({
        type: "surface-lost",
        reason,
        backend: nextSurface.kind,
        roles: ORDERED_SURFACE_ROLES,
      });
    });

    if (!this.renderer) {
      this.renderer = new FootprintRenderer(nextSurface);
    } else {
      this.renderer.setSurface(nextSurface);
    }

    const resolvedGl = nextSurface.kind === "webgl2"
      ? (
        this.getWebGl2Context?.(nextGpuCanvas)
        ?? (nextSurface as { getGlContext?: () => WebGL2RenderingContext | null }).getGlContext?.()
        ?? null
      )
      : null;
    this.heatmapGpuCoordinator?.setGl(resolvedGl);
    this.heatmapGpuCoordinator?.setSurface(nextSurface);
    this.heatmapGpuCoordinator?.setResidentHeatmapEnabled(this.residentHeatmapEnabled, this.residentHeatmapExplicit);

    const annotationCtx = nextAnnotationCanvas.getContext?.("2d") as Canvas2dContext | null;
    const interactionCtx = nextInteractionCanvas.getContext?.("2d") as Canvas2dContext | null;
    this.annotationCtx = annotationCtx;
    this.interactionCtx = interactionCtx;

    if (annotationCtx) {
      annotationCtx.setTransform?.(safeDpr, 0, 0, safeDpr, 0, 0);
      interactionCtx?.setTransform?.(safeDpr, 0, 0, safeDpr, 0, 0);
      if (!this.overlay) {
        this.overlay = new Overlay(
          annotationCtx,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          () => this.indicatorManager?.getPaneRendersWithInteraction() ?? [],
          () => this.indicatorManager?.getPriceOverlayRenders() ?? [],
          undefined,
          undefined,
          drawIndicatorPaneBackground,
          () => this.indicatorManager?.isIndicatorPaneMaximized() ?? false,
          interactionCtx ?? undefined,
          undefined,
          (ctx, activeView, activeSeries, range) => {
            if (this.heatmapGpuCoordinator?.heatmapGpuSuppressedAnnotation(activeView, activeSeries, range)) {
              incrementPerformanceCounter("chart.gpu.heatmap.annotation.suppressed");
              this.orderbookHeatmap?.releaseRasterCache();
              return false;
            }
            const heatmap = this.drawnOrderbookHeatmap;
            if (!heatmap) return false;
            incrementPerformanceCounter("chart.cpu.heatmap.annotation.fallback");
            heatmap.draw(ctx, activeView, activeSeries, range);
            return this.chartType !== "tpo" || (
              isOrderbookHeatmapMarket(this.marketId)
              && this.orderbookHeatmapMode !== "off"
            );
          },
          (ctx, activeView, activeSeries, activeCrosshair) => {
            this.drawnOrderbookHeatmap?.drawHover(ctx, activeView, activeSeries, activeCrosshair);
          },
        );
      } else {
        this.overlay.updateContext(annotationCtx);
        if (interactionCtx) {
          this.overlay.updateInteractionContext(interactionCtx);
        }
      }
      this.overlay.setInteractionQualityController(this.interactionQualityController);
      this.overlay.setBookProfileLayer(this.bookProfile);
      // TPO markers (CE #535) load on demand; repaint once their painter arrives.
      this.overlay.setAsyncPaintReadyListener(() => {
        if (!this.disposed) this.invalidate(ChartChange.Style);
      });
      // #546: footprint text strips only on the WebGL2 backend (main thread does the same).
      this.overlay.setFootprintTextStripCacheEnabled(nextSurface.kind === "webgl2");
    }

    this.applyChartConfig();
  }

  /** Resolves once the async tails of every state update received so far have finished. */
  private async drainPendingStateUpdates(): Promise<void> {
    let tail: Promise<void>;
    do {
      tail = this.stateUpdateTail;
      await tail;
    } while (tail !== this.stateUpdateTail);
  }

  /**
   * Applies the patch at once, so ticks and history that follow it in the same flush see its
   * interval and settings. Only the async work it needs is queued behind that of earlier
   * patches (CE #675), so two surface swaps never overlap.
   */
  private async handleStateUpdate(patch: WorkerChartStatePatch): Promise<void> {
    if (this.disposed) return;
    if (patch.timeframe !== undefined || patch.intervalMs !== undefined) {
      const nextSpec = patch.timeframe !== undefined
        ? resolveTimeframeSpec(patch.timeframe)
        : patch.intervalMs !== undefined
          ? resolveTimeframeSpec(patch.intervalMs)
          : null;
      const nextIntervalMs = patch.intervalMs ?? nextSpec?.ms;
      if (patch.timeframe !== undefined) {
        this.timeframe = nextSpec?.label ?? patch.timeframe;
      } else if (nextIntervalMs !== undefined) {
        this.timeframe = timeframeLabelForInterval(nextIntervalMs);
      }
      if (nextIntervalMs !== undefined && nextIntervalMs > 0 && nextIntervalMs !== this.series.config.intervalMs) {
        this.series.setInterval(nextIntervalMs);
        this.aggregatedHistoryBuckets.clear();
        this.invalidateAutoFitCache();
        this.hasInitialFit = false;
      }
    }
    if (patch.horizontalViews !== undefined) {
      this.horizontalViews.load(patch.horizontalViews);
    }
    let viewModeSwitch: { from: HorizontalViewMode; to: HorizontalViewMode } | null = null;
    if (patch.chartType !== undefined) {
      const from = horizontalViewModeOf(this.chartType);
      const to = horizontalViewModeOf(patch.chartType);
      if (from !== to) viewModeSwitch = { from, to };
      this.chartType = patch.chartType;
    }
    if (patch.cellData !== undefined) {
      this.cellData = patch.cellData;
    }
    if (patch.tpoMode !== undefined) {
      this.tpoMode = patch.tpoMode;
    }
    if (patch.tpoProfilePeriod !== undefined) {
      this.tpoProfilePeriod = patch.tpoProfilePeriod;
    }
    if (patch.sessionWindows !== undefined) {
      const next = patch.sessionWindows === null ? null : normalizeSessionWindows(patch.sessionWindows);
      if ((next === null) !== (this.sessionWindows === null) || sessionWindowsKey(next) !== sessionWindowsKey(this.sessionWindows)) {
        this.sessionWindows = next;
        this.indicatorManager?.invalidatePreparedData();
      }
    }
    if (patch.tpoBracketSize !== undefined) {
      this.tpoBracketSize = patch.tpoBracketSize;
    }
    if (patch.tpoPriceView !== undefined) {
      this.tpoPriceView = resolveTpoPriceView(patch.tpoPriceView, LEGACY_TPO_PRICE_VIEW);
    }
    if (patch.tpoOrderFlowProfile !== undefined) {
      this.tpoOrderFlowProfile = mergeTpoOrderFlowProfileSettings(this.tpoOrderFlowProfile, patch.tpoOrderFlowProfile);
    }
    if (patch.candleStyle !== undefined) {
      this.candleStyle = resolveCandlestickStyle(patch.candleStyle);
    }
    if (patch.barType !== undefined) {
      this.barTypeSetting = patch.barType;
    }
    if (patch.barType !== undefined || patch.chartType !== undefined) {
      this.applyTradeBarType();
    }
    if (patch.tpoMarkers !== undefined) {
      this.tpoMarkers = resolveTpoMarkerSettings({ ...this.tpoMarkers, ...patch.tpoMarkers });
    }
    if (patch.tpoLayout !== undefined) {
      this.tpoLayout = resolveTpoLayoutSettings({ ...this.tpoLayout, ...patch.tpoLayout });
    }
    if (patch.scaleMode !== undefined) {
      this.scaleMode = patch.scaleMode;
      this.view.setScaleMode(patch.scaleMode);
      this.invalidateAutoFitCache();
    }
    if (patch.candles !== undefined) {
      this.candlesVisible = patch.candles;
    }
    if (patch.heat !== undefined) {
      this.heatVisible = patch.heat;
    }
    if (patch.cellNumbers !== undefined) {
      this.cellNumbersVisible = patch.cellNumbers;
    }
    if (patch.poc !== undefined) {
      this.pocVisible = patch.poc;
    }
    if (patch.stackedImbalance !== undefined) {
      this.stackedImbalanceVisible = patch.stackedImbalance;
    }
    if (patch.stackedImbalanceZones !== undefined) {
      this.stackedImbalanceZonesVisible = patch.stackedImbalanceZones;
    }
    if (patch.unfinishedAuction !== undefined) {
      this.unfinishedAuctionVisible = patch.unfinishedAuction;
    }
    if (patch.absorptionFrames !== undefined) {
      this.absorptionFramesVisible = patch.absorptionFrames;
    }
    if (patch.imbalanceRatio !== undefined) {
      this.imbalanceRatio = resolveImbalanceRatio(patch.imbalanceRatio);
    }
    if (patch.imbalanceMinShare !== undefined) {
      this.imbalanceMinShare = resolveImbalanceMinShare(patch.imbalanceMinShare);
    }
    if (patch.orderbookHeatmapSettings !== undefined) {
      const heatmapKey = `${this.panelId}:${this.marketId}`;
      const prevSettings = workerHeatmapPanelSettings.get(heatmapKey) ?? {
        ...DEFAULT_ORDERBOOK_HEATMAP_SETTINGS,
        mode: this.orderbookHeatmapMode,
      };
      const nextMode = patch.orderbookHeatmapMode ?? patch.orderbookHeatmapSettings.mode ?? prevSettings.mode ?? this.orderbookHeatmapMode;
      const mergedSettings: OrderbookHeatmapSettings = {
        ...DEFAULT_ORDERBOOK_HEATMAP_SETTINGS,
        ...prevSettings,
        ...patch.orderbookHeatmapSettings,
        mode: nextMode,
      };
      workerHeatmapPanelSettings.set(heatmapKey, mergedSettings);
      if (patch.orderbookHeatmapMode === undefined && patch.orderbookHeatmapSettings.mode !== undefined) {
        this.orderbookHeatmapMode = patch.orderbookHeatmapSettings.mode;
        workerHeatmapPanelModes.set(heatmapKey, patch.orderbookHeatmapSettings.mode);
      }
      for (const listener of workerHeatmapListeners) {
        listener();
      }
    }
    if (patch.heatmapPalette !== undefined) {
      // The worker is its own trust boundary: re-validate and keep the
      // current palette on invalid input, exactly like ChartRuntime.
      const result = resolveHeatmapPaletteUpdate(patch.heatmapPalette);
      if (result.ok) {
        this.heatmapCustomPalette = result.palette;
        this.orderbookHeatmap?.setCustomPalette(result.palette);
      }
    }
    if (patch.orderbookHeatmapMode !== undefined) {
      const heatmapKey = `${this.panelId}:${this.marketId}`;
      this.orderbookHeatmapMode = patch.orderbookHeatmapMode;
      workerHeatmapPanelModes.set(heatmapKey, patch.orderbookHeatmapMode);
      const existingSettings = workerHeatmapPanelSettings.get(heatmapKey);
      if (existingSettings) {
        workerHeatmapPanelSettings.set(heatmapKey, {
          ...existingSettings,
          mode: patch.orderbookHeatmapMode,
        });
      }
      for (const listener of workerHeatmapListeners) {
        listener();
      }
    }
    if (patch.heatmapStorage !== undefined) {
      this.heatmapStorage = normalizeHeatmapStorage(patch.heatmapStorage);
      this.heatmapGpuCoordinator?.setHeatmapStorage(this.heatmapStorage);
    }
    if (patch.residentHeatmap !== undefined) {
      this.residentHeatmapEnabled = patch.residentHeatmap;
      if (patch.residentHeatmapExplicit !== undefined) {
        this.residentHeatmapExplicit = patch.residentHeatmapExplicit === true;
      }
      this.heatmapGpuCoordinator?.setResidentHeatmapEnabled(
        patch.residentHeatmap,
        this.residentHeatmapExplicit,
      );
    }
    if (patch.priceStep !== undefined && Number.isFinite(patch.priceStep) && patch.priceStep > 0) {
      if (this.series.config.priceStep !== patch.priceStep) {
        this.series.setPriceStep(patch.priceStep);
      }
    }
    if (patch.pricePrecision !== undefined && Number.isFinite(patch.pricePrecision)) {
      this.series.setPricePrecision(patch.pricePrecision);
    }
    const indicatorsReady = patch.indicators === undefined
      ? undefined
      : this.indicatorManager?.restore([...patch.indicators]);
    if (patch.higherTimeframeCandles !== undefined) {
      const { market, timeframe, candles } = patch.higherTimeframeCandles;
      this.pendingHigherTimeframeSeeds.push({ market, timeframe, candles });
      const higherTimeframe = requestOptionalModule("higher-timeframe-ohlc", (module) => {
        this.flushHigherTimeframeSeeds(module);
      });
      if (higherTimeframe) this.flushHigherTimeframeSeeds(higherTimeframe);
    }
    if (patch.deferFootprintCells !== undefined) {
      this.deferFootprintCellsEnabled = patch.deferFootprintCells !== false;
    }
    if (patch.indicatorWarmup !== undefined && (patch.indicatorWarmup === true) !== this.indicatorWarmup) {
      this.indicatorWarmup = patch.indicatorWarmup === true;
      this.indicatorManager?.invalidatePreparedData();
    }
    if (patch.telemetryEnabled !== undefined) {
      configurePerformanceTelemetry({ enabled: patch.telemetryEnabled });
    }
    if (patch.interactionQuality !== undefined) {
      this.setInteractionQuality(patch.interactionQuality);
    }
    if (patch.bookProfileSettings !== undefined) {
      this.setBookProfileSettings(patch.bookProfileSettings);
    }
    if (patch.bookProfile !== undefined) {
      this.bookProfileSnapshot = patch.bookProfile ?? null;
      this.bookProfile?.setSnapshot(patch.bookProfile);
    }
    if (patch.replayActive !== undefined || patch.replayTime !== undefined) {
      const prevActive = this.replayActive;
      const prevTime = this.replayTime;
      if (patch.replayActive !== undefined) this.replayActive = patch.replayActive === true;
      if (patch.replayTime !== undefined) {
        this.replayTime = typeof patch.replayTime === "number" && Number.isFinite(patch.replayTime)
          ? patch.replayTime
          : null;
      }
      if (!this.replayActive) this.replayTime = null;
      if (this.replayActive !== prevActive || this.replayTime !== prevTime) {
        this.orderbookHeatmap?.syncReplayState();
        this.bookProfile?.syncReplayState();
      }
    }
    // After the period and session windows of the same patch are in place.
    if (viewModeSwitch) this.switchHorizontalMode(viewModeSwitch.from, viewModeSwitch.to);

    this.applyChartConfig();

    this.invalidate(ChartChange.Style | ChartChange.All);

    const loadHeatmap = this.orderbookHeatmapMode !== "off" && this.orderbookHeatmap === null;
    if (loadHeatmap || patch.backendPreference !== undefined) {
      const tail = this.stateUpdateTail.then(() => this.finishStateUpdate(loadHeatmap, patch.backendPreference));
      this.stateUpdateTail = tail.catch(() => {});
      await tail;
    }
    if (indicatorsReady) await indicatorsReady;
    this.reportFootprintCellDemand();
  }

  private async finishStateUpdate(
    loadHeatmap: boolean,
    backendPreference: WorkerChartStatePatch["backendPreference"],
  ): Promise<void> {
    if (this.disposed) return;
    if (loadHeatmap) await this.ensureOrderbookHeatmap();
    if (this.disposed) return;
    if (backendPreference !== undefined && backendPreference !== this.requestedBackend) {
      this.requestedBackend = backendPreference;
      this.fallbackBackendOverride = null;
      if (this.offscreenCanvases?.["gpu-scene"] && this.gpuSurface) {
        const nav = typeof navigator !== "undefined" ? (navigator as { gpu?: unknown }) : undefined;
        const hasWebGpuApi = Boolean(nav && typeof nav.gpu !== "undefined" && nav.gpu !== null);
        const autoNeedsFreshCanvas = backendPreference === "auto" && (
          this.gpuSurface.kind === "canvas2d"
          || (this.gpuSurface.kind === "webgl2" && !isWebGpuSessionFallbackLatched() && hasWebGpuApi)
        );
        const explicitMismatch = backendPreference !== "auto" && this.gpuSurface.kind !== backendPreference;
        if (explicitMismatch || autoNeedsFreshCanvas) {
          this.endpoint.emitDiagnostic({
            type: "surface-lost",
            reason: "backend-switch",
            backend: this.gpuSurface.kind,
            roles: ORDERED_SURFACE_ROLES,
          });
        }
      } else {
        await this.setupSurfaces(this.width, this.height, this.dpr, this.offscreenCanvases);
      }
    }
    if (!this.disposed) this.invalidate(ChartChange.Style | ChartChange.All);
  }

  private flushHigherTimeframeSeeds(module: OptionalModule<"higher-timeframe-ohlc">): void {
    if (this.disposed) return;
    let invalidate = false;
    for (const { market, timeframe, candles } of this.pendingHigherTimeframeSeeds.splice(0)) {
      if (market === this.marketId) {
        this.retainedHigherTimeframeTimeframes.add(timeframe);
        module.retainHigherTimeframeCandles(
          this,
          [...this.retainedHigherTimeframeTimeframes].map((tf) => ({ market: this.marketId, timeframe: tf })),
        );
      }
      module.seedHigherTimeframeCandles(market, timeframe, candles);
      if (market === this.marketId) invalidate = true;
    }
    if (invalidate) this.indicatorManager?.invalidatePreparedData();
  }

  private setBookProfileSettings(settings: Partial<BookProfileSettings>): void {
    this.bookProfileSettings = { ...this.bookProfileSettings, ...settings };
    if (this.bookProfile) {
      this.bookProfile.setSettings(settings);
      return;
    }
    if (this.bookProfileSettings.enabled !== true) return;
    const module = requestOptionalModule("book-profile", (loaded) => this.attachBookProfile(loaded));
    if (module) this.attachBookProfile(module);
  }

  getBookProfileSettings(): Partial<BookProfileSettings> {
    return this.bookProfile?.getSettings() ?? { ...this.bookProfileSettings };
  }

  /** No-op in worker runtime: heatmap event markers are drawn on the main-thread overlay only. */
  setOrderbookHeatmapMarkers(_markers: readonly HeatmapEventMarker[] | null): void {}

  /** Resolves once an enabled book profile has its controller and renderer loaded (CE #574). */
  async whenBookProfileReady(): Promise<void> {
    if (!this.bookProfile && this.bookProfileSettings.enabled === true) {
      this.attachBookProfile(await loadOptionalModule("book-profile"));
    }
    await this.bookProfile?.whenReady();
  }

  private attachBookProfile(module: OptionalModule<"book-profile">): void {
    if (this.disposed || this.bookProfile) return;
    const controller = new module.BookProfileController({
      invalidate: () => this.invalidateSurface(ChartSurfaceDirty.Annotation),
      resolveStep: (series) => module.resolveBookProfileStep(
        this.orderbookHeatmap?.currentBucketStep(series) ?? 0,
        this.heatmapBucketStepSetting(),
        series,
      ),
      isReplayActive: () => this.replayActive,
    });
    controller.setSettings(this.bookProfileSettings);
    controller.setSnapshot(this.bookProfileSnapshot);
    this.bookProfile = controller;
    this.overlay?.setBookProfileLayer(controller);
  }

  /**
   * The orderbook heatmap that draws this frame: none on tick, volume or range bars
   * (CE #533), where its time buckets do not line up with the bars.
   */
  private get drawnOrderbookHeatmap(): OrderbookHeatmapOverlay | null {
    return this.series.tradeBarType ? null : this.orderbookHeatmap;
  }

  private async ensureOrderbookHeatmap(): Promise<OrderbookHeatmapOverlay | null> {
    if (this.disposed || this.orderbookHeatmapMode === "off") return null;
    if (this.orderbookHeatmap) return this.orderbookHeatmap;
    if (this.orderbookHeatmapPromise) return this.orderbookHeatmapPromise;

    const promise = import("../../orderbook/heatmapOverlay.js").then((mod) => {
      if (this.orderbookHeatmapPromise === promise) {
        this.orderbookHeatmapPromise = null;
      }
      if (this.disposed || this.orderbookHeatmapMode === "off") return null;
      if (!this.orderbookHeatmap) {
        this.orderbookHeatmap = new mod.OrderbookHeatmapOverlay({
          fetch: this.fetchOrderbookHeatmapOption ?? (async (req) => ({
            schemaVersion: 1,
            generatedAt: Date.now(),
            base: "BTC",
            source: req.source,
            resolution: req.resolution,
            bucketStep: req.bucketStep,
            from: req.from,
            to: req.to,
            bars: [],
          })),
          invalidate: () => this.invalidate(this.heatmapGpuCoordinator?.getFrame() ? ChartChange.GpuContext : ChartChange.Data),
          invalidateHover: () => this.invalidate(this.heatmapGpuCoordinator?.getFrame() ? ChartChange.Interaction : ChartChange.Data),
          getMarket: () => this.marketId,
          getPanelId: () => this.panelId,
          getIntervalMs: () => this.series.config.intervalMs,
          isReplayActive: () => this.replayActive,
          getReplayTime: () => (this.replayActive ? this.replayTime : null),
        });
        this.orderbookHeatmap.setCustomPalette(this.heatmapCustomPalette);
        for (const chunk of this.pendingHeatmapChunks.splice(0)) {
          this.orderbookHeatmap.ingestWorkerHeatmapChunk(chunk);
        }
        for (const tail of this.pendingHeatmapTails.splice(0)) {
          this.orderbookHeatmap.ingestWorkerHeatmapTail(tail);
        }
      }
      return this.orderbookHeatmap;
    }).catch(() => {
      if (this.orderbookHeatmapPromise === promise) {
        this.orderbookHeatmapPromise = null;
      }
      return null;
    });
    this.orderbookHeatmapPromise = promise;
    return promise;
  }

  private handleHeatmapChunk(payload: {
    resolution?: HeatmapTier["name"];
    bucketStep?: number;
    from?: number;
    to?: number;
    bars: ReadonlyArray<HeatmapProtocolBar> | ArrayBuffer;
  }): void {
    const rawBars = payload.bars;
    try {
      if (this.disposed) return;
      if (!this.orderbookHeatmap && this.orderbookHeatmapMode === "off") return;
      const decodedBars = decodeWorkerHeatmapBars(rawBars);
      const normalized = {
        resolution: payload.resolution,
        bucketStep: payload.bucketStep,
        from: payload.from,
        to: payload.to,
        bars: decodedBars,
      };
      if (!this.orderbookHeatmap) {
        if (this.pendingHeatmapChunks.length > 32) this.pendingHeatmapChunks.shift();
        this.pendingHeatmapChunks.push(normalized);
        void this.ensureOrderbookHeatmap();
        return;
      }
      this.orderbookHeatmap.ingestWorkerHeatmapChunk(normalized);
    } finally {
      if (rawBars instanceof ArrayBuffer) {
        this.endpoint.recycleBuffer(rawBars);
      }
    }
  }

  private handleHeatmapTail(payload: {
    market?: string;
    timestamp?: number;
    bars?: ReadonlyArray<HeatmapProtocolBar> | ArrayBuffer;
  }): void {
    const rawBars = payload.bars;
    try {
      if (this.disposed) return;
      if (!this.orderbookHeatmap && this.orderbookHeatmapMode === "off") return;
      const decodedBars = decodeWorkerHeatmapBars(rawBars);
      const normalized = {
        market: payload.market,
        timestamp: payload.timestamp,
        bars: decodedBars,
      };
      if (!this.orderbookHeatmap) {
        if (this.pendingHeatmapTails.length > 32) this.pendingHeatmapTails.shift();
        this.pendingHeatmapTails.push(normalized);
        void this.ensureOrderbookHeatmap();
        return;
      }
      this.orderbookHeatmap.ingestWorkerHeatmapTail(normalized);
    } finally {
      if (rawBars instanceof ArrayBuffer) {
        this.endpoint.recycleBuffer(rawBars);
      }
    }
  }

  private handleResize(width: number, height: number, dpr: number): void {
    if (this.disposed) return;
    const safeW = Math.max(1, Math.floor(width) || 1);
    const safeH = Math.max(1, Math.floor(height) || 1);
    const safeDpr = dpr > 0 && Number.isFinite(dpr) ? dpr : 1;
    const bitmapW = Math.max(1, Math.round(safeW * safeDpr));
    const bitmapH = Math.max(1, Math.round(safeH * safeDpr));

    this.width = safeW;
    this.height = safeH;
    this.dpr = safeDpr;
    this.updateViewLayout();
    this.invalidateAutoFitCache();

    this.gpuSurface?.resize(bitmapW, bitmapH, safeDpr);
    if (this.annotationCanvas) {
      if (this.annotationCanvas.width !== bitmapW) this.annotationCanvas.width = bitmapW;
      if (this.annotationCanvas.height !== bitmapH) this.annotationCanvas.height = bitmapH;
      const ctx2d = this.annotationCtx ?? (this.annotationCanvas.getContext?.("2d") as Canvas2dContext | null);
      ctx2d?.setTransform?.(safeDpr, 0, 0, safeDpr, 0, 0);
    }
    if (this.interactionCanvas) {
      if (this.interactionCanvas.width !== bitmapW) this.interactionCanvas.width = bitmapW;
      if (this.interactionCanvas.height !== bitmapH) this.interactionCanvas.height = bitmapH;
      const ctx2d = this.interactionCtx ?? (this.interactionCanvas.getContext?.("2d") as Canvas2dContext | null);
      ctx2d?.setTransform?.(safeDpr, 0, 0, safeDpr, 0, 0);
    }

    if (this.series.length > 0 && this.view.isPriceAutoScale()) {
      this.autoFitVisiblePrices();
    }
    this.invalidate(ChartChange.Viewport);
  }

  private updateViewLayout(): void {
    const layoutOptions = this.view.chartLayoutOptions;
    const timeAxisHeight = layoutOptions?.timeAxisHeight ?? DEFAULT_TIME_AXIS_HEIGHT;
    const priceAxisWidth = layoutOptions?.priceAxisWidth ?? this.view.priceAxisW;
    const availableHeight = Math.max(1, this.height - timeAxisHeight - 1);
    const paneH = this.indicatorManager?.totalPaneHeight(availableHeight) ?? 0;
    this.view.subPanesH = paneH;
    this.view.priceAxisW = priceAxisWidth;
    const plotW = Math.max(1, this.width - priceAxisWidth);
    const plotH = Math.max(1, this.height - timeAxisHeight - paneH);
    this.view.area = { left: 0, top: 0, width: plotW, height: plotH };
    this.view.pixelRatio = this.dpr;
    this.indicatorManager?.layout(this.view);
  }

  private applyTickTrade(
    price: number,
    size: number,
    timestamp: number,
    isBuy: boolean,
    tradeId?: string,
    tradeCount?: number,
    liquidation = false,
  ): void {
    const trade = this.scratchLiveTrade;
    trade.time = timestamp;
    trade.price = price;
    trade.qty = size;
    trade.isBuy = isBuy;
    trade.id = tradeId;
    trade.tradeCount = tradeCount;
    trade.liquidation = liquidation;
    trade.market = this.marketId;
    // As on the main thread: only an identified trade can be told apart from a repeat.
    if (tradeId && !liquidation) {
      this.series.addTrade(trade as AggTrade);
    } else {
      this.singleTickTrade[0] = trade as AggTrade;
      this.series.addTrades(this.singleTickTrade, NO_DEDUPE_ADD_OPTIONS);
    }
    trade.id = undefined;
  }

  /** Tells the host when trade bars start or stop missing live trades (CE #731). */
  private syncTradeBarGap(): void {
    const gap = this.series.tradeBarGap;
    if (gap === this.reportedTradeBarGap) return;
    this.reportedTradeBarGap = gap;
    const newest = gap === null ? undefined : this.series.at(this.series.length - 1);
    this.endpoint.emitDiagnostic({
      type: "trade-bar-gap",
      open: gap !== null,
      from: gap?.from ?? null,
      to: newest?.tradeBar?.closeTime ?? null,
    });
  }

  private finishTickUpdate(): void {
    if (!this.hasInitialFit) {
      this.fitViewToSeries();
    } else if (this.view.isPriceAutoScale()) {
      const { from, to } = this.visibleAutoFitRange();
      const tailIndex = this.series.length - 1;
      const tail = tailIndex >= 0 ? this.series.at(tailIndex) : undefined;
      if (
        !tail
        || this.lastAutoFitCache === null
        || this.lastAutoFitCache.priceTop !== this.view.priceTop
        || this.lastAutoFitCache.pricePerPx !== this.view.pricePerPx
        || this.series.length !== this.lastAutoFitSeriesLength
        || tail.startTime !== this.lastAutoFitTailTime
        // A late trade can move the extrema of an earlier bar.
        || this.series.nonTailRevision !== this.lastAutoFitNonTailRevision
      ) {
        this.invalidateAutoFitCache();
        this.autoFitVisiblePrices();
      } else if (
        decideLiveSameBarAutoFit(this.lastAutoFitSnapshot, { from, to }, tailIndex, tail.low, tail.high).shouldAutoFit
      ) {
        this.autoFitVisiblePrices();
      }
    }
    this.invalidate(ChartChange.DataTail);
  }

  private handleTick(payload: {
    price: number;
    size: number;
    timestamp: number;
    side?: "buy" | "sell";
    tradeId?: string;
    tradeCount?: number;
    liquidation?: boolean;
  }): void {
    if (this.disposed) return;
    this.applyTickTrade(
      payload.price,
      payload.size,
      payload.timestamp,
      payload.side !== "sell",
      payload.tradeId,
      payload.tradeCount,
      payload.liquidation === true,
    );
    this.syncTradeBarGap();
    this.finishTickUpdate();
  }

  /**
   * Applies a packed `ingress:ticks` batch sequentially using `applyTickTrade`,
   * performing a single viewport-fit and a single `ChartChange.DataTail`
   * invalidation at the end of the batch, then emits `ingress:credit`
   * (`{ granted: appliedCount }`) on the ingress port so the producer can
   * maintain its in-flight tick budget.
   */
  private handleTicks(payload: IngressTicksPayload): void {
    try {
      const identified = payload.schema === 2;
      if (this.disposed || (!identified && payload.schema !== 1) || payload.count <= 0) {
        return;
      }
      const stride = identified ? INGRESS_TICKS_STRIDE_V2 : INGRESS_TICKS_STRIDE;
      const view = new Float64Array(payload.buffer);
      const maxRecords = Math.floor(view.length / stride);
      const appliedCount = Math.min(payload.count, maxRecords);
      if (appliedCount <= 0) {
        return;
      }

      if (this.expectedNextTickSeq !== null && payload.firstSeq > this.expectedNextTickSeq) {
        this.endpoint.emitDiagnostic({
          type: "ingress-gap",
          expectedSeq: this.expectedNextTickSeq,
          receivedSeq: payload.firstSeq,
          gap: payload.firstSeq - this.expectedNextTickSeq,
        });
      }
      const batchEndSeq = payload.firstSeq + appliedCount;
      this.expectedNextTickSeq =
        this.expectedNextTickSeq === null
          ? batchEndSeq
          : Math.max(this.expectedNextTickSeq, batchEndSeq);

      const textIds = identified && payload.ids?.length ? new Map(payload.ids) : null;
      let failure: { error: unknown } | null = null;
      for (let i = 0; i < appliedCount; i++) {
        const base = i * stride;
        const timestamp = view[base]!;
        const price = view[base + 1]!;
        const size = view[base + 2]!;
        const sideFlag = view[base + 3]!;
        try {
          if (!identified) {
            this.applyTickTrade(price, size, timestamp, sideFlag !== -1);
            continue;
          }
          const numericId = view[base + 4]!;
          this.applyTickTrade(
            price,
            size,
            timestamp,
            sideFlag !== -1,
            numericId >= 0 ? String(numericId) : textIds?.get(i),
            view[base + 5]! || undefined,
            (view[base + 6]! & INGRESS_TICK_LIQUIDATION) !== 0,
          );
        } catch (error) {
          // The ticks after a bad one are good; the batch reports its first failure once.
          failure ??= { error };
        }
      }
      if (failure) this.endpoint.reportError("WORKER_HANDLER_FAILED", "ingress:ticks", failure.error);

      // The producer gets its budget back even if the update below fails.
      this.endpoint.grantIngressCredits(appliedCount);
      this.syncTradeBarGap();
      this.finishTickUpdate();
    } finally {
      this.endpoint.recycleBuffer(payload.buffer);
    }
  }

  private handleBar(payload: WorkerHistoryBar): void {
    if (this.disposed) return;
    this.series.upsertBar(toFootprintBar(payload, this.series.config.intervalMs));
    if (!this.hasInitialFit) {
      this.fitViewToSeries();
    } else if (this.view.isPriceAutoScale()) {
      this.autoFitVisiblePrices();
    }
    this.invalidate(ChartChange.Data | ChartChange.DataTail);
  }

  /**
   * Switches the series between time bars and the panel's trade-bar type (CE #533), as
   * the main thread does: only candlestick and footprint draw trade bars.
   */
  private applyTradeBarType(): void {
    const next = panelTradeBarType(this.chartType, this.barTypeSetting);
    if (sameBarType(next, this.series.tradeBarType)) return;
    this.series.setTradeBarType(next, this.tradeBarModules?.builder.tradeBarBuilderKit ?? null);
    if (next !== null) this.ensureTradeBarModules();
    this.hasInitialFit = false;
    this.indicatorManager?.invalidatePreparedData();
    this.invalidate(ChartChange.All);
  }

  /**
   * A trade-bar history page from the host (CE #533), in the backend's wire shape. Pages
   * for another bar type than the series draws are dropped; `none` starts the bars from
   * live trades alone (the backend endpoint is off or failed).
   */
  private handleTradeBarsHistory(
    payload: Extract<HistoryWorkerMessage, { kind: "history:trade-bars" }>["payload"],
    envelope?: { generation: number; seq: number },
  ): void {
    if (this.disposed) return;
    const activeGeneration = this.endpoint.getStats().generation;
    if (envelope && envelope.generation < activeGeneration) return;
    const parsed = parseBarType(payload.barType);
    const current = this.series.tradeBarType;
    if (current === null || !parsed.ok || !sameBarType(parsed.barType, current)) {
      if (envelope) this.endpoint.sendHistoryAck(envelope.seq, envelope.generation);
      return;
    }
    const modules = this.tradeBarModules;
    if (modules === null || this.queuedTradeBarPages.length > 0) {
      // The trade-bar code is still loading: the page waits, unacknowledged, and applies in order.
      this.queuedTradeBarPages.push({ payload, envelope });
      this.ensureTradeBarModules();
      return;
    }
    if (payload.placement === "none") {
      this.series.startTradeBarsWithoutHistory();
      this.series.dropTradeBarGap();
    } else {
      const step = payload.priceStep > 0 ? payload.priceStep : this.series.config.priceStep;
      const placement = payload.placement;
      const bars = payload.bars.map((wire) => modules.contract.tradeBarFromWire(wire, step));
      this.keepCenterBarInPlace(() => this.series.loadTradeBars(bars, placement));
    }
    this.syncTradeBarGap();
    if (this.series.length > 0) {
      if (!this.hasInitialFit) this.fitViewToSeries();
      else if (this.view.isPriceAutoScale()) this.autoFitVisiblePrices();
    }
    this.indicatorManager?.invalidatePreparedData();
    this.invalidate(ChartChange.Data);
    if (envelope) this.endpoint.sendHistoryAck(envelope.seq, envelope.generation);
  }

  /**
   * Loads the trade-bar code once (CE #533). The series holds live trades meanwhile; when
   * the code has loaded it gets its builder and the pages that waited apply in order. A
   * failed load is logged, the waiting pages are acknowledged without bars, and the next
   * page tries again.
   */
  private ensureTradeBarModules(): void {
    if (this.tradeBarModules !== null || this.tradeBarModulesLoading) return;
    this.tradeBarModulesLoading = true;
    loadWorkerTradeBarModules().then(
      (modules) => {
        this.tradeBarModulesLoading = false;
        if (this.disposed) return;
        this.tradeBarModules = modules;
        this.series.attachTradeBarBuilder(modules.builder.tradeBarBuilderKit);
        const queued = this.queuedTradeBarPages;
        this.queuedTradeBarPages = [];
        for (const { payload, envelope } of queued) {
          this.answerHistory("history:trade-bars", envelope, () => this.handleTradeBarsHistory(payload, envelope));
        }
        this.indicatorManager?.invalidatePreparedData();
        this.invalidate(ChartChange.All);
      },
      (error: unknown) => {
        this.tradeBarModulesLoading = false;
        if (this.disposed) return;
        console.error("[chart worker] trade-bar modules failed to load", error);
        const queued = this.queuedTradeBarPages;
        this.queuedTradeBarPages = [];
        for (const page of queued) {
          if (page.envelope) this.endpoint.sendHistoryAck(page.envelope.seq, page.envelope.generation);
        }
      },
    );
  }

  private handleHistoryChunk(
    payload: {
      timeframe: string;
      bars?: ReadonlyArray<WorkerHistoryBar> | ArrayBuffer;
      packed?: HistoryPackedSchema2;
      hasMore: boolean;
      chunkIndex: number;
    },
    envelope?: { generation: number; seq: number },
  ): void {
    try {
      if (this.disposed) {
        return;
      }
      const activeGeneration = this.endpoint.getStats().generation;
      if (envelope && envelope.generation < activeGeneration) {
        return;
      }

      const intervalMs = this.series.config.intervalMs;
      const payloadSpec = payload.timeframe ? resolveTimeframeSpec(payload.timeframe) : null;
      const sourceIntervalMs = payloadSpec?.ms ?? intervalMs;
      const needsAggregation = sourceIntervalMs > 0 && sourceIntervalMs < intervalMs;
      const parseIntervalMs = needsAggregation ? sourceIntervalMs : intervalMs;
      let batch: FootprintBar[];
      if (payload.packed && payload.packed.schema === 2) {
        batch = packedSchema2ToFootprintBars(payload.packed.bars, payload.packed.cells, parseIntervalMs);
      } else if (payload.bars instanceof ArrayBuffer) {
        batch = packedBufferToFootprintBars(payload.bars, parseIntervalMs);
      } else if (Array.isArray(payload.bars)) {
        batch = payload.bars.map((bar) => toFootprintBar(bar, parseIntervalMs));
      } else {
        batch = [];
      }
      if (needsAggregation && batch.length > 0) {
        // Bars of two source timeframes would overlap inside one bucket and count twice.
        if (this.aggregatedHistorySourceMs !== sourceIntervalMs) {
          this.aggregatedHistoryBuckets.clear();
          this.aggregatedHistorySourceMs = sourceIntervalMs;
        }
        const touchedBuckets = new Set<number>();
        for (const subBar of batch) {
          const targetStart = bucketStart(subBar.startTime, intervalMs);
          let bucketMap = this.aggregatedHistoryBuckets.get(targetStart);
          if (!bucketMap) {
            bucketMap = new Map<number, FootprintBar>();
            this.aggregatedHistoryBuckets.set(targetStart, bucketMap);
          }
          const cached = bucketMap.get(subBar.startTime);
          if (!cached || shouldReplaceDedupedBar(cached, subBar)) bucketMap.set(subBar.startTime, subBar);
          touchedBuckets.add(targetStart);
        }
        const combinedSourceBars: FootprintBar[] = [];
        for (const targetStart of touchedBuckets) {
          const bucketMap = this.aggregatedHistoryBuckets.get(targetStart);
          if (!bucketMap) continue;
          for (const subBar of bucketMap.values()) combinedSourceBars.push(subBar);
        }
        batch = dedupeAndAggregateFootprintBars(combinedSourceBars, intervalMs);
        // Only after the touched buckets are read: one chunk can span more than the limit.
        while (this.aggregatedHistoryBuckets.size > 4096) {
          const oldestKey = this.aggregatedHistoryBuckets.keys().next().value;
          if (oldestKey === undefined) break;
          this.aggregatedHistoryBuckets.delete(oldestKey);
        }
      }

      if (batch.length > 0) {
        this.invalidateAutoFitCache();
        if (this.series.length === 0) {
          this.series.loadBars(batch);
        } else {
          this.keepCenterBarInPlace(() => this.series.upsertBars(batch));
        }
        this.maintainFootprintCellBudget();
      }

      if (this.series.length > 0) {
        if (!this.hasInitialFit) {
          this.fitViewToSeries();
        } else if (this.view.isPriceAutoScale()) {
          this.autoFitVisiblePrices();
        }
      }
      this.invalidate(ChartChange.Data);

      if (envelope) {
        this.endpoint.sendHistoryAck(envelope.seq, envelope.generation);
      }
    } finally {
      if (payload.bars instanceof ArrayBuffer) {
        this.endpoint.recycleBuffer(payload.bars);
      }
      if (payload.packed) {
        this.endpoint.recycleBuffer(payload.packed.bars);
        this.endpoint.recycleBuffer(payload.packed.cells);
      }
    }
  }

  /**
   * Runs a history change with the bar in the middle of the plot staying where it is (CE #738).
   * The view counts bars from the oldest one, so bars put in front would move it back in time.
   */
  private keepCenterBarInPlace(change: () => void): void {
    const { series, view } = this;
    const at = (index: number): number => Math.max(0, Math.min(series.length - 1, index));
    const index = at(Math.round(view.indexOfX(view.area.left + view.area.width / 2)));
    const bar = this.hasInitialFit ? series.at(index) : undefined;
    const x = view.xOfIndex(index);
    change();
    if (!bar || series.length === 0) return;
    // A bar that stayed in the series may have a new key now; one that was replaced is found by its old key.
    view.offsetX += x - view.xOfIndex(at(Math.floor(series.indexOfTime(bar.startTime))));
  }

  private fitViewToSeries(): void {
    if (this.series.length === 0) return;
    this.hasInitialFit = true;
    const total = this.series.length;
    const rightEdge = this.view.area.left + this.view.area.width;
    this.view.offsetX = rightEdge - total * this.view.colWidth - this.view.colWidth * 2;
    this.autoFitVisiblePrices();
  }

  /** Same view switch as the main-thread runtime (CE #531); the worker has no live-follow flag, so a visible latest bar stands for it. */
  private switchHorizontalMode(from: HorizontalViewMode, to: HorizontalViewMode): void {
    const total = this.series.length;
    if (total <= 0 || !(this.view.area.width > 1)) return;
    const latestX = this.view.xOfIndex(total - 1);
    const followLatest = latestX >= this.view.area.left && latestX <= this.view.area.left + this.view.area.width;
    const anchor = chooseHorizontalAnchor(this.view, {
      cursorX: this.crosshair.visible ? this.crosshair.x : null,
      followLatest,
    });
    const intervalMs = this.series.config.intervalMs;
    const restored = this.horizontalViews.switchMode(this.view, from, to, anchor.x, intervalMs);
    if (!restored && to === "tpo") {
      const count = tpoFirstEntryProfileCount(this.tpoProfilePeriod);
      const first = count === null ? null : tpoRecentProfilesStartIndex(
        this.series.listReadonly(), this.tpoProfilePeriod, count, new Set(), this.sessionWindows ?? undefined,
      );
      if (first !== null) {
        const rightPad = followLatest
          ? latestRightOffsetBars(this.view, total)
          : this.view.timeScaleOptions.latestBarRightPaddingBars;
        const spacing = recentRangeBarSpacing(this.view, first, total, rightPad);
        if (spacing !== null) applyBarSpacingAt(this.view, spacing, anchor.x);
      }
    }
    this.hasInitialFit = true;
    if (this.view.isPriceAutoScale()) this.autoFitVisiblePrices();
    this.invalidate(ChartChange.Viewport);
  }

  private currentHorizontalViews(): ChartHorizontalViews {
    const views = this.horizontalViews.snapshot();
    const intervalMs = this.series.config.intervalMs;
    if (this.view.colWidth > 0) {
      views[horizontalViewModeOf(this.chartType)] = intervalMs > 0
        ? { barSpacing: this.view.colWidth, intervalMs }
        : { barSpacing: this.view.colWidth };
    }
    return views;
  }

  private maintainFootprintCellBudget(): void {
    if (this.series.totalFootprintCells <= this.series.maxFootprintCells) return;
    if (this.series.length === 0 || !(this.view.colWidth > 0)) return;
    const rawFrom = Math.max(0, Math.floor(this.view.indexOfX(this.view.area.left)));
    const rawTo = Math.min(this.series.length - 1, Math.ceil(this.view.indexOfX(this.view.area.left + this.view.area.width)));
    if (rawTo < rawFrom) return;
    const protectAll = this.chartType === "tpo" && this.tpoOrderFlowProfile.enabled === true;
    const visFrom = this.series.timeOfIndex(rawFrom);
    const visTo = this.series.timeOfIndex(rawTo);
    const intervalMs = Math.max(1, this.series.config.intervalMs);
    const buffer = Math.max(visTo - visFrom, 50 * intervalMs);
    this.series.evictFootprintCellsToBudget(visFrom - buffer, visTo + buffer, { protectAll });
  }

  private invalidateAutoFitCache(): void {
    this.lastAutoFitSnapshot = null;
    this.lastAutoFitTailTime = null;
    this.lastAutoFitSeriesLength = 0;
    this.lastAutoFitNonTailRevision = -1;
    this.lastAutoFitCache = null;
  }

  private visibleAutoFitRange(): { from: number; to: number } {
    const rawFrom = Math.max(0, Math.floor(this.view.indexOfX(this.view.area.left)));
    const rawTo = Math.min(this.series.length, Math.ceil(this.view.indexOfX(this.view.area.left + this.view.area.width)));
    return rawFrom < rawTo
      ? { from: rawFrom, to: rawTo }
      : { from: Math.max(0, this.series.length - 50), to: this.series.length };
  }

  private autoFitVisiblePrices(): void {
    if (this.series.length === 0) {
      this.invalidateAutoFitCache();
      return;
    }
    const { from, to } = this.visibleAutoFitRange();
    const cache = this.lastAutoFitCache;
    if (
      cache
      && cache.from === from
      && cache.to === to
      && cache.seriesRevision === this.series.revision
      && cache.areaHeight === this.view.area.height
      && cache.priceScaleMode === this.view.priceScaleMode
      && cache.priceTop === this.view.priceTop
      && cache.pricePerPx === this.view.pricePerPx
    ) {
      return;
    }
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (let i = from; i < to; i++) {
      const bar = this.series.at(i);
      if (!bar) continue;
      if (bar.low < min) min = bar.low;
      if (bar.high > max) max = bar.high;
    }
    if (Number.isFinite(min) && Number.isFinite(max)) {
      if (min === max) {
        const pad = Math.max(this.series.config.priceStep, Math.abs(min) * 0.005);
        this.view.fitPriceRange(min - pad, max + pad);
      } else {
        this.view.fitPriceRange(min, max);
      }
      this.lastAutoFitSnapshot = { from, to, min, max };
      const tailBar = this.series.at(this.series.length - 1);
      this.lastAutoFitTailTime = tailBar ? tailBar.startTime : null;
      this.lastAutoFitSeriesLength = this.series.length;
      this.lastAutoFitNonTailRevision = this.series.nonTailRevision;
      this.lastAutoFitCache = {
        from,
        to,
        seriesRevision: this.series.revision,
        areaHeight: this.view.area.height,
        priceScaleMode: this.view.priceScaleMode,
        priceTop: this.view.priceTop,
        pricePerPx: this.view.pricePerPx,
      };
    } else {
      this.invalidateAutoFitCache();
    }
  }

  private handleInputEvent(event: WorkerInputEvent): void {
    if (this.disposed) return;
    switch (event.type) {
      case "pointerdown": {
        this.clearWheelIdleTimer();
        this.lastWheelAt = null;
        this.dragging = true;
        this.orderbookHeatmap?.setPointerDragging(true);
        this.lastPointerX = event.x;
        this.lastMotionAt = Number.isFinite(event.timestamp) ? event.timestamp : Date.now();
        this.crosshair.x = event.x;
        this.crosshair.y = event.y;
        this.crosshair.visible = true;
        this.invalidate(ChartChange.Interaction);
        break;
      }
      case "pointermove": {
        this.crosshair.x = event.x;
        this.crosshair.y = event.y;
        this.crosshair.visible = true;
        if (this.dragging) {
          const dx = event.x - this.lastPointerX;
          this.lastPointerX = event.x;
          if (dx !== 0) {
            this.view.panX(dx);
            this.view.clampOffsetX(this.series.length);
            if (this.view.isPriceAutoScale()) {
              this.autoFitVisiblePrices();
            }
            if (this.interactionQualityController) {
              const now = Number.isFinite(event.timestamp) ? event.timestamp : Date.now();
              const prevAt = this.lastMotionAt;
              const dtMs = prevAt !== null && now > prevAt ? Math.max(1, now - prevAt) : 16;
              this.lastMotionAt = now;
              this.interactionQualityController.noteMotion({
                velocityPxPerSec: (Math.abs(dx) / dtMs) * 1000,
                now,
              });
            }
            this.invalidate(ChartChange.Viewport | ChartChange.Interaction);
            break;
          }
        }
        this.invalidate(ChartChange.Interaction);
        break;
      }
      case "pointerup": {
        this.dragging = false;
        this.lastMotionAt = null;
        this.orderbookHeatmap?.setPointerDragging(false);
        this.interactionQualityController?.endInteraction();
        this.invalidate(ChartChange.Interaction);
        break;
      }
      case "wheel": {
        const wheelAction = resolveChartWheelAction({
          deltaX: event.deltaX,
          deltaY: event.deltaY,
          altKey: false,
          shiftKey: false,
          deltaMode: event.deltaMode,
        });
        if (wheelAction.kind === "zoom-x" || wheelAction.kind === "zoom-pan-x") {
          this.view.zoomX(wheelAction.factor, event.x);
          this.view.clampOffsetX(this.series.length);
          this.userZoomedOut = chartLodForSpacing(this.view.colWidth) !== "footprint";
          this.maintainFootprintCellBudget();
          this.reportFootprintCellDemand();
        }
        if (wheelAction.kind === "pan-x" || wheelAction.kind === "zoom-pan-x") {
          this.view.panX(-wheelAction.deltaPx);
          this.view.clampOffsetX(this.series.length);
        }
        if (this.view.isPriceAutoScale()) {
          this.autoFitVisiblePrices();
        }
        if (this.interactionQualityController) {
          const modeScale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1;
          const pxMagnitude = Math.hypot(event.deltaX, event.deltaY) * modeScale;
          if (Number.isFinite(pxMagnitude) && pxMagnitude > 0) {
            const now = Number.isFinite(event.timestamp) ? event.timestamp : Date.now();
            const prevAt = this.lastWheelAt !== null && now - this.lastWheelAt <= 250 ? this.lastWheelAt : null;
            const dtMs = prevAt !== null && now > prevAt ? Math.max(1, now - prevAt) : 16;
            this.lastWheelAt = now;
            this.interactionQualityController.noteMotion({
              velocityPxPerSec: (pxMagnitude / dtMs) * 1000,
              now,
            });
            this.clearWheelIdleTimer();
            this.wheelIdleTimer = setTimeout(() => {
              this.wheelIdleTimer = null;
              this.lastWheelAt = null;
              this.interactionQualityController?.endInteraction();
            }, 48);
          }
        }
        this.invalidate(ChartChange.Viewport);
        break;
      }
      case "blur": {
        this.clearWheelIdleTimer();
        this.lastWheelAt = null;
        this.lastMotionAt = null;
        this.dragging = false;
        this.orderbookHeatmap?.setPointerDragging(false);
        this.interactionQualityController?.endInteraction();
        this.crosshair.visible = false;
        this.invalidate(ChartChange.Interaction);
        break;
      }
      case "keydown": {
        break;
      }
    }
  }

  private handleHitTest(x: number, y: number): {
    hit: boolean;
    targetKind?: string;
    targetId?: string;
    price?: number;
    time?: number;
  } {
    const barIdx = Math.floor(this.view.indexOfX(x));
    const price = this.view.priceOfY(y);
    if (barIdx >= 0 && barIdx < this.series.length) {
      return {
        hit: true,
        targetKind: "bar",
        targetId: String(barIdx),
        price,
        time: this.series.timeOfIndex(barIdx),
      };
    }
    return {
      hit: false,
      targetKind: "plot",
      price,
    };
  }

  private handleTooltip(x: number, y: number): {
    visible: boolean;
    title?: string;
    lines?: ReadonlyArray<string>;
    x: number;
    y: number;
  } {
    const barIdx = Math.floor(this.view.indexOfX(x));
    const bar = barIdx >= 0 && barIdx < this.series.length ? this.series.at(barIdx) : undefined;
    if (!bar) {
      return { visible: false, x, y };
    }
    return {
      visible: true,
      title: this.marketId,
      lines: [
        `O: ${bar.open}`,
        `H: ${bar.high}`,
        `L: ${bar.low}`,
        `C: ${bar.close}`,
        `V: ${bar.volume}`,
      ],
      x,
      y,
    };
  }

  private async compositeCaptureWithOverlays(format: "png" | "bitmap"): Promise<{
    ok: boolean;
    width?: number;
    height?: number;
    buffer?: ArrayBuffer;
    error?: string;
  } | null> {
    if (!this.gpuSurface) return null;
    const gpuCanvas = this.gpuSurface.canvas;
    if (!gpuCanvas) return null;
    const width = gpuCanvas.width ?? 0;
    const height = gpuCanvas.height ?? 0;
    if (!width || !height) return null;
    const scratch = this.createScratchCanvas
      ? this.createScratchCanvas()
      : typeof OffscreenCanvas === "function"
        ? (new OffscreenCanvas(width, height) as unknown as CanvasTarget)
        : null;
    if (!scratch) return null;
    scratch.width = width;
    scratch.height = height;
    const ctx = scratch.getContext("2d") as Canvas2dContext | null;
    if (!ctx || typeof ctx.drawImage !== "function") return null;
    const drawLayer = (layer: CanvasTarget | null): void => {
      if (!layer) return;
      ctx.drawImage(layer as unknown as CanvasImageSource, 0, 0, width, height);
    };
    drawLayer(gpuCanvas);
    drawLayer(this.annotationCanvas);
    drawLayer(this.interactionCanvas);
    if (format === "png" && "convertToBlob" in scratch && typeof scratch.convertToBlob === "function") {
      try {
        const blob = await scratch.convertToBlob({ type: "image/png" });
        const buffer = await blob.arrayBuffer();
        return { ok: true, width, height, buffer };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    if (typeof ctx.getImageData === "function") {
      const image = ctx.getImageData(0, 0, width, height);
      const copy = new Uint8ClampedArray(image.data);
      return { ok: true, width: image.width, height: image.height, buffer: copy.buffer };
    }
    return null;
  }

  private async handleCapture(payload: { format: "png" | "bitmap"; includeOverlays?: boolean }): Promise<{
    ok: boolean;
    width?: number;
    height?: number;
    buffer?: ArrayBuffer;
    error?: string;
  }> {
    await this.initPromise;
    await this.drainPendingStateUpdates();
    if (this.disposed || !this.gpuSurface) {
      return { ok: false, error: "ChartWorkerPanelRuntime is not initialized or disposed" };
    }

    if (!this.paused) {
      this.renderingCapture = true;
      try {
        this.renderNow();
      } finally {
        this.renderingCapture = false;
      }
    }

    if (payload.includeOverlays && (this.annotationCanvas || this.interactionCanvas)) {
      const composite = await this.compositeCaptureWithOverlays(payload.format);
      if (composite) return composite;
    }

    if (payload.format === "bitmap") {
      try {
        const frame = await this.gpuSurface.requestCapture();
        const copy = new Uint8ClampedArray(frame.data);
        return {
          ok: true,
          width: frame.width,
          height: frame.height,
          buffer: copy.buffer,
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    // PNG / OffscreenCanvas blob fallback
    const target = this.gpuSurface.canvas;
    if (target && "convertToBlob" in target && typeof target.convertToBlob === "function") {
      try {
        const blob = await target.convertToBlob({ type: "image/png" });
        const buffer = await blob.arrayBuffer();
        return {
          ok: true,
          width: target.width,
          height: target.height,
          buffer,
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    try {
      const frame = await this.gpuSurface.requestCapture();
      const copy = new Uint8ClampedArray(frame.data);
      return {
        ok: true,
        width: frame.width,
        height: frame.height,
        buffer: copy.buffer,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private handleLifecycle(payload: {
    action: "pause" | "resume" | "rehome" | "dispose" | "epoch-bump" | "abort";
    reason?: string;
    surfaces?: ReadonlyArray<WorkerSurfaceDescriptor>;
    offscreenCanvases?: Partial<Record<WorkerSurfaceRole, OffscreenCanvas>>;
  }): void {
    switch (payload.action) {
      case "pause":
        this.paused = true;
        this.clearWheelIdleTimer();
        this.lastWheelAt = null;
        this.lastMotionAt = null;
        this.interactionQualityController?.cancel();
        this.scheduledFrame?.cancel();
        this.scheduledFrame = null;
        break;
      case "resume":
        this.paused = false;
        this.invalidate(ChartChange.All);
        break;
      case "rehome":
        if (payload.offscreenCanvases) {
          this.offscreenCanvases = payload.offscreenCanvases;
          const primary = payload.surfaces?.[0];
          const nextW = primary?.width ?? this.width;
          const nextH = primary?.height ?? this.height;
          const nextDpr = primary?.dpr ?? this.dpr;
          this.initPromise = this.setupSurfaces(nextW, nextH, nextDpr, payload.offscreenCanvases).then(() => {
            this.invalidate(ChartChange.All);
          });
          this.reportRejection("main:lifecycle", this.initPromise);
        }
        break;
      case "dispose":
        this.dispose();
        break;
      case "epoch-bump":
        this.clearWheelIdleTimer();
        this.lastWheelAt = null;
        this.lastMotionAt = null;
        this.interactionQualityController?.cancel();
        this.expectedNextTickSeq = null;
        this.dragging = false;
        this.crosshair.visible = false;
        break;
      case "abort":
        this.clearWheelIdleTimer();
        this.lastWheelAt = null;
        this.lastMotionAt = null;
        this.interactionQualityController?.cancel();
        this.dragging = false;
        this.crosshair.visible = false;
        break;
    }
  }

  private heatmapBucketStepSetting(): number | undefined {
    try {
      return orderbookHeatmapSettingsSource().settingsFor(this.marketId, this.panelId).bucketStep;
    } catch {
      return undefined;
    }
  }

  private framePriority(): WorkerFramePriority {
    if (this.dragging || this.lastMotionAt !== null || this.lastWheelAt !== null) {
      return "interactive";
    }
    return this.paused ? "passive" : "visible";
  }

  private scheduledPriority: WorkerFramePriority | null = null;

  private drawScheduledFrame(): void {
    this.scheduledFrame = null;
    this.scheduledPriority = null;
    this.frameUnderWay = null;
    this.renderNow(true);
    this.failedFrames = 0;
  }

  /**
   * Reports a frame that failed and, as on the main thread, draws it once more: that covers a
   * passing fault. A lasting one waits for the next change instead of failing on every frame.
   */
  private readonly onFrameError = (error: unknown): void => {
    this.endpoint.reportError("WORKER_FRAME_FAILED", "frame", error);
    if (this.disposed) return;
    if (this.frameUnderWay) {
      this.pendingChanges |= this.frameUnderWay.changes;
      this.pendingSurfaces |= this.frameUnderWay.surfaces;
    }
    if (++this.failedFrames > 1 || !this.frameUnderWay) return;
    if (!this.paused && !this.scheduledFrame) this.scheduleFrame();
  };

  private scheduleFrame(): void {
    if (this.frameScheduler) {
      const priority = this.framePriority();
      this.scheduledPriority = priority;
      const handle = this.frameScheduler.schedule(
        this,
        () => this.drawScheduledFrame(),
        priority,
        () => this.disposed || this.paused,
        this.onFrameError,
      );
      this.scheduledFrame = handle;
      if (!handle) this.scheduledPriority = null;
      return;
    }
    const remainingBudgetMs = Math.max(0, 16 - this.lastRenderDurationMs);
    this.scheduledPriority = null;
    this.scheduledFrame = scheduleWorkerFrame(() => {
      try {
        this.drawScheduledFrame();
      } catch (error) {
        this.onFrameError(error);
      }
    }, remainingBudgetMs);
  }

  private promoteScheduledFrameIfInteractive(): boolean {
    if (
      this.scheduledFrame
      && this.frameScheduler
      && this.scheduledPriority !== "interactive"
      && this.framePriority() === "interactive"
    ) {
      this.scheduleFrame();
      return true;
    }
    return false;
  }

  private scheduleInputFlushFrame(): void {
    if (
      this.disposed
      || this.paused
      || this.flushingInputs
      || !this.gpuSurface
      || !this.renderer
    ) {
      return;
    }
    if (this.scheduledFrame) {
      this.promoteScheduledFrameIfInteractive();
      return;
    }
    this.scheduleFrame();
  }

  private invalidateSurface(surfaces: number): void {
    if (this.disposed) return;
    this.pendingSurfaces |= surfaces;
    if (this.paused || this.flushingInputs) return;
    if (this.scheduledFrame) {
      this.promoteScheduledFrameIfInteractive();
      return;
    }
    this.scheduleFrame();
  }

  private invalidate(changes: number): void {
    if (this.disposed) return;
    this.pendingChanges |= changes;
    if (this.paused || this.flushingInputs) return;
    if (this.scheduledFrame) {
      this.promoteScheduledFrameIfInteractive();
      return;
    }
    this.scheduleFrame();
  }
}

export class ChartWorkerHostPool {
  private readonly panels = new Map<string, ChartWorkerPanelRuntime>();
  private readonly frameScheduler: ChartWorkerFrameScheduler;

  constructor(clock?: WorkerFrameSchedulerClock | null) {
    this.frameScheduler = new ChartWorkerFrameScheduler(clock);
  }

  getFrameScheduler(): ChartWorkerFrameScheduler {
    return this.frameScheduler;
  }

  createPanel(options: ChartWorkerPanelOptions): ChartWorkerPanelRuntime {
    const existing = this.panels.get(options.panelId);
    if (existing) {
      existing.dispose();
    }
    const userOnDispose = options.onDispose;
    let runtime: ChartWorkerPanelRuntime | undefined;
    runtime = new ChartWorkerPanelRuntime({
      ...options,
      frameScheduler: options.frameScheduler ?? this.frameScheduler,
      onDispose: () => {
        if (runtime && this.panels.get(options.panelId) === runtime) {
          this.panels.delete(options.panelId);
        }
        userOnDispose?.();
      },
    });
    this.panels.set(options.panelId, runtime);
    return runtime;
  }

  getPanel(panelId: string): ChartWorkerPanelRuntime | undefined {
    return this.panels.get(panelId);
  }

  removePanel(panelId: string): boolean {
    const existing = this.panels.get(panelId);
    if (!existing) return false;
    existing.dispose();
    this.panels.delete(panelId);
    return true;
  }

  listPanelIds(): string[] {
    return [...this.panels.keys()];
  }

  disposeAll(): void {
    for (const panel of this.panels.values()) {
      panel.dispose();
    }
    this.panels.clear();
    this.frameScheduler.dispose();
  }
}
