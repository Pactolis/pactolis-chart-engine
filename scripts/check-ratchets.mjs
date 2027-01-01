// @ts-check
// AST-based, decrease-only ratchet gates for TypeScript sources under `src/` (CE #856).
//
// Why `parseAst` from `vite`:
//   This repository uses TypeScript 7 (native compiler), which does not ship `lib/typescript.js`.
//   `vite` is already a devDependency and exposes an AST parser with `{ lang: "ts" }`, already used
//   by `scripts/check-default-import-graph.mjs`.
//
// Counting method:
//   - Scans all `.ts` files under `src/` (skipping `.d.ts` declaration files).
//   - Counts `TSNonNullExpression` nodes (`expr!`), ignoring comments, strings, `!x`, and `!==`.
//   - Counts double casts `as unknown as T` (`TSAsExpression` whose `expression` is a
//     `TSAsExpression` targeting `TSUnknownKeyword`), ignoring comments and strings.
//   - Counts lines per file using `/\r?\n/` (excluding the trailing empty segment after a final
//     newline so LF and CRLF yield identical counts).
//
// Ceiling / allowlist policy:
//   - Ceilings may ONLY decrease in normal feature/bugfix PRs.
//   - Any new file must stay <= LARGE_FILE_THRESHOLD (500 lines).
//   - Raising any ceiling or adding a file to FILE_LINE_CEILINGS requires a dedicated PR with an
//     explicit justification explaining why the exception cannot be avoided.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseAst } from "vite";

const DEFAULT_ROOT_DIR = resolve(dirnameFromUrl(import.meta.url), "..");

export const MAX_NON_NULL_ASSERTIONS = 899;
export const MAX_DOUBLE_UNKNOWN_CASTS = 38;
export const LARGE_FILE_THRESHOLD = 500;

