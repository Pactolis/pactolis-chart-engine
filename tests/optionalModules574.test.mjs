// CE #574: modules of default-off features load on first use through one catalog and one loader
// table, in the main-thread runtime and in the worker runtime alike.
//
// Unit tests share one process, so a test that needs a module unloaded first forgets it with
// `overrideOptionalModuleLoaderForTest(key, null)`.
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { checkDefaultImportGraph } from "../scripts/check-default-import-graph.mjs";
import {
  OPTIONAL_MODULE_CATALOG,
  loadOptionalModule,
  loadedOptionalModule,
  optionalModuleStates,
  overrideOptionalModuleLoaderForTest,
  requestOptionalModule,
} from "../dist/features/chart/optionalModules.js";
import { installHeikinAshi, loadedHeikinAshiFor } from "../dist/core/analysis/heikinAshiSlot.js";
import { heikinAshiFor } from "../dist/core/analysis/heikinAshi.js";
import {
  peekHigherTimeframeCandles,
  resetHigherTimeframeCandlesForTests,
} from "../dist/features/indicators/higherTimeframeOhlc.js";
import { ChartChange } from "../dist/core/render/scene/chartScene.js";
import {
  configureOrderbookHeatmapSettingsSource,
  orderbookHeatmapSettingsSource,
} from "../dist/features/orderbook/heatmapSettingsSource.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";
import { mountRuntimeForTest } from "./support/mountedChartRuntime.mjs";

const distDir = join(dirname(fileURLToPath(import.meta.url)), "../dist");
const MARKET = "BINANCE_FUTURES:btcusdt";
const MINUTE = 60_000;
const T0 = Date.UTC(2026, 11, 1);
const KEYS = OPTIONAL_MODULE_CATALOG.map((entry) => entry.key);
const DEFAULT_OFF_PATHS = [
  "core/analysis/heikinAshi.js",
  "features/orderbook/bookProfileController.js",
  "features/indicators/higherTimeframeOhlc.js",
  "features/chart/chartMemoryDiagnostics.js",
];

function makeBar(i, open, high, low, close) {
  return {
    startTime: T0 + i * MINUTE,
    open,
    high,
    low,
    close,
    volume: 10,
    delta: close >= open ? 2 : -2,
    count: 3,
    cells: new Map([[Math.round(close), { priceBin: Math.round(close), buyVol: 6, sellVol: 4 }]]),
    hasRef: true,
    completeness: "complete",
  };
}

function makeBars(count = 30) {
  return Array.from({ length: count }, (_, i) => makeBar(i, 100 + (i % 7), 112 + (i % 5), 90 - (i % 3), 101 + (i % 11)));
}

function makeRecordedCanvas(width = 640, height = 360) {
  const ctx = {
    canvas: null,
    font: "",
    globalAlpha: 1,
    lineWidth: 1,
    textAlign: "left",
    textBaseline: "middle",
    fillStyle: "",
    strokeStyle: "",
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    save() {}, restore() {}, setTransform() {}, clearRect() {}, rect() {}, clip() {},
    beginPath() {}, moveTo() {}, lineTo() {}, setLineDash() {}, stroke() {}, fill() {},
    fillRect() {}, strokeRect() {}, fillText() {},
    measureText(text) { return { width: String(text).length * 6 }; },
    drawImage() {},
  };
  const canvas = {
    width,
    height,
    ownerDocument: { createElement: () => makeRecordedCanvas(width, height).canvas },
    getContext: () => ctx,
  };
  ctx.canvas = canvas;
  return { ctx, canvas };
}

function makePortPair() {
  const listenersA = new Set();
  const listenersB = new Set();
  const portA = {
    postMessage(msg) { for (const fn of listenersB) fn({ data: msg }); },
    addEventListener(type, fn) { if (type === "message") listenersA.add(fn); },
    removeEventListener(type, fn) { if (type === "message") listenersA.delete(fn); },
  };
  const portB = {
    postMessage(msg) { for (const fn of listenersA) fn({ data: msg }); },
    addEventListener(type, fn) { if (type === "message") listenersB.add(fn); },
    removeEventListener(type, fn) { if (type === "message") listenersB.delete(fn); },
  };
  return { portA, portB };
}

