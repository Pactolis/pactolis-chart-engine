/**
 * Worker-ready chart runtime protocol, bounded credit/backpressure queue,
 * and explicit main-thread vs worker host boundary manifest.
 *
 * Strictly DOM-free: must never reference browser global DOM or window objects.
 */

import type { HeatmapTier } from "../../orderbook/heatmapModel.js";
import type { TradeBarWire } from "../../../core/tradeBars/tradeBarContract.js";
import type { FootprintCellConsumer } from "../../../core/footprintCellDemand.js";
import type { BookProfileSettings, BookProfileSnapshot } from "../../orderbook/bookProfileContracts.js";
import type { HeatmapPaletteInput } from "../../../core/orderbookHeatmap/heatmapPalette.js";
import type { OrderbookHeatmapSettings } from "../../../core/orderbookHeatmap/settings.js";
import type { InteractionQualityPolicy } from "../../../core/render/interactionQuality.js";
import type {
  CandlestickStyle,
  ImbalanceRatio,
  TpoBracketSize,
  TpoLayoutSettings,
  TpoMarkerSettings,
  TpoOrderFlowProfileSettings,
  TpoPriceView,
  TpoProfilePeriod,
  SessionWindow,
} from "../../../core/settings.js";
import type { ChartHorizontalViews } from "../../../core/engine/horizontalViewModes.js";
import type { IndicatorInstance } from "../../indicators/types.js";
import type { HigherTimeframe, HigherTimeframeCandle } from "../../indicators/higherTimeframeOhlc.js";
import type { ChartMemoryDiagnostics } from "../chartMemoryDiagnostics.js";

export type WorkerPortChannel = "ingress" | "history" | "main";

export type WorkerSurfaceRole = "gpu-scene" | "annotation" | "interaction";

export type WorkerInputEvent =
  | {
      type: "pointermove";
      x: number;
      y: number;
      buttons?: number;
      modifiers?: number;
      timestamp: number;
    }
  | {
      type: "wheel";
      x: number;
      y: number;
      deltaX: number;
      deltaY: number;
      deltaMode?: number;
      timestamp: number;
    }
  | {
      type: "pointerdown" | "pointerup";
      x: number;
      y: number;
      button: number;
      buttons?: number;
      timestamp: number;
    }
  | {
      type: "keydown";
      key: string;
      code: string;
      ctrlKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
      metaKey?: boolean;
      timestamp: number;
    }
  | {
      type: "blur";
      timestamp: number;
    };

export interface WorkerHistoryBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  delta?: number;
  count?: number;
  cells?: ReadonlyArray<readonly [number, number, number]>;
}

