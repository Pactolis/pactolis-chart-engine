import type { View } from "../../core/engine/view.js";
import type { GpuNativeHeatmapResidentFrame, GpuSurface } from "../../core/gpu/gpuBackend.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import type { HeatmapGpuRenderer, HeatmapGpuCellFrame } from "./heatmap/gpu/heatmapGpuRenderer.js";
import type { OrderbookHeatmapOverlay } from "../orderbook/heatmapOverlay.js";
import { normalizeHeatmapStorage, type HeatmapStorageMode } from "../../core/gpu/gpuSettings.js";
import { recordGpuFeatureFallback, setGpuFeaturePath } from "../../core/gpu/gpuDiagnostics.js";
import { isSoftwareRendererName } from "../../core/gpu/selectBackend.js";
import { incrementPerformanceCounter } from "../../core/performanceTelemetry.js";
import { HEATMAP_TEXTURE_CHUNK_BARS, HEATMAP_TEXTURE_CHUNKS_PER_FRAME } from "./heatmap/gpu/heatmapTextureChunks.js";

const HEATMAP_GPU_FEATURE = "orderbook-heatmap";

export const HEATMAP_GPU_SLOW_FRAME_THRESHOLD_MS = 50;
export const HEATMAP_GPU_SLOW_FRAME_CONSECUTIVE_LIMIT = 5;
export const HEATMAP_GPU_COOLDOWN_FRAMES = 12;

let cachedCaveatProbeResult: boolean | null = null;

export function resetSoftwareRendererProbeCacheForTest(): void {
  cachedCaveatProbeResult = null;
}

function probeMajorPerformanceCaveat(): boolean {
  if (cachedCaveatProbeResult !== null) {
    return cachedCaveatProbeResult;
  }
  let canvas: HTMLCanvasElement | OffscreenCanvas | null = null;
  try {
    if (typeof document !== "undefined" && typeof document.createElement === "function") {
      canvas = document.createElement("canvas");
    } else if (typeof OffscreenCanvas === "function") {
      canvas = new OffscreenCanvas(1, 1);
    }
  } catch {
    canvas = null;
  }
  if (!canvas) {
    return false;
  }
  try {
    canvas.width = 1;
    canvas.height = 1;
    const strictGl = canvas.getContext("webgl2", { failIfMajorPerformanceCaveat: true }) as WebGL2RenderingContext | null;
    if (strictGl) {
      try {
        (strictGl.getExtension?.("WEBGL_lose_context") as { loseContext?: () => void } | null)?.loseContext?.();
      } catch {
        // ignore
      }
      cachedCaveatProbeResult = false;
      return false;
    }
    const plainGl = canvas.getContext("webgl2") as WebGL2RenderingContext | null;
    if (plainGl) {
      try {
        (plainGl.getExtension?.("WEBGL_lose_context") as { loseContext?: () => void } | null)?.loseContext?.();
      } catch {
        // ignore
      }
      cachedCaveatProbeResult = true;
      return true;
    }
    cachedCaveatProbeResult = false;
    return false;
  } catch {
    cachedCaveatProbeResult = false;
    return false;
  } finally {
    try {
      canvas.width = 0;
      canvas.height = 0;
    } catch {
      // ignore
    }
  }
}

function detectWebGl2SoftwareRenderer(
  gl: WebGL2RenderingContext | null,
): { isSoftware: boolean; renderer: string | null } {
  if (!gl) {
    return { isSoftware: false, renderer: null };
  }
  let renderer: string | null = null;
  let unmaskedFound = false;
  try {
    const debugInfo = gl.getExtension?.("WEBGL_debug_renderer_info") as { UNMASKED_RENDERER_WEBGL?: number } | null;
    if (debugInfo && typeof debugInfo.UNMASKED_RENDERER_WEBGL === "number") {
      const unmasked = gl.getParameter?.(debugInfo.UNMASKED_RENDERER_WEBGL);
      if (typeof unmasked === "string" && unmasked.trim().length > 0) {
        renderer = unmasked.trim();
        unmaskedFound = true;
      }
    }
    if (!renderer) {
      const masked = gl.getParameter?.(0x1f01);
      if (typeof masked === "string" && masked.trim().length > 0) {
        renderer = masked.trim();
      }
    }
  } catch {
    // ignore WebGL parameter probe errors on mock/lost contexts
  }

  if (renderer && isSoftwareRendererName(renderer)) {
    return { isSoftware: true, renderer };
  }

  const isMaskedOrEmpty = !unmaskedFound && (!renderer || /^(webkit webgl|mozilla|webgl|angle)$/i.test(renderer));
  if (isMaskedOrEmpty && probeMajorPerformanceCaveat()) {
    return { isSoftware: true, renderer };
  }

  return { isSoftware: false, renderer };
}

export interface HeatmapGpuRenderFrame {
  dataKey: string;
  threshold: number;
  floor?: number;
  ceiling: number;
  opacity?: number;
  colWidth: number;
  offsetX: number;
  areaLeft: number;
  areaTop: number;
  areaWidth: number;
  areaHeight: number;
  priceTop: number;
  pricePerPx: number;
  priceScaleMode: string;
  seriesRef: FootprintSeries;
  seriesStructureRevision: number;
  seriesLength: number;
  rangeFrom: number;
  rangeTo: number;
}

export interface ChartHeatmapGpuCoordinatorHost {
  readonly backendKind?: string;
  readonly orderbookHeatmap: OrderbookHeatmapOverlay | null;
  readonly renderCoordinator?: { getAnnotationLayerOrder(): readonly string[] };
  readonly renderer: { visibleRange(view: View, seriesLength: number): [number, number] };
  invalidateSession(): void;
  /** This frame is read back for an export, so it must be complete. */
  isCapturePending?(): boolean;
}

/**
 * Coordinates GPU-accelerated orderbook heatmap texture lifecycle, preparation, rendering,
 * budget latching, and annotation suppression.
 */
