import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import {
  FOOTPRINT_CELL_CONSUMERS,
  footprintCellConsumers,
  needsFootprintCells,
} from "../dist/core/footprintCellDemand.js";
import { indicatorReadsFootprintCells } from "../dist/features/indicators/registry.js";
import { evaluateChartDataState } from "../dist/features/chart/chartDataState.js";
import {
  configurePerformanceTelemetry,
  resetPerformanceTelemetry,
  snapshotPerformanceTelemetry,
} from "../dist/core/performanceTelemetry.js";
import { configureOrderbookHeatmapSettingsSource, orderbookHeatmapSettingsSource } from "../dist/features/orderbook/heatmapSettingsSource.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";
import { mountRuntimeForTest } from "./support/mountedChartRuntime.mjs";

// CE #549: when nothing on the chart reads footprint cells, the two-phase history load stops
// after the candles (phase 1). Cells load for the visible range, newest window first, once a
// reader appears; panning left loads older ones. `deferFootprintCells: false` keeps today's load.

const MARKET = "BINANCE_FUTURES:btcusdt";
const INTERVAL = 60_000;
const BAR_COUNT = 2_000;
const META = { schemaVersion: 2, footprint: { allowed: true, available: true } };

const heatmapSourceTests = new WeakSet();

/**
 * Configure a heatmap settings source for one test and put the previous one back after it.
 * Only the first call in a test records what to restore: a later mount, or a worker runtime that
 * installs its own source, would otherwise be what the test leaves behind for the next file.
 */
function withHeatmapSettingsSource(t) {
  if (!heatmapSourceTests.has(t)) {
    heatmapSourceTests.add(t);
    let previous = null;
    try { previous = orderbookHeatmapSettingsSource(); } catch { previous = null; }
    t.after(() => { if (previous) configureOrderbookHeatmapSettingsSource(previous); });
  }
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({
      mode: "off", unit: "btc", bucketStep: 25, opacity: 0.85,
      scaleMode: "fixed", fixedCeiling: { usd: 1, btc: 1 },
      single: { usd: 1, btc: 10 }, aggregated: { usd: 1, btc: 10 },
    }),
    onChange: () => () => {},
  });
}

/** Closed 1m bars ending one bucket before now, each with its own cells. */
function fixtureBars(count = BAR_COUNT) {
  const end = Math.floor(Date.now() / INTERVAL) * INTERVAL;
  const bars = [];
  for (let i = count; i >= 1; i--) {
    const startTime = end - i * INTERVAL;
    const k = count - i;
    const low = 100 + (k % 7);
    const cells = new Map();
    for (let p = low; p <= low + 3; p++) {
      cells.set(p, { priceBin: p, buyVol: 1 + ((k + p) % 5), sellVol: 1 + ((k * 3 + p) % 4), buyCount: 2, sellCount: 1 });
    }
    let buy = 0;
    let sell = 0;
    for (const cell of cells.values()) { buy += cell.buyVol; sell += cell.sellVol; }
    bars.push({
      startTime, open: low + 1, high: low + 3, low, close: low + 2,
      volume: buy + sell, delta: buy - sell, count: cells.size * 3,
      cells, hasRef: true, completeness: "complete", sources: ["history"],
    });
  }
  return bars;
}

/** Phase 1 (candles) answers without cells; phase 2 (`stream`) with them, like the server. */
function historyFor(bars, { latencyMs = 0 } = {}) {
  return async (query) => {
    if (latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, latencyMs));
    const withCells = query.kind === "stream" || query.kind === "collect" || query.includeFootprint === true;
    const selected = bars
      .filter((bar) => bar.startTime >= query.from && bar.startTime <= query.to)
      .map((bar) => ({ ...bar, cells: withCells ? new Map([...bar.cells].map(([p, c]) => [p, { ...c }])) : new Map() }));
    return { bars: selected, meta: META };
  };
}

async function mountChart(t, panelState, options = {}) {
  withHeatmapSettingsSource(t);
  const bars = options.bars ?? fixtureBars();
  const mounted = await mountRuntimeForTest(t, {
    market: MARKET,
    priceStep: 1,
    bars,
    history: historyFor(bars, options),
    mountOptions: options.mountOptions,
    services: options.services,
    panelId: options.panelId ?? `ce549-${Math.random().toString(36).slice(2)}`,
    panelState: { market: MARKET, timeframe: "1m", scaleMode: "linear", candles: true, ...panelState },
  });
  return { ...mounted, bars };
}

