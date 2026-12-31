/**
 * ChartSession — owns the three physical render surfaces (GPU scene, annotation, interaction),
 * the RAF loop, ResizeObserver, and the WebGL context-lost/restored lifecycle.
 *
 * Architectural contract (from the migration plan):
 *  - Svelte owns the panel lifecycle (mount/destroy); this class owns everything
 *    below it: GPU resources, RAF, resize, DPR.
 *  - chart/viewport/frame state never enters Svelte stores — needsRender stays here.
 *  - resize source is the panel container, NOT window.innerWidth/innerHeight.
 *  - The page is reached only through the surface boundary (`core/surface`), so the same session
 *    runs on the main thread and in a worker.
 *  - DPR is read from the owning window on every resize/activate/restore, and held
 *    down to the host's `maxDevicePixelRatio` when it set one.
 *  - 0×0 measurements are never applied to canvases; last valid size is kept.
 *  - webglcontextlost → RAF cancelled, GPU invalidated, CPU state preserved.
 *  - webglcontextrestored → GPU rebuilt from scratch, one new RAF started.
 *  - Canvas relocation (popout) may lose context; that goes through the same path.
 */

import type { View } from "../../core/engine/view.js";
import { effectivePixelRatio } from "../../core/model/chartDisplayOptions.js";
import type { ChartWebGlOptions } from "../../core/model/chartDisplayOptions.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import type { Crosshair } from "../../core/render/overlay.js";
import { isCachePreservingChange } from "../../core/render/overlay/annotationPassCache.js";
import type {
  InteractionQualityController,
  InteractionQualityMotionSample,
  InteractionQualitySnapshot,
} from "../../core/render/interactionQuality.js";
import {
  ChartChange,
  ChartSurfaceDirty,
  surfaceDirtyForChanges,
  type ChartInvalidationScope,
  type TailDependencyContext,
} from "../../core/render/scene/chartScene.js";
import {
  incrementPerformanceCounter,
  isPerformanceTelemetryEnabled,
  recordPerformanceDuration,
} from "../../core/performanceTelemetry.js";
import { LifecycleController } from "../controllers/lifecycleController.js";
import {
  ChartCaptureError,
  getChartWebGl2Context,
  encodeGpuAndAnnotationPng,
  flipRgbaRows,
  validateCaptureDimensions,
  type NativeCaptureFrame,
} from "./nativeCapture.js";
import type { GpuSurface } from "../../core/gpu/gpuBackend.js";
import { Canvas2dSurface } from "../../core/gpu/canvas2d/canvas2dSurface.js";
import { WebGl2Surface } from "../../core/gpu/webgl2/webgl2Surface.js";
import {
  recordCanvas2dContextEvent,
  recordGpuContextEvent,
  recordGpuFallback,
  recordGpuFrame,
} from "../../core/gpu/gpuDiagnostics.js";
import { readGpuSettings } from "../../core/gpu/gpuSettings.js";
import {
  getGlobalRenderScheduler,
  getGlobalRenderSchedulerConfig,
  type ChartRenderPriority,
} from "./globalRenderScheduler.js";
import { canvasCssBox, detachCanvas, getCanvasOwnerDocument, markSceneCanvas, surfaceContainer } from "../../core/surface/domSurface.js";
import type { FrameSource, SurfaceCanvas, SurfaceContainer, SurfaceRealm } from "../../core/surface/surfaceRealm.js";

const CONTEXT_RESTORE_TIMEOUT_MS = 5000;

export interface ChartSessionRenderer {
  render(view: View, series: FootprintSeries): void;
  visibleRange(view: View, total: number): [number, number];
  getTailDependencyContext?(): TailDependencyContext;
  /** Hovered HUD readouts live on Annotation, so pointer changes must repaint it while active. */
  interactionAffectsAnnotation?(): boolean;
  setSurface?(surface: GpuSurface): void;
}

export interface ChartSessionAnnotation {
  render(view: View, series: FootprintSeries, crosshair: Crosshair, range: [number, number], changes?: ChartChange): void;
  /** Some legacy indicator readouts still depend on crosshair until their own interaction pass lands. */
  requiresInteractionRedraw?(): boolean;
  setInteractionQualityController?(controller: InteractionQualityController | null): void;
}

export interface ChartSessionInteraction {
  render(view: View, series: FootprintSeries, crosshair: Crosshair, range: [number, number]): void;
}

export type ChartWorkerMode = "main-thread" | "worker";
export type LiveUpdateClockBase = "performance.now" | "date.now";

export interface LiveUpdateMarkOptions {
  source?: string;
  clockBase?: LiveUpdateClockBase;
}

export interface LiveUpdateFrameTrace {
  earliestMarkAt: number;
  latestMarkAt: number;
  invalidatedAt: number | null;
  scheduledAt: number | null;
  renderStartAt: number;
  renderEndAt: number;
  toInvalidationMs: number | null;
  invalidationToRenderStartMs: number | null;
  toRenderStartMs: number;
  latestToRenderStartMs: number;
  queueWaitMs: number | null;
  renderDurationMs: number;
  toRenderEndMs: number;
  latestToRenderEndMs: number;
  coalescedCount: number;
  source: string;
  clockBase: LiveUpdateClockBase;
  renderer: string;
  workerMode: ChartWorkerMode;
  visibility: "foreground" | "background";
}

interface PendingLiveUpdate {
  earliestStartedAt: number;
  latestStartedAt: number;
  invalidatedAt: number | null;
  coalescedCount: number;
  source: string;
  clockBase: LiveUpdateClockBase;
}

export interface ChartSessionOptions {
  /** Outer container element (or worker panel) whose measured size drives canvas dimensions. */
  container: HTMLElement | SurfaceContainer;
  /** Three fixed physical surfaces: GPU scene < annotation < interaction. */
  gpuCanvas: SurfaceCanvas;
  annotationCanvas: SurfaceCanvas;
  interactionCanvas: SurfaceCanvas;
  /** Document that owns the canvases when it is not the container's own. */
  ownerDocument?: Document;
  /** Current production GPU context. Optional when gpuSurface is provided. */
  gl?: WebGL2RenderingContext | null;
  /** GPU surface abstraction (WebGL2, Canvas2D, or WebGPU). */
  gpuSurface?: GpuSurface;
  annotationCtx2d: CanvasRenderingContext2D;
  interactionCtx2d: CanvasRenderingContext2D;
  renderer: ChartSessionRenderer;
  annotation: ChartSessionAnnotation;
  interaction: ChartSessionInteraction;
  view: View;
  series: FootprintSeries;
  crosshair: Crosshair;
  /** Called when the GPU needs to be fully rebuilt (context restored or first setup). */
  onRestoreContext: (gl: WebGL2RenderingContext) => void;
  /** Called when a Canvas2D main scene context is restored. */
  onRestoreCanvas2dContext?: () => void;
  /** Called when the annotation Canvas2D context is restored with a fresh context. */
  onRestoreAnnotationContext?: (ctx: CanvasRenderingContext2D) => void;
  /** Called when the interaction Canvas2D context is restored with a fresh context. */
  onRestoreInteractionContext?: (ctx: CanvasRenderingContext2D) => void;
  /** Called when the GPU context is lost, after the session already cancelled RAF, marked GPU invalid, cleared dirty state and rejected any pending capture; symmetric to onRestoreContext. */
  onLostContext?: () => void;
  onBackendChanged?: (backend: string) => void;
  /** Called after each resize so the caller can recompute view.area. */
  onResize?: (width: number, height: number, dpr: number) => void;
  /**
   * Exact physical surfaces that completed a draw pass in this render turn, and the semantic
   * changes coalesced into it (`None` when only an explicit surface request or capture drew).
   */
  onRendered?: (surfaces: ChartSurfaceDirty, changes: ChartChange) => void;
  /**
   * Called at the start of every frame, before the session decides what the frame redraws. An
   * `invalidate()` from here is drawn by that same frame; `requestFrame()` asks for the next one.
   */
  onFrameStart?: () => void;
  /** Called after every `invalidate()` with the semantic changes it carried. */
  onInvalidate?: (changes: ChartChange) => void;
  /** Highest pixel ratio the canvases render at; null (default) follows the window's devicePixelRatio. */
  maxDevicePixelRatio?: number | null;
  /** WebGL context attributes used for every session-owned context acquisition. */
  webglOptions?: ChartWebGlOptions;
  /** Draw through the shared per-window render scheduler. Defaults to the global scheduler config (on). */
  useGlobalScheduler?: boolean;
  /** Initial render priority when using the global render scheduler. Defaults to "visible". */
  renderPriority?: ChartRenderPriority;
  /** Execution mode for telemetry attribution ("main-thread" or "worker"). */
  workerMode?: ChartWorkerMode;
}