export class ChartHeatmapGpuCoordinator {
  private _heatmapTexturePrototypeEnabled = false;
  private explicitOverride = false;
  private heatmapTexturePrototypeLastEnabled: boolean | null = null;
  private heatmapGpuRenderer: HeatmapGpuRenderer | null = null;
  private heatmapGpuRendererCtor: (new () => HeatmapGpuRenderer) | null = null;
  private heatmapGpuRendererPromise: Promise<typeof import("./heatmap/gpu/heatmapGpuRenderer.js")> | null = null;
  private heatmapGpuRendererGl: WebGL2RenderingContext | null = null;
  private cachedGlRendererName: string | null = null;
  private cachedGlIsSoftware = false;
  private surface: GpuSurface | null = null;
  private unbindSurfaceHeatmapReady: (() => void) | null = null;
  private heatmapGpuFailureLatched = false;
  private heatmapGpuUnsupportedEpisode = false;
  private heatmapGpuSoftwareEpisode = false;
  private renderedGpuHeatmapThisFrame = false;
  /** More chunks follow in the next frames; such a frame says nothing about the steady cost. */
  private buildingTextureChunks = false;
  private consecutiveSlowGpuFrames = 0;
  private cooldownFramesRemaining = 0;
  private pendingCooldownRecovery = false;
  private fallbackRecoveries = 0;
  private currentFrameLayerSubmitMs = 0;
  private lastLayerSubmitMs = 0;
  /** Cells in the last prepared cell list; null when the frame used another path. */
  private lastPreparedCells: number | null = null;
  private lastFallbackReason: string | null = null;
  private lastHeatmapPath = "cpu";
  private heatmapGpuFrame: HeatmapGpuRenderFrame | null = null;
  private heatmapGpuLease: { release(): void } | null = null;
  private pendingResidentFrame: GpuNativeHeatmapResidentFrame | null = null;
  /** WebGL2 data-texture scene for the frame being drawn (CE #542). */
  private pendingTextureFrame: GpuNativeHeatmapResidentFrame | null = null;
  /**
   * Data the texture scene cannot hold; it uses the run path until it changes.
   * `chunks` is set when only the texture budget refused it: a view that no
   * longer needs all of those chunks tries the texture scene again.
   */
  private textureSceneBlocked: { key: string; chunks: readonly [number, number] | null } | null = null;
  private webGl2TextureSceneDisabledForTest = false;
  /** Host storage choice for WebGL2 (CE #566): `"runs"` keeps the run path. */
  private heatmapStorage: HeatmapStorageMode = "auto";
  /** Which WebGL2 storage drew the last frame: per-chunk data textures or the run path. */
  private lastWebGl2Storage: "texture" | "runs" | null = null;
  private cachedPrepareKey: string | null = null;
  private cachedPrepareFrame: HeatmapGpuCellFrame | null = null;
  private cachedPrepareLease: { release(): void } | null = null;
  private cachedPrepareHandle: { release(): void } | undefined = undefined;
  private cachedPrepareEpoch = 0;

  constructor(private readonly host: ChartHeatmapGpuCoordinatorHost) {}

  get heatmapTexturePrototypeEnabled(): boolean {
    return this._heatmapTexturePrototypeEnabled;
  }

  set heatmapTexturePrototypeEnabled(enabled: boolean) {
    this.setResidentHeatmapEnabled(enabled, enabled);
  }

  isHeatmapTexturePrototypeEnabled(): boolean {
    return this._heatmapTexturePrototypeEnabled;
  }

  setHeatmapTexturePrototypeEnabled(enabled: boolean): void {
    this.heatmapTexturePrototypeEnabled = enabled;
  }

  public isHeatmapGpuSupported(): boolean {
    return !this.heatmapGpuFailureLatched && this.supportsHeatmapGpu();
  }

  /** Whether this chart shows the heatmap, whichever path draws it. */
  private isLayerActive(): boolean {
    const overlay = this.host.orderbookHeatmap;
    if (!overlay) return false;
    if (!(this.host.renderCoordinator?.getAnnotationLayerOrder() ?? []).includes(HEATMAP_GPU_FEATURE)) return false;
    return typeof overlay.isCurrentlyActive !== "function" || overlay.isCurrentlyActive();
  }

  private supportsHeatmapGpu(view?: View): boolean {
    const layerActive = this.isLayerActive();
    const supported = this.resolveHeatmapGpuSupport(layerActive, view);
    // Without the layer there is nothing to draw, so no path and no fallback to report.
    if (!layerActive) {
      setGpuFeaturePath(HEATMAP_GPU_FEATURE, undefined);
      setGpuFeaturePath("heatmap", "off");
    }
    return supported;
  }

  private resolveHeatmapGpuSupport(layerActive: boolean, view?: View): boolean {
    if (!this.heatmapTexturePrototypeEnabled) {
      setGpuFeaturePath(HEATMAP_GPU_FEATURE, undefined);
      setGpuFeaturePath("heatmap", "cpu-raster");
      return false;
    }
    const backend = this.host.backendKind ?? "webgl2";
    if (backend === "webgpu") {
      if (!this.surface?.supportsNativeHeatmap?.()) {
        if (this.surface?.hasPermanentNativeHeatmapFailure?.()) {
          if (view) this.latchWebGpuHeatmapFailure(this.usesWebGpuResidentHeatmap(view));
          return false;
        }
        setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
        setGpuFeaturePath("heatmap", "cpu");
        this.lastHeatmapPath = "cpu";
        this.lastFallbackReason = "backend_unsupported";
        if (layerActive && !this.heatmapGpuUnsupportedEpisode) {
          recordGpuFeatureFallback(HEATMAP_GPU_FEATURE, "backend_unsupported");
          this.heatmapGpuUnsupportedEpisode = true;
        }
        return false;
      }
      this.heatmapGpuUnsupportedEpisode = false;
      if (!this.heatmapGpuFrame) {
        setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
        setGpuFeaturePath("heatmap", "cpu");
      }
      return true;
    }
    if (backend !== "webgl2") {
      setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
      setGpuFeaturePath("heatmap", "cpu");
      this.lastHeatmapPath = "cpu";
      this.lastFallbackReason = "backend_unsupported";
      if (layerActive && !this.heatmapGpuUnsupportedEpisode) {
        recordGpuFeatureFallback(HEATMAP_GPU_FEATURE, "backend_unsupported");
        this.heatmapGpuUnsupportedEpisode = true;
      }
      return false;
    }
    this.heatmapGpuUnsupportedEpisode = false;
    if (!this.explicitOverride && this.cachedGlIsSoftware) {
      this.lastHeatmapPath = "cpu-raster";
      this.lastFallbackReason = "software_renderer";
      setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu-raster");
      setGpuFeaturePath("heatmap", "cpu-raster");
      if (layerActive && !this.heatmapGpuSoftwareEpisode) {
        recordGpuFeatureFallback(HEATMAP_GPU_FEATURE, "software_renderer");
        this.heatmapGpuSoftwareEpisode = true;
      }
      return false;
    }
    if (this.cooldownFramesRemaining > 0) {
      this.lastHeatmapPath = "cpu-raster";
      this.lastFallbackReason = "layer_slow_budget_cooldown";
      setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu-raster");
      setGpuFeaturePath("heatmap", "cpu-raster");
      return false;
    }
    if (!this.heatmapGpuFrame) {
      setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
      setGpuFeaturePath("heatmap", "cpu");
    }
    return true;
  }

  private usesWebGpuResidentHeatmap(view: View): boolean {
    return !view.isLogScale?.()
      && typeof this.surface?.renderNativeResidentHeatmap === "function"
      && typeof this.host.orderbookHeatmap?.prepareResidentGpuScene === "function";
  }

  /**
   * The WebGL2 data-texture scene (CE #542) draws a linear price axis whose x
   * is `area.left + offsetX + index * colWidth`. The log axis, a view with its
   * own x or y mapping and a column width the texture path cannot cover keep
   * the run path.
   */
  /**
   * Test-only seam: keep WebGL2 on the run path (the log-axis and fallback
   * storage), so tests of that path keep running on a linear axis.
   */
  setWebGl2TextureSceneDisabledForTest(disabled: boolean): void {
    this.webGl2TextureSceneDisabledForTest = disabled;
  }