async function settleFully(mounted, rounds = 6) {
  for (let i = 0; i < rounds; i++) await mounted.settle();
}

const cellRequests = (mounted) => mounted.dataSource.queriesOf("stream");

/** `startTime:price=buy/sell,...` for each bar in `[from, to]`. */
function cellSignature(barsLike, from, to) {
  return barsLike
    .filter((bar) => bar.startTime >= from && bar.startTime <= to)
    .map((bar) => `${bar.startTime}:${[...bar.cells.values()].sort((a, b) => a.priceBin - b.priceBin)
      .map((c) => `${c.priceBin}=${c.buyVol}/${c.sellVol}`).join(",")}`);
}

function seriesBars(mounted) {
  return mounted.runtime.pipeline.series.listReadonly();
}

/** Cells on the chart for the visible range equal the fixture's (what a full load shows). */
function assertVisibleCellsMatch(mounted) {
  const visible = mounted.runtime.getVisibleTimeRange();
  assert.ok(visible, "expected a visible range");
  const onChart = cellSignature(seriesBars(mounted), visible.from, visible.to);
  const expected = cellSignature(mounted.bars, visible.from, visible.to);
  assert.ok(onChart.length > 10, `expected visible bars, got ${onChart.length}`);
  assert.deepEqual(onChart, expected);
}

function assertNewestWindowFirst(requests) {
  assert.ok(requests.length > 0, "expected cell requests");
  for (let i = 1; i < requests.length; i++) {
    assert.ok(requests[i].to <= requests[0].to, "the first cell request is the newest window");
  }
}

// ---------- pure rule ----------

test("CE #549 rule: candles, HUD-only charts and a plain TPO read no cells", () => {
  assert.equal(needsFootprintCells({ chartType: "candlestick" }), false);
  assert.equal(needsFootprintCells({ chartType: "tpo", tpoOrderFlowProfile: { enabled: false } }), false);
  assert.equal(needsFootprintCells({
    chartType: "candlestick",
    indicators: [{ type: "rsi" }, { type: "volume" }, { type: "bar-stats" }, { type: "delta" }, { type: "cvd" }],
    indicatorReadsCells: indicatorReadsFootprintCells,
    drawingTypes: ["trend-line"],
    activeDrawingTool: "trend-line",
    magnetEnabled: false,
  }), false);
});

test("CE #549 rule: every listed consumer switches cells on", () => {
  const cases = {
    "chart-type": { chartType: "footprint" },
    "tpo-order-flow-profile": { chartType: "tpo", tpoOrderFlowProfile: { enabled: true } },
    indicator: { indicators: [{ type: "volume-profile" }], indicatorReadsCells: indicatorReadsFootprintCells },
    drawing: { drawingTypes: ["fixed-range-volume-profile"] },
    "drawing-tool": { activeDrawingTool: "fixed-range-volume-profile" },
    magnet: { magnetEnabled: true, activeDrawingTool: "trend-line" },
    replay: { replayActive: true },
    "analysis-snapshot": { analysisSnapshotRequested: true },
    "host-analysis": { hostAnalysisReadsCells: true },
  };
  assert.deepEqual(Object.keys(cases).sort(), [...FOOTPRINT_CELL_CONSUMERS].sort());
  for (const [consumer, input] of Object.entries(cases)) {
    assert.deepEqual(footprintCellConsumers({ chartType: "candlestick", ...input }), [consumer], consumer);
  }
  assert.equal(needsFootprintCells({ chartType: "footprintProfile" }), true);
  assert.equal(needsFootprintCells({ indicators: [{ type: "trade-count" }], indicatorReadsCells: indicatorReadsFootprintCells }), true);
  // A hidden indicator, a TPO profile on another chart type and a magnet with nothing to snap read nothing.
  assert.equal(needsFootprintCells({ indicators: [{ type: "volume-profile", visible: false }], indicatorReadsCells: indicatorReadsFootprintCells }), false);
  assert.equal(needsFootprintCells({ chartType: "candlestick", tpoOrderFlowProfile: { enabled: true } }), false);
  assert.equal(needsFootprintCells({ magnetEnabled: true }), false);
});

