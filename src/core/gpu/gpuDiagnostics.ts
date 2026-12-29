import { incrementPerformanceCounter, recordPerformanceDuration } from "../performanceTelemetry.js";

export interface GpuFallbackRecord {
  readonly from: string;
  readonly to: string;
  readonly reason: string;
  readonly timestamp: number;
}

export interface GpuAdapterInfo {
  readonly vendor?: string;
  readonly architecture?: string;
  readonly description?: string;
  readonly isFallbackAdapter?: boolean;
}

/** A field is absent while it has no sample; it never reads 0 for "not measured". */
export interface GpuFrameMetrics {
  /** Measured only while performance telemetry is on. */
  readonly renderP50Ms?: number;
  /** Measured only while performance telemetry is on. */
  readonly renderP95Ms?: number;
  /** Measured only while performance telemetry is on. */
  readonly renderP99Ms?: number;
  /**
   * Gap between two frames of one chart. Gaps of 100 ms and more are not sampled and a chart
   * draws only when something changes, so this is not a frame rate.
   */
  readonly intervalP95Ms?: number;
  /** 99th percentile gap between consecutive frames of one chart. */
  readonly intervalP99Ms?: number;
}

/**
 * Page-wide GPU diagnostics. `requested`, `active` and the selection fields describe the chart that
 * chose its backend last; `ChartRuntime.getDiagnostics().gpuBackend` answers for one chart.
 */
export interface GpuDiagnosticsSnapshot {
  readonly engine: string;
  readonly requested: string;
  readonly active: string;
  readonly selectionReason?: string;
  readonly nativeWebGpuActive?: boolean;
  readonly nativeWebGpuDisabledReason?: string;
  /** The most recent fallbacks, oldest first. */
  readonly fallbacks: readonly GpuFallbackRecord[];
  readonly adapter?: GpuAdapterInfo;
  readonly limits?: Record<string, number>;
  readonly counters: Record<string, number>;
  readonly featurePaths?: Record<string, string>;
  readonly frame?: GpuFrameMetrics;
}

export interface GpuSelectionDecision {
  readonly selectionReason?: string;
  readonly nativeWebGpuActive?: boolean;
  readonly nativeWebGpuDisabledReason?: string;
}

/** `npm run build` replaces this with the package.json version (scripts/stamp-engine-version.mjs). */
const ENGINE_VERSION = "source";
const MAX_SAMPLES = 120;
/** Most fallback records kept; the counters still hold the total of every kind. */
const MAX_FALLBACK_RECORDS = 32;

const FRAME_COUNTER_KEYS: Record<string, string> = {
  webgpu: "gpu.backend.webgpu.frames",
  webgl2: "gpu.backend.webgl2.frames",
  canvas2d: "gpu.backend.canvas2d.frames",
};

let requestedBackend = "webgl2";
let activeBackend = "webgl2";
let selectionReason: string | undefined;
let nativeWebGpuActive: boolean | undefined;
let nativeWebGpuDisabledReason: string | undefined;
const fallbacks: GpuFallbackRecord[] = [];
let adapterInfo: GpuAdapterInfo | undefined;
let limits: Record<string, number> | undefined;
const counters: Record<string, number> = {};
const featurePaths: Record<string, string> = {};

const renderSamples: number[] = [];
const intervalSamples: number[] = [];

function percentile(sorted: readonly number[], quantile: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * quantile) - 1))];
}

export function recordGpuBackendSelection(requested: string, active: string): void {
  requestedBackend = requested;
  activeBackend = active;
}

export function recordGpuFrame(kind: string, renderMs?: number, intervalMs?: number): void {
  const counterKey = FRAME_COUNTER_KEYS[kind] ?? `gpu.backend.${kind}.frames`;
  counters[counterKey] = (counters[counterKey] ?? 0) + 1;
  incrementPerformanceCounter(counterKey);

  if (typeof renderMs === "number" && Number.isFinite(renderMs) && renderMs >= 0) {
    if (renderSamples.length >= MAX_SAMPLES) renderSamples.shift();
    renderSamples.push(renderMs);
  }

  if (typeof intervalMs === "number" && Number.isFinite(intervalMs) && intervalMs >= 0) {
    if (intervalSamples.length >= MAX_SAMPLES) intervalSamples.shift();
    intervalSamples.push(intervalMs);
    recordPerformanceDuration("chart.frame.interval.ms", intervalMs);
  }
}

export function recordGpuFallback(from: string, to: string, reason: string): void {
  activeBackend = to;
  if (fallbacks.length >= MAX_FALLBACK_RECORDS) fallbacks.shift();
  fallbacks.push({
    from,
    to,
    reason,
    timestamp: Date.now(),
  });
  const counterKey = `gpu.fallback.${from}.${reason}`;
  counters[counterKey] = (counters[counterKey] ?? 0) + 1;
  incrementPerformanceCounter(counterKey);
}

/** Record the active rendering path for a feature. */
export function setGpuFeaturePath(feature: string, path: string | undefined): void {
  if (path === undefined) {
    delete featurePaths[feature];
  } else {
    featurePaths[feature] = path;
  }
}

/** Record a feature-level GPU fallback without claiming that the whole backend changed. */
export function recordGpuFeatureFallback(feature: string, reason: string): void {
  const counterKey = `gpu.featureFallback.${feature}.${reason}`;
  counters[counterKey] = (counters[counterKey] ?? 0) + 1;
  incrementPerformanceCounter(counterKey);
}