  /**
   * Host runtime setting (CE #566). `"auto"` keeps today's behaviour: a
   * linear axis draws from per-chunk data textures. `"runs"` turns that path
   * off, so every WebGL2 frame uses the run path, and frees the chunk
   * textures at once. The Canvas2D cell raster does not depend on this.
   */
  setHeatmapStorage(mode: HeatmapStorageMode): void {
    const next = normalizeHeatmapStorage(mode);
    if (next === this.heatmapStorage) return;
    this.heatmapStorage = next;
    this.pendingTextureFrame = null;
    this.textureSceneBlocked = null;
    if (next === "runs") this.heatmapGpuRenderer?.releaseTextureScene?.();
    this.host.invalidateSession();
  }

  getHeatmapStorage(): HeatmapStorageMode {
    return this.heatmapStorage;
  }

  private usesWebGl2TextureScene(view: View): boolean {
    if (this.webGl2TextureSceneDisabledForTest) return false;
    if (this.heatmapStorage === "runs") return false;
    const renderer = this.heatmapGpuRenderer;
    if (!renderer || typeof renderer.supportsTextureScene !== "function") return false;
    if (typeof this.host.orderbookHeatmap?.prepareHeatmapTextureScene !== "function") return false;
    if (typeof view.isLogScale === "function" && view.isLogScale()) return false;
    if (Object.hasOwn(view, "yOfPrice") || Object.hasOwn(view, "priceOfY")) return false;
    if (!Number.isFinite(view.priceTop) || !(view.pricePerPx > 0)) return false;
    if (typeof view.xOfIndex !== "function" || !(view.colWidth > 0)) return false;
    const x0 = view.area.left + view.offsetX;
    const x100 = x0 + 100 * view.colWidth;
    const tolerance = 1e-6 * Math.max(1, Math.abs(x0), Math.abs(x100));
    if (Math.abs(view.xOfIndex(0) - x0) > tolerance || Math.abs(view.xOfIndex(100) - x100) > tolerance) return false;
    const pixelRatio = view.pixelRatio !== null && view.pixelRatio > 0
      ? view.pixelRatio
      : (typeof globalThis.devicePixelRatio === "number" && globalThis.devicePixelRatio > 0 ? globalThis.devicePixelRatio : 1);
    return renderer.supportsTextureScene(view.colWidth, pixelRatio);
  }

  private isTextureSceneBlocked(frame: GpuNativeHeatmapResidentFrame): boolean {
    const blocked = this.textureSceneBlocked;
    if (!blocked || blocked.key !== textureSceneKey(frame)) return false;
    if (!blocked.chunks) return true;
    const [first, last] = this.visibleTextureChunks(frame);
    return first <= blocked.chunks[0] && last >= blocked.chunks[1];
  }

  private latchWebGpuHeatmapFailure(resident: boolean): void {
    if (this.heatmapGpuFailureLatched) return;
    this.disposeHeatmapGpuRenderer();
    this.heatmapGpuFailureLatched = true;
    this.lastFallbackReason = resident ? "webgpu-resident-permanent" : "webgpu-immediate-permanent";
    this.lastHeatmapPath = "cpu";
    setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
    setGpuFeaturePath("heatmap", "cpu");
    incrementPerformanceCounter("chart.gpu.heatmap.fallback.permanent");
  }

  setResidentHeatmapEnabled(enabled: boolean, explicitOverride = false): void {
    this.explicitOverride = enabled && explicitOverride;
    this._heatmapTexturePrototypeEnabled = enabled;
    if (enabled) {
      this.ensureHeatmapGpuRendererLoaded();
    } else {
      this.heatmapGpuFrame = null;
      this.pendingResidentFrame = null;
      this.pendingTextureFrame = null;
      this.releaseHeatmapGpuLease();
      this.clearPreparedCache();
      this.surface?.disposeNativeHeatmap?.();
      this.supportsHeatmapGpu();
    }
    this.host.invalidateSession();
  }

  setGl(gl: WebGL2RenderingContext | null): void {
    const glChanged = this.heatmapGpuRendererGl !== gl;
    const existingRenderer = this.heatmapGpuRenderer;
    const boundGl = typeof existingRenderer?.getGl === "function" ? existingRenderer.getGl() : null;
    const rendererBoundToDifferentGl = existingRenderer !== null && boundGl !== null && boundGl !== gl;
    if (rendererBoundToDifferentGl) {
      this.disposeHeatmapGpuRenderer();
    }
    if (glChanged) {
      this.heatmapGpuFrame = null;
      this.pendingResidentFrame = null;
      this.pendingTextureFrame = null;
      this.textureSceneBlocked = null;
      this.releaseHeatmapGpuLease();
      this.clearPreparedCache();
      setGpuFeaturePath(HEATMAP_GPU_FEATURE, undefined);
      setGpuFeaturePath("heatmap", undefined);
      this.heatmapGpuSoftwareEpisode = false;
    }
    this.heatmapGpuRendererGl = gl;
    if (!gl) {
      this.cachedGlIsSoftware = false;
      this.cachedGlRendererName = null;
    } else if (glChanged || (this.cachedGlRendererName === null && !this.cachedGlIsSoftware)) {
      const detection = detectWebGl2SoftwareRenderer(gl);
      this.cachedGlIsSoftware = detection.isSoftware;
      this.cachedGlRendererName = detection.renderer;
    }
    if (gl) {
      if (
        rendererBoundToDifferentGl
        && !this.heatmapGpuRenderer
        && this.heatmapTexturePrototypeEnabled
        && this.heatmapGpuRendererCtor
        && this.supportsHeatmapGpu()
      ) {
        this.heatmapGpuRenderer = new this.heatmapGpuRendererCtor();
        this.host.invalidateSession();
      } else {
        this.ensureHeatmapGpuRendererLoaded();
      }
    }
  }

  setSurface(surface: GpuSurface | null): void {
    if (this.surface !== surface) {
      this.unbindSurfaceHeatmapReady?.();
      this.unbindSurfaceHeatmapReady = null;
      this.heatmapGpuFrame = null;
      this.pendingResidentFrame = null;
      this.pendingTextureFrame = null;
      this.releaseHeatmapGpuLease();
      this.clearPreparedCache();
      this.surface?.disposeNativeHeatmap?.();
      this.heatmapGpuFailureLatched = false;
      this.lastFallbackReason = null;
      this.heatmapGpuUnsupportedEpisode = false;
      setGpuFeaturePath(HEATMAP_GPU_FEATURE, undefined);
      setGpuFeaturePath("heatmap", undefined);
    }
    this.surface = surface;
    if (surface) {
      if (this.surface === surface && !this.unbindSurfaceHeatmapReady && typeof surface.onHeatmapReady === "function") {
        this.unbindSurfaceHeatmapReady = surface.onHeatmapReady(() => {
          if (this.heatmapTexturePrototypeEnabled && !this.heatmapGpuFailureLatched) {
            this.host.invalidateSession();
          }
        });
      }
      this.ensureHeatmapGpuRendererLoaded();
    }
  }

  resetFailureLatch(): void {
    this.heatmapGpuFailureLatched = false;
    this.cooldownFramesRemaining = 0;
    this.pendingCooldownRecovery = false;
    this.consecutiveSlowGpuFrames = 0;
    this.lastFallbackReason = null;
  }