test("CE #549 data state: deferred cells are not missing footprint and stay healthy", () => {
  const now = Date.now();
  const base = {
    historyStatus: "settled", candleSourceGap: false, integrity: "healthy", integrityDetail: "",
    liveTradesDropped: false, liveBacklogOverloaded: false, footprintSupported: true, footprintReceived: false,
    footprintCoverageReported: false, footprintCoverageComplete: false, footprintHistoryDegraded: false,
    recentFootprintRepairActive: false, lastTradeTime: now,
  };
  const missing = evaluateChartDataState(base, now);
  assert.equal(missing.footprint.reason, "NOT_COLLECTED");
  assert.equal(missing.healthy, false);
  const deferred = evaluateChartDataState({ ...base, footprintDeferred: true }, now);
  assert.deepEqual(deferred.footprint, { state: "unknown", reason: "CELLS_DEFERRED", detail: "" });
  assert.equal(deferred.healthy, true);
  // Once cells arrived, the usual coverage rules apply again.
  const received = evaluateChartDataState({ ...base, footprintDeferred: true, footprintReceived: true }, now);
  assert.equal(received.footprint.reason, "COVERAGE_UNREPORTED");
});

// ---------- mounted runtime ----------

test("CE #549: a candle chart without a cell reader asks for no footprint chunk at mount", async (t) => {
  configurePerformanceTelemetry({ enabled: true });
  resetPerformanceTelemetry();
  t.after(() => { resetPerformanceTelemetry(); configurePerformanceTelemetry({ enabled: false }); });
  const mounted = await mountChart(t, { chartType: "candlestick" });
  await settleFully(mounted);
  assert.equal(cellRequests(mounted).length, 0);
  assert.equal(mounted.runtime.needsFootprintCells(), false);
  assert.deepEqual(mounted.runtime.getFootprintCellConsumers(), []);
  assert.equal(mounted.runtime.pipeline.footprintCellsDeferred, true);
  assert.equal(snapshotPerformanceTelemetry().counters["history.cells.deferred"], 1);
  // Candles are all there; their HUD fields come from phase 1.
  assert.equal(seriesBars(mounted).length >= BAR_COUNT, true);
  assert.equal(seriesBars(mounted).every((bar) => bar.cells.size === 0), true);
  const state = mounted.runtime.getDataState(Date.now(), false);
  assert.equal(state.footprint.reason, "CELLS_DEFERRED");
});

test("CE #549: a TPO chart without the order flow profile asks for no footprint chunk", async (t) => {
  const mounted = await mountChart(t, { chartType: "tpo" });
  await settleFully(mounted);
  assert.equal(cellRequests(mounted).length, 0);
  assert.equal(mounted.runtime.pipeline.footprintCellsDeferred, true);
});

test("CE #549: deferFootprintCells false keeps loading every cell with the candles", async (t) => {
  const mounted = await mountChart(t, { chartType: "candlestick" }, { mountOptions: { deferFootprintCells: false } });
  await settleFully(mounted);
  assert.ok(cellRequests(mounted).length > 0);
  assert.equal(mounted.runtime.getDeferFootprintCells(), false);
  assert.equal(mounted.runtime.pipeline.footprintCellsDeferred, false);
  const first = mounted.bars[0].startTime;
  const last = mounted.bars[mounted.bars.length - 1].startTime;
  assert.deepEqual(cellSignature(seriesBars(mounted), first, last), cellSignature(mounted.bars, first, last));
});

test("CE #549: turning deferral off at run time loads the deferred cells", async (t) => {
  const mounted = await mountChart(t, { chartType: "candlestick" });
  await settleFully(mounted);
  assert.equal(cellRequests(mounted).length, 0);
  mounted.runtime.setDeferFootprintCells(false);
  await settleFully(mounted, 10);
  assert.equal(mounted.runtime.pipeline.footprintCellsDeferred, false);
  const first = mounted.bars[0].startTime;
  const last = mounted.bars[mounted.bars.length - 1].startTime;
  assert.deepEqual(cellSignature(seriesBars(mounted), first, last), cellSignature(mounted.bars, first, last));
});