async function mountWorker(t, panelId) {
  const mainPorts = makePortPair();
  const historyPorts = makePortPair();
  // A worker runtime wraps the source it finds as its fallback. Let it find the one this suite
  // started with, not the "off" source of a main-thread mount, so later files see no change.
  const current = currentHeatmapSource();
  configureOrderbookHeatmapSettingsSource(heatmapSourceBeforeSuite);
  const runtime = new ChartWorkerPanelRuntime({
    panelId,
    marketId: MARKET,
    backendPreference: "canvas2d",
    createScratchCanvas: () => makeRecordedCanvas().canvas,
  });
  if (current && current !== heatmapSourceBeforeSuite) configureOrderbookHeatmapSettingsSource(current);
  runtime.attachPorts({ mainPort: mainPorts.portB, historyPort: historyPorts.portB });
  const bridge = new WorkerChartHostBridge({ panelId, marketId: MARKET });
  bridge.attachPorts({ mainPort: mainPorts.portA });
  bridge.sendInit(
    [
      { role: "gpu-scene", zIndex: 0, width: 640, height: 360, dpr: 1 },
      { role: "annotation", zIndex: 1, width: 640, height: 360, dpr: 1 },
      { role: "interaction", zIndex: 2, width: 640, height: 360, dpr: 1 },
    ],
    { width: 640, height: 360, dpr: 1 },
    { backendPreference: "canvas2d" },
  );
  await runtime.waitUntilReady();
  t.after(() => {
    runtime.dispose();
    bridge.dispose();
  });
  return { runtime, bridge };
}

function currentHeatmapSource() {
  try { return orderbookHeatmapSettingsSource(); } catch { return null; }
}

// Main-thread mounts use an "off" heatmap source and worker runtimes install their own; the
// suite puts back the source it found, so files that run after this one see no difference.
let heatmapSourceBeforeSuite = null;

function useHeatmapOff() {
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({
      mode: "off", unit: "usd", bucketStep: 0,
      single: { usd: 1, btc: 1 }, aggregated: { usd: 1, btc: 1 },
    }),
    onChange: () => () => {},
  });
}

function mountMain(t, panelState = {}) {
  useHeatmapOff();
  return mountRuntimeForTest(t, {
    market: MARKET,
    priceStep: 1,
    bars: makeBars(),
    panelState: { market: MARKET, timeframe: "1m", ...panelState },
  });
}

async function settle(rounds = 6) {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
}

const DIRECT_LOADERS = {
  "heikin-ashi": () => import("../dist/core/analysis/heikinAshi.js").then((module) => {
    installHeikinAshi(module.heikinAshiFor);
    return module;
  }),
  "higher-timeframe-ohlc": () => import("../dist/features/indicators/higherTimeframeOhlc.js"),
};

/** A loader that waits for `release()`, then loads the real module; restored after the test. */
function gateLoader(t, key) {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  overrideOptionalModuleLoaderForTest(key, () => gate.then(DIRECT_LOADERS[key]));
  t.after(() => overrideOptionalModuleLoaderForTest(key, null));
  return () => release();
}

function failingLoader(t, key, message) {
  overrideOptionalModuleLoaderForTest(key, () => Promise.reject(new Error(message)));
  t.after(() => overrideOptionalModuleLoaderForTest(key, null));
}

