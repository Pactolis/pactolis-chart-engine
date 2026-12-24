// @ts-check
// Build first; verify default entry static graphs exclude optional GPU modules and default-off
// feature modules,
// core/** has no static runtime imports into features/**, and registry.js loads built-ins on demand.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAst } from "vite";

const DEFAULT_DIST_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../dist");

const FORBIDDEN_DEFAULT_MODULES =
  /(?:^|\/)features\/chart\/heatmap\/gpu\/heatmap(?:Gpu)?(?:Renderer|Shaders)(?:\.js)?$|(?:^|\/)core\/gpu\/webgpu\/(?:webgpuDevice|webgpuSurface)(?:\.js)?$|(?:^|\/)features\/orderbook\/heatmapOverlay(?:\.js)?$/;

/**
 * Modules of features a default chart never uses (CE #574). They load with `import()` on first
 * use through `features/chart/optionalModules.js`, or for the drawing tools (CE #785) through
 * `features/drawings/extendedDrawingToolsLoader.js`, so they must not be in either default graph.
 */
const DEFAULT_OFF_MODULES =
  /(?:^|\/)(?:core\/analysis\/heikinAshi|features\/orderbook\/bookProfileController|features\/indicators\/higherTimeframeOhlc|features\/chart\/chartMemoryDiagnostics|features\/drawings\/(?:extendedDrawingTools|patternTools))(?:\.js)?$/;

// Tick, volume and range bar code (CE #533) loads on first use through the loader table in
// core/tradeBars/tradeBarModules.js; a time chart must not load it. barType.js (parsing the
// panel's saved bar type) and the loaders stay on the default graph.
const FORBIDDEN_TRADE_BAR_MODULES =
  /(?:^|\/)core\/tradeBars\/(?:tradeBarBuilder|tradeBarContract|tradeBarHistory|tradeBarSupport|barDuration)(?:\.js)?$|(?:^|\/)features\/chart\/ChartTradeBarController(?:\.js)?$|(?:^|\/)features\/indicators\/(?:tradeBarIndicatorGate|builtins\/barDuration)(?:\.js)?$/;

/** @typedef {{ staticSpecifiers: string[]; dynamicSpecifiers: string[] }} ModuleImports */

/** @type {Map<string, ModuleImports>} */
const parsedSources = new Map();

/**
 * The relative modules a source file imports, read from its syntax tree: minified syntax counts,
 * and text inside comments or strings does not (CE #702).
 * @param {string} source
 * @returns {ModuleImports}
 */
export function relativeImports(source) {
  const cached = parsedSources.get(source);
  if (cached) return cached;
  /** @type {ModuleImports} */
  const imports = { staticSpecifiers: [], dynamicSpecifiers: [] };
  /** @param {any} node */
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    const specifier = node.source?.value;
    if (typeof specifier === "string" && specifier.startsWith(".")) {
      (node.type === "ImportExpression" ? imports.dynamicSpecifiers : imports.staticSpecifiers).push(specifier);
    }
    for (const key in node) visit(node[key]);
  };
  visit(parseAst(source).body);
  parsedSources.set(source, imports);
  return imports;
}

/**
 * @param {string} source
 * @returns {string[]}
 */
function extractRelativeStaticSpecifiers(source) {
  return relativeImports(source).staticSpecifiers;
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function collectJsFiles(dir) {
  /** @type {string[]} */
  const files = [];
  if (!existsSync(dir)) return files;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectJsFiles(fullPath));
    else if (entry.isFile() && entry.name.endsWith(".js")) files.push(fullPath);
  }
  return files;
}

/**
 * @param {string} fullPath
 * @param {string} distDir
 * @returns {string}
 */
function toDistRelative(fullPath, distDir) {
  const normDist = distDir.replaceAll("\\", "/").replace(/\/+$/, "");
  const normFile = fullPath.replaceAll("\\", "/");
  return normFile.startsWith(`${normDist}/`) ? normFile.slice(normDist.length + 1) : normFile;
}

/**
 * @param {string[]} roots
 * @param {string} distDir
 * @param {{ shouldSkipEdge?: (fromRel: string, toRel: string) => boolean }} [edgeOptions]
 * @returns {{ modules: string[]; missing: string[] }}
 */
