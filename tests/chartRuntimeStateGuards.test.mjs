import test from "node:test";
import assert from "node:assert/strict";
import { configureOrderbookHeatmapSettingsSource, orderbookHeatmapSettingsSource } from "../dist/features/orderbook/heatmapSettingsSource.js";
import { mountRuntimeForTest } from "./support/mountedChartRuntime.mjs";

// The runtime's own state: what survives dispose, which late answers it takes, and when a pushed
// panel state or an analysis snapshot counts as changed (CE #672, #704, #705, #706, #707).

const MARKET = "BINANCE_FUTURES:btcusdt";
const OTHER = "BINANCE_FUTURES:ethusdt";
const INTERVAL = 60_000;
const BAR_COUNT = 40;

function bars() {
  const end = Math.floor(Date.now() / INTERVAL) * INTERVAL;
  return Array.from({ length: BAR_COUNT }, (_, i) => ({
    startTime: end - (BAR_COUNT - i) * INTERVAL,
    open: 100, high: 103, low: 99, close: 101, volume: 5, delta: 1, count: 3,
    cells: new Map([[100, { priceBin: 100, buyVol: 3, sellVol: 2, buyCount: 2, sellCount: 1 }]]),
    hasRef: true, completeness: "complete", sources: ["history"],
  }));
}

async function mount(t, panelState = {}, services = {}) {
  let previous = null;
  try { previous = orderbookHeatmapSettingsSource(); } catch { previous = null; }
  t.after(() => { if (previous) configureOrderbookHeatmapSettingsSource(previous); });
  configureOrderbookHeatmapSettingsSource({
    settingsFor: () => ({
      mode: "off", unit: "btc", bucketStep: 25, opacity: 0.85, scaleMode: "fixed",
      fixedCeiling: { usd: 1, btc: 1 }, single: { usd: 1, btc: 10 }, aggregated: { usd: 1, btc: 10 },
    }),
    onChange: () => () => {},
  });
  return mountRuntimeForTest(t, {
    market: MARKET,
    priceStep: 1,
    bars: bars(),
    services,
    panelId: `state-guards-${Math.random().toString(36).slice(2)}`,
    panelState: { market: MARKET, timeframe: "1m", scaleMode: "linear", chartType: "candlestick", ...panelState },
  });
}

const rsi = (length = 14) => ({
  id: "rsi-1", type: "rsi", title: "RSI", visible: true, paneId: "rsi", order: 0, placement: "separate-pane", settings: { length },
});

test("#704 a disposed runtime ignores activate, invalidate and a second dispose", async (t) => {
  const { runtime, env } = await mount(t);
  runtime.dispose();
  env.win.runAllFrames();

  let levelDisposals = 0;
  const realDispose = runtime.levelContextController.dispose;
  runtime.levelContextController.dispose = () => { levelDisposals++; };
  let frames = 0;
  const realRaf = env.win.requestAnimationFrame;
  env.win.requestAnimationFrame = (cb) => { frames++; return realRaf(cb); };
  let paused = null;
  runtime.pipeline.setPaused = (value) => { paused = value; };

  runtime.activate();
  runtime.invalidate();
  runtime.deactivate();
  runtime.dispose();
  runtime.session.activate();
  runtime.session.invalidateSurface(1);

  assert.equal(frames, 0, "nothing is scheduled after dispose");
  assert.equal(paused, null, "the pipeline is not resumed or paused again");
  assert.equal(levelDisposals, 0, "the second dispose does nothing");
  runtime.levelContextController.dispose = realDispose;
});

test("#706 a price step that arrives after the market changed is dropped", async (t) => {
  const waiting = [];
  const { runtime, settle } = await mount(t);
  runtime.svc.fetchPriceStep = (market) => new Promise((resolve) => waiting.push({ market, resolve }));
  const applied = [];
  runtime.pipeline.setPriceStep = (step) => { applied.push(step); };

  const late = runtime.setPriceStep(null);
  runtime.updateState({ ...runtime.getState(), market: OTHER });
  await settle();
  assert.equal(waiting[0].market, MARKET);
  waiting[0].resolve(5);
  await late;
  assert.deepEqual(applied, [], "the old market's step is not applied to the new market");
});

