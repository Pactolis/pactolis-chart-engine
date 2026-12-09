import {
  ORDERBOOK_HEATMAP_PALETTES,
  resolveOrderbookHeatmapPalette,
  type OrderbookHeatmapPalette,
} from "./settings.js";

export interface HeatmapColorStop {
  readonly k: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

/** Single-source palette stop definitions shared by CPU Canvas2D, WebGL2 GLSL, and WebGPU WGSL. */
export const HEATMAP_PALETTE_STOPS_BY_ID: Record<OrderbookHeatmapPalette, readonly HeatmapColorStop[]> = {
  // Dark-theme luminance ramp: faint deep navy -> cobalt -> vivid turquoise -> warm pale yellow/off-white.
  pactolis: [
    { k: 0.0, r: 18, g: 38, b: 84, a: 0.22 },
    { k: 0.4, r: 24, g: 112, b: 168, a: 0.36 },
    { k: 0.75, r: 34, g: 211, b: 238, a: 0.54 },
    { k: 1.0, r: 254, g: 240, b: 178, a: 0.68 },
  ],
  viridis: [
    { k: 0.0, r: 72, g: 33, b: 115, a: 0.24 },
    { k: 0.25, r: 56, g: 88, b: 140, a: 0.34 },
    { k: 0.5, r: 33, g: 145, b: 140, a: 0.45 },
    { k: 0.75, r: 94, g: 201, b: 98, a: 0.57 },
    { k: 1.0, r: 253, g: 231, b: 37, a: 0.68 },
  ],
  cividis: [
    { k: 0.0, r: 0, g: 46, b: 111, a: 0.24 },
    { k: 0.25, r: 65, g: 77, b: 107, a: 0.34 },
    { k: 0.5, r: 124, g: 123, b: 120, a: 0.45 },
    { k: 0.75, r: 188, g: 175, b: 111, a: 0.57 },
    { k: 1.0, r: 253, g: 234, b: 69, a: 0.68 },
  ],
  inferno: [
    { k: 0.0, r: 40, g: 11, b: 83, a: 0.24 },
    { k: 0.25, r: 120, g: 28, b: 109, a: 0.34 },
    { k: 0.5, r: 207, g: 68, b: 70, a: 0.46 },
    { k: 0.75, r: 251, g: 155, b: 6, a: 0.58 },
    { k: 1.0, r: 252, g: 255, b: 164, a: 0.68 },
  ],
};

export function heatmapPaletteIndex(palette: OrderbookHeatmapPalette | undefined): number {
  const resolved = resolveOrderbookHeatmapPalette(palette);
  const idx = ORDERBOOK_HEATMAP_PALETTES.indexOf(resolved);
  return idx >= 0 ? idx : 0;
}

function formatShaderFloat(v: number): string {
  return Number.isInteger(v) ? `${v}.0` : `${v}`;
}

function buildPaletteStopBranch(
  stops: readonly HeatmapColorStop[],
  vec3Ctor: "vec3" | "vec3<f32>",
  indent: string,
): string {
  const lines: string[] = [];
  for (let i = 1; i < stops.length; i++) {
    const s0 = stops[i - 1];
    const s1 = stops[i];
    const span = formatShaderFloat(Number((s1.k - s0.k).toFixed(6)));
    const head = i === 1
      ? `${indent}if (k <= ${formatShaderFloat(s1.k)}) {`
      : i === stops.length - 1
        ? `${indent}} else {`
        : `${indent}} else if (k <= ${formatShaderFloat(s1.k)}) {`;
    lines.push(head);
    lines.push(`${indent}  t = (k - ${formatShaderFloat(s0.k)}) / ${span};`);
    lines.push(`${indent}  c0 = ${vec3Ctor}(${formatShaderFloat(s0.r)}, ${formatShaderFloat(s0.g)}, ${formatShaderFloat(s0.b)});`);
    lines.push(`${indent}  c1 = ${vec3Ctor}(${formatShaderFloat(s1.r)}, ${formatShaderFloat(s1.g)}, ${formatShaderFloat(s1.b)});`);
    lines.push(`${indent}  a0 = ${formatShaderFloat(s0.a)};`);
    lines.push(`${indent}  a1 = ${formatShaderFloat(s1.a)};`);
  }
  lines.push(`${indent}}`);
  return lines.join("\n");
}

/** Generates deterministic GLSL palette stop selection from `HEATMAP_PALETTE_STOPS_BY_ID`. */
export function buildHeatmapPaletteGlslBranch(): string {
  const blocks: string[] = [];
  for (let p = 0; p < ORDERBOOK_HEATMAP_PALETTES.length; p++) {
    const id = ORDERBOOK_HEATMAP_PALETTES[p];
    const stops = HEATMAP_PALETTE_STOPS_BY_ID[id];
    const header = p === 0
      ? `  if (u_palette == 0) {`
      : p === ORDERBOOK_HEATMAP_PALETTES.length - 1
        ? `  } else {`
        : `  } else if (u_palette == ${p}) {`;
    blocks.push(header);
    blocks.push(buildPaletteStopBranch(stops, "vec3", "    "));
  }
  blocks.push("  }");
  return blocks.join("\n");
}

/** Generates deterministic WGSL palette stop selection from `HEATMAP_PALETTE_STOPS_BY_ID`. */
export function buildHeatmapPaletteWgslBranch(paletteExpr: string): string {
  const blocks: string[] = [];
  for (let p = 0; p < ORDERBOOK_HEATMAP_PALETTES.length; p++) {
    const id = ORDERBOOK_HEATMAP_PALETTES[p];
    const stops = HEATMAP_PALETTE_STOPS_BY_ID[id];
    const header = p === 0
      ? `  if (${paletteExpr} == 0u) {`
      : p === ORDERBOOK_HEATMAP_PALETTES.length - 1
        ? `  } else {`
        : `  } else if (${paletteExpr} == ${p}u) {`;
    blocks.push(header);
    blocks.push(buildPaletteStopBranch(stops, "vec3<f32>", "    "));
  }
  blocks.push("  }");
  return blocks.join("\n");
}