export class ChartSession {
  private readonly lifecycle = new LifecycleController();
  private rafId: number | null = null;
  private gpuValid = true;
  private active = true;

  // Mutable reference — replaced on context restore.
  private gl: WebGL2RenderingContext;
  private gpuSurface: GpuSurface;
  private stopSizeWatch: (() => void) | null = null;
  private devicePixelBitmapWidth: number | null = null;
  private devicePixelBitmapHeight: number | null = null;

  private surface: SurfaceContainer;
  /** The window the session draws in: DPR, frames, visibility, popout support. */
  private realm: SurfaceRealm;
  private gpuCanvas: SurfaceCanvas;
  private restoreTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private cleanupContextListeners: (() => void) | null = null;
  private lastRenderTimestamp: number | null = null;
  private readonly annotationCanvas: SurfaceCanvas;
  private readonly interactionCanvas: SurfaceCanvas;
  private annotationCtx2d: CanvasRenderingContext2D;
  private interactionCtx2d: CanvasRenderingContext2D;
  private annotationContextLost = false;
  private interactionContextLost = false;
  private readonly renderer: ChartSessionRenderer;
  private readonly annotationRenderer: ChartSessionAnnotation;
  private readonly interactionRenderer: ChartSessionInteraction;
  private readonly view: View;
  private readonly series: FootprintSeries;
  private readonly crosshair: Crosshair;
  private readonly onRestoreContextCb: (gl: WebGL2RenderingContext) => void;
  private readonly onRestoreCanvas2dContextCb?: () => void;
  private readonly onRestoreAnnotationContextCb?: (ctx: CanvasRenderingContext2D) => void;
  private readonly onRestoreInteractionContextCb?: (ctx: CanvasRenderingContext2D) => void;
  private readonly onLostContextCb?: () => void;
  private readonly onBackendChangedCb?: (backend: string) => void;
  private readonly onResizeCb?: (w: number, h: number, dpr: number) => void;
  private readonly onRenderedCb?: (surfaces: ChartSurfaceDirty, changes: ChartChange) => void;
  private onFrameCompletedCb: ((info: {
    dirty: number;
    renderMs: number;
    rafLatencyMs: number | null;
    visible: boolean;
    liveUpdateTrace?: LiveUpdateFrameTrace | null;
  }) => void) | null = null;
  private rafScheduledAt: number | null = null;
  private readonly onInvalidateCb?: (changes: ChartChange) => void;
  private readonly onFrameStartCb?: () => void;
  /** `requestFrame()` was called: one more frame is due even if nothing is dirty. */
  private frameRequested = false;
  private disposeDprWatcher: (() => void) | null = null;
  private maxDevicePixelRatio: number | null;
  private readonly webglOptions?: ChartWebGlOptions;
  private readonly useGlobalSchedulerOption?: boolean;
  private renderPriority: ChartRenderPriority;
  private readonly workerMode: ChartWorkerMode;
  private scheduledOnWindow: FrameSource | null = null;

  private dirtySurfaces = ChartSurfaceDirty.All;
  /** Semantic changes waiting for the next frame; travels with `dirtySurfaces`, never narrows it. */
  private pendingChanges: ChartChange = ChartChange.All;
  /** Something on the annotation surface changed without a semantic change to name it (a drawing draft, late analysis data). */
  private annotationRequested = false;
  /**
   * A resize notification (RO / DPR change / container adoption) asked for a commit. The actual
   * bitmap/CSS/transform mutation happens inside the next owner-window RAF — never synchronously
   * in the notification — so previously painted bitmaps are retained until the same frame repaints.
   */
  private pendingContainerResize = false;
  /**
   * A resize commit physically cleared the surfaces but died before its DPR transforms,
   * onResize adaptation and repaint debt were restored. The latest committed bounds stay
   * here until the next healthy owner frame completes the transaction; there is no
   * automatic retry and the original exception is never swallowed.
   */
  private unfinishedResize: { w: number; h: number; dpr: number } | null = null;
  /** Whether at least one draw pass has completed; only a never-painted session may size eagerly. */
  private hasRenderedFrame = false;
  /** Pending telemetry-enabled live update batch waiting for the next drawable frame. */
  private pendingLiveUpdate: PendingLiveUpdate | null = null;
  private lastLiveUpdateFrameTrace: LiveUpdateFrameTrace | null = null;
  private pendingCapture: {
    resolve: (frame: NativeCaptureFrame) => void;
    reject: (error: unknown) => void;
  } | null = null;
  /**
   * True only inside an owner-window frame before its dirty snapshot is taken. An
   * invalidation arriving in that window is consumed by the same frame's snapshot, so
   * it must not schedule a successor frame; `finally` resets it so a throwing commit
   * never strands the guard and future invalidations schedule normally again.
   */
  private inPreSnapshotFrame = false;
  /** Set once by `destroy()` and never cleared. */
  private destroyed = false;
  /** Frames in a row that threw; a finished frame resets it. */
  private failedFrames = 0;
  /** What failed frames left undrawn. */
  private owedSurfaces: ChartSurfaceDirty = ChartSurfaceDirty.None;
  private owedChanges: ChartChange = ChartChange.None;
  private interactionQualityController: InteractionQualityController | null = null;
  private interactionQualityUnsubscribe: (() => void) | null = null;

  /** Something is left to draw, or a frame was asked for that may still draw (a gliding price axis). */
  get needsRender(): boolean {
    return this.dirtySurfaces !== ChartSurfaceDirty.None || this.frameRequested;
  }

  /** What the chart is mounted in: the element on the page, or the panel an engine worker built. */
  get container(): HTMLElement | SurfaceContainer {
    return this.surface.element ?? this.surface;
  }

  get ownerDocument(): Document | null {
    return getCanvasOwnerDocument(this.annotationCanvas);
  }

  /** What the next frame will redraw and why. */
  get pendingInvalidation(): ChartInvalidationScope {
    return { changes: this.pendingChanges, surfaces: this.dirtySurfaces };
  }