test("#706 the latest price step request wins over an older pending lookup", async (t) => {
  let resolveLookup;
  const { runtime } = await mount(t);
  runtime.svc.fetchPriceStep = () => new Promise((resolve) => { resolveLookup = resolve; });
  const applied = [];
  const real = runtime.pipeline.setPriceStep.bind(runtime.pipeline);
  runtime.pipeline.setPriceStep = (step) => { applied.push(step); real(step); };

  const lookup = runtime.setPriceStep(null);
  const explicit = runtime.setPriceStep(2);
  resolveLookup(7);
  await Promise.all([lookup, explicit]);
  assert.deepEqual(applied, [2]);
  assert.equal(runtime.getPriceStep(), 2);
});

test("#707 an equal copy of the state restores nothing; edited content is applied, also in place", async (t) => {
  const indicators = [rsi()];
  const horizontalViews = { candle: { barSpacing: 9, intervalMs: INTERVAL } };
  const { runtime } = await mount(t, { indicators, horizontalViews });
  let restores = 0;
  const realRestore = runtime.indicatorController.restore.bind(runtime.indicatorController);
  runtime.indicatorController.restore = (next) => { restores++; realRestore(next); };
  let loads = 0;
  const realLoad = runtime.horizontalViews.load.bind(runtime.horizontalViews);
  runtime.horizontalViews.load = (next) => { loads++; realLoad(next); };

  runtime.updateState(structuredClone(runtime.getState()));
  assert.deepEqual([restores, loads], [0, 0], "equal content in new objects");

  const pushed = structuredClone(runtime.getState());
  pushed.indicators[0].settings.length = 21;
  pushed.horizontalViews.candle.barSpacing = 12;
  runtime.updateState(pushed);
  assert.deepEqual([restores, loads], [1, 1], "changed content");
  assert.equal(runtime.listIndicators()[0].settings.length, 21);

  pushed.indicators[0].settings.length = 34;
  pushed.horizontalViews.candle.barSpacing = 15;
  runtime.updateState(pushed);
  assert.deepEqual([restores, loads], [2, 2], "the same object, edited in place");
  assert.equal(runtime.listIndicators()[0].settings.length, 34);
  assert.equal(runtime.horizontalViews.snapshot().candle.barSpacing, 15);

  // An edit made on the chart is the current content: pushing it back restores nothing,
  // pushing the state from before the edit does.
  const before = structuredClone(runtime.getState());
  runtime.setIndicatorVisible("rsi-1", false);
  runtime.updateState(structuredClone(runtime.getState()));
  assert.equal(restores, 2);
  runtime.updateState(before);
  assert.equal(restores, 3);
  assert.equal(runtime.listIndicators()[0].visible, true);
});

test("#705 editing a returned analysis snapshot does not reach the next one", async (t) => {
  const { runtime } = await mount(t, { indicators: [rsi()] });
  const options = { now: Date.now() };
  const first = runtime.getAnalysisSnapshot(options);
  const count = first.candles.length;
  assert.ok(count > 1);
  first.candles.length = 1;
  first.candles[0].close = -1;
  first.indicators.length = 0;
  first.warnings.push("edited");

  const second = runtime.getAnalysisSnapshot(options);
  assert.equal(second.candles.length, count);
  assert.equal(second.candles[0].close, 101);
  assert.equal(second.indicators.length, 1);
  assert.ok(!second.warnings.includes("edited"));
});

test("#672 a new analysis run or another failed period builds a new snapshot at the same revision and status", async (t) => {
  const revision = {
    market: MARKET, revision: 4,
    canonical: { status: "partial", market: MARKET, runKey: "a", generation: 1, revision: 4, failedPeriods: ["weekly"] },
  };
  const { runtime } = await mount(t, {}, { getAnalysisRevisionSnapshot: () => structuredClone(revision) });
  const options = { now: Date.now() };
  const read = () => { runtime.getAnalysisSnapshot(options); return runtime.lastAnalysisSnapshotCache; };
  let cached = read();
  assert.equal(read(), cached, "an unchanged revision reuses the snapshot");
  for (const change of [
    () => { revision.canonical.failedPeriods = ["monthly"]; },
    () => { revision.canonical.runKey = "b"; },
    () => { revision.canonical.generation = 2; },
    () => { revision.revision = 5; },
  ]) {
    change();
    const next = read();
    assert.notEqual(next, cached);
    cached = next;
  }
});

test("FE #1728 getBarCount reports every loaded bar and asks for no footprint cells", async (t) => {
  const { runtime } = await mount(t);
  assert.equal(runtime.getBarCount(), runtime.pipeline.series.length);
  assert.ok(runtime.getBarCount() >= BAR_COUNT);
  assert.ok(!runtime.getFootprintCellConsumers().includes("analysis-snapshot"));
});