  getDiagnostics(): {
    enabled: boolean;
    backend: string;
    requestedBackend: string;
    effectiveBackend: string;
    heatmapPath: string;
    failureLatched: boolean;
    fallbackReason: string | null;
    fallbackActive: boolean;
    fallbackRecoveries: number;
    lastLayerSubmitMs: number;
    /** Cells in the last prepared cell list; null when the last frame prepared none (off, or a path without a list). */
    lastPreparedCells: number | null;
    renderer: string | null;
    /** WebGL2 heatmap uploads since the renderer was built; null where they are not counted (no WebGL2 renderer). */
    gpuUploadCalls: number | null;
    gpuTexSubImageCalls: number | null;
    gpuBufferSubDataCalls: number | null;
    gpuUploadedBytes: number | null;
    webgl2Storage: "texture" | "runs" | null;
    heatmapStorage: HeatmapStorageMode;
  } {
    const backend = this.host.backendKind ?? "webgl2";
    // Resolved on read: a chart without the layer is "off" even if its last frame drew one.
    const layerActive = this.isLayerActive();
    const usesGpuPath = layerActive && this._heatmapTexturePrototypeEnabled;
    const heatmapPath = usesGpuPath ? this.lastHeatmapPath : layerActive ? "cpu-raster" : "off";
    const fallbackReason = usesGpuPath ? this.lastFallbackReason : null;
    const effectiveBackend = heatmapPath === "webgl2" || heatmapPath === "off"
      ? heatmapPath
      : heatmapPath.startsWith("webgpu")
        ? "webgpu"
        : "cpu";
    const uploadStats =
      backend === "webgl2" && typeof this.heatmapGpuRenderer?.getUploadStats === "function"
        ? this.heatmapGpuRenderer.getUploadStats()
        : undefined;
    return {
      enabled: this._heatmapTexturePrototypeEnabled,
      backend,
      requestedBackend: backend,
      effectiveBackend,
      heatmapPath,
      failureLatched: this.heatmapGpuFailureLatched,
      fallbackReason,
      fallbackActive: fallbackReason !== null || (usesGpuPath && this.cooldownFramesRemaining > 0),
      fallbackRecoveries: this.fallbackRecoveries,
      lastLayerSubmitMs: this.lastLayerSubmitMs,
      lastPreparedCells: usesGpuPath ? this.lastPreparedCells : null,
      renderer: this.cachedGlRendererName,
      gpuUploadCalls: uploadStats?.uploadCalls ?? null,
      gpuTexSubImageCalls: uploadStats?.texSubImageCalls ?? null,
      gpuBufferSubDataCalls: uploadStats?.bufferSubDataCalls ?? null,
      gpuUploadedBytes: uploadStats?.uploadedBytes ?? null,
      webgl2Storage: heatmapPath === "webgl2" ? this.lastWebGl2Storage : null,
      heatmapStorage: this.heatmapStorage,
    };
  }

  /**
   * Bytes reserved against the heatmap GPU budget by this chart: the WebGL2 texture renderer's
   * ledger plus the native WebGPU heatmap ledger of the current surface. Read only on request.
   */
  getGpuReservedBytes(): number {
    const webgl = typeof this.heatmapGpuRenderer?.getReservedBytes === "function"
      ? this.heatmapGpuRenderer.getReservedBytes()
      : 0;
    const native = this.surface?.getNativeHeatmapReservedBytes?.() ?? 0;
    return Math.max(0, webgl) + Math.max(0, native);
  }

  getFrame(): HeatmapGpuRenderFrame | null {
    return this.heatmapGpuFrame;
  }

  getLease(): { release(): void } | null {
    return this.heatmapGpuLease ?? this.cachedPrepareLease;
  }

  whenHeatmapGpuRendererReady(): Promise<void> {
    if ((this.host.backendKind ?? "webgl2") === "webgpu") {
      if (typeof this.surface?.prewarmAsync === "function") {
        return this.surface.prewarmAsync({ includeHeatmap: true }).then(() => undefined);
      }
      return Promise.resolve();
    }
    return this.loadHeatmapGpuRenderer().then(() => undefined);
  }

  private ensureHeatmapGpuRendererLoaded(): void {
    if (!this.heatmapTexturePrototypeEnabled || this.heatmapGpuFailureLatched) {
      return;
    }
    if ((this.host.backendKind ?? "webgl2") === "webgpu") {
      if (!this.supportsHeatmapGpu()) return;
      const prewarm = this.surface?.prewarmAsync?.({ includeHeatmap: true });
      if (prewarm) {
        void prewarm.then(() => {
          if (this.heatmapTexturePrototypeEnabled && !this.heatmapGpuFailureLatched) {
            this.host.invalidateSession();
          }
        });
      }
      return;
    }
    if (
      !this.heatmapGpuRenderer
      && this.supportsHeatmapGpu()
    ) {
      void this.loadHeatmapGpuRenderer();
    }
  }

  private loadHeatmapGpuRenderer(): Promise<typeof import("./heatmap/gpu/heatmapGpuRenderer.js")> {
    if (!this.heatmapGpuRendererPromise) {
      this.heatmapGpuRendererPromise = import("./heatmap/gpu/heatmapGpuRenderer.js").then((module) => {
        this.heatmapGpuRendererCtor = module.HeatmapGpuRenderer;
        if (this.heatmapTexturePrototypeEnabled) {
          this.heatmapGpuRenderer ??= new module.HeatmapGpuRenderer();
          this.host.invalidateSession();
        }
        return module;
      }).finally(() => {
        this.heatmapGpuRendererPromise = null;
      });
    }
    return this.heatmapGpuRendererPromise;
  }

  beginFrameAttempt(): void {
    this.renderedGpuHeatmapThisFrame = false;
    this.buildingTextureChunks = false;
    this.currentFrameLayerSubmitMs = 0;
    this.heatmapGpuFrame = null;
    this.pendingResidentFrame = null;
    this.pendingTextureFrame = null;
    this.releaseHeatmapGpuLease();
    this.trackHeatmapPrototypeOptIn();
  }

  trackHeatmapPrototypeOptIn(): void {
    if (this.heatmapTexturePrototypeLastEnabled !== this.heatmapTexturePrototypeEnabled) {
      this.heatmapTexturePrototypeLastEnabled = this.heatmapTexturePrototypeEnabled;
      this.heatmapGpuFailureLatched = false;
    }
  }