test("CE #549 consumer chart-type: a footprint chart loads its cells at mount as before", async (t) => {
  const mounted = await mountChart(t, { chartType: "footprint" });
  await settleFully(mounted);
  assert.ok(cellRequests(mounted).length > 0);
  assert.equal(mounted.runtime.pipeline.footprintCellsDeferred, false);
  assertNewestWindowFirst(cellRequests(mounted));
  assertVisibleCellsMatch(mounted);
});

/** Mount a candle chart, add one cell reader, and check the visible range gets the full-load cells. */
async function assertReaderLoadsVisibleCells(t, addReader, { chartType = "candlestick", consumer, panelState = {} } = {}) {
  const mounted = await mountChart(t, { chartType, ...panelState });
  await settleFully(mounted);
  assert.equal(cellRequests(mounted).length, 0, "nothing reads cells before the reader appears");
  await addReader(mounted);
  await settleFully(mounted, 10);
  if (consumer) assert.ok(mounted.runtime.getFootprintCellConsumers().includes(consumer), `expected consumer ${consumer}`);
  const requests = cellRequests(mounted);
  assertNewestWindowFirst(requests);
  assertVisibleCellsMatch(mounted);
  // Only the visible range and its buffer were asked for, not the whole window.
  const firstBar = mounted.bars[0].startTime;
  assert.ok(requests.every((request) => request.to > firstBar + 500 * INTERVAL), "older bars wait for a pan");
  assert.equal(mounted.runtime.pipeline.footprintCellsDeferred, true);
  return mounted;
}

test("CE #549 consumer chart-type: switching candles to footprint loads the visible cells", async (t) => {
  await assertReaderLoadsVisibleCells(t, (m) => m.runtime.setChartType("footprint"), { consumer: "chart-type" });
});

test("CE #549 consumer chart-type: switching candles to footprint profile loads the visible cells", async (t) => {
  await assertReaderLoadsVisibleCells(t, (m) => m.runtime.setChartType("footprintProfile"), { consumer: "chart-type" });
});

test("CE #549 consumer tpo-order-flow-profile: turning the TPO order flow profile on loads cells", async (t) => {
  await assertReaderLoadsVisibleCells(t, (m) => m.runtime.setTpoOrderFlowProfile({ enabled: true }), {
    chartType: "tpo", consumer: "tpo-order-flow-profile",
  });
});

for (const type of ["volume-profile", "trade-count"]) {
  test(`CE #549 consumer indicator: adding ${type} loads cells`, async (t) => {
    await assertReaderLoadsVisibleCells(t, (m) => {
      m.runtime.updateState({
        ...m.runtime.getState(),
        indicators: [{ id: `ind-${type}`, type, visible: true, paneId: type === "volume-profile" ? "main" : "pane-1", order: 0, settings: {} }],
      });
    }, { consumer: "indicator" });
  });
}

test("CE #549 consumer drawing: a fixed range volume profile drawing loads cells", async (t) => {
  await assertReaderLoadsVisibleCells(t, (m) => {
    const last = m.bars[m.bars.length - 1].startTime;
    m.drawings.replace([{
      id: "frvp-1", type: "fixed-range-volume-profile", market: MARKET, color: "#fff", lineWidth: 1,
      locked: false, visible: true,
      points: [{ time: last - 40 * INTERVAL, price: 105 }, { time: last, price: 102 }],
    }]);
    // The host redraws the chart when drawings change.
    m.runtime.invalidate();
  }, { consumer: "drawing" });
});

test("CE #549 consumer drawing-tool: picking the fixed range volume profile tool loads cells", async (t) => {
  await assertReaderLoadsVisibleCells(t, (m) => {
    m.drawings.setTool("fixed-range-volume-profile");
    m.runtime.invalidate();
  }, { consumer: "drawing-tool" });
});

test("CE #549 consumer magnet: the persistent magnet with a drawing tool loads cells", async (t) => {
  const settings = (await import("../dist/core/settings.js")).settings;
  const previous = settings.magnet;
  settings.magnet = true;
  t.after(() => { settings.magnet = previous; });
  await assertReaderLoadsVisibleCells(t, (m) => {
    m.drawings.setTool("trend-line");
    m.runtime.invalidate();
  }, { consumer: "magnet" });
});

