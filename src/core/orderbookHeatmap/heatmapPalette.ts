// Orderbook heatmap palettes as data (CE #540).
//
// A palette is `{ id, stops }`, each stop `[pos, r, g, b, a]`. The four
// built-in palettes and user palettes share this one shape. CPU Canvas2D,
// WebGL2 and WebGPU all read colors from the same 1001-entry lookup table
// built here, so a palette change is a data upload and never a shader
// change, and CPU and GPU agree channel for channel.
import {
  ORDERBOOK_HEATMAP_PALETTES,
  resolveOrderbookHeatmapPalette,
  type OrderbookHeatmapPalette,
} from "./settings.js";

/** One palette stop: position in `[0, 1]`, RGB channels in `[0, 255]`, alpha in `[0, 1]`. */
export type HeatmapPaletteStop = readonly [pos: number, r: number, g: number, b: number, a: number];

/** A palette as data. Built-in ids are the `OrderbookHeatmapPalette` names; user palettes use a `custom:` id. */
export interface HeatmapPaletteDefinition {
  readonly id: string;
  readonly stops: readonly HeatmapPaletteStop[];
}

/** User palette input for `setHeatmapPalette`. */
export interface HeatmapPaletteInput {
  readonly stops: ReadonlyArray<readonly [number, number, number, number, number]>;
}

/** A palette reference: a built-in palette name or a palette definition. */
export type HeatmapPaletteSpec = OrderbookHeatmapPalette | HeatmapPaletteDefinition;