  prepareHeatmapGpuCells(v: View, s: FootprintSeries): HeatmapGpuCellFrame | null {
    const backend = this.host.backendKind ?? "webgl2";
    const isWebGpu = backend === "webgpu";
    this.pendingResidentFrame = null;
    this.pendingTextureFrame = null;
    this.lastPreparedCells = null;
    if (!this.supportsHeatmapGpu(v) || this.heatmapGpuFailureLatched) {
      this.clearPreparedCache();
      return null;
    }
    // Every frame reports its own path and reason; the last frame's must not outlive its cause.
    this.lastHeatmapPath = "cpu";
    this.lastFallbackReason = null;
    if (!isWebGpu && !this.heatmapGpuRenderer) {
      this.ensureHeatmapGpuRendererLoaded();
      this.clearPreparedCache();
      this.lastFallbackReason = "renderer_loading";
      this.lastHeatmapPath = "cpu";
      setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
      setGpuFeaturePath("heatmap", "cpu");
      incrementPerformanceCounter("chart.gpu.heatmap.skip.rendererLoading");
      return null;
    }
    if (isWebGpu && typeof this.surface?.reserveNativeHeatmapPayload !== "function") {
      this.clearPreparedCache();
      this.lastFallbackReason = "backend_unsupported";
      return null;
    }
    if (!this.host.orderbookHeatmap) {
      this.clearPreparedCache();
      return null;
    }
    if (!(this.host.renderCoordinator?.getAnnotationLayerOrder() ?? []).includes("orderbook-heatmap")) {
      this.clearPreparedCache();
      return null;
    }
    if (v.area.width <= 1 || v.area.height <= 1 || s.length === 0) {
      this.clearPreparedCache();
      return null;
    }

    const overlay = this.host.orderbookHeatmap;
    const range = this.host.renderer.visibleRange(v, s.length);
    const isLogScale = typeof (v as { isLogScale?: () => boolean }).isLogScale === "function"
      && (v as { isLogScale: () => boolean }).isLogScale();
    if (isWebGpu && this.usesWebGpuResidentHeatmap(v)) {
      this.clearPreparedCache();
      this.pendingResidentFrame = overlay.prepareResidentGpuScene(v, s, range);
      return null;
    }
    if (!isWebGpu && this.usesWebGl2TextureScene(v)) {
      const prepareStartedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
      const sceneFrame = overlay.prepareHeatmapTextureScene(v, s, range);
      const prepareEndedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
      this.currentFrameLayerSubmitMs += Math.max(0, prepareEndedAt - prepareStartedAt);
      if (sceneFrame === null) {
        this.clearPreparedCache();
        return null;
      }
      // Data the texture path could not hold (cells off the bucket grid, too
      // many rows, over the texture budget) uses the run path until it changes.
      if (!this.isTextureSceneBlocked(sceneFrame)) {
        this.clearPreparedCache();
        this.pendingTextureFrame = sceneFrame;
        return null;
      }
    }
    const hasCacheKeyFn = typeof overlay.getPrepareCacheKey === "function";
    // WebGL2 shifts/scales a cached frame in the shader, so it may reuse a
    // wider motion-window prepare across pan frames; WebGPU keys on offsetX.
    const motionReuse = !isWebGpu;
    // Below 1 px the cells are reduced to the largest value per pixel column on
    // the CPU, on WebGPU's log axis too (CE #750).
    const runPixelRatio = !isWebGpu || v.colWidth < 1
      ? (v.pixelRatio && v.pixelRatio > 0 ? v.pixelRatio : globalThis.devicePixelRatio || 1)
      : undefined;
    const rawCacheKey = hasCacheKeyFn ? overlay.getPrepareCacheKey(v, s, range, false, motionReuse) : null;
    if (hasCacheKeyFn && rawCacheKey === null) {
      this.clearPreparedCache();
      return null;
    }
    const cacheKey = rawCacheKey === null
      ? null
      : (isWebGpu ? `${rawCacheKey}|offsetX:${v.offsetX}|dpr:${runPixelRatio}` : `${rawCacheKey}|dpr:${runPixelRatio}`);

    const prepareStartedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    try {
      const anchor = this.cachedPrepareFrame;
      // Snapped rows need a fresh reduction after vertical pan or zoom.
      const canReuseRows = !anchor?.pixelAlignedRows
        || (anchor.anchorPriceTop === v.priceTop && anchor.anchorPricePerPx === v.pricePerPx);
      // Snapped columns stay exact when shifted by whole device pixels. While the
      // motion window is up any shift may reuse them; the still frame is prepared again.
      const columnShift = anchor?.pixelAlignedColumns && !cacheKey?.startsWith("motion|")
        ? (v.offsetX - (anchor.anchorOffsetX ?? v.offsetX)) * (runPixelRatio ?? 1)
        : 0;
      const canReuseColumns = Math.abs(columnShift - Math.round(columnShift)) < 1e-6;
      if (cacheKey !== null && cacheKey === this.cachedPrepareKey && anchor && canReuseRows && canReuseColumns) {
        incrementPerformanceCounter("chart.gpu.heatmap.prepare.hit");
        const cached = anchor;
        this.lastPreparedCells = (cached as { cellCount?: number }).cellCount ?? cached.main?.length ?? 0;
        let panScaleX = 1;
        let panOffsetX = 0;
        if (!isWebGpu && cached.anchorOffsetX !== undefined) {
          if (
            motionReuse
            && !isLogScale
            && cached.anchorColWidth !== undefined
            && cached.anchorColWidth >= 1
            && v.colWidth >= 1
            && cached.anchorColWidth !== v.colWidth
          ) {
            panScaleX = v.colWidth / cached.anchorColWidth;
            panOffsetX = v.area.left * (1 - panScaleX) + v.offsetX - cached.anchorOffsetX * panScaleX;
          } else {
            panOffsetX = v.offsetX - cached.anchorOffsetX;
          }
        }
        // y' = areaTop + (y - areaTop) * k0 / k1 + (priceTop1 - priceTop0) / k1 on a linear axis.
        let panScaleY = 1;
        let panOffsetY = 0;
        if (
          motionReuse
          && !isLogScale
          && cached.anchorPricePerPx !== undefined
          && cached.anchorPriceTop !== undefined
          && v.pricePerPx > 0
          && (cached.anchorPricePerPx !== v.pricePerPx || cached.anchorPriceTop !== v.priceTop)
        ) {
          panScaleY = cached.anchorPricePerPx / v.pricePerPx;
          panOffsetY = v.area.top * (1 - panScaleY) + (v.priceTop - cached.anchorPriceTop) / v.pricePerPx;
        }
        return {
          ...cached,
          panScaleX,
          panOffsetX,
          panScaleY,
          panOffsetY,
          ...(typeof (overlay as { getActivePaletteSpec?: () => unknown }).getActivePaletteSpec === "function"
            ? { palette: (overlay as { getActivePaletteSpec: () => HeatmapGpuCellFrame["palette"] }).getActivePaletteSpec() }
            : typeof (overlay as { getActivePalette?: () => unknown }).getActivePalette === "function"
            ? { palette: (overlay as { getActivePalette: () => HeatmapGpuCellFrame["palette"] }).getActivePalette() }
            : {}),
          ...(typeof (overlay as { getActiveOpacity?: () => unknown }).getActiveOpacity === "function"
            ? { opacity: (overlay as { getActiveOpacity: () => number }).getActiveOpacity() }
            : {}),
          preparedLease: this.cachedPrepareHandle,
        };
      }

      incrementPerformanceCounter("chart.gpu.heatmap.prepare.miss");
      this.clearPreparedCache();
      const reserve = isWebGpu
        ? (logicalBytes: number) => this.surface!.reserveNativeHeatmapPayload!(logicalBytes)
        : (logicalBytes: number) => this.heatmapGpuRenderer!.reservePreparedPayload(logicalBytes);
      const prepared = overlay.prepareGpuCells(
        v,
        s,
        range,
        reserve,
        motionReuse,
        runPixelRatio,
      );
      this.lastPreparedCells = (prepared as { cellCount?: number } | null)?.cellCount ?? prepared?.main?.length ?? 0;
      if (!prepared) {
        const rejectReason = (overlay as { getLastGpuPrepareRejectReason?: () => string | null }).getLastGpuPrepareRejectReason?.() ?? null;
        if (rejectReason) {
          this.lastFallbackReason = rejectReason;
          this.lastHeatmapPath = "cpu";
          setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
          setGpuFeaturePath("heatmap", "cpu");
          incrementPerformanceCounter(
            rejectReason === "cell-cap"
              ? "chart.gpu.heatmap.skip.cellCap"
              : "chart.gpu.heatmap.skip.budgetExceeded",
          );
        }
        return null;
      }
      if (cacheKey === null) return prepared;

      const realLease = prepared.preparedLease ?? null;
      let handle: { release(): void } | undefined;
      if (realLease) {
        const epoch = ++this.cachedPrepareEpoch;
        handle = {
          release: () => {
            if (this.cachedPrepareEpoch === epoch) {
              this.clearPreparedCache();
            }
          },
        };
      }
      this.cachedPrepareKey = cacheKey;
      this.cachedPrepareFrame = prepared;
      this.cachedPrepareLease = realLease;
      this.cachedPrepareHandle = handle;
      return {
        ...prepared,
        preparedLease: handle,
      };
    } finally {
      const prepareEndedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
      this.currentFrameLayerSubmitMs += Math.max(0, prepareEndedAt - prepareStartedAt);
    }
  }