export interface WorkerChartStatePatch {
  timeframe?: string;
  intervalMs?: number;
  chartType?: "footprint" | "footprintProfile" | "candlestick" | "tpo";
  cellData?:
    | "bidask"
    | "volume"
    | "delta"
    | "deltaPct"
    | "count"
    | "countBidask"
    | "avgTradeSize"
    | "avgTradeSizeBidask";
  tpoMode?: "blocks" | "letters";
  tpoProfilePeriod?: TpoProfilePeriod;
  tpoBracketSize?: TpoBracketSize;
  tpoPriceView?: TpoPriceView;
  tpoOrderFlowProfile?: Partial<TpoOrderFlowProfileSettings>;
  /** Candlestick sub-mode (CE #534); absent leaves the current style. */
  candleStyle?: CandlestickStyle;
  /**
   * Bar type (CE #533): `"time"`, `"tick:N"`, `"volume:V"` or `"range:R"`; absent leaves
   * the current one. Only candlestick and footprint draw trade bars; other chart types
   * keep time bars. Trade-bar history then comes as `history:trade-bars`.
   */
  barType?: string;
  /** Per-panel TPO markers (CE #535); merged into the worker's current markers. */
  tpoMarkers?: Partial<TpoMarkerSettings>;
  /** OFP/TPO gap and OFP width share (CE #531); merged into the worker's current layout. */
  tpoLayout?: Partial<TpoLayoutSettings>;
  /** Saved per-view horizontal zoom (CE #531), e.g. from a loaded layout; replaces the worker's memory. */
  horizontalViews?: ChartHorizontalViews;
  /** User session windows (UTC ms) for session profiles; `null` clears them. */
  sessionWindows?: readonly SessionWindow[] | null;
  scaleMode?: "linear" | "log";
  orderbookHeatmapMode?: "off" | "single" | "aggregated" | "custom";
  orderbookHeatmapSettings?: Partial<OrderbookHeatmapSettings>;
  /** Custom heatmap palette as data (CE #540); null returns to the settings palette. The worker re-validates it. */
  heatmapPalette?: HeatmapPaletteInput | null;
  residentHeatmap?: boolean;
  residentHeatmapExplicit?: boolean;
  /** WebGL2 heatmap storage (CE #566); same meaning as `GpuSettings.heatmapStorage`. */
  heatmapStorage?: "auto" | "runs";
  indicators?: ReadonlyArray<IndicatorInstance>;
  /** Indicator warm-up mode (CE #541): unwarmed values are not drawn and are labelled. */
  indicatorWarmup?: boolean;
  /**
   * Footprint cell deferral (CE #549), on by default. The worker does not fetch history: it
   * reports with a `footprint-cell-demand` diagnostic whether it reads cells, and the host that
   * feeds history decides whether to load phase 2.
   */
  deferFootprintCells?: boolean;
  /** Higher-timeframe candles for HTF moving averages (CE #541), fetched by the host. */
  higherTimeframeCandles?: {
    market: string;
    timeframe: HigherTimeframe;
    candles: ReadonlyArray<HigherTimeframeCandle>;
  };
  telemetryEnabled?: boolean;
  priceStep?: number;
  pricePrecision?: number;
  backendPreference?: "auto" | "webgpu" | "webgl2" | "canvas2d";
  candles?: boolean;
  heat?: boolean;
  cellNumbers?: boolean;
  poc?: boolean;
  stackedImbalance?: boolean;
  stackedImbalanceZones?: boolean;
  unfinishedAuction?: boolean;
  absorptionFrames?: boolean;
  imbalanceRatio?: ImbalanceRatio;
  imbalanceMinShare?: number;
  interactionQuality?: boolean | Partial<InteractionQualityPolicy>;
  /** Order book profile snapshot (`null` clears it). */
  bookProfile?: BookProfileSnapshot | null;
  /** Order book profile settings, merged into the current ones. */
  bookProfileSettings?: Partial<BookProfileSettings>;
  /** Replay mode state so orderbook heatmap and book profile isolate live updates in the worker. */
  replayActive?: boolean;
  /** Current replay clock (`virtualTime` in ms), or `null` when unavailable/inactive. */
  replayTime?: number | null;
}

export interface WorkerChartInit {
  surfaces: ReadonlyArray<WorkerSurfaceDescriptor>;
  viewport: { width: number; height: number; dpr: number };
  backendPreference?: "auto" | "webgpu" | "webgl2" | "canvas2d";
  offscreenCanvases?: Partial<Record<WorkerSurfaceRole, OffscreenCanvas>>;
  interactionQuality?: boolean | Partial<InteractionQualityPolicy>;
}

export interface WorkerSurfaceDescriptor {
  role: WorkerSurfaceRole;
  zIndex: number;
  width: number;
  height: number;
  dpr: number;
}

export interface WorkerEnvelopeBase<
  C extends WorkerPortChannel = WorkerPortChannel,
  K extends string = string,
  P = unknown,
> {
  channel: C;
  kind: K;
  panelId: string;
  marketId: string;
  generation: number;
  seq: number;
  revision: number;
  requestId?: string;
  abort?: boolean;
  credit?: number;
  ack?: number;
  transfer?: Transferable[];
  payload: P;
}

export interface HeatmapProtocolBar {
  t: number;
  cells: ReadonlyArray<readonly [number, number, number]>;
}

const HEATMAP_BUFFER_MAGIC = 0x50484d31; // "PHM1"

/**
 * Encodes heatmap bars into a compact transferable binary ArrayBuffer:
 * [u32 magic, u32 barCount, (f64 timestamp, u32 cellCount, f64[3 * cellCount] (p, b, a))...]
 */
