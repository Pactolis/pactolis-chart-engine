// What a mounted chart offers its host.
import type { ChartPanelState, ChartType, LinkGroupColor, TpoMode } from "../../core/chartPanelState.js";
import type { AutomaticLevelsAsOf } from "../../core/analysisContext.js";
import type { ChartAnalysisSnapshot, AnalysisSnapshotOptions } from "../../core/analysisSnapshot.js";
import type { InteractionQualityController, InteractionQualityPolicy } from "../../core/render/interactionQuality.js";
import type { ChartChange } from "../../core/render/scene/chartScene.js";
import type { NakedPocLevel } from "../../core/analysis/nakedPoc.js";
import type { ReplaySnapshot } from "../replay/replayController.js";
import type { ChartMemoryDiagnostics } from "./chartMemoryDiagnostics.js";
import type { IndicatorInstance, IndicatorPaneScaleMode } from "../indicators/types.js";
import type { CandlestickStyle, FootprintCellData, TpoBracketSize, TpoMarkerSettings, TpoLayoutSettings, ResolvedTpoOrderFlowProfileSettings, TpoOrderFlowProfileSettings, TpoPriceView, TpoProfilePeriod, SessionWindow } from "../../core/settings.js";
import type { ChartCaptureReadiness } from "./captureReadiness.js";
import type { ChartDataState } from "./chartDataState.js";
import type { NativeChartCapture } from "./nativeCapture.js";
import type { HeatmapStorageMode } from "../../core/gpu/gpuSettings.js";
import type { ChartRenderPriority } from "./globalRenderScheduler.js";
import type { ChartHeatmapGpuCoordinator } from "./ChartHeatmapGpuCoordinator.js";
import type { ChartHorizontalViews } from "../../core/engine/horizontalViewModes.js";
import type { OrderbookHeatmapOverlay, LiveHeatmapTailEvent } from "../orderbook/heatmapOverlay.js";
import type { HeatmapEventMarker, OrderbookHeatmapHistoryPredicate, OrderbookHeatmapRuntimeStatus } from "../orderbook/heatmapContracts.js";
import type { BookProfileSettings, BookProfileSnapshot } from "../orderbook/bookProfileContracts.js";
import type { HeatmapPaletteInput } from "../../core/orderbookHeatmap/heatmapPalette.js";
import type { FootprintCellConsumer } from "../../core/footprintCellDemand.js";
import type { TradeBarStatus } from "./ChartTradeBarController.js";
import type { HostFootprintPart, HostFootprintResult } from "./pipeline/hostFootprint.js";

export type { HostFootprintBar, HostFootprintPart, HostFootprintResult } from "./pipeline/hostFootprint.js";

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
  /** App-computed event markers drawn on top of the orderbook heatmap (`null` or `[]` clears). */
  setOrderbookHeatmapMarkers?(markers: readonly HeatmapEventMarker[] | null): void;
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
   * Footprint cells the host supplies for a market it announced with `setHostFootprintSupport`
   * (CE #804). Call it once per part, newest part first; only the bars of the part change and the
   * view does not move. A part for another market, timeframe or price step is reported `stale`.
   * Throws `DataContractError` on malformed cells, before anything changes.
   */
  applyHostFootprintCells?(part: HostFootprintPart): HostFootprintResult;
  /**
   * Open times of the loaded bars that still wait for the host's cells, newest first (CE #804).
   * Read it after a load, a timeframe or price step change and a stream interruption.
   */
  getHostFootprintGaps?(): number[];
  /**
   * Bars the chart holds now, the open bar included. During replay this is the replayed part.
   * Unlike `getAnalysisSnapshot()` it reads no footprint cells and works during replay.
   */
  getBarCount?(): number;
  activate(): void;
  deactivate(): void;
  setPanelPriority(priority: ChartRenderPriority): void;
  getPanelPriority(): ChartRenderPriority;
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
  /** `false` gives this chart its own animation frame callback instead of the shared, budgeted one (CE #509). */
  readonly useGlobalScheduler?: boolean;
  readonly interactionQuality?: ChartInteractionQualityOption;
  /**
   * Defer footprint cells while nothing on the chart reads them (CE #549). Default `true`;
   * `false` keeps loading every cell with the candles. See `ChartRuntime.setDeferFootprintCells`.
   */
  readonly deferFootprintCells?: boolean;
  /** Optional predicate declaring which markets have app-provided stored heatmap history. */
  readonly hasOrderbookHeatmapHistory?: OrderbookHeatmapHistoryPredicate;
}

export interface ChartMountHandle {
  dispose(): void;
  updateState(next: ChartPanelState): void;
  setPanelPriority?(priority: ChartRenderPriority): void;
  setInteractionQuality?(option: ChartInteractionQualityOption): void;
  /** Same contract as `ChartRuntime.setHeatmapPalette`; a palette set before the chart is ready applies when it mounts. */
  setHeatmapPalette?(input: HeatmapPaletteInput | null): boolean;
}
