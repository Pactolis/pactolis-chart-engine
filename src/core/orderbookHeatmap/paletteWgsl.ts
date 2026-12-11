// Compatibility surface for the palette helpers that `heatmapModel` re-exports.
// Palettes are data in `heatmapPalette.ts` (CE #540): shaders read a LUT
// texture and no longer embed per-palette branches. The two branch builders
// below stay only so existing named exports keep resolving; nothing in the
// engine calls them.
import {
  ORDERBOOK_HEATMAP_PALETTES,
  resolveOrderbookHeatmapPalette,
  type OrderbookHeatmapPalette,
} from "./settings.js";
import { HEATMAP_PALETTE_STOPS_BY_ID, type HeatmapColorStop } from "./heatmapPalette.js";

export { HEATMAP_PALETTE_STOPS_BY_ID, type HeatmapColorStop } from "./heatmapPalette.js";

/** Index of a built-in palette in `ORDERBOOK_HEATMAP_PALETTES`; unknown names resolve to the default. */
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

function buildBranches(
  vec3Ctor: "vec3" | "vec3<f32>",
  condition: (index: number) => string,
): string {
  const blocks: string[] = [];
  for (let p = 0; p < ORDERBOOK_HEATMAP_PALETTES.length; p++) {
    const stops = HEATMAP_PALETTE_STOPS_BY_ID[ORDERBOOK_HEATMAP_PALETTES[p]];
    const header = p === 0
      ? `  if (${condition(0)}) {`
      : p === ORDERBOOK_HEATMAP_PALETTES.length - 1
        ? `  } else {`
        : `  } else if (${condition(p)}) {`;
    blocks.push(header);
    blocks.push(buildPaletteStopBranch(stops, vec3Ctor, "    "));
  }
  blocks.push("  }");
  return blocks.join("\n");
}

/**
 * @deprecated Shaders read the palette from a LUT texture (CE #540). Kept
 * only for the existing export; the engine no longer calls it.
 */
export function buildHeatmapPaletteGlslBranch(): string {
  return buildBranches("vec3", (p) => `u_palette == ${p}`);
}

/**
 * @deprecated Shaders read the palette from a LUT texture (CE #540). Kept
 * only for the existing export; the engine no longer calls it.
 */
export function buildHeatmapPaletteWgslBranch(paletteExpr: string): string {
  return buildBranches("vec3<f32>", (p) => `${paletteExpr} == ${p}u`);
}
