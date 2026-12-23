/**
 * ChartRuntime — per-panel chart lifecycle facade.
 *
 * Each chart panel owns independent rendering/data collaborators. Cohesive mutable
 * state machines live behind capability controllers; ChartRuntime preserves the
 * stable product-facing API and composes those capabilities for one panel.
 */

import { type ChartPanelState, type ChartType, type LinkGroupColor, type TpoMode } from "../../core/chartPanelState.js";
import type { AnalysisContext, AutomaticLevelsAsOf } from "../../core/analysisContext.js";
import type { AnalysisTpoProfileSnapshot, ChartAnalysisSnapshot, AnalysisSnapshotOptions } from "../../core/analysisSnapshot.js";
import { createBarCloseNotifier, type ChartRuntimeServices } from "./ChartServicePorts.js";
import {
  constrainChartTypeForMarket,
  isFootprintSyncAllowed,
  normalizeMarket,
  persistableChartTypeForMarket,
  subscribeFootprintSupport,
} from "../../core/syncAllowlist.js";
import { ChartDataPipeline, PRICE_STEP_RESOLVE_TIMEOUT_MS } from "./ChartDataPipeline.js";
import { InitialCandlePrefetch } from "./pipeline/initialCandlePrefetch.js";
import { ChartSession } from "./ChartSession.js";
import {
  acquireInteractionCanvasFocusStyle,
  configureInteractionCanvasAttributes,
  syncInteractionCanvasAriaLabel,
} from "./chartCanvasAccessibility.js";
import { requestChartPanelMaximize } from "./chartPanelFocus.js";
import { ChartInputController, isDrawingMagnetEnabled, snapPriceToOhlc, WEAK_MAGNET_THRESHOLD_PX, type ChartInputHost } from "./ChartInputController.js";
import { captureRawSource, resolveRawCursor } from "./rawViewContract.js";
import { View } from "../../core/engine/view.js";
import { FootprintRenderer } from "../../core/render/footprintRenderer.js";
import { Overlay } from "../../core/render/overlay.js";
import type { Crosshair } from "../../core/render/overlay.js";
import {
  InteractionQualityController,
  type InteractionQualityPolicy,
} from "../../core/render/interactionQuality.js";
import { ChartChange, ChartSurfaceDirty } from "../../core/render/scene/chartScene.js";
import { onExtendedDrawingToolsLoaded } from "../drawings/extendedDrawingToolsLoader.js";
import { TIMEFRAMES, resolveTimeframeSpec } from "../../core/timeframes.js";
import { bucketEnd, bucketStart } from "../../core/time.js";
import type { HigherTimeframe } from "../indicators/higherTimeframeOhlc.js";
import type { NakedPocLevel } from "../../core/analysis/nakedPoc.js";
import type { ReplaySnapshot } from "../replay/replayController.js";
import { chartHost } from "./chartHost.js";
import { drawIndicatorPaneBackground } from "../indicators/IndicatorManager.js";
import { indicatorDataSource, tryIndicatorDataSource } from "../indicators/indicatorDataSource.js";
import { INDICATOR_WARMUP_MAX_BARS } from "./historyWindowPolicy.js";
import type { OpenInterestRequestInput, OpenInterestSeriesState } from "../indicators/metricContracts.js";
import {
  incrementPerformanceCounter,
  measurePerformance,
  recordTelemetryMark,
} from "../../core/performanceTelemetry.js";
import { isLoadTraceEnabled } from "../../core/loadTrace.js";
import type { ChartMemoryDiagnostics, ChartMemoryPeakTracker } from "./chartMemoryDiagnostics.js";
import type { IndicatorInstance, IndicatorPaneScaleMode } from "../indicators/types.js";
import { footprintVisiblePriceRange } from "../../core/model/footprintAutoscale.js";
import { TimeScaleViewportController } from "../controllers/timeScaleViewportController.js";
import {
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
  type CandlestickStyle,
  type ChartViewConfig,
  type FootprintCellData,
  type TpoBracketSize,
  type TpoMarkerSettings,
  type TpoLayoutSettings,
  type ResolvedTpoOrderFlowProfileSettings,
  type TpoOrderFlowProfileSettings,
  type TpoPriceView,
  type TpoProfilePeriod,
  type SessionWindow,
} from "../../core/settings.js";
import { normalizeSessionWindows, sessionWindowsKey } from "../../core/analysis/sessionWindows.js";
import { TimeScaleModel } from "../../core/model/timeScale.js";
import type { ChartCaptureReadiness } from "./captureReadiness.js";
import { evaluateChartDataState, type ChartDataState } from "./chartDataState.js";
import { getChartWebGl2Context, type NativeChartCapture } from "./nativeCapture.js";
import { createGpuSurface, createGpuSurfaceAsync } from "../../core/gpu/selectBackend.js";
import { isWebGpuSupported, normalizeHeatmapStorage, onGpuSettingsChange, readGpuSettings, type HeatmapStorageMode } from "../../core/gpu/gpuSettings.js";
import type { GpuSurface } from "../../core/gpu/gpuBackend.js";
import {
  resolveChartDisplayOptions,
  sameChartDisplayOptions,
  type ResolvedChartDisplayOptions,
} from "../../core/model/chartDisplayOptions.js";
import { ChartReplayCoordinator } from "./ChartReplayCoordinator.js";
import { ChartCaptureCoordinator } from "./ChartCaptureCoordinator.js";
import { ChartAnalysisBridge } from "./ChartAnalysisBridge.js";
import { ChartHistoryController } from "./ChartHistoryController.js";
import { ChartSyncController } from "./ChartSyncController.js";
import { ChartRenderCoordinator } from "./ChartRenderCoordinator.js";
import type { ChartRenderPriority } from "./globalRenderScheduler.js";
import { ChartIndicatorController } from "./ChartIndicatorController.js";
import { ChartMagnetController, type MagnetSnapTarget } from "./ChartMagnetController.js";
import { ChartHeatmapGpuCoordinator, type HeatmapGpuRenderFrame } from "./ChartHeatmapGpuCoordinator.js";
import { ChartLevelContextController } from "./ChartLevelContextController.js";
import { buildChartAnalysisSnapshot, copyAnalysisSnapshot, countClosedBars } from "./analysisSnapshot.js";
import { decideLiveSameBarAutoFit, type LiveAutoFitSnapshot } from "./liveAutoFit.js";
import { buildTpoProfileGroups, effectiveTpoBracketMs, tpoRecentProfilesStartIndex } from "../../core/analysis/tpoProfile.js";
import {
  HorizontalViewMemory,
  applyBarSpacingAt,
  chooseHorizontalAnchor,
  horizontalViewModeOf,
  horizontalViewsKey,
  latestRightOffsetBars,
  recentRangeBarSpacing,
  tpoFirstEntryProfileCount,
  type ChartHorizontalViews,
  type HorizontalViewMode,
} from "../../core/engine/horizontalViewModes.js";
import { calculateTpoSessionOrderFlowProfile } from "../../core/analysis/tpoOrderFlowProfile.js";
import { tOr } from "../../core/chartLocaleFallbacks.js";
import type { OrderbookHeatmapOverlay, LiveHeatmapTailEvent } from "../orderbook/heatmapOverlay.js";
import type { OrderbookHeatmapRuntimeStatus } from "../orderbook/heatmapContracts.js";
import type { BookProfileSettings, BookProfileSnapshot } from "../orderbook/bookProfileContracts.js";
import type { BookProfileController } from "../orderbook/bookProfileController.js";
import { loadedOptionalModule, loadOptionalModule, requestOptionalModule, type OptionalModule } from "./optionalModules.js";
import { orderbookHeatmapSettingsSource } from "../orderbook/heatmapSettingsSource.js";
import { isOrderbookHeatmapMarket } from "../../core/orderbookHeatmap/settings.js";
import {
  resolveHeatmapPaletteUpdate,
  type HeatmapPaletteDefinition,
  type HeatmapPaletteInput,
} from "../../core/orderbookHeatmap/heatmapPalette.js";
import type { HeatmapGpuCellFrame } from "./heatmap/gpu/heatmapGpuRenderer.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import type { FootprintBar } from "../../core/types.js";
import { drawingIsAvailableAsOf, type Drawing } from "../../core/drawingTypes.js";
import { normalizeFixedRangeOrderFlowProfileSettings } from "../../core/orderFlowProfileSettings.js";
import { footprintCellConsumers, type FootprintCellConsumer } from "../../core/footprintCellDemand.js";
import { indicatorReadsFootprintCells } from "../indicators/registry.js";
import { abortableDelay } from "./abortableDelay.js";
import { chartDataSource } from "./chartDataSource.js";
import type { ChartTradeBarController, ChartTradeBarHost, TradeBarStatus } from "./ChartTradeBarController.js";
import { formatBarType, panelTradeBarType, parseBarType, type TradeBarType } from "../../core/tradeBars/barType.js";
import { loadedTradeBarModules } from "../../core/tradeBars/tradeBarModules.js";
import { loadChartTradeBarModules } from "./tradeBarModuleLoader.js";
import type { ChartSurfaceModel } from "./chartSurfaceModel.js";

export type { MagnetSnapTarget, HeatmapGpuRenderFrame, OrderbookHeatmapRuntimeStatus };

export interface ChartRuntime {
  /**
   * Applies a panel state. Indicators and `horizontalViews` are compared by content, not by
   * reference: an equal copy changes nothing, and an edited object is applied even when it is the
   * same object as last time.
   */
  updateState(next: ChartPanelState): void;
  getState(): ChartPanelState;
  getAnalysisSnapshot(options?: AnalysisSnapshotOptions): ChartAnalysisSnapshot;
  /** Invalidate or push live tail orderbook heatmap data. */
  invalidateOrderbookHeatmapLiveTail?(event?: LiveHeatmapTailEvent): void;
  /** Read-only orderbook heatmap loading/error/source-coverage status for this chart panel. */
  getOrderbookHeatmapStatus?(): OrderbookHeatmapRuntimeStatus;
  /** Subscribe to orderbook heatmap status transitions for this chart panel. */
  subscribeOrderbookHeatmapStatus?(listener: (status: OrderbookHeatmapRuntimeStatus) => void): () => void;
  /** Order book profile snapshot drawn on the chart (`null` clears it). Off until enabled in settings. */
  setBookProfile?(snapshot: BookProfileSnapshot | null): void;
  /** Merge order book profile settings; `enabled: true` loads and shows the profile. */
  setBookProfileSettings?(settings: Partial<BookProfileSettings>): void;
  getBookProfileSettings?(): Partial<BookProfileSettings>;
  /**
   * Indicator warm-up (CE #541), off by default. On: the chart loads OHLC-only history to the left
   * for the visible indicators' warm-up, does not draw their unwarmed values and labels them.
   */
  setIndicatorWarmup?(enabled: boolean): void;
  getIndicatorWarmup?(): boolean;
  /**
   * Draws the orderbook heatmap with a custom palette given as data: 2-16
   * stops `[position, r, g, b, alpha]` with strictly increasing positions from
   * 0 to 1. Returns false and keeps the current palette when the input is
   * invalid; `null` returns to the settings palette. GPU paths re-upload one
   * LUT texture and compile no shader (CE #540).
   */
  setHeatmapPalette?(input: HeatmapPaletteInput | null): boolean;
  /**
   * WebGL2 heatmap storage (CE #566). Hosts normally set it through
   * `GpuSettings.heatmapStorage`; `"runs"` turns the data-texture path off.
   */
  setHeatmapStorage?(mode: HeatmapStorageMode): void;
  getHeatmapStorage?(): HeatmapStorageMode;
  /**
   * True when something on the chart reads footprint cells (CE #549): a footprint chart type,
   * the TPO order flow profile, a cell-reading indicator or drawing, the drawing magnet while
   * drawing, replay, an analysis snapshot or the host's own analysis.
   */
  needsFootprintCells?(): boolean;
  /** The cell readers behind `needsFootprintCells()`, for diagnostics; empty when none. */
  getFootprintCellConsumers?(): FootprintCellConsumer[];
  /**
   * Cell deferral (CE #549), on by default: when nothing reads cells, a two-phase history load
   * stops after the candles, and cells load for the visible range once a reader appears.
   * `false` loads all cells as before; turning it off loads the cells still deferred.
   */
  setDeferFootprintCells?(enabled: boolean): void;
  getDeferFootprintCells?(): boolean;
  /**
   * Bars the chart holds now, the open bar included. During replay this is the replayed part.
   * Unlike `getAnalysisSnapshot()` it reads no footprint cells and works during replay.
   */
  getBarCount?(): number;
  activate(): void;
  deactivate(): void;
  setPanelPriority(priority: ChartRenderPriority): void;
  getPanelPriority(): ChartRenderPriority;
  setPartialTailRedrawEnabled(enabled: boolean): void;
  isPartialTailRedrawEnabled(): boolean;
  setInteractionQuality(option: ChartInteractionQualityOption): void;
  getInteractionQualityController(): InteractionQualityController | null;
  refreshHostLifecycle(): void;
  /** Re-read `ChartHost.displayOptions()` and re-lay the chart out when the answer changed. */
  refreshDisplayOptions(): void;
  dispose(): void;
  onStateChange?: (next: ChartPanelState) => void;

  startReplay(): void;
  replayPlay(): void;
  replayPause(): void;
  replayStep(): void;
  replaySetSpeed(speed: number): void;
  replaySeek(time: number): void;
  replaySelectFirst(): void;
  replaySelectRandom(): void;
  exitReplay(): void;
  getReplaySnapshot(): ReplaySnapshot | null;
  onReplayState?: (snap: ReplaySnapshot | null) => void;
  subscribeReplayState(cb: (snap: ReplaySnapshot | null) => void): () => void;
  applyExternalReplay(snapshot: ReplaySnapshot | null): void;
  /**
   * Runtime diagnostics. With `{ memory: true }` the result also carries per-resource memory
   * estimates and their peaks; they are computed from counters only on such a call. The memory
   * module loads on the first such call (CE #574), so `memory` is undefined until it has
   * arrived; `requestMemoryDiagnostics()` waits for it.
   */
  getDiagnostics(options?: { memory?: boolean }): {
    disposed: boolean;
    replayActive: boolean;
    gpuBackend: string | null;
    heatmap: ReturnType<ChartHeatmapGpuCoordinator["getDiagnostics"]>;
    heatmapRaster: ReturnType<OrderbookHeatmapOverlay["getRasterDiagnostics"]> | null;
    memory?: ChartMemoryDiagnostics;
  };
  /** Forget the memory peaks reported by `getDiagnostics({ memory: true })`. */
  resetMemoryPeaks(): void;
  /**
   * Memory estimates and peaks, loading the memory module first if needed (CE #574). Same
   * result and options as the worker bridge's `requestMemoryDiagnostics`.
   */
  requestMemoryDiagnostics(options?: { resetPeaks?: boolean }): Promise<ChartMemoryDiagnostics>;
  invalidate(changes?: ChartChange): void;
  getNpocLevels(): readonly NakedPocLevel[];
  subscribeNpoc(listener: () => void): () => void;
  getReplayAutomaticLevels(): AutomaticLevelsAsOf | null;

  getPriceStep(): number;
  getCaptureReadiness(): ChartCaptureReadiness;
  /** OHLC correctness, footprint completeness and freshness as separate states (#314). */
  getDataState(now: number, transportOffline: boolean): ChartDataState;
  subscribeCaptureReadiness(cb: (snapshot: ChartCaptureReadiness) => void): () => void;
  captureNativePng(): Promise<NativeChartCapture>;
  setPriceStep(step: number | null): Promise<void>;
  /** `preserveViewport` keeps the user's pan/zoom (background refreshes). */
  refreshHistory(rebuildKlines?: boolean, options?: { preserveViewport?: boolean }): Promise<void>;
  cancelMaintenanceRefresh(): void;
  refreshDay(dayTs: number): void;
  focusTradingDay(dayStart: number): Promise<void>;
  resetPriceScale(): void;
  resetTimeScale(): void;
  resetAllScales(): void;
  goLatest(): void;
  togglePriceAutoScale(): boolean;
  togglePriceScaleMode(): ChartPanelState["scaleMode"];
  isPriceAutoScale(): boolean;
  isLogScale(): boolean;
  refreshAutoScale(): void;
  resetIndicatorPaneScale(paneId: string): boolean;
  toggleIndicatorPaneAutoScale(paneId: string): boolean;
  toggleIndicatorScaleModeFromControl(paneId: string): IndicatorPaneScaleMode | null;
  toggleIndicatorAutoCapFullScaleFromControl(paneId: string): boolean | null;
  toggleIndicatorPanes(): void;
  togglePanelMaximize(): void;

  getVisibleTimeRange(): { from: number; to: number } | null;
  setVisibleTimeRange(range: { from: number; to: number }): void;
  subscribeVisibleRangeChange(cb: (r: { from: number; to: number }) => void): () => void;
  subscribeCrosshairMove(cb: (e: { time: number | null; price: number | null }) => void): () => void;
  subscribeTimeframeChange(cb: (tf: string) => void): () => void;
  subscribeMarketChange(cb: (market: string) => void): () => void;
  showSyncCrosshair(time: number): void;
  hideSyncCrosshair(): void;
  applyExternalTimeframe(timeframe: string): void;
  applyExternalMarket(market: string): void;
  adoptReplayClock(): void;
  setLinkGroup(color: LinkGroupColor | null): void;
  subscribeLinkGroupChange(cb: (previous: LinkGroupColor | undefined) => void): () => void;

  setChartType(type: ChartType): void;
  setCellData(mode: FootprintCellData): void;
  setTpoMode(mode: TpoMode): void;
  setTpoProfilePeriod(period: TpoProfilePeriod): void;
  /**
   * User session windows (UTC ms) for the TPO `"session"` period and session-mode volume
   * profiles. The host builds them; `null` clears them. Runtime input, not saved in the panel state.
   */
  setSessionWindows(windows: readonly SessionWindow[] | null): void;
  getSessionWindows(): readonly SessionWindow[] | null;
  setTpoBracketSize(size: TpoBracketSize): void;
  setTpoPriceView(view: TpoPriceView): void;
  getTpoPriceView(): TpoPriceView;
  setTpoOrderFlowProfile(profile: Partial<TpoOrderFlowProfileSettings>): void;
  getTpoOrderFlowProfile(): ResolvedTpoOrderFlowProfileSettings;
  /** Candlestick sub-mode (CE #534). Saved per panel; only a candlestick chart draws it. */
  setCandleStyle(style: CandlestickStyle): void;
  getCandleStyle(): CandlestickStyle;
  /**
   * Bar type of the panel (CE #533): `"time"` (default), `"tick:N"`, `"volume:V"` or
   * `"range:R"`. Candlestick and footprint charts draw tick, volume and range bars; other
   * chart types keep time bars and report `"time"` here.
   */
  getBarType(): string;
  /** Sets the bar type; returns false (and changes nothing) for a value the backend would reject. */
  setBarType(barType: string): boolean;
  /** Trade-bar history state (CE #533): `unsupported` when the backend endpoint is off. */
  getTradeBarStatus(): TradeBarStatus;
  /** TPO single print / poor high-low / Initial Balance markers (CE #535); partial updates merge. */
  setTpoMarkers(markers: Partial<TpoMarkerSettings>): void;
  getTpoMarkers(): Required<TpoMarkerSettings>;
  /** OFP/TPO gap and OFP width share (CE #531). Saved per panel; partial updates merge. */
  setTpoLayout(layout: Partial<TpoLayoutSettings>): void;
  getTpoLayout(): Required<TpoLayoutSettings>;
  /** Saved horizontal zoom per view, the current view included (CE #531). */
  getHorizontalViews(): ChartHorizontalViews;
  mergeTpoProfileLeft(sessionStart: number): boolean;
  undoTpoProfileMerges(sessionStarts: readonly number[]): boolean;
  listIndicators(): IndicatorInstance[];
  setIndicatorVisible(id: string, visible: boolean): void;
  removeIndicator(id: string): void;
  openIndicatorSettings(id: string): void;
}

export type ChartInteractionQualityOption = boolean | Partial<InteractionQualityPolicy>;

export interface MountChartRuntimeOptions {
  readonly panelPriority?: ChartRenderPriority;
  readonly useGlobalScheduler?: boolean;
  readonly partialTailRedrawEnabled?: boolean;
  readonly interactionQuality?: ChartInteractionQualityOption;
  /**
   * Defer footprint cells while nothing on the chart reads them (CE #549). Default `true`;
   * `false` keeps loading every cell with the candles. See `ChartRuntime.setDeferFootprintCells`.
   */
  readonly deferFootprintCells?: boolean;
}

export interface ChartMountHandle {
  dispose(): void;
  updateState(next: ChartPanelState): void;
  setPanelPriority?(priority: ChartRenderPriority): void;
  setPartialTailRedrawEnabled?(enabled: boolean): void;
  setInteractionQuality?(option: ChartInteractionQualityOption): void;
  /** Same contract as `ChartRuntime.setHeatmapPalette`; a palette set before the chart is ready applies when it mounts. */
  setHeatmapPalette?(input: HeatmapPaletteInput | null): boolean;
}

/** Least deferred-cell buffer on each side of the visible range, in bars (CE #549). */
const FOOTPRINT_DEMAND_MIN_BUFFER_BARS = 50;

function indicatorsKey(instances: readonly IndicatorInstance[] | undefined): string {
  return JSON.stringify(instances ?? []);
}

class ChartRuntimeImpl implements ChartRuntime, ChartInputHost {
  state: ChartPanelState;
  readonly svc: ChartRuntimeServices;
  readonly pipeline: ChartDataPipeline;
  readonly session: ChartSession;
  readonly view: View;
  readonly overlay: Overlay;
  readonly timeViewport: TimeScaleViewportController;
  readonly panelId: string;

