/**
 * Strictly DOM-free worker coordinator (`WorkerChartEndpoint`) and main-thread
 * host bridge (`WorkerChartHostBridge`) communicating over direct MessagePorts.
 *
 * Main thread ONLY wires MessagePorts and handles control/UI envelopes;
 * ingress ticks and history chunks flow directly worker <-> worker with zero
 * main-thread relay.
 */

import type { HigherTimeframe, HigherTimeframeCandle } from "../../indicators/higherTimeframeOhlc.js";
import type { BookProfileSettings, BookProfileSnapshot } from "../../orderbook/bookProfileContracts.js";
import {
  validateHeatmapPaletteInput,
  type HeatmapPaletteInput,
} from "../../../core/orderbookHeatmap/heatmapPalette.js";
import type { InteractionQualityPolicy } from "../../../core/render/interactionQuality.js";
import type { ChartMemoryDiagnostics } from "../chartMemoryDiagnostics.js";
import {
  BoundedWorkerPortQueue,
  isWorkerProtocolMessage,
  type HistoryWorkerMessage,
  type IngressWorkerMessage,
  type MainWorkerMessage,
  type WorkerChartStatePatch,
  type WorkerEnvelopeBase,
  type WorkerInputEvent,
  type WorkerPortChannel,
  type WorkerProtocolMessage,
  type WorkerSurfaceDescriptor,
  type WorkerSurfaceRole,
} from "./workerProtocol.js";

function collectOffscreenTransfers(
  offscreenCanvases?: Partial<Record<WorkerSurfaceRole, OffscreenCanvas>>,
): Transferable[] {
  if (!offscreenCanvases) return [];
  const transfers: Transferable[] = [];
  for (const canvas of Object.values(offscreenCanvases)) {
    if (canvas && !transfers.includes(canvas as unknown as Transferable)) {
      transfers.push(canvas as unknown as Transferable);
    }
  }
  return transfers;
}

export interface MessagePortLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(
    type: "message",
    listener: (event: { data: unknown; ports?: ReadonlyArray<MessagePortLike> }) => void,
  ): void;
  removeEventListener(
    type: "message",
    listener: (event: { data: unknown; ports?: ReadonlyArray<MessagePortLike> }) => void,
  ): void;
  start?: () => void;
  close?: () => void;
}

export interface HostBridgePorts {
  mainPort: MessagePortLike;
  ingressPort?: MessagePortLike;
  historyPort?: MessagePortLike;
  /**
   * When true, `ingressPort` and `historyPort` are transferred directly to the
   * worker over `mainPort` via `main:attach-ports`. When false/omitted, caller
   * wired the MessageChannel pair directly to the worker already.
   */
  transferDirectPorts?: boolean;
}

export interface HostBridgeOptions {
  panelId: string;
  marketId: string;
  maxQueueSize?: number;
  initialCredits?: number;
  maxCredits?: number;
  maxRestarts?: number;
  maxPendingRequests?: number;
  requestTimeoutMs?: number;
  now?: () => number;
  scheduleTimeout?: (callback: () => void, ms: number) => unknown;
  clearScheduledTimeout?: (handle: unknown) => void;
  closePortsOnDispose?: boolean;
  onStatusChange?: (status: HostBridgeStatus, detail?: string) => void;
  onError?: (error: { code: string; message: string; fatal: boolean }) => void;
  onDiagnostic?: (
    payload: Extract<MainWorkerMessage, { kind: "main:diagnostic" }>["payload"],
    envelope: MainWorkerMessage,
  ) => void;
  onRecycleBuffer?: (payload: { bufferId?: string; buffer: ArrayBuffer }) => void;
}

export type HostBridgeStatus = "idle" | "connected" | "recovering" | "failed" | "disposed";

interface PendingRequestEntry {
  kind: "capture" | "hit-test" | "tooltip" | "memory-diagnostics";
  generation: number;
  createdAt: number;
  timeoutHandle: unknown;
  settled: boolean;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

export interface HostBridgeStats {
  status: HostBridgeStatus;
  generation: number;
  revision: number;
  restartCount: number;
  pendingRequests: number;
  queue: ReturnType<BoundedWorkerPortQueue["getStats"]>;
}

/**
 * Main-thread bridge that wires `main <-> chart`, `ingress <-> chart`, and
 * `history <-> chart` MessagePorts without ever relaying ingress or history data.
 */
export class WorkerChartHostBridge {
  private readonly panelId: string;
  private readonly marketId: string;
  private readonly maxRestarts: number;
  private readonly closePortsOnDispose: boolean;
  private readonly maxCredits: number;
  private readonly maxPendingRequests: number;
  private readonly requestTimeoutMs: number;
  private readonly nowFn: () => number;
  private readonly scheduleTimeoutFn: (callback: () => void, ms: number) => unknown;
  private readonly clearScheduledTimeoutFn: (handle: unknown) => void;
  private readonly outboundQueue: BoundedWorkerPortQueue<MainWorkerMessage>;
  private readonly pendingRequests = new Map<string, PendingRequestEntry>();
  private readonly onStatusChange?: HostBridgeOptions["onStatusChange"];
  private readonly onError?: HostBridgeOptions["onError"];
  private readonly onDiagnostic?: HostBridgeOptions["onDiagnostic"];
  private readonly onRecycleBuffer?: HostBridgeOptions["onRecycleBuffer"];

  private mainPort: MessagePortLike | null = null;
  private ingressPort: MessagePortLike | null = null;
  private historyPort: MessagePortLike | null = null;
  private status: HostBridgeStatus = "idle";
  private generation = 0;
  private revision = 0;
  private seq = 0;
  private requestCounter = 0;
  private restartCount = 0;
  private disposed = false;