export function encodeHeatmapBarsToBuffer(bars: readonly HeatmapProtocolBar[]): ArrayBuffer {
  let totalBytes = 8;
  for (let i = 0; i < bars.length; i++) {
    totalBytes += 12 + bars[i].cells.length * 24;
  }
  const buffer = new ArrayBuffer(totalBytes);
  const view = new DataView(buffer);
  view.setUint32(0, HEATMAP_BUFFER_MAGIC, true);
  view.setUint32(4, bars.length, true);
  let offset = 8;
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    const cells = bar.cells;
    view.setFloat64(offset, bar.t, true);
    view.setUint32(offset + 8, cells.length, true);
    offset += 12;
    for (let c = 0; c < cells.length; c++) {
      const cell = cells[c];
      view.setFloat64(offset, cell[0], true);
      view.setFloat64(offset + 8, cell[1], true);
      view.setFloat64(offset + 16, cell[2], true);
      offset += 24;
    }
  }
  return buffer;
}

export function decodeHeatmapBarsFromBuffer(buffer: ArrayBuffer): Array<{ t: number; cells: Array<[number, number, number]> }> {
  if (buffer.byteLength < 8) {
    throw new Error("Heatmap binary payload truncated: missing header");
  }
  const view = new DataView(buffer);
  const magic = view.getUint32(0, true);
  if (magic !== HEATMAP_BUFFER_MAGIC) {
    throw new Error(`Heatmap binary payload invalid magic: 0x${magic.toString(16)}`);
  }
  const barCount = view.getUint32(4, true);
  if (barCount * 12 > buffer.byteLength - 8) {
    throw new Error("Heatmap binary payload truncated: bar header");
  }
  const bars: Array<{ t: number; cells: Array<[number, number, number]> }> = new Array(barCount);
  let offset = 8;
  for (let i = 0; i < barCount; i++) {
    if (offset + 12 > buffer.byteLength) {
      throw new Error("Heatmap binary payload truncated: bar header");
    }
    const t = view.getFloat64(offset, true);
    const cellCount = view.getUint32(offset + 8, true);
    offset += 12;
    if (offset + cellCount * 24 > buffer.byteLength) {
      throw new Error("Heatmap binary payload truncated: cells");
    }
    const cells: Array<[number, number, number]> = new Array(cellCount);
    for (let c = 0; c < cellCount; c++) {
      cells[c] = [
        view.getFloat64(offset, true),
        view.getFloat64(offset + 8, true),
        view.getFloat64(offset + 16, true),
      ];
      offset += 24;
    }
    bars[i] = { t, cells };
  }
  return bars;
}

/** `ingress:ticks` schema 1: `[timestamp, price, size, sideFlag]`, `sideFlag` -1 for a sell. */
export const INGRESS_TICKS_STRIDE = 4;
/**
 * `ingress:ticks` schema 2 (CE #733): schema 1 plus `[tradeId, tradeCount, flags]`.
 *   - `tradeId`: the numeric trade id, or -1 without one. An id that is not a plain decimal
 *     number up to `Number.MAX_SAFE_INTEGER` goes in the payload's `ids`.
 *   - `tradeCount`: raw fills in the trade, 0 when unknown.
 *   - `flags`: bit 0 (`INGRESS_TICK_LIQUIDATION`) marks a liquidation.
 */
export const INGRESS_TICKS_STRIDE_V2 = 7;
export const INGRESS_TICK_LIQUIDATION = 1;

export type IngressTicksPayload = {
  buffer: ArrayBuffer;
  count: number;
  firstSeq: number;
  schema: 1 | 2;
  /** Schema 2: the ids of ticks whose `tradeId` is -1, by position in the batch. */
  ids?: ReadonlyArray<readonly [index: number, id: string]>;
};