  renderHeatmapGpuCells(frame: HeatmapGpuCellFrame | null, v: View, s: FootprintSeries): void {
    const residentFrame = this.pendingResidentFrame;
    this.pendingResidentFrame = null;
    const textureFrame = this.pendingTextureFrame;
    this.pendingTextureFrame = null;
    if (!this.supportsHeatmapGpu(v)) {
      frame?.preparedLease?.release();
      return;
    }
    if (!residentFrame && !textureFrame && !frame) return;
    const backend = this.host.backendKind ?? "webgl2";
    const isWebGpu = backend === "webgpu";
    const plot = {
      left: v.area.left,
      top: v.area.top,
      width: v.area.width,
      height: v.area.height,
      ...(v.pixelRatio !== null && v.pixelRatio > 0 ? { pixelRatio: v.pixelRatio } : {}),
    };

    const renderStartedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    try {
      if (isWebGpu && residentFrame) {
        frame?.preparedLease?.release();
        const surface = this.surface;
        if (!surface || typeof surface.renderNativeResidentHeatmap !== "function") {
          this.disposeHeatmapGpuRenderer();
          this.heatmapGpuFailureLatched = true;
          this.lastFallbackReason = "webgpu-surface-missing";
          this.lastHeatmapPath = "cpu";
          setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
          setGpuFeaturePath("heatmap", "cpu");
          return;
        }
        let ok = false;
        try {
          ok = surface.renderNativeResidentHeatmap(residentFrame, plot);
        } catch (error) {
          if (error instanceof Error && error.message === "Heatmap GPU prototype budget exceeded") {
            this.lastFallbackReason = "budget-exceeded";
            this.lastHeatmapPath = "cpu";
            setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
            setGpuFeaturePath("heatmap", "cpu");
            incrementPerformanceCounter("chart.gpu.heatmap.skip.budgetExceeded");
            return;
          }
          throw error;
        }
        if (!ok) {
          if (surface.wasLastHeatmapFailureRecoverable?.() === true) {
            this.lastFallbackReason = "recoverable-frame-skip";
            incrementPerformanceCounter("chart.gpu.heatmap.fallback.recoverable");
          } else {
            this.latchWebGpuHeatmapFailure(true);
          }
          this.lastHeatmapPath = "cpu";
          setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
          setGpuFeaturePath("heatmap", "cpu");
          return;
        }

        this.recordHeatmapGpuClaim(v, s, {
          dataKey: residentFrame.dataKey,
          threshold: residentFrame.threshold,
          floor: residentFrame.floor,
          ceiling: residentFrame.ceiling,
          opacity: residentFrame.opacity,
        }, null);
        this.renderedGpuHeatmapThisFrame = true;
        if (this.pendingCooldownRecovery || this.lastFallbackReason === "layer_slow_budget_cooldown") {
          this.pendingCooldownRecovery = false;
          this.fallbackRecoveries++;
          incrementPerformanceCounter("chart.gpu.heatmap.recovery");
        }
        this.lastFallbackReason = null;
        this.lastHeatmapPath = "webgpu-native";
        setGpuFeaturePath(HEATMAP_GPU_FEATURE, "webgpu");
        setGpuFeaturePath("heatmap", "webgpu-native");
        incrementPerformanceCounter("chart.gpu.heatmap.frames");
        return;
      }

      if (!isWebGpu && textureFrame) {
        frame?.preparedLease?.release();
        this.renderWebGl2TextureScene(textureFrame, v, s, plot);
        return;
      }

      if (!frame) return;

      let ok: boolean;
      if (isWebGpu) {
        const surface = this.surface;
        if (!surface || typeof surface.renderNativeHeatmap !== "function") {
          frame.preparedLease?.release();
          this.disposeHeatmapGpuRenderer();
          this.heatmapGpuFailureLatched = true;
          this.lastFallbackReason = "webgpu-surface-missing";
          this.lastHeatmapPath = "cpu";
          setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
          setGpuFeaturePath("heatmap", "cpu");
          return;
        }
        try {
          ok = surface.renderNativeHeatmap(frame, plot);
        } catch (error) {
          if (error instanceof Error && error.message === "Heatmap GPU prototype budget exceeded") {
            frame.preparedLease?.release();
            this.lastFallbackReason = "budget-exceeded";
            this.lastHeatmapPath = "cpu";
            setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
            setGpuFeaturePath("heatmap", "cpu");
            incrementPerformanceCounter("chart.gpu.heatmap.skip.budgetExceeded");
            return;
          }
          throw error;
        }
        if (!ok) {
          frame.preparedLease?.release();
          if (surface.wasLastHeatmapFailureRecoverable?.() === true) {
            this.lastFallbackReason = "recoverable-frame-skip";
            incrementPerformanceCounter("chart.gpu.heatmap.fallback.recoverable");
          } else {
            this.latchWebGpuHeatmapFailure(false);
          }
          this.lastHeatmapPath = "cpu";
          setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
          setGpuFeaturePath("heatmap", "cpu");
          return;
        }
      } else {
        const gl = this.heatmapGpuRendererGl;
        if (!gl) {
          frame.preparedLease?.release();
          this.disposeHeatmapGpuRenderer();
          this.heatmapGpuFailureLatched = true;
          this.lastFallbackReason = "webgl2-context-missing";
          this.lastHeatmapPath = "cpu";
          setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
          setGpuFeaturePath("heatmap", "cpu");
          return;
        }
        if (!this.heatmapGpuRenderer) {
          frame.preparedLease?.release();
          return;
        }
        try {
          ok = this.heatmapGpuRenderer.renderFrame(gl, frame, plot);
        } catch (error) {
          if (error instanceof Error && error.message === "Heatmap GPU prototype budget exceeded") {
            frame.preparedLease?.release();
            this.lastFallbackReason = "budget-exceeded";
            this.lastHeatmapPath = "cpu";
            setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
            setGpuFeaturePath("heatmap", "cpu");
            incrementPerformanceCounter("chart.gpu.heatmap.skip.budgetExceeded");
            return;
          }
          throw error;
        }
        if (!ok) {
          frame.preparedLease?.release();
          const permanent = typeof (this.heatmapGpuRenderer as { isDisposed?: () => boolean }).isDisposed === "function"
            ? this.heatmapGpuRenderer.isDisposed()
            : true;
          if (permanent) {
            this.disposeHeatmapGpuRenderer();
            this.heatmapGpuRendererGl = gl;
            this.heatmapGpuFailureLatched = true;
            this.lastFallbackReason = "webgl2-permanent";
            incrementPerformanceCounter("chart.gpu.heatmap.fallback.permanent");
          } else {
            this.lastFallbackReason = "recoverable-frame-skip";
            incrementPerformanceCounter("chart.gpu.heatmap.fallback.recoverable");
          }
          this.lastHeatmapPath = "cpu";
          setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
          setGpuFeaturePath("heatmap", "cpu");
          return;
        }
      }

      this.recordHeatmapGpuClaim(
        v,
        s,
        {
          dataKey: frame.dataKey,
          threshold: frame.threshold,
          floor: frame.floor,
          ceiling: frame.ceiling,
          opacity: frame.opacity,
        },
        frame.preparedLease && frame.preparedLease === this.cachedPrepareHandle
          ? null
          : (frame.preparedLease ?? null),
      );
      this.renderedGpuHeatmapThisFrame = true;
      if (this.pendingCooldownRecovery || this.lastFallbackReason === "layer_slow_budget_cooldown") {
        this.pendingCooldownRecovery = false;
        this.fallbackRecoveries++;
        incrementPerformanceCounter("chart.gpu.heatmap.recovery");
      }
      this.lastFallbackReason = null;
      if (!isWebGpu) this.lastWebGl2Storage = "runs";
      this.lastHeatmapPath = isWebGpu ? "webgpu-immediate" : "webgl2";
      setGpuFeaturePath(HEATMAP_GPU_FEATURE, isWebGpu ? "webgpu" : "webgl2");
      setGpuFeaturePath("heatmap", isWebGpu ? "webgpu-immediate" : "webgl2");
      incrementPerformanceCounter("chart.gpu.heatmap.frames");
    } finally {
      const renderEndedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
      this.currentFrameLayerSubmitMs += Math.max(0, renderEndedAt - renderStartedAt);
      this.lastLayerSubmitMs = this.currentFrameLayerSubmitMs;
    }
  }

