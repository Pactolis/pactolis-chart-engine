// CE #533: tick, volume and range bars on a mounted main-thread ChartRuntime. History
// comes through the optional `fetchTradeBars` port in the backend's response shape;
// live bars close on the client from the trade stream and must match the bars the
// backend rules give for the same trades (live/history parity).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TradeBarBuilder, tradeBarInputFromAggTrade } from "../dist/core/tradeBars/tradeBarBuilder.js";
import { tradeBarToWire } from "../dist/core/tradeBars/tradeBarContract.js";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { mountRuntimeForTest } from "./support/mountedChartRuntime.mjs";
import { configureOrderbookHeatmapSettingsSource, orderbookHeatmapSettingsSource } from "../dist/features/orderbook/heatmapSettingsSource.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { INGRESS_TICKS_STRIDE_V2 } from "../dist/features/chart/worker/workerProtocol.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";

const MARKET = "BINANCE_FUTURES:btcusdt";

// A mounted chart reads the host's heatmap settings; these tests keep the heatmap off and
// put the previous source back, since test files share one process.
function withHeatmapOff(t) {
  let previous = null;
  try { previous = orderbookHeatmapSettingsSource(); } catch { previous = null; }
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({ mode: "off", unit: "usd", bucketStep: 0, single: { usd: 1, btc: 1 }, aggregated: { usd: 1, btc: 1 } }),
    onChange: () => () => {},
  });
  t.after(() => { if (previous) configureOrderbookHeatmapSettingsSource(previous); });
}
const STEP = 0.5;
const fixture = JSON.parse(readFileSync(new URL("./fixtures/tradeBars/backendHttpTradeBars.json", import.meta.url), "utf8"));
const disabledCase = fixture.cases.find((entry) => entry.id === "history-trade-bars-disabled");

function makeTrades(count, start) {
  const trades = [];
  for (let i = 1; i <= count; i++) {
    trades.push({
      id: String(1000 + i),
      time: start + i * 1000,
      price: 42000 + ((i * 7) % 11) * STEP,
      qty: 0.1 * ((i % 3) + 1),
      isBuy: i % 2 === 0,
      market: MARKET,
      tradeCount: 1 + (i % 2),
    });
  }
  return trades;
}

/** The bars the backend rules give for `trades`, oldest first, the last one possibly open. */
function referenceBars(barType, trades) {
  const builder = new TradeBarBuilder(barType, STEP);
  const closed = [];
  for (const trade of trades) builder.push(tradeBarInputFromAggTrade(trade), closed);
  const open = builder.openBar;
  return open ? [...closed, open] : closed;
}