export type IngressWorkerMessage =
  | WorkerEnvelopeBase<
      "ingress",
      "ingress:tick",
      {
        price: number;
        size: number;
        timestamp: number;
        side?: "buy" | "sell";
        tradeId?: string;
        /** Raw fills in the trade; absent means one. */
        tradeCount?: number;
        liquidation?: boolean;
      }
    >
  | WorkerEnvelopeBase<"ingress", "ingress:ticks", IngressTicksPayload>
  | WorkerEnvelopeBase<
      "ingress",
      "ingress:bar",
      WorkerHistoryBar & {
        timeframe?: string;
        closed?: boolean;
      }
    >
  | WorkerEnvelopeBase<
      "ingress",
      "ingress:book",
      {
        bids?: ArrayBuffer;
        asks?: ArrayBuffer;
        timestamp: number;
      }
    >
  | WorkerEnvelopeBase<
      "ingress",
      "ingress:heatmap-tail",
      {
        market?: string;
        timestamp?: number;
        bars?: ReadonlyArray<HeatmapProtocolBar> | ArrayBuffer;
      }
    >
  | WorkerEnvelopeBase<"ingress", "ingress:credit", { granted: number }>
  | WorkerEnvelopeBase<"ingress", "ingress:ack", { ackedSeq: number }>;

export const HISTORY_PACKED_V1_BAR_STRIDE = 6; // [time, open, high, low, close, volume]
export const HISTORY_PACKED_V2_BAR_STRIDE = 8; // [time, open, high, low, close, volume, delta, count]
export const HISTORY_PACKED_V2_CELL_STRIDE = 4; // [barIndex, priceBin, bidVolume, askVolume]

export interface HistoryPackedSchema2 {
  schema: 2;
  bars: ArrayBuffer;
  cells: ArrayBuffer;
}

export type HistoryWorkerMessage =
  | WorkerEnvelopeBase<
      "history",
      "history:request",
      {
        timeframe: string;
        from: number;
        to: number;
        limit?: number;
      }
    >
  | WorkerEnvelopeBase<
      "history",
      "history:chunk",
      {
        timeframe: string;
        bars?: ReadonlyArray<WorkerHistoryBar> | ArrayBuffer;
        packed?: HistoryPackedSchema2;
        hasMore: boolean;
        chunkIndex: number;
      }
    >
  | WorkerEnvelopeBase<
      "history",
      "history:complete",
      {
        timeframe: string;
        totalBars: number;
      }
    >
  | WorkerEnvelopeBase<
      "history",
      "history:error",
      {
        code: string;
        message: string;
        recoverable: boolean;
      }
    >
  | WorkerEnvelopeBase<
      "history",
      "history:heatmap-chunk",
      {
        resolution?: HeatmapTier["name"];
        bucketStep?: number;
        from?: number;
        to?: number;
        bars: ReadonlyArray<HeatmapProtocolBar> | ArrayBuffer;
      }
    >
  | WorkerEnvelopeBase<
      "history",
      "history:trade-bars",
      {
        /** The bar type the page was built for; a page for another type is dropped. */
        barType: string;
        /**
         * `latest` replaces the series, `older` goes in front, `none` builds from live trades
         * only, `repair` replaces the bars from a `trade-bar-gap` diagnostic's `from` on (CE #731).
         */
        placement: "latest" | "older" | "repair" | "none";
        /** Bars in the backend's `GET /history/trade-bars` shape, oldest first. */
        bars: ReadonlyArray<TradeBarWire>;
        priceStep: number;
      }
    >
  | WorkerEnvelopeBase<"history", "history:credit", { granted: number }>
  | WorkerEnvelopeBase<"history", "history:ack", { ackedSeq: number }>;

