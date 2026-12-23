// @ts-check
// Every public entry point in package.json must exist in the built package and
// load in plain Node with no host wiring, and every source module must be either public
// or listed as internal. Run after `npm run build`.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Entry points hosts cannot work without; an accidentally emptied exports map fails on these. */
const REQUIRED_EXPORTS = ["./features/chart/ChartRuntime", "./features/chart/worker/chartWorkerRuntime"];

/**
 * Compares the public exports map with the source modules.
 * @param {Record<string, unknown>} exportsMap
 * @param {readonly string[]} sourceModules paths under `src/`, without extension
 * @param {readonly string[]} internalModules same form
 * @returns {string[]} problems
 */
export function exportCoverageProblems(exportsMap, sourceModules, internalModules) {
  const problems = REQUIRED_EXPORTS.filter((entry) => !(entry in exportsMap)).map((entry) => `${entry}: required export is missing`);
  const published = new Set(
    Object.values(exportsMap)
      .map((target) => /** @type {{ default?: string } | string} */ (target))
      .map((target) => (typeof target === "string" ? target : target.default ?? ""))
      .map((file) => file.replace(/^\.\/dist\//, "").replace(/\.js$/, "")),
  );
  const internal = new Set(internalModules);
  const sources = new Set(sourceModules);
  for (const module of sources) {
    if (published.has(module) && internal.has(module)) problems.push(`${module}: exported and listed in internal-modules.json`);
    if (!published.has(module) && !internal.has(module)) {
      problems.push(`${module}: add it to package.json exports, or to scripts/internal-modules.json if hosts must not import it`);
    }
  }
  for (const module of internal) {
    if (!sources.has(module)) problems.push(`${module}: listed in internal-modules.json but not in src`);
  }
  return problems;
}

async function main() {
  const root = new URL("../", import.meta.url);
  const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  const sourceModules = readdirSync(new URL("src", root), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".d.ts"))
    .map((file) => file.replaceAll("\\", "/").slice(0, -3));
  const internalModules = JSON.parse(readFileSync(new URL("scripts/internal-modules.json", root), "utf8"));
  const problems = exportCoverageProblems(pkg.exports ?? {}, sourceModules, internalModules);
  for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
    if (typeof target === "string") {
      if (!existsSync(new URL(target, root))) problems.push(`${subpath}: missing ${target}`);
      continue;
    }
    for (const file of [target.types, target.default]) {
      if (!existsSync(new URL(file, root))) problems.push(`${subpath}: missing ${file}`);
    }
    try {
      await import(`${pkg.name}/${subpath.slice(2)}`);
    } catch (error) {
      problems.push(`${subpath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
    return;
  }
  console.log(`${Object.keys(pkg.exports).length} exports OK, ${internalModules.length} internal modules`);
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) await main();