  constructor(opts: ChartSessionOptions) {
    this.surface = surfaceContainer(opts);
    this.realm = this.surface.realm;
    this.gpuCanvas = opts.gpuCanvas;
    this.annotationCanvas = opts.annotationCanvas;
    this.interactionCanvas = opts.interactionCanvas;
    if (opts.gpuSurface) {
      this.gpuSurface = opts.gpuSurface;
      this.gl = (opts.gl ?? (opts.gpuSurface.kind === "webgl2" ? opts.gpuSurface.getGlContext?.() : null)) as WebGL2RenderingContext;
    } else {
      this.gpuSurface = new WebGl2Surface(opts.gpuCanvas, opts.gl as WebGL2RenderingContext);
      this.gl = opts.gl as WebGL2RenderingContext;
    }
    this.annotationCtx2d = opts.annotationCtx2d;
    this.interactionCtx2d = opts.interactionCtx2d;
    this.renderer = opts.renderer;
    this.annotationRenderer = opts.annotation;
    this.interactionRenderer = opts.interaction;
    this.view = opts.view;
    this.series = opts.series;
    this.crosshair = opts.crosshair;
    this.onRestoreContextCb = opts.onRestoreContext;
    this.onRestoreCanvas2dContextCb = opts.onRestoreCanvas2dContext;
    this.onRestoreAnnotationContextCb = opts.onRestoreAnnotationContext;
    this.onRestoreInteractionContextCb = opts.onRestoreInteractionContext;
    this.onLostContextCb = opts.onLostContext;
    this.onBackendChangedCb = opts.onBackendChanged;
    this.onResizeCb = opts.onResize;
    this.onRenderedCb = opts.onRendered;
    this.onInvalidateCb = opts.onInvalidate;
    this.onFrameStartCb = opts.onFrameStart;
    this.maxDevicePixelRatio = opts.maxDevicePixelRatio ?? null;
    this.webglOptions = opts.webglOptions;
    this.useGlobalSchedulerOption = opts.useGlobalScheduler;
    this.renderPriority = opts.renderPriority ?? "visible";
    this.workerMode = opts.workerMode ?? (typeof (globalThis as { importScripts?: unknown }).importScripts === "function" ? "worker" : "main-thread");

    this.lifecycle.start();
    this.setupContextLossHandling();
    this.setupOverlayContextLossHandling();
    this.setupResizeObserver();
    this.lifecycle.add(() => {
      this.disposeDprWatcher?.();
      this.disposeDprWatcher = null;
    });
    this.setupDprWatcher();
    void this.gl;
  }

  activate(): void {
    if (this.destroyed) return;
    this.active = true;
    if (this.hasRenderedFrame) {
      // Reactivation of a painted session must not expose cleared bitmaps pre-frame.
      this.requestContainerResize();
    } else {
      // Fresh, never-painted initialization applies a valid CSS/bitmap size immediately.
      this.applyContainerSize();
    }
    this.startRaf();
  }

  deactivate(): void {
    this.active = false;
    this.pendingLiveUpdate = null;
    this.interactionQualityController?.cancel();
    this.cancelRaf();
    this.rejectPendingCapture("chart session was deactivated during capture");
  }

  /** Attach or detach an optional adaptive pan/zoom interaction quality controller. */
  setInteractionQualityController(controller: InteractionQualityController | null): void {
    this.interactionQualityUnsubscribe?.();
    this.interactionQualityUnsubscribe = null;
    this.interactionQualityController = controller;
    this.annotationRenderer.setInteractionQualityController?.(controller);
    if (controller) {
      this.interactionQualityUnsubscribe = controller.onSettle(() => {
        if (this.active && this.interactionQualityController === controller) {
          this.invalidate(ChartChange.Style);
        }
      });
    }
  }

  hasInteractionQualityController(): boolean {
    return this.interactionQualityController !== null;
  }

  /** Report pan/zoom motion to the optional interaction quality controller. */
  notifyInteractionMotion(sample?: InteractionQualityMotionSample): InteractionQualitySnapshot | null {
    if (!this.interactionQualityController) return null;
    return this.interactionQualityController.noteMotion(sample);
  }

  /** Signal end of pan/zoom motion so reduced quality deterministically settles to full. */
  endInteractionMotion(): InteractionQualitySnapshot | null {
    if (!this.interactionQualityController) return null;
    return this.interactionQualityController.endInteraction();
  }

  /** Return the most recent matched live-update frame phase breakdown, if any. */
  getLastLiveUpdateFrameTrace(): LiveUpdateFrameTrace | null {
    return this.lastLiveUpdateFrameTrace;
  }

  /** Correlate a live pipeline update with the next frame without changing scheduling. */
  markLiveUpdate(startedAt: number, options?: LiveUpdateMarkOptions): void {
    if (!this.active || !this.gpuValid || !isPerformanceTelemetryEnabled() || !Number.isFinite(startedAt)) return;
    const source = options?.source ?? "pipeline-live";
    const clockBase: LiveUpdateClockBase = options?.clockBase ?? "performance.now";
    if (this.pendingLiveUpdate !== null) {
      incrementPerformanceCounter("chart.liveUpdate.coalesced");
      this.pendingLiveUpdate.earliestStartedAt = Math.min(this.pendingLiveUpdate.earliestStartedAt, startedAt);
      this.pendingLiveUpdate.latestStartedAt = Math.max(this.pendingLiveUpdate.latestStartedAt, startedAt);
      this.pendingLiveUpdate.coalescedCount += 1;
      this.pendingLiveUpdate.source = source;
      this.pendingLiveUpdate.clockBase = clockBase;
      return;
    }
    this.pendingLiveUpdate = {
      earliestStartedAt: startedAt,
      latestStartedAt: startedAt,
      invalidatedAt: null,
      coalescedCount: 0,
      source,
      clockBase,
    };
  }

  invalidate(changes: ChartChange = ChartChange.All): void {
    if (this.destroyed) return;
    if (this.pendingLiveUpdate !== null && this.pendingLiveUpdate.invalidatedAt === null && isPerformanceTelemetryEnabled()) {
      this.pendingLiveUpdate.invalidatedAt = performance.now();
    }
    let dirty = surfaceDirtyForChanges(changes, this.renderer.getTailDependencyContext?.());
    if ((changes & ChartChange.Interaction) && (this.annotationRenderer.requiresInteractionRedraw?.() || this.renderer.interactionAffectsAnnotation?.())) {
      dirty |= ChartSurfaceDirty.Annotation;
    }
    this.dirtySurfaces |= dirty;
    this.pendingChanges |= changes;
    // Pre-snapshot invalidation coalesces into the running owner frame; scheduling here
    // would queue an idle successor after that frame repays the debt in its snapshot.
    if (!this.inPreSnapshotFrame) this.startRaf();
    this.onInvalidateCb?.(changes);
  }

  /** Run one more frame, which draws only what is dirty by then (see `onFrameStart`). */
  requestFrame(): void {
    if (this.destroyed) return;
    this.frameRequested = true;
    if (!this.inPreSnapshotFrame) this.startRaf();
  }

  setFrameCompletedObserver(
    cb: ((info: {
      dirty: number;
      renderMs: number;
      rafLatencyMs: number | null;
      visible: boolean;
      liveUpdateTrace?: LiveUpdateFrameTrace | null;
    }) => void) | null,
  ): void {
    this.onFrameCompletedCb = cb;
  }

  getSurface(): GpuSurface {
    return this.gpuSurface;
  }