export type MainWorkerMessage =
  | WorkerEnvelopeBase<
      "main",
      "main:init",
      WorkerChartInit
    >
  | WorkerEnvelopeBase<
      "main",
      "main:attach-ports",
      {
        hasIngressPort: boolean;
        hasHistoryPort: boolean;
      }
    >
  | WorkerEnvelopeBase<
      "main",
      "main:resize",
      {
        width: number;
        height: number;
        dpr: number;
      }
    >
  | WorkerEnvelopeBase<"main", "main:input", WorkerInputEvent>
  | WorkerEnvelopeBase<"main", "main:state-update", WorkerChartStatePatch>
  | WorkerEnvelopeBase<
      "main",
      "main:capture-request",
      {
        format: "png" | "bitmap";
        includeOverlays?: boolean;
      }
    >
  | WorkerEnvelopeBase<
      "main",
      "main:capture-response",
      {
        ok: boolean;
        width?: number;
        height?: number;
        buffer?: ArrayBuffer;
        error?: string;
      }
    >
  | WorkerEnvelopeBase<"main", "main:hit-test-request", { x: number; y: number }>
  | WorkerEnvelopeBase<
      "main",
      "main:hit-test-response",
      {
        hit: boolean;
        targetKind?: string;
        targetId?: string;
        price?: number;
        time?: number;
      }
    >
  | WorkerEnvelopeBase<"main", "main:memory-diagnostics-request", { resetPeaks?: boolean }>
  /** `error` when the worker could not load its memory module (CE #574); the bridge rejects with it. */
  | WorkerEnvelopeBase<"main", "main:memory-diagnostics-response", ChartMemoryDiagnostics | { error: string }>
  | WorkerEnvelopeBase<"main", "main:tooltip-request", { x: number; y: number }>
  | WorkerEnvelopeBase<
      "main",
      "main:tooltip-response",
      {
        visible: boolean;
        title?: string;
        lines?: ReadonlyArray<string>;
        x: number;
        y: number;
      }
    >
  | WorkerEnvelopeBase<
      "main",
      "main:recycle-buffer",
      {
        bufferId?: string;
        buffer: ArrayBuffer;
      }
    >
  | WorkerEnvelopeBase<
      "main",
      "main:lifecycle",
      {
        action: "pause" | "resume" | "rehome" | "dispose" | "epoch-bump" | "abort";
        reason?: string;
        surfaces?: ReadonlyArray<WorkerSurfaceDescriptor>;
        offscreenCanvases?: Partial<Record<WorkerSurfaceRole, OffscreenCanvas>>;
      }
    >
  | WorkerEnvelopeBase<"main", "main:credit", { granted: number }>
  | WorkerEnvelopeBase<"main", "main:ack", { ackedSeq: number }>
  | WorkerEnvelopeBase<
      "main",
      "main:diagnostic",
      | {
        type: "ingress-gap";
        expectedSeq: number;
        receivedSeq: number;
        gap: number;
      }
      | {
        /** Sent at init and whenever the answer changes (CE #549). */
        type: "footprint-cell-demand";
        /** Same answer as `ChartRuntime.needsFootprintCells()` for this panel's state. */
        needed: boolean;
        consumers: FootprintCellConsumer[];
        /** True when the host should defer phase 2 now: deferral is on and nothing reads cells. */
        deferCells: boolean;
      }
      | {
        /**
         * Tick, volume or range bars miss live trades (CE #731). Sent when a gap opens and when
         * a page closed it. The host answers an open one with a `repair` page of the bars that
         * opened at or after `from`, or with a `latest` page when `from` is null. The page has
         * to reach past `to`, the time of the newest trade, whatever the host's clock says.
         */
        type: "trade-bar-gap";
        open: boolean;
        from: number | null;
        to: number | null;
      }
      | {
        /**
         * Emitted when a worker GPU surface loses context or requires fresh
         * OffscreenCanvases from the host (e.g. backend switch on a locked canvas).
         */
        type: "surface-lost";
        reason: string;
        backend: "webgpu" | "webgl2" | "canvas2d";
        roles: ReadonlyArray<WorkerSurfaceRole>;
      }
    >
  | WorkerEnvelopeBase<
      "main",
      "main:error",
      {
        code: string;
        message: string;
        fatal: boolean;
      }
    >;

export type WorkerProtocolMessage =
  | IngressWorkerMessage
  | HistoryWorkerMessage
  | MainWorkerMessage;

const WORKER_MESSAGE_CHANNELS: Readonly<Record<WorkerProtocolMessage["kind"], WorkerPortChannel>> = {
  "ingress:tick": "ingress",
  "ingress:ticks": "ingress",
  "ingress:bar": "ingress",
  "ingress:book": "ingress",
  "ingress:heatmap-tail": "ingress",
  "ingress:credit": "ingress",
  "ingress:ack": "ingress",
  "history:request": "history",
  "history:chunk": "history",
  "history:complete": "history",
  "history:error": "history",
  "history:heatmap-chunk": "history",
  "history:trade-bars": "history",
  "history:credit": "history",
  "history:ack": "history",
  "main:init": "main",
  "main:attach-ports": "main",
  "main:resize": "main",
  "main:input": "main",
  "main:state-update": "main",
  "main:capture-request": "main",
  "main:capture-response": "main",
  "main:hit-test-request": "main",
  "main:hit-test-response": "main",
  "main:memory-diagnostics-request": "main",
  "main:memory-diagnostics-response": "main",
  "main:tooltip-request": "main",
  "main:tooltip-response": "main",
  "main:recycle-buffer": "main",
  "main:lifecycle": "main",
  "main:credit": "main",
  "main:ack": "main",
  "main:diagnostic": "main",
  "main:error": "main",
};