  private renderer: FootprintRenderer;
  private readonly indicatorController: ChartIndicatorController;
  private readonly renderCoordinator: ChartRenderCoordinator;
  private readonly panelRoot: HTMLElement;
  private _lastKnownSize: { width: number; height: number } | null = null;
  private readonly surface: ChartSurfaceModel;
  private currentGpuSurface: GpuSurface;
  private readonly ownedElements: readonly HTMLElement[];
  private readonly _hook: HTMLElement;
  private readonly interactionCanvas: HTMLCanvasElement;
  private readonly crosshair: Crosshair;
  /** What `ChartHost.displayOptions()` last answered, resolved; WebGL attributes only apply at mount. */
  displayOptions: ResolvedChartDisplayOptions;
  private disposeInput: () => void = () => undefined;
  private disposeExtendedDrawingsListener: () => void = () => undefined;
  private disposeDebugGlobals: (() => void) | null = null;
  private focusStyleDocument: Document | null = null;
  private releaseFocusStyle: () => void = () => undefined;
  private initialPlacementRafId: number | null = null;
  private disposed = false;
  /** Indicator warm-up mode (CE #541); off by default. */
  private indicatorWarmupEnabled = false;
  /** Footprint cell deferral (CE #549); on by default. */
  private deferFootprintCellsEnabled = true;
  /** Set once the host asked for an analysis snapshot; the snapshot reports cell profiles. */
  private analysisSnapshotRequested = false;
  /** Set once the temporary modifier magnet snapped a drawing point; it reads bar cell POCs. */
  private temporaryMagnetUsed = false;
  private footprintDemandQueued = false;
  private indicatorDataSyncQueued = false;
  private unsubscribeHigherTimeframeCandles: (() => void) | null = null;
  private htfNextRolloverAt: Record<HigherTimeframe, number | null> = {
    daily: null,
    weekly: null,
  };
  private visibilityDocument: Document | null = null;
  private readonly onVisibilityChange = (): void => {
    const doc = this.visibilityDocument ?? this.panelRoot.ownerDocument;
    if (doc?.visibilityState !== "visible" || this.disposed) return;
    this.checkHigherTimeframeRollover();
  };
  /** Aborted on dispose so background waits started for this chart end with it. */
  private readonly disposal = new AbortController();
  private disposeFootprintSupport: (() => void) | null = null;
  /**
   * The chart type the user (or the saved layout) asked for. `state.chartType` is what the
   * market can show right now; before the server has reported footprint support for a
   * market outside the built-in list that is a temporary candlestick, which must neither
   * be saved nor outlive the server saying footprint is allowed.
   */
  private requestedChartType: ChartType;
  private orderbookHeatmap: OrderbookHeatmapOverlay | null = null;
  /**
   * Order book profile (CE #537). Its controller module loads the first time the host enables
   * the profile (CE #574); until then the settings and the latest snapshot wait here.
   */
  private bookProfile: BookProfileController | null = null;
  private bookProfileSettings: Partial<BookProfileSettings> = {};
  private bookProfileSnapshot: BookProfileSnapshot | null = null;
  /** Created with the memory module on first use (CE #574). */
  private memoryPeaks: ChartMemoryPeakTracker | null = null;
  private orderbookHeatmapPromise: Promise<OrderbookHeatmapOverlay | null> | null = null;
  private orderbookHeatmapFactory: (() => Promise<OrderbookHeatmapOverlay | null>) | null = null;
  /** Validated custom heatmap palette (CE #540); applied to the overlay when it loads. */
  private heatmapCustomPalette: HeatmapPaletteDefinition | null = null;
  private readonly pendingHeatmapTailEvents: Array<LiveHeatmapTailEvent | undefined> = [];
  private readonly heatmapStatusListeners = new Map<(status: OrderbookHeatmapRuntimeStatus) => void, () => void>();
  private heatmapSettingsUnsub: (() => void) | null = null;
  private readonly tpoMergeLeftSessionStarts = new Set<number>();
  /** Candle-family and TPO bar spacing, kept apart (CE #531). */
  private readonly horizontalViews = new HorizontalViewMemory();
  /** Content of the saved zoom and the indicators this chart last took over; see `ChartPanelState`. */
  private appliedHorizontalViewsKey: string;
  private appliedIndicatorsKey: string;
  /** Bumped by every `setPriceStep` call, so an older pending lookup cannot apply its answer. */
  private priceStepRequest = 0;
  private sessionWindows: readonly SessionWindow[] | null = null;
  private lastAutoFitSnapshot: LiveAutoFitSnapshot | null = null;
  private lastAutoFitCache: {
    from: number;
    to: number;
    seriesRevision: number;
    areaHeight: number;
    priceScaleMode: string;
    priceTop: number;
    pricePerPx: number;
    marginTop: number;
    marginBottom: number;
    offsetX: number;
  } | null = null;
  private analysisSelectionGeneration = 0;
  private hostActive = true;
  /** Set once construction is done: from then on every non-interaction invalidation refreshes the test hook. */
  private hookFollowsInvalidation = false;
  /** One hook refresh per task: a burst of invalidations (wheel, pan, live tick) collapses into one write. */
  private hookUpdateQueued = false;

  private lastAnalysisSnapshotCache: {
    readonly snapshot: ChartAnalysisSnapshot;
    readonly market: string;
    readonly timeframe: string;
    readonly intervalMs: number;
    readonly seriesRevision: number;
    readonly seriesResetEpoch: number;
    readonly closedCount: number;
    readonly selectionGeneration: number;
    readonly analysisSignature: string;
    readonly drawingsSignature: string;
    readonly indicatorsSignature: string;
    readonly tpoSignature: string;
    readonly timeRangeFrom: number | undefined;
    readonly timeRangeTo: number | undefined;
    readonly priceRangeLow: number | undefined;
    readonly priceRangeHigh: number | undefined;
    readonly optionsSignature: string;
  } | null = null;
  private readonly replayCoordinator: ChartReplayCoordinator;
  private readonly captureCoordinator: ChartCaptureCoordinator;
  private readonly analysisBridge: ChartAnalysisBridge;
  private readonly historyController: ChartHistoryController;
  /** Loads with the trade-bar modules the first time this panel uses trade bars (CE #533). */
  private tradeBarController: ChartTradeBarController | null = null;
  private tradeBarControllerLoad: Promise<ChartTradeBarController | null> | null = null;
  /** Status reported while the controller has not loaded. */
  private tradeBarStatusBeforeController: TradeBarStatus = { mode: "time" };
  private readonly syncController: ChartSyncController;
  private readonly magnetController: ChartMagnetController;
  private readonly heatmapGpuCoordinator: ChartHeatmapGpuCoordinator;
  private readonly levelContextController: ChartLevelContextController;
  private readonly hookAttrCache = new Map<string, string>();
  private lastSeriesTailSig: string | null = null;
  private lastSeriesTailJson: string = "[]";
  private pendingFirstCandleMark = false;
  private magnetPocCache = new WeakMap<
    FootprintBar,
    { cellRevision: number; priceStep: number; cellsSize: number; pocPrice: number | null }
  >();
  private magnetAnchorCache: {
    listRef: readonly Drawing[] | null;
    revision: number | null;
    market: string;
    asOfTime: number | undefined;
    anchors: Array<{ time: number; price: number; drawingId: string }>;
  } | null = null;
  private readonly oiRequestStates = new Map<string, { key: string; gen: number }>();
  private panelPriority: ChartRenderPriority;
  private interactionQualityController: InteractionQualityController | null = null;

  activeMagnetSnap: MagnetSnapTarget | null = null;

  private pruneOiRequestStates(): void {
    if (this.oiRequestStates.size === 0) return;
    const drawings = this.analysisContextForChart().drawings;
    if (!drawings) {
      this.oiRequestStates.clear();
      return;
    }
    for (const drawingId of this.oiRequestStates.keys()) {
      if (!drawings.findDrawingById?.(drawingId)) {
        this.oiRequestStates.delete(drawingId);
      }
    }
  }

  private createFrvpOiUpdateCallback(drawingId: string, requestKey: string): () => void {
    const prev = this.oiRequestStates.get(drawingId);
    const gen = prev && prev.key === requestKey ? prev.gen : (prev?.gen ?? 0) + 1;
    if (!prev || prev.key !== requestKey) {
      this.oiRequestStates.set(drawingId, { key: requestKey, gen });
    }
    const capturedMarket = this.state.market;
    const capturedTimeframe = this.state.timeframe;
    return () => {
      if (this.disposed) return;
      if (this.state.market !== capturedMarket || this.state.timeframe !== capturedTimeframe) return;
      const currentState = this.oiRequestStates.get(drawingId);
      if (!currentState || currentState.gen !== gen) return;
      const drawing = this.analysisContextForChart().drawings?.findDrawingById?.(drawingId);
      if (!drawing) {
        this.oiRequestStates.delete(drawingId);
        return;
      }
      if (!drawing.visible || drawing.market !== capturedMarket || drawing.points.length < 2) return;
      const settings = normalizeFixedRangeOrderFlowProfileSettings(drawing as unknown as Record<string, unknown>);
      if (settings.profileMetric !== "oi-delta") return;
      const asOfTime = this.replayCoordinator?.getSnapshot()?.virtualTime;
      if (!drawingIsAvailableAsOf(drawing, asOfTime)) return;
      const from = Math.min(drawing.points[0].time, drawing.points[1].time);
      const to = Math.max(drawing.points[0].time, drawing.points[1].time);
      const left = this.view.xOfIndex(this.pipeline.series.indexOfTime(from));
      const right = this.view.xOfIndex(this.pipeline.series.indexOfTime(to)) + this.view.colWidth;
      if (!Number.isFinite(left) || !Number.isFinite(right)) return;
      if (right < this.view.area.left || left > this.view.area.left + this.view.area.width) return;
      this.session.invalidateSurface(ChartSurfaceDirty.Annotation);
    };
  }

  get heatmapTexturePrototypeEnabled(): boolean {
    return this.heatmapGpuCoordinator.isHeatmapTexturePrototypeEnabled();
  }
  set heatmapTexturePrototypeEnabled(enabled: boolean) {
    this.heatmapGpuCoordinator.setHeatmapTexturePrototypeEnabled(enabled);
    this.setHookAttr("data-heatmap-path", this.heatmapGpuCoordinator.getDiagnostics().heatmapPath);
  }

  get heatmapGpuFrame(): unknown {
    return this.heatmapGpuCoordinator.getFrame();
  }

  getHeatmapGpuDiagnostics() {
    return this.heatmapGpuCoordinator.getDiagnostics();
  }

  get npocMarket(): string | null {
    return this.levelContextController.npocMarket;
  }
  set npocMarket(val: string | null) {
    this.levelContextController.npocMarket = val;
  }

  get npocLevels(): NakedPocLevel[] {
    return this.levelContextController.npocLevels;
  }
  set npocLevels(val: NakedPocLevel[]) {
    this.levelContextController.npocLevels = val;
  }

  private setPanelState(next: ChartPanelState): void {
    const prev = this.state;
    // A host that hands in saved zoom (a layout being applied) replaces the memory; a state
    // without the field leaves it alone.
    if (next.horizontalViews !== undefined) {
      const key = horizontalViewsKey(next.horizontalViews);
      if (key !== this.appliedHorizontalViewsKey) {
        this.horizontalViews.load(next.horizontalViews);
        this.appliedHorizontalViewsKey = key;
      }
    }
    const fromMode = horizontalViewModeOf(prev.chartType ?? settings.chartType);
    const toMode = horizontalViewModeOf(next.chartType ?? settings.chartType);
    const switched = fromMode !== toMode && this.switchHorizontalMode(fromMode, toMode, next);
    this.state = switched ? { ...next, horizontalViews: this.horizontalViews.snapshot() } : next;
    if (switched) this.appliedHorizontalViewsKey = horizontalViewsKey(this.state.horizontalViews);
    if (switched) {
      // The price axis follows the new view with the state already in place.
      this._autoFit();
      this.session?.invalidate(ChartChange.Viewport);
    }
    syncInteractionCanvasAriaLabel(this.interactionCanvas, this.state);
  }

  /**
   * Candle-family <-> TPO switch (CE #531): keep the outgoing view's bar spacing, restore the
   * incoming one's around the time anchor, and fit the latest profiles on the first TPO entry.
   * The price axis and its autoscale state carry over unchanged.
   */
  private switchHorizontalMode(from: HorizontalViewMode, to: HorizontalViewMode, next: ChartPanelState): boolean {
    const series = this.pipeline.series;
    const total = series.length;
    if (total <= 0 || !(this.view.area.width > 1)) return false;
    const followLatest = this.timeViewport.followsLatest();
    const anchor = chooseHorizontalAnchor(this.view, {
      cursorX: this.crosshair.visible ? this.crosshair.x : null,
      followLatest,
    });
    const intervalMs = this.pipeline.intervalMs;
    const restored = this.horizontalViews.switchMode(this.view, from, to, anchor.x, intervalMs);
    if (!restored && to === "tpo") {
      const period = next.tpoProfilePeriod ?? settings.tpoProfilePeriod;
      const count = tpoFirstEntryProfileCount(period);
      const first = count === null ? null : tpoRecentProfilesStartIndex(
        series.listReadonly(), period, count, this.tpoMergeLeftSessionStarts, this.sessionWindows ?? undefined,
      );
      if (first !== null) {
        const rightPad = followLatest
          ? latestRightOffsetBars(this.view, total)
          : this.view.timeScaleOptions.latestBarRightPaddingBars;
        const spacing = recentRangeBarSpacing(this.view, first, total, rightPad);
        if (spacing !== null) applyBarSpacingAt(this.view, spacing, anchor.x);
      }
    }
    this.timeViewport.syncAfterViewModeSwitch(total);
    return true;
  }

  private syncFocusStyle(): void {
    const nextDoc = this.panelRoot.ownerDocument;
    if (nextDoc === this.focusStyleDocument) return;
    this.releaseFocusStyle();
    this.focusStyleDocument = nextDoc;
    this.releaseFocusStyle = acquireInteractionCanvasFocusStyle(nextDoc, this.panelRoot);
  }

  private isDebugHookEnabled(): boolean {
    return chartHost().exposeDebugGlobals() || isLoadTraceEnabled();
  }

  private setHookAttr(name: string, value: string): void {
    if (this.hookAttrCache.get(name) === value) return;
    this.hookAttrCache.set(name, value);
    this._hook.setAttribute(name, value);
  }

  onStateChange?: (next: ChartPanelState) => void;

