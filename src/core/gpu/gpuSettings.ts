import { pageLocation } from "../surface/domSurface.js";

export type GpuBackendPreference = "auto" | "webgpu" | "webgl2" | "canvas2d";
export type WebGpuRolloutMode = "off" | "canary" | "auto";
/**
 * WebGL2 heatmap storage (CE #566). `"auto"` (the default) draws a linear
 * axis from per-chunk data textures where the renderer supports them;
 * `"runs"` keeps every frame on the run path. The Canvas2D cell raster does
 * not read this setting.
 */
export type HeatmapStorageMode = "auto" | "runs";

/** Reads a host value as a storage mode; anything but `"runs"` means `"auto"`. */
export function normalizeHeatmapStorage(value: unknown): HeatmapStorageMode {
  return value === "runs" ? "runs" : "auto";
}

export function isWebGpuSupported(): boolean {
  return typeof navigator !== "undefined" && Boolean(navigator.gpu);
}

export interface GpuSettings {
  readonly backend: GpuBackendPreference;
  readonly residentHeatmap: boolean;
  readonly residentHeatmapExplicit?: boolean;
  readonly asyncCapture: boolean;
  readonly nativeWebGpu?: boolean;
  readonly nativeWebGpuText?: boolean;
  readonly webgpuRollout?: WebGpuRolloutMode;
  readonly webgpuKillSwitch?: boolean;
  /** WebGL2 heatmap storage; leaving it out means `"auto"`. */
  readonly heatmapStorage?: HeatmapStorageMode;
}

export interface GpuSettingsSource {
  read(): GpuSettings;
  onChange(listener: () => void): () => void;
}

export const DEFAULT_GPU_SETTINGS: GpuSettings = Object.freeze({
  backend: "webgl2",
  residentHeatmap: true,
  asyncCapture: false,
  nativeWebGpu: true,
  nativeWebGpuText: true,
});

let configuredSource: GpuSettingsSource | null = null;
let sourceUnsubscribe: (() => void) | null = null;
const listeners = new Set<() => void>();
let cachedBaseSettings: GpuSettings | null = null;
/** Overrides of the last query string read; every WebGPU frame reads the settings. */
let urlOverrides: { search: string | undefined; settings: Partial<GpuSettings> | null } | null = null;

function notifyListeners(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (err) {
      console.error("[GpuSettings] listener failed", err);
    }
  }
}

export function configureGpuSettingsSource(source: GpuSettingsSource | null): void {
  if (sourceUnsubscribe) {
    sourceUnsubscribe();
    sourceUnsubscribe = null;
  }
  cachedBaseSettings = null;
  configuredSource = source;
  if (configuredSource) {
    sourceUnsubscribe = configuredSource.onChange(() => {
      cachedBaseSettings = null;
      notifyListeners();
    });
  }
  notifyListeners();
}

function parseUrlGpuParam(search?: string): GpuBackendPreference | null {
  if (!search) return null;
  const match = /[?&]gpu=([a-z0-9_-]+)/i.exec(search);
  if (!match) return null;
  const val = match[1].toLowerCase();
  if (val === "auto" || val === "webgpu" || val === "webgl2" || val === "canvas2d") {
    return val;
  }
  return null;
}

function parseUrlBoolParam(search: string | undefined, names: readonly string[]): boolean | null {
  if (!search) return null;
  for (const name of names) {
    const match = new RegExp(`[?&]${name}=([a-z0-9_-]+)`, "i").exec(search);
    if (!match) continue;
    const val = match[1].toLowerCase();
    if (val === "1" || val === "true") return true;
    if (val === "0" || val === "false") return false;
  }
  return null;
}

function parseUrlWebGpuRolloutParam(search?: string): WebGpuRolloutMode | null {
  if (!search) return null;
  const match = /[?&]webgpuRollout=([a-z0-9_-]+)/i.exec(search);
  if (!match) return null;
  const val = match[1].toLowerCase();
  if (val === "off" || val === "canary" || val === "auto") {
    return val;
  }
  return null;
}

/** The settings the URL overrides, or null when it names none. */
function parseUrlOverrides(search: string | undefined): Partial<GpuSettings> | null {
  const backend = parseUrlGpuParam(search);
  const nativeWebGpu = parseUrlBoolParam(search, ["webgpuNative", "gpuNative"]);
  const nativeWebGpuText = parseUrlBoolParam(search, ["webgpuText", "gpuText"]);
  const residentHeatmap = parseUrlBoolParam(search, ["residentHeatmap", "heatmapGpu"]);
  const webgpuRollout = parseUrlWebGpuRolloutParam(search);
  const webgpuKillSwitch = parseUrlBoolParam(search, ["webgpuKillSwitch"]);
  const settings: Partial<GpuSettings> = {
    ...(backend ? { backend } : {}),
    ...(nativeWebGpu !== null ? { nativeWebGpu } : {}),
    ...(nativeWebGpuText !== null ? { nativeWebGpuText } : {}),
    ...(residentHeatmap !== null ? { residentHeatmap, residentHeatmapExplicit: residentHeatmap } : {}),
    ...(webgpuRollout !== null ? { webgpuRollout } : {}),
    ...(webgpuKillSwitch !== null ? { webgpuKillSwitch } : {}),
  };
  return Object.keys(settings).length > 0 ? settings : null;
}

export function readGpuSettings(win?: { readonly location?: { readonly search?: string } | null } | null): GpuSettings {
  if (!cachedBaseSettings) {
    cachedBaseSettings = configuredSource ? configuredSource.read() : DEFAULT_GPU_SETTINGS;
  }
  const base = cachedBaseSettings;

  let search: string | undefined;
  if (win && win.location && typeof win.location.search === "string") {
    search = win.location.search;
  } else {
    const pageSearch = pageLocation()?.search;
    if (typeof pageSearch === "string") search = pageSearch;
  }

  if (!urlOverrides || urlOverrides.search !== search) {
    urlOverrides = { search, settings: parseUrlOverrides(search) };
  }
  return urlOverrides.settings ? { ...base, ...urlOverrides.settings } : base;
}

export function onGpuSettingsChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetGpuSettingsForTest(): void {
  if (sourceUnsubscribe) {
    sourceUnsubscribe();
    sourceUnsubscribe = null;
  }
  cachedBaseSettings = null;
  configuredSource = null;
  listeners.clear();
}