/**
 * Whether `data` can be handed to a message handler (CE #854): a kind this version knows, on its
 * own channel, with the numbers and the payload every message has. Runs for each message, so what
 * is inside a payload is left to the handler.
 */
export function isWorkerProtocolMessage(data: unknown): data is WorkerProtocolMessage {
  if (typeof data !== "object" || data === null) return false;
  const { channel, kind, generation, seq, payload } = data as Partial<WorkerProtocolMessage>;
  if (kind === undefined || channel === undefined || WORKER_MESSAGE_CHANNELS[kind] !== channel) return false;
  if (typeof generation !== "number" || typeof seq !== "number" || typeof payload !== "object" || payload === null) return false;
  // Read before any handler sees the message: by the endpoint and by its input queue.
  if (kind === "main:lifecycle") return typeof (payload as { action?: unknown }).action === "string";
  if (kind === "main:input") return typeof (payload as { type?: unknown }).type === "string";
  return true;
}

export interface WorkerRuntimeHostBoundary {
  readonly mainThreadResponsibilities: readonly string[];
  readonly workerCoreResponsibilities: readonly string[];
  readonly forbiddenInWorker: readonly string[];
  readonly zeroRelayRule: string;
}

export const WORKER_RUNTIME_HOST_BOUNDARY: WorkerRuntimeHostBoundary = {
  mainThreadResponsibilities: [
    "DOM canvas mounting and Z-order container layout",
    "Focus management and keyboard/pointer event capture",
    "Accessibility announcements and ARIA attributes",
    "ResizeObserver tracking and DPR changes",
    "Worker bootstrap, MessageChannel creation, and direct port wiring",
    "Popout window re-homing and canvas node recreation on recovery",
  ],
  workerCoreResponsibilities: [
    "Chart panel state, viewport, and series/bar aggregation",
    "Frame scheduling and dirty-pass orchestration",
    "Technical analysis, volume profile, and footprint computation",
    "WebGPU / WebGL2 / 2D OffscreenCanvas rendering",
    "Deterministic hit-testing, tooltip evaluation, and capture export",
    "Direct ingress tick and history chunk consumption",
  ],
  forbiddenInWorker: [
    "DOM node access or style mutation",
    "Focus or ARIA tree manipulation",
    "ResizeObserver instantiation",
    "Main-thread tick or history relay",
  ],
  zeroRelayRule:
    "Main thread only wires MessagePorts; ingress <-> chart and history <-> chart communicate directly without main-thread tick or history relay.",
};

export interface BoundedQueueOptions<T extends WorkerProtocolMessage = WorkerProtocolMessage> {
  maxSize?: number;
  initialCredits?: number;
  initialGeneration?: number;
  maxCredits?: number;
  onEvict?: (evicted: T) => void;
}

export interface BoundedQueueStats {
  queued: number;
  enqueued: number;
  dequeued: number;
  droppedStale: number;
  droppedOverflow: number;
  coalesced: number;
  availableCredits: number;
  generation: number;
}

function isOrderedBarrierMessage(msg: WorkerProtocolMessage): boolean {
  if (
    msg.kind === "main:resize" ||
    msg.kind === "main:capture-request" ||
    msg.kind === "main:lifecycle" ||
    msg.kind === "main:state-update"
  ) {
    return true;
  }
  if (msg.kind === "main:input") {
    const t = msg.payload.type;
    return t === "pointerdown" || t === "pointerup" || t === "keydown" || t === "blur";
  }
  return false;
}

function isCoalescibleInputKind(msg: WorkerProtocolMessage): msg is WorkerEnvelopeBase<"main", "main:input", WorkerInputEvent> {
  return (
    msg.kind === "main:input" &&
    (msg.payload.type === "pointermove" || msg.payload.type === "wheel")
  );
}

