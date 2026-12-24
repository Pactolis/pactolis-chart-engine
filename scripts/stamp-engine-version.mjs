// @ts-check
// Writes the package version into the built GPU diagnostics, so the `engine` field cannot
// drift from package.json. Runs at the end of `npm run build`. Importing package.json from
// the source instead would put its whole exports map into every host bundle.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** The version constant in `src/core/gpu/gpuDiagnostics.ts` as the compiler emits it. */
const PLACEHOLDER = 'const ENGINE_VERSION = "source";';

/**
 * @param {string} code built `gpuDiagnostics.js`
 * @param {string} version
 * @returns {string}
 */
export function stampEngineVersion(code, version) {
  if (code.split(PLACEHOLDER).length !== 2) throw new Error(`Expected exactly one ${PLACEHOLDER} in the built file`);
  return code.replace(PLACEHOLDER, () => `const ENGINE_VERSION = ${JSON.stringify(version)};`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = new URL("../", import.meta.url);
  const { version } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
  const target = new URL("dist/core/gpu/gpuDiagnostics.js", root);
  writeFileSync(target, stampEngineVersion(readFileSync(target, "utf8"), version));
}