  /** Draws one WebGL2 data-texture frame (CE #542); a skip leaves the CPU path to draw it. */
  private renderWebGl2TextureScene(
    textureFrame: GpuNativeHeatmapResidentFrame,
    v: View,
    s: FootprintSeries,
    plot: { left: number; top: number; width: number; height: number; pixelRatio?: number },
  ): void {
    const gl = this.heatmapGpuRendererGl;
    if (!gl) {
      this.disposeHeatmapGpuRenderer();
      this.heatmapGpuFailureLatched = true;
      this.lastFallbackReason = "webgl2-context-missing";
      this.lastHeatmapPath = "cpu";
      setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
      setGpuFeaturePath("heatmap", "cpu");
      return;
    }
    const renderer = this.heatmapGpuRenderer;
    if (!renderer) return;
    let result: "drawn" | "skipped" | "failed";
    try {
      result = renderer.renderTextureScene(gl, textureFrame, plot,
        this.host.isCapturePending?.() ? Number.POSITIVE_INFINITY : HEATMAP_TEXTURE_CHUNKS_PER_FRAME);
    } catch (error) {
      if (error instanceof Error && error.message === "Heatmap GPU prototype budget exceeded") {
        this.lastFallbackReason = "budget-exceeded";
        this.lastHeatmapPath = "cpu";
        setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
        setGpuFeaturePath("heatmap", "cpu");
        incrementPerformanceCounter("chart.gpu.heatmap.skip.budgetExceeded");
        return;
      }
      throw error;
    }
    if (result === "failed") {
      this.disposeHeatmapGpuRenderer();
      this.heatmapGpuRendererGl = gl;
      this.heatmapGpuFailureLatched = true;
      this.lastFallbackReason = "webgl2-permanent";
      this.lastHeatmapPath = "cpu";
      setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
      setGpuFeaturePath("heatmap", "cpu");
      incrementPerformanceCounter("chart.gpu.heatmap.fallback.permanent");
      return;
    }
    if (result === "skipped") {
      const reason = renderer.getTextureSceneStats()?.lastSkipReason ?? "skipped";
      if (reason === "offGrid" || reason === "rows" || reason === "budget") {
        this.textureSceneBlocked = {
          key: textureSceneKey(textureFrame),
          chunks: reason === "budget" ? this.visibleTextureChunks(textureFrame) : null,
        };
      }
      this.lastFallbackReason = `texture-${reason}`;
      this.lastHeatmapPath = "cpu";
      setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu");
      setGpuFeaturePath("heatmap", "cpu");
      incrementPerformanceCounter("chart.gpu.heatmap.fallback.recoverable");
      return;
    }
    if ((renderer.getTextureSceneStats()?.pendingChunks ?? 0) > 0) {
      this.buildingTextureChunks = true;
      this.host.invalidateSession();
    }
    this.recordHeatmapGpuClaim(v, s, {
      dataKey: textureFrame.dataKey,
      threshold: textureFrame.threshold,
      floor: textureFrame.floor,
      ceiling: textureFrame.ceiling,
      opacity: textureFrame.opacity,
    }, null);
    this.renderedGpuHeatmapThisFrame = true;
    if (this.pendingCooldownRecovery || this.lastFallbackReason === "layer_slow_budget_cooldown") {
      this.pendingCooldownRecovery = false;
      this.fallbackRecoveries++;
      incrementPerformanceCounter("chart.gpu.heatmap.recovery");
    }
    this.lastFallbackReason = null;
    this.lastWebGl2Storage = "texture";
    this.lastHeatmapPath = "webgl2";
    setGpuFeaturePath(HEATMAP_GPU_FEATURE, "webgl2");
    setGpuFeaturePath("heatmap", "webgl2");
    incrementPerformanceCounter("chart.gpu.heatmap.frames");
  }