/** One WebGPU device loss, shared by any number of chart surfaces. */
export function recordGpuDeviceLoss(): void {
  counters["gpu.device.lost"] = (counters["gpu.device.lost"] ?? 0) + 1;
  incrementPerformanceCounter("gpu.device.lost");
}

/** Intentional WebGPU device destruction via handle disposal. */
export function recordGpuDeviceDestroyed(): void {
  counters["gpu.device.destroyed"] = (counters["gpu.device.destroyed"] ?? 0) + 1;
  incrementPerformanceCounter("gpu.device.destroyed");
}

export type GpuErrorKind = "validation" | "out-of-memory" | "internal" | "unknown";

/** Uncaptured GPU error classification (distinct from device loss). */
export function recordGpuError(backend: string, kind: GpuErrorKind): void {
  const backendKey = `gpu.${backend}.error.${kind}`;
  counters[backendKey] = (counters[backendKey] ?? 0) + 1;
  incrementPerformanceCounter(backendKey);
  counters["gpu.renderError"] = (counters["gpu.renderError"] ?? 0) + 1;
  incrementPerformanceCounter("gpu.renderError");
}

/** Per-chart context event, including each chart affected by a shared device loss. */
export function recordGpuContextEvent(kind: "lost" | "restored" | "createFailed"): void {
  let counterKey: string;
  if (kind === "lost") {
    counterKey = "chart.gpu.contextLost";
  } else if (kind === "restored") {
    counterKey = "chart.gpu.contextRestored";
  } else {
    counterKey = "chart.gpu.contextCreateFailed";
  }
  counters[counterKey] = (counters[counterKey] ?? 0) + 1;
  incrementPerformanceCounter(counterKey);
}

/** Per-surface Canvas2D context loss/restoration counter. */
export function recordCanvas2dContextEvent(
  surface: "scene" | "annotation" | "interaction",
  kind: "lost" | "restored",
): void {
  const suffix = kind === "lost" ? "contextLost" : "contextRestored";
  const totalKey = `chart.canvas2d.${suffix}`;
  const surfaceKey = `chart.canvas2d.${surface}.${suffix}`;
  counters[totalKey] = (counters[totalKey] ?? 0) + 1;
  incrementPerformanceCounter(totalKey);
  counters[surfaceKey] = (counters[surfaceKey] ?? 0) + 1;
  incrementPerformanceCounter(surfaceKey);
}

export function setGpuSelectionDecision(decision: GpuSelectionDecision): void {
  if ("selectionReason" in decision) {
    selectionReason = decision.selectionReason;
  }
  if ("nativeWebGpuActive" in decision) {
    nativeWebGpuActive = decision.nativeWebGpuActive;
  }
  if ("nativeWebGpuDisabledReason" in decision) {
    nativeWebGpuDisabledReason = decision.nativeWebGpuDisabledReason;
  }
}

export function setGpuAdapterInfo(info: GpuAdapterInfo | undefined): void {
  adapterInfo = info;
}

export function setGpuLimits(nextLimits: Record<string, number> | undefined): void {
  limits = nextLimits;
}

export function getGpuDiagnostics(): GpuDiagnosticsSnapshot {
  let frameMetrics: GpuFrameMetrics | undefined;
  if (renderSamples.length > 0 || intervalSamples.length > 0) {
    const sortedRender = [...renderSamples].sort((a, b) => a - b);
    const sortedInterval = [...intervalSamples].sort((a, b) => a - b);
    frameMetrics = {
      ...(sortedRender.length > 0
        ? {
          renderP50Ms: percentile(sortedRender, 0.5),
          renderP95Ms: percentile(sortedRender, 0.95),
          renderP99Ms: percentile(sortedRender, 0.99),
        }
        : {}),
      ...(sortedInterval.length > 0
        ? {
          intervalP95Ms: percentile(sortedInterval, 0.95),
          intervalP99Ms: percentile(sortedInterval, 0.99),
        }
        : {}),
    };
  }

  return {
    engine: ENGINE_VERSION,
    requested: requestedBackend,
    active: activeBackend,
    ...(selectionReason !== undefined ? { selectionReason } : {}),
    ...(nativeWebGpuActive !== undefined ? { nativeWebGpuActive } : {}),
    ...(nativeWebGpuDisabledReason !== undefined ? { nativeWebGpuDisabledReason } : {}),
    fallbacks: [...fallbacks],
    adapter: adapterInfo,
    limits: limits ? { ...limits } : undefined,
    counters: { ...counters },
    featurePaths: { ...featurePaths },
    frame: frameMetrics,
  };
}

export function copyGpuDiagnosticsJson(): string {
  return JSON.stringify(getGpuDiagnostics(), null, 2);
}

export function resetGpuDiagnosticsForTest(): void {
  requestedBackend = "webgl2";
  activeBackend = "webgl2";
  selectionReason = undefined;
  nativeWebGpuActive = undefined;
  nativeWebGpuDisabledReason = undefined;
  fallbacks.length = 0;
  adapterInfo = undefined;
  limits = undefined;
  for (const key of Object.keys(featurePaths)) {
    delete featurePaths[key];
  }
  for (const key of Object.keys(counters)) {
    delete counters[key];
  }
  renderSamples.length = 0;
  intervalSamples.length = 0;
}