  private readonly handleMainMessage = (event: { data: unknown }): void => {
    const msg = event.data as MainWorkerMessage | undefined;
    if (!msg || typeof msg !== "object" || msg.channel !== "main") {
      return;
    }

    if (msg.kind === "main:credit") {
      if (msg.generation >= this.generation) {
        this.outboundQueue.grantCredits(msg.payload.granted);
        this.flushOutbound();
      }
      return;
    }

    if (msg.kind === "main:ack") {
      if (msg.generation >= this.generation) {
        this.outboundQueue.grantCredits(1);
        this.flushOutbound();
      }
      return;
    }

    if (msg.generation >= this.generation && typeof msg.credit === "number" && msg.credit > 0) {
      this.outboundQueue.grantCredits(msg.credit);
      this.flushOutbound();
    }

    if (msg.kind === "main:recycle-buffer") {
      this.onRecycleBuffer?.(msg.payload);
      return;
    }

    if (msg.kind === "main:error") {
      this.onError?.(msg.payload);
      return;
    }

    if (msg.kind === "main:diagnostic") {
      this.onDiagnostic?.(msg.payload, msg);
      return;
    }

    if (msg.generation < this.generation) {
      return;
    }

    if (
      msg.kind === "main:capture-response" ||
      msg.kind === "main:hit-test-response" ||
      msg.kind === "main:tooltip-response" ||
      msg.kind === "main:memory-diagnostics-response"
    ) {
      const reqId = msg.requestId;
      if (!reqId) return;
      const pending = this.pendingRequests.get(reqId);
      if (!pending) return;
      if (msg.abort || pending.generation < this.generation) {
        this.settlePendingReject(reqId, `Request ${reqId} aborted due to generation mismatch or abort flag`);
        return;
      }
      this.settlePendingResolve(reqId, msg.payload);
    }
  };

  constructor(options: HostBridgeOptions) {
    this.panelId = options.panelId;
    this.marketId = options.marketId;
    this.maxRestarts = Math.max(0, options.maxRestarts ?? 3);
    this.closePortsOnDispose = options.closePortsOnDispose ?? true;
    this.onStatusChange = options.onStatusChange;
    this.onError = options.onError;
    this.onDiagnostic = options.onDiagnostic;
    this.onRecycleBuffer = options.onRecycleBuffer;
    const initialCredits = Math.max(0, Math.floor(options.initialCredits ?? 64));
    this.maxCredits =
      options.maxCredits !== undefined && Number.isFinite(options.maxCredits)
        ? Math.max(1, Math.floor(options.maxCredits))
        : initialCredits > 0
          ? initialCredits
          : 64;
    this.maxPendingRequests = Math.max(1, Math.floor(options.maxPendingRequests ?? Math.max(64, options.maxQueueSize ?? 256)));
    this.requestTimeoutMs =
      options.requestTimeoutMs !== undefined && Number.isFinite(options.requestTimeoutMs)
        ? Math.max(0, options.requestTimeoutMs)
        : 15_000;
    this.nowFn = options.now ?? (() => Date.now());
    this.scheduleTimeoutFn = options.scheduleTimeout ?? ((cb, ms) => setTimeout(cb, ms));
    this.clearScheduledTimeoutFn = options.clearScheduledTimeout ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.outboundQueue = new BoundedWorkerPortQueue<MainWorkerMessage>({
      maxSize: options.maxQueueSize ?? 256,
      initialCredits,
      maxCredits: this.maxCredits,
      initialGeneration: 0,
      onEvict: (evicted) => {
        if (evicted.requestId) {
          this.settlePendingReject(evicted.requestId, `Request ${evicted.requestId} evicted from bounded outbound queue`);
        }
      },
    });
  }

  get currentGeneration(): number {
    return this.generation;
  }

  get currentStatus(): HostBridgeStatus {
    return this.status;
  }

  attachPorts(ports: HostBridgePorts): void {
    this.assertNotDisposed();
    this.detachMainPort();

    this.mainPort = ports.mainPort;
    this.ingressPort = ports.ingressPort ?? null;
    this.historyPort = ports.historyPort ?? null;

    this.mainPort.addEventListener("message", this.handleMainMessage);
    this.mainPort.start?.();

    this.setStatus("connected");
    // Flush queued control messages (such as `main:init`) before posting
    // `main:attach-ports` directly so sequence numbers stay strictly monotonic.
    this.flushOutbound();

    if (ports.transferDirectPorts && (this.ingressPort || this.historyPort)) {
      const transfer: Transferable[] = [];
      if (this.ingressPort) transfer.push(this.ingressPort as unknown as Transferable);
      if (this.historyPort) transfer.push(this.historyPort as unknown as Transferable);
      this.sendDirect({
        channel: "main",
        kind: "main:attach-ports",
        panelId: this.panelId,
        marketId: this.marketId,
        generation: this.generation,
        seq: ++this.seq,
        revision: this.revision,
        transfer,
        payload: {
          hasIngressPort: Boolean(this.ingressPort),
          hasHistoryPort: Boolean(this.historyPort),
        },
      });
    }
  }

  sendInit(
    surfaces: ReadonlyArray<WorkerSurfaceDescriptor>,
    viewport: { width: number; height: number; dpr: number },
    options?: {
      backendPreference?: "auto" | "webgpu" | "webgl2" | "canvas2d";
      offscreenCanvases?: Partial<Record<WorkerSurfaceRole, OffscreenCanvas>>;
      interactionQuality?: boolean | Partial<InteractionQualityPolicy>;
    },
  ): void {
    const transfer = collectOffscreenTransfers(options?.offscreenCanvases);
    this.enqueueAndFlush({
      channel: "main",
      kind: "main:init",
      panelId: this.panelId,
      marketId: this.marketId,
      generation: this.generation,
      seq: ++this.seq,
      revision: ++this.revision,
      ...(transfer.length > 0 ? { transfer } : {}),
      payload: {
        surfaces,
        viewport,
        ...(options?.backendPreference !== undefined ? { backendPreference: options.backendPreference } : {}),
        ...(options?.offscreenCanvases !== undefined ? { offscreenCanvases: options.offscreenCanvases } : {}),
        ...(options?.interactionQuality !== undefined ? { interactionQuality: options.interactionQuality } : {}),
      },
    });
  }

  sendInput(event: WorkerInputEvent): void {
    this.enqueueAndFlush({
      channel: "main",
      kind: "main:input",
      panelId: this.panelId,
      marketId: this.marketId,
      generation: this.generation,
      seq: ++this.seq,
      revision: this.revision,
      payload: event,
    });
  }

  sendResize(width: number, height: number, dpr: number): void {
    this.enqueueAndFlush({
      channel: "main",
      kind: "main:resize",
      panelId: this.panelId,
      marketId: this.marketId,
      generation: this.generation,
      seq: ++this.seq,
      revision: ++this.revision,
      payload: { width, height, dpr },
    });
  }

  /**
   * Same contract as `ChartRuntime.setHeatmapPalette` (CE #540): validates on
   * the main thread, returns false and sends nothing for an invalid palette,
   * otherwise posts it to the worker, which validates it again.
   */
  setHeatmapPalette(input: HeatmapPaletteInput | null): boolean {
    if (input === null) {
      this.sendStateUpdate({ heatmapPalette: null });
      return true;
    }
    const result = validateHeatmapPaletteInput(input);
    if (!result.ok) return false;
    this.sendStateUpdate({ heatmapPalette: { stops: result.palette.stops.map((stop) => [...stop] as const) } });
    return true;
  }