/** @type {Readonly<Record<string, number>>} */
export const FILE_LINE_CEILINGS = Object.freeze({
  "src/features/chart/worker/chartWorkerRuntime.ts": 3105,
  "src/features/orderbook/heatmapOverlay.ts": 2826,
  "src/features/chart/ChartRuntime.ts": 2671,
  "src/features/chart/pipeline/historyLoad.ts": 2536,
  "src/core/model/footprint.ts": 2409,
  "src/core/gpu/webgpu/webgpuNativeScenePipeline.ts": 2199,
  "src/features/drawings/drawingPrimitives.ts": 2103,
  "src/core/gpu/webgpu/webgpuNativeHeatmapPipeline.ts": 1940,
  "src/core/render/footprintRenderer.ts": 1749,
  "src/features/indicators/builtins/whaleVsCrowd.ts": 1617,
  "src/features/indicators/IndicatorManager.ts": 1589,
  "src/features/chart/worker/workerRuntimeAdapter.ts": 1497,
  "src/features/indicators/builtins/fundingRegime.ts": 1485,
  "src/features/chart/ChartSession.ts": 1425,
  "src/features/chart/ChartInputController.ts": 1407,
  "src/features/drawings/patternTools.ts": 1365,
  "src/features/orderbook/heatmapScreenRaster.ts": 1351,
  "src/features/chart/ChartHeatmapGpuCoordinator.ts": 1324,
  "src/core/analysis/tpoProfile.ts": 1252,
  "src/features/indicators/builtins/crossExchangeOpenInterest.ts": 1248,
  "src/features/orderbook/heatmapModel.ts": 1228,
  "src/features/chart/heatmap/gpu/heatmapGpuRenderer.ts": 1227,
  "src/core/render/overlay/tpoPaintHelpers.ts": 1213,
  "src/features/indicators/builtins/liveTradeBubbles.ts": 1185,
  "src/features/indicators/builtins/volumeProfile.ts": 1161,
  "src/features/indicators/builtins/optionsExpectedMove.ts": 1126,
  "src/features/chart/ChartHistoryController.ts": 1117,
  "src/core/render/analysisDrawings.ts": 1077,
  "src/core/gpu/webgpu/webgpuSurface.ts": 1074,
  "src/core/gpu/webgpu/webgpuNativeGlyphPipeline.ts": 1036,
  "src/features/chart/LiveTradeRepairController.ts": 1005,
  "src/features/chart/ChartDataPipeline.ts": 959,
  "src/features/chart/worker/workerProtocol.ts": 955,
  "src/core/analysis/orderFlowProfile.ts": 940,
  "src/features/chart/heatmap/gpu/heatmapGpuTextureScene.ts": 878,
  "src/features/indicators/builtins/liquidationProfile.ts": 874,
  "src/features/indicators/builtins/newMoney.ts": 863,
  "src/core/gpu/webgpu/webgpuNativeSceneShaders.ts": 826,
  "src/features/indicators/builtins/liquidations.ts": 813,
  "src/features/orderbook/bookProfile.ts": 793,
  "src/core/render/overlay.ts": 788,
  "src/features/drawings/drawingState.ts": 769,
  "src/core/analysis/calc/ta.ts": 743,
  "src/core/analysis/structuralSwings.ts": 727,
  "src/core/analysis/oiDeltaProfile.ts": 718,
  "src/features/chart/analysisSnapshot.ts": 708,
  "src/core/analysis/tpoOrderFlowProfile.ts": 698,
  "src/core/render/overlay/annotationRenderer.ts": 680,
  "src/features/indicators/builtins/barStats.ts": 676,
  "src/core/gpu/selectBackend.ts": 662,
  "src/core/render/overlay/footprintTextStripCache.ts": 644,
  "src/features/drawings/drawingGestures.ts": 634,
  "src/features/drawings/extendedDrawingTools.ts": 614,
  "src/core/chartLocaleFallbacks.ts": 610,
  "src/features/chart/heatmap/canvas/heatmapCellRasterCache.ts": 606,
  "src/features/indicators/builtins/futuresPositioning.ts": 603,
  "src/features/indicators/builtins/cvd.ts": 579,
  "src/core/render/axisLayerCache.ts": 574,
  "src/core/render/overlay/tpoProfileCache.ts": 573,
  "src/features/indicators/builtins/swingMap.ts": 538,
  "src/features/chart/engineWorker/engineWorkerHost.ts": 525,
  "src/features/drawings/patternOrderflow.ts": 521,
  "src/features/indicators/builtins/vwapIndicator.ts": 520,
  "src/core/gpu/webgpu/webgpuDevice.ts": 516,
});

/** @param {string} url */
function dirnameFromUrl(url) {
  return resolve(fileURLToPath(url), "..");
}

/**
 * Counts lines independently of LF/CRLF endings.
 * @param {string} source
 * @returns {number}
 */
export function countLines(source) {
  if (source.length === 0) return 0;
  const lines = source.split(/\r?\n/);
  return lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
}

/**
 * Counts `TSNonNullExpression` (`!`) and `as unknown as T` double-cast AST nodes in one TS file.
 * @param {string} source
 * @param {string} [filePath]
 * @returns {{ nonNullAssertions: number; doubleUnknownCasts: number; lines: number }}
 */
export function analyzeTypeScriptSource(source, filePath = "input.ts") {
  const ast = parseAst(source, { lang: "ts" }, filePath);
  let nonNullAssertions = 0;
  let doubleUnknownCasts = 0;
  /** @type {WeakSet<object>} */
  const seen = new WeakSet();

  /** @param {any} node */
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (node.type === "TSNonNullExpression") {
      nonNullAssertions++;
    } else if (
      node.type === "TSAsExpression"
      && node.expression?.type === "TSAsExpression"
      && node.expression.typeAnnotation?.type === "TSUnknownKeyword"
    ) {
      doubleUnknownCasts++;
    }
    for (const key in node) {
      if (key === "start" || key === "end" || key === "loc" || key === "range") continue;
      visit(node[key]);
    }
  };

  visit(ast);
  return { nonNullAssertions, doubleUnknownCasts, lines: countLines(source) };
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function collectTypeScriptFiles(dir) {
  /** @type {string[]} */
  const files = [];
  if (!existsSync(dir)) return files;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectTypeScriptFiles(fullPath));
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) files.push(fullPath);
  }
  return files;
}

