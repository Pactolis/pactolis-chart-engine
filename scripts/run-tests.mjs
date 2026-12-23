// @ts-check
// `node --test` gained isolation control under two different spellings: Node 22
// only accepts `--experimental-test-isolation`, Node 23+ only accepts
// `--test-isolation`. Hard-coding either one breaks `npm test` on the other half
// of the supported `engines` range, so resolve it from the running interpreter.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const MODERN_ISOLATION_MAJOR = 23;

/** @param {string} version */
export function isolationFlag(version) {
  const major = Number.parseInt(String(version).replace(/^v/, "").split(".")[0] ?? "", 10);
  if (!Number.isInteger(major)) throw new Error(`UNRECOGNIZED_NODE_VERSION:${version}`);
  return major >= MODERN_ISOLATION_MAJOR ? "--test-isolation=none" : "--experimental-test-isolation=none";
}

/**
 * The files one test pattern selects. `node --test` exits 0 when a glob matches nothing, so
 * the wrapper resolves patterns itself. Supports `*` and `**`, the forms package.json uses.
 * @param {string} pattern
 * @param {string} [root]
 * @returns {string[]}
 */
export function matchTestFiles(pattern, root = process.cwd()) {
  const normalized = pattern.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!normalized.includes("*")) return existsSync(resolve(root, normalized)) ? [normalized] : [];
  const segments = normalized.split("/");
  const base = segments.slice(0, segments.findIndex((segment) => segment.includes("*"))).join("/");
  if (!existsSync(resolve(root, base))) return [];
  const source = normalized
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\/|\*/g, (glob) => (glob === "*" ? "[^/]*" : "(?:.*/)?"));
  const expression = new RegExp(`^${source}$`);
  return readdirSync(resolve(root, base), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `${entry.parentPath}/${entry.name}`.replaceAll("\\", "/").slice(resolve(root).length + 1))
    .filter((file) => expression.test(file))
    .sort();
}

// Importing this file (unit tests do) runs nothing. The real path is compared so that a start
// through a symlink still counts as a direct run instead of exiting 0 without tests.
function isMain() {
  return process.argv[1] !== undefined && existsSync(process.argv[1]) &&
    pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
}

if (isMain()) {
  const patterns = process.argv.slice(2);
  if (!patterns.length) throw new Error("MISSING_TEST_PATTERN");
  const files = new Set();
  for (const pattern of patterns) {
    const matches = matchTestFiles(pattern);
    if (!matches.length) throw new Error(`NO_TEST_FILES_MATCH:${pattern}`);
    for (const file of matches) files.add(file);
  }
  // Node 25+ exposes a global `localStorage` that warns on first access unless
  // --localstorage-file is set. Unit tests model a storage-less environment
  // (and install their own fakes where storage matters), so turn it off instead
  // of letting the first module that probes storage print an ExperimentalWarning.
  // The preload stands in for the host application's engine wiring.
  const preload = pathToFileURL(resolve("tests/support/testWiring.mjs")).href;
  const child = spawn(
    process.execPath,
    ["--test", "--test-force-exit", "--no-experimental-webstorage", "--import", preload, isolationFlag(process.version), ...files],
    { stdio: "inherit" },
  );
  child.on("exit", (code, signal) => {
    process.exit(signal ? 1 : code ?? 1);
  });
}