  sendStateUpdate(patch: WorkerChartStatePatch): void {
    this.enqueueAndFlush({
      channel: "main",
      kind: "main:state-update",
      panelId: this.panelId,
      marketId: this.marketId,
      generation: this.generation,
      seq: ++this.seq,
      revision: ++this.revision,
      payload: patch,
    });
  }

  /** Indicator warm-up mode for the worker chart (CE #541). */
  sendIndicatorWarmup(enabled: boolean): void {
    this.sendStateUpdate({ indicatorWarmup: enabled === true });
  }

  /** Higher-timeframe candles for the worker chart's HTF moving averages (CE #541). */
  sendHigherTimeframeCandles(market: string, timeframe: HigherTimeframe, candles: ReadonlyArray<HigherTimeframeCandle>): void {
    this.sendStateUpdate({ higherTimeframeCandles: { market, timeframe, candles: candles.slice() } });
  }

  /** Order book profile snapshot for the worker chart (`null` clears it). */
  sendBookProfile(snapshot: BookProfileSnapshot | null): void {
    this.sendStateUpdate({ bookProfile: snapshot });
  }

  /** Order book profile settings for the worker chart, merged into the current ones. */
  sendBookProfileSettings(settings: Partial<BookProfileSettings>): void {
    this.sendStateUpdate({ bookProfileSettings: settings });
  }

  /** Synchronizes replay state and virtual clock (`virtualTime`) with the worker chart. */
  sendReplayState(active: boolean, replayTime: number | null = null): void {
    this.sendStateUpdate({
      replayActive: active === true,
      replayTime: active ? replayTime : null,
    });
  }

  sendLifecycle(
    action: "pause" | "resume" | "rehome" | "dispose" | "epoch-bump" | "abort",
    reason?: string,
    options?: {
      surfaces?: ReadonlyArray<WorkerSurfaceDescriptor>;
      offscreenCanvases?: Partial<Record<WorkerSurfaceRole, OffscreenCanvas>>;
    },
  ): void {
    const transfer = collectOffscreenTransfers(options?.offscreenCanvases);
    this.enqueueAndFlush({
      channel: "main",
      kind: "main:lifecycle",
      panelId: this.panelId,
      marketId: this.marketId,
      generation: this.generation,
      seq: ++this.seq,
      revision: ++this.revision,
      ...(transfer.length > 0 ? { transfer } : {}),
      payload: {
        action,
        ...(reason ? { reason } : {}),
        ...(options?.surfaces ? { surfaces: options.surfaces } : {}),
        ...(options?.offscreenCanvases ? { offscreenCanvases: options.offscreenCanvases } : {}),
      },
    });
  }

  bumpGeneration(reason?: string): number {
    this.assertNotDisposed();
    this.generation++;
    this.revision++;
    this.outboundQueue.bumpGeneration(this.generation);
    this.outboundQueue.resetCredits(this.maxCredits);
    this.rejectPendingBelowGeneration(this.generation, reason ?? "Generation bumped");
    this.sendLifecycle("epoch-bump", reason);
    return this.generation;
  }

  abortPending(reason = "Aborted by host"): void {
    this.assertNotDisposed();
    this.rejectAllPending(reason);
    this.sendDirect({
      channel: "main",
      kind: "main:lifecycle",
      panelId: this.panelId,
      marketId: this.marketId,
      generation: this.generation,
      seq: ++this.seq,
      revision: this.revision,
      abort: true,
      payload: { action: "abort", reason },
    });
  }

  requestCapture(options: { format: "png" | "bitmap"; includeOverlays?: boolean }): Promise<{
    ok: boolean;
    width?: number;
    height?: number;
    buffer?: ArrayBuffer;
    error?: string;
  }> {
    return this.sendCorrelatedRequest("capture", "main:capture-request", options);
  }

  requestHitTest(x: number, y: number): Promise<{
    hit: boolean;
    targetKind?: string;
    targetId?: string;
    price?: number;
    time?: number;
  }> {
    return this.sendCorrelatedRequest("hit-test", "main:hit-test-request", { x, y });
  }

  requestTooltip(x: number, y: number): Promise<{
    visible: boolean;
    title?: string;
    lines?: ReadonlyArray<string>;
    x: number;
    y: number;
  }> {
    return this.sendCorrelatedRequest("tooltip", "main:tooltip-request", { x, y });
  }

  /**
   * Ask the worker chart for its memory estimates (computed there on request only).
   * `resetPeaks` forgets the peaks after this answer is built.
   */
  requestMemoryDiagnostics(options: { resetPeaks?: boolean } = {}): Promise<ChartMemoryDiagnostics> {
    return this.sendCorrelatedRequest<ChartMemoryDiagnostics | { error: string }>(
      "memory-diagnostics",
      "main:memory-diagnostics-request",
      options.resetPeaks === true ? { resetPeaks: true } : {},
    ).then((result) => {
      if ("error" in result) throw new Error(result.error);
      return result;
    });
  }

  /**
   * Bounded recovery on worker crash. Increments generation, clears stale
   * pending requests, detaches old listeners, and optionally re-attaches new ports.
   */
  handleWorkerCrash(reason: string, newPorts?: HostBridgePorts): boolean {
    if (this.disposed) return false;
    this.detachMainPort(true);
    this.rejectAllPending(`Worker crashed: ${reason}`);

    if (this.restartCount >= this.maxRestarts) {
      this.setStatus("failed", `Max worker restarts (${this.maxRestarts}) exceeded: ${reason}`);
      return false;
    }

    this.restartCount++;
    this.generation++;
    this.revision++;
    this.seq = 0;
    this.outboundQueue.bumpGeneration(this.generation);
    this.outboundQueue.resetCredits(this.maxCredits);
    this.setStatus("recovering", reason);

    if (newPorts) {
      this.attachPorts(newPorts);
    }
    return true;
  }