test("CE #549 consumer analysis-snapshot: an analysis snapshot request loads cells", async (t) => {
  await assertReaderLoadsVisibleCells(t, (m) => {
    m.runtime.getAnalysisSnapshot();
  }, { consumer: "analysis-snapshot" });
});

test("CE #549: cells a snapshot asked for do not rerun the host's analysis", async (t) => {
  // A captured frame and an analysis snapshot hold the analysis revision they read; cells that
  // a snapshot asked for must not move it, since they change no candle.
  const calls = [];
  const mounted = await mountChart(t, { chartType: "candlestick" }, {
    services: { updateAnalysisFromSeries: (market) => { calls.push(market); } },
  });
  await settleFully(mounted);
  assert.equal(mounted.runtime.pipeline.footprintCellsDeferred, true);
  const before = calls.length;
  mounted.runtime.getAnalysisSnapshot();
  await settleFully(mounted, 10);
  assert.ok(cellRequests(mounted).length > 0, "the snapshot loaded cells");
  assert.equal(calls.length, before, "no analysis rerun for cells alone");
});

test("CE #549: cells that arrive late rerun a host analysis that reads cells", async (t) => {
  const calls = [];
  let hostReadsCells = false;
  const mounted = await mountChart(t, { chartType: "candlestick" }, {
    services: {
      updateAnalysisFromSeries: (market) => { calls.push(market); },
      analysisReadsFootprintCells: () => hostReadsCells,
    },
  });
  await settleFully(mounted);
  assert.equal(mounted.runtime.pipeline.footprintCellsDeferred, true);
  const before = calls.length;
  // The host starts reading cells after mount; the cells a snapshot loads must reach its analysis.
  hostReadsCells = true;
  mounted.runtime.getAnalysisSnapshot();
  await settleFully(mounted, 10);
  assert.ok(cellRequests(mounted).length > 0, "the snapshot loaded cells");
  assert.ok(calls.length > before, "the host's cell analysis ran again with the cells");
});

test("CE #549 consumer host-analysis: the host's own cell analysis keeps cells loading at mount", async (t) => {
  const mounted = await mountChart(t, { chartType: "candlestick" }, {
    services: { analysisReadsFootprintCells: (market) => market === MARKET },
  });
  await settleFully(mounted);
  assert.deepEqual(mounted.runtime.getFootprintCellConsumers(), ["host-analysis"]);
  assert.ok(cellRequests(mounted).length > 0);
  assert.equal(mounted.runtime.pipeline.footprintCellsDeferred, false);
  assertVisibleCellsMatch(mounted);
});

test("CE #549 consumer replay: replay starts at once and takes the deferred cells into its bars", async (t) => {
  const mounted = await mountChart(t, { chartType: "candlestick" });
  await settleFully(mounted);
  assert.equal(cellRequests(mounted).length, 0);
  mounted.runtime.startReplay();
  // The start stays synchronous: hosts read the replay state right after the call.
  assert.ok(mounted.runtime.getReplaySnapshot(), "replay started without waiting for cells");
  assert.equal(mounted.runtime.getFootprintCellConsumers().includes("replay"), true);
  await settleFully(mounted, 12);
  assert.equal(mounted.runtime.pipeline.footprintCellsDeferred, false);
  assertNewestWindowFirst(cellRequests(mounted));
  const byStart = new Map(mounted.bars.map((bar) => [bar.startTime, bar]));
  const assertCellsMatch = (bars) => {
    assert.ok(bars.length > 0);
    for (const bar of bars) {
      const fixture = byStart.get(bar.startTime);
      if (fixture) assert.deepEqual(cellSignature([bar], bar.startTime, bar.startTime), cellSignature([fixture], bar.startTime, bar.startTime));
    }
  };
  // The bars on the chart while the replay start is picked carry the full-load cells.
  assertCellsMatch(mounted.runtime.pipeline.series.listReadonly().slice(0, 50));
  // So do the bars replay releases after a seek: they come from the replay's own copies.
  const snapshot = mounted.runtime.getReplaySnapshot();
  mounted.runtime.replaySeek(snapshot.rangeStart + Math.floor((snapshot.rangeEnd - snapshot.rangeStart) / 2));
  await mounted.settle();
  const released = mounted.runtime.pipeline.series.listReadonly();
  assert.ok(released.length < mounted.bars.length, "the seek released only part of the bars");
  assertCellsMatch(released);
  mounted.runtime.exitReplay();
});