/** A `GET /history/trade-bars` answer in the backend's shape, for the bars with from <= ot < to. */
function pageAnswer(barTypeText, bars, query) {
  const from = Number(query.from);
  const to = Number(query.to);
  const wire = bars.map((bar) => tradeBarToWire(bar, STEP)).filter((bar) => bar.ot >= from && bar.ot < to);
  return {
    status: 200,
    body: {
      ok: true,
      data: {
        market: MARKET,
        barType: barTypeText,
        priceStep: STEP,
        from,
        to,
        bars: wire,
        truncated: false,
        nextTo: null,
        degraded: false,
        days: [],
        limits: { maxBars: 5000, maxDays: 3 },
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

function seriesOf(runtime) {
  return runtime.pipeline.series;
}

test("CE#533 a saved tick panel loads trade-bar history, not time history, and live trades continue it with the same boundaries", async (t) => {
  withHeatmapOff(t);
  const start = Date.now() - 30 * 60_000;
  const trades = makeTrades(40, start);
  const historyTrades = trades.slice(0, 25);
  const history = referenceBars({ kind: "tick", count: 4 }, historyTrades);
  assert.equal(history.at(-1).tradeBar.close, "open", "the newest history bar is still open");

  const mounted = await mountRuntimeForTest(t, {
    market: MARKET,
    priceStep: STEP,
    bars: [],
    panelState: { market: MARKET, timeframe: "1m", chartType: "candlestick", barType: "tick:4" },
    tradeBars: (query) => pageAnswer("tick:4", history, query),
  });
  const { runtime, dataSource } = mounted;
  await mounted.settle();

  assert.equal(runtime.getBarType(), "tick:4");
  assert.ok(dataSource.queriesOf("tradeBars").length >= 1, "trade-bar history was asked for");
  for (const query of dataSource.queriesOf("tradeBars")) {
    assert.equal(query.barType, "tick:4");
    assert.equal(query.market, MARKET);
    assert.equal(query.priceStep, STEP);
    assert.ok(query.to - query.from <= 3 * 86_400_000, "one request stays within 3 UTC days");
  }
  assert.equal(dataSource.queriesOf("stream").length + dataSource.queriesOf("collect").length + dataSource.queriesOf("fetch").length, 0,
    "no time-bucket history is loaded in trade-bar mode");
  assert.deepEqual(seriesOf(runtime).listReadonly().map(shape), history.map(shape));
  assert.equal(runtime.getTradeBarStatus().mode, "trade");
  assert.equal(runtime.getTradeBarStatus().history, "ready");

  // Live trades: one repeat of a history trade, then new ones, delivered one at a time.
  for (const trade of trades.slice(24)) mounted.emitTrade(trade);
  await mounted.settle();
  await mounted.settle();

  const expected = referenceBars({ kind: "tick", count: 4 }, trades);
  assert.deepEqual(seriesOf(runtime).listReadonly().map(shape), expected.map(shape), "live bars close where the backend rules close them");
  const keys = seriesOf(runtime).listReadonly().map((bar) => bar.startTime);
  assert.deepEqual(keys, [...keys].sort((a, b) => a - b));
  assert.equal(new Set(keys).size, keys.length, "bar keys are unique and ordered (index axis)");
});

test("CE#533 a disabled backend endpoint reports unsupported once and bars build from live trades", async (t) => {
  withHeatmapOff(t);
  const start = Date.now() - 10 * 60_000;
  const trades = makeTrades(9, start);
  let calls = 0;
  const mounted = await mountRuntimeForTest(t, {
    market: MARKET,
    priceStep: STEP,
    bars: [],
    panelState: { market: MARKET, timeframe: "1m", chartType: "footprint", barType: "volume:0.5" },
    tradeBars: () => {
      calls++;
      return { status: disabledCase.status, body: disabledCase.response };
    },
  });
  const { runtime, hook } = mounted;
  await mounted.settle();
  assert.equal(calls, 1, "a 404 TRADE_BARS_DISABLED is not retried");
  const status = runtime.getTradeBarStatus();
  assert.equal(status.history, "unsupported");
  assert.equal(status.code, "TRADE_BARS_DISABLED");
  assert.equal(hook.getAttribute("data-trade-bar-history"), "unsupported");

  for (const trade of trades) mounted.emitTrade(trade);
  await mounted.settle();
  await mounted.settle();
  const expected = referenceBars({ kind: "volume", amount: 0.5 }, trades);
  assert.deepEqual(seriesOf(runtime).listReadonly().map(shape), expected.map(shape));
  runtime.pipeline.series.listReadonly();
  assert.equal(calls, 1);
});

test("CE#533 without the data port, trade bars build from live trades and history reports unsupported", async (t) => {
  withHeatmapOff(t);
  const mounted = await mountRuntimeForTest(t, {
    market: MARKET,
    priceStep: STEP,
    bars: [],
    panelState: { market: MARKET, timeframe: "1m", chartType: "candlestick", barType: "range:1" },
  });
  await mounted.settle();
  assert.equal(mounted.runtime.getTradeBarStatus().history, "unsupported");
  assert.equal(mounted.runtime.getTradeBarStatus().code, "TRADE_BARS_UNAVAILABLE");
});

test("CE#533 time stays the default; setBarType switches modes, rejects invalid values and TPO keeps time bars", async (t) => {
  withHeatmapOff(t);
  const start = Date.now() - 30 * 60_000;
  const history = referenceBars({ kind: "tick", count: 3 }, makeTrades(12, start));
  const mounted = await mountRuntimeForTest(t, {
    market: MARKET,
    priceStep: STEP,
    bars: [],
    panelState: { market: MARKET, timeframe: "1m", chartType: "candlestick" },
    tradeBars: (query) => pageAnswer("tick:3", history, query),
  });
  const { runtime, dataSource, stateChanges } = mounted;
  await mounted.settle();
  assert.equal(runtime.getBarType(), "time");
  assert.equal("barType" in runtime.getState(), false, "an old layout is not rewritten");
  assert.equal(runtime.getTradeBarStatus().mode, "time");
  assert.equal(dataSource.queriesOf("tradeBars").length, 0);

  assert.equal(runtime.setBarType("tick:0"), false);
  assert.equal(runtime.setBarType("minutes:5"), false);
  assert.equal(runtime.getBarType(), "time");

  assert.equal(runtime.setBarType("tick:3"), true);
  await mounted.settle();
  assert.equal(runtime.getBarType(), "tick:3");
  assert.equal(runtime.getState().barType, "tick:3");
  assert.equal(stateChanges.at(-1)?.barType, "tick:3", "the bar type is saved per panel");
  assert.deepEqual(seriesOf(runtime).listReadonly().map(shape), history.map(shape));

  // TPO cannot draw trade bars: the panel keeps its saved bar type but draws time bars.
  runtime.setChartType("tpo");
  await mounted.settle();
  assert.equal(runtime.getBarType(), "time");
  assert.equal(runtime.getState().barType, "tick:3");
  assert.equal(seriesOf(runtime).tradeBarType, null);

  runtime.setChartType("candlestick");
  await mounted.settle();
  assert.equal(runtime.getBarType(), "tick:3");

  const streamsBefore = dataSource.queriesOf("stream").length + dataSource.queriesOf("collect").length + dataSource.queriesOf("fetch").length;
  assert.equal(runtime.setBarType("time"), true);
  await mounted.settle();
  assert.equal(runtime.getBarType(), "time");
  assert.equal(seriesOf(runtime).tradeBarType, null);
  const streamsAfter = dataSource.queriesOf("stream").length + dataSource.queriesOf("collect").length + dataSource.queriesOf("fetch").length;
  assert.ok(streamsAfter > streamsBefore, "returning to time bars loads time history again");
});

const MA_LINE = { method: "ema", period: 5, color: "#fff", enabled: true };
function indicatorSet() {
  return [
    { id: "vwap-533", type: "vwap", title: "VWAP", visible: true, paneId: "price", order: 0, placement: "price-overlay", settings: {} },
    { id: "oi-533", type: "cross-exchange-open-interest", title: "OI", visible: true, paneId: "oi", order: 1, placement: "separate-pane", settings: {} },
    { id: "ema-533", type: "moving-average", title: "EMA", visible: true, paneId: "price", order: 2, placement: "price-overlay", settings: { lines: [{ ...MA_LINE, id: "c", timeframe: "chart" }] } },
    { id: "daily-533", type: "moving-average", title: "D EMA", visible: true, paneId: "price", order: 3, placement: "price-overlay", settings: { lines: [{ ...MA_LINE, id: "d", timeframe: "daily" }] } },
    { id: "rsi-533", type: "rsi", title: "RSI", visible: true, paneId: "rsi", order: 4, placement: "separate-pane", settings: {} },
  ];
}

test("CE#533 indicators that need clock time say unsupported on trade bars; index-based ones keep running; time mode is untouched", async (t) => {
  withHeatmapOff(t);
  const { TRADE_BAR_UNSUPPORTED_MESSAGE } = await import("../dist/core/tradeBars/tradeBarSupport.js");
  const { configureIndicatorDataSource, tryIndicatorDataSource } = await import("../dist/features/indicators/indicatorDataSource.js");
  const previousIndicatorSource = tryIndicatorDataSource();
  t.after(() => configureIndicatorDataSource(previousIndicatorSource));
  configureIndicatorDataSource({
    requestLiquidationSeries: () => ({ status: "idle" }),
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    requestFuturesPositioningSeries: () => ({ status: "idle" }),
  });
  const start = Date.now() - 30 * 60_000;
  const history = referenceBars({ kind: "tick", count: 2 }, makeTrades(30, start));
  const mounted = await mountRuntimeForTest(t, {
    market: MARKET,
    priceStep: STEP,
    bars: [],
    panelState: { market: MARKET, timeframe: "1m", chartType: "candlestick", barType: "tick:2", indicators: indicatorSet() },
    tradeBars: (query) => pageAnswer("tick:2", history, query),
  });
  const { runtime } = mounted;
  await mounted.settle();
  const byId = (snapshot) => Object.fromEntries(snapshot.indicators.map((item) => [item.instanceId, item]));
  const unsupportedOnTradeBars = (item) => item.status === "unsupported" && item.warnings.includes(TRADE_BAR_UNSUPPORTED_MESSAGE);

  const trade = byId(runtime.getAnalysisSnapshot());
  for (const id of ["vwap-533", "oi-533", "daily-533"]) {
    assert.ok(unsupportedOnTradeBars(trade[id]), `${id} is marked unsupported on tick bars`);
    assert.deepEqual(trade[id].series, []);
  }
  for (const id of ["ema-533", "rsi-533"]) {
    assert.equal(unsupportedOnTradeBars(trade[id]), false, `${id} runs on bar index`);
  }

  // The orderbook heatmap buckets by time, so it does not draw on trade bars.
  const fakeHeatmap = { draw() {}, drawHover() {}, releaseRasterCache() {}, currentBucketStep: () => 0 };
  const realHeatmap = runtime.orderbookHeatmap;
  runtime.orderbookHeatmap = fakeHeatmap;
  assert.equal(runtime.drawnOrderbookHeatmap, null, "no heatmap draws on tick bars");

  // Same indicators on time bars: nothing is switched off for the trade-bar reason.
  runtime.setBarType("time");
  await mounted.settle();
  assert.equal(runtime.drawnOrderbookHeatmap, fakeHeatmap, "the heatmap draws again on time bars");
  runtime.orderbookHeatmap = realHeatmap;
  const time = byId(runtime.getAnalysisSnapshot());
  for (const item of Object.values(time)) {
    assert.equal(unsupportedOnTradeBars(item), false, `${item.instanceId} keeps its time-mode behaviour`);
  }
});

test("CE#533 the indicator gate: only trade-bar charts switch indicators off, and only the listed ones", async () => {
  const { tradeBarUnsupportedPrepared, isTradeBarUnsupportedPrepared } = await import("../dist/features/indicators/tradeBarIndicatorGate.js");
  const { TRADE_BAR_UNSUPPORTED_INDICATORS, tradeBarIndicatorSupport } = await import("../dist/core/tradeBars/tradeBarSupport.js");
  const chart = { market: MARKET, timeframe: "1m", intervalMs: 60_000 };
  for (const type of Object.keys(TRADE_BAR_UNSUPPORTED_INDICATORS)) {
    assert.equal(tradeBarUnsupportedPrepared(type, chart), null, `${type} runs on time bars`);
    assert.equal(tradeBarUnsupportedPrepared(type, { ...chart, barType: "time" }), null);
    const prepared = tradeBarUnsupportedPrepared(type, { ...chart, barType: "volume:10" });
    assert.ok(isTradeBarUnsupportedPrepared(prepared), `${type} is off on volume bars`);
    assert.equal(prepared.status, "unsupported");
  }
  for (const type of ["rsi", "macd", "delta", "cvd", "volume", "bollinger-bands", "trade-count"]) {
    assert.equal(tradeBarUnsupportedPrepared(type, { ...chart, barType: "range:5" }), null, `${type} runs on bar index`);
  }
  assert.equal(tradeBarIndicatorSupport("moving-average", { lines: [{ timeframe: "chart" }, { timeframe: "weekly", enabled: false }] }).supported, true);
  assert.equal(tradeBarIndicatorSupport("moving-average", { lines: [{ timeframe: "weekly" }] }).supported, false);
  assert.equal(tradeBarIndicatorSupport("moving-average", { sourceTimeframe: "daily" }).supported, false, "older saved settings with a daily source");
  assert.equal(isTradeBarUnsupportedPrepared({ status: "unsupported", message: "other" }), false, "an indicator's own unsupported state is left alone");
});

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

async function mountWorker(panelId) {
  const mainPorts = makePortPair();
  const historyPorts = makePortPair();
  const ingressPorts = makePortPair();
  const runtime = new ChartWorkerPanelRuntime({
    panelId,
    marketId: MARKET,
    backendPreference: "canvas2d",
    createScratchCanvas: () => makeScratchCanvas(),
  });
  runtime.attachPorts({ mainPort: mainPorts.portB, historyPort: historyPorts.portB, ingressPort: ingressPorts.portB });
  const diagnostics = [];
  const bridge = new WorkerChartHostBridge({ panelId, marketId: MARKET, onDiagnostic: (payload) => diagnostics.push(payload) });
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
  let historySeq = 0;
  let ingressSeq = 0;
  let tickSeq = 1;
  const envelope = (channel, kind, payload, seq) => ({ channel, kind, panelId, marketId: MARKET, generation: 0, seq, revision: seq, payload });
  return {
    runtime,
    bridge,
    diagnostics,
    sendTradeBatch: (trades) => {
      const values = new Float64Array(trades.length * INGRESS_TICKS_STRIDE_V2);
      trades.forEach((trade, i) => values.set(
        [trade.time, trade.price, trade.qty, trade.isBuy ? 1 : -1, Number(trade.id), trade.tradeCount, 0],
        i * INGRESS_TICKS_STRIDE_V2,
      ));
      ingressPorts.portA.postMessage(envelope("ingress", "ingress:ticks", {
        buffer: values.buffer, count: trades.length, firstSeq: tickSeq, schema: 2,
      }, ++ingressSeq));
      tickSeq += trades.length;
    },
    sendTradeBars: (payload) => historyPorts.portA.postMessage(envelope("history", "history:trade-bars", payload, ++historySeq)),
    sendTrade: (trade) => ingressPorts.portA.postMessage(envelope("ingress", "ingress:tick", {
      price: trade.price,
      size: trade.qty,
      timestamp: trade.time,
      side: trade.isBuy ? "buy" : "sell",
      tradeId: trade.id,
      liquidation: trade.liquidation,
    }, ++ingressSeq)),
    dispose: () => { runtime.dispose(); bridge.dispose(); },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("CE#533 worker parity: the same trade-bar history and live trades give the same bars as the main thread", async (t) => {
  withHeatmapOff(t);
  const start = Date.now() - 30 * 60_000;
  // The worker's tick message carries no aggregated-trade count, so one trade per message.
  const trades = makeTrades(40, start).map((trade) => ({ ...trade, tradeCount: 1 }));
  const history = referenceBars({ kind: "tick", count: 4 }, trades.slice(0, 25));

  const mounted = await mountRuntimeForTest(t, {
    market: MARKET,
    priceStep: STEP,
    bars: [],
    panelState: { market: MARKET, timeframe: "1m", chartType: "footprint", barType: "tick:4" },
    tradeBars: (query) => pageAnswer("tick:4", history, query),
  });
  await mounted.settle();
  for (const trade of trades.slice(24)) mounted.emitTrade(trade);
  await mounted.settle();
  await mounted.settle();
  const mainBars = seriesOf(mounted.runtime).listReadonly().map(shape);

  const worker = await mountWorker("wp-trade-bars-533");
  t.after(() => worker.dispose());
  assert.equal(worker.runtime.getDiagnostics().barType, "time", "the worker starts on time bars");
  worker.bridge.sendStateUpdate({ chartType: "footprint", barType: "tick:4", priceStep: STEP });
  await tick();
  assert.equal(worker.runtime.getDiagnostics().barType, "tick:4");

  // A page for another bar type is dropped; then the real page and the same live trades.
  worker.sendTradeBars({ barType: "tick:9", placement: "latest", priceStep: STEP, bars: history.map((bar) => tradeBarToWire(bar, STEP)) });
  await tick();
  assert.equal(worker.runtime.series.length, 0, "a page for another bar type is dropped");
  worker.sendTradeBars({ barType: "tick:4", placement: "latest", priceStep: STEP, bars: history.map((bar) => tradeBarToWire(bar, STEP)) });
  await tick();
  for (const trade of trades.slice(24)) worker.sendTrade(trade);
  await tick();

  const workerBars = worker.runtime.series.listReadonly().map(shape);
  assert.deepEqual(workerBars, mainBars, "worker and main thread close the same bars");
  assert.deepEqual(mainBars, referenceBars({ kind: "tick", count: 4 }, trades).map(shape), "both match the backend rules");

  // TPO keeps time bars in the worker too; switching back restores the saved bar type.
  worker.bridge.sendStateUpdate({ chartType: "tpo" });
  await tick();
  assert.equal(worker.runtime.getDiagnostics().barType, "time");
  worker.bridge.sendStateUpdate({ chartType: "candlestick" });
  await tick();
  assert.equal(worker.runtime.getDiagnostics().barType, "tick:4");

  // With the endpoint off, `none` builds bars from live trades alone.
  worker.sendTradeBars({ barType: "tick:4", placement: "none", priceStep: STEP, bars: [] });
  await tick();
  const fresh = makeTrades(10, Date.now() - 60_000).map((trade, i) => ({ ...trade, id: String(9000 + i), tradeCount: 1 }));
  for (const trade of fresh) worker.sendTrade(trade);
  await tick();
  assert.deepEqual(worker.runtime.series.listReadonly().map(shape), referenceBars({ kind: "tick", count: 4 }, fresh).map(shape));
});

test("CE#733 + CE#731 worker trade bars: batches that overlap history count once, and a gap is announced and repaired", async (t) => {
  withHeatmapOff(t);
  const type = { kind: "tick", count: 4 };
  const trades = makeTrades(60, Date.now() - 30 * 60_000);
  const wire = (from, to) => referenceBars(type, trades.slice(0, to)).map((bar) => tradeBarToWire(bar, STEP)).filter((bar) => bar.ot >= from);
  const page = (placement, from, to) => ({ barType: "tick:4", placement, priceStep: STEP, bars: wire(from, to) });
  const worker = await mountWorker("wp-trade-bars-733");
  t.after(() => worker.dispose());
  worker.bridge.sendStateUpdate({ chartType: "footprint", barType: "tick:4", priceStep: STEP });
  await tick();
  worker.sendTradeBars(page("latest", 0, 25));
  await tick();
  worker.sendTradeBatch(trades.slice(10, 32));
  await tick();
  const bars = () => worker.runtime.series.listReadonly().map((bar) => ({ ...shape(bar), count: bar.count }));
  const expected = (count) => referenceBars(type, trades.slice(0, count)).map((bar) => ({ ...shape(bar), count: bar.count }));
  assert.deepEqual(bars(), expected(32));
  const gaps = () => worker.diagnostics.filter((payload) => payload.type === "trade-bar-gap");
  assert.deepEqual(gaps(), []);

  worker.sendTradeBatch(trades.slice(40, 50));
  await tick();
  const [gap] = gaps();
  assert.equal(gap.open, true);
  assert.equal(gap.to, trades[49].time);
  assert.equal(gap.from, worker.runtime.series.listReadonly().find((bar) => bar.tradeBar.lastId >= 1032).tradeBar.openTime);
  worker.sendTradeBars(page("repair", gap.from, 45));
  await tick();
  assert.deepEqual(bars(), expected(50));
  assert.deepEqual(gaps().at(-1), { type: "trade-bar-gap", open: false, from: null, to: null });

  // Without history to load from, the host answers `none` and the bars go on.
  worker.sendTradeBatch(trades.slice(55, 57));
  await tick();
  assert.equal(gaps().at(-1).open, true);
  worker.sendTradeBars({ ...page("none", 0, 0), bars: [] });
  await tick();
  assert.equal(gaps().at(-1).open, false);
  assert.equal(worker.runtime.series.tradeBarDiagnostics().pending, 0);
});

test("CE#733 worker ticks: a liquidation that carries a trade's id does not hide it, nor the other way round", async (t) => {
  withHeatmapOff(t);
  const worker = await mountWorker("wp-liquidation-733");
  t.after(() => worker.dispose());
  const [first, second] = makeTrades(2, Math.floor(Date.now() / 60_000) * 60_000);
  worker.sendTrade(first);
  worker.sendTrade({ ...first, liquidation: true });
  worker.sendTrade({ ...second, liquidation: true });
  worker.sendTrade(second);
  await tick();
  const main = new FootprintSeries(worker.runtime.series.config);
  for (const trade of [first, second]) {
    main.addTrade({ ...trade, tradeCount: undefined });
    main.addTrades([{ ...trade, tradeCount: undefined, liquidation: true }], { dedupe: false });
  }
  const total = (series) => series.listReadonly().map((bar) => [bar.startTime, bar.volume, bar.count, bar.liquidationBuyVol, bar.liquidationSellVol]);
  assert.deepEqual(total(worker.runtime.series), total(main));
  assert.equal(main.listReadonly().reduce((sum, bar) => sum + bar.volume, 0), first.qty + second.qty);
});