function traceStaticGraph(roots, distDir, edgeOptions) {
  const seen = new Set();
  const pending = [...roots];
  const missing = [];

  while (pending.length > 0) {
    const file = pending.pop();
    if (!file) continue;
    const resolvedFile = resolve(file);
    if (seen.has(resolvedFile)) continue;
    if (!existsSync(resolvedFile)) {
      missing.push(toDistRelative(resolvedFile, distDir));
      continue;
    }
    seen.add(resolvedFile);
    const fromRel = toDistRelative(resolvedFile, distDir);
    const source = readFileSync(resolvedFile, "utf8");
    for (const specifier of extractRelativeStaticSpecifiers(source)) {
      const target = resolve(dirname(resolvedFile), specifier);
      const toRel = toDistRelative(target, distDir);
      if (edgeOptions?.shouldSkipEdge?.(fromRel, toRel)) continue;
      pending.push(target);
    }
  }

  return {
    modules: [...seen].sort(),
    missing,
  };
}

/**
 * @returns {Promise<{ transform: (code: string, opts: { minify: boolean; loader: "js" }) => Promise<{ code: string }> } | null>}
 */
async function loadOptionalEsbuild() {
  try {
    // @ts-ignore Optional dev/transitive dependency; handled gracefully when absent.
    const mod = await import("esbuild");
    if (typeof mod?.transform === "function") return mod;
    if (typeof mod?.default?.transform === "function") return mod.default;
    return null;
  } catch {
    return null;
  }
}

/**
 * @param {string[]} modules
 * @param {Map<string, { rawBytes: number; minifiedBytes: number | null }>} metricCache
 * @param {{ transform: (code: string, opts: { minify: boolean; loader: "js" }) => Promise<{ code: string }> } | null} esbuild
 * @returns {Promise<{ moduleCount: number; rawBytes: number; minifiedBytes: number | null }>}
 */
async function measureModules(modules, metricCache, esbuild) {
  let rawBytes = 0;
  let minifiedBytes = esbuild ? 0 : null;

  for (const file of modules) {
    let cached = metricCache.get(file);
    if (!cached) {
      const source = readFileSync(file, "utf8");
      const raw = Buffer.byteLength(source, "utf8");
      let min = null;
      if (esbuild) {
        const res = await esbuild.transform(source, { minify: true, loader: "js" });
        min = Buffer.byteLength(res.code, "utf8");
      }
      cached = { rawBytes: raw, minifiedBytes: min };
      metricCache.set(file, cached);
    }
    rawBytes += cached.rawBytes;
    if (minifiedBytes !== null && cached.minifiedBytes !== null) {
      minifiedBytes += cached.minifiedBytes;
    } else {
      minifiedBytes = null;
    }
  }

  return {
    moduleCount: modules.length,
    rawBytes,
    minifiedBytes,
  };
}

/**
 * @param {{
 *   distDir?: string;
 *   quiet?: boolean;
 *   log?: (msg: string) => void;
 *   error?: (msg: string) => void;
 * }} [options]
 */