test("CE #549: panning left loads the older cells", async (t) => {
  const mounted = await assertReaderLoadsVisibleCells(t, (m) => m.runtime.setChartType("footprint"), { consumer: "chart-type" });
  const before = cellRequests(mounted).length;
  const first = mounted.bars[0].startTime;
  mounted.runtime.setVisibleTimeRange({ from: first + 100 * INTERVAL, to: first + 220 * INTERVAL });
  await settleFully(mounted, 10);
  assert.ok(cellRequests(mounted).length > before, "the pan asked for older cells");
  assertVisibleCellsMatch(mounted);
});

test("CE #549: a cell reader removed again keeps the cells already loaded and asks for nothing new", async (t) => {
  const mounted = await assertReaderLoadsVisibleCells(t, (m) => m.runtime.setChartType("footprint"), { consumer: "chart-type" });
  mounted.runtime.setChartType("candlestick");
  await settleFully(mounted);
  const before = cellRequests(mounted).length;
  const first = mounted.bars[0].startTime;
  mounted.runtime.setVisibleTimeRange({ from: first + 100 * INTERVAL, to: first + 220 * INTERVAL });
  await settleFully(mounted, 6);
  assert.equal(cellRequests(mounted).length, before);
});

// ---------- worker ----------

function makePortPair() {
  const listenersA = new Set();
  const listenersB = new Set();
  const port = (own, other) => ({
    postMessage(data) { for (const fn of [...other]) fn({ data }); },
    addEventListener(_type, fn) { own.add(fn); },
    removeEventListener(_type, fn) { own.delete(fn); },
    start() {},
    close() {},
  });
  return { portA: port(listenersA, listenersB), portB: port(listenersB, listenersA) };
}

function makeMockCanvas(width = 640, height = 360) {
  const canvas = {
    width,
    height,
    getContext(kind) {
      if (kind !== "2d") return null;
      return new Proxy({ canvas }, {
        get(target, key) {
          if (key in target) return target[key];
          if (key === "measureText") return (text) => ({ width: String(text ?? "").length * 6 });
          if (key === "createImageData" || key === "getImageData") {
            return (...args) => {
              const w = args.length === 2 ? args[0] : args[2];
              const h = args.length === 2 ? args[1] : args[3];
              return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
            };
          }
          return () => {};
        },
        set(target, key, value) { target[key] = value; return true; },
      });
    },
  };
  return canvas;
}