/** Bounded credit queue: drops stale generations, coalesces motion input, preserves barriers. */
export class BoundedWorkerPortQueue<T extends WorkerProtocolMessage = WorkerProtocolMessage> {
  private readonly ring: (T | undefined)[];
  private head = 0;
  private count = 0;
  private readonly maxSize: number;
  private readonly maxCredits: number;
  private readonly onEvict?: (evicted: T) => void;
  private availableCredits: number;
  private currentGeneration: number;
  private enqueuedCount = 0;
  private dequeuedCount = 0;
  private droppedStaleCount = 0;
  private droppedOverflowCount = 0;
  private coalescedCount = 0;

  constructor(options: BoundedQueueOptions<T> = {}) {
    this.maxSize = Math.max(1, options.maxSize ?? 256);
    this.ring = new Array<T | undefined>(this.maxSize);
    this.maxCredits =
      options.maxCredits !== undefined && Number.isFinite(options.maxCredits)
        ? Math.max(0, Math.floor(options.maxCredits))
        : Number.POSITIVE_INFINITY;
    this.availableCredits = Math.min(this.maxCredits, Math.max(0, options.initialCredits ?? 64));
    this.currentGeneration = Math.max(0, options.initialGeneration ?? 0);
    this.onEvict = options.onEvict;
  }

  private slotIndex(offset: number): number {
    return (this.head + offset) % this.maxSize;
  }

  get generation(): number {
    return this.currentGeneration;
  }

  get size(): number {
    return this.count;
  }

  get credits(): number {
    return this.availableCredits;
  }

  bumpGeneration(nextGeneration: number): number {
    if (nextGeneration <= this.currentGeneration) {
      return 0;
    }
    this.currentGeneration = nextGeneration;
    let writeOffset = 0;
    let purged = 0;
    for (let readOffset = 0; readOffset < this.count; readOffset++) {
      const readIdx = this.slotIndex(readOffset);
      const item = this.ring[readIdx] as T;
      if (item.generation < this.currentGeneration) {
        purged++;
        this.droppedStaleCount++;
      } else {
        if (writeOffset !== readOffset) {
          this.ring[this.slotIndex(writeOffset)] = item;
        }
        writeOffset++;
      }
    }
    for (let offset = writeOffset; offset < this.count; offset++) {
      this.ring[this.slotIndex(offset)] = undefined;
    }
    this.count = writeOffset;
    if (this.count === 0) this.head = 0;
    return purged;
  }

  grantCredits(amount: number): void {
    if (amount > 0 && Number.isFinite(amount)) {
      this.availableCredits = Math.min(this.maxCredits, this.availableCredits + Math.floor(amount));
    }
  }

  resetCredits(amount: number): void {
    if (amount >= 0 && Number.isFinite(amount)) {
      this.availableCredits = Math.min(this.maxCredits, Math.floor(amount));
    }
  }

  enqueue(msg: T): "enqueued" | "coalesced" | "dropped-stale" | "dropped-overflow" {
    if (msg.generation < this.currentGeneration) {
      this.droppedStaleCount++;
      return "dropped-stale";
    }

    if (isCoalescibleInputKind(msg)) {
      const coalesced = this.tryCoalesceTrailingInput(msg);
      if (coalesced) {
        this.coalescedCount++;
        return "coalesced";
      }
    }

    if (this.count >= this.maxSize) {
      const evicted = this.evictLowestPriorityItem();
      if (!evicted) {
        this.droppedOverflowCount++;
        return "dropped-overflow";
      }
      this.droppedOverflowCount++;
      this.onEvict?.(evicted);
    }

    this.ring[this.slotIndex(this.count)] = msg;
    this.count++;
    this.enqueuedCount++;
    return "enqueued";
  }

