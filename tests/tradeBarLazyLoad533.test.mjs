// CE #533: the tick, volume and range bar code loads on first use. A time chart has none of
// it on its default import graph; a panel saved with a trade-bar type loads it while it
// opens and draws the same bars, on the main thread and in the chart worker.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { checkDefaultImportGraph } from "../scripts/check-default-import-graph.mjs";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { TradeBarBuilder, tradeBarBuilderKit, tradeBarInputFromAggTrade } from "../dist/core/tradeBars/tradeBarBuilder.js";
import { tradeBarToWire } from "../dist/core/tradeBars/tradeBarContract.js";
import { loadTradeBarModules, loadedTradeBarModules } from "../dist/core/tradeBars/tradeBarModules.js";
import { loadChartTradeBarModules } from "../dist/features/chart/tradeBarModuleLoader.js";
import { tradeBarIndicatorGateInstalled, tradeBarUnsupportedPrepared } from "../dist/features/indicators/tradeBarGateSlot.js";
import { mountRuntimeForTest } from "./support/mountedChartRuntime.mjs";
import { configureOrderbookHeatmapSettingsSource, orderbookHeatmapSettingsSource } from "../dist/features/orderbook/heatmapSettingsSource.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(rootDir, "dist");
const MARKET = "BINANCE_FUTURES:btcusdt";
const STEP = 0.5;

const TRADE_BAR_MODULES = [
  "core/tradeBars/tradeBarBuilder.js",
  "core/tradeBars/tradeBarContract.js",
  "core/tradeBars/tradeBarHistory.js",
  "core/tradeBars/tradeBarSupport.js",
  "core/tradeBars/barDuration.js",
  "features/chart/ChartTradeBarController.js",
  "features/indicators/tradeBarIndicatorGate.js",
  "features/indicators/builtins/barDuration.js",
];

function withHeatmapOff(t) {
  let previous = null;
  try { previous = orderbookHeatmapSettingsSource(); } catch { previous = null; }
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({ mode: "off", unit: "usd", bucketStep: 0, single: { usd: 1, btc: 1 }, aggregated: { usd: 1, btc: 1 } }),
    onChange: () => () => {},
  });
  t.after(() => { if (previous) configureOrderbookHeatmapSettingsSource(previous); });
}

function makeTrades(count, start, firstId = 1000) {
  const trades = [];
  for (let i = 1; i <= count; i++) {
    trades.push({
      id: String(firstId + i),
      time: start + i * 1000,
      price: 42000 + ((i * 7) % 11) * STEP,
      qty: 0.1 * ((i % 3) + 1),
      isBuy: i % 2 === 0,
      market: MARKET,
      tradeCount: 1,
    });
  }
  return trades;
}

function referenceBars(barType, trades) {
  const builder = new TradeBarBuilder(barType, STEP);
  const closed = [];
  for (const trade of trades) builder.push(tradeBarInputFromAggTrade(trade), closed);
  const open = builder.openBar;
  return open ? [...closed, open] : closed;
}

function pageAnswer(barTypeText, bars, query) {
  const from = Number(query.from);
  const to = Number(query.to);
  return {
    status: 200,
    body: {
      ok: true,
      data: {
        market: MARKET, barType: barTypeText, priceStep: STEP, from, to,
        bars: bars.map((bar) => tradeBarToWire(bar, STEP)).filter((bar) => bar.ot >= from && bar.ot < to),
        truncated: false, nextTo: null, degraded: false, days: [], limits: { maxBars: 5000, maxDays: 3 },
      },
    },
  };
}

function shape(bar) {
  return {
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: Number(bar.volume.toFixed(9)),
    firstId: bar.tradeBar.firstId,
    lastId: bar.tradeBar.lastId,
    openTime: bar.tradeBar.openTime,
    closeReason: bar.tradeBar.close,
    cells: [...bar.cells.values()]
      .map((cell) => [cell.priceBin, Number(cell.buyVol.toFixed(9)), Number(cell.sellVol.toFixed(9))])
      .sort((a, b) => a[0] - b[0]),
  };
}

