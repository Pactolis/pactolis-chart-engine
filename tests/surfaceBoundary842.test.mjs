// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { pageAccesses } from "./support/surfaceBoundary.mjs";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

/** The page side of the boundary. Anything else in `src` has to run in a worker, too. */
const PAGE_FILES = new Set([
  "core/surface/domSurface.ts",
  "features/chart/chartDomSurface.ts",
  "features/chart/engineWorker/engineWorkerHost.ts",
  "features/indicators/indicatorDomSurface.ts",
]);

/** Shared by both places, so nothing in them may ask which one it is. */
const ENGINE_FILES = ["features/chart/ChartRuntime.ts", "features/chart/ChartSession.ts", "features/chart/ChartInputController.ts"];

const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .map((file) => file.replaceAll("\\", "/"))
  .filter((file) => file.endsWith(".ts") && !file.endsWith(".d.ts"));

test("CE #842: only the page side of the surface boundary touches document, window or createElement", () => {
  assert.ok(sources.length > 100, "the engine's sources were found");
  const outside = sources
    .filter((file) => !PAGE_FILES.has(file))
    .flatMap((file) => pageAccesses(file, readFileSync(SRC + file, "utf8")).map(({ line, what }) => `src/${file}:${line} ${what}`));
  assert.deepEqual(outside, [], "ask the surface instead; see src/core/surface/surfaceRealm.ts");
  for (const file of PAGE_FILES) assert.ok(sources.includes(file), `${file} is still there`);
});

test("CE #842: the engine does not know whether it runs in a worker", () => {
  for (const file of ENGINE_FILES) {
    const source = readFileSync(SRC + file, "utf8");
    assert.doesNotMatch(source, /WorkerGlobalScope|installedRealm|from "[^"]*engineWorker\//, file);
  }
});

test("the scan finds page access however it is written, and leaves names and types alone", () => {
  const found = (/** @type {string} */ source) => pageAccesses("sample.ts", source).map(({ what }) => what);
  assert.deepEqual(found("document.title;"), ["document"]);
  assert.deepEqual(found("typeof window === 'undefined';"), ["window"]);
  assert.deepEqual(found("globalThis.document;"), ["document"]);
  assert.deepEqual(found("canvas.ownerDocument.createElement('canvas');").sort(), [".createElement", ".ownerDocument"]);
  assert.deepEqual(found("const { ownerDocument } = canvas;"), ["{ ownerDocument }"]);
  assert.deepEqual(found("function f() { return () => document; }"), ["document"]);

  assert.deepEqual(found("function f(window: { from: number }) { return window.from; }"), []);
  assert.deepEqual(found("const { window } = options; use(window);"), []);
  assert.deepEqual(found("const range = { window: 14 }; range.window;"), []);
  assert.deepEqual(found("let doc: Document | null = null; // document"), []);
});