  replaceSurface(
    nextSurface: GpuSurface,
    onCanvasReplaced?: (nextCanvas: SurfaceCanvas, prevCanvas: SurfaceCanvas) => void,
  ): void {
    if (this.destroyed) {
      // A surface that finished preparing after the chart closed has no owner left.
      nextSurface.dispose();
      return;
    }
    const startedAt = isPerformanceTelemetryEnabled() ? performance.now() : null;
    this.cancelRaf();
    if (this.restoreTimeoutId) {
      clearTimeout(this.restoreTimeoutId);
      this.restoreTimeoutId = null;
    }

    const prevCanvas = this.gpuCanvas;
    const nextCanvas = nextSurface.canvas;

    markSceneCanvas(nextCanvas, prevCanvas);

    if (onCanvasReplaced) onCanvasReplaced(nextCanvas, prevCanvas);
    else this.surface.showSceneCanvas(prevCanvas, nextCanvas);

    this.gpuSurface.dispose();
    if (prevCanvas !== nextCanvas) {
      try {
        prevCanvas.width = 0;
        prevCanvas.height = 0;
      } catch {
        // ignore mock canvas error
      }
    }
    this.gpuSurface = nextSurface;
    this.gpuCanvas = nextCanvas;
    if (nextSurface.kind === "webgl2") {
      const gl = nextSurface.getGlContext?.();
      if (gl) {
        this.gl = gl;
      }
    }
    this.gpuValid = true;

    this.renderer.setSurface?.(nextSurface);

    const target = this.measureContainerSize();
    if (target) {
      const box = canvasCssBox(nextCanvas);
      box.width = target.cssWidth;
      box.height = target.cssHeight;
      nextCanvas.width = target.bitmapWidth;
      nextCanvas.height = target.bitmapHeight;
      nextSurface.resize(target.bitmapWidth, target.bitmapHeight, target.dpr);
      this.unfinishedResize = { w: target.w, h: target.h, dpr: target.dpr };
      this.finishPendingResize();
    } else {
      this.applyContainerSize();
    }
    this.dirtySurfaces = ChartSurfaceDirty.All;
    this.pendingChanges = ChartChange.All;

    this.setupContextLossHandling();

    if (startedAt !== null) {
      recordPerformanceDuration("gpu.surface.swap.ms", performance.now() - startedAt);
    }

    if (this.active) this.startRaf();
  }

  invalidateSurface(surfaces: ChartSurfaceDirty): void {
    if (this.destroyed) return;
    this.dirtySurfaces |= surfaces;
    if (surfaces & ChartSurfaceDirty.Annotation) this.annotationRequested = true;
    this.startRaf();
  }

  captureCompositePng(): Promise<NativeCaptureFrame> {
    if (!this.active || !this.gpuValid || this.annotationContextLost) {
      return Promise.reject(new ChartCaptureError("CAPTURE_FAILED", "chart session is not renderable"));
    }
    if (this.pendingCapture) {
      return Promise.reject(new ChartCaptureError("CAPTURE_FAILED", "a native chart capture is already pending"));
    }
    try {
      validateCaptureDimensions(
        this.gpuCanvas.width,
        this.gpuCanvas.height,
        this.annotationCanvas.width,
        this.annotationCanvas.height,
      );
    } catch (error) {
      return Promise.reject(error);
    }
    this.dirtySurfaces |= ChartSurfaceDirty.GpuScene | ChartSurfaceDirty.Annotation;
    return new Promise<NativeCaptureFrame>((resolve, reject) => {
      this.pendingCapture = { resolve, reject };
      this.startRaf();
    });
  }

  /** Whether the next frame is read back by `captureCompositePng`. */
  isCapturePending(): boolean {
    return this.pendingCapture !== null;
  }