  /**
   * Dequeue up to `limit` items while respecting available credits.
   * Passing `ignoreCredits = true` allows local consumer draining.
   */
  drain(limit = this.count, ignoreCredits = false): T[] {
    const out: T[] = [];
    const maxItems = Math.max(0, Math.min(limit, this.count));
    while (out.length < maxItems && this.count > 0) {
      if (!ignoreCredits && this.availableCredits <= 0) {
        break;
      }
      const next = this.ring[this.head];
      this.ring[this.head] = undefined;
      this.head = (this.head + 1) % this.maxSize;
      this.count--;
      if (this.count === 0) this.head = 0;
      if (!next) break;
      if (next.generation < this.currentGeneration) {
        this.droppedStaleCount++;
        continue;
      }
      if (!ignoreCredits) {
        this.availableCredits--;
      }
      this.dequeuedCount++;
      out.push(next);
    }
    return out;
  }

  dequeue(ignoreCredits = false): T | undefined {
    const batch = this.drain(1, ignoreCredits);
    return batch[0];
  }

  clear(): void {
    for (let offset = 0; offset < this.count; offset++) {
      this.ring[this.slotIndex(offset)] = undefined;
    }
    this.head = 0;
    this.count = 0;
  }

  /** Remove a still-queued envelope by correlation ID (e.g. timed-out or evicted request). */
  removeByRequestId(requestId: string): boolean {
    for (let offset = 0; offset < this.count; offset++) {
      const item = this.ring[this.slotIndex(offset)];
      if (item?.requestId === requestId) {
        this.removeOffsetAt(offset);
        return true;
      }
    }
    return false;
  }

  getStats(): BoundedQueueStats {
    return {
      queued: this.count,
      enqueued: this.enqueuedCount,
      dequeued: this.dequeuedCount,
      droppedStale: this.droppedStaleCount,
      droppedOverflow: this.droppedOverflowCount,
      coalesced: this.coalescedCount,
      availableCredits: this.availableCredits,
      generation: this.currentGeneration,
    };
  }

  private tryCoalesceTrailingInput(
    incoming: WorkerEnvelopeBase<"main", "main:input", WorkerInputEvent>,
  ): boolean {
    for (let offset = this.count - 1; offset >= 0; offset--) {
      const idx = this.slotIndex(offset);
      const candidate = this.ring[idx] as T;
      if (isOrderedBarrierMessage(candidate)) {
        // Never coalesce across ordered input/lifecycle/resize/capture barriers.
        return false;
      }
      if (
        isCoalescibleInputKind(candidate) &&
        candidate.panelId === incoming.panelId &&
        candidate.generation === incoming.generation &&
        candidate.payload.type === incoming.payload.type
      ) {
        let replacement: T;
        if (incoming.payload.type === "wheel" && candidate.payload.type === "wheel") {
          const mergedWheel: WorkerInputEvent = {
            ...incoming.payload,
            deltaX: candidate.payload.deltaX + incoming.payload.deltaX,
            deltaY: candidate.payload.deltaY + incoming.payload.deltaY,
          };
          replacement = {
            ...incoming,
            payload: mergedWheel,
          } as T;
        } else {
          replacement = incoming as unknown as T;
        }
        // Remove the older slot and append at the tail so queued seq numbers stay monotonic.
        this.removeOffsetAt(offset);
        this.ring[this.slotIndex(this.count)] = replacement;
        this.count++;
        return true;
      }
    }
    return false;
  }

  private removeOffsetAt(targetOffset: number): void {
    for (let offset = targetOffset; offset < this.count - 1; offset++) {
      this.ring[this.slotIndex(offset)] = this.ring[this.slotIndex(offset + 1)];
    }
    this.count--;
    this.ring[this.slotIndex(this.count)] = undefined;
    if (this.count === 0) this.head = 0;
  }

  private evictLowestPriorityItem(): T | undefined {
    // Prefer dropping coalescible pointermove/wheel or high-volume ingress ticks first.
    for (let offset = 0; offset < this.count; offset++) {
      const item = this.ring[this.slotIndex(offset)] as T;
      if (isCoalescibleInputKind(item) || item.kind === "ingress:tick") {
        this.removeOffsetAt(offset);
        return item;
      }
    }
    // Never drop ordered barrier messages or batched ingress:ticks if avoidable; fallback to oldest non-barrier.
    for (let offset = 0; offset < this.count; offset++) {
      const item = this.ring[this.slotIndex(offset)] as T;
      if (!isOrderedBarrierMessage(item) && item.kind !== "ingress:ticks") {
        this.removeOffsetAt(offset);
        return item;
      }
    }
    return undefined;
  }
}