/**
 * Scans all `.ts` files under `rootDir/src` (excluding `.d.ts`).
 * @param {string} rootDir
 */
export function scanSourceRatchets(rootDir = DEFAULT_ROOT_DIR) {
  const srcDir = join(rootDir, "src");
  let nonNullAssertions = 0;
  let doubleUnknownCasts = 0;
  /** @type {Record<string, number>} */
  const fileLines = {};
  const files = collectTypeScriptFiles(srcDir);

  for (const file of files) {
    const rel = relative(rootDir, file).replaceAll("\\", "/");
    const metrics = analyzeTypeScriptSource(readFileSync(file, "utf8"), file);
    nonNullAssertions += metrics.nonNullAssertions;
    doubleUnknownCasts += metrics.doubleUnknownCasts;
    fileLines[rel] = metrics.lines;
  }

  return { fileCount: files.length, nonNullAssertions, doubleUnknownCasts, fileLines };
}

/**
 * Evaluates measured ratchet metrics against decrease-only ceilings.
 * @param {{ nonNullAssertions: number; doubleUnknownCasts: number; fileLines: Record<string, number> }} metrics
 * @param {{
 *   maxNonNullAssertions?: number;
 *   maxDoubleUnknownCasts?: number;
 *   largeFileThreshold?: number;
 *   fileLineCeilings?: Readonly<Record<string, number>>;
 * }} [ceilings]
 * @returns {string[]} problems
 */
export function evaluateRatchets(metrics, ceilings = {}) {
  const maxNonNull = ceilings.maxNonNullAssertions ?? MAX_NON_NULL_ASSERTIONS;
  const maxDouble = ceilings.maxDoubleUnknownCasts ?? MAX_DOUBLE_UNKNOWN_CASTS;
  const threshold = ceilings.largeFileThreshold ?? LARGE_FILE_THRESHOLD;
  const lineCeilings = ceilings.fileLineCeilings ?? FILE_LINE_CEILINGS;
  /** @type {string[]} */
  const problems = [];

  if (metrics.nonNullAssertions > maxNonNull) {
    problems.push(`TSNonNullExpression count increased: ${metrics.nonNullAssertions} > ceiling ${maxNonNull}`);
  }
  if (metrics.doubleUnknownCasts > maxDouble) {
    problems.push(`Double cast (\`as unknown as\`) count increased: ${metrics.doubleUnknownCasts} > ceiling ${maxDouble}`);
  }

  for (const [file, lines] of Object.entries(metrics.fileLines).sort(([a], [b]) => a.localeCompare(b))) {
    const ceiling = Object.hasOwn(lineCeilings, file) ? lineCeilings[file] : undefined;
    if (ceiling !== undefined) {
      if (lines > ceiling) problems.push(`${file}: ${lines} lines > ceiling ${ceiling}`);
    } else if (lines > threshold) {
      problems.push(`${file}: ${lines} lines > ${threshold}-line limit for unlisted files`);
    }
  }

  return problems;
}

function main() {
  const metrics = scanSourceRatchets(DEFAULT_ROOT_DIR);
  const problems = evaluateRatchets(metrics);
  if (problems.length > 0) {
    console.error("Ratchet gate failed:");
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `Ratchets OK (files=${metrics.fileCount}, nonNull=${metrics.nonNullAssertions}/${MAX_NON_NULL_ASSERTIONS}, `
    + `doubleUnknownCast=${metrics.doubleUnknownCasts}/${MAX_DOUBLE_UNKNOWN_CASTS}, `
    + `largeFileCeilings=${Object.keys(FILE_LINE_CEILINGS).length})`,
  );
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  main();
}