  observeRenderedFrame(sample: {
    renderMs: number;
    rafLatencyMs?: number | null;
    visible?: boolean;
    heatmapGpuMs?: number | null;
  }): boolean {
    if (sample.visible === false) {
      this.consecutiveSlowGpuFrames = 0;
      return false;
    }
    if (this.cooldownFramesRemaining > 0) {
      this.cooldownFramesRemaining--;
      if (this.cooldownFramesRemaining === 0) {
        this.pendingCooldownRecovery = true;
        this.host.invalidateSession();
      }
      return false;
    }
    if (
      !this.renderedGpuHeatmapThisFrame
      || this.buildingTextureChunks
      || this.explicitOverride
      || this.heatmapGpuFailureLatched
      || !this._heatmapTexturePrototypeEnabled
    ) {
      return false;
    }
    const globalEffectiveMs = Math.max(sample.renderMs, sample.rafLatencyMs ?? 0);
    if (globalEffectiveMs > HEATMAP_GPU_SLOW_FRAME_THRESHOLD_MS) {
      incrementPerformanceCounter("chart.gpu.heatmap.globalSlowFrame");
    }
    const layerMs = sample.heatmapGpuMs ?? this.lastLayerSubmitMs;
    if (layerMs > HEATMAP_GPU_SLOW_FRAME_THRESHOLD_MS) {
      this.consecutiveSlowGpuFrames++;
    } else {
      this.consecutiveSlowGpuFrames = 0;
      return false;
    }
    if (this.consecutiveSlowGpuFrames < HEATMAP_GPU_SLOW_FRAME_CONSECUTIVE_LIMIT) {
      return false;
    }
    this.consecutiveSlowGpuFrames = 0;
    this.cooldownFramesRemaining = HEATMAP_GPU_COOLDOWN_FRAMES;
    this.lastHeatmapPath = "cpu-raster";
    this.lastFallbackReason = "layer_slow_budget_cooldown";
    setGpuFeaturePath(HEATMAP_GPU_FEATURE, "cpu-raster");
    setGpuFeaturePath("heatmap", "cpu-raster");
    recordGpuFeatureFallback(HEATMAP_GPU_FEATURE, "layer_slow_budget_cooldown");
    incrementPerformanceCounter("chart.gpu.heatmap.fallback.recoverable");
    this.host.invalidateSession();
    return true;
  }

  private recordHeatmapGpuClaim(
    v: View,
    s: FootprintSeries,
    frame: { dataKey: string; threshold: number; floor?: number; ceiling: number; opacity?: number },
    lease: { release(): void } | null,
  ): void {
    const range = this.host.renderer.visibleRange(v, s.length);
    this.heatmapGpuFrame = {
      dataKey: frame.dataKey,
      threshold: frame.threshold,
      floor: frame.floor,
      ceiling: frame.ceiling,
      opacity: frame.opacity,
      colWidth: v.colWidth,
      offsetX: v.offsetX,
      areaLeft: v.area.left,
      areaTop: v.area.top,
      areaWidth: v.area.width,
      areaHeight: v.area.height,
      priceTop: v.priceTop,
      pricePerPx: v.pricePerPx,
      priceScaleMode: v.priceScaleMode,
      seriesRef: s,
      seriesStructureRevision: (s as { structureRevision?: number }).structureRevision ?? 0,
      seriesLength: s.length,
      rangeFrom: range[0],
      rangeTo: range[1],
    };
    this.heatmapGpuLease = lease;
  }

  heatmapGpuSuppressedAnnotation(v: View, s: FootprintSeries, range: [number, number]): boolean {
    incrementPerformanceCounter("chart.gpu.heatmap.claim.attempt");
    const claim = this.heatmapGpuFrame;
    if (!claim) {
      incrementPerformanceCounter("chart.gpu.heatmap.claim.miss");
      return false;
    }
    const suppressed = claim.dataKey === this.host.orderbookHeatmap?.currentDataKey()
      && claim.seriesRef === s
      && claim.seriesStructureRevision === ((s as { structureRevision?: number }).structureRevision ?? 0)
      && claim.colWidth === v.colWidth
      && claim.offsetX === v.offsetX
      && claim.areaLeft === v.area.left
      && claim.areaTop === v.area.top
      && claim.areaWidth === v.area.width
      && claim.areaHeight === v.area.height
      && claim.priceTop === v.priceTop
      && claim.pricePerPx === v.pricePerPx
      && claim.priceScaleMode === v.priceScaleMode
      && claim.seriesLength === s.length
      && claim.rangeFrom === range[0]
      && claim.rangeTo === range[1];
    incrementPerformanceCounter(
      suppressed ? "chart.gpu.heatmap.claim.success" : "chart.gpu.heatmap.claim.miss",
    );
    return suppressed;
  }

  private clearPreparedCache(): void {
    const lease = this.cachedPrepareLease;
    this.cachedPrepareKey = null;
    this.cachedPrepareFrame = null;
    this.cachedPrepareLease = null;
    this.cachedPrepareHandle = undefined;
    this.cachedPrepareEpoch++;
    this.heatmapGpuRenderer?.clearUploadedFrameRefs?.();
    lease?.release();
  }

  releaseHeatmapGpuLease(): void {
    const lease = this.heatmapGpuLease;
    this.heatmapGpuLease = null;
    lease?.release();
  }

  disposeHeatmapGpuRenderer(): void {
    this.heatmapGpuFrame = null;
    this.pendingResidentFrame = null;
    this.pendingTextureFrame = null;
    setGpuFeaturePath(HEATMAP_GPU_FEATURE, undefined);
    setGpuFeaturePath("heatmap", undefined);
    this.releaseHeatmapGpuLease();
    this.clearPreparedCache();
    this.heatmapGpuRenderer?.dispose();
    this.heatmapGpuRenderer = null;
    this.heatmapGpuRendererGl = null;
    this.surface?.disposeNativeHeatmap?.();
  }

  dispose(): void {
    this.unbindSurfaceHeatmapReady?.();
    this.unbindSurfaceHeatmapReady = null;
    this.disposeHeatmapGpuRenderer();
    this.surface = null;
  }

  onRestoreContext(restoredGl: WebGL2RenderingContext | null): void {
    this.disposeHeatmapGpuRenderer();
    this.heatmapGpuFailureLatched = false;
    this.consecutiveSlowGpuFrames = 0;
    this.cooldownFramesRemaining = 0;
    this.pendingCooldownRecovery = false;
    this.lastFallbackReason = null;
    this.setGl(restoredGl);
    if (this.heatmapTexturePrototypeEnabled && this.supportsHeatmapGpu()) {
      void this.loadHeatmapGpuRenderer();
    }
  }

  /** First and last data-texture chunk the visible bars fall in. */
  private visibleTextureChunks(frame: GpuNativeHeatmapResidentFrame): [number, number] {
    const [first, last] = frame.visibleRange;
    const offset = this.heatmapGpuRenderer?.getTextureSceneStats()?.gridOffset ?? 0;
    return [
      Math.floor((first + offset) / HEATMAP_TEXTURE_CHUNK_BARS),
      Math.floor((last + offset) / HEATMAP_TEXTURE_CHUNK_BARS),
    ];
  }

  onLostContext(): void {
    this.disposeHeatmapGpuRenderer();
    this.heatmapGpuFailureLatched = false;
    this.consecutiveSlowGpuFrames = 0;
    this.cooldownFramesRemaining = 0;
    this.pendingCooldownRecovery = false;
  }
}

function textureSceneKey(frame: GpuNativeHeatmapResidentFrame): string {
  return `${frame.syncGeneration}|${frame.dataKey}`;
}