/** Object form of a stop, kept for the existing `HEATMAP_PALETTE_STOPS_BY_ID` consumers. */
export interface HeatmapColorStop {
  readonly k: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

export const HEATMAP_PALETTE_MIN_STOPS = 2;
export const HEATMAP_PALETTE_MAX_STOPS = 16;
/** Lookup table entries: intensity `k` maps to entry `round(k * 1000)`, the CPU LUT resolution. */
export const HEATMAP_PALETTE_LUT_SIZE = 1001;
/**
 * Floats per LUT entry: packed RGB (`r * 65536 + g * 256 + b`, exact in
 * float32), the final alpha at alpha scale 1, the final alpha at the live
 * extension alpha scale, and the unquantized base alpha.
 */
export const HEATMAP_PALETTE_LUT_CHANNELS = 4;
/** Alpha scale of live extension cells. */
export const HEATMAP_LIVE_ALPHA_SCALE = 0.45;
/** Bytes of one RGBA32F LUT texture. */
export const HEATMAP_PALETTE_LUT_BYTES = HEATMAP_PALETTE_LUT_SIZE * HEATMAP_PALETTE_LUT_CHANNELS * 4;

/** The built-in palettes, in `ORDERBOOK_HEATMAP_PALETTES` order. */
export const HEATMAP_BUILTIN_PALETTES: readonly HeatmapPaletteDefinition[] = freezePalettes([
  // Dark-theme luminance ramp: faint deep navy -> cobalt -> vivid turquoise -> warm pale yellow/off-white.
  {
    id: "pactolis",
    stops: [
      [0.0, 18, 38, 84, 0.22],
      [0.4, 24, 112, 168, 0.36],
      [0.75, 34, 211, 238, 0.54],
      [1.0, 254, 240, 178, 0.68],
    ],
  },
  {
    id: "viridis",
    stops: [
      [0.0, 72, 33, 115, 0.24],
      [0.25, 56, 88, 140, 0.34],
      [0.5, 33, 145, 140, 0.45],
      [0.75, 94, 201, 98, 0.57],
      [1.0, 253, 231, 37, 0.68],
    ],
  },
  {
    id: "cividis",
    stops: [
      [0.0, 0, 46, 111, 0.24],
      [0.25, 65, 77, 107, 0.34],
      [0.5, 124, 123, 120, 0.45],
      [0.75, 188, 175, 111, 0.57],
      [1.0, 253, 234, 69, 0.68],
    ],
  },
  {
    id: "inferno",
    stops: [
      [0.0, 40, 11, 83, 0.24],
      [0.25, 120, 28, 109, 0.34],
      [0.5, 207, 68, 70, 0.46],
      [0.75, 251, 155, 6, 0.58],
      [1.0, 252, 255, 164, 0.68],
    ],
  },
] as const satisfies readonly HeatmapPaletteDefinition[]);

/** Deep-freezes palette data: LUT caches are keyed by id, so the stops must never change. */
function freezePalettes(palettes: readonly HeatmapPaletteDefinition[]): readonly HeatmapPaletteDefinition[] {
  return Object.freeze(
    palettes.map((palette) =>
      Object.freeze({ id: palette.id, stops: Object.freeze(palette.stops.map((stop) => Object.freeze([...stop]) as HeatmapPaletteStop)) }),
    ),
  );
}

const BUILTIN_BY_ID = new Map<string, HeatmapPaletteDefinition>(
  HEATMAP_BUILTIN_PALETTES.map((palette) => [palette.id, palette]),
);

function toColorStops(stops: readonly HeatmapPaletteStop[]): readonly HeatmapColorStop[] {
  return Object.freeze(stops.map(([k, r, g, b, a]) => Object.freeze({ k, r, g, b, a })));
}

/** Object-form stops of each built-in palette, derived from `HEATMAP_BUILTIN_PALETTES`. */
export const HEATMAP_PALETTE_STOPS_BY_ID: Record<OrderbookHeatmapPalette, readonly HeatmapColorStop[]> = Object.freeze(
  Object.fromEntries(
    ORDERBOOK_HEATMAP_PALETTES.map((id) => [id, toColorStops(BUILTIN_BY_ID.get(id)!.stops)]),
  ) as Record<OrderbookHeatmapPalette, readonly HeatmapColorStop[]>,
);

/** Result of validating user palette input. */
export type HeatmapPaletteValidation =
  | { readonly ok: true; readonly palette: HeatmapPaletteDefinition }
  | { readonly ok: false; readonly reason: string };

function isFiniteIn(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
}

/**
 * Validates `{ stops }` user palette input: 2-16 stops, each `[pos, r, g, b, a]`
 * with `pos` in `[0, 1]` strictly increasing from 0 to 1, RGB in `[0, 255]`
 * and alpha in `[0, 1]`. A valid input returns a frozen definition whose id
 * is derived from its stops, so equal stops share one id and one cache entry.
 */
export function validateHeatmapPaletteInput(input: unknown): HeatmapPaletteValidation {
  if (input === null || typeof input !== "object") return { ok: false, reason: "palette must be an object" };
  const stops = (input as { stops?: unknown }).stops;
  if (!Array.isArray(stops)) return { ok: false, reason: "stops must be an array" };
  if (stops.length < HEATMAP_PALETTE_MIN_STOPS || stops.length > HEATMAP_PALETTE_MAX_STOPS) {
    return { ok: false, reason: `stops must have ${HEATMAP_PALETTE_MIN_STOPS}-${HEATMAP_PALETTE_MAX_STOPS} entries` };
  }
  const normalized: HeatmapPaletteStop[] = [];
  for (let i = 0; i < stops.length; i++) {
    const stop: unknown = stops[i];
    if (!Array.isArray(stop) || stop.length !== 5) return { ok: false, reason: `stop ${i} must be [pos, r, g, b, a]` };
    const [pos, r, g, b, a] = stop as unknown[];
    if (!isFiniteIn(pos, 0, 1)) return { ok: false, reason: `stop ${i} position must be in [0, 1]` };
    if (!isFiniteIn(r, 0, 255) || !isFiniteIn(g, 0, 255) || !isFiniteIn(b, 0, 255)) {
      return { ok: false, reason: `stop ${i} color channels must be in [0, 255]` };
    }
    if (!isFiniteIn(a, 0, 1)) return { ok: false, reason: `stop ${i} alpha must be in [0, 1]` };
    if (i > 0 && !(pos > normalized[i - 1][0])) return { ok: false, reason: "stop positions must be strictly increasing" };
    normalized.push(Object.freeze([pos, r, g, b, a]) as HeatmapPaletteStop);
  }
  if (normalized[0][0] !== 0 || normalized[normalized.length - 1][0] !== 1) {
    return { ok: false, reason: "stop positions must start at 0 and end at 1" };
  }
  const id = `custom:${normalized.map((stop) => stop.join(",")).join(";")}`;
  return { ok: true, palette: Object.freeze({ id, stops: Object.freeze(normalized) }) };
}

/**
 * The one rule both `ChartRuntime.setHeatmapPalette` and the chart worker
 * apply (CE #540): `null` clears the custom palette, a valid input becomes the
 * new palette, and an invalid input is rejected so the caller keeps the
 * palette it has.
 */
export function resolveHeatmapPaletteUpdate(
  input: unknown,
): { ok: true; palette: HeatmapPaletteDefinition | null } | { ok: false; reason: string } {
  if (input === null) return { ok: true, palette: null };
  return validateHeatmapPaletteInput(input);
}

/** True for a palette definition object (built-in or custom). */
export function isHeatmapPaletteDefinition(spec: unknown): spec is HeatmapPaletteDefinition {
  return spec !== null && typeof spec === "object"
    && typeof (spec as { id?: unknown }).id === "string"
    && Array.isArray((spec as { stops?: unknown }).stops);
}

/**
 * Resolves a palette reference to its definition. An unknown built-in name
 * falls back to the default palette, exactly like `resolveOrderbookHeatmapPalette`.
 */
export function resolveHeatmapPalette(spec: HeatmapPaletteSpec | undefined | null): HeatmapPaletteDefinition {
  if (isHeatmapPaletteDefinition(spec)) return spec;
  return BUILTIN_BY_ID.get(resolveOrderbookHeatmapPalette(spec))!;
}

/** Stable cache key of a palette reference: the built-in name or the custom id. */
export function heatmapPaletteKey(spec: HeatmapPaletteSpec | undefined | null): string {
  return resolveHeatmapPalette(spec).id;
}

const colorStopsCache = new WeakMap<HeatmapPaletteDefinition, readonly HeatmapColorStop[]>();

/** Object-form stops of a palette reference. */
export function heatmapPaletteColorStops(spec: HeatmapPaletteSpec | undefined | null): readonly HeatmapColorStop[] {
  const palette = resolveHeatmapPalette(spec);
  const builtin = HEATMAP_PALETTE_STOPS_BY_ID[palette.id as OrderbookHeatmapPalette];
  if (builtin && BUILTIN_BY_ID.get(palette.id) === palette) return builtin;
  let stops = colorStopsCache.get(palette);
  if (!stops) {
    stops = toColorStops(palette.stops);
    colorStopsCache.set(palette, stops);
  }
  return stops;
}

/**
 * Rounded RGB channels and the unquantized base alpha at intensity `k`
 * (alpha scale 1, opacity 1). This is the single color rule the CPU LUT and
 * the GPU LUT texture are both built from.
 */
export function heatmapPaletteSample(
  stops: readonly HeatmapColorStop[],
  k: number,
): { r: number; g: number; b: number; baseAlpha: number } {
  let s0 = stops[0];
  let s1 = stops[1];
  for (let i = 1; i < stops.length; i++) {
    if (k <= stops[i].k || i === stops.length - 1) {
      s0 = stops[i - 1];
      s1 = stops[i];
      break;
    }
  }
  const t = (k - s0.k) / (s1.k - s0.k);
  return {
    r: Math.floor(s0.r + (s1.r - s0.r) * t + 0.5),
    g: Math.floor(s0.g + (s1.g - s0.g) * t + 0.5),
    b: Math.floor(s0.b + (s1.b - s0.b) * t + 0.5),
    baseAlpha: s0.a + (s1.a - s0.a) * t,
  };
}

/**
 * Final cell alpha: base alpha times alpha scale and clamped opacity, clamped
 * to `[0, 1]` and rounded to 3 decimals. The CPU color rule and the GPU LUT
 * texels both come from this one function, so they hold the same value.
 */
export function heatmapQuantizedAlpha(baseAlpha: number, alphaScale: number, opacity: number): number {
  const clampedOpacity = Math.min(1, Math.max(0, Number.isFinite(opacity) ? opacity : 1));
  const rawAlpha = baseAlpha * alphaScale * clampedOpacity;
  return Math.floor(Math.min(1, Math.max(0, rawAlpha)) * 1000 + 0.5) / 1000;
}

const LUT_TEXEL_CACHE_MAX_ENTRIES = 16;
const lutTexelCache = new Map<string, Float32Array>();

/**
 * GPU palette lookup table: `HEATMAP_PALETTE_LUT_SIZE` RGBA float texels,
 * one row like the CPU LUT. Texel `q` holds the color at intensity
 * `q / 1000`: packed RGB, the final alpha for `opacity` at alpha scale 1 and
 * at `HEATMAP_LIVE_ALPHA_SCALE`, and the base alpha. Shaders read texel
 * `round(k * 1000)` with `texelFetch`/`textureLoad` and use the precomputed
 * alpha as is, so GPU and CPU hold identical channel values without
 * depending on float32 rounding. A palette or opacity change is one texture
 * upload and no shader work. Bounded FIFO cache; callers must not mutate the
 * returned array.
 */
export function buildHeatmapPaletteLutTexels(
  spec: HeatmapPaletteSpec | undefined | null,
  opacity = 1,
): Float32Array {
  const key = heatmapPaletteLutKey(spec, opacity);
  const cached = lutTexelCache.get(key);
  if (cached) {
    lutTexelCache.delete(key);
    lutTexelCache.set(key, cached);
    return cached;
  }
  const stops = heatmapPaletteColorStops(spec);
  const texels = new Float32Array(HEATMAP_PALETTE_LUT_SIZE * HEATMAP_PALETTE_LUT_CHANNELS);
  for (let q = 0; q < HEATMAP_PALETTE_LUT_SIZE; q++) {
    const sample = heatmapPaletteSample(stops, q / 1000);
    const o = q * HEATMAP_PALETTE_LUT_CHANNELS;
    texels[o] = sample.r * 65536 + sample.g * 256 + sample.b;
    texels[o + 1] = heatmapQuantizedAlpha(sample.baseAlpha, 1, opacity);
    texels[o + 2] = heatmapQuantizedAlpha(sample.baseAlpha, HEATMAP_LIVE_ALPHA_SCALE, opacity);
    texels[o + 3] = sample.baseAlpha;
  }
  if (lutTexelCache.size >= LUT_TEXEL_CACHE_MAX_ENTRIES) {
    const oldestKey = lutTexelCache.keys().next().value;
    if (oldestKey !== undefined) lutTexelCache.delete(oldestKey);
  }
  lutTexelCache.set(key, texels);
  return texels;
}

/** Cache and upload key of a GPU LUT: the palette key and the clamped opacity. */
export function heatmapPaletteLutKey(spec: HeatmapPaletteSpec | undefined | null, opacity = 1): string {
  const clampedOpacity = Math.min(1, Math.max(0, Number.isFinite(opacity) ? opacity : 1));
  return `${heatmapPaletteKey(spec)}|${clampedOpacity === 0 ? 0 : clampedOpacity}`;
}