describe("CE#574 optional modules", () => {
  before(() => { heatmapSourceBeforeSuite = currentHeatmapSource(); });
  after(() => configureOrderbookHeatmapSettingsSource(heatmapSourceBeforeSuite));

  test("CE#574 a default chart loads none of the default-off modules, main thread and worker", async (t) => {
    for (const key of KEYS) overrideOptionalModuleLoaderForTest(key, null);
    const mounted = await mountMain(t);
    await mounted.settle?.();
    const worker = await mountWorker(t, "ce574-default");
    worker.bridge.sendStateUpdate({ chartType: "footprint" });
    await settle();
    assert.equal(worker.runtime.renderNow(), true);
    for (const key of KEYS) {
      assert.deepEqual(optionalModuleStates()[key], { loaded: false, loading: false, failures: 0 }, `${key} stays unloaded`);
    }
    assert.equal(loadedHeikinAshiFor({ length: 0 }), null);
  });

  test("CE#574 the default entry graphs leave the four modules out, and the gate rejects them", async () => {
    const result = await checkDefaultImportGraph({ distDir, quiet: true });
    assert.equal(result.ok, true, result.errors.join("; "));
    for (const entry of [result.entries.chartRuntime, result.entries.chartWorkerRuntime]) {
      for (const path of DEFAULT_OFF_PATHS) assert.equal(entry.modules.includes(path), false, `${path} is not in the default graph`);
      assert.ok(entry.modules.includes("features/chart/optionalModules.js"), "the loader table is");
    }
    assert.deepEqual(OPTIONAL_MODULE_CATALOG.map((entry) => `${entry.path}.js`), DEFAULT_OFF_PATHS);

    for (const [entry, path] of [
      ["features/chart/ChartRuntime.js", "core/analysis/heikinAshi.js"],
      ["features/chart/worker/chartWorkerRuntime.js", "features/indicators/higherTimeframeOhlc.js"],
    ]) {
      const tempDist = mkdtempSync(join(tmpdir(), "ce574-gate-"));
      try {
        const fromDir = dirname(entry);
        const relative = join(fromDir.split("/").map(() => "..").join("/"), path);
        const files = {
          "features/chart/ChartRuntime.js": "export const chart = 1;\n",
          "features/chart/worker/chartWorkerRuntime.js": "export const worker = 1;\n",
          "features/indicators/registry.js": "export const registry = {};\n",
          [path]: "export const optional = 1;\n",
        };
        files[entry] = `import { optional } from "${relative}";\nexport const value = optional;\n`;
        for (const [rel, content] of Object.entries(files)) {
          mkdirSync(dirname(join(tempDist, rel)), { recursive: true });
          writeFileSync(join(tempDist, rel), content, "utf8");
        }
        const gate = await checkDefaultImportGraph({ distDir: tempDist, quiet: true });
        assert.equal(gate.ok, false);
        assert.deepEqual(gate.forbiddenViolations, [{ entry, module: path }]);
        assert.match(gate.errors.join("\n"), /Default-off module must not be in/);
      } finally {
        rmSync(tempDist, { recursive: true, force: true });
      }
    }
  });

  test("CE#574 Heikin Ashi on the main thread: real candles until the module arrives, then a redraw", async (t) => {
    const release = gateLoader(t, "heikin-ashi");
    const mounted = await mountMain(t, { chartType: "candlestick", candleStyle: "heikin-ashi" });
    const { runtime } = mounted;
    const series = runtime.pipeline.series;
    assert.ok(series.length > 0);
    assert.equal(optionalModuleStates()["heikin-ashi"].loading, true, "the panel option started the load");
    assert.equal(loadedHeikinAshiFor(series), null, "candles draw from the real OHLC meanwhile");

    const invalidations = [];
    const invalidate = runtime.session.invalidate.bind(runtime.session);
    runtime.session.invalidate = (changes) => { invalidations.push(changes); return invalidate(changes); };
    release();
    await settle();
    assert.ok(loadedOptionalModule("heikin-ashi"));
    assert.ok(invalidations.some((changes) => (changes & ChartChange.Style) !== 0), "the next frame redraws with HA");
    assert.deepEqual(
      Array.from({ length: series.length }, (_, i) => loadedHeikinAshiFor(series).at(i)),
      Array.from({ length: series.length }, (_, i) => heikinAshiFor(series).at(i)),
      "the drawn values are the module's own",
    );
  });

  test("CE#574 Heikin Ashi in the worker: the same table loads it and the worker redraws", async (t) => {
    overrideOptionalModuleLoaderForTest("heikin-ashi", null);
    assert.equal(loadedHeikinAshiFor({ length: 0 }), null, "slot emptied for this test");
    const release = gateLoader(t, "heikin-ashi");
    const { runtime, bridge } = await mountWorker(t, "ce574-ha");
    const invalidations = [];
    const invalidate = runtime.invalidate.bind(runtime);
    runtime.invalidate = (changes) => { invalidations.push(changes); return invalidate(changes); };

    bridge.sendStateUpdate({ chartType: "candlestick", candleStyle: "heikin-ashi" });
    await settle();
    assert.equal(runtime.getDiagnostics().candleStyle, "heikin-ashi");
    assert.equal(optionalModuleStates()["heikin-ashi"].loading, true);
    assert.equal(runtime.renderNow(), true, "the worker draws meanwhile");

    invalidations.length = 0;
    release();
    await settle();
    assert.ok(loadedOptionalModule("heikin-ashi"));
    assert.ok(invalidations.some((changes) => (changes & ChartChange.Style) !== 0), "the worker redraws with HA");
  });

  test("CE#574 a failed load is reported with the module name and a later request tries again", async (t) => {
    overrideOptionalModuleLoaderForTest("heikin-ashi", null);
    failingLoader(t, "heikin-ashi", "chunk unavailable");
    const errors = t.mock.method(console, "error", () => {});
    let ready = 0;
    assert.equal(requestOptionalModule("heikin-ashi", () => { ready += 1; }), null);
    await settle();
    assert.equal(ready, 0);
    assert.equal(errors.mock.callCount(), 1);
    assert.match(String(errors.mock.calls[0].arguments[0]), /optional module "heikin-ashi"/);
    assert.match(String(errors.mock.calls[0].arguments[1]), /chunk unavailable/);
    assert.deepEqual(optionalModuleStates()["heikin-ashi"], { loaded: false, loading: false, failures: 1 });
    await assert.rejects(loadOptionalModule("heikin-ashi"), /chunk unavailable/, "a direct load rejects");

    overrideOptionalModuleLoaderForTest("heikin-ashi", null);
    assert.equal(requestOptionalModule("heikin-ashi", () => { ready += 1; }), null);
    await settle();
    assert.equal(ready, 1, "the retry delivers the module");
    assert.ok(loadedOptionalModule("heikin-ashi"));
  });

  test("CE#574 order book profile: nothing loads until it is enabled; enabling loads it in both runtimes", async (t) => {
    overrideOptionalModuleLoaderForTest("book-profile", null);
    const mounted = await mountMain(t);
    const { runtime } = mounted;
    const worker = await mountWorker(t, "ce574-book");

    runtime.setBookProfileSettings({ width: 120 });
    worker.bridge.sendBookProfileSettings({ width: 120 });
    await settle();
    assert.equal(runtime.bookProfile, null);
    assert.equal(worker.runtime.bookProfile, null);
    assert.equal(optionalModuleStates()["book-profile"].loaded, false, "settings alone load nothing");
    assert.deepEqual(runtime.getBookProfileSettings(), { width: 120 });
    assert.deepEqual(worker.runtime.getBookProfileSettings(), { width: 120 });

    runtime.setBookProfileSettings({ enabled: true });
    worker.bridge.sendBookProfileSettings({ enabled: true });
    await runtime.whenBookProfileReady();
    await worker.runtime.whenBookProfileReady();
    assert.ok(runtime.bookProfile, "main thread controller attached");
    assert.ok(worker.runtime.bookProfile, "worker controller attached");
    assert.equal(runtime.getBookProfileSettings().width, 120, "settings sent before the load are kept");
    assert.deepEqual(worker.runtime.getBookProfileSettings(), runtime.getBookProfileSettings());
  });

  test("CE#574 higher-timeframe candles pushed to a worker are seeded in order once the module loads", async (t) => {
    overrideOptionalModuleLoaderForTest("higher-timeframe-ohlc", null);
    const release = gateLoader(t, "higher-timeframe-ohlc");
    const { runtime, bridge } = await mountWorker(t, "ce574-htf");
    const day = 86_400_000;
    const today = Math.floor(Date.now() / day) * day;
    const candles = (n, close) => Array.from({ length: n }, (_, i) => ({
      startTime: today - (n - i) * day,
      endTime: today - (n - i - 1) * day,
      close: close + i,
    }));
    bridge.sendHigherTimeframeCandles(MARKET, "daily", candles(5, 100));
    bridge.sendHigherTimeframeCandles(MARKET, "daily", candles(5, 200));
    await settle();
    assert.equal(optionalModuleStates()["higher-timeframe-ohlc"].loading, true);
    assert.equal(runtime.renderNow(), true);

    release();
    await settle();
    const module = loadedOptionalModule("higher-timeframe-ohlc");
    assert.ok(module);
    t.after(() => resetHigherTimeframeCandlesForTests());
    assert.deepEqual(
      peekHigherTimeframeCandles(MARKET, "daily").map((candle) => candle.close),
      [200, 201, 202, 203, 204],
      "the later push wins, as it did when seeding was synchronous",
    );
  });

  test("CE#574 memory diagnostics load on first request; main and worker give the same answer shape", async (t) => {
    overrideOptionalModuleLoaderForTest("memory-diagnostics", null);
    const mounted = await mountMain(t);
    const { runtime } = mounted;
    const worker = await mountWorker(t, "ce574-memory");

    const first = runtime.getDiagnostics({ memory: true });
    assert.equal(first.memory, undefined, "the first synchronous call starts the load");
    assert.equal("memory" in runtime.getDiagnostics(), false, "plain diagnostics stay unchanged");

    const mainMemory = await runtime.requestMemoryDiagnostics();
    assert.equal(mainMemory.estimated, true);
    assert.deepEqual(runtime.getDiagnostics({ memory: true }).memory, mainMemory, "later synchronous calls carry it");

    const workerMemory = await worker.bridge.requestMemoryDiagnostics();
    assert.deepEqual(workerMemory, worker.runtime.getMemoryDiagnostics());
    assert.deepEqual(workerMemory.resources.map((r) => r.id), mainMemory.resources.map((r) => r.id));
  });

  test("CE#574 a failed memory module load rejects on main thread and across the worker bridge", async (t) => {
    failingLoader(t, "memory-diagnostics", "memory chunk unavailable");
    const mounted = await mountMain(t);
    const worker = await mountWorker(t, "ce574-memory-fail");
    await assert.rejects(mounted.runtime.requestMemoryDiagnostics(), /memory chunk unavailable/);
    await assert.rejects(worker.bridge.requestMemoryDiagnostics(), /memory chunk unavailable/);
    assert.equal(worker.bridge.getStats().pendingRequests, 0);
  });

  test("CE#574 installHeikinAshi(null) empties the slot", () => {
    installHeikinAshi(() => ({ at: () => null }));
    assert.ok(loadedHeikinAshiFor({ length: 0 }));
    installHeikinAshi(null);
    assert.equal(loadedHeikinAshiFor({ length: 0 }), null);
  });
});