  constructor(
    initialState: ChartPanelState,
    services: ChartRuntimeServices,
    gpuCanvas: HTMLCanvasElement,
    annotationCanvas: HTMLCanvasElement,
    interactionCanvas: HTMLCanvasElement,
    gl: WebGL2RenderingContext | null,
    annotationCtx2d: CanvasRenderingContext2D,
    interactionCtx2d: CanvasRenderingContext2D,
    panelRoot: HTMLElement,
    surface: ChartSurfaceModel,
    pipeline: ChartDataPipeline,
    panelId: string,
    hook: HTMLElement,
    display: ResolvedChartDisplayOptions,
    gpuSurface: GpuSurface,
    mountOptions?: MountChartRuntimeOptions,
  ) {
    this.panelPriority = mountOptions?.panelPriority ?? "active";
    this.requestedChartType = initialState.chartType ?? settings.chartType;
    this.state = {
      ...initialState,
      chartType: constrainChartTypeForMarket(initialState.market, this.requestedChartType),
    };
    this.svc = services;
    this.pipeline = pipeline;
    this.panelRoot = panelRoot;
    this.surface = surface;
    this.currentGpuSurface = gpuSurface;
    this.panelId = panelId;
    this._hook = hook;
    this.ownedElements = [hook, gpuCanvas, annotationCanvas, interactionCanvas];
    this.disposeFootprintSupport = subscribeFootprintSupport((market, allowed) => {
      if (market !== normalizeMarket(this.state.market)) return;
      this.enforceChartTypePolicy();
      // The server allowlisted a market whose history was read candle-only from Binance
      // (the /markets catalog can land after the first load starts): load its footprint.
      if (allowed && this.pipeline.activeHistoryCandlesOnly && !this.disposed) {
        void this.refreshHistory(false, { preserveViewport: true }).catch(() => undefined);
      }
    });

    const crosshair: Crosshair = { x: 0, y: 0, visible: false };
    this.interactionCanvas = interactionCanvas;
    this.syncFocusStyle();
    configureInteractionCanvasAttributes(this.interactionCanvas, this.state);
    this.crosshair = crosshair;
    this.displayOptions = display;
    this.view = new View(display.timeScale, display.layout);
    this.view.setScaleMode(initialState.scaleMode);
    this.timeViewport = new TimeScaleViewportController(this.view);
    this.horizontalViews.load(initialState.horizontalViews);
    this.appliedHorizontalViewsKey = horizontalViewsKey(initialState.horizontalViews);
    this.appliedIndicatorsKey = indicatorsKey(this.state.indicators);
    this.renderer = new FootprintRenderer(gpuSurface);

    const series = this.pipeline.series;
    this.indicatorController = new ChartIndicatorController({
      ownerDocument: panelRoot.ownerDocument,
      root: panelRoot,
      initial: this.state.indicators,
      onChange: (instances) => {
        if (this.disposed) return;
        this.appliedIndicatorsKey = indicatorsKey(instances);
        this.setPanelState({ ...this.state, indicators: instances });
        this.emitStateChange();
        this.renderCoordinator?.applyConfig(this.chartViewConfig());
        chartHost().indicatorsChanged();
        this.scheduleIndicatorDataSync();
      },
      onLayoutChange: () => {
        this._layoutFromCurrentSize();
        // Lazy definitions report in here once loaded; their data needs count from then on.
        this.scheduleIndicatorDataSync();
      },
      onInvalidate: (changes) => this.session.invalidate(changes),
      getChartContext: () => ({
        asOfTime: this.replayCoordinator?.getSnapshot()?.virtualTime,
        market: this.state.market,
        timeframe: this.state.timeframe,
        intervalMs: this.pipeline.intervalMs,
        ...(this.indicatorWarmupEnabled ? { indicatorWarmup: true } : {}),
        ...(this.sessionWindows ? { sessionWindows: this.sessionWindows } : {}),
        ...(this.pipeline.tradeBarMode ? { barType: formatBarType(this.pipeline.tradeBarMode) } : {}),
      }),
      queuePriceLabel: (price, text, color, priority) => this.overlay.queuePriceAxisLabel(price, text, color, priority),
      headers: surface.indicatorHeaders,
    });

    const fetchOrderbookHeatmap = services.fetchOrderbookHeatmap?.bind(services);
    const subscribeHeatmapLiveTail = services.subscribeOrderbookHeatmapLiveTail?.bind(services);
    this.orderbookHeatmapFactory = fetchOrderbookHeatmap || subscribeHeatmapLiveTail
      ? async () => {
        const mod = await import("../orderbook/heatmapOverlay.js");
        if (this.disposed) return null;
        return new mod.OrderbookHeatmapOverlay({
          fetch: fetchOrderbookHeatmap,
          invalidate: () => !this.disposed && this.session?.invalidate(this.heatmapGpuCoordinator.getFrame() ? ChartChange.GpuContext : ChartChange.Data),
          invalidateHover: () => this.session?.invalidate(this.heatmapGpuCoordinator.getFrame() ? ChartChange.Interaction : ChartChange.Data),
          getMarket: () => this.state.market,
          getPanelId: () => this.panelId,
          getIntervalMs: () => this.pipeline.intervalMs,
          isReplayActive: () => this.replayCoordinator.isActive(),
          subscribeLiveTail: subscribeHeatmapLiveTail,
        });
      }
      : null;

    const self = this;
    this.heatmapGpuCoordinator = new ChartHeatmapGpuCoordinator({
      get orderbookHeatmap() { return self.drawnOrderbookHeatmap; },
      get backendKind() { return self.currentGpuSurface?.kind ?? (gl ? "webgl2" : "canvas2d"); },
      get renderCoordinator() { return self.renderCoordinator; },
      renderer: this.renderer,
      invalidateSession: () => this.invalidateSession(),
    });
    this.heatmapSettingsUnsub = orderbookHeatmapSettingsSource().onChange(() => {
      this.ensureOrderbookHeatmap();
    });
    this.ensureOrderbookHeatmap();
    this.heatmapGpuCoordinator.setGl(gl);
    this.heatmapGpuCoordinator.setSurface(gpuSurface);
    this.setHookAttr("data-heatmap-path", this.heatmapGpuCoordinator.getDiagnostics().heatmapPath);
    this.magnetController = new ChartMagnetController({
      view: this.view,
      pipeline: this.pipeline,
      get state() { return self.state; },
      get session() { return self.session; },
      get overlay() { return self.overlay; },
      setHookAttr: (name, value) => this.setHookAttr(name, value),
      analysisContextForChart: () => this.analysisContextForChart(),
    });

    this.overlay = new Overlay(
      annotationCtx2d,
      (ctx, activeView, activeSeries) => {
        const analysisCtx = this.analysisContextForChart();
        if (!analysisCtx.drawings) return;
        const asOfTime = this.replayCoordinator?.getSnapshot()?.virtualTime;
        const drawingTime = {
          indexForTime: (time: number) => activeSeries.indexOfTime(time),
          timeForIndex: (index: number) => activeSeries.timeOfIndex(Math.round(index)),
          asOfTime,
        };
        ctx.save();
        ctx.beginPath();
        ctx.rect(activeView.area.left, activeView.area.top, activeView.area.width, activeView.area.height);
        ctx.clip();
        try {
          measurePerformance("chart.annotation.drawings.analysis.ms", () => {
            let requestOpenInterestSeries:
              | ((input: OpenInterestRequestInput) => OpenInterestSeriesState)
              | undefined;
            try {
              const ds = indicatorDataSource();
              if (ds.requestOpenInterestSeries) {
                requestOpenInterestSeries = (input) => ds.requestOpenInterestSeries!(input);
              }
            } catch {
              requestOpenInterestSeries = undefined;
            }
            analysisCtx.drawings.renderAnalysis(
              ctx,
              activeView,
              activeSeries,
              drawingTime,
              (price, text, color) => this.overlay.queueLineObject(price, text, color),
              this.state.market,
              {
                timeframe: this.state.timeframe,
                requestOpenInterestSeries,
                createOiUpdateCallback: (drawingId, requestKey) => this.createFrvpOiUpdateCallback(drawingId, requestKey),
              },
            );
            this.pruneOiRequestStates();
          });
          measurePerformance("chart.annotation.drawings.static.ms", () => {
            analysisCtx.drawings.render(
              ctx,
              activeView,
              drawingTime,
              (price, text, color) => this.overlay.queueLineObject(price, text, color),
              (time, text, color) => this.overlay.queueTimeObject(time, text, color),
              this.state.market,
            );
          });
        } finally {
          ctx.restore();
        }
      },
      () => this.analysisContextForChart().profileSettings,
      () => this.analysisContextForChart().previousWeekStrategySettings,
      () => this.analysisContextForChart().previousWeekStrategyLevels,
      () => this.analysisContextForChart().mondayRangeSettings,
      () => this.analysisContextForChart().mondayRangeLevels,
      () => this.analysisContextForChart().nakedPocs,
      () => this.analysisContextForChart().referenceLevels,
      () => this.indicatorController.getPaneRenders(),
      () => this.indicatorController.getPriceOverlayRenders(),
      () => this.syncController?.ghostCrosshairTime ?? null,
      (text) => {
        if (this.isDebugHookEnabled()) this.setHookAttr("data-hud", text ?? "");
      },
      drawIndicatorPaneBackground,
      () => this.indicatorController.isPaneMaximized(),
      interactionCtx2d,
      (ctx, activeView, activeSeries) => {
        const drawings = this.analysisContextForChart().drawings;
        if (!drawings) return;
        const drawingTime = {
          indexForTime: (time: number) => activeSeries.indexOfTime(time),
          timeForIndex: (index: number) => activeSeries.timeOfIndex(Math.round(index)),
          asOfTime: this.replayCoordinator?.getSnapshot()?.virtualTime,
        };
        ctx.save();
        ctx.beginPath();
        ctx.rect(activeView.area.left, activeView.area.top, activeView.area.width, activeView.area.height);
        ctx.clip();
        try {
          drawings.renderSelection(ctx, activeView, drawingTime, this.state.market);
          if (this.activeMagnetSnap) {
            this.drawMagnetSnapRing(ctx, activeView, this.activeMagnetSnap);
          }
        } finally {
          ctx.restore();
        }
      },
      (ctx, activeView, activeSeries, range) => {
        // The GPU prototype skips canvas density ONLY for the same completed
        // successful GPU frame with identical inputs/geometry/layer key; any
        // mismatch (or legacy mode) keeps the annotation path authoritative.
        if (this.heatmapGpuSuppressedAnnotation(activeView, activeSeries, range)) {
          incrementPerformanceCounter("chart.gpu.heatmap.annotation.suppressed");
          this.orderbookHeatmap?.releaseRasterCache();
          return false;
        }
        const heatmap = this.drawnOrderbookHeatmap;
        if (!heatmap) return false;
        incrementPerformanceCounter("chart.cpu.heatmap.annotation.fallback");
        heatmap.draw(ctx, activeView, activeSeries, range);
        return this.state.chartType !== "tpo" || (isOrderbookHeatmapMarket(this.state.market)
          && orderbookHeatmapSettingsSource().settingsFor(this.state.market, this.panelId).mode !== "off");
      },
      (ctx, activeView, activeSeries, activeCrosshair) =>
        this.drawnOrderbookHeatmap?.drawHover(ctx, activeView, activeSeries, activeCrosshair),
      () => this.displayOptions,
      () => this.analysisContextForChart().drawings?.hasLiveSeriesDrawings?.(this.state.market) ?? false,
      (bar) => !this.replayCoordinator?.isActive()
        && this.pipeline.isOpenBarLiveOnly(bar, {
          market: this.state.market,
          timeframe: this.state.timeframe,
        }),
      () => this.renderer.renderedNativeFootprintText,
      (show) => {
        this.renderer?.setShowNotional(show);
        this.session?.invalidate(ChartChange.Style);
      },
    );

    // #546: footprint text strips only on the WebGL2 backend (worker does the same).
    this.overlay.setFootprintTextStripCacheEnabled(
      (this.currentGpuSurface?.kind ?? (gl ? "webgl2" : "canvas2d")) === "webgl2",
    );

    const view = this.view;
    this.renderer.setShowNotional(this.overlay.showNotional);
    this.overlay.setBookProfileLayer(this.bookProfile);
    // TPO markers (CE #535) load on demand; repaint once their painter arrives.
    this.overlay.setAsyncPaintReadyListener(() => {
      if (!this.disposed) this.session?.invalidate(ChartChange.Style);
    });
    const renderer = {
      render: (v: View, s: typeof series) => {
        if (this.timeViewport.ensurePendingLatestPlacement(s.length)) this._autoFit();
        // Reset the completed-GPU-frame claim BEFORE this attempt; the density
        // decision below owns the whole frame, never a partial GPU+annotation mix.
        this.heatmapGpuCoordinator.beginFrameAttempt();
        if (this.indicatorController.isPaneMaximized()) this.renderer.clear();
        else {
          let heatmapFrame: HeatmapGpuCellFrame | null = null;
          try {
            heatmapFrame = this.prepareHeatmapGpuCells(v, s);
            this.renderer.setShowNotional(this.overlay.showNotional);
            const isOrderbookHeatmapActive =
              this.drawnOrderbookHeatmap !== null
              && isOrderbookHeatmapMarket(this.state.market)
              && orderbookHeatmapSettingsSource().settingsFor(this.state.market, this.panelId).mode !== "off";
            this.renderer.setAllowNativeFootprintText(!isOrderbookHeatmapActive);
            this.currentGpuSurface?.beginNativeComposite?.();
            try {
              this.renderer.renderLayers(v, s, this.renderCoordinator?.getGpuLayerIds() ?? new Set());
              // Density paints above the flushed candle layers and strictly before
              // this GPU callback returns, so the Session's immediate readPixels
              // already owns it. Hover/axes/errors stay on the annotation canvas.
              this.renderHeatmapGpuCells(heatmapFrame, v, s);
            } finally {
              this.currentGpuSurface?.flushNativeComposite?.();
            }
            const heatmapDiag = this.heatmapGpuCoordinator.getDiagnostics();
            this.setHookAttr("data-heatmap-path", heatmapDiag.heatmapPath);
            this.setHookAttr("data-heatmap-fallback-reason", heatmapDiag.fallbackReason ?? "none");
          } catch (error) {
            heatmapFrame?.preparedLease?.release();
            heatmapFrame = null;
            throw error;
          }
        }
      },
      interactionAffectsAnnotation: () => this.overlay.hasInteractionDependentHudContent(crosshair),
      getTailDependencyContext: () => ({
        annotation: true,
        interaction: this.overlay.hasTailDependentInteractionContent(
          view,
          series,
          crosshair,
          this.renderer.visibleRange(view, series.length),
          this.renderCoordinator?.getInteractionLayerOrder() ?? [],
        ),
      }),
      visibleRange: (v: View, total: number) => this.renderer.visibleRange(v, total),
      setSurface: (nextSurface: GpuSurface) => {
        this.currentGpuSurface = nextSurface;
        this.overlay.setFootprintTextStripCacheEnabled(nextSurface.kind === "webgl2");
        this.renderer.setSurface(nextSurface);
        this.renderer.setShowNotional(this.overlay.showNotional);
        this.heatmapGpuCoordinator.setGl(
          nextSurface.kind === "webgl2"
            ? nextSurface.getGlContext?.() ?? null
            : null,
        );
        this.heatmapGpuCoordinator.setSurface(nextSurface);
        this.setHookAttr("data-heatmap-path", this.heatmapGpuCoordinator.getDiagnostics().heatmapPath);
      },
    };

    let activeInteractionCtx2d = interactionCtx2d;

    this.session = new ChartSession({
      container: panelRoot,
      gpuCanvas,
      gpuSurface,
      annotationCanvas,
      interactionCanvas,
      ownerDocument: panelRoot.ownerDocument,
      gl,
      annotationCtx2d,
      interactionCtx2d,
      renderer,

      annotation: {
        render: (v, s, c, r, changes) => {
          this.overlay.setTpoMergeLeftSessionStarts(this.tpoMergeLeftSessionStarts);
          this.overlay.renderAnnotations(v, s, c, r, this.renderCoordinator?.getAnnotationLayerOrder() ?? [], changes, this.replayCoordinator?.getSnapshot()?.virtualTime);
        },
        requiresInteractionRedraw: () => this.indicatorController.requiresAnnotationInteractionRedraw(),
        setInteractionQualityController: (controller) => this.overlay.setInteractionQualityController(controller),
      },
      interaction: {
        render: (v, s, c, r) => {
          this.overlay.renderInteraction(
            v,
            s,
            c,
            r,
            this.renderCoordinator?.getInteractionLayerOrder() ?? [],
          );
          this.indicatorController.renderInteraction(activeInteractionCtx2d, v, s, r, c);
        },
      },
      view,
      series,
      crosshair,
      onRestoreContext: (restoredGl) => {
        this.renderer.dispose();
        this.renderer = new FootprintRenderer(this.session.getSurface());
        this.renderer.setShowNotional(this.overlay.showNotional);
        this.heatmapGpuCoordinator.onRestoreContext(restoredGl);
        this.setHookAttr("data-heatmap-path", this.heatmapGpuCoordinator.getDiagnostics().heatmapPath);
        this.overlay.invalidateAxisCache();
        this.renderCoordinator.applyConfig(this.chartViewConfig());
        this.session.invalidate();
      },
      onRestoreCanvas2dContext: () => {
        this.orderbookHeatmap?.releaseRasterCache();
        this.overlay.invalidateWarmCaches();
        this.renderCoordinator.applyConfig(this.chartViewConfig());
      },
      onRestoreAnnotationContext: (freshCtx) => {
        this.orderbookHeatmap?.releaseRasterCache();
        this.overlay.updateContext(freshCtx);
      },
      onRestoreInteractionContext: (freshCtx) => {
        activeInteractionCtx2d = freshCtx;
        this.overlay.updateInteractionContext(freshCtx);
      },
      onLostContext: () => {
        this.overlay.invalidateAxisCache();
        this.orderbookHeatmap?.releaseRasterCache();
        this.heatmapGpuCoordinator.onLostContext();
      },
      onBackendChanged: (backend) => this._hook.setAttribute("data-gpu-backend", backend),
      maxDevicePixelRatio: display.maxDevicePixelRatio,
      webglOptions: display.webgl,
      useGlobalScheduler: mountOptions?.useGlobalScheduler,
      renderPriority: this.panelPriority,
      onResize: (w, h, dpr) => {
        this.view.pixelRatio = dpr;
        this._lastKnownSize = { width: w, height: h };
        this._applyLayout(w, h);
        this.timeViewport.applyResize(series.length);
        this.syncController?.applyPendingVisibleTimeRange();
        if (series.length > 0) this._autoFit();
        this._maybeApplyNpoc();
      },
      onInvalidate: (changes) => {
        if ((changes & ChartChange.Viewport) !== 0) this.tradeBarController?.onViewportChanged();
        // A cell reader may have appeared (chart type, indicator, drawing tool): check once per task.
        if (this.hookFollowsInvalidation && this.pipeline.footprintCellsDeferred) this.queueFootprintCellDemandCheck();
        if (!this.isDebugHookEnabled() && changes === ChartChange.Viewport) return;
        if (this.hookFollowsInvalidation && changes !== ChartChange.Interaction) this._queueHookUpdate();
      },
      onRendered: (surfaces) => {
        if (surfaces & ChartSurfaceDirty.Annotation) this.analysisBridge?.onAnnotationRendered();
        if (
          this.pendingFirstCandleMark
          && (surfaces & ChartSurfaceDirty.GpuScene) !== 0
          && !this.surface.historyOverlay
          && this.pipeline.series.length > 0
        ) {
          this.pendingFirstCandleMark = false;
          recordTelemetryMark("chart:first-candle-painted", {
            market: this.state.market,
            timeframe: this.state.timeframe,
          });
        }
      },
    });
    this.session.setFrameCompletedObserver((info) => {
      if (this.heatmapGpuCoordinator.observeRenderedFrame(info)) {
        const heatmapDiag = this.heatmapGpuCoordinator.getDiagnostics();
        this.setHookAttr("data-heatmap-path", heatmapDiag.heatmapPath);
        this.setHookAttr("data-heatmap-fallback-reason", heatmapDiag.fallbackReason ?? "none");
      }
    });

    this.renderCoordinator = new ChartRenderCoordinator({
      session: this.session,
      overlay: this.overlay,
      getRenderer: () => this.renderer,
      listIndicators: () => this.indicatorController.listInstances(),
      onOptionalModuleReady: () => {
        if (!this.disposed) this.session?.invalidate(ChartChange.Style);
      },
    });
    this.renderCoordinator.applyConfig(this.chartViewConfig());
    this.renderCoordinator.setPanelPriority(this.panelPriority);
    if (mountOptions?.partialTailRedrawEnabled !== undefined) {
      this.setPartialTailRedrawEnabled(mountOptions.partialTailRedrawEnabled);
    }
    if (mountOptions?.interactionQuality !== undefined) {
      this.setInteractionQuality(mountOptions.interactionQuality);
    }
    if (mountOptions?.deferFootprintCells !== undefined) {
      this.deferFootprintCellsEnabled = mountOptions.deferFootprintCells !== false;
    }

    this.captureCoordinator = new ChartCaptureCoordinator({
      pipeline: this.pipeline,
      session: this.session,
      svc: this.svc,
      isDisposed: () => this.disposed,
      getMarket: () => this.state.market,
      getTimeframe: () => this.state.timeframe,
    }, initialState.market, initialState.timeframe);

    this.replayCoordinator = new ChartReplayCoordinator({
      pipeline: this.pipeline,
      session: this.session,
      timeViewport: this.timeViewport,
      svc: this.svc,
      isDisposed: () => this.disposed,
      getMarket: () => this.state.market,
      autoFit: () => this._autoFit(),
      updateHook: () => this._updateHook(),
      loadHistory: () => this.historyController.loadHistory(),
      onReplaySettled: () => this.historyController.flushDeferredDayRefreshes(),
    });

    this.syncController = new ChartSyncController({
      pipeline: this.pipeline,
      session: this.session,
      view: this.view,
      timeViewport: this.timeViewport,
      isDisposed: () => this.disposed,
      getState: () => this.getState(),
      updateState: (next) => this.updateState(next),
      persistState: (next) => {
        if (next.chartType !== undefined && next.chartType !== this.state.chartType) {
          this.requestedChartType = next.chartType;
        }
        this.setPanelState({ ...next });
        this.emitStateChange();
      },
      autoFit: () => this._autoFit(),
      applyExternalReplay: (snapshot) => this.applyExternalReplay(snapshot),
      subscribeReplayState: (cb) => this.subscribeReplayState(cb),
      fillVisibleFootprintRange: (range) => {
        // Deferred cells (CE #549) are missing on purpose: load them for a reader, never refill them.
        if (this.pipeline.footprintCellsDeferred) {
          this.queueFootprintCellDemandCheck();
          return;
        }
        if (chartHost().isFootprintAutoFillEnabled()) this.pipeline.fillMissingCells(range.from, range.to);
      },
    });

    this.levelContextController = new ChartLevelContextController({
      get state() { return self.state; },
      pipeline: this.pipeline,
      view: this.view,
      svc: this.svc,
      session: this.session,
      replayCoordinator: this.replayCoordinator,
      isDisposed: () => self.isDisposed(),
      updateHook: () => self.updateHook(),
    });

    this.analysisBridge = new ChartAnalysisBridge({
      svc: this.svc,
      session: this.session,
      isDisposed: () => this.disposed,
      getMarket: () => this.state.market,
      updateHook: () => this._updateHook(),
      noteAnalysisRevision: () => this.captureCoordinator.notify(),
      noteAnalysisPaint: (market, revision) => this.captureCoordinator.noteAnalysisPaint(market, revision),
    });

    // A saved tick, volume or range bar panel opens in that mode, before the first history
    // load; the trade-bar modules start loading here and the history load waits for them.
    this.setTradeBarMode(this.panelTradeBarType(this.state));

    this.historyController = new ChartHistoryController({
      pipeline: this.pipeline,
      session: this.session,
      view: this.view,
      timeViewport: this.timeViewport,
      svc: this.svc,
      capture: this.captureCoordinator,
      replay: this.replayCoordinator,
      isDisposed: () => this.disposed,
      getState: () => this.getState(),
      autoFit: () => this._autoFit(),
      shouldAutoFitSameBarLiveUpdate: () => this._shouldAutoFitSameBarLiveUpdate(),
      setLoading: (loading) => this._setHistoryLoading(loading),
      revealCandles: () => this._revealHistoryCandles(),
      setFootprintAvailable: (available) => {
        this._hook.setAttribute("data-footprint-available", String(available));
      },
      notifyHistorySettled: (market, timeframe) => {
        this._notifyNpocHistorySettled(market, timeframe);
        this.syncHigherTimeframeCandles();
        if (this.pipeline.footprintCellsDeferred) this.queueFootprintCellDemandCheck();
      },
      shouldDeferFootprintCells: () => this.deferFootprintCellsEnabled && !this.needsFootprintCells(),
      getIndicatorWarmup: () => this.indicatorWarmupEnabled
        ? { bars: this.indicatorController.warmupBars(), maxBars: INDICATOR_WARMUP_MAX_BARS }
        : null,
      reloadTradeBars: () => this.reloadTradeBars(),
    });
    this.hookFollowsInvalidation = true;

    const baseBarCloseNotifier = createBarCloseNotifier(this.svc, {
      getMarket: () => this.state.market,
      getPriceStep: () => series.config.priceStep,
      getIntervalMs: () => this.pipeline.intervalMs,
      getTimeframe: () => this.state.timeframe,
    });
    pipeline.onBarClose = (closed) => {
      baseBarCloseNotifier(closed);
      this.checkHigherTimeframeRollover();
    };
    const basePipelineUpdate = pipeline.onUpdate;
    pipeline.onUpdate = (event) => {
      basePipelineUpdate?.(event);
      if (event.source === "live") {
        this.checkHigherTimeframeRollover();
      }
    };
    this.visibilityDocument = panelRoot.ownerDocument;
    this.visibilityDocument?.addEventListener?.("visibilitychange", this.onVisibilityChange);
    pipeline.onHistoryCandlesReady = () => {
      if (!this.disposed) this.svc.notifyInteractiveCandlesReady(this.state.market, series.config.priceStep);
    };

    this.bindInputController();
    // Drawings of the on-demand tools appear once their module arrives.
    this.disposeExtendedDrawingsListener = onExtendedDrawingToolsLoaded(() => {
      if (!this.disposed) this.session.invalidateSurface(ChartSurfaceDirty.Annotation);
    });
    chartHost().registerRuntime(panelId, this);
    this.session.activate();
    this._updateHook();
    this.historyController.start();
    this._beginNpocRequest(this.state.market);

    if (series.length > 0) {
      const win = panelRoot.ownerDocument.defaultView;
      const scheduleRaf = win?.requestAnimationFrame
        ? (cb: FrameRequestCallback) => win.requestAnimationFrame(cb)
        : (typeof requestAnimationFrame === "function" ? requestAnimationFrame : null);
      if (scheduleRaf) {
        this.initialPlacementRafId = scheduleRaf(() => {
          this.initialPlacementRafId = null;
          if (this.disposed || series.length === 0) return;
          if (view.area.width <= 1 || view.area.height <= 1) return;
          this.timeViewport.placeLatestAfterDataReset(series.length);
          this._autoFit();
          this.session.invalidate(ChartChange.Viewport);
        });
      }
    }
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  invalidateSession(): void {
    if (!this.disposed) this.session?.invalidate();
  }

  updateHook(): void {
    this._updateHook();
  }

  get onReplayState(): ((snap: ReplaySnapshot | null) => void) | undefined {
    return this.replayCoordinator.onStateChange;
  }

  set onReplayState(callback: ((snap: ReplaySnapshot | null) => void) | undefined) {
    this.replayCoordinator.onStateChange = callback;
  }

  updateState(next: ChartPanelState): void {
    if (this.disposed) return;
    const prev = this.state;
    const pairSwitched = normalizeMarket(next.market) !== normalizeMarket(prev.market);
    // Leaving a pair remembers its chart type; arriving on one restores the type saved for it,
    // unless the caller picked a type along with the pair (e.g. a layout being applied).
    if (pairSwitched) this.rememberPairChartType(prev.market, prev.chartType ?? settings.chartType);
    const carriedType = next.chartType === undefined || next.chartType === prev.chartType;
    const requestedType = (pairSwitched && carriedType ? chartHost().getPairChartType(next.market) : undefined)
      ?? next.chartType
      ?? settings.chartType;
    const constrainedNext: ChartPanelState = {
      ...next,
      chartType: constrainChartTypeForMarket(next.market, requestedType),
    };
    const marketChanged = constrainedNext.market !== prev.market;
    const timeframeChanged = constrainedNext.timeframe !== prev.timeframe;

    this.requestedChartType = requestedType;
    this.setPanelState(constrainedNext);
    if (marketChanged || timeframeChanged) {
      this.captureCoordinator.noteSelectionChange();
      this.analysisSelectionGeneration++;
    }
    if (marketChanged) {
      this.oiRequestStates.clear();
      this.htfNextRolloverAt.daily = null;
      this.htfNextRolloverAt.weekly = null;
      loadedOptionalModule("higher-timeframe-ohlc")?.releaseHigherTimeframeCandles(this);
      this.replayCoordinator.exitForMarketChange(constrainedNext.market);
      if (!this.hostActive) this.pipeline.setPaused(true);
      this.analysisBridge.resetMarket(constrainedNext.market);
      this._beginNpocRequest(constrainedNext.market);
      this.orderbookHeatmap?.handleMarketChange();
      this.ensureOrderbookHeatmap();
      this.indicatorController.handleMarketChange(constrainedNext.market);
    }

    const nextIndicatorsKey = indicatorsKey(constrainedNext.indicators);
    if (nextIndicatorsKey !== this.appliedIndicatorsKey) {
      this.appliedIndicatorsKey = nextIndicatorsKey;
      this.indicatorController.restore(constrainedNext.indicators);
    }
    this.renderCoordinator.applyConfig(this.chartViewConfig());
    this.session.invalidate();

    const scaleModeChanged = constrainedNext.scaleMode !== prev.scaleMode;
    this.view.setScaleMode(constrainedNext.scaleMode);
    if (scaleModeChanged) {
      this._autoFit();
      this.session.invalidate(ChartChange.Viewport);
    }

    const barModeChanged = this.setTradeBarMode(this.panelTradeBarType(constrainedNext));
    this.historyController.handleSelectionChange(prev, constrainedNext, { force: barModeChanged });
    this.emitStateChange();
    this.syncController.emitStateChanges(prev, constrainedNext);
  }

  getState(): ChartPanelState { return { ...this.state }; }

  setIndicatorWarmup(enabled: boolean): void {
    const next = enabled === true;
    if (this.disposed || next === this.indicatorWarmupEnabled) return;
    this.indicatorWarmupEnabled = next;
    this.indicatorController.invalidatePreparedData();
    if (next) void this.historyController.ensureIndicatorWarmup();
  }

  getIndicatorWarmup(): boolean { return this.indicatorWarmupEnabled; }

  getFootprintCellConsumers(): FootprintCellConsumer[] {
    const drawings = this.analysisContextForChart().drawings;
    const market = this.state.market;
    return footprintCellConsumers({
      chartType: this.state.chartType,
      tpoOrderFlowProfile: this.state.chartType === "tpo" ? this.getTpoOrderFlowProfile() : null,
      indicators: this.indicatorController.listInstances(),
      indicatorReadsCells: indicatorReadsFootprintCells,
      drawingTypes: drawings?.hasFootprintCellDrawings(market) ? ["fixed-range-volume-profile"] : [],
      activeDrawingTool: drawings?.activeTool ?? null,
      drawingSelected: drawings?.hasSelectedDrawing() ?? false,
      magnetEnabled: Boolean(settings.magnet) || this.temporaryMagnetUsed,
      replayActive: this.replayCoordinator.isActive(),
      analysisSnapshotRequested: this.analysisSnapshotRequested,
      hostAnalysisReadsCells: this.svc.analysisReadsFootprintCells?.(market) === true,
    });
  }

  needsFootprintCells(): boolean {
    return this.getFootprintCellConsumers().length > 0;
  }

  setDeferFootprintCells(enabled: boolean): void {
    const next = enabled !== false;
    if (this.disposed || next === this.deferFootprintCellsEnabled) return;
    this.deferFootprintCellsEnabled = next;
    // Off: the cells a load deferred are loaded now, as a non-deferring load would have.
    if (!next && this.pipeline.footprintCellsDeferred) void this.loadAllDeferredFootprintCells();
  }

  getDeferFootprintCells(): boolean { return this.deferFootprintCellsEnabled; }

  /** One cell demand check per task, however many invalidations asked (CE #549). */
  private queueFootprintCellDemandCheck(): void {
    if (this.footprintDemandQueued || this.disposed) return;
    this.footprintDemandQueued = true;
    queueMicrotask(() => {
      this.footprintDemandQueued = false;
      this.checkFootprintCellDemand();
    });
  }

  /**
   * While cells are deferred and a reader appeared, load the cells of the visible range and a
   * buffer of one visible span (at least 50 bars) on each side, newest window first. Panning
   * left asks again for the older bars.
   */
  private checkFootprintCellDemand(): void {
    if (this.disposed || !this.pipeline.footprintCellsDeferred) return;
    // Replay loads every deferred cell into its own bars; the series is replay's until exit.
    if (this.replayCoordinator.isActive()) return;
    if (!this.deferFootprintCellsEnabled) {
      void this.loadAllDeferredFootprintCells();
      return;
    }
    if (!this.needsFootprintCells()) return;
    const range = this.footprintCellDemandRange();
    if (range) void this.historyController.loadDeferredFootprintCells(range.from, range.to);
  }

  private footprintCellDemandRange(): { from: number; to: number } | null {
    const pending = this.pipeline.deferredCellRanges();
    if (pending.length === 0) return null;
    const visible = this.syncController.getVisibleTimeRange();
    // Not laid out yet: the newest deferred bars are where the chart opens.
    if (!visible) return { from: pending[pending.length - 1].from, to: pending[pending.length - 1].to };
    const intervalMs = Math.max(1, this.pipeline.intervalMs);
    const buffer = Math.max(visible.to - visible.from, FOOTPRINT_DEMAND_MIN_BUFFER_BARS * intervalMs);
    return { from: visible.from - buffer, to: visible.to + buffer };
  }

  /** Loads every deferred cell, newest window first; resolves once none is left or a load made no progress. */
  private async loadAllDeferredFootprintCells(): Promise<void> {
    // A load already running for a smaller range answers the first call; the next one covers the rest.
    for (let attempt = 0; attempt < 3; attempt++) {
      const pending = this.pipeline.deferredCellRanges();
      if (this.disposed || pending.length === 0) return;
      const applied = await this.historyController.loadDeferredFootprintCells(pending[0].from, pending[pending.length - 1].to);
      if (!applied) return;
    }
  }

  /** Coalesces indicator data needs (warm-up history, HTF candles) to one pass per task. */
  private scheduleIndicatorDataSync(): void {
    if (this.indicatorDataSyncQueued || this.disposed) return;
    this.indicatorDataSyncQueued = true;
    queueMicrotask(() => {
      this.indicatorDataSyncQueued = false;
      // The indicator controller can report in before the history controller exists.
      if (this.disposed || !this.historyController) return;
      if (this.indicatorWarmupEnabled) void this.historyController.ensureIndicatorWarmup();
      this.syncHigherTimeframeCandles();
    });
  }

  private checkHigherTimeframeRollover(now = Date.now()): void {
    if (this.disposed || this.replayCoordinator.isActive()) return;
    const dailyDue = this.htfNextRolloverAt.daily !== null && now >= this.htfNextRolloverAt.daily;
    const weeklyDue = this.htfNextRolloverAt.weekly !== null && now >= this.htfNextRolloverAt.weekly;
    if (!dailyDue && !weeklyDue) return;
    const onlyTimeframes: HigherTimeframe[] = [];
    if (dailyDue) onlyTimeframes.push("daily");
    if (weeklyDue) onlyTimeframes.push("weekly");
    this.syncHigherTimeframeCandles({ onlyTimeframes, now, retryOnStale: true });
  }

  /**
   * Asks the host for the daily/weekly candles the visible HTF moving averages read (CE #541).
   * Without the optional data port the indicator derives them from the chart's bars as before.
   */
  private syncHigherTimeframeCandles(options?: {
    onlyTimeframes?: readonly HigherTimeframe[];
    now?: number;
    retryOnStale?: boolean;
  }): void {
    if (this.disposed) return;
    const source = tryIndicatorDataSource();
    const fetch = source?.fetchHigherTimeframeOhlc;
    if (!source || !fetch) {
      this.htfNextRolloverAt.daily = null;
      this.htfNextRolloverAt.weekly = null;
      loadedOptionalModule("higher-timeframe-ohlc")?.releaseHigherTimeframeCandles(this);
      return;
    }
    const requests = this.indicatorController.higherTimeframeRequests();
    if (requests.length === 0) {
      this.htfNextRolloverAt.daily = null;
      this.htfNextRolloverAt.weekly = null;
      loadedOptionalModule("higher-timeframe-ohlc")?.releaseHigherTimeframeCandles(this);
      return;
    }
    // Sized by the chart's span, so wait for its history; history settling calls back here.
    const first = this.pipeline.series.at(0);
    if (!first) return;
    // The cache module loads the first time an HTF line asks for candles (CE #574).
    const higherTimeframe = requestOptionalModule("higher-timeframe-ohlc", () => this.syncHigherTimeframeCandles());
    if (!higherTimeframe) return;
    this.unsubscribeHigherTimeframeCandles ??= higherTimeframe.subscribeHigherTimeframeCandles((market) => {
      if (!this.disposed && market === this.state.market) this.indicatorController.invalidatePreparedData();
    });
    const now = options?.now ?? Date.now();
    const market = this.state.market;
    const warmupByTimeframe = new Map<HigherTimeframe, number>();
    for (const request of requests) {
      const prev = warmupByTimeframe.get(request.timeframe) ?? 0;
      if (request.warmupBars >= prev) warmupByTimeframe.set(request.timeframe, request.warmupBars);
    }
    higherTimeframe.retainHigherTimeframeCandles(
      this,
      [...warmupByTimeframe.keys()].map((timeframe) => ({ market, timeframe })),
    );
    for (const timeframe of ["daily", "weekly"] as const) {
      if (!warmupByTimeframe.has(timeframe)) {
        this.htfNextRolloverAt[timeframe] = null;
        continue;
      }
      const periodMs = higherTimeframe.HIGHER_TIMEFRAME_MS[timeframe];
      if (!options?.onlyTimeframes) {
        this.htfNextRolloverAt[timeframe] = bucketEnd(bucketStart(now, periodMs), periodMs);
      }
    }
    const targetTimeframes = options?.onlyTimeframes ?? [...warmupByTimeframe.keys()];
    for (const timeframe of targetTimeframes) {
      const warmupBars = warmupByTimeframe.get(timeframe);
      if (warmupBars === undefined) continue;
      const periodMs = higherTimeframe.HIGHER_TIMEFRAME_MS[timeframe];
      this.htfNextRolloverAt[timeframe] = bucketEnd(bucketStart(now, periodMs), periodMs);
      // Cover the chart's own span plus the line's warm-up, counted in its own candles.
      const span = Math.ceil(Math.max(0, now - first.startTime) / periodMs) + 2;
      void higherTimeframe.requestHigherTimeframeCandles(
        (query, signal) => fetch.call(source, query, signal),
        // Rounded up so a chart that grows by a few bars is still answered from the cache.
        { market, timeframe, bars: Math.ceil((warmupBars + span) / 32) * 32 },
        now,
        options?.retryOnStale ? { retryOnStale: true, now: () => Date.now() } : undefined,
      );
    }
  }

  /** The state as it should be saved: the requested chart type unless the server ruled it out. */
  getPersistableState(): ChartPanelState {
    return {
      ...this.state,
      chartType: persistableChartTypeForMarket(this.state.market, this.requestedChartType),
    };
  }

  private emitStateChange(): void {
    this.onStateChange?.(this.getPersistableState());
  }

  /**
   * The orderbook heatmap that draws this frame: none on tick, volume or range bars
   * (CE #533), where its time buckets do not line up with the bars.
   */
  private get drawnOrderbookHeatmap(): OrderbookHeatmapOverlay | null {
    return this.pipeline.series.tradeBarType ? null : this.orderbookHeatmap;
  }

  private ensureOrderbookHeatmap(): void {
    if (this.disposed || this.orderbookHeatmap || this.orderbookHeatmapPromise || !this.orderbookHeatmapFactory) return;
    if (!isOrderbookHeatmapMarket(this.state.market)) return;
    const mode = orderbookHeatmapSettingsSource().settingsFor(this.state.market, this.panelId).mode;
    if (mode === "off") return;
    const promise = this.orderbookHeatmapFactory().then((overlay) => {
      if (this.orderbookHeatmapPromise === promise) this.orderbookHeatmapPromise = null;
      if (!overlay) return null;
      if (this.disposed) {
        overlay.dispose();
        return null;
      }
      this.orderbookHeatmap = overlay;
      overlay.setCustomPalette(this.heatmapCustomPalette);
      for (const [listener, attached] of this.heatmapStatusListeners.entries()) {
        attached();
        this.heatmapStatusListeners.set(listener, overlay.subscribeStatus(listener));
      }
      for (const event of this.pendingHeatmapTailEvents.splice(0)) {
        overlay.invalidateLiveTail(event);
      }
      if (this.heatmapGpuCoordinator.getFrame() !== null) {
        this.session?.invalidate(ChartChange.GpuContext);
      } else {
        this.session?.invalidate(ChartChange.Data);
      }
      return overlay;
    }).catch(() => {
      if (this.orderbookHeatmapPromise === promise) this.orderbookHeatmapPromise = null;
      return null;
    });
    this.orderbookHeatmapPromise = promise;
  }

  invalidateOrderbookHeatmapLiveTail(event?: LiveHeatmapTailEvent): void {
    if (this.orderbookHeatmap) {
      this.orderbookHeatmap.invalidateLiveTail(event);
      return;
    }
    if (
      this.orderbookHeatmapFactory
      && isOrderbookHeatmapMarket(this.state.market)
      && orderbookHeatmapSettingsSource().settingsFor(this.state.market, this.panelId).mode !== "off"
    ) {
      if (this.pendingHeatmapTailEvents.length > 64) this.pendingHeatmapTailEvents.shift();
      this.pendingHeatmapTailEvents.push(event);
      this.ensureOrderbookHeatmap();
    }
  }

  setBookProfile(snapshot: BookProfileSnapshot | null): void {
    if (this.disposed) return;
    this.bookProfileSnapshot = snapshot ?? null;
    this.bookProfile?.setSnapshot(snapshot);
  }

  setBookProfileSettings(settings: Partial<BookProfileSettings>): void {
    if (this.disposed) return;
    this.bookProfileSettings = { ...this.bookProfileSettings, ...settings };
    if (this.bookProfile) this.bookProfile.setSettings(settings);
    else if (this.bookProfileSettings.enabled === true) this.ensureBookProfile();
  }

  getBookProfileSettings(): Partial<BookProfileSettings> {
    return this.bookProfile?.getSettings() ?? { ...this.bookProfileSettings };
  }

  /** Resolves once an enabled book profile has its controller and renderer loaded (CE #574). */
  async whenBookProfileReady(): Promise<void> {
    if (!this.bookProfile && this.bookProfileSettings.enabled === true) {
      this.attachBookProfile(await loadOptionalModule("book-profile"));
    }
    await this.bookProfile?.whenReady();
  }

  private ensureBookProfile(): void {
    const module = requestOptionalModule("book-profile", (loaded) => this.attachBookProfile(loaded));
    if (module) this.attachBookProfile(module);
  }

  private attachBookProfile(module: OptionalModule<"book-profile">): void {
    if (this.disposed || this.bookProfile) return;
    const controller = new module.BookProfileController({
      invalidate: () => this.session?.invalidateSurface(ChartSurfaceDirty.Annotation),
      resolveStep: (series) => module.resolveBookProfileStep(
        this.orderbookHeatmap?.currentBucketStep(series) ?? 0,
        this.heatmapBucketStepSetting(),
        series,
      ),
    });
    controller.setSettings(this.bookProfileSettings);
    controller.setSnapshot(this.bookProfileSnapshot);
    this.bookProfile = controller;
    this.overlay.setBookProfileLayer(controller);
  }

  private heatmapBucketStepSetting(): number | undefined {
    try {
      return orderbookHeatmapSettingsSource().settingsFor(this.state.market, this.panelId).bucketStep;
    } catch {
      return undefined;
    }
  }

  setHeatmapPalette(input: HeatmapPaletteInput | null): boolean {
    if (this.disposed) return false;
    const result = resolveHeatmapPaletteUpdate(input);
    if (!result.ok) return false;
    const next = result.palette;
    this.heatmapCustomPalette = next;
    this.orderbookHeatmap?.setCustomPalette(next);
    return true;
  }

  getOrderbookHeatmapStatus(): OrderbookHeatmapRuntimeStatus {
    return this.orderbookHeatmap?.getStatus() ?? {
      state: "idle",
      requestedSources: [],
      observedSources: [],
      missingSources: [],
      hasBars: false,
    };
  }

  subscribeOrderbookHeatmapStatus(listener: (status: OrderbookHeatmapRuntimeStatus) => void): () => void {
    if (this.orderbookHeatmap) {
      return this.orderbookHeatmap.subscribeStatus(listener);
    }
    const noop = () => undefined;
    this.heatmapStatusListeners.set(listener, noop);
    return () => {
      const unsub = this.heatmapStatusListeners.get(listener);
      this.heatmapStatusListeners.delete(listener);
      unsub?.();
    };
  }

  getAnalysisSnapshot(options: AnalysisSnapshotOptions = {}): ChartAnalysisSnapshot {
    if (this.replayCoordinator.isActive()) throw new Error("AI analysis is unavailable during replay");
    if (!this.analysisSnapshotRequested) {
      // The snapshot reports cell profiles: from now on this chart reads cells (CE #549).
      this.analysisSnapshotRequested = true;
      if (this.pipeline.footprintCellsDeferred) this.queueFootprintCellDemandCheck();
    }
    const now = options.now ?? Date.now();
    const series = this.pipeline.series;
    const closedCount = countClosedBars(series.listReadonly(), this.pipeline.intervalMs, now);

    const runtimeTimeRange = options.visibleTimeRange ?? this.syncController.getVisibleTimeRange() ?? undefined;
    const priceRange = this.view.area.height > 1 ? this.view.priceRange() : null;
    const runtimePriceRange = options.visiblePriceRange ?? (priceRange ? {
      low: priceRange.minValue(),
      high: priceRange.maxValue(),
    } : undefined);

    const analysisCtx = this.analysisContextForChart();
    const analysisRevision = this.svc.getAnalysisRevisionSnapshot(this.state.market);
    const tpoSnapshot = this.state.chartType === "tpo" ? {
      period: this.state.tpoProfilePeriod ?? settings.tpoProfilePeriod,
      bracketSize: this.state.tpoBracketSize ?? settings.tpoBracketSize,
      priceStep: series.config.priceStep,
      valueAreaPercent: analysisCtx.profileSettings.valueAreaPercent,
      partialLabel: tOr("analysis.tpo.partial"),
      mergeLeftSessionStarts: [...this.tpoMergeLeftSessionStarts].sort((a, b) => a - b),
      sessionWindows: this.sessionWindows ?? undefined,
      orderFlow: this.getTpoOrderFlowProfile(),
    } : null;
    const tpoOrderFlowKey = tpoSnapshot?.orderFlow.enabled
      ? `ofp:${tpoSnapshot.orderFlow.metric}:${tpoSnapshot.orderFlow.side}:${tpoSnapshot.orderFlow.allowOhlcvEstimate ? 1 : 0}`
      : "ofp:0";
    const tpoSignature = tpoSnapshot
      ? [tpoSnapshot.period, tpoSnapshot.bracketSize, tpoSnapshot.priceStep, tpoSnapshot.valueAreaPercent, tpoSnapshot.partialLabel, tpoOrderFlowKey, ...tpoSnapshot.mergeLeftSessionStarts].join(":")
        + (tpoSnapshot.period === "session" ? `:${sessionWindowsKey(tpoSnapshot.sessionWindows)}` : "")
      : "";

    const excludedIdsKey = options.excludedSourceIds ? Array.from(options.excludedSourceIds).sort().join(",") : "";
    const optionsSignature = `${options.maxCandles ?? ""}:${options.maxLevelsAndDrawings ?? ""}:${options.maxIndicatorSamples ?? ""}:${options.maxBytes ?? ""}:${options.includeHiddenSources ?? false}:${excludedIdsKey}`;

    const rawDrawings = analysisCtx.drawings?.listForMarket ? analysisCtx.drawings.listForMarket(this.state.market) : [];
    const drawingsSignature = rawDrawings.length === 0
      ? "0"
      : rawDrawings.map((d) => `${d.id}:${d.type}:${d.visible ?? true}:${d.points?.map((p) => `${p.time},${p.price}`).join(",") ?? ""}`).join(";");

    const indicatorInstances = this.indicatorController.listInstances();
    const indicatorsSignature = indicatorInstances.length === 0
      ? "0"
      // Settings are part of the key: a changed metric or period must not reuse the old snapshot.
      : indicatorInstances.map((inst) => `${inst.id}:${inst.type}:${inst.visible ?? true}:${JSON.stringify(inst.settings ?? null)}`).join(";");

    // The whole revision: a new run or another failed period can keep the revision and status.
    const analysisSignature = JSON.stringify(analysisRevision);

    const cached = this.lastAnalysisSnapshotCache;
    if (
      cached
      && cached.market === this.state.market
      && cached.timeframe === this.state.timeframe
      && cached.intervalMs === this.pipeline.intervalMs
      && cached.seriesRevision === series.revision
      && cached.seriesResetEpoch === series.resetEpoch
      && cached.closedCount === closedCount
      && cached.selectionGeneration === this.analysisSelectionGeneration
      && cached.analysisSignature === analysisSignature
      && cached.timeRangeFrom === runtimeTimeRange?.from
      && cached.timeRangeTo === runtimeTimeRange?.to
      && cached.priceRangeLow === runtimePriceRange?.low
      && cached.priceRangeHigh === runtimePriceRange?.high
      && cached.optionsSignature === optionsSignature
      && cached.drawingsSignature === drawingsSignature
      && cached.indicatorsSignature === indicatorsSignature
      && cached.tpoSignature === tpoSignature
    ) {
      return copyAnalysisSnapshot(cached.snapshot, now);
    }

    let analysisRange: [number, number] = [Math.max(0, closedCount - 100), closedCount];
    if (runtimeTimeRange && closedCount > 0) {
      const fromTime = Math.min(runtimeTimeRange.from, runtimeTimeRange.to);
      const toTime = Math.max(runtimeTimeRange.from, runtimeTimeRange.to);
      const fromIndex = Math.max(0, Math.min(closedCount, Math.floor(series.indexOfTime(fromTime))));
      const toIndex = Math.max(fromIndex, Math.min(closedCount, Math.ceil(series.indexOfTime(toTime)) + 1));
      if (toIndex > fromIndex) analysisRange = [fromIndex, toIndex];
    }
    const visibleSampleCount = Math.max(1, analysisRange[1] - analysisRange[0]);
    const tpoGroupSet = tpoSnapshot
      ? buildTpoProfileGroups(
        series.listReadonly(),
        analysisRange[0],
        analysisRange[1],
        tpoSnapshot.period,
        effectiveTpoBracketMs(tpoSnapshot.bracketSize, this.pipeline.intervalMs),
        this.pipeline.intervalMs,
        tpoSnapshot.priceStep,
        tpoSnapshot.valueAreaPercent,
        new Set(tpoSnapshot.mergeLeftSessionStarts),
        tpoSnapshot.sessionWindows,
      )
      : null;
    const tpoProfiles = tpoSnapshot && tpoGroupSet
      ? tpoGroupSet.groups.map((group): AnalysisTpoProfileSnapshot => {
        // CE #571: the order-flow profile's own volume levels, in their own field.
        const ofp = tpoSnapshot.orderFlow.enabled
          ? calculateTpoSessionOrderFlowProfile(series.listReadonly(), group, (index) => tpoGroupSet.brackets[index], {
            metric: tpoSnapshot.orderFlow.metric,
            side: tpoSnapshot.orderFlow.side,
            priceStep: tpoSnapshot.priceStep,
            valueAreaPercent: tpoSnapshot.valueAreaPercent,
            allowOhlcvEstimate: tpoSnapshot.orderFlow.allowOhlcvEstimate,
            ...(tpoSnapshot.period === "session" ? { sessionWindows: tpoSnapshot.sessionWindows ?? [] } : {}),
          }).volumeLevels
          : null;
        return {
          sessionStarts: [...group.sessionStarts],
          status: group.partial ? "partial" as const : "complete" as const,
          ...(group.partial ? { label: tpoSnapshot.partialLabel } : {}),
          poc: group.result.poc,
          vah: group.result.vah,
          val: group.result.val,
          ...(ofp ? {
            orderFlowLevels: {
              poc: ofp.poc,
              vah: ofp.vah,
              val: ofp.val,
              status: ofp.estimated ? "estimated" as const : ofp.missingData ? "missing" as const : "complete" as const,
            },
          } : {}),
        };
      })
      : undefined;
    const indicators = this.indicatorController.getAnalysisSnapshots(
      series,
      analysisRange,
      options.maxIndicatorSamples ?? visibleSampleCount,
    );
    const snapshot = buildChartAnalysisSnapshot({
      panelId: this.panelId,
      market: this.state.market,
      timeframe: this.state.timeframe,
      intervalMs: this.pipeline.intervalMs,
      selectionGeneration: this.analysisSelectionGeneration,
      series,
      analysis: analysisCtx,
      analysisRevision,
      indicators,
      ...(tpoProfiles ? { tpoProfiles } : {}),
      options: {
        ...options,
        now,
        ...(runtimeTimeRange ? { visibleTimeRange: runtimeTimeRange } : {}),
        ...(runtimePriceRange ? { visiblePriceRange: runtimePriceRange } : {}),
      },
    });

    this.lastAnalysisSnapshotCache = {
      snapshot,
      market: this.state.market,
      timeframe: this.state.timeframe,
      intervalMs: this.pipeline.intervalMs,
      seriesRevision: series.revision,
      seriesResetEpoch: series.resetEpoch,
      closedCount,
      selectionGeneration: this.analysisSelectionGeneration,
      analysisSignature,
      drawingsSignature,
      indicatorsSignature,
      tpoSignature,
      timeRangeFrom: runtimeTimeRange?.from,
      timeRangeTo: runtimeTimeRange?.to,
      priceRangeLow: runtimePriceRange?.low,
      priceRangeHigh: runtimePriceRange?.high,
      optionsSignature,
    };

    return copyAnalysisSnapshot(snapshot, now);
  }

  activate(): void {
    if (this.disposed) return;
    this.hostActive = true;
    this.setPanelPriority("active");
    this.session.activate();
    if (!this.replayCoordinator.isActive() && !this.replayCoordinator.isSelecting()) {
      this.pipeline.setPaused(false);
    }
  }
  deactivate(): void {
    if (this.disposed) return;
    this.hostActive = false;
    this.setPanelPriority("visible");
    this.pipeline.setPaused(true);
    this.session.deactivate();
  }

  setPanelPriority(priority: ChartRenderPriority): void {
    if (this.disposed) return;
    this.panelPriority = priority;
    this.renderCoordinator.setPanelPriority(priority);
  }

  getPanelPriority(): ChartRenderPriority {
    return this.panelPriority;
  }

  setPartialTailRedrawEnabled(enabled: boolean): void {
    if (this.disposed) return;
    this.overlay.setPartialTailRedrawEnabled(Boolean(enabled));
  }

  isPartialTailRedrawEnabled(): boolean {
    return this.overlay.isPartialTailRedrawEnabled();
  }

  setInteractionQuality(option: ChartInteractionQualityOption): void {
    if (this.disposed) return;
    const enabled = option === true || (typeof option === "object" && option !== null && option.enabled === true);
    if (!enabled) {
      this.session.setInteractionQualityController(null);
      this.interactionQualityController?.dispose();
      this.interactionQualityController = null;
      return;
    }
    const policyPatch: Partial<InteractionQualityPolicy> =
      option === true ? { enabled: true } : { ...option, enabled: true };
    if (!this.interactionQualityController) {
      this.interactionQualityController = new InteractionQualityController({ policy: policyPatch });
      this.session.setInteractionQualityController(this.interactionQualityController);
    } else {
      this.interactionQualityController.setPolicy(policyPatch);
    }
  }

  getInteractionQualityController(): InteractionQualityController | null {
    return this.interactionQualityController;
  }

  getVisibleTimeRange(): { from: number; to: number } | null {
    return this.syncController.getVisibleTimeRange();
  }
  setVisibleTimeRange(range: { from: number; to: number }): void { this.syncController.setVisibleTimeRange(range); }
  subscribeVisibleRangeChange(cb: (r: { from: number; to: number }) => void): () => void {
    return this.syncController.subscribeVisibleRange(cb);
  }
  subscribeCrosshairMove(cb: (e: { time: number | null; price: number | null }) => void): () => void {
    return this.syncController.subscribeCrosshair(cb);
  }
  subscribeTimeframeChange(cb: (tf: string) => void): () => void { return this.syncController.subscribeTimeframe(cb); }
  subscribeMarketChange(cb: (market: string) => void): () => void { return this.syncController.subscribeMarket(cb); }
  subscribeReplayState(cb: (snap: ReplaySnapshot | null) => void): () => void { return this.replayCoordinator.subscribe(cb); }
  applyExternalReplay(snapshot: ReplaySnapshot | null): void {
    this.replayCoordinator.applyExternal(snapshot);
    this.pipeline.setPaused(snapshot !== null || !this.hostActive);
  }
  adoptReplayClock(): void { this.replayCoordinator.adoptClock(); }
  showSyncCrosshair(time: number): void { this.syncController.showCrosshair(time); }
  hideSyncCrosshair(): void { this.syncController.hideCrosshair(); }
  applyExternalTimeframe(timeframe: string): void { this.syncController.applyExternalTimeframe(timeframe); }
  applyExternalMarket(market: string): void { this.syncController.applyExternalMarket(market); }
  setLinkGroup(color: LinkGroupColor | null): void { this.syncController.setLinkGroup(color); }
  subscribeLinkGroupChange(cb: (previous: LinkGroupColor | undefined) => void): () => void {
    return this.syncController.subscribeLinkGroup(cb);
  }

  private _beginNpocRequest(market: string): void {
    this.levelContextController.beginNpocRequest(market);
  }

  private _notifyNpocHistorySettled(market: string, timeframe: string): void {
    this.levelContextController.notifyNpocHistorySettled(market, timeframe);
  }

  private _maybeApplyNpoc(): void {
    this.levelContextController.maybeApplyNpoc();
  }

  getNpocLevels(): readonly NakedPocLevel[] {
    return this.levelContextController.getNpocLevels();
  }

  subscribeNpoc(listener: () => void): () => void {
    return this.levelContextController.subscribeNpoc(listener);
  }

  getReplayAutomaticLevels(): AutomaticLevelsAsOf | null {
    return this.levelContextController.getReplayAutomaticLevels();
  }

  private analysisContextForChart(): AnalysisContext {
    return this.levelContextController.analysisContextForChart();
  }

  private chartViewConfig(): ChartViewConfig {
    const s = this.state;
    return {
      chartType: constrainChartTypeForMarket(s.market, s.chartType ?? settings.chartType),
      tpoMode: s.tpoMode ?? settings.tpoMode,
      tpoProfilePeriod: s.tpoProfilePeriod ?? settings.tpoProfilePeriod,
      tpoBracketSize: s.tpoBracketSize ?? settings.tpoBracketSize,
      tpoPriceView: resolveTpoPriceView(s.tpoPriceView ?? settings.tpoPriceView, LEGACY_TPO_PRICE_VIEW),
      tpoOrderFlowProfile: resolveTpoOrderFlowProfileSettings(s.tpoOrderFlowProfile ?? settings.tpoOrderFlowProfile),
      candleStyle: resolveCandlestickStyle(s.candleStyle),
      tpoMarkers: resolveTpoMarkerSettings(s.tpoMarkers),
      tpoLayout: resolveTpoLayoutSettings(s.tpoLayout),
      ...(this.sessionWindows ? { sessionWindows: this.sessionWindows } : {}),
      clusterCellData: s.clusterCellData ?? settings.clusterCellData,
      profileCellData: s.profileCellData ?? settings.profileCellData,
      candles: s.candles ?? settings.candles,
      heat: s.heat ?? settings.heat,
      cellNumbers: s.cellNumbers ?? settings.cellNumbers,
      poc: s.poc ?? settings.poc,
      stackedImbalance: s.stackedImbalance ?? settings.stackedImbalance,
      imbalanceRatio: resolveImbalanceRatio(s.imbalanceRatio ?? settings.imbalanceRatio),
      imbalanceMinShare: resolveImbalanceMinShare(s.imbalanceMinShare ?? settings.imbalanceMinShare),
    };
  }

  private applyViewState(patch: Partial<ChartPanelState>): void {
    if (this.disposed) return;
    const prev = this.state;
    this.setPanelState({ ...this.state, ...patch } as ChartPanelState);
    this.renderCoordinator.applyConfig(this.chartViewConfig());
    // A chart type or bar type change can enter or leave tick, volume and range bars (CE #533).
    if (this.setTradeBarMode(this.panelTradeBarType(this.state))) {
      this.historyController.handleSelectionChange(prev, this.state, { force: true });
    }
    this.emitStateChange();
    this.session.invalidate(ChartChange.Style);
  }

  /**
   * Puts the panel in `barType` mode (null for time bars); true when the mode changed.
   * The first switch to trade bars loads their modules: until then the series is already
   * in the new mode and holds live trades, and the history load waits (CE #533).
   */
  private setTradeBarMode(barType: TradeBarType | null): boolean {
    const controller = this.tradeBarController;
    if (controller !== null) return controller.setMode(barType);
    const changed = this.pipeline.setTradeBarType(barType, loadedTradeBarModules()?.builder.tradeBarBuilderKit ?? null);
    if (barType === null) {
      if (changed) this.publishTradeBarStatus({ mode: "time" });
      return changed;
    }
    if (changed) {
      this.publishTradeBarStatus({ mode: "trade", barType: formatBarType(barType), history: "loading", exhausted: false });
    }
    void this.ensureTradeBarController();
    return changed;
  }

  private reloadTradeBars(): Promise<void> {
    if (this.pipeline.tradeBarMode === null) return Promise.resolve();
    return this.ensureTradeBarController().then((controller) => controller?.reload());
  }

  /** Loads the trade-bar modules and creates the panel controller once. */
  private ensureTradeBarController(): Promise<ChartTradeBarController | null> {
    if (this.tradeBarController !== null) return Promise.resolve(this.tradeBarController);
    if (this.tradeBarControllerLoad !== null) return this.tradeBarControllerLoad;
    const load = loadChartTradeBarModules().then(
      (modules) => {
        if (this.disposed) return null;
        const controller = new modules.controller.ChartTradeBarController(this.tradeBarHost());
        this.tradeBarController = controller;
        this.tradeBarControllerLoad = null;
        controller.adoptMode();
        return controller;
      },
      (error: unknown) => {
        this.tradeBarControllerLoad = null;
        if (this.disposed) return null;
        // No silent failure: the panel says its trade-bar history failed and why.
        console.error("[chart] trade-bar modules failed to load", error);
        const barType = this.pipeline.tradeBarMode;
        if (barType !== null) {
          this.publishTradeBarStatus({
            mode: "trade",
            barType: formatBarType(barType),
            history: "error",
            code: "TRADE_BAR_MODULES_UNAVAILABLE",
            message: "The tick, volume and range bar code failed to load",
            exhausted: false,
          });
        }
        return null;
      },
    );
    this.tradeBarControllerLoad = load;
    return load;
  }

  private tradeBarHost(): ChartTradeBarHost {
    return {
      pipeline: this.pipeline,
      fetchTradeBars: () => {
        const source = chartDataSource();
        return typeof source.fetchTradeBars === "function" ? (query) => source.fetchTradeBars!(query) : null;
      },
      visibleBarCount: () => Math.max(1, this.view.area.width / Math.max(1e-6, this.view.colWidth)),
      firstVisibleIndex: () => Math.floor(this.view.indexOfX(this.view.area.left)),
      isDisposed: () => this.disposed,
      onStatusChange: (status) => this.publishTradeBarStatus(status),
    };
  }

  private publishTradeBarStatus(status: TradeBarStatus): void {
    this.tradeBarStatusBeforeController = status;
    this.setHookAttr("data-bar-type", status.mode === "time" ? "time" : status.barType);
    this.setHookAttr("data-trade-bar-history", status.mode === "time" ? "off" : status.history);
    this.indicatorController.invalidatePreparedData();
    this.session.invalidate();
  }

  /** The trade-bar type this panel state draws (CE #533), or null for time bars. */
  private panelTradeBarType(state: ChartPanelState): ReturnType<typeof panelTradeBarType> {
    return panelTradeBarType(constrainChartTypeForMarket(state.market, state.chartType ?? settings.chartType), state.barType);
  }

  private enforceChartTypePolicy(): void {
    if (this.disposed) return;
    const current = this.state.chartType ?? settings.chartType;
    // Constrain the requested type, not the current one: a candlestick forced while support
    // was unknown has to turn back into the requested footprint once the server allows it.
    const constrained = constrainChartTypeForMarket(this.state.market, this.requestedChartType);
    if (constrained !== current) this.applyViewState({ chartType: constrained });
  }

  /** Only a type the pair can actually show is saved; a forced candlestick is not a choice. */
  private rememberPairChartType(market: string, type: ChartType): void {
    const host = chartHost();
    if (isFootprintSyncAllowed(market) || type === "tpo") {
      host.setPairChartType(market, type);
      return;
    }
    if (type === "candlestick" && this.requestedChartType === "candlestick" && host.getPairChartType(market) === "tpo") {
      host.setPairChartType(market, "candlestick");
    }
  }

  setChartType(type: ChartType): void {
    const constrained = constrainChartTypeForMarket(this.state.market, type);
    const requestChanged = this.requestedChartType !== constrained;
    this.requestedChartType = constrained;
    if (type === constrained) this.rememberPairChartType(this.state.market, constrained);
    if ((this.state.chartType ?? settings.chartType) !== constrained) {
      this.applyViewState({ chartType: constrained });
    } else if (requestChanged) {
      this.emitStateChange();
    }
  }
  setCellData(mode: FootprintCellData): void {
    const isProfile = (this.state.chartType ?? settings.chartType) === "footprintProfile";
    this.applyViewState(isProfile ? { profileCellData: mode } : { clusterCellData: mode });
  }
  setTpoMode(mode: TpoMode): void {
    if ((this.state.tpoMode ?? settings.tpoMode) !== mode) this.applyViewState({ tpoMode: mode });
  }
  setTpoProfilePeriod(period: TpoProfilePeriod): void {
    if ((this.state.tpoProfilePeriod ?? settings.tpoProfilePeriod) !== period) this.applyViewState({ tpoProfilePeriod: period });
  }
  getSessionWindows(): readonly SessionWindow[] | null {
    return this.sessionWindows;
  }
  setSessionWindows(windows: readonly SessionWindow[] | null): void {
    if (this.disposed) return;
    const next = windows === null ? null : normalizeSessionWindows(windows);
    if (sessionWindowsKey(next) === sessionWindowsKey(this.sessionWindows) && (next === null) === (this.sessionWindows === null)) return;
    this.sessionWindows = next;
    this.renderCoordinator.applyConfig(this.chartViewConfig());
    this.indicatorController.invalidatePreparedData();
    this.session.invalidate(ChartChange.Style);
  }
  setTpoBracketSize(size: TpoBracketSize): void {
    if ((this.state.tpoBracketSize ?? settings.tpoBracketSize) !== size) this.applyViewState({ tpoBracketSize: size });
  }
  getTpoPriceView(): TpoPriceView {
    return resolveTpoPriceView(this.state.tpoPriceView ?? settings.tpoPriceView, LEGACY_TPO_PRICE_VIEW);
  }
  setTpoPriceView(view: TpoPriceView): void {
    const next = resolveTpoPriceView(view, LEGACY_TPO_PRICE_VIEW);
    if (this.getTpoPriceView() !== next) this.applyViewState({ tpoPriceView: next });
  }
  getTpoOrderFlowProfile(): ResolvedTpoOrderFlowProfileSettings {
    return resolveTpoOrderFlowProfileSettings(this.state.tpoOrderFlowProfile ?? settings.tpoOrderFlowProfile);
  }
  setTpoOrderFlowProfile(profile: Partial<TpoOrderFlowProfileSettings>): void {
    const current = this.getTpoOrderFlowProfile();
    const next = mergeTpoOrderFlowProfileSettings(current, profile);
    if (
      current.enabled === next.enabled
      && current.metric === next.metric
      && current.side === next.side
      && current.allowOhlcvEstimate === next.allowOhlcvEstimate
      && current.levels?.poc === next.levels?.poc
      && current.levels?.vah === next.levels?.vah
      && current.levels?.val === next.levels?.val
    ) {
      return;
    }
    this.applyViewState({ tpoOrderFlowProfile: next });
  }
  getCandleStyle(): CandlestickStyle {
    return resolveCandlestickStyle(this.state.candleStyle);
  }
  setCandleStyle(style: CandlestickStyle): void {
    const next = resolveCandlestickStyle(style);
    if (this.getCandleStyle() !== next) this.applyViewState({ candleStyle: next });
  }
  getBarType(): string {
    const barType = this.pipeline.tradeBarMode;
    return barType === null ? "time" : formatBarType(barType);
  }
  setBarType(barType: string): boolean {
    const parsed = parseBarType(barType);
    if (!parsed.ok) return false;
    const next = formatBarType(parsed.barType);
    const current = this.state.barType === undefined ? "time" : this.state.barType;
    if (current === next) return true;
    this.applyViewState({ barType: next });
    return true;
  }
  getTradeBarStatus(): TradeBarStatus {
    return this.tradeBarController?.status ?? this.tradeBarStatusBeforeController;
  }
  getTpoMarkers(): Required<TpoMarkerSettings> {
    return resolveTpoMarkerSettings(this.state.tpoMarkers);
  }
  setTpoMarkers(markers: Partial<TpoMarkerSettings>): void {
    const current = this.getTpoMarkers();
    const next = resolveTpoMarkerSettings({ ...current, ...markers });
    if ((Object.keys(next) as (keyof TpoMarkerSettings)[]).every((key) => current[key] === next[key])) return;
    this.applyViewState({ tpoMarkers: next });
  }
  getTpoLayout(): Required<TpoLayoutSettings> {
    return resolveTpoLayoutSettings(this.state.tpoLayout);
  }
  setTpoLayout(layout: Partial<TpoLayoutSettings>): void {
    const current = this.getTpoLayout();
    const next = resolveTpoLayoutSettings({ ...current, ...layout });
    if (next.profileGapPx === current.profileGapPx && next.orderFlowProfileWidthRatio === current.orderFlowProfileWidthRatio) return;
    this.applyViewState({ tpoLayout: next });
  }
  getHorizontalViews(): ChartHorizontalViews {
    const views = this.horizontalViews.snapshot();
    if (this.view.colWidth > 0) {
      const intervalMs = this.pipeline.intervalMs;
      views[horizontalViewModeOf(this.state.chartType ?? settings.chartType)] = intervalMs > 0
        ? { barSpacing: this.view.colWidth, intervalMs }
        : { barSpacing: this.view.colWidth };
    }
    return views;
  }
  mergeTpoProfileLeft(sessionStart: number): boolean {
    if (this.disposed || !Number.isFinite(sessionStart)) return false;
    const before = this.tpoMergeLeftSessionStarts.size;
    this.tpoMergeLeftSessionStarts.add(sessionStart);
    if (this.tpoMergeLeftSessionStarts.size === before) return false;
    this.session.invalidate();
    return true;
  }
  undoTpoProfileMerges(sessionStarts: readonly number[]): boolean {
    if (this.disposed) return false;
    let changed = false;
    for (const sessionStart of sessionStarts) if (this.tpoMergeLeftSessionStarts.delete(sessionStart)) changed = true;
    if (changed) this.session.invalidate();
    return changed;
  }

  get applyingExternal(): boolean { return this.syncController.isApplyingExternal; }
  autoFit(): void { this._autoFit(); }
  emitVisibleRange(): void { this.syncController.emitVisibleRange(); }
  indexToTime(index: number): number | null { return this._indexToTime(index); }
  screenToDrawingPoint(cx: number, cy: number, temporaryMagnet = false): { time: number; price: number } {
    return this._screenToDrawingPoint(cx, cy, temporaryMagnet);
  }
  clearMagnetSnap(): void {
    if (this.activeMagnetSnap !== null) {
      this.activeMagnetSnap = null;
      this.setHookAttr?.("data-magnet-snap", "");
      this.session?.invalidate(typeof ChartChange !== "undefined" ? ChartChange.Interaction : (1 << 4));
    }
  }
  setPriceAutoScaleFromControl(autoScale: boolean): void { this._setPriceAutoScaleFromControl(autoScale); }
  togglePriceScaleModeFromControl(): ChartPanelState["scaleMode"] { return this._togglePriceScaleModeFromControl(); }
  toggleIndicatorScaleModeFromControl(paneId: string): IndicatorPaneScaleMode | null {
    const mode = this.overlay.toggleIndicatorScaleMode(paneId);
    this.session.invalidate(ChartChange.Viewport);
    return mode;
  }
  toggleIndicatorAutoCapFullScaleFromControl(paneId: string): boolean | null {
    const fullScale = this.overlay.toggleIndicatorAutoCapFullScale(paneId);
    if (fullScale !== null) this.session.invalidate(ChartChange.Viewport);
    return fullScale;
  }
  scaleIndicatorPane(paneId: string, factorMultiplier: number, persist?: boolean): boolean {
    return this.indicatorController.scalePane(paneId, factorMultiplier, persist);
  }
  resetIndicatorPaneScale(paneId: string): boolean { return this.indicatorController.resetPaneScale(paneId); }
  toggleIndicatorPaneAutoScale(paneId: string): boolean { return this.indicatorController.togglePaneAutoScale(paneId); }
  notifyCrosshair(e: { time: number | null; price: number | null }): void { this.syncController.notifyCrosshair(e); }
  setPointerDragging(active: boolean): void { this.orderbookHeatmap?.setPointerDragging(active); }
  /** Internal ChartInputHost seam: raw cursor mapping owned by this runtime instance. */
  resolveScreenCrosshair(cx: number, cy: number): { time: number | null; price: number | null } {
    const source = captureRawSource(this, this.pipeline.series, {
      market: this.state.market,
      timeframe: this.state.timeframe,
      intervalMs: this.pipeline.intervalMs,
    });
    const resolution = resolveRawCursor(source, this.view.indexOfX(cx), this.view.priceOfY(cy), "raw");
    return {
      time: resolution.time.status === "known" ? resolution.time.time : null,
      price: resolution.price.status === "known" ? resolution.price.price : null,
    };
  }
  isReplaySelecting(): boolean { return this.replayCoordinator.isSelecting(); }
  previewReplayStart(time: number | null): void {
    if (time == null) this.syncController.hideCrosshair();
    else this.syncController.showCrosshair(time);
  }
  selectReplayStart(time: number): void {
    if (!this.replayCoordinator.isSelecting()) return;
    this.syncController.hideCrosshair();
    this.replayCoordinator.seek(time);
  }

  private _indexToTime(index: number): number | null {
    const series = this.pipeline.series;
    return series.length === 0 ? null : series.timeOfIndex(index);
  }

  private _screenToDrawingPoint(cx: number, cy: number, temporaryMagnet = false): { time: number; price: number } {
    const idx = this.view.indexOfX(cx);
    const magnetEnabled = isDrawingMagnetEnabled(settings.magnet, temporaryMagnet);
    if (temporaryMagnet && !this.temporaryMagnetUsed) {
      this.temporaryMagnetUsed = true;
      if (this.pipeline.footprintCellsDeferred) this.queueFootprintCellDemandCheck();
    }
    let defaultTime: number;
    if (!magnetEnabled && this.analysisContextForChart().drawings?.activeTool === "brush") {
      // Brush drafts keep fractional sub-bar x; raw logical x sits on a column edge, so recenter by half a column.
      defaultTime = this._indexToTime(idx - 0.5) ?? Date.now();
    } else {
      defaultTime = this._indexToTime(Math.round(idx)) ?? Date.now();
    }
    const rawPrice = this.view.priceOfY(cy);

    if (!magnetEnabled) {
      this.clearMagnetSnap?.();
      return { time: defaultTime, price: rawPrice };
    }

    if (this.analysisContextForChart().drawings?.activeTool === "brush") {
      this.clearMagnetSnap?.();
      const forceNearest = settings.magnetMode === "strong" || temporaryMagnet;
      const snappedPrice = this._magnetSnapPrice(idx, cy, rawPrice, forceNearest);
      return { time: defaultTime, price: snappedPrice };
    }

    return this._resolveMagnetSnap(cx, cy, rawPrice, defaultTime, idx, temporaryMagnet);
  }

  private _magnetSnapPrice(idx: number, cy: number, rawPrice: number, forceNearest: boolean): number {
    const bar = this.pipeline.series.at(Math.round(idx));
    if (!bar) return rawPrice;
    return snapPriceToOhlc(
      rawPrice,
      cy,
      [bar.open, bar.high, bar.low, bar.close],
      (value) => this.view.yOfPrice(value),
      forceNearest,
    );
  }

  private _resolveMagnetSnap(
    cx: number,
    cy: number,
    rawPrice: number,
    defaultTime: number,
    idx: number,
    temporaryMagnet: boolean,
  ): { time: number; price: number } {
    const forceNearest = settings.magnetMode === "strong" || temporaryMagnet;
    interface SnapCandidate {
      x: number;
      y: number;
      price: number;
      time: number;
      label: string;
      distancePx: number;
    }
    let best: SnapCandidate | null = null;
    const considerCandidate = (
      x: number,
      y: number,
      price: number,
      time: number,
      label: string,
      distancePx: number,
    ) => {
      if (best === null || distancePx < best.distancePx) {
        best = { x, y, price, time, label, distancePx };
      }
    };

    // 1. Drawing anchors
    const drawings = this.analysisContextForChart().drawings;
    if (drawings) {
      const panelMarket = this.state?.market ?? "";
      const replaySnap = this.replayCoordinator?.getSnapshot?.();
      const asOfTime = this.replayCoordinator?.isActive
        ? (this.replayCoordinator.isActive() ? replaySnap?.virtualTime : undefined)
        : replaySnap?.virtualTime;
      const currentList = drawings.listCurrentReadonly
        ? drawings.listCurrentReadonly()
        : (drawings.listCurrent?.() ?? []);
      const revision = (drawings as { getRevision?: () => number }).getRevision?.() ?? null;
      const isDragActive = drawings.isPointerDragActive?.() === true;
      const selectedSet = isDragActive ? new Set(drawings.getSelectedIds?.() ?? []) : null;

      let anchorCache = this.magnetAnchorCache;
      if (
        !anchorCache
        || anchorCache.listRef !== currentList
        || anchorCache.revision !== revision
        || anchorCache.market !== panelMarket
        || anchorCache.asOfTime !== asOfTime
      ) {
        const anchors: Array<{ time: number; price: number; drawingId: string }> = [];
        for (const d of currentList) {
          if (!d.visible) continue;
          if (d.market !== panelMarket) continue;
          if (asOfTime !== undefined && !d.points.every((pt) => pt.time <= asOfTime)) continue;
          for (const pt of d.points) {
            if (typeof pt.price !== "number" || typeof pt.time !== "number") continue;
            anchors.push({ time: pt.time, price: pt.price, drawingId: d.id });
          }
        }
        anchors.sort((a, b) => a.time - b.time);
        anchorCache = {
          listRef: currentList,
          revision,
          market: panelMarket,
          asOfTime,
          anchors,
        };
        this.magnetAnchorCache = anchorCache;
      }

      const anchors = anchorCache.anchors;
      if (anchors.length > 0) {
        if (!forceNearest) {
          const WEAK_ANCHOR_THRESHOLD_PX = 14;
          const tLeft = this._indexToTime(this.view.indexOfX(cx - WEAK_ANCHOR_THRESHOLD_PX));
          const tRight = this._indexToTime(this.view.indexOfX(cx + WEAK_ANCHOR_THRESHOLD_PX));
          if (tLeft !== null && tRight !== null) {
            const minTime = Math.min(tLeft, tRight) - 1;
            const maxTime = Math.max(tLeft, tRight) + 1;
            const pA = this.view.priceOfY(cy - WEAK_ANCHOR_THRESHOLD_PX);
            const pB = this.view.priceOfY(cy + WEAK_ANCHOR_THRESHOLD_PX);
            const minPrice = Math.min(pA, pB);
            const maxPrice = Math.max(pA, pB);

            let lo = 0;
            let hi = anchors.length;
            while (lo < hi) {
              const mid = (lo + hi) >>> 1;
              if (anchors[mid].time < minTime) lo = mid + 1;
              else hi = mid;
            }

            for (let i = lo; i < anchors.length; i++) {
              const anchor = anchors[i];
              if (anchor.time > maxTime) break;
              if (anchor.price < minPrice || anchor.price > maxPrice) continue;
              if (selectedSet !== null && selectedSet.has(anchor.drawingId)) continue;
              const ptIdx = this.pipeline.series.indexOfTime(anchor.time);
              const ax = this.view.xOfIndex(ptIdx);
              const ay = this.view.yOfPrice(anchor.price);
              if (!Number.isFinite(ax) || !Number.isFinite(ay)) continue;
              const dist = Math.hypot(ax - cx, ay - cy);
              if (dist <= WEAK_ANCHOR_THRESHOLD_PX) {
                considerCandidate(ax, ay, anchor.price, anchor.time, "ANCHOR", dist);
              }
            }
          }
        } else {
          for (let i = 0; i < anchors.length; i++) {
            const anchor = anchors[i];
            if (selectedSet !== null && selectedSet.has(anchor.drawingId)) continue;
            const ptIdx = this.pipeline.series.indexOfTime(anchor.time);
            const ax = this.view.xOfIndex(ptIdx);
            const ay = this.view.yOfPrice(anchor.price);
            if (!Number.isFinite(ax) || !Number.isFinite(ay)) continue;
            const dist = Math.hypot(ax - cx, ay - cy);
            considerCandidate(ax, ay, anchor.price, anchor.time, "ANCHOR", dist);
          }
        }
      }
    }

    // 2. Primary Bar OHLC + POC
    const barIdx = Math.round(idx);
    const bar = this.pipeline.series.at(barIdx);
    if (bar) {
      const barX = this.view.xOfIndex(barIdx);
      const barTime = this._indexToTime(barIdx) ?? bar.startTime;

      const considerBarLevel = (lvlPrice: number, lvlLabel: string) => {
        const lvlY = this.view.yOfPrice(lvlPrice);
        const distY = Math.abs(lvlY - cy);
        if (forceNearest || distY <= WEAK_MAGNET_THRESHOLD_PX) {
          considerCandidate(barX, lvlY, lvlPrice, barTime, lvlLabel, distY);
        }
      };

      considerBarLevel(bar.open, "O");
      considerBarLevel(bar.high, "H");
      considerBarLevel(bar.low, "L");
      considerBarLevel(bar.close, "C");

      // Bar POC if footprint cells exist
      if (bar.cells && bar.cells.size > 0) {
        const step = this.pipeline.series.config?.priceStep ?? 0;
        const cellRevision = bar.cellRevision ?? 0;
        const cellsSize = bar.cells.size;
        const pocCache = (this.magnetPocCache ??= new WeakMap());
        let cachedPoc = pocCache.get(bar);
        if (
          !cachedPoc
          || cachedPoc.cellRevision !== cellRevision
          || cachedPoc.priceStep !== step
          || cachedPoc.cellsSize !== cellsSize
        ) {
          let maxVol = 0;
          let pocPrice: number | null = null;
          for (const cell of bar.cells.values()) {
            const v = cell.buyVol + cell.sellVol;
            if (v > maxVol) {
              maxVol = v;
              pocPrice = cell.priceBin + step / 2;
            }
          }
          cachedPoc = { cellRevision, priceStep: step, cellsSize, pocPrice };
          pocCache.set(bar, cachedPoc);
        }
        if (cachedPoc.pocPrice !== null) {
          considerBarLevel(cachedPoc.pocPrice, "POC");
        }
      }
    }

    // 3. Neighbor Bar (+-1 bar wicks: High / Low)
    for (const offset of [-1, 1]) {
      const nIdx = barIdx + offset;
      const nBar = this.pipeline.series.at(nIdx);
      if (!nBar) continue;
      const nX = this.view.xOfIndex(nIdx);
      const nTime = this._indexToTime(nIdx) ?? nBar.startTime;
      for (const [nPrice, nLabel] of [[nBar.high, "H"], [nBar.low, "L"]] as const) {
        const nY = this.view.yOfPrice(nPrice);
        const dist = Math.hypot(nX - cx, nY - cy);
        if (forceNearest || dist <= WEAK_MAGNET_THRESHOLD_PX) {
          considerCandidate(nX, nY, nPrice, nTime, nLabel, dist);
        }
      }
    }

    // 4. Volume Profile levels (PPOC, VAH, VAL)
    const vpLevels = this.overlay?.getActiveVolumeProfileLevels?.() ?? null;
    if (vpLevels) {
      const profileItems: Array<{ price: number | null; label: string }> = [
        { price: vpLevels.poc, label: "PPOC" },
        { price: vpLevels.vah, label: "VAH" },
        { price: vpLevels.val, label: "VAL" },
      ];
      for (const { price: vpPrice, label: vpLabel } of profileItems) {
        if (vpPrice === null || !Number.isFinite(vpPrice)) continue;
        const vpY = this.view.yOfPrice(vpPrice);
        const vpDistY = Math.abs(vpY - cy);
        if (forceNearest || vpDistY <= WEAK_MAGNET_THRESHOLD_PX) {
          considerCandidate(cx, vpY, vpPrice, defaultTime, vpLabel, vpDistY);
        }
      }
    }

    const resolvedBest = best as SnapCandidate | null;
    if (resolvedBest !== null) {
      this.activeMagnetSnap = {
        x: resolvedBest.x,
        y: resolvedBest.y,
        price: resolvedBest.price,
        time: resolvedBest.time,
        label: resolvedBest.label,
      };
      this.setHookAttr?.("data-magnet-snap", resolvedBest.label);
      this.session?.invalidate(typeof ChartChange !== "undefined" ? ChartChange.Interaction : (1 << 4));
      return { time: resolvedBest.time, price: resolvedBest.price };
    }

    this.clearMagnetSnap?.();
    return { time: defaultTime, price: rawPrice };
  }

  drawMagnetSnapRing(
    ctx: CanvasRenderingContext2D,
    view: View,
    snap: { x: number; y: number; label: string },
  ): void {
    this.magnetController.drawMagnetSnapRing(ctx, view, snap);
  }

  private bindInputController(): void {
    configureInteractionCanvasAttributes(this.interactionCanvas, this.state);
    const inputController = new ChartInputController(this.interactionCanvas, this.crosshair, this);
    this.disposeInput = () => inputController.dispose();
  }

  refreshHostLifecycle(): void {
    if (this.disposed) return;
    this.disposeInput();
    this.session.updateContainer(this.panelRoot);
    this.indicatorController.updateOwnerDocument(this.panelRoot.ownerDocument);
    this.syncFocusStyle();
    this.bindInputController();
    this.session.invalidate();
  }

  refreshDisplayOptions(): void {
    if (this.disposed) return;
    const next = resolveChartDisplayOptions(chartHost().displayOptions?.());
    if (sameChartDisplayOptions(next, this.displayOptions)) return;
    this.displayOptions = next;
    // antialias and powerPreference belong to the WebGL2 / WebGPU context, which exists already; they apply to charts mounted later.
    this.session.setMaxDevicePixelRatio(next.maxDevicePixelRatio);
    if (this.view.setDisplayOptions(next.timeScale, next.layout)) this._layoutFromCurrentSize();
    // HUD/overlay labels also depend on display options even when layout is unchanged.
    this.session.invalidate();
  }

  private prepareHeatmapGpuCells(v: View, s: FootprintSeries): HeatmapGpuCellFrame | null {
    return this.heatmapGpuCoordinator.prepareHeatmapGpuCells(v, s);
  }

  private renderHeatmapGpuCells(frame: HeatmapGpuCellFrame | null, v: View, s: FootprintSeries): void {
    this.heatmapGpuCoordinator.renderHeatmapGpuCells(frame, v, s);
  }

  private heatmapGpuSuppressedAnnotation(v: View, s: FootprintSeries, range: [number, number]): boolean {
    return this.heatmapGpuCoordinator.heatmapGpuSuppressedAnnotation(v, s, range);
  }

  private disposeHeatmapGpuRenderer(): void {
    this.heatmapGpuCoordinator.dispose();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.levelContextController.dispose();
    this.disposeHeatmapGpuRenderer();
    this.magnetController.clearMagnetSnap();
    this.oiRequestStates.clear();
    this.htfNextRolloverAt.daily = null;
    this.htfNextRolloverAt.weekly = null;
    this.visibilityDocument?.removeEventListener?.("visibilitychange", this.onVisibilityChange);
    this.visibilityDocument = null;
    this.unsubscribeHigherTimeframeCandles?.();
    this.unsubscribeHigherTimeframeCandles = null;
    loadedOptionalModule("higher-timeframe-ohlc")?.releaseHigherTimeframeCandles(this, { pruneUnpinned: true });
    if (this.initialPlacementRafId !== null) {
      const win = this.panelRoot.ownerDocument.defaultView;
      if (win?.cancelAnimationFrame) win.cancelAnimationFrame(this.initialPlacementRafId);
      else if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(this.initialPlacementRafId);
      this.initialPlacementRafId = null;
    }
    this.disposal.abort();
    this.disposeDebugGlobals?.();
    this.disposeDebugGlobals = null;
    this.disposeFootprintSupport?.();
    this.disposeFootprintSupport = null;
    this.heatmapSettingsUnsub?.();
    this.heatmapSettingsUnsub = null;
    for (const unsub of this.heatmapStatusListeners.values()) unsub();
    this.heatmapStatusListeners.clear();
    this.pendingHeatmapTailEvents.length = 0;
    this.bookProfile?.dispose();
    this.bookProfile = null;
    this.bookProfileSnapshot = null;
    this.orderbookHeatmap?.dispose();
    this.orderbookHeatmap = null;
    chartHost().unregisterRuntime(this.panelId, this);
    this.analysisBridge.dispose();
    this.historyController.dispose();
    this.tradeBarController?.dispose();
    this.replayCoordinator.dispose();
    this.syncController.dispose();
    this.captureCoordinator.dispose();
    this.disposeInput();
    this.disposeExtendedDrawingsListener();
    this.releaseFocusStyle();
    this.releaseFocusStyle = () => undefined;
    this.focusStyleDocument = null;
    this.session.setInteractionQualityController(null);
    this.interactionQualityController?.dispose();
    this.interactionQualityController = null;
    this.session.destroy();
    this.renderCoordinator.dispose();
    this.overlay.dispose();
    this.renderer.dispose();
    this.pipeline.dispose();
    this.indicatorController.dispose();
    for (const element of this.ownedElements) element.remove();
    if ("remove" in this.currentGpuSurface.canvas) {
      this.currentGpuSurface.canvas.remove?.();
    }
    this.surface.historyOverlay = false;
    this.surface.historyBackground = false;
    // The host-wide drawing manager remembers the last chart that drew; let go of this one.
    this.svc.getAnalysisContext(this.state.market, true)?.drawings?.releaseHitTestContext(this.view);
  }

  startReplay(): void {
    this.pipeline.setPaused(true);
    this.replayCoordinator.start();
  }
  replayPlay(): void { this.replayCoordinator.play(); }
  replayPause(): void { this.replayCoordinator.pause(); }
  replayStep(): void { this.replayCoordinator.step(); }
  replaySetSpeed(speed: number): void { this.replayCoordinator.setSpeed(speed); }
  replaySeek(time: number): void { this.replayCoordinator.seek(time); }
  replaySelectFirst(): void { this.replayCoordinator.selectFirst(); }
  replaySelectRandom(): void { this.replayCoordinator.selectRandom(); }
  exitReplay(): void {
    this.replayCoordinator.exit();
    if (this.hostActive) this.pipeline.setPaused(false);
  }
  getReplaySnapshot(): ReplaySnapshot | null { return this.replayCoordinator.getSnapshot(); }
  get disposalSignal(): AbortSignal {
    return this.disposal.signal;
  }

  getDiagnostics(options?: { memory?: boolean }): {
    disposed: boolean;
    replayActive: boolean;
    gpuBackend: string | null;
    heatmap: ReturnType<ChartHeatmapGpuCoordinator["getDiagnostics"]>;
    heatmapRaster: ReturnType<OrderbookHeatmapOverlay["getRasterDiagnostics"]> | null;
    memory?: ChartMemoryDiagnostics;
  } {
    return {
      disposed: this.disposed,
      replayActive: this.replayCoordinator.isActive(),
      gpuBackend: this.currentGpuSurface?.kind ?? null,
      heatmap: this.heatmapGpuCoordinator.getDiagnostics(),
      heatmapRaster: this.orderbookHeatmap?.getRasterDiagnostics() ?? null,
      ...(options?.memory === true ? { memory: this.memoryDiagnostics() } : {}),
    };
  }

  resetMemoryPeaks(): void {
    this.memoryPeaks?.reset();
  }

  async requestMemoryDiagnostics(options?: { resetPeaks?: boolean }): Promise<ChartMemoryDiagnostics> {
    const memory = this.memoryDiagnosticsWith(await loadOptionalModule("memory-diagnostics"));
    if (options?.resetPeaks === true) this.resetMemoryPeaks();
    return memory;
  }

  /** Undefined until the memory module has loaded; the first call starts the load. */
  private memoryDiagnostics(): ChartMemoryDiagnostics | undefined {
    const module = requestOptionalModule("memory-diagnostics", () => {});
    return module ? this.memoryDiagnosticsWith(module) : undefined;
  }

  private memoryDiagnosticsWith(module: OptionalModule<"memory-diagnostics">): ChartMemoryDiagnostics {
    this.memoryPeaks ??= new module.ChartMemoryPeakTracker();
    const footprint = module.countFootprintSeries(this.pipeline.series);
    const heatmap = this.orderbookHeatmap;
    const heatmapBudget = heatmap?.getMemoryBudgetTelemetry() ?? null;
    const drawings = this.disposed ? null : this.analysisContextForChart().drawings ?? null;
    return this.memoryPeaks.observe(module.estimateChartMemory({
      footprintBars: footprint.bars,
      footprintCells: footprint.cells,
      heatmap: heatmapBudget
        ? { bars: heatmapBudget.storedBars, cells: heatmapBudget.storedCells, estimatedBytes: heatmapBudget.estimatedBytes }
        : null,
      heatmapRasterBytes: heatmap ? heatmap.getRasterCacheBytes() : null,
      heatmapGpuBytes: heatmap ? this.heatmapGpuCoordinator.getGpuReservedBytes() : null,
      indicators: this.indicatorController.getCacheStats(),
      drawings: drawings ? drawings.getMemoryStats() : null,
    }));
  }

  installDebugGlobals(): void {
    if (!chartHost().exposeDebugGlobals() && !isLoadTraceEnabled()) return;
    const rt = this as unknown as {
      view: { colWidth: number; offsetX: number; area: { left: number; width: number }; indexOfX(x: number): number };
      pipeline: { series: { length: number; at(i: number): { startTime: number } | undefined } };
      timeViewport: { followsLatest(): boolean };
      getState(): { market: string; timeframe: string };
    };
    const g = globalThis as unknown as {
      __vp?: () => unknown;
    };
    const vp = () => {
      const v = rt.view;
      const s = rt.pipeline.series;
      const clamp = (i: number) => Math.max(0, Math.min(s.length - 1, i));
      const firstIdx = clamp(Math.floor(v.indexOfX(v.area.left)));
      const lastIdx = clamp(Math.ceil(v.indexOfX(v.area.left + v.area.width)));
      const iso = (time?: number) => (time ? new Date(time).toISOString().slice(0, 16) : null);
      return {
        market: rt.getState().market,
        tf: rt.getState().timeframe,
        colWidth: +v.colWidth.toFixed(3),
        offsetX: Math.round(v.offsetX),
        followLatest: rt.timeViewport.followsLatest(),
        seriesLen: s.length,
        firstVisible: iso(s.at(firstIdx)?.startTime),
        lastVisible: iso(s.at(lastIdx)?.startTime),
        visibleBars: lastIdx - firstIdx + 1,
        areaW: Math.round(v.area.width),
      };
    };
    g.__vp = vp;
    this.disposeDebugGlobals = () => {
      if (g.__vp === vp) delete g.__vp;
    };
  }

  invalidate(changes: ChartChange = ChartChange.All): void {
    if (!this.disposed) this.session.invalidate(changes);
  }
  listIndicators(): IndicatorInstance[] { return this.indicatorController.listInstances(); }
  setIndicatorVisible(id: string, visible: boolean): void { this.indicatorController.setVisible(id, visible); }
  removeIndicator(id: string): void { this.indicatorController.remove(id); }
  openIndicatorSettings(id: string): void { this.indicatorController.openSettings(id); }
  togglePaneMaximizeAt(y: number): boolean { return this.indicatorController.togglePaneMaximizeAt(y); }
  isChartPaneMaximized(): boolean { return this.indicatorController.isChartPaneMaximized(); }
  hasIndicatorPanes(): boolean { return this.indicatorController.hasSeparatePanes(); }
  toggleIndicatorPanes(): void { this.indicatorController.toggleChartPaneMaximized(); }
  togglePanelMaximize(): void {
    const panel = requestChartPanelMaximize(this.interactionCanvas, "query");
    requestChartPanelMaximize(this.interactionCanvas, panel.maximized ? "exit" : "enter");
  }
  getPriceStep(): number { return this.pipeline.series.config.priceStep; }
  getBarCount(): number { return this.pipeline.series.length; }

  getCaptureReadiness(): ChartCaptureReadiness { return this.captureCoordinator.getReadiness(); }
  getDataState(now: number, transportOffline: boolean): ChartDataState {
    const pipeline = this.pipeline.dataStateInputs();
    return evaluateChartDataState({
      ...pipeline,
      recentFootprintRepairActive: pipeline.recentFootprintRepairActive || this.historyController.recentCoverageRetryPending,
      historyStatus: this.captureCoordinator.getHistoryStatus(),
      footprintSupported: isFootprintSyncAllowed(this.state.market),
      transportOffline,
    }, now);
  }
  subscribeCaptureReadiness(cb: (snapshot: ChartCaptureReadiness) => void): () => void {
    return this.captureCoordinator.subscribe(cb);
  }
  captureNativePng(): Promise<NativeChartCapture> { return this.captureCoordinator.captureNativePng(); }

  async setPriceStep(step: number | null): Promise<void> {
    if (this.disposed) return;
    const request = ++this.priceStepRequest;
    const market = this.state.market;
    const next = step ?? await this.svc.fetchPriceStep(market);
    // The step belongs to the market it was asked for, and the latest request wins.
    if (this.disposed || request !== this.priceStepRequest || market !== this.state.market) return;
    if (!Number.isFinite(next) || next <= 0) return;
    // Idempotent: the step the pipeline already runs (server-corrected or explicit)
    // must not reset the series, reload history, or disturb the live viewport.
    if (next === this.getPriceStep()) return;
    this.pipeline.setPriceStep(next);
    // The reset cleared the series: the replacement reload must take over the
    // loading cover so a stale initial-load settlement cannot uncover it.
    const replacementLoad = this.historyController.loadHistory(undefined, { twoPhase: true });
    this.historyController.trackInitialHistoryLoad(replacementLoad);
    await replacementLoad;
  }
  refreshHistory(rebuildKlines = true, options: { preserveViewport?: boolean } = {}): Promise<void> {
    return this.historyController.refreshHistory(rebuildKlines, options);
  }
  trackInitialHistoryLoad(load: Promise<void>): void { this.historyController.trackInitialHistoryLoad(load); }
  cancelMaintenanceRefresh(): void { this.historyController.cancelMaintenanceRefresh(); }

  resetPriceScale(): void {
    if (this.disposed) return;
    this.view.resetPriceScale();
    this._autoFit();
    this.session.invalidate(ChartChange.Viewport);
  }
  resetTimeScale(): void {
    if (this.disposed) return;
    this.historyController.clearPendingTimeframeAnchor();
    this.timeViewport.resetToDefault(this.pipeline.series.length);
    this._autoFit();
    this.session.invalidate(ChartChange.Viewport);
    this.syncController.emitVisibleRange();
  }
  resetAllScales(): void {
    if (this.disposed) return;
    this.historyController.clearPendingTimeframeAnchor();
    this.timeViewport.resetToDefault(this.pipeline.series.length);
    this.view.resetPriceScale();
    this._autoFit();
    this.session.invalidate(ChartChange.Viewport);
    this.syncController.emitVisibleRange();
  }
  goLatest(): void {
    if (this.disposed) return;
    this.historyController.clearPendingTimeframeAnchor();
    this.timeViewport.goLatest(this.pipeline.series.length);
    this._autoFit();
    this.session.invalidate(ChartChange.Viewport);
    this.syncController.emitVisibleRange();
  }
  togglePriceAutoScale(): boolean {
    const next = !this.view.isPriceAutoScale();
    this._setPriceAutoScaleFromControl(next);
    return next;
  }
  togglePriceScaleMode(): ChartPanelState["scaleMode"] { return this._togglePriceScaleModeFromControl(); }
  isPriceAutoScale(): boolean { return this.view.isPriceAutoScale(); }
  isLogScale(): boolean { return this.view.isLogScale(); }
  refreshAutoScale(): void {
    if (!this.disposed && this.view.isPriceAutoScale()) {
      this._fitToData();
      this.session.invalidate(ChartChange.Viewport);
    }
  }
  refreshDay(dayTs: number): void { this.historyController.refreshDay(dayTs); }
  focusTradingDay(dayStart: number): Promise<void> { return this.historyController.focusTradingDay(dayStart); }

  private _queueHookUpdate(): void {
    if (this.hookUpdateQueued) return;
    this.hookUpdateQueued = true;
    queueMicrotask(() => {
      this.hookUpdateQueued = false;
      if (!this.disposed) this._updateHook();
    });
  }

  private _updateHook(): void {
    const series = this.pipeline.series;
    const seriesLen = series.length;
    this.setHookAttr("data-series-len", String(seriesLen));
    this.setHookAttr("data-series-first", String(series.at(0)?.startTime ?? ""));
    this.setHookAttr("data-series-last", String(series.at(seriesLen - 1)?.startTime ?? ""));
    this.setHookAttr("data-series-interval", String(series.config.intervalMs));
    this.setHookAttr("data-market", this.state.market);
    this.setHookAttr("data-timeframe", this.state.timeframe);
    this.setHookAttr("data-npoc-count", String(this.levelContextController.getNpocLevelsRaw().length));
    this.setHookAttr("data-npoc-pending", String(this.levelContextController.getPendingNpocCount()));
    this.setHookAttr("data-npoc-history-ready", String(this.levelContextController.isNpocHistoryReady()));

    if (!this.isDebugHookEnabled()) return;

    if (isLoadTraceEnabled()) {
      let seriesCellCount = 0;
      let barsWithCells = 0;
      for (let index = 0; index < seriesLen; index++) {
        const cells = series.at(index)?.cells.size ?? 0;
        seriesCellCount += cells;
        if (cells > 0) barsWithCells++;
      }
      this.setHookAttr("data-series-cells", String(seriesCellCount));
      this.setHookAttr("data-bars-with-cells", String(barsWithCells));
      const timeMarks = TimeScaleModel.fromSeries(series).marks(this.view);
      this.setHookAttr("data-time-mark-count", String(timeMarks.length));
      this.setHookAttr("data-time-mark-coords", JSON.stringify(timeMarks.map((mark) => ({
        x: Math.round(mark.coord * 10) / 10,
        label: mark.label,
        weight: mark.weight,
      }))));
      this.setHookAttr("data-col-width", String(this.view.colWidth));
      this.setHookAttr("data-plot-width", String(this.view.area.width));
      const traceMidPrice = this.view.priceOfY(this.view.area.top + this.view.area.height / 2);
      this.setHookAttr("data-price-step", String(series.config.priceStep));
      this.setHookAttr("data-cell-height", String(Math.abs(
        this.view.yOfPrice(traceMidPrice)
          - this.view.yOfPrice(traceMidPrice + series.config.priceStep),
      )));
    }

    let tailSig = String(seriesLen);
    const tailCount = Math.min(5, seriesLen);
    for (let i = 0; i < tailCount; i++) {
      const b = series.at(seriesLen - 1 - i);
      if (b) {
        tailSig += "|" + b.startTime + ":" + b.open + ":" + b.high + ":" + b.low + ":" + b.close + ":" + b.volume + ":" + b.count;
      }
    }
    if (tailSig !== this.lastSeriesTailSig) {
      this.lastSeriesTailSig = tailSig;
      this.lastSeriesTailJson = JSON.stringify(
        Array.from({ length: tailCount }, (_, offset) => {
          const bar = series.at(seriesLen - 1 - offset);
          return bar ? {
            time: bar.startTime,
            open: bar.open,
            high: bar.high,
            low: bar.low,
            close: bar.close,
            volume: bar.volume,
            count: bar.count,
          } : null;
        }),
      );
    }
    this.setHookAttr("data-series-tail", this.lastSeriesTailJson);

    const analysis = this.analysisContextForChart();
    const drawings = analysis.drawings;
    const drawingSummary = drawings.marketSummary(this.state.market);
    const range = this.syncController?.getVisibleTimeRange() ?? null;
    const replay = this.replayCoordinator?.getSnapshot() ?? null;

    let automaticPriceCount = 0;
    let automaticPriceMin = Infinity;
    let automaticPriceMax = -Infinity;
    for (const group of [
      analysis.previousWeekStrategyLevels,
      analysis.mondayRangeLevels,
      analysis.nakedPocs,
      analysis.referenceLevels,
    ]) {
      for (const level of group) {
        const price = (level as any).price;
        if (price === undefined || !Number.isFinite(price)) continue;
        automaticPriceCount++;
        if (price < automaticPriceMin) automaticPriceMin = price;
        if (price > automaticPriceMax) automaticPriceMax = price;
      }
    }
    const analysisRevision = this.svc.getAnalysisRevisionSnapshot(this.state.market).revision;

    this.setHookAttr("data-analysis-market", analysis.market);
    this.setHookAttr("data-analysis-revision", String(analysisRevision));
    this.setHookAttr("data-npoc-visible-count", String(analysis.nakedPocs.length));
    this.setHookAttr("data-automatic-level-count", String(automaticPriceCount));
    this.setHookAttr("data-automatic-price-min", automaticPriceCount ? String(automaticPriceMin) : "");
    this.setHookAttr("data-automatic-price-max", automaticPriceCount ? String(automaticPriceMax) : "");
    this.setHookAttr("data-price-auto-scale", String(this.view.isPriceAutoScale()));
    this.setHookAttr("data-active-tool", drawings.activeTool ?? "");
    this.setHookAttr("data-selected", drawingSummary.selectedId ?? "");
    this.setHookAttr("data-selected-count", String(drawingSummary.selectedCount));
    this.setHookAttr("data-drawing-count", String(drawingSummary.types.length));
    this.setHookAttr("data-drawing-types", drawingSummary.types.join(","));
    this.setHookAttr("data-sync-time", this.syncController?.ghostCrosshairTime != null ? String(this.syncController.ghostCrosshairTime) : "");
    this.setHookAttr("data-visible-range", range ? Math.round(range.from) + ":" + Math.round(range.to) : "");
    this.setHookAttr("data-follow-latest", String(this.timeViewport.followsLatest()));
    this.setHookAttr("data-link-group", this.state.linkGroup ?? "");
    this.setHookAttr("data-replay-state", replay?.state ?? "");
    this.setHookAttr("data-replay-visible", replay ? String(replay.visibleBars) : "");
    this.setHookAttr("data-replay-total", replay ? String(replay.totalBars) : "");
  }

  private _setPriceAutoScaleFromControl(autoScale: boolean): void {
    this.view.setPriceAutoScale(autoScale);
    if (autoScale) this._autoFit();
    this.session.invalidate(ChartChange.Viewport);
  }

  private _togglePriceScaleModeFromControl(): ChartPanelState["scaleMode"] {
    const nextMode = this.view.isLogScale() ? "linear" : "log";
    this.view.setScaleMode(nextMode);
    this.setPanelState({ ...this.state, scaleMode: nextMode });
    this.emitStateChange();
    this._autoFit();
    this.session.invalidate(ChartChange.Viewport);
    return nextMode;
  }

  private _fitToData(): void {
    this.view.setScaleMargins(settings.scaleMarginTop, settings.scaleMarginBottom);
    const series = this.pipeline.series;
    if (series.length === 0) {
      this.lastAutoFitSnapshot = null;
      this.lastAutoFitCache = null;
      return;
    }
    const [from, to] = this.renderer.autoscaleRange(this.view, series.length);
    const dataRange = footprintVisiblePriceRange(series, { from, to });
    const range = this.view.priceScale.autoscaleRange(
      { from, to },
      [
        {
          // Reuse the single raw visible-range scan above; recomputing the same
          // visible OHLC high/low through footprintAutoscaleSource doubles the work.
          visible: () => series.length > 0,
          autoscaleInfo: () => (dataRange ? { priceRange: dataRange } : null),
        },
      ],
      { minMove: series.config.priceStep },
    );
    if (range !== null && dataRange !== null) {
      this.view.setScaleRange(range);
      this.lastAutoFitSnapshot = {
        from,
        to,
        min: dataRange.minValue(),
        max: dataRange.maxValue(),
      };
    } else {
      this.lastAutoFitSnapshot = null;
      this.lastAutoFitCache = null;
    }
  }

  private _shouldAutoFitSameBarLiveUpdate(): boolean {
    if (!this.view.isPriceAutoScale()) {
      incrementPerformanceCounter("chart.liveUpdate.autoFit.skip.manual-scale");
      return false;
    }
    const series = this.pipeline.series;
    if (series.length === 0) {
      incrementPerformanceCounter("chart.liveUpdate.autoFit.skip.empty");
      return false;
    }
    const [from, to] = this.renderer.autoscaleRange(this.view, series.length);
    const tailIndex = series.length - 1;
    const tail = series.at(tailIndex);
    if (!tail) return true;
    const decision = decideLiveSameBarAutoFit(this.lastAutoFitSnapshot, { from, to }, tailIndex, tail.low, tail.high);
    incrementPerformanceCounter(`chart.liveUpdate.autoFit.${decision.shouldAutoFit ? "fit" : "skip"}.${decision.reason}`);
    return decision.shouldAutoFit;
  }

  private _autoFit(): void {
    if (!this.view.isPriceAutoScale()) return;
    const series = this.pipeline.series;
    if (series.length > 0 && this.lastAutoFitCache) {
      const [from, to] = this.renderer.autoscaleRange(this.view, series.length);
      const cache = this.lastAutoFitCache;
      if (
        cache.from === from
        && cache.to === to
        && cache.seriesRevision === series.revision
        && cache.areaHeight === this.view.area.height
        && cache.priceScaleMode === this.view.priceScaleMode
        && cache.priceTop === this.view.priceTop
        && cache.pricePerPx === this.view.pricePerPx
        && cache.marginTop === settings.scaleMarginTop
        && cache.marginBottom === settings.scaleMarginBottom
        && cache.offsetX !== this.view.offsetX
      ) {
        cache.offsetX = this.view.offsetX;
        incrementPerformanceCounter("chart.autoFit.skip.subbar-pan");
        return;
      }
    }
    incrementPerformanceCounter("chart.autoFit.count");
    measurePerformance("chart.autoFit", () => this._fitToData());
    if (series.length > 0 && this.lastAutoFitSnapshot !== null) {
      this.lastAutoFitCache = {
        from: this.lastAutoFitSnapshot.from,
        to: this.lastAutoFitSnapshot.to,
        seriesRevision: series.revision,
        areaHeight: this.view.area.height,
        priceScaleMode: this.view.priceScaleMode,
        priceTop: this.view.priceTop,
        pricePerPx: this.view.pricePerPx,
        marginTop: settings.scaleMarginTop,
        marginBottom: settings.scaleMarginBottom,
        offsetX: this.view.offsetX,
      };
    } else {
      this.lastAutoFitCache = null;
    }
  }

  private _applyLayout(width: number, height: number): void {
    const layoutOptions = this.view.chartLayoutOptions;
    const availableHeight = Math.max(1, height - layoutOptions.timeAxisHeight - 1);
    const paneH = this.indicatorController.totalPaneHeight(availableHeight);
    this.view.subPanesH = paneH;
    this.view.priceAxisW = layoutOptions.priceAxisWidth;
    this.view.area = {
      left: 0,
      top: 0,
      width: Math.max(1, width - layoutOptions.priceAxisWidth),
      height: Math.max(1, height - layoutOptions.timeAxisHeight - paneH),
    };
    this.indicatorController.layout(this.view);
  }

  private _layoutFromCurrentSize(): void {
    const cached = this._lastKnownSize;
    const size = cached ?? this.panelRoot.getBoundingClientRect();
    if (size.width <= 0 || size.height <= 0) return;
    this._applyLayout(size.width, size.height);
    this.timeViewport.applyResize(this.pipeline.series.length);
    this.syncController?.applyPendingVisibleTimeRange();
    if (this.pipeline.series.length > 0) this._autoFit();
    this.session.invalidate(ChartChange.Layout | ChartChange.Viewport);
    this._maybeApplyNpoc();
  }

  private _setHistoryLoading(loading: boolean): void {
    if (loading) this.pendingFirstCandleMark = true;
    this.surface.historyOverlay = loading;
    this.surface.historyBackground = false;
    this._hook.setAttribute("data-history-loading", String(loading));
    this._hook.setAttribute("data-history-overlay", String(loading));
    this._hook.setAttribute("data-history-background", "false");
    if (!loading) this.session.invalidate();
  }

  private _revealHistoryCandles(): void {
    if (this._hook.getAttribute("data-history-loading") !== "true") return;
    // Candles are on screen; older history may still be streaming in. Swap the
    // blocking cover for the corner badge until _setHistoryLoading(false).
    this.surface.historyOverlay = false;
    this.surface.historyBackground = true;
    this._hook.setAttribute("data-history-overlay", "false");
    this._hook.setAttribute("data-history-background", "true");
  }

  loadHistory(
    intervalMs?: number,
    opts: { rebuildKlines?: boolean; preferCache?: boolean; twoPhase?: boolean; initialCandles?: InitialCandlePrefetch } = {},
  ): Promise<void> {
    return this.historyController.loadHistory(intervalMs, opts);
  }

  setResidentHeatmapEnabled(enabled: boolean, explicitOverride = false): void {
    this.heatmapGpuCoordinator.setResidentHeatmapEnabled(enabled, explicitOverride);
    this.setHookAttr("data-heatmap-path", this.heatmapGpuCoordinator.getDiagnostics().heatmapPath);
  }

  /**
   * WebGL2 heatmap storage (CE #566): `"auto"` (default) or `"runs"`, which
   * turns the data-texture path off and frees its memory. The worker takes
   * the same value as `heatmapStorage` in its options and state patches.
   */
  setHeatmapStorage(mode: HeatmapStorageMode): void {
    this.heatmapGpuCoordinator.setHeatmapStorage(normalizeHeatmapStorage(mode));
  }

  getHeatmapStorage(): HeatmapStorageMode {
    return this.heatmapGpuCoordinator.getHeatmapStorage();
  }

  whenHeatmapGpuRendererReady(): Promise<void> {
    return this.heatmapGpuCoordinator.whenHeatmapGpuRendererReady();
  }

  whenOrderbookHeatmapReady(): Promise<void> {
    if (this.orderbookHeatmap) return Promise.resolve();
    if (!this.orderbookHeatmapPromise) {
      this.ensureOrderbookHeatmap();
    }
    return this.orderbookHeatmapPromise
      ? this.orderbookHeatmapPromise.then(() => undefined)
      : Promise.resolve();
  }
}

function createChartTestHook(doc: Document, panelId: string): HTMLElement {
  const hook = doc.createElement("div");
  hook.setAttribute("data-testid", "chart-hook");
  hook.setAttribute("aria-hidden", "true");
  hook.setAttribute("data-panel-id", panelId);
  hook.setAttribute("data-hud", "");
  hook.setAttribute("data-series-len", "0");
  hook.setAttribute("data-series-first", "");
  hook.setAttribute("data-series-last", "");
  hook.setAttribute("data-series-interval", "");
  hook.setAttribute("data-series-cells", "0");
  hook.setAttribute("data-bars-with-cells", "0");
  hook.setAttribute("data-series-tail", "[]");
  hook.setAttribute("data-active-tool", "");
  hook.setAttribute("data-selected", "");
  hook.setAttribute("data-selected-count", "0");
  hook.setAttribute("data-drawing-count", "0");
  hook.setAttribute("data-drawing-types", "");
  hook.setAttribute("data-sync-time", "");
  hook.setAttribute("data-visible-range", "");
  hook.setAttribute("data-follow-latest", "true");
  hook.setAttribute("data-history-loading", "false");
  hook.setAttribute("data-history-overlay", "false");
  hook.setAttribute("data-history-background", "false");
  hook.setAttribute("data-timeframe", "");
  hook.setAttribute("data-link-group", "");
  hook.setAttribute("data-replay-state", "");
  hook.setAttribute("data-replay-visible", "");
  hook.setAttribute("data-replay-total", "");
  hook.setAttribute("data-gpu-backend", "webgl2");
  hook.setAttribute("data-heatmap-path", "cpu");
  hook.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;opacity:0;pointer-events:none;";
  return hook;
}

const PRICE_STEP_MOUNT_FALLBACK = 10;
const PRICE_STEP_BACKGROUND_RETRY_DELAYS_MS = [5_000, 15_000, 30_000];

async function withMetadataFallback<T>(promise: Promise<T>, fallback: T, timeoutMs = 1500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs);
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const FALLBACK_TIMEFRAME = TIMEFRAMES[2];

async function buildChartRuntime(
  panelRoot: HTMLElement,
  initialState: ChartPanelState,
  services: ChartRuntimeServices,
  panelId: string,
  surface: ChartSurfaceModel,
  onStateChange?: (next: ChartPanelState) => void,
  options?: MountChartRuntimeOptions,
  mountSignal?: AbortSignal,
): Promise<ChartRuntimeImpl> {
  const doc = panelRoot.ownerDocument;
  const tf = resolveTimeframeSpec(initialState.timeframe);
  if (!tf) {
    // An unknown saved timeframe opens on the fallback, and the state says so too; otherwise
    // the panel would show and persist a timeframe its data does not use.
    console.warn("[ChartRuntime] unknown timeframe, using fallback", {
      requested: initialState.timeframe,
      fallback: FALLBACK_TIMEFRAME.label,
    });
    initialState = { ...initialState, timeframe: FALLBACK_TIMEFRAME.label };
  } else if (tf.label !== initialState.timeframe) {
    initialState = { ...initialState, timeframe: tf.label };
  }
  const timeframe = tf ?? FALLBACK_TIMEFRAME;

  const hook = createChartTestHook(doc, panelId);
  panelRoot.appendChild(hook);

  let gpuCanvas = doc.createElement("canvas");
  const annotationCanvas = doc.createElement("canvas");
  const interactionCanvas = doc.createElement("canvas");
  gpuCanvas.dataset.chartSurface = "gpu-scene";
  gpuCanvas.setAttribute("aria-hidden", "true");
  annotationCanvas.dataset.chartSurface = "annotation";
  annotationCanvas.setAttribute("aria-hidden", "true");
  configureInteractionCanvasAttributes(interactionCanvas, initialState);
  gpuCanvas.style.cssText = "position:absolute;inset:0;z-index:1;width:100%;height:100%;pointer-events:none;";
  annotationCanvas.style.cssText = "position:absolute;inset:0;z-index:2;width:100%;height:100%;pointer-events:none;";
  // touch-action:none hands every touch to the pointer handlers (pan, pinch, long press); without it
  // the browser claims the gesture and cancels it, or zooms the whole page on a pinch.
  interactionCanvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:auto;"
    + "touch-action:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;"
    + "-webkit-tap-highlight-color:transparent;";
  interactionCanvas.style.zIndex = String(Number(annotationCanvas.style.zIndex) + 1);
  panelRoot.append(gpuCanvas, annotationCanvas, interactionCanvas);

  const display = resolveChartDisplayOptions(chartHost().displayOptions?.());
  const gpuSettings = readGpuSettings(doc.defaultView);
  const annotationCtx2d = annotationCanvas.getContext("2d");
  const interactionCtx2d = interactionCanvas.getContext("2d");

  const cleanupMountDom = (): void => {
    hook.remove();
    gpuCanvas.remove();
    annotationCanvas.remove();
    interactionCanvas.remove();
  };

  if (!annotationCtx2d || !interactionCtx2d) {
    cleanupMountDom();
    throw new Error("ChartRuntime: canvas contexts unavailable");
  }

  // Price step and precision do not depend on the GPU surface. Start them before the surface is
  // created so their requests run while a WebGPU adapter and device are requested, not after.
  let priceStepPromise: Promise<{ step: number; resolved: boolean }>;
  let pricePrecisionPromise: Promise<number | undefined>;
  try {
    priceStepPromise = services.fetchPriceStepResult
      ? services.fetchPriceStepResult(initialState.market)
      : services.fetchPriceStep(initialState.market).then((step) => ({ step, resolved: true }));
    // Nothing awaits these if the surface setup below throws: keep their rejections handled.
    void priceStepPromise.catch(() => undefined);
    pricePrecisionPromise = services.fetchPricePrecision(initialState.market);
    void pricePrecisionPromise.catch(() => undefined);
  } catch (err) {
    cleanupMountDom();
    throw err;
  }

  // The first history request needs the price step, not the GPU surface (#547). Start the
  // opening candle request as soon as the step is known, so it runs while a WebGPU adapter
  // and device are requested. The mounted chart's first load takes its response.
  const stepReady = withMetadataFallback(
    priceStepPromise,
    { step: PRICE_STEP_MOUNT_FALLBACK, resolved: false },
    PRICE_STEP_RESOLVE_TIMEOUT_MS,
  );
  const mountAbort = new AbortController();
  const initialCandles: { current: InitialCandlePrefetch | null } = { current: null };
  mountAbort.signal.addEventListener("abort", () => initialCandles.current?.abort(), { once: true });
  if (mountSignal?.aborted) mountAbort.abort();
  else mountSignal?.addEventListener("abort", () => mountAbort.abort(), { once: true });
  // A tick, volume or range bar panel (CE #533) loads trade-bar history instead of time candles.
  const opensWithTradeBars = panelTradeBarType(
    constrainChartTypeForMarket(initialState.market, initialState.chartType ?? settings.chartType),
    initialState.barType,
  ) !== null;
  // Its trade-bar code starts loading now, while the surface is set up; a failure is
  // reported by the runtime when it needs the code.
  if (opensWithTradeBars) void loadChartTradeBarModules().catch(() => undefined);
  void stepReady.then((result) => {
    if (mountAbort.signal.aborted || opensWithTradeBars) return;
    initialCandles.current = InitialCandlePrefetch.start(initialState.market, timeframe.ms, result.step);
  });

  let gpuSurface: GpuSurface;
  let gl: WebGL2RenderingContext | null = null;

  try {
    if (gpuSettings.backend === "canvas2d") {
      gpuSurface = createGpuSurface(gpuCanvas, "canvas2d");
    } else if (gpuSettings.backend === "webgl2" || (gpuSettings.backend === "auto" && !isWebGpuSupported())) {
      gl = getChartWebGl2Context(gpuCanvas, display.webgl);
      gpuSurface = createGpuSurface(gpuCanvas, gpuSettings.backend, gl);
      gl = gpuSurface.kind === "webgl2" ? (gpuSurface.getGlContext?.() ?? gl) : null;
    } else {
      gpuSurface = await createGpuSurfaceAsync(
        gpuCanvas,
        gpuSettings.backend,
        undefined,
        (c) => getChartWebGl2Context(c as HTMLCanvasElement, display.webgl),
        { powerPreference: display.webgl.powerPreference },
      );
      gl = gpuSurface.kind === "webgl2" ? (gpuSurface.getGlContext?.() ?? null) : null;
      if (!gl && gpuSurface.kind === "webgl2") {
        incrementPerformanceCounter("chart.gpu.contextCreateFailed");
        gpuSurface.dispose();
        throw new Error("ChartRuntime: canvas contexts unavailable");
      }
    }
  } catch (err) {
    mountAbort.abort();
    cleanupMountDom();
    throw err;
  }

  // A panel disposed while its surface was being set up starts no history load.
  const stopIfDisposed = (): void => {
    if (!mountAbort.signal.aborted) return;
    try { gpuSurface.dispose(); } catch {}
    cleanupMountDom();
    throw new DOMException("ChartRuntime: disposed while mounting", "AbortError");
  };
  stopIfDisposed();

  if (gpuSurface.canvas !== gpuCanvas) {
    const resolvedGpuCanvas = gpuSurface.canvas as HTMLCanvasElement;
    resolvedGpuCanvas.dataset.chartSurface = "gpu-scene";
    resolvedGpuCanvas.setAttribute?.("aria-hidden", "true");
    if (gpuCanvas.style?.cssText) {
      resolvedGpuCanvas.style.cssText = gpuCanvas.style.cssText;
    }
    if (gpuCanvas.parentNode) {
      gpuCanvas.replaceWith(resolvedGpuCanvas);
    } else {
      panelRoot.insertBefore(resolvedGpuCanvas, annotationCanvas);
    }
    gpuCanvas.width = 0;
    gpuCanvas.height = 0;
    gpuCanvas = resolvedGpuCanvas;
  }
  hook.setAttribute("data-gpu-backend", gpuSurface.kind);

  const [stepResult, pricePrecision] = await Promise.all([
    stepReady,
    withMetadataFallback(pricePrecisionPromise, undefined),
  ]);
  stopIfDisposed();
  const priceStep = stepResult.step;
  const usedFallbackStep = !stepResult.resolved;

  // The server-step handoff stays inert until the runtime exists and actual history
  // begins below, so construction-time metadata can never re-enter a half-built runtime.
  let onServerPriceStep: ((step: number) => void | Promise<void>) | null = null;
  const pipeline = new ChartDataPipeline({
    market: initialState.market,
    intervalMs: timeframe.ms,
    priceStep,
    pricePrecision,
    services,
    onDataDegraded: (degraded, detail) => chartHost().setDataDegraded(panelId, degraded, detail),
    onServerPriceStep: (step) => onServerPriceStep?.(step),
  });

  const runtime = new ChartRuntimeImpl(
    initialState, services,
    gpuCanvas, annotationCanvas, interactionCanvas, gl, annotationCtx2d, interactionCtx2d,
    panelRoot, surface, pipeline, panelId, hook, display,
    gpuSurface,
    options,
  );
  runtime.setHeatmapStorage(normalizeHeatmapStorage(gpuSettings.heatmapStorage));
  runtime.setResidentHeatmapEnabled(gpuSettings.residentHeatmap, gpuSettings.residentHeatmapExplicit === true);

  let currentBackendPref = gpuSettings.backend;
  let swapRequestId = 0;
  const cleanupDetachedCanvas = (canvas: HTMLCanvasElement | OffscreenCanvas | null | undefined): void => {
    if (!canvas) return;
    try { canvas.width = 0; } catch {}
    try { canvas.height = 0; } catch {}
    if ("remove" in canvas) {
      try { canvas.remove?.(); } catch {}
    }
  };
  const unbindGpuSettings = onGpuSettingsChange(async () => {
    if (runtime.getDiagnostics().disposed) return;
    const nextSettings = readGpuSettings(doc.defaultView);
    runtime.setHeatmapStorage(normalizeHeatmapStorage(nextSettings.heatmapStorage));
    runtime.setResidentHeatmapEnabled(nextSettings.residentHeatmap, nextSettings.residentHeatmapExplicit === true);

    if (nextSettings.backend === currentBackendPref) {
      swapRequestId++;
      runtime.session.invalidateSurface(ChartSurfaceDirty.All);
      return;
    }

    const requestId = ++swapRequestId;
    const nextCanvas = doc.createElement("canvas");
    let nextSurface: GpuSurface | null = null;
    try {
      nextSurface = await createGpuSurfaceAsync(
        nextCanvas,
        nextSettings.backend,
        undefined,
        (c) => getChartWebGl2Context(c as HTMLCanvasElement, display.webgl),
        { powerPreference: runtime.displayOptions.webgl.powerPreference },
      );
      if (runtime.getDiagnostics().disposed || requestId !== swapRequestId) {
        const createdCanvas = nextSurface.canvas;
        try { nextSurface.dispose(); } catch {}
        cleanupDetachedCanvas(createdCanvas);
        if (nextCanvas !== createdCanvas) cleanupDetachedCanvas(nextCanvas);
        return;
      }
      runtime.session.replaceSurface(nextSurface, (canvasNext: HTMLCanvasElement, canvasPrev: HTMLCanvasElement) => {
        canvasPrev.replaceWith(canvasNext);
        canvasPrev.width = 0;
        canvasPrev.height = 0;
        hook.setAttribute("data-gpu-backend", nextSurface!.kind);
      });
      runtime.setResidentHeatmapEnabled(nextSettings.residentHeatmap, nextSettings.residentHeatmapExplicit === true);
      if (nextSurface.canvas !== nextCanvas) {
        cleanupDetachedCanvas(nextCanvas);
      }
      currentBackendPref = nextSettings.backend;
    } catch (err) {
      if (nextSurface) {
        const createdCanvas = nextSurface.canvas;
        try { nextSurface.dispose(); } catch {}
        cleanupDetachedCanvas(createdCanvas);
      }
      cleanupDetachedCanvas(nextCanvas);
      console.error("[ChartRuntime] onGpuSettingsChange failed to replace surface", err);
    }
  });
  runtime.disposalSignal.addEventListener("abort", unbindGpuSettings, { once: true });
  runtime.installDebugGlobals();
  if (onStateChange) {
    runtime.onStateChange = onStateChange;
    const persistableInitial = runtime.getPersistableState();
    if (persistableInitial.chartType !== initialState.chartType || !tf) onStateChange(persistableInitial);
  }

  onServerPriceStep = (step) => {
    if (runtime.getDiagnostics().disposed) return;
    // The pipeline only reports the served grid; adoption goes through the managed
    // public setter (pipeline generation/cancel/reset + covered reload) so the
    // mismatched snapshot cannot commit under the fallback grid. The late compare
    // keeps an already-adopted equal step free of epoch/reset/reload. The owned
    // adoption promise is returned so the pipeline's selection correction can
    // await the covered replacement commit; the side catch keeps ignored
    // invocations free of unhandled rejections.
    if (step === runtime.getPriceStep()) return;
    const adoption = runtime.setPriceStep(step);
    adoption.catch(() => { /* history failures surface through the load error state */ });
    return adoption;
  };
  runtime.disposalSignal.addEventListener("abort", () => mountAbort.abort(), { once: true });
  const initialHistoryLoad = runtime.loadHistory(undefined, {
    twoPhase: true,
    initialCandles: initialCandles.current ?? undefined,
  });
  void initialHistoryLoad.catch(() => undefined);
  // A prefetch the first load did not take (another step, a newer open bar) is not needed.
  const releaseInitialCandles = (): void => initialCandles.current?.abort();
  void initialHistoryLoad.then(releaseInitialCandles, releaseInitialCandles);
  runtime.trackInitialHistoryLoad(initialHistoryLoad);

  if (usedFallbackStep) {
    const requestedMarket = initialState.market;
    const applyResolvedStep = async (result: { step: number; resolved: boolean }) => {
      if (!result.resolved) return false;
      if (runtime.getDiagnostics().disposed) return true;
      if (runtime.getState().market !== requestedMarket) return true;
      if (!Number.isFinite(result.step) || result.step <= 0) return true;
      await initialHistoryLoad;
      if (runtime.getDiagnostics().disposed) return true;
      if (runtime.getState().market !== requestedMarket) return true;
      // Compare against the step the runtime runs now: a server-corrected grid
      // (history metadata adoption) must not be reset or reloaded again.
      if (result.step !== runtime.getPriceStep()) await runtime.setPriceStep(result.step);
      return true;
    };
    void (async () => {
      if (await applyResolvedStep(await priceStepPromise)) return;
      if (!services.fetchPriceStepResult) return;
      for (const delay of PRICE_STEP_BACKGROUND_RETRY_DELAYS_MS) {
        if (!(await abortableDelay(delay, runtime.disposalSignal))) return;
        if (runtime.getState().market !== requestedMarket) return;
        if (await applyResolvedStep(await services.fetchPriceStepResult(requestedMarket))) return;
      }
    })().catch(() => { /* keep fallback step on metadata failure */ });
  }

  void pricePrecisionPromise.then((realPrecision) => {
    if (runtime.getDiagnostics().disposed) return;
    if (runtime.getState().market !== initialState.market) return;
    if (realPrecision === undefined || realPrecision === pricePrecision) return;
    pipeline.series.setPricePrecision(realPrecision);
    runtime.invalidate();
  }).catch(() => { /* keep fallback precision on metadata failure */ });

  return runtime;
}

/**
 * Mount a chart runtime into `panelRoot`, the root element of the Svelte
 * ChartSurface. The runtime appends its canvases and test hook there and
 * reports visible UI state through `surface`.
 */
export function mountChartRuntime(
  panelRoot: HTMLElement,
  initialState: ChartPanelState,
  services: ChartRuntimeServices,
  panelId: string,
  surface: ChartSurfaceModel,
  onStateChange?: (next: ChartPanelState) => void,
  options?: MountChartRuntimeOptions,
): ChartMountHandle {
  let runtime: ChartRuntimeImpl | null = null;
  let disposed = false;
  let pendingState: ChartPanelState | null = null;
  let pendingPanelPriority: ChartRenderPriority | undefined;
  let pendingPartialTailRedrawEnabled: boolean | undefined;
  let pendingInteractionQuality: ChartInteractionQualityOption | undefined;
  let pendingHeatmapPalette: HeatmapPaletteInput | null | undefined;
  surface.status = "loading";
  // Disposing the panel while it mounts cancels the requests the mount already started.
  const mountAbort = new AbortController();

  void buildChartRuntime(panelRoot, initialState, services, panelId, surface, onStateChange, options, mountAbort.signal).then((built) => {
    if (disposed) {
      built.dispose();
      return;
    }
    surface.status = "ready";
    runtime = built;
    if (pendingPanelPriority !== undefined) {
      const p = pendingPanelPriority;
      pendingPanelPriority = undefined;
      runtime.setPanelPriority(p);
    }
    if (pendingPartialTailRedrawEnabled !== undefined) {
      const enabled = pendingPartialTailRedrawEnabled;
      pendingPartialTailRedrawEnabled = undefined;
      runtime.setPartialTailRedrawEnabled(enabled);
    }
    if (pendingInteractionQuality !== undefined) {
      const quality = pendingInteractionQuality;
      pendingInteractionQuality = undefined;
      runtime.setInteractionQuality(quality);
    }
    if (pendingHeatmapPalette !== undefined) {
      const palette = pendingHeatmapPalette;
      pendingHeatmapPalette = undefined;
      runtime.setHeatmapPalette(palette);
    }
    if (pendingState) {
      const toApply = pendingState;
      pendingState = null;
      runtime.updateState(toApply);
    }
  }).catch((error) => {
    mountAbort.abort();
    // A panel disposed while mounting has nothing to report.
    if (disposed) return;
    console.error("[ChartRuntime] mount failed:", error);
    if (!disposed) surface.status = "failed";
  });

  return {
    dispose: () => {
      disposed = true;
      mountAbort.abort();
      pendingState = null;
      pendingPanelPriority = undefined;
      pendingPartialTailRedrawEnabled = undefined;
      pendingInteractionQuality = undefined;
      pendingHeatmapPalette = undefined;
      runtime?.dispose();
      runtime = null;
    },
    updateState: (next: ChartPanelState) => {
      if (runtime) runtime.updateState(next);
      else pendingState = next;
    },
    setPanelPriority: (priority: ChartRenderPriority) => {
      if (runtime) runtime.setPanelPriority(priority);
      else pendingPanelPriority = priority;
    },
    setPartialTailRedrawEnabled: (enabled: boolean) => {
      if (runtime) runtime.setPartialTailRedrawEnabled(enabled);
      else pendingPartialTailRedrawEnabled = enabled;
    },
    setInteractionQuality: (option: ChartInteractionQualityOption) => {
      if (runtime) runtime.setInteractionQuality(option);
      else pendingInteractionQuality = option;
    },
    setHeatmapPalette: (input: HeatmapPaletteInput | null) => {
      if (disposed) return false;
      if (runtime) return runtime.setHeatmapPalette(input);
      if (!resolveHeatmapPaletteUpdate(input).ok) return false;
      pendingHeatmapPalette = input;
      return true;
    },
  };
}