test("CE #549 worker: same consumers as the main thread and a demand diagnostic for the host", async (t) => {
  // No settings source of our own here: the worker runtime installs its own and keeps
  // whatever source is configured now as its fallback for the rest of the process, so a
  // temporary source set here would outlive this test inside the worker's fallback.
  const diagnostics = [];
  const ports = makePortPair();
  const runtime = new ChartWorkerPanelRuntime({
    panelId: "ce549-worker",
    marketId: MARKET,
    timeframe: "1m",
    intervalMs: INTERVAL,
    priceStep: 1,
    backendPreference: "canvas2d",
    createScratchCanvas: () => makeMockCanvas(),
  });
  runtime.attachPorts({ mainPort: ports.portB });
  const bridge = new WorkerChartHostBridge({
    panelId: "ce549-worker",
    marketId: MARKET,
    onDiagnostic: (payload) => diagnostics.push(payload),
  });
  bridge.attachPorts({ mainPort: ports.portA });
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
  const wait = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)); };

  bridge.sendStateUpdate({ chartType: "candlestick" });
  await wait();
  assert.equal(runtime.needsFootprintCells(), false);
  let last = diagnostics.filter((d) => d.type === "footprint-cell-demand").at(-1);
  assert.deepEqual(last, { type: "footprint-cell-demand", needed: false, consumers: [], deferCells: true });

  const mounted = await mountChart(t, { chartType: "candlestick" });
  await settleFully(mounted);
  const inputs = [
    { chartType: "footprint" },
    { chartType: "tpo", tpoOrderFlowProfile: { enabled: true } },
    { chartType: "candlestick", indicators: [{ id: "vp", type: "volume-profile", visible: true, paneId: "main", order: 0, settings: {} }] },
    { chartType: "candlestick", indicators: [] },
  ];
  for (const input of inputs) {
    bridge.sendStateUpdate(input);
    await wait();
    if (input.tpoOrderFlowProfile) {
      mounted.runtime.setChartType("tpo");
      mounted.runtime.setTpoOrderFlowProfile(input.tpoOrderFlowProfile);
    } else {
      mounted.runtime.updateState({ ...mounted.runtime.getState(), chartType: input.chartType, indicators: input.indicators ?? [] });
      mounted.runtime.setTpoOrderFlowProfile({ enabled: false });
    }
    await mounted.settle();
    assert.deepEqual(runtime.getFootprintCellConsumers(), mounted.runtime.getFootprintCellConsumers(), JSON.stringify(input));
    last = diagnostics.filter((d) => d.type === "footprint-cell-demand").at(-1);
    assert.equal(last.needed, runtime.needsFootprintCells(), JSON.stringify(input));
    assert.deepEqual(last.consumers, runtime.getFootprintCellConsumers());
  }

  bridge.sendStateUpdate({ deferFootprintCells: false, chartType: "candlestick" });
  await wait();
  assert.equal(runtime.getDeferFootprintCells(), false);
  last = diagnostics.filter((d) => d.type === "footprint-cell-demand").at(-1);
  assert.deepEqual(last, { type: "footprint-cell-demand", needed: false, consumers: [], deferCells: false });
});

// ---------- measurement ----------

function percentile(sorted, q) {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))];
}

/**
 * Time from `setChartType("footprint")` to the first frame drawn with cells in the visible range,
 * in Node with the fake data source. `latencyMs` delays every read (also the candles at mount).
 */
async function measureSwitch(t, latencyMs, runs) {
  const samples = [];
  for (let run = 0; run < runs; run++) {
    const mounted = await mountChart(t, { chartType: "candlestick" }, { latencyMs, bars: fixtureBars(1_500) });
    await settleFully(mounted, latencyMs > 0 ? 3 : 1);
    if (latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, latencyMs * 3));
    await settleFully(mounted);
    assert.equal(cellRequests(mounted).length, 0);
    const visible = mounted.runtime.getVisibleTimeRange();
    const started = performance.now();
    mounted.runtime.setChartType("footprint");
    let elapsed = null;
    while (elapsed === null) {
      await new Promise((resolve) => setImmediate(resolve));
      mounted.env.win.runAllFrames();
      const hasCells = seriesBars(mounted).some((bar) => bar.startTime >= visible.from && bar.startTime <= visible.to && bar.cells.size > 0);
      if (hasCells) {
        mounted.env.win.runAllFrames();
        elapsed = performance.now() - started;
      }
      if (performance.now() - started > 5_000) throw new Error("no cells within 5 s");
    }
    samples.push(elapsed);
    mounted.handle.dispose();
  }
  samples.sort((a, b) => a - b);
  return { p50: percentile(samples, 0.5), p95: percentile(samples, 0.95), max: samples[samples.length - 1], runs };
}

test("CE #549 measurement: candles to footprint, first frame with cells, p95 < 500 ms", async (t) => {
  const local = await measureSwitch(t, 0, 20);
  const remote = await measureSwitch(t, 100, 8);
  console.log(`[ce549] switch-to-footprint first cell frame (Node, fake source): latency 0 ms p50=${local.p50.toFixed(1)} p95=${local.p95.toFixed(1)} max=${local.max.toFixed(1)} n=${local.runs}; latency 100 ms p50=${remote.p50.toFixed(1)} p95=${remote.p95.toFixed(1)} max=${remote.max.toFixed(1)} n=${remote.runs}`);
  assert.ok(local.p95 < 500, `p95 ${local.p95}`);
  assert.ok(remote.p95 < 500, `p95 with 100 ms reads ${remote.p95}`);
});