export async function checkDefaultImportGraph(options = {}) {
  const distDir = resolve(options.distDir ?? DEFAULT_DIST_DIR);
  const quiet = options.quiet === true;
  const log = quiet ? () => {} : (options.log ?? console.log);
  const logError = quiet ? () => {} : (options.error ?? console.error);

  /** @type {Array<{ entry: string; module: string }>} */
  const forbiddenViolations = [];
  /** @type {Array<{ from: string; to: string; specifier: string }>} */
  const coreToFeaturesViolations = [];
  /** @type {string[]} */
  const errors = [];

  const chartRuntimePath = join(distDir, "features/chart/ChartRuntime.js");
  const workerRuntimePath = join(distDir, "features/chart/worker/chartWorkerRuntime.js");
  const registryPath = join(distDir, "features/indicators/registry.js");

  const chartGraph = traceStaticGraph([chartRuntimePath], distDir);
  const workerGraph = traceStaticGraph([workerRuntimePath], distDir);

  for (const missingPath of chartGraph.missing) {
    errors.push(`Missing module in ChartRuntime static graph: ${missingPath}`);
  }
  for (const missingPath of workerGraph.missing) {
    errors.push(`Missing module in chartWorkerRuntime static graph: ${missingPath}`);
  }

  for (const [entryLabel, graph] of [
    ["features/chart/ChartRuntime.js", chartGraph],
    ["features/chart/worker/chartWorkerRuntime.js", workerGraph],
  ]) {
    for (const file of graph.modules) {
      const rel = toDistRelative(file, distDir);
      if (FORBIDDEN_DEFAULT_MODULES.test(rel)) {
        forbiddenViolations.push({ entry: entryLabel, module: rel });
        errors.push(`Forbidden optional GPU/heatmap module in ${entryLabel} static graph: ${rel}`);
      } else if (DEFAULT_OFF_MODULES.test(rel)) {
        forbiddenViolations.push({ entry: entryLabel, module: rel });
        errors.push(`Default-off module must not be in ${entryLabel} static graph (load it with import()): ${rel}`);
      }
      if (FORBIDDEN_TRADE_BAR_MODULES.test(rel)) {
        forbiddenViolations.push({ entry: entryLabel, module: rel });
        errors.push(`Trade-bar module (CE #533) in ${entryLabel} static graph, load it with import(): ${rel}`);
      }
    }
  }

  // A module that default code loads with `import()` is optional by design, whatever its name:
  // the lists above only add modules behind those loaders (CE #716).
  for (const [entryLabel, graph] of [
    ["features/chart/ChartRuntime.js", chartGraph],
    ["features/chart/worker/chartWorkerRuntime.js", workerGraph],
  ]) {
    const statics = new Set(graph.modules);
    for (const file of graph.modules) {
      for (const specifier of relativeImports(readFileSync(file, "utf8")).dynamicSpecifiers) {
        const target = resolve(dirname(file), specifier);
        const rel = toDistRelative(target, distDir);
        if (!statics.has(target) || forbiddenViolations.some((found) => found.entry === entryLabel && found.module === rel)) continue;
        forbiddenViolations.push({ entry: entryLabel, module: rel });
        errors.push(`${toDistRelative(file, distDir)} loads ${rel} with import(), but it is also in the ${entryLabel} static graph`);
      }
    }
  }

  // Enforce zero static runtime imports from dist/core/** into dist/features/**.
  const coreDir = join(distDir, "core");
  const featuresPrefix = `${join(distDir, "features").replaceAll("\\", "/")}/`;
  for (const coreFile of collectJsFiles(coreDir)) {
    const source = readFileSync(coreFile, "utf8");
    const fromRel = toDistRelative(coreFile, distDir);
    for (const specifier of extractRelativeStaticSpecifiers(source)) {
      const resolvedTarget = resolve(dirname(coreFile), specifier);
      const normTarget = resolvedTarget.replaceAll("\\", "/");
      if (normTarget.startsWith(featuresPrefix)) {
        const toRel = toDistRelative(resolvedTarget, distDir);
        coreToFeaturesViolations.push({ from: fromRel, to: toRel, specifier });
        errors.push(`Forbidden core -> features static import: ${fromRel} -> ${toRel} (${specifier})`);
      }
    }
  }

  // Track default entry sizes and any static built-in imports from the registry.
  const esbuild = await loadOptionalEsbuild();
  const metricCache = new Map();

  const chartMetrics = await measureModules(chartGraph.modules, metricCache, esbuild);
  const workerMetrics = await measureModules(workerGraph.modules, metricCache, esbuild);

  /** @type {string[]} */
  let staticIndicatorDirectFiles = [];
  if (existsSync(registryPath)) {
    const regSource = readFileSync(registryPath, "utf8");
    staticIndicatorDirectFiles = extractRelativeStaticSpecifiers(regSource)
      .map((spec) => resolve(dirname(registryPath), spec))
      .filter((abs) => toDistRelative(abs, distDir).startsWith("features/indicators/builtins/"))
      .sort();
  }
  for (const file of staticIndicatorDirectFiles) {
    errors.push(`Forbidden indicator registry static import: features/indicators/registry.js -> ${toDistRelative(file, distDir)}`);
  }

  const staticIndicatorClosure = traceStaticGraph(staticIndicatorDirectFiles, distDir);
  const skipStaticIndicatorsEdge = (fromRel, toRel) =>
    fromRel === "features/indicators/registry.js" && toRel.startsWith("features/indicators/builtins/");

  const chartWithoutStatic = traceStaticGraph([chartRuntimePath], distDir, {
    shouldSkipEdge: skipStaticIndicatorsEdge,
  });
  const workerWithoutStatic = traceStaticGraph([workerRuntimePath], distDir, {
    shouldSkipEdge: skipStaticIndicatorsEdge,
  });

  const chartWithoutSet = new Set(chartWithoutStatic.modules);
  const workerWithoutSet = new Set(workerWithoutStatic.modules);
  const chartExclusiveStaticModules = chartGraph.modules.filter((m) => !chartWithoutSet.has(m));
  const workerExclusiveStaticModules = workerGraph.modules.filter((m) => !workerWithoutSet.has(m));

  const directBuiltinMetrics = await measureModules(staticIndicatorDirectFiles, metricCache, esbuild);
  const closureBuiltinMetrics = await measureModules(staticIndicatorClosure.modules, metricCache, esbuild);
  const chartExclusiveMetrics = await measureModules(chartExclusiveStaticModules, metricCache, esbuild);
  const workerExclusiveMetrics = await measureModules(workerExclusiveStaticModules, metricCache, esbuild);

  for (const err of errors) logError(err);

  const fmtMin = (/** @type {number | null} */ bytes) =>
    bytes === null ? "n/a (esbuild unavailable)" : `${bytes} B`;

  log(
    `[import-graph] ChartRuntime.js: ${chartMetrics.moduleCount} modules, raw=${chartMetrics.rawBytes} B, esbuild-minified=${fmtMin(chartMetrics.minifiedBytes)}`,
  );
  log(
    `[import-graph] chartWorkerRuntime.js: ${workerMetrics.moduleCount} modules, raw=${workerMetrics.rawBytes} B, esbuild-minified=${fmtMin(workerMetrics.minifiedBytes)}`,
  );
  log(
    `[import-graph] registry.js static builtins (direct=${directBuiltinMetrics.moduleCount}, raw=${directBuiltinMetrics.rawBytes} B, esbuild-minified=${fmtMin(directBuiltinMetrics.minifiedBytes)}; full-closure=${closureBuiltinMetrics.moduleCount} modules, raw=${closureBuiltinMetrics.rawBytes} B, esbuild-minified=${fmtMin(closureBuiltinMetrics.minifiedBytes)})`,
  );
  log(
    `[import-graph] static-indicator-exclusive in ChartRuntime.js: ${chartExclusiveMetrics.moduleCount} modules, raw=${chartExclusiveMetrics.rawBytes} B, esbuild-minified=${fmtMin(chartExclusiveMetrics.minifiedBytes)}`,
  );
  log(
    `[import-graph] static-indicator-exclusive in chartWorkerRuntime.js: ${workerExclusiveMetrics.moduleCount} modules, raw=${workerExclusiveMetrics.rawBytes} B, esbuild-minified=${fmtMin(workerExclusiveMetrics.minifiedBytes)}`,
  );

  const ok = errors.length === 0;
  if (ok) {
    log(
      `Default import graph gate OK (ChartRuntime=${chartMetrics.moduleCount}, chartWorkerRuntime=${workerMetrics.moduleCount}, core->features=0)`,
    );
  }

  return {
    ok,
    errors,
    forbiddenViolations,
    coreToFeaturesViolations,
    entries: {
      chartRuntime: { ...chartMetrics, modules: chartGraph.modules.map((m) => toDistRelative(m, distDir)) },
      chartWorkerRuntime: { ...workerMetrics, modules: workerGraph.modules.map((m) => toDistRelative(m, distDir)) },
    },
    staticIndicators: {
      directBuiltins: directBuiltinMetrics,
      closure: closureBuiltinMetrics,
      chartRuntimeExclusive: chartExclusiveMetrics,
      workerRuntimeExclusive: workerExclusiveMetrics,
    },
  };
}

const isMainModule =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  const result = await checkDefaultImportGraph();
  if (!result.ok) process.exitCode = 1;
}