  flushOutbound(): number {
    if (!this.mainPort || this.disposed) return 0;
    const ready = this.outboundQueue.drain(this.outboundQueue.size, false);
    let sent = 0;
    for (const msg of ready) {
      try {
        this.sendDirect(msg);
        sent++;
      } catch (err) {
        this.outboundQueue.grantCredits(1);
        if (msg.requestId) {
          this.settlePendingReject(
            msg.requestId,
            `Failed to post request ${msg.requestId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        } else {
          this.onError?.({
            code: "POST_MESSAGE_FAILED",
            message: err instanceof Error ? err.message : String(err),
            fatal: false,
          });
        }
      }
    }
    return sent;
  }

  getStats(): HostBridgeStats {
    return {
      status: this.status,
      generation: this.generation,
      revision: this.revision,
      restartCount: this.restartCount,
      pendingRequests: this.pendingRequests.size,
      queue: this.outboundQueue.getStats(),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.rejectAllPending("Host bridge disposed");
    this.outboundQueue.clear();
    this.detachMainPort(true);
    if (this.closePortsOnDispose) {
      this.ingressPort?.close?.();
      this.historyPort?.close?.();
    }
    this.ingressPort = null;
    this.historyPort = null;
    this.setStatus("disposed");
  }

  private sendCorrelatedRequest<R>(
    kind: PendingRequestEntry["kind"],
    messageKind:
      | "main:capture-request"
      | "main:hit-test-request"
      | "main:tooltip-request"
      | "main:memory-diagnostics-request",
    payload: unknown,
  ): Promise<R> {
    this.assertNotDisposed();
    this.pruneExpiredPendingRequests();
    while (this.pendingRequests.size >= this.maxPendingRequests) {
      const oldestId = this.pendingRequests.keys().next().value;
      if (oldestId === undefined) break;
      this.settlePendingReject(oldestId, `Pending request limit (${this.maxPendingRequests}) exceeded (${oldestId})`);
    }
    const requestId = `req-${this.generation}-${++this.requestCounter}`;
    const generation = this.generation;
    const createdAt = this.nowFn();
    return new Promise<R>((resolve, reject) => {
      const timeoutHandle =
        this.requestTimeoutMs > 0
          ? this.scheduleTimeoutFn(() => {
              this.settlePendingReject(requestId, `Request ${requestId} timed out after ${this.requestTimeoutMs}ms`);
            }, this.requestTimeoutMs)
          : undefined;
      this.pendingRequests.set(requestId, {
        kind,
        generation,
        createdAt,
        timeoutHandle,
        settled: false,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      try {
        const enqueueResult = this.enqueueAndFlush({
          channel: "main",
          kind: messageKind,
          panelId: this.panelId,
          marketId: this.marketId,
          generation,
          seq: ++this.seq,
          revision: this.revision,
          requestId,
          payload,
        } as MainWorkerMessage);
        if (enqueueResult === "dropped-overflow" || enqueueResult === "dropped-stale") {
          this.settlePendingReject(requestId, `Request ${requestId} dropped (${enqueueResult})`);
        }
      } catch (err) {
        this.settlePendingReject(
          requestId,
          `Failed to enqueue request ${requestId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
  }

  private enqueueAndFlush(msg: MainWorkerMessage): "enqueued" | "coalesced" | "dropped-stale" | "dropped-overflow" {
    this.assertNotDisposed();
    const res = this.outboundQueue.enqueue(msg);
    this.flushOutbound();
    return res;
  }

  private sendDirect(msg: MainWorkerMessage): void {
    if (!this.mainPort) return;
    const transfer = msg.transfer;
    if (transfer && transfer.length > 0) {
      const wireMsg = { ...msg };
      delete wireMsg.transfer;
      this.mainPort.postMessage(wireMsg, transfer);
    } else {
      this.mainPort.postMessage(msg);
    }
  }

  private detachMainPort(closeIfConfigured = false): void {
    if (this.mainPort) {
      this.mainPort.removeEventListener("message", this.handleMainMessage);
      if (closeIfConfigured && this.closePortsOnDispose) {
        this.mainPort.close?.();
      }
      this.mainPort = null;
    }
  }

  private settlePendingResolve(reqId: string, value: unknown): void {
    const entry = this.pendingRequests.get(reqId);
    if (!entry || entry.settled) return;
    entry.settled = true;
    this.pendingRequests.delete(reqId);
    if (entry.timeoutHandle !== undefined) {
      this.clearScheduledTimeoutFn(entry.timeoutHandle);
    }
    entry.resolve(value);
  }

  private settlePendingReject(reqId: string, reason: string): void {
    this.outboundQueue.removeByRequestId(reqId);
    const entry = this.pendingRequests.get(reqId);
    if (!entry || entry.settled) return;
    entry.settled = true;
    this.pendingRequests.delete(reqId);
    if (entry.timeoutHandle !== undefined) {
      this.clearScheduledTimeoutFn(entry.timeoutHandle);
    }
    entry.reject(new Error(reason));
  }

  private pruneExpiredPendingRequests(): void {
    if (this.requestTimeoutMs <= 0 || this.pendingRequests.size === 0) return;
    const now = this.nowFn();
    for (const [reqId, entry] of [...this.pendingRequests.entries()]) {
      if (now - entry.createdAt >= this.requestTimeoutMs) {
        this.settlePendingReject(reqId, `Request ${reqId} expired after ${this.requestTimeoutMs}ms`);
      }
    }
  }

  private rejectPendingBelowGeneration(minGeneration: number, reason: string): void {
    for (const [reqId, entry] of [...this.pendingRequests.entries()]) {
      if (entry.generation < minGeneration) {
        this.settlePendingReject(reqId, `${reason} (${reqId})`);
      }
    }
  }

  private rejectAllPending(reason: string): void {
    for (const reqId of [...this.pendingRequests.keys()]) {
      this.settlePendingReject(reqId, `${reason} (${reqId})`);
    }
  }

  private setStatus(next: HostBridgeStatus, detail?: string): void {
    this.status = next;
    this.onStatusChange?.(next, detail);
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error("WorkerChartHostBridge has been disposed.");
    }
  }
}

export interface WorkerEndpointHandlers {
  onInit?: (
    payload: Extract<MainWorkerMessage, { kind: "main:init" }>["payload"],
    envelope: MainWorkerMessage,
  ) => void;
  onResize?: (
    payload: Extract<MainWorkerMessage, { kind: "main:resize" }>["payload"],
    envelope: MainWorkerMessage,
  ) => void;
  onInput?: (event: WorkerInputEvent, envelope: MainWorkerMessage) => void;
  onInputQueued?: () => void;
  onStateUpdate?: (
    payload: Extract<MainWorkerMessage, { kind: "main:state-update" }>["payload"],
    envelope: MainWorkerMessage,
  ) => void;
  onTick?: (
    payload: Extract<IngressWorkerMessage, { kind: "ingress:tick" }>["payload"],
    envelope: IngressWorkerMessage,
  ) => void;
  onTicks?: (
    payload: Extract<IngressWorkerMessage, { kind: "ingress:ticks" }>["payload"],
    envelope: IngressWorkerMessage,
  ) => void;
  onBar?: (
    payload: Extract<IngressWorkerMessage, { kind: "ingress:bar" }>["payload"],
    envelope: IngressWorkerMessage,
  ) => void;
  onHeatmapTail?: (
    payload: Extract<IngressWorkerMessage, { kind: "ingress:heatmap-tail" }>["payload"],
    envelope: IngressWorkerMessage,
  ) => void;
  onHistoryChunk?: (
    payload: Extract<HistoryWorkerMessage, { kind: "history:chunk" }>["payload"],
    envelope: HistoryWorkerMessage,
  ) => void;
  onHeatmapChunk?: (
    payload: Extract<HistoryWorkerMessage, { kind: "history:heatmap-chunk" }>["payload"],
    envelope: HistoryWorkerMessage,
  ) => void;
  /** A trade-bar history page (CE #533). */
  onTradeBarsHistory?: (
    payload: Extract<HistoryWorkerMessage, { kind: "history:trade-bars" }>["payload"],
    envelope: HistoryWorkerMessage,
  ) => void;
  onCapture?: (
    payload: Extract<MainWorkerMessage, { kind: "main:capture-request" }>["payload"],
    envelope: MainWorkerMessage,
  ) =>
    | Extract<MainWorkerMessage, { kind: "main:capture-response" }>["payload"]
    | Promise<Extract<MainWorkerMessage, { kind: "main:capture-response" }>["payload"]>;
  onHitTest?: (
    payload: Extract<MainWorkerMessage, { kind: "main:hit-test-request" }>["payload"],
    envelope: MainWorkerMessage,
  ) => Extract<MainWorkerMessage, { kind: "main:hit-test-response" }>["payload"];
  onTooltip?: (
    payload: Extract<MainWorkerMessage, { kind: "main:tooltip-request" }>["payload"],
    envelope: MainWorkerMessage,
  ) => Extract<MainWorkerMessage, { kind: "main:tooltip-response" }>["payload"];
  onLifecycle?: (
    payload: Extract<MainWorkerMessage, { kind: "main:lifecycle" }>["payload"],
    envelope: MainWorkerMessage,
  ) => void;
  onMemoryDiagnostics?: (
    payload: Extract<MainWorkerMessage, { kind: "main:memory-diagnostics-request" }>["payload"],
    envelope: MainWorkerMessage,
  ) => ChartMemoryDiagnostics | Promise<ChartMemoryDiagnostics> | null;
}

export interface WorkerEndpointOptions {
  panelId: string;
  marketId: string;
  initialGeneration?: number;
  maxSeenTradeIds?: number;
  handlers?: WorkerEndpointHandlers;
}

export interface WorkerEndpointStats {
  generation: number;
  processedIngress: number;
  processedHistory: number;
  processedMain: number;
  droppedStale: number;
  droppedAborted: number;
  droppedOutOfOrder: number;
  droppedDuplicate: number;
  /** Messages of an unknown kind or without the fields every message has (CE #854). */
  droppedMalformed: number;
  coalescedInputs: number;
}

/**
 * Worker-side receiver enforcing generation/epoch filtering, sequence monotonicity,
 * duplicate bar/trade prevention, input coalescing, request/response correlation,
 * and transferable buffer recycling.
 */
export class WorkerChartEndpoint {
  private readonly panelId: string;
  private readonly marketId: string;
  private readonly maxSeenTradeIds: number;
  private readonly maxTrackedBarRevisions: number;
  private readonly handlers: WorkerEndpointHandlers;
  private readonly inputQueue: BoundedWorkerPortQueue<MainWorkerMessage>;
  private readonly lastSeqByChannel = new Map<WorkerPortChannel, number>();
  private readonly seenTradeIds = new Set<string>();
  private readonly lastBarRevisionByKey = new Map<string, number>();

  private mainPort: MessagePortLike | null = null;
  private ingressPort: MessagePortLike | null = null;
  private historyPort: MessagePortLike | null = null;

  private generation: number;
  private seq = 0;
  private revision = 0;
  private processedIngress = 0;
  private processedHistory = 0;
  private processedMain = 0;
  private droppedStale = 0;
  private droppedAborted = 0;
  private droppedOutOfOrder = 0;
  private droppedDuplicate = 0;
  private droppedMalformed = 0;
  private paused = false;
  private pendingInputCredits = 0;
  private pendingCreditReturn = 0;
  private pendingCreditGeneration = 0;
  private creditFlushScheduled = false;
  private disposed = false;

  private readonly onMainMessage = (event: { data: unknown; ports?: ReadonlyArray<MessagePortLike> }): void => {
    this.handleEnvelope(event.data as WorkerProtocolMessage, event.ports);
  };

  private readonly onIngressMessage = (event: { data: unknown }): void => {
    this.handleEnvelope(event.data as WorkerProtocolMessage);
  };

  private readonly onHistoryMessage = (event: { data: unknown }): void => {
    this.handleEnvelope(event.data as WorkerProtocolMessage);
  };

  constructor(options: WorkerEndpointOptions) {
    this.panelId = options.panelId;
    this.marketId = options.marketId;
    this.maxSeenTradeIds = Math.max(64, options.maxSeenTradeIds ?? 2048);
    this.maxTrackedBarRevisions = Math.max(256, this.maxSeenTradeIds * 4);
    this.handlers = options.handlers ?? {};
    this.generation = Math.max(0, options.initialGeneration ?? 0);
    this.pendingCreditGeneration = this.generation;
    this.inputQueue = new BoundedWorkerPortQueue<MainWorkerMessage>({
      maxSize: 256,
      initialCredits: 256,
      initialGeneration: this.generation,
      onEvict: (evicted) => {
        if (this.pendingInputCredits > 0 && evicted.generation === this.generation) {
          this.pendingInputCredits--;
          this.queueHostCreditReturn(1, evicted.generation);
        }
      },
    });
  }

  attachPorts(ports: {
    mainPort: MessagePortLike;
    ingressPort?: MessagePortLike;
    historyPort?: MessagePortLike;
  }): void {
    this.assertNotDisposed();
    this.detachPorts();

    this.mainPort = ports.mainPort;
    this.ingressPort = ports.ingressPort ?? null;
    this.historyPort = ports.historyPort ?? null;

    this.mainPort.addEventListener("message", this.onMainMessage);
    this.mainPort.start?.();

    if (this.ingressPort) {
      this.ingressPort.addEventListener("message", this.onIngressMessage);
      this.ingressPort.start?.();
    }
    if (this.historyPort) {
      this.historyPort.addEventListener("message", this.onHistoryMessage);
      this.historyPort.start?.();
    }
  }

  /**
   * Handles one message. Neither a malformed one nor a failing handler gets past here: an uncaught
   * error would be the whole worker's, and so every panel's (CE #854).
   */
  handleEnvelope(
    msg: WorkerProtocolMessage | undefined,
    transferredPorts?: ReadonlyArray<MessagePortLike>,
  ): void {
    if (this.disposed) return;
    if (!isWorkerProtocolMessage(msg)) {
      this.droppedMalformed++;
      // The host spent a credit on it all the same, or awaits a history ack.
      const raw = msg as { channel?: unknown; seq?: unknown; generation?: unknown } | null | undefined;
      if (raw?.channel === "main") {
        this.queueHostCreditReturn(1, this.generation);
      } else if (
        raw?.channel === "history"
        && Number.isSafeInteger(raw.seq)
        && Number.isSafeInteger(raw.generation)
      ) {
        this.sendHistoryAck(raw.seq as number, raw.generation as number);
      }
      return;
    }
    try {
      this.dispatchEnvelope(msg, transferredPorts);
    } catch (error) {
      this.reportError("WORKER_HANDLER_FAILED", msg.kind, error);
    }
  }

  /** Tells the host about an error this panel survives. */
  reportError(code: string, source: string, error: unknown): void {
    if (this.disposed) return;
    const message = `${source}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`;
    if (!this.mainPort) {
      console.error("[chart worker]", code, message);
      return;
    }
    this.mainPort.postMessage({
      channel: "main",
      kind: "main:error",
      panelId: this.panelId,
      marketId: this.marketId,
      generation: this.generation,
      seq: ++this.seq,
      revision: this.revision,
      payload: { code, message, fatal: false },
    } satisfies MainWorkerMessage);
  }

  private dispatchEnvelope(msg: WorkerProtocolMessage, transferredPorts?: ReadonlyArray<MessagePortLike>): void {
    if (msg.kind === "main:lifecycle" && msg.payload.action === "epoch-bump") {
      if (msg.generation >= this.generation) {
        this.generation = msg.generation;
        this.inputQueue.bumpGeneration(this.generation);
        this.pendingInputCredits = 0;
        this.pendingCreditReturn = 0;
        this.pendingCreditGeneration = this.generation;
        this.lastSeqByChannel.clear();
        this.lastBarRevisionByKey.clear();
        this.queueHostCreditReturn(1, this.generation);
        this.handlers.onLifecycle?.(msg.payload, msg);
      } else {
        this.droppedStale++;
      }
      return;
    }

    if (msg.channel === "main" && msg.generation > this.generation) {
      this.generation = msg.generation;
      this.inputQueue.bumpGeneration(this.generation);
      this.pendingInputCredits = 0;
      this.pendingCreditReturn = 0;
      this.pendingCreditGeneration = this.generation;
      this.lastSeqByChannel.clear();
      this.lastBarRevisionByKey.clear();
    }

    if (msg.generation < this.generation) {
      this.droppedStale++;
      return;
    }

    const isAbortControl = msg.kind === "main:lifecycle" && msg.payload.action === "abort";
    if (msg.abort === true && !isAbortControl) {
      this.droppedAborted++;
      return;
    }

    if (msg.kind !== "main:attach-ports") {
      const lastSeq = this.lastSeqByChannel.get(msg.channel);
      if (lastSeq !== undefined && msg.seq <= lastSeq) {
        this.droppedOutOfOrder++;
        if (msg.channel === "main") {
          this.queueHostCreditReturn(1, msg.generation);
        }
        return;
      }
      this.lastSeqByChannel.set(msg.channel, msg.seq);
    }

    if (msg.channel === "ingress") {
      this.handleIngressMessage(msg);
      return;
    }
    if (msg.channel === "history") {
      this.handleHistoryMessage(msg);
      return;
    }
    this.handleMainControlMessage(msg, transferredPorts);
  }

  /**
   * Flushes coalesced input events (`pointermove`, `wheel`) while preserving
   * strict ordering across `pointerdown`, `pointerup`, `keydown`, and `blur`.
   */
  flushInputs(): number {
    const batch = this.inputQueue.drain(this.inputQueue.size, true);
    const toCredit = Math.min(batch.length, this.pendingInputCredits);
    this.pendingInputCredits -= toCredit;
    try {
      for (const msg of batch) {
        if (msg.kind !== "main:input") continue;
        try {
          this.handlers.onInput?.(msg.payload, msg);
        } catch (error) {
          // One event that failed must not take the ones after it, or the frame, with it.
          this.reportError("WORKER_HANDLER_FAILED", msg.kind, error);
        }
      }
    } finally {
      if (toCredit > 0) {
        this.queueHostCreditReturn(toCredit, this.generation);
      }
    }
    return batch.length;
  }

  grantHostCredits(amount: number, generation = this.generation): void {
    if (!this.mainPort || this.disposed || amount <= 0 || !Number.isFinite(amount)) return;
    const safeAmount = Math.floor(amount);
    if (safeAmount <= 0 || generation < this.generation) return;
    this.mainPort.postMessage({
      channel: "main",
      kind: "main:credit",
      panelId: this.panelId,
      marketId: this.marketId,
      generation,
      seq: ++this.seq,
      revision: this.revision,
      payload: { granted: safeAmount },
    } satisfies MainWorkerMessage);
  }

  private queueHostCreditReturn(amount: number, generation: number): void {
    if (!this.mainPort || this.disposed || amount <= 0 || !Number.isFinite(amount)) return;
    const safeAmount = Math.floor(amount);
    if (safeAmount <= 0 || generation < this.generation) return;
    if (generation > this.pendingCreditGeneration) {
      this.pendingCreditGeneration = generation;
      this.pendingCreditReturn = 0;
    } else if (generation < this.pendingCreditGeneration) {
      return;
    }
    this.pendingCreditReturn += safeAmount;
    if (this.creditFlushScheduled) return;
    this.creditFlushScheduled = true;
    queueMicrotask(() => {
      this.creditFlushScheduled = false;
      if (this.disposed) {
        this.pendingCreditReturn = 0;
        return;
      }
      const toSend = this.pendingCreditReturn;
      const gen = this.pendingCreditGeneration;
      this.pendingCreditReturn = 0;
      if (toSend > 0 && gen === this.generation) {
        this.grantHostCredits(toSend, gen);
      }
    });
  }

  sendHistoryAck(ackedSeq: number, generation = this.generation): void {
    if (!this.historyPort || this.disposed || generation < this.generation) return;
    this.historyPort.postMessage({
      channel: "history",
      kind: "history:ack",
      panelId: this.panelId,
      marketId: this.marketId,
      generation,
      seq: ++this.seq,
      revision: this.revision,
      payload: { ackedSeq },
    } satisfies HistoryWorkerMessage);
  }

  /**
   * Emits `ingress:credit` on `ingressPort` after a batch is applied.
   * Choice: `ingress:credit` (`{ granted: count }`) rather than `ingress:ack`
   * so the ingress producer can enforce a tick-count in-flight budget.
   */
  grantIngressCredits(granted: number): void {
    if (!this.ingressPort || this.disposed || granted <= 0 || !Number.isFinite(granted)) return;
    const safeGranted = Math.floor(granted);
    this.ingressPort.postMessage({
      channel: "ingress",
      kind: "ingress:credit",
      panelId: this.panelId,
      marketId: this.marketId,
      generation: this.generation,
      seq: ++this.seq,
      revision: this.revision,
      credit: safeGranted,
      payload: { granted: safeGranted },
    } satisfies IngressWorkerMessage);
  }

  emitDiagnostic(
    payload: Extract<MainWorkerMessage, { kind: "main:diagnostic" }>["payload"],
  ): void {
    if (!this.mainPort || this.disposed) return;
    this.mainPort.postMessage({
      channel: "main",
      kind: "main:diagnostic",
      panelId: this.panelId,
      marketId: this.marketId,
      generation: this.generation,
      seq: ++this.seq,
      revision: this.revision,
      payload,
    } satisfies MainWorkerMessage);
  }

  recycleBuffer(buffer: ArrayBuffer, bufferId?: string): void {
    if (!this.mainPort || this.disposed) return;
    this.mainPort.postMessage(
      {
        channel: "main",
        kind: "main:recycle-buffer",
        panelId: this.panelId,
        marketId: this.marketId,
        generation: this.generation,
        seq: ++this.seq,
        revision: this.revision,
        payload: { ...(bufferId ? { bufferId } : {}), buffer },
      } satisfies MainWorkerMessage,
      [buffer],
    );
  }

  getStats(): WorkerEndpointStats {
    return {
      generation: this.generation,
      processedIngress: this.processedIngress,
      processedHistory: this.processedHistory,
      processedMain: this.processedMain,
      droppedStale: this.droppedStale,
      droppedAborted: this.droppedAborted,
      droppedOutOfOrder: this.droppedOutOfOrder,
      droppedDuplicate: this.droppedDuplicate,
      droppedMalformed: this.droppedMalformed,
      coalescedInputs: this.inputQueue.getStats().coalesced,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.detachPorts(true);
    this.inputQueue.clear();
    this.lastSeqByChannel.clear();
    this.seenTradeIds.clear();
    this.lastBarRevisionByKey.clear();
    this.pendingInputCredits = 0;
    this.pendingCreditReturn = 0;
    this.creditFlushScheduled = false;
    this.mainPort = null;
    this.ingressPort = null;
    this.historyPort = null;
  }

  private handleIngressMessage(msg: IngressWorkerMessage): void {
    if (msg.kind === "ingress:tick") {
      // A liquidation can carry the id of its trade; it is not a repeat of it.
      const tradeId = msg.payload.liquidation === true ? undefined : msg.payload.tradeId;
      if (tradeId) {
        if (this.seenTradeIds.has(tradeId)) {
          this.droppedDuplicate++;
          return;
        }
        if (this.seenTradeIds.size >= this.maxSeenTradeIds) {
          const oldest = this.seenTradeIds.values().next().value;
          if (oldest !== undefined) {
            this.seenTradeIds.delete(oldest);
          }
        }
        this.seenTradeIds.add(tradeId);
      }
      this.processedIngress++;
      this.handlers.onTick?.(msg.payload, msg);
      return;
    }

    if (msg.kind === "ingress:ticks") {
      this.processedIngress++;
      this.handlers.onTicks?.(msg.payload, msg);
      return;
    }

    if (msg.kind === "ingress:bar") {
      const barKey = `${msg.marketId}:${msg.payload.timeframe ?? "default"}:${msg.payload.time}`;
      const prevRev = this.lastBarRevisionByKey.get(barKey);
      if (prevRev !== undefined && msg.revision <= prevRev) {
        this.droppedDuplicate++;
        return;
      }
      if (prevRev !== undefined) {
        this.lastBarRevisionByKey.delete(barKey);
      } else if (this.lastBarRevisionByKey.size >= this.maxTrackedBarRevisions) {
        const oldest = this.lastBarRevisionByKey.keys().next().value;
        if (oldest !== undefined) {
          this.lastBarRevisionByKey.delete(oldest);
        }
      }
      this.lastBarRevisionByKey.set(barKey, msg.revision);
      this.processedIngress++;
      this.handlers.onBar?.(msg.payload, msg);
      return;
    }

    if (msg.kind === "ingress:heatmap-tail") {
      this.processedIngress++;
      this.handlers.onHeatmapTail?.(msg.payload, msg);
      return;
    }

    this.processedIngress++;
  }

  private handleHistoryMessage(msg: HistoryWorkerMessage): void {
    if (msg.kind === "history:chunk") {
      this.processedHistory++;
      this.handlers.onHistoryChunk?.(msg.payload, msg);
      return;
    }
    if (msg.kind === "history:heatmap-chunk") {
      this.processedHistory++;
      this.handlers.onHeatmapChunk?.(msg.payload, msg);
      return;
    }
    if (msg.kind === "history:trade-bars") {
      this.processedHistory++;
      this.handlers.onTradeBarsHistory?.(msg.payload, msg);
      return;
    }
    this.processedHistory++;
  }

  private handleMainControlMessage(
    msg: MainWorkerMessage,
    transferredPorts?: ReadonlyArray<MessagePortLike>,
  ): void {
    this.processedMain++;

    if (msg.kind === "main:attach-ports") {
      if (transferredPorts && transferredPorts.length > 0) {
        let portIndex = 0;
        if (msg.payload.hasIngressPort) {
          const nextIngress = transferredPorts[portIndex++];
          if (nextIngress && nextIngress !== this.ingressPort) {
            if (this.ingressPort) {
              this.ingressPort.removeEventListener("message", this.onIngressMessage);
              this.ingressPort.close?.();
            }
            this.ingressPort = nextIngress;
            this.ingressPort.addEventListener("message", this.onIngressMessage);
            this.ingressPort.start?.();
          }
        }
        if (msg.payload.hasHistoryPort) {
          const nextHistory = transferredPorts[portIndex++];
          if (nextHistory && nextHistory !== this.historyPort) {
            if (this.historyPort) {
              this.historyPort.removeEventListener("message", this.onHistoryMessage);
              this.historyPort.close?.();
            }
            this.historyPort = nextHistory;
            this.historyPort.addEventListener("message", this.onHistoryMessage);
            this.historyPort.start?.();
          }
        }
      }
      return;
    }

    if (msg.kind === "main:init") {
      this.queueHostCreditReturn(1, msg.generation);
      this.handlers.onInit?.(msg.payload, msg);
      return;
    }
    if (msg.kind === "main:resize") {
      this.queueHostCreditReturn(1, msg.generation);
      this.handlers.onResize?.(msg.payload, msg);
      return;
    }
    if (msg.kind === "main:state-update") {
      this.queueHostCreditReturn(1, msg.generation);
      this.handlers.onStateUpdate?.(msg.payload, msg);
      return;
    }
    if (msg.kind === "main:input") {
      const wasEmpty = this.inputQueue.size === 0;
      const res = this.inputQueue.enqueue(msg);
      if (res === "enqueued") {
        if (this.paused) {
          this.queueHostCreditReturn(1, msg.generation);
        } else {
          this.pendingInputCredits++;
        }
        if (wasEmpty) {
          this.handlers.onInputQueued?.();
        }
      } else {
        this.queueHostCreditReturn(1, msg.generation);
      }
      return;
    }
    if (msg.kind === "main:lifecycle") {
      if (msg.payload.action === "pause") {
        this.paused = true;
        const release = 1 + this.pendingInputCredits;
        this.pendingInputCredits = 0;
        this.queueHostCreditReturn(release, msg.generation);
      } else if (msg.payload.action === "resume") {
        this.paused = false;
        this.queueHostCreditReturn(1, msg.generation);
      } else if (msg.payload.action === "dispose") {
        this.pendingInputCredits = 0;
        this.pendingCreditReturn = 0;
      } else {
        this.queueHostCreditReturn(1, msg.generation);
      }
      this.handlers.onLifecycle?.(msg.payload, msg);
      return;
    }

    if (msg.kind === "main:capture-request" && this.mainPort) {
      this.queueHostCreditReturn(1, msg.generation);
      const sendCapture = (
        resolved: Extract<MainWorkerMessage, { kind: "main:capture-response" }>["payload"],
      ): void => {
        if (this.disposed || !this.mainPort) return;
        const transfer = resolved.buffer ? [resolved.buffer] : undefined;
        this.postMainResponse(
          "main:capture-response",
          msg.requestId,
          msg.generation,
          resolved,
          transfer,
        );
      };

      const result = this.handlers.onCapture
        ? this.handlers.onCapture(msg.payload, msg)
        : { ok: false, error: "No capture handler registered" };
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        (
          result as Promise<
            Extract<MainWorkerMessage, { kind: "main:capture-response" }>["payload"]
          >
        ).then(
          (resolved) => sendCapture(resolved),
          (err) =>
            sendCapture({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            }),
        );
      } else {
        sendCapture(
          result as Extract<MainWorkerMessage, { kind: "main:capture-response" }>["payload"],
        );
      }
      return;
    }

    if (msg.kind === "main:hit-test-request" && this.mainPort) {
      this.queueHostCreditReturn(1, msg.generation);
      const result = this.handlers.onHitTest
        ? this.handlers.onHitTest(msg.payload, msg)
        : { hit: false };
      this.postMainResponse("main:hit-test-response", msg.requestId, msg.generation, result);
      return;
    }

    if (msg.kind === "main:tooltip-request" && this.mainPort) {
      this.queueHostCreditReturn(1, msg.generation);
      const result = this.handlers.onTooltip
        ? this.handlers.onTooltip(msg.payload, msg)
        : { visible: false, x: msg.payload.x, y: msg.payload.y };
      this.postMainResponse("main:tooltip-response", msg.requestId, msg.generation, result);
      return;
    }

    if (msg.kind === "main:memory-diagnostics-request" && this.mainPort) {
      this.queueHostCreditReturn(1, msg.generation);
      const send = (payload: ChartMemoryDiagnostics | { error: string }): void => {
        if (this.disposed || !this.mainPort) return;
        this.postMainResponse("main:memory-diagnostics-response", msg.requestId, msg.generation, payload);
      };
      const empty: ChartMemoryDiagnostics = { estimated: true, totalBytes: 0, peakTotalBytes: 0, resources: [] };
      // The memory module may load first (CE #574); a failed load is answered as an error.
      Promise.resolve()
        .then(() => this.handlers.onMemoryDiagnostics?.(msg.payload, msg) ?? null)
        .then(
          (result) => send(result ?? empty),
          (error: unknown) => send({ error: error instanceof Error ? error.message : String(error) }),
        );
      return;
    }

    this.queueHostCreditReturn(1, msg.generation);
  }

  private postMainResponse<
    K extends
      | "main:capture-response"
      | "main:hit-test-response"
      | "main:tooltip-response"
      | "main:memory-diagnostics-response",
  >(
    kind: K,
    requestId: string | undefined,
    generation: number,
    payload: unknown,
    transfer?: Transferable[],
  ): void {
    if (!this.mainPort) return;
    const wireMsg: WorkerEnvelopeBase<"main", K, unknown> = {
      channel: "main",
      kind,
      panelId: this.panelId,
      marketId: this.marketId,
      generation,
      seq: ++this.seq,
      revision: ++this.revision,
      ...(requestId ? { requestId } : {}),
      ack: 1,
      payload,
    };
    if (transfer && transfer.length > 0) {
      this.mainPort.postMessage(wireMsg, transfer);
    } else {
      this.mainPort.postMessage(wireMsg);
    }
  }

  private detachPorts(close = false): void {
    if (this.mainPort) {
      this.mainPort.removeEventListener("message", this.onMainMessage);
      if (close) this.mainPort.close?.();
    }
    if (this.ingressPort) {
      this.ingressPort.removeEventListener("message", this.onIngressMessage);
      if (close) this.ingressPort.close?.();
    }
    if (this.historyPort) {
      this.historyPort.removeEventListener("message", this.onHistoryMessage);
      if (close) this.historyPort.close?.();
    }
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error("WorkerChartEndpoint has been disposed.");
    }
  }
}