function writeFixtureFiles(baseDir, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(baseDir, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

test("CE#533 no trade-bar module is on the default ChartRuntime or worker import graph; barType and the loaders are", async () => {
  const result = await checkDefaultImportGraph({ distDir, quiet: true });
  assert.equal(result.ok, true, result.errors.join("; "));
  for (const entry of [result.entries.chartRuntime, result.entries.chartWorkerRuntime]) {
    for (const module of TRADE_BAR_MODULES) assert.equal(entry.modules.includes(module), false, `${module} is not on the default graph`);
    for (const module of ["core/tradeBars/barType.js", "core/tradeBars/tradeBarModules.js", "features/chart/tradeBarModuleLoader.js"]) {
      assert.equal(entry.modules.includes(module), true, `${module} stays on the default graph`);
    }
  }
});

test("CE#533 the import-graph gate fails when a trade-bar module is imported statically and passes with import()", async () => {
  const tempDist = mkdtempSync(join(tmpdir(), "ce533-trade-bar-gate-"));
  try {
    const base = {
      "features/chart/worker/chartWorkerRuntime.js": "export const worker = 1;\n",
      "features/indicators/registry.js": "export const registry = {};\n",
      "core/tradeBars/tradeBarBuilder.js": "export const builder = 1;\n",
      "features/chart/ChartTradeBarController.js": "export const controller = 1;\n",
    };
    writeFixtureFiles(tempDist, {
      ...base,
      "features/chart/ChartRuntime.js": 'export const load = () => Promise.all([import("../../core/tradeBars/tradeBarBuilder.js"), import("./ChartTradeBarController.js")]);\n',
    });
    const allowed = await checkDefaultImportGraph({ distDir: tempDist, quiet: true });
    assert.equal(allowed.ok, true, allowed.errors.join("; "));

    for (const [specifier, module] of [
      ["../../core/tradeBars/tradeBarBuilder.js", "core/tradeBars/tradeBarBuilder.js"],
      ["./ChartTradeBarController.js", "features/chart/ChartTradeBarController.js"],
    ]) {
      writeFixtureFiles(tempDist, { "features/chart/ChartRuntime.js": `import "${specifier}";\n` });
      const forbidden = await checkDefaultImportGraph({ distDir: tempDist, quiet: true });
      assert.equal(forbidden.ok, false);
      assert.deepEqual(forbidden.forbiddenViolations, [{ entry: "features/chart/ChartRuntime.js", module }]);
      assert.match(forbidden.errors.join("\n"), /Trade-bar module \(CE #533\)/);
    }
  } finally {
    rmSync(tempDist, { recursive: true, force: true });
  }
});

test("CE#533 a series switched without the builder holds live trades and gives the same bars once it is attached", () => {
  const barType = { kind: "tick", count: 3 };
  const trades = makeTrades(14, Date.now() - 60_000);
  const history = referenceBars(barType, trades.slice(0, 7));

  const injected = new FootprintSeries({ intervalMs: 60_000, priceStep: STEP, referenceMarket: MARKET });
  injected.setTradeBarType(barType, tradeBarBuilderKit);
  for (const trade of trades.slice(6)) injected.addTrade(trade);
  injected.loadTradeBars(history, "latest");

  const lazy = new FootprintSeries({ intervalMs: 60_000, priceStep: STEP, referenceMarket: MARKET });
  lazy.setTradeBarType(barType);
  assert.equal(lazy.tradeBarBuilderAttached, false);
  for (const trade of trades.slice(6)) lazy.addTrade(trade);
  assert.equal(lazy.length, 0, "no bar is built before the builder is attached");
  assert.equal(lazy.tradeBarDiagnostics().pending, 8, "the live trades are held");
  assert.throws(() => lazy.loadTradeBars(history, "latest"), /builder is not attached/, "history without the builder fails loudly");
  assert.throws(() => lazy.startTradeBarsWithoutHistory(), /builder is not attached/);
  lazy.attachTradeBarBuilder(tradeBarBuilderKit);
  assert.equal(lazy.tradeBarBuilderAttached, true);
  lazy.loadTradeBars(history, "latest");

  const expected = referenceBars(barType, trades).map(shape);
  assert.deepEqual(injected.listReadonly().map(shape), expected);
  assert.deepEqual(lazy.listReadonly().map(shape), expected, "held trades replay onto history as before");
});

test("CE#533 the loader table loads the modules once and installs the indicator gate", async () => {
  const modules = await loadTradeBarModules();
  assert.equal(await loadTradeBarModules(), modules, "later calls get the same modules");
  assert.equal(loadedTradeBarModules(), modules);
  assert.equal(typeof modules.builder.tradeBarBuilderKit.createBuilder, "function");
  assert.equal(typeof modules.contract.tradeBarFromWire, "function");
  const chart = await loadChartTradeBarModules();
  assert.equal(typeof chart.controller.ChartTradeBarController, "function");
  assert.equal(tradeBarIndicatorGateInstalled(), true);
  const context = { market: MARKET, timeframe: "1m", intervalMs: 60_000, barType: "tick:4" };
  assert.equal(tradeBarUnsupportedPrepared("vwap", context)?.status, "unsupported");
  assert.equal(tradeBarUnsupportedPrepared("vwap", { ...context, barType: "time" }), null);
});

test("CE#533 a time chart never creates the trade-bar controller and loads it on its first setBarType", async (t) => {
  withHeatmapOff(t);
  const timeChart = await mountRuntimeForTest(t, {
    market: MARKET,
    priceStep: STEP,
    bars: [],
    panelState: { market: MARKET, timeframe: "1m", chartType: "candlestick" },
  });
  await timeChart.settle();
  assert.equal(timeChart.runtime.tradeBarController, null, "a time chart does not load the trade-bar controller");
  assert.equal(timeChart.runtime.tradeBarControllerLoad, null);
  assert.deepEqual(timeChart.runtime.getTradeBarStatus(), { mode: "time" });
  assert.equal(timeChart.runtime.getBarType(), "time");

  timeChart.runtime.setBarType("tick:4");
  assert.equal(timeChart.runtime.getBarType(), "tick:4", "the mode changes at once");
  await timeChart.settle();
  await timeChart.settle();
  assert.notEqual(timeChart.runtime.tradeBarController, null);
  assert.equal(timeChart.runtime.getTradeBarStatus().mode, "trade");
});

test("CE#533 a panel saved with a tick type loads the trade-bar controller while it opens and draws the same bars", async (t) => {
  withHeatmapOff(t);
  const start = Date.now() - 30 * 60_000;
  const trades = makeTrades(40, start);
  const history = referenceBars({ kind: "tick", count: 4 }, trades.slice(0, 25));
  const mounted = await mountRuntimeForTest(t, {
    market: MARKET,
    priceStep: STEP,
    bars: [],
    panelState: { market: MARKET, timeframe: "1m", chartType: "footprint", barType: "tick:4" },
    tradeBars: (query) => pageAnswer("tick:4", history, query),
  });
  // Live trades may come before the modules and the history: they wait, as before.
  for (const trade of trades.slice(24)) mounted.emitTrade(trade);
  await mounted.settle();
  await mounted.settle();
  await mounted.settle();

  const runtime = mounted.runtime;
  assert.notEqual(runtime.tradeBarController, null, "the saved panel loaded the trade-bar controller");
  assert.equal(runtime.getBarType(), "tick:4");
  assert.equal(runtime.getTradeBarStatus().history, "ready");
  assert.equal(mounted.hook.getAttribute("data-bar-type"), "tick:4");
  assert.equal(mounted.hook.getAttribute("data-trade-bar-history"), "ready");
  assert.deepEqual(
    runtime.pipeline.series.listReadonly().map(shape),
    referenceBars({ kind: "tick", count: 4 }, trades).map(shape),
    "the lazily loaded panel draws the bars the backend rules give",
  );
});

function makePortPair() {
  const listenersA = new Set();
  const listenersB = new Set();
  return {
    portA: {
      postMessage(msg) { for (const fn of listenersB) fn({ data: msg }); },
      addEventListener(type, fn) { if (type === "message") listenersA.add(fn); },
      removeEventListener(type, fn) { if (type === "message") listenersA.delete(fn); },
    },
    portB: {
      postMessage(msg) { for (const fn of listenersA) fn({ data: msg }); },
      addEventListener(type, fn) { if (type === "message") listenersB.add(fn); },
      removeEventListener(type, fn) { if (type === "message") listenersB.delete(fn); },
    },
  };
}

function makeScratchCanvas(width = 640, height = 360) {
  const ctx = {
    canvas: null, font: "", globalAlpha: 1, lineWidth: 1, textAlign: "left", textBaseline: "middle", fillStyle: "", strokeStyle: "",
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
    save() {}, restore() {}, setTransform() {}, clearRect() {}, rect() {}, clip() {},
    beginPath() {}, moveTo() {}, lineTo() {}, setLineDash() {}, stroke() {}, fill() {},
    fillRect() {}, strokeRect() {}, fillText() {},
    measureText(text) { return { width: String(text).length * 6 }; },
    drawImage() {},
  };
  const canvas = { width, height, ownerDocument: { createElement: () => makeScratchCanvas(width, height) }, getContext: () => ctx };
  ctx.canvas = canvas;
  return canvas;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("CE#533 worker: a panel opened with a saved tick type loads the trade-bar code; the page and trades that came first wait and give the same bars", async (t) => {
  withHeatmapOff(t);
  const panelId = "wp-trade-bars-lazy-533";
  const mainPorts = makePortPair();
  const historyPorts = makePortPair();
  const ingressPorts = makePortPair();
  const runtime = new ChartWorkerPanelRuntime({ panelId, marketId: MARKET, backendPreference: "canvas2d", createScratchCanvas: () => makeScratchCanvas() });
  runtime.attachPorts({ mainPort: mainPorts.portB, historyPort: historyPorts.portB, ingressPort: ingressPorts.portB });
  const bridge = new WorkerChartHostBridge({ panelId, marketId: MARKET });
  bridge.attachPorts({ mainPort: mainPorts.portA });
  t.after(() => { runtime.dispose(); bridge.dispose(); });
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
  assert.equal(runtime.tradeBarModules, null, "a time panel has not loaded the trade-bar code");

  let historySeq = 0;
  let ingressSeq = 0;
  const envelope = (channel, kind, payload, seq) => ({ channel, kind, panelId, marketId: MARKET, generation: 0, seq, revision: seq, payload });
  const trades = makeTrades(40, Date.now() - 30 * 60_000);
  const history = referenceBars({ kind: "tick", count: 4 }, trades.slice(0, 25));

  // The saved type, the history page and live trades arrive in one go, before the code has loaded.
  bridge.sendStateUpdate({ chartType: "footprint", barType: "tick:4", priceStep: STEP });
  historyPorts.portA.postMessage(envelope("history", "history:trade-bars", {
    barType: "tick:4", placement: "latest", priceStep: STEP, bars: history.map((bar) => tradeBarToWire(bar, STEP)),
  }, ++historySeq));
  for (const trade of trades.slice(24)) {
    ingressPorts.portA.postMessage(envelope("ingress", "ingress:tick", {
      price: trade.price, size: trade.qty, timestamp: trade.time, side: trade.isBuy ? "buy" : "sell", tradeId: trade.id,
    }, ++ingressSeq));
  }
  assert.equal(runtime.getDiagnostics().barType, "tick:4", "the panel is in the saved mode at once");
  assert.equal(runtime.series.length, 0, "nothing is drawn before the code has loaded");
  assert.equal(runtime.queuedTradeBarPages.length, 1, "the page waits for the code");

  await tick();
  await tick();
  assert.notEqual(runtime.tradeBarModules, null, "the worker loaded the trade-bar code");
  assert.equal(runtime.queuedTradeBarPages.length, 0);
  assert.deepEqual(
    runtime.series.listReadonly().map(shape),
    referenceBars({ kind: "tick", count: 4 }, trades).map(shape),
    "the worker draws the same bars as the main thread and the backend rules",
  );
});
