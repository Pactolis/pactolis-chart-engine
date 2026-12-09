import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(rootDir, "dist");
const staticImportPattern =
  /(?:^|[\r\n;])\s*(?:import\s+(?:[^"'`();]*?\s+from\s+)?|export\s+[^"'`();]*?\s+from\s+)["']([^"']+)["']/g;

function collectJsFiles(dir) {
  const files = [];
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectJsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".js")) files.push(full);
  }
  return files;
}

test("check-default-import-graph exports checkDefaultImportGraph", async () => {
  const gateMod = await import("../scripts/check-default-import-graph.mjs");
  assert.equal(typeof gateMod.checkDefaultImportGraph, "function");
});

test("dist/core/** contains zero static runtime imports resolving inside dist/features/**", () => {
  const coreDir = join(distDir, "core");
  const featuresPrefix = `${join(distDir, "features").replaceAll("\\", "/")}/`;
  const violations = [];
  for (const file of collectJsFiles(coreDir)) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(staticImportPattern)) {
      const specifier = match[1];
      if (!specifier.startsWith(".")) continue;
      const target = resolve(dirname(file), specifier).replaceAll("\\", "/");
      if (target.startsWith(featuresPrefix)) {
        violations.push(`${file.replaceAll("\\", "/")} -> ${target}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test("pure core helper modules and analysisDrawings OI requester setter exist", async () => {
  for (const rel of [
    "core/analysis/oiDeltaProfile.js",
    "core/orderbookHeatmap/paletteWgsl.js",
    "core/render/rgbaPixels.js",
  ]) {
    assert.ok(existsSync(join(distDir, rel)), `missing built core module: ${rel}`);
  }
  const analysisDrawingsMod = await import("../dist/core/render/analysisDrawings.js");
  assert.equal(typeof analysisDrawingsMod.configureAnalysisOpenInterestRequester, "function");
});