  /** Permanent: a destroyed session never activates, schedules or draws again. */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.active = false;
    this.pendingLiveUpdate = null;
    this.interactionQualityUnsubscribe?.();
    this.interactionQualityUnsubscribe = null;
    this.interactionQualityController?.dispose();
    this.interactionQualityController = null;
    this.cancelRaf();
    getGlobalRenderScheduler(this.realm.frames)?.clearFocus(this);
    this.rejectPendingCapture("chart session was destroyed during capture");
    this.lifecycle.dispose();
    this.disposeDprWatcher?.();
    this.disposeDprWatcher = null;
    this.gpuSurface.dispose();
    this.gpuValid = false;
  }

  /** A capture waits on a frame that will not come once the session stops rendering. */
  private rejectPendingCapture(message: string): void {
    const pending = this.pendingCapture;
    this.pendingCapture = null;
    pending?.reject(new ChartCaptureError("CAPTURE_FAILED", message));
  }

  setRenderPriority(priority: ChartRenderPriority): void {
    this.renderPriority = priority;
    const win = this.scheduledOnWindow ?? (this.isUsingGlobalScheduler() ? this.realm.frames : null);
    if (win !== null) {
      getGlobalRenderScheduler(win)?.setPriority(this, priority);
    }
  }

  /** The user points at, drags or scrolls this chart: draw it first in every shared frame. */
  noteUserInput(): void {
    if (this.destroyed || !this.isUsingGlobalScheduler()) return;
    getGlobalRenderScheduler(this.realm.frames)?.setFocus(this);
  }

  private isUsingGlobalScheduler(): boolean {
    return this.useGlobalSchedulerOption ?? getGlobalRenderSchedulerConfig().enabled;
  }

  private startRaf(): void {
    const win = this.realm.frames;
    if (!win) return;

    if (this.isUsingGlobalScheduler()) {
      const scheduler = getGlobalRenderScheduler(win);
      if (!scheduler) return;
      const urgent = this.pendingCapture !== null || this.pendingContainerResize;
      if (this.scheduledOnWindow !== null) {
        incrementPerformanceCounter("chart.raf.coalesced");
        if (urgent) {
          scheduler.schedule(this, () => this.executeScheduledFrame(), {
            priority: this.renderPriority,
            urgent: true,
          });
        }
        return;
      }
      incrementPerformanceCounter("chart.raf.scheduled");
      if (this.rafScheduledAt === null) {
        this.rafScheduledAt = performance.now();
      }
      this.scheduledOnWindow = win;
      scheduler.schedule(this, () => this.executeScheduledFrame(), {
        priority: this.renderPriority,
        urgent,
      });
      return;
    }

    if (this.rafId !== null) {
      incrementPerformanceCounter("chart.raf.coalesced");
      return;
    }
    incrementPerformanceCounter("chart.raf.scheduled");
    if (this.rafScheduledAt === null) {
      this.rafScheduledAt = performance.now();
    }
    this.rafId = win.requestAnimationFrame(() => {
      this.executeScheduledFrame();
    });
  }

  private executeScheduledFrame(): void {
    // Release the slot before any commit/render work: a reentrant notification inside a
    // commit, or a throwing commit, must never leave a finished RAF id behind that
    // coalesces away a future frame.
    this.rafId = null;
    this.scheduledOnWindow = null;
    this.inPreSnapshotFrame = true;
    try {
      if (this.pendingContainerResize) {
        // Coalesced commit: collapse every pending measurement into one latest-bounds commit
        // BEFORE the dirty snapshot, in the same owner-window frame that repaints the surfaces.
        this.pendingContainerResize = false;
        if (this.active && this.gpuValid) this.applyContainerSize();
      }
      if (!this.active || !this.gpuValid) return;
      this.finishPendingResize();
      this.frameRequested = false;
      this.onFrameStartCb?.();
    } finally {
      this.inPreSnapshotFrame = false;
    }
    incrementPerformanceCounter("chart.raf.frames");
    if (this.dirtySurfaces & ~ChartSurfaceDirty.Interaction) {
      this.dirtySurfaces |= this.owedSurfaces;
      this.pendingChanges |= this.owedChanges;
      if (this.owedSurfaces & ChartSurfaceDirty.Annotation) this.annotationRequested = true;
      this.owedSurfaces = ChartSurfaceDirty.None;
      this.owedChanges = ChartChange.None;
    }
    const dirty = this.dirtySurfaces;
    const changes = this.pendingChanges;
    try {
      this.renderDirtySurfaces();
    } catch (error) {
      // The frame did not finish: its surfaces are still owed, and a capture waiting for it must
      // not wait forever. One retry covers a passing fault. After that the debt waits for the
      // next frame that draws the scene or the annotations anyway, so a permanent fault neither
      // throws on every frame nor stops the crosshair.
      this.rejectPendingCapture("a chart frame failed during capture");
      this.failedFrames++;
      this.owedSurfaces |= dirty;
      this.owedChanges |= changes;
      if (this.failedFrames === 1) this.invalidateSurface(dirty);
      throw error;
    }
    this.failedFrames = 0;
    if (this.dirtySurfaces !== ChartSurfaceDirty.None || this.frameRequested) this.startRaf();
  }

  private renderDirtySurfaces(): void {
    if (!this.active || !this.gpuValid || this.dirtySurfaces === ChartSurfaceDirty.None) return;
    const telemetryEnabled = isPerformanceTelemetryEnabled();
    const wallStart = performance.now();
    const scheduledAt = this.rafScheduledAt;
    this.rafScheduledAt = null;
    const rafLatencyMs = scheduledAt !== null ? Math.max(0, wallStart - scheduledAt) : null;
    const frameStartedAt = telemetryEnabled ? wallStart : null;
    const pendingLive = telemetryEnabled ? this.pendingLiveUpdate : null;
    this.pendingLiveUpdate = null;
    if (frameStartedAt !== null && pendingLive !== null) {
      recordPerformanceDuration("chart.liveUpdate.toRenderStart.ms", Math.max(0, frameStartedAt - pendingLive.earliestStartedAt));
      recordPerformanceDuration("chart.liveUpdate.latestToRenderStart.ms", Math.max(0, frameStartedAt - pendingLive.latestStartedAt));
      if (pendingLive.invalidatedAt !== null) {
        recordPerformanceDuration("chart.liveUpdate.toInvalidation.ms", Math.max(0, pendingLive.invalidatedAt - pendingLive.earliestStartedAt));
        recordPerformanceDuration("chart.liveUpdate.invalidationToRenderStart.ms", Math.max(0, frameStartedAt - pendingLive.invalidatedAt));
      }
      if (rafLatencyMs !== null) {
        recordPerformanceDuration("chart.liveUpdate.queueWait.ms", rafLatencyMs);
      }
    }
    const dirty = this.dirtySurfaces;
    const changes = this.pendingChanges;
    this.dirtySurfaces = ChartSurfaceDirty.None;
    this.pendingChanges = ChartChange.None;
    let capturePixels: Uint8ClampedArray | null = null;
    let captureSize: { width: number; height: number } | null = null;
    const useAsyncCapture = this.pendingCapture !== null && Boolean(readGpuSettings(this.realm).asyncCapture || this.gpuSurface.kind === "webgpu");
    if (dirty & ChartSurfaceDirty.GpuScene) {
      incrementPerformanceCounter("chart.surface.gpu.draw");
      const drawStartedAt = telemetryEnabled ? performance.now() : null;
      try {
        this.renderer.render(this.view, this.series);
      } finally {
        if (drawStartedAt !== null) {
          recordPerformanceDuration("chart.surface.gpu.draw.ms", performance.now() - drawStartedAt);
        }
      }
      if (this.pendingCapture && !useAsyncCapture) {
        try {
          captureSize = validateCaptureDimensions(
            this.gpuCanvas.width,
            this.gpuCanvas.height,
            this.annotationCanvas.width,
            this.annotationCanvas.height,
          );
          if (this.gpuSurface.kind === "canvas2d") {
            const ctx2d = this.gpuCanvas.getContext("2d");
            if (!ctx2d || ctx2d.isContextLost?.() === true) {
              throw new ChartCaptureError("CAPTURE_FAILED", "Canvas2D context unavailable for capture");
            }
            const imgData = ctx2d.getImageData(0, 0, captureSize.width, captureSize.height);
            capturePixels = imgData.data;
          } else if (this.gl && typeof this.gl.readPixels === "function") {
            const raw = new Uint8Array(captureSize.width * captureSize.height * 4);
            this.gl.readPixels(0, 0, captureSize.width, captureSize.height, this.gl.RGBA, this.gl.UNSIGNED_BYTE, raw);
            capturePixels = flipRgbaRows(raw, captureSize.width, captureSize.height);
          } else {
            throw new ChartCaptureError("CAPTURE_FAILED", `Synchronous capture unsupported for ${this.gpuSurface.kind} surface`);
          }
        } catch (error) {
          const pending = this.pendingCapture;
          this.pendingCapture = null;
          pending?.reject(error);
        }
      }
    }
    const range = this.renderer.visibleRange(this.view, this.series.length);
    if ((dirty & ChartSurfaceDirty.Annotation) && !this.annotationContextLost) {
      incrementPerformanceCounter("chart.surface.annotation.draw");
      const drawStartedAt = telemetryEnabled ? performance.now() : null;
      try {
        // Crosshair and tail changes let the annotation layers reuse their bitmaps. An explicit request
        // coalesced with them must still repaint, or a drawing draft stays invisible (CE #771).
        const repaint = this.annotationRequested && isCachePreservingChange(changes);
        this.annotationRequested = false;
        this.annotationRenderer.render(this.view, this.series, this.crosshair, range, repaint ? ChartChange.None : changes);
      } finally {
        if (drawStartedAt !== null) {
          recordPerformanceDuration("chart.surface.annotation.draw.ms", performance.now() - drawStartedAt);
        }
      }
    }
    if ((dirty & ChartSurfaceDirty.Interaction) && !this.interactionContextLost) {
      incrementPerformanceCounter("chart.surface.interaction.draw");
      const drawStartedAt = telemetryEnabled ? performance.now() : null;
      try {
        this.interactionRenderer.render(this.view, this.series, this.crosshair, range);
      } finally {
        if (drawStartedAt !== null) {
          recordPerformanceDuration("chart.surface.interaction.draw.ms", performance.now() - drawStartedAt);
        }
      }
    }
    this.hasRenderedFrame = true;
    this.onRenderedCb?.(dirty, changes);
    const frameEndedAt = performance.now();
    const renderMs = frameStartedAt !== null ? frameEndedAt - frameStartedAt : undefined;
    const isVisible = this.realm.visibilityState !== "hidden";
    const visibility: "foreground" | "background" = isVisible ? "foreground" : "background";
    let liveUpdateTrace: LiveUpdateFrameTrace | null = null;
    if (frameStartedAt !== null) {
      recordPerformanceDuration("chart.frame.render.ms", frameEndedAt - frameStartedAt);
      if (pendingLive !== null) {
        const toInvalidationMs = pendingLive.invalidatedAt !== null
          ? Math.max(0, pendingLive.invalidatedAt - pendingLive.earliestStartedAt)
          : null;
        const invalidationToRenderStartMs = pendingLive.invalidatedAt !== null
          ? Math.max(0, frameStartedAt - pendingLive.invalidatedAt)
          : null;
        const toRenderStartMs = Math.max(0, frameStartedAt - pendingLive.earliestStartedAt);
        const latestToRenderStartMs = Math.max(0, frameStartedAt - pendingLive.latestStartedAt);
        const renderDurationMs = Math.max(0, frameEndedAt - frameStartedAt);
        const toRenderEndMs = Math.max(0, frameEndedAt - pendingLive.earliestStartedAt);
        const latestToRenderEndMs = Math.max(0, frameEndedAt - pendingLive.latestStartedAt);

        recordPerformanceDuration("chart.liveUpdate.renderDuration.ms", renderDurationMs);
        recordPerformanceDuration("chart.liveUpdate.toRenderEnd.ms", toRenderEndMs);
        recordPerformanceDuration("chart.liveUpdate.latestToRenderEnd.ms", latestToRenderEndMs);
        recordPerformanceDuration("chart.liveUpdate.coalescedPerFrame", pendingLive.coalescedCount);

        recordPerformanceDuration(`chart.liveUpdate.${visibility}.toRenderStart.ms`, toRenderStartMs);
        recordPerformanceDuration(`chart.liveUpdate.${visibility}.latestToRenderStart.ms`, latestToRenderStartMs);
        if (invalidationToRenderStartMs !== null) {
          recordPerformanceDuration(`chart.liveUpdate.${visibility}.invalidationToRenderStart.ms`, invalidationToRenderStartMs);
        }
        if (rafLatencyMs !== null) {
          recordPerformanceDuration(`chart.liveUpdate.${visibility}.queueWait.ms`, rafLatencyMs);
        }
        recordPerformanceDuration(`chart.liveUpdate.${visibility}.renderDuration.ms`, renderDurationMs);
        recordPerformanceDuration(`chart.liveUpdate.${visibility}.toRenderEnd.ms`, toRenderEndMs);
        recordPerformanceDuration(`chart.liveUpdate.${visibility}.latestToRenderEnd.ms`, latestToRenderEndMs);

        incrementPerformanceCounter(`chart.liveUpdate.frame.${visibility}`);
        incrementPerformanceCounter(`chart.liveUpdate.renderer.${this.gpuSurface.kind}`);
        incrementPerformanceCounter(`chart.liveUpdate.workerMode.${this.workerMode}`);
        incrementPerformanceCounter(`chart.liveUpdate.source.${pendingLive.source}`);
        incrementPerformanceCounter(`chart.liveUpdate.clockBase.${pendingLive.clockBase}`);

        liveUpdateTrace = {
          earliestMarkAt: pendingLive.earliestStartedAt,
          latestMarkAt: pendingLive.latestStartedAt,
          invalidatedAt: pendingLive.invalidatedAt,
          scheduledAt,
          renderStartAt: frameStartedAt,
          renderEndAt: frameEndedAt,
          toInvalidationMs,
          invalidationToRenderStartMs,
          toRenderStartMs,
          latestToRenderStartMs,
          queueWaitMs: rafLatencyMs,
          renderDurationMs,
          toRenderEndMs,
          latestToRenderEndMs,
          coalescedCount: pendingLive.coalescedCount,
          source: pendingLive.source,
          clockBase: pendingLive.clockBase,
          renderer: this.gpuSurface.kind,
          workerMode: this.workerMode,
          visibility,
        };
        this.lastLiveUpdateFrameTrace = liveUpdateTrace;
      }
    }
    const intervalMs = this.lastRenderTimestamp !== null && frameEndedAt - this.lastRenderTimestamp < 100
      ? frameEndedAt - this.lastRenderTimestamp
      : undefined;
    this.lastRenderTimestamp = frameEndedAt;
    recordGpuFrame(this.gpuSurface.kind, renderMs, intervalMs);
    this.onFrameCompletedCb?.({
      dirty,
      renderMs: frameEndedAt - wallStart,
      rafLatencyMs,
      visible: isVisible,
      liveUpdateTrace,
    });

    if (this.pendingCapture && (dirty & ChartSurfaceDirty.Annotation)) {
      if (this.annotationContextLost) {
        this.rejectPendingCapture("annotation Canvas2D context was lost during capture");
        return;
      }
      const pending = this.pendingCapture;
      this.pendingCapture = null;
      if (useAsyncCapture) {
        (async () => {
          try {
            validateCaptureDimensions(
              this.gpuCanvas.width,
              this.gpuCanvas.height,
              this.annotationCanvas.width,
              this.annotationCanvas.height,
            );
            const frame = await this.gpuSurface.requestCapture();
            if (this.annotationContextLost) {
              throw new ChartCaptureError("CAPTURE_FAILED", "annotation Canvas2D context was lost during capture");
            }
            const captureFrame = await encodeGpuAndAnnotationPng(
              getCanvasOwnerDocument(this.annotationCanvas),
              frame.data,
              frame.width,
              frame.height,
              this.annotationCanvas,
            );
            if (this.annotationContextLost) {
              throw new ChartCaptureError("CAPTURE_FAILED", "annotation Canvas2D context was lost during capture");
            }
            pending.resolve(captureFrame);
          } catch (err) {
            pending.reject(err);
          }
        })();
      } else if (capturePixels && captureSize) {
        void encodeGpuAndAnnotationPng(
          getCanvasOwnerDocument(this.annotationCanvas),
          capturePixels,
          captureSize.width,
          captureSize.height,
          this.annotationCanvas,
        ).then(pending.resolve, pending.reject);
      }
    }
  }

  private cancelRaf(): void {
    this.rafScheduledAt = null;
    if (this.scheduledOnWindow !== null) {
      getGlobalRenderScheduler(this.scheduledOnWindow)?.unregister(this);
      this.scheduledOnWindow = null;
    }
    if (this.rafId !== null) {
      this.realm.frames?.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private dpr(): number {
    return effectivePixelRatio(this.realm.devicePixelRatio ?? 1, this.maxDevicePixelRatio);
  }

  /** Change the pixel-ratio cap on a live session; the canvases resize on the next frame if it moves them. */
  setMaxDevicePixelRatio(max: number | null): void {
    if (max === this.maxDevicePixelRatio) return;
    this.maxDevicePixelRatio = max;
    this.requestContainerResize();
  }

  /** Latest valid measured container target; `null` for non-positive bounds (never applied). */
  private measureContainerSize(): {
    w: number;
    h: number;
    dpr: number;
    cssWidth: string;
    cssHeight: string;
    bitmapWidth: number;
    bitmapHeight: number;
  } | null {
    const rect = this.surface.measure();
    const w = rect.width;
    const h = rect.height;
    if (w <= 0 || h <= 0) return null;
    const rawDpr = this.realm.devicePixelRatio ?? 1;
    const dpr = this.dpr();
    const dprCapped = Number.isFinite(rawDpr) && rawDpr > 0 && dpr < rawDpr;
    const dpbW = this.devicePixelBitmapWidth;
    const dpbH = this.devicePixelBitmapHeight;
    let bitmapWidth: number;
    let bitmapHeight: number;
    if (
      !dprCapped &&
      dpbW !== null &&
      dpbH !== null &&
      dpbW > 0 &&
      dpbH > 0 &&
      Math.abs(dpbW - w * rawDpr) <= 2 &&
      Math.abs(dpbH - h * rawDpr) <= 2
    ) {
      bitmapWidth = dpbW;
      bitmapHeight = dpbH;
    } else {
      bitmapWidth = Math.round(w * dpr);
      bitmapHeight = Math.round(h * dpr);
    }
    return {
      w,
      h,
      dpr,
      cssWidth: w + "px",
      cssHeight: h + "px",
      bitmapWidth,
      bitmapHeight,
    };
  }

  private containerSizeWouldChange(target: {
    cssWidth: string;
    cssHeight: string;
    bitmapWidth: number;
    bitmapHeight: number;
  }): boolean {
    const box = canvasCssBox(this.gpuCanvas);
    return box.width !== target.cssWidth ||
      box.height !== target.cssHeight ||
      this.gpuCanvas.width !== target.bitmapWidth ||
      this.gpuCanvas.height !== target.bitmapHeight;
  }

  /** Apply a measured canvas size. Returns true only when a commit actually ran. */
  private applyContainerSize(): boolean {
    const target = this.measureContainerSize();
    if (!target) return false;
    if (this.containerSizeWouldChange(target)) {
      // Mark the transaction unfinished BEFORE the destructive bitmap/CSS mutation: if a
      // transform or onResize throws mid-commit, the physically cleared surfaces keep
      // their repayment intent instead of silently skipping restoration on an unchanged retry.
      this.unfinishedResize = { w: target.w, h: target.h, dpr: target.dpr };
      const { cssWidth, cssHeight, bitmapWidth, bitmapHeight } = target;
      for (const c of [this.gpuCanvas, this.annotationCanvas, this.interactionCanvas]) {
        const box = canvasCssBox(c);
        if (box.width !== cssWidth) box.width = cssWidth;
        if (box.height !== cssHeight) box.height = cssHeight;
        if (c.width !== bitmapWidth) c.width = bitmapWidth;
        if (c.height !== bitmapHeight) c.height = bitmapHeight;
      }
      this.gpuSurface.resize(bitmapWidth, bitmapHeight, target.dpr);
    } else if (this.unfinishedResize === null) {
      return false;
    }
    this.finishPendingResize();
    return true;
  }

  /**
   * Re-apply surface backing size and Canvas2D DPR transforms after contextrestored
   * without triggering layout/auto-fit callbacks when container bounds did not change.
   */
  private reapplySurfaceSizeAndDpr(): void {
    const target = this.measureContainerSize();
    if (!target) {
      const dpr = this.dpr();
      this.annotationCtx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.interactionCtx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
      return;
    }
    if (this.containerSizeWouldChange(target)) {
      this.applyContainerSize();
      return;
    }
    const { cssWidth, cssHeight, bitmapWidth, bitmapHeight, dpr } = target;
    for (const c of [this.gpuCanvas, this.annotationCanvas, this.interactionCanvas]) {
      const box = canvasCssBox(c);
      if (box.width !== cssWidth) box.width = cssWidth;
      if (box.height !== cssHeight) box.height = cssHeight;
      if (c.width !== bitmapWidth) c.width = bitmapWidth;
      if (c.height !== bitmapHeight) c.height = bitmapHeight;
    }
    this.gpuSurface.resize(bitmapWidth, bitmapHeight, dpr);
    this.annotationCtx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.interactionCtx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /**
   * Complete the resize transaction: DPR transforms, healthy onResize adaptation and the
   * full repaint debt owed by every physically cleared surface. No-op unless a commit left
   * `unfinishedResize` behind; only the next healthy owner frame runs this — the original
   * exception is neither swallowed nor retried here.
   */
  private finishPendingResize(): void {
    const pending = this.unfinishedResize;
    if (pending === null) return;
    this.annotationCtx2d.setTransform(pending.dpr, 0, 0, pending.dpr, 0, 0);
    this.interactionCtx2d.setTransform(pending.dpr, 0, 0, pending.dpr, 0, 0);
    this.onResizeCb?.(pending.w, pending.h, pending.dpr);
    this.dirtySurfaces = ChartSurfaceDirty.All;
    this.pendingChanges |= ChartChange.Layout;
    this.unfinishedResize = null;
  }

  /**
   * Resize notification path (RO / DPR / adoption): measure only, then coalesce a single
   * request. Unchanged measurements queue zero frames; the commit itself happens inside the
   * next owner-window RAF via `pendingContainerResize`, painted bitmaps stay retained until
   * that same frame repaints all dirty surfaces.
   */
  private requestContainerResize(): void {
    if (!this.active || !this.gpuValid) return;
    const target = this.measureContainerSize();
    if (!target || !this.containerSizeWouldChange(target)) return;
    this.pendingContainerResize = true;
    this.startRaf();
  }

  private bindContainerResizeObserver(): void {
    this.stopSizeWatch = this.surface.observeSize((box) => {
      this.devicePixelBitmapWidth = box?.width ?? null;
      this.devicePixelBitmapHeight = box?.height ?? null;
      if (!this.active) return;
      this.requestContainerResize();
    });
  }

  private setupResizeObserver(): void {
    this.bindContainerResizeObserver();
    this.lifecycle.add(() => this.stopSizeWatch?.());
  }

  updateContainer(container: HTMLElement | SurfaceContainer): void {
    const surface = surfaceContainer({ container });
    const realm = surface.realm;
    this.stopSizeWatch?.();
    this.devicePixelBitmapWidth = null;
    this.devicePixelBitmapHeight = null;
    // Whether this owner actually owed a frame (pending paint/capture/resize intent). The
    // swap re-homes that intent on the new owner as exactly one callback; an idle or
    // inactive session must not invent paint debt on adoption.
    const transferPendingWork = (this.rafId !== null || this.scheduledOnWindow !== null) && this.active && this.gpuValid;
    if (realm !== this.realm) {
      // Cancel a pending frame on its actual old scheduling window before the owner swap;
      // raf ids are realm-local, so a post-swap cancel could hit an unrelated new frame.
      this.cancelRaf();
    }
    this.surface = surface;
    this.realm = realm;
    this.disposeDprWatcher?.();
    this.disposeDprWatcher = null;
    this.bindContainerResizeObserver();
    this.setupDprWatcher();
    if (transferPendingWork) {
      // Re-home the interrupted frame on the new owner window: exactly one callback
      // carrying the same pending paint/capture/resize intent.
      this.startRaf();
    }
    this.requestContainerResize();
  }

  private setupDprWatcher(): void {
    this.disposeDprWatcher = this.realm.watchPixelRatio(() => {
      this.devicePixelBitmapWidth = null;
      this.devicePixelBitmapHeight = null;
      if (this.active) this.requestContainerResize();
    });
  }

  private setupContextLossHandling(): void {
    if (this.cleanupContextListeners) {
      this.cleanupContextListeners();
      this.cleanupContextListeners = null;
    }

    if (this.gpuSurface.kind === "webgpu") {
      const replaceWithCanvas2d = (primaryCanvas?: SurfaceCanvas): void => {
        const candidate = primaryCanvas ?? this.surface.createSceneCanvas();
        try {
          this.replaceSurface(new Canvas2dSurface(candidate));
          this.onBackendChangedCb?.("canvas2d");
        } catch (err) {
          try { candidate.width = 0; candidate.height = 0; } catch {}
          try { detachCanvas(candidate); } catch {}
          if (primaryCanvas) {
            replaceWithCanvas2d();
            return;
          }
          throw err;
        }
      };

      const unbind = this.gpuSurface.onLost((reason) => {
        if (reason === "device-lost") {
          recordGpuContextEvent("lost");
        }
        this.cancelRaf();
        this.pendingLiveUpdate = null;
        this.gpuValid = false;
        this.dirtySurfaces = ChartSurfaceDirty.None;
        this.pendingChanges = ChartChange.None;
        this.rejectPendingCapture("WebGPU device was lost during capture");
        this.onLostContextCb?.();

        recordGpuFallback("webgpu", "webgl2", reason);
        try {
          const fallbackCanvas = this.surface.createSceneCanvas();
          const fallbackGl = getChartWebGl2Context(fallbackCanvas, this.webglOptions);
          if (fallbackGl) {
            try {
              this.replaceSurface(new WebGl2Surface(fallbackCanvas, fallbackGl));
              this.onBackendChangedCb?.("webgl2");
              return;
            } catch {
              try { fallbackCanvas.width = 0; fallbackCanvas.height = 0; } catch {}
              try { detachCanvas(fallbackCanvas); } catch {}
              recordGpuFallback("webgl2", "canvas2d", "surface_init_failed");
              replaceWithCanvas2d();
              return;
            }
          }
          recordGpuFallback("webgl2", "canvas2d", "fallback_context_unavailable");
          replaceWithCanvas2d(fallbackCanvas);
        } catch (err) {
          console.error("[ChartSession] WebGPU fallback failed", err);
        }
      });

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        unbind();
      };
      this.cleanupContextListeners = cleanup;
      this.lifecycle.add(cleanup);
      return;
    }

    const canvas = this.gpuCanvas;
    if (!canvas.addEventListener) return;

    if (this.gpuSurface.kind === "canvas2d") {
      const onLost = (_e: Event): void => {
        recordCanvas2dContextEvent("scene", "lost");
        (this.gpuSurface as { markContextLost?: () => void }).markContextLost?.();
        this.cancelRaf();
        this.pendingLiveUpdate = null;
        this.gpuValid = false;
        this.dirtySurfaces = ChartSurfaceDirty.None;
        this.pendingChanges = ChartChange.None;
        this.rejectPendingCapture("Canvas2D context was lost during capture");
        this.onLostContextCb?.();
      };

      const onRestored = (): void => {
        const surface = this.gpuSurface as { restoreCanvas2dContext?: () => boolean };
        const restored = typeof surface.restoreCanvas2dContext === "function"
          ? surface.restoreCanvas2dContext()
          : Boolean(this.gpuCanvas.getContext?.("2d"));
        if (!restored) {
          incrementPerformanceCounter("chart.gpu.contextCreateFailed");
          return;
        }
        recordCanvas2dContextEvent("scene", "restored");
        this.gpuValid = true;
        this.reapplySurfaceSizeAndDpr();
        this.onRestoreCanvas2dContextCb?.();
        this.dirtySurfaces = ChartSurfaceDirty.All;
        this.pendingChanges = ChartChange.All;
        if (this.active) this.startRaf();
      };

      canvas.addEventListener("contextlost", onLost);
      canvas.addEventListener("contextrestored", onRestored);

      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        canvas.removeEventListener?.("contextlost", onLost);
        canvas.removeEventListener?.("contextrestored", onRestored);
      };
      this.cleanupContextListeners = cleanup;
      this.lifecycle.add(cleanup);
      return;
    }

    const onLost = (e: Event): void => {
      e.preventDefault();
      recordGpuContextEvent("lost");
      this.cancelRaf();
      this.pendingLiveUpdate = null;
      this.gpuValid = false;
      this.dirtySurfaces = ChartSurfaceDirty.None;
      this.pendingChanges = ChartChange.None;
      this.rejectPendingCapture("WebGL context was lost during capture");
      this.onLostContextCb?.();

      if (this.restoreTimeoutId) clearTimeout(this.restoreTimeoutId);
      this.restoreTimeoutId = setTimeout(() => {
        this.restoreTimeoutId = null;
        recordGpuFallback("webgl2", "canvas2d", "restore_timeout");
        const fallbackCanvas = this.surface.createSceneCanvas();
        const fallbackSurface = new Canvas2dSurface(fallbackCanvas);
        this.replaceSurface(fallbackSurface);
        this.onBackendChangedCb?.("canvas2d");
      }, CONTEXT_RESTORE_TIMEOUT_MS);
    };

    const onRestored = (): void => {
      if (this.restoreTimeoutId) {
        clearTimeout(this.restoreTimeoutId);
        this.restoreTimeoutId = null;
      }
      const freshGl = getChartWebGl2Context(this.gpuCanvas, this.webglOptions);
      if (!freshGl) {
        incrementPerformanceCounter("chart.gpu.contextCreateFailed");
        return;
      }
      incrementPerformanceCounter("chart.gpu.contextRestored");
      this.gl = freshGl;
      this.gpuSurface.updateGl?.(freshGl);
      this.onRestoreContextCb(freshGl);
      this.gpuValid = true;
      this.applyContainerSize();
      this.dirtySurfaces = ChartSurfaceDirty.All;
      this.pendingChanges = ChartChange.All;
      if (this.active) this.startRaf();
    };

    canvas.addEventListener("webglcontextlost", onLost);
    canvas.addEventListener("webglcontextrestored", onRestored);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (this.restoreTimeoutId) {
        clearTimeout(this.restoreTimeoutId);
        this.restoreTimeoutId = null;
      }
      canvas.removeEventListener?.("webglcontextlost", onLost);
      canvas.removeEventListener?.("webglcontextrestored", onRestored);
    };
    this.cleanupContextListeners = cleanup;
    this.lifecycle.add(cleanup);
  }

  private setupOverlayContextLossHandling(): void {
    const cleanups: Array<() => void> = [];

    const bindOverlaySurface = (
      surface: "annotation" | "interaction",
      canvas: SurfaceCanvas,
      setLostFlag: (lost: boolean) => void,
      onFreshContext: (ctx: CanvasRenderingContext2D) => void,
      onLostExtra?: () => void,
    ): void => {
      if (!canvas.addEventListener) return;
      const onLost = (_e: Event): void => {
        setLostFlag(true);
        recordCanvas2dContextEvent(surface, "lost");
        onLostExtra?.();
      };
      const onRestored = (): void => {
        const freshCtx = canvas.getContext?.("2d") as CanvasRenderingContext2D | null;
        if (!freshCtx || freshCtx.isContextLost?.() === true) {
          incrementPerformanceCounter("chart.gpu.contextCreateFailed");
          return;
        }
        setLostFlag(false);
        recordCanvas2dContextEvent(surface, "restored");
        onFreshContext(freshCtx);
        if (this.gpuValid) {
          this.reapplySurfaceSizeAndDpr();
        } else {
          const dpr = this.dpr();
          freshCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        }
        if (this.active && this.gpuValid) {
          this.dirtySurfaces = ChartSurfaceDirty.All;
          this.pendingChanges = ChartChange.All;
          this.startRaf();
        }
      };
      canvas.addEventListener("contextlost", onLost);
      canvas.addEventListener("contextrestored", onRestored);
      cleanups.push(() => {
        canvas.removeEventListener?.("contextlost", onLost);
        canvas.removeEventListener?.("contextrestored", onRestored);
      });
    };

    bindOverlaySurface(
      "annotation",
      this.annotationCanvas,
      (lost) => { this.annotationContextLost = lost; },
      (freshCtx) => {
        this.annotationCtx2d = freshCtx;
        this.onRestoreAnnotationContextCb?.(freshCtx);
      },
      () => { this.rejectPendingCapture("annotation Canvas2D context was lost during capture"); },
    );

    bindOverlaySurface(
      "interaction",
      this.interactionCanvas,
      (lost) => { this.interactionContextLost = lost; },
      (freshCtx) => {
        this.interactionCtx2d = freshCtx;
        this.onRestoreInteractionContextCb?.(freshCtx);
      },
    );

    if (cleanups.length > 0) {
      let cleaned = false;
      this.lifecycle.add(() => {
        if (cleaned) return;
        cleaned = true;
        for (const fn of cleanups) fn();
      });
    }
  }
}

