// CE #738: a history page must not move the bars a worker chart shows. The view counts bars from
// the oldest one, so bars put in front used to push it back in time by their number.
import test from "node:test";
import assert from "node:assert/strict";
import { TradeBarBuilder, tradeBarInputFromAggTrade } from "../dist/core/tradeBars/tradeBarBuilder.js";
import { tradeBarToWire } from "../dist/core/tradeBars/tradeBarContract.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";

const PANEL = "wp-738";
const MARKET = "BINANCE_FUTURES:btcusdt";
const STEP = 0.5;
const START = Date.UTC(2026, 11, 1);
const TICK = { kind: "tick", count: 4 };

function portPair() {
  const listeners = [new Set(), new Set()];
  const side = (own, other) => ({
    postMessage(data) { for (const listener of listeners[other]) listener({ data }); },
    addEventListener(type, listener) { if (type === "message") listeners[own].add(listener); },
    removeEventListener(type, listener) { if (type === "message") listeners[own].delete(listener); },
  });
  return [side(0, 1), side(1, 0)];
}

function scratchCanvas() {
  const ctx = new Proxy({ measureText: (text) => ({ width: String(text).length * 6 }), getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }) }, {
    get: (target, key) => target[key] ?? (() => {}),
  });
  return { width: 640, height: 360, getContext: () => ctx };
}

const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

async function mountPanel(t) {
  const runtime = new ChartWorkerPanelRuntime({
    panelId: PANEL, marketId: MARKET, backendPreference: "canvas2d", createScratchCanvas: scratchCanvas,
  });
  t.after(() => runtime.dispose());
  const [main, mainPort] = portPair();
  const [history, historyPort] = portPair();
  const [ingress, ingressPort] = portPair();
  runtime.attachPorts({ mainPort, historyPort, ingressPort });
  let seq = 0;
  const send = (port, channel, kind, payload) => port.postMessage({
    channel, kind, panelId: PANEL, marketId: MARKET, generation: 0, seq: ++seq, revision: seq, payload,
  });
  send(main, "main", "main:init", {
    surfaces: ["gpu-scene", "annotation", "interaction"].map((role, zIndex) => ({ role, zIndex, width: 640, height: 360, dpr: 1 })),
    viewport: { width: 640, height: 360, dpr: 1 },
    backendPreference: "canvas2d",
  });
  await runtime.waitUntilReady();
  const { view, series } = runtime;
  return {
    runtime, view, series,
    state: (patch) => send(main, "main", "main:state-update", patch),
    timeBars: (bars) => send(history, "history", "history:chunk", { timeframe: "1m", bars, hasMore: false, chunkIndex: 0 }),
    tradeBars: (bars, placement) => send(history, "history", "history:trade-bars", {
      barType: "tick:4", placement, priceStep: STEP, bars: bars.map((bar) => tradeBarToWire(bar, STEP)),
    }),
    trades: (trades) => {
      for (const trade of trades) {
        send(ingress, "ingress", "ingress:tick", {
          price: trade.price, size: trade.qty, timestamp: trade.time, side: trade.isBuy ? "buy" : "sell", tradeId: trade.id,
        });
      }
    },
    panBack: (count) => { view.offsetX += count * view.colWidth; },
    /** Time (first trade for trade bars) and place of every bar on screen. */
    screen: () => series.listReadonly()
      .map((bar, index) => [bar.tradeBar?.firstId ?? bar.startTime, view.xOfIndex(index)])
      .filter(([, x]) => x >= view.area.left && x <= view.area.left + view.area.width),
  };
}

const minuteBars = (from, to) => Array.from({ length: to - from }, (_, offset) => {
  const base = 42_000 + (from + offset) * 2;
  return { time: START + (from + offset) * 60_000, open: base, high: base + 5, low: base - 5, close: base + 1, volume: 3 };
});

/** `sameMs` puts that many trades in one millisecond. */
const makeTrades = (count, sameMs = 1) => Array.from({ length: count }, (_, i) => ({
  id: String(1_000 + i), time: START + Math.floor(i / sameMs) * 1_000, price: 42_000 + ((i * 7) % 11) * STEP,
  qty: 0.5, isBuy: i % 2 === 0, market: MARKET, tradeCount: 1,
}));

function tickBars(trades) {
  const builder = new TradeBarBuilder(TICK, STEP);
  const bars = [];
  for (const trade of trades) builder.push(tradeBarInputFromAggTrade(trade), bars);
  return builder.openBar ? [...bars, builder.openBar] : bars;
}

test("CE#738 older time bars leave the bars on screen in place, and the price axis fits them", async (t) => {
  const panel = await mountPanel(t);
  panel.timeBars(minuteBars(300, 700));
  panel.panBack(250);
  const before = panel.screen();
  assert.ok(before.length > 5);
  panel.timeBars(minuteBars(0, 300));
  assert.equal(panel.series.length, 700);
  assert.deepEqual(panel.screen(), before);
  const middle = 42_000 + ((before[0][0] + before.at(-1)[0]) / 2 - START) / 60_000 * 2;
  const centre = panel.view.priceOfY(panel.view.area.top + panel.view.area.height / 2);
  assert.ok(Math.abs(centre - middle) < 10, "the price axis fits the bars on screen");
});

test("CE#738 the newest bar keeps its place when older bars arrive, and newer bars do not move the view", async (t) => {
  const panel = await mountPanel(t);
  panel.timeBars(minuteBars(300, 400));
  const { area, colWidth } = panel.view;
  assert.equal(panel.view.xOfIndex(99), 2 * area.left + area.width - 3 * colWidth, "the first page is placed as before");
  const before = panel.screen();
  panel.timeBars(minuteBars(200, 300));
  assert.deepEqual(panel.screen(), before);
  const { offsetX } = panel.view;
  panel.timeBars(minuteBars(398, 402));
  assert.equal(panel.series.length, 202);
  assert.equal(panel.view.offsetX, offsetX);
});

for (const [name, sameMs] of [["", 1], [" that share their open time", 12]]) {
  test(`CE#738 older, reloaded and repaired trade bars${name} leave the bars on screen in place`, async (t) => {
    const panel = await mountPanel(t);
    const trades = makeTrades(2_000, sameMs);
    const all = tickBars(trades);
    panel.state({ chartType: "footprint", barType: "tick:4", priceStep: STEP });
    // The page starts inside a group of bars with one open time.
    panel.tradeBars(all.slice(200, 400), "latest");
    await settle();
    assert.equal(panel.series.length, 200);
    panel.panBack(80);
    const before = panel.screen();
    assert.ok(before.length > 5);

    panel.tradeBars(all.slice(100, 200), "older");
    assert.equal(panel.series.length, 300);
    assert.deepEqual(panel.screen(), before);

    // 1600..1639 arrive, 1640..1659 are lost.
    panel.trades(trades.slice(1_600, 1_640));
    panel.trades(trades.slice(1_660, 1_700));
    assert.notEqual(panel.series.tradeBarGap, null);
    panel.tradeBars(tickBars(trades.slice(0, 1_700)).slice(300), "repair");
    assert.equal(panel.series.tradeBarGap, null);
    assert.equal(panel.series.length, 325);
    assert.deepEqual(panel.screen(), before);

    panel.trades(trades.slice(1_720, 1_740));
    panel.tradeBars(tickBars(trades.slice(0, 1_740)).slice(33), "latest");
    assert.equal(panel.series.tradeBarGap, null);
    assert.equal(panel.series.length, 402);
    assert.deepEqual(panel.screen(), before);
  });
}
