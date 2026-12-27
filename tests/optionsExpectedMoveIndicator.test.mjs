import { chartLocale, configureChartLocale } from "../dist/core/chartLocale.js";
import test from "node:test";
import assert from "node:assert/strict";
import { FootprintSeries } from "../dist/core/model/footprint.js";
import { configureIndicatorDataSource, indicatorDataSource } from "../dist/features/indicators/indicatorDataSource.js";
import {
  indicatorRegistry,
  listIndicatorDefinitions,
  preloadIndicatorDefinition,
} from "../dist/features/indicators/registry.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const MONTH_TOKEN_MS = 30 * DAY_MS;

async function loadOptionsExpectedMoveModule() {
  try {
    return await import("../dist/features/indicators/builtins/optionsExpectedMove.js");
  } catch {
    return null;
  }
}

function makeBar(startTime, open, close = open) {
  return {
    startTime,
    open,
    high: Math.max(open, close) + 50,
    low: Math.min(open, close) - 50,
    close,
    volume: 100,
    delta: 0,
    count: 10,
    cells: new Map(),
    hasRef: true,
    cellRevision: 0,
  };
}

function makeCanvasRecorder() {
  const fills = [];
  const strokes = [];
  const texts = [];
  const moves = [];
  const lines = [];
  const state = [];
  const canvas = {
    width: 800,
    height: 400,
    globalAlpha: 1,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    save() {
      state.push({
        globalAlpha: this.globalAlpha,
        fillStyle: this.fillStyle,
        strokeStyle: this.strokeStyle,
        lineWidth: this.lineWidth,
      });
    },
    restore() {
      Object.assign(this, state.pop() ?? { globalAlpha: 1 });
    },
    beginPath() {},
    rect() {},
    clip() {},
    setTransform() {},
    clearRect() {},
    setLineDash() {},
    moveTo(x, y) {
      moves.push({ x, y });
    },
    lineTo(x, y) {
      lines.push({ x, y });
    },
    stroke() {
      strokes.push({
        alpha: this.globalAlpha,
        color: this.strokeStyle,
        lineWidth: this.lineWidth,
        lastMove: moves[moves.length - 1],
        lastLine: lines[lines.length - 1],
      });
    },
    fillRect(x, y, width, height) {
      fills.push({ x, y, width, height, alpha: this.globalAlpha, color: this.fillStyle });
    },
    fillText(text, x, y) {
      texts.push({ text: String(text), x, y, alpha: this.globalAlpha, color: this.fillStyle });
    },
    measureText(text) {
      return { width: String(text ?? "").length * 6 };
    },
    getContext(kind) {
      return kind === "2d" ? this : null;
    },
  };
  return { canvas, fills, strokes, texts, moves, lines };
}

function makeView(barsCount, minPrice = 80_000, maxPrice = 120_000) {
  const area = { left: 0, top: 20, width: 800, height: 320 };
  const colWidth = 800 / Math.max(1, barsCount);
  return {
    area,
    colWidth,
    xOfIndex: (index) => area.left + index * colWidth,
    yOfPrice: (price) => area.top + ((maxPrice - price) / (maxPrice - minPrice)) * area.height,
  };
}

function makeTermSnapshot(nowMs, updatedAtMs = nowMs - 60_000) {
  return {
    base: "BTC",
    updatedAtMs,
    points: [
      { expiry: "3DEC26", expirationTime: nowMs + 0.5 * DAY_MS, atmIvPct: 60, rr25Pct: null, fly25Pct: null, totalOiContracts: 100 },
      { expiry: "4DEC26", expirationTime: nowMs + 2.0 * DAY_MS, atmIvPct: 50, rr25Pct: null, fly25Pct: null, totalOiContracts: 120 },
      { expiry: "12DEC26", expirationTime: nowMs + 10.0 * DAY_MS, atmIvPct: 64, rr25Pct: null, fly25Pct: null, totalOiContracts: 140 },
      { expiry: "15JAN27", expirationTime: nowMs + 44.0 * DAY_MS, atmIvPct: 72, rr25Pct: null, fly25Pct: null, totalOiContracts: 160 },
    ],
  };
}

function withDataSource(sourceOverrides, fn) {
  let prev = null;
  try {
    prev = indicatorDataSource();
  } catch {
    prev = null;
  }
  configureIndicatorDataSource({
    requestLiquidationSeries: () => ({ status: "idle" }),
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    requestFuturesPositioningSeries: () => ({ status: "idle" }),
    fetchOptionsGexSurface: async () => {
      throw new Error("unused");
    },
    ...sourceOverrides,
  });
  return Promise.resolve().then(fn).finally(() => {
    if (prev !== null) configureIndicatorDataSource(prev);
  });
}

function makePortPair() {
  const listenersA = new Set();
  const listenersB = new Set();
  const portA = {
    postMessage(data) {
      for (const fn of [...listenersB]) fn({ data });
    },
    addEventListener(_type, fn) {
      listenersA.add(fn);
    },
    removeEventListener(_type, fn) {
      listenersA.delete(fn);
    },
    start() {},
    close() {},
  };
  const portB = {
    postMessage(data) {
      for (const fn of [...listenersA]) fn({ data });
    },
    addEventListener(_type, fn) {
      listenersB.add(fn);
    },
    removeEventListener(_type, fn) {
      listenersB.delete(fn);
    },
    start() {},
    close() {},
  };
  return { portA, portB };
}

function makeWorkerMockCanvas(recorder, width = 800, height = 400) {
  const mockCanvas = {
    width,
    height,
    getContext(kind) {
      if (kind === "2d") {
        return {
          ...recorder.canvas,
          canvas: mockCanvas,
          strokeRect() {},
          roundRect() {},
          fill() {},
          arc() {},
          strokeText() {},
          drawImage() {},
          createImageData(w, h) {
            return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
          },
          getImageData(_x, _y, w, h) {
            return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
          },
          putImageData() {},
        };
      }
      return null;
    },
  };
  return mockCanvas;
}

/** The labels follow the chart language, so tests that read Turkish ones choose it for themselves. */
function useTurkish(t) {
  const previous = chartLocale();
  t.after(() => configureChartLocale(previous));
  configureChartLocale({ ...previous, locale: () => "tr-TR", translate: (key) => key });
}

test("#476: ChartWorkerPanelRuntime preloads heavy options-expected-move and renders overlay parity with main thread", async (t) => {
  useTurkish(t);
  // Ensure definition is NOT preloaded beforehand so worker preload path is tested.
  const prevDef = indicatorRegistry["options-expected-move"];
  delete indicatorRegistry["options-expected-move"];

  const nowMs = Date.UTC(2026, 11, 2, 12, 0, 0);
  const realNow = Date.now;
  Date.now = () => nowMs;

  const dayStart = Date.UTC(2026, 11, 2, 0, 0, 0);
  const snapshot = makeTermSnapshot(nowMs, nowMs - 60_000);

  try {
    await withDataSource(
      {
        fetchOptionsVolTerm: async () => snapshot,
      },
      async () => {
        const annotationRecorder = makeCanvasRecorder();
        const scratchRecorder = makeCanvasRecorder();
        const mainPorts = makePortPair();
        const historyPorts = makePortPair();

        const runtime = new ChartWorkerPanelRuntime({
          panelId: "worker-em-1",
          marketId: "BINANCE_FUTURES:btcusdt",
          timeframe: "1h",
          intervalMs: HOUR_MS,
          priceStep: 1,
          pricePrecision: 2,
          backendPreference: "canvas2d",
          createScratchCanvas: () => makeWorkerMockCanvas(scratchRecorder, 800, 400),
        });
        runtime.attachPorts({
          mainPort: mainPorts.portB,
          historyPort: historyPorts.portB,
        });

        const bridge = new WorkerChartHostBridge({
          panelId: "worker-em-1",
          marketId: "BINANCE_FUTURES:btcusdt",
        });
        bridge.attachPorts({ mainPort: mainPorts.portA });

        bridge.sendInit(
          [
            { role: "gpu-scene", zIndex: 0, width: 800, height: 400, dpr: 1 },
            { role: "annotation", zIndex: 1, width: 800, height: 400, dpr: 1 },
            { role: "interaction", zIndex: 2, width: 800, height: 400, dpr: 1 },
          ],
          { width: 800, height: 400, dpr: 1 },
          {
            backendPreference: "canvas2d",
            offscreenCanvases: {
              annotation: makeWorkerMockCanvas(annotationRecorder, 800, 400),
            },
          },
        );
        await runtime.waitUntilReady();

        historyPorts.portA.postMessage({
          channel: "history",
          kind: "history:chunk",
          panelId: "worker-em-1",
          marketId: "BINANCE_FUTURES:btcusdt",
          generation: 0,
          seq: 1,
          revision: 1,
          payload: {
            timeframe: "1h",
            hasMore: false,
            chunkIndex: 0,
            bars: [
              { time: dayStart, open: 100_000, high: 104_000, low: 96_000, close: 100_200, volume: 10 },
              { time: dayStart + 6 * HOUR_MS, open: 100_200, high: 103_800, low: 96_500, close: 100_800, volume: 12 },
            ],
          },
        });

        bridge.sendStateUpdate({
          indicators: [
            {
              id: "em-worker-1",
              type: "options-expected-move",
              title: "Options Expected Move",
              visible: true,
              paneId: "main",
              order: 0,
              placement: "price-overlay",
              settings: {
                show1d: true,
                show1w: false,
                show1m: false,
                show1Sigma: true,
                show2Sigma: false,
              },
            },
          ],
        });
        await new Promise((r) => setTimeout(r, 20));

        // First render triggers fetchOptionsVolTerm
        assert.equal(runtime.renderNow(), true);
        await new Promise((r) => setTimeout(r, 20));
        // Second render paints bands once snapshot resolves
        assert.equal(runtime.renderNow(), true);

        const def = indicatorRegistry["options-expected-move"];
        assert.ok(def, "worker must preload heavy options-expected-move definition");
        assert.ok(
          annotationRecorder.texts.some((entry) => entry.text.includes("Tahmini")),
          "worker annotation canvas must draw Expected Move label containing Tahmini",
        );
        assert.ok(annotationRecorder.strokes.length >= 2, "worker must draw upper and lower 1σ band lines");

        // Main-thread prepareData parity check
        const series = new FootprintSeries({ intervalMs: HOUR_MS, priceStep: 1 });
        series.loadBars([
          makeBar(dayStart, 100_000, 100_200),
          makeBar(dayStart + 6 * HOUR_MS, 100_200, 100_800),
        ]);
        const mainPrepared = def.prepareData({
          ctx: makeCanvasRecorder().canvas,
          view: makeView(2),
          series,
          rect: { top: 20, height: 320 },
          range: [0, 2],
          instance: { id: "em-main-1", type: "options-expected-move", title: "Options Expected Move", visible: true, paneId: "main", order: 0, settings: def.defaultSettings() },
          settings: { ...def.defaultSettings(), show1w: false, show1m: false },
          chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1h", intervalMs: HOUR_MS },
          requestRefresh: () => {},
        });
        assert.equal(mainPrepared.status, "ok");
        assert.equal(mainPrepared.meta.bands.length, 1);
        assert.equal(mainPrepared.meta.bands[0].referencePrice, 100_000);

        runtime.dispose();
        bridge.dispose();
      },
    );
  } finally {
    Date.now = realNow;
    if (prevDef) indicatorRegistry["options-expected-move"] = prevDef;
  }
});

test("#476: options-expected-move is registered in heavy catalog with expected defaults and schema", async () => {
  const mod = await loadOptionsExpectedMoveModule();
  assert.ok(mod?.optionsExpectedMoveIndicatorDefinition, "optionsExpectedMoveIndicatorDefinition must be exported");

  const catalog = listIndicatorDefinitions();
  const entry = catalog.find((item) => item.type === "options-expected-move");
  assert.ok(entry, "catalog must include options-expected-move");
  assert.equal(entry.category, "derivatives");
  assert.equal(entry.defaultPane, "overlay");

  const def = await preloadIndicatorDefinition("options-expected-move");
  assert.ok(def, "preloadIndicatorDefinition('options-expected-move') must resolve");
  assert.equal(def.type, "options-expected-move");
  assert.equal(def.defaultPane, "overlay");
  assert.equal(def.canOverlay, true);
  assert.equal(def.defaultPlacement, "price-overlay");
  assert.deepEqual(def.supportedPlacements, ["price-overlay"]);
  assert.equal(def.paneHeight, 0);

  const defaults = def.defaultSettings();
  assert.equal(defaults.show1d, true);
  assert.equal(defaults.show1w, true);
  assert.equal(defaults.show1m, false);
  assert.equal(defaults.show1Sigma, true);
  assert.equal(defaults.show2Sigma, false);
  assert.equal(defaults.showPlotLabel, true);
  assert.equal(typeof defaults.color1d, "string");
  assert.equal(typeof defaults.color1w, "string");
  assert.equal(typeof defaults.color1m, "string");
});

test("#476: strict BTC/ETH only — unsupported altcoins return status unsupported with no BTC fallback", async () => {
  const mod = await loadOptionsExpectedMoveModule();
  assert.ok(mod?.optionsExpectedMoveIndicatorDefinition, "optionsExpectedMoveIndicatorDefinition must exist");
  const def = mod.optionsExpectedMoveIndicatorDefinition;

  const series = new FootprintSeries({ intervalMs: HOUR_MS, priceStep: 1 });
  series.loadBars([makeBar(Date.UTC(2026, 11, 2, 0, 0, 0), 150)]);

  let fetched = 0;
  await withDataSource(
    {
      fetchOptionsVolTerm: async () => {
        fetched++;
        return makeTermSnapshot(Date.UTC(2026, 11, 2, 12, 0, 0));
      },
    },
    () => {
      for (const market of ["BINANCE_FUTURES:solusdt", "BYBIT:XRPUSDT", "BINANCE:ETHWUSDT"]) {
        const prepared = def.prepareData({
          ctx: makeCanvasRecorder().canvas,
          view: makeView(1),
          series,
          rect: { top: 20, height: 320 },
          range: [0, 1],
          instance: { id: "em-unsup", type: "options-expected-move", title: "Options Expected Move", visible: true, paneId: "main", order: 0, settings: def.defaultSettings() },
          settings: def.defaultSettings(),
          chart: { market, timeframe: "1h", intervalMs: HOUR_MS },
          requestRefresh: () => {},
        });
        assert.equal(prepared.status, "unsupported", `${market} must return unsupported`);
        assert.ok(prepared.message && prepared.message.length > 0, "unsupported status must carry a clear message");
      }
      assert.equal(fetched, 0, "unsupported markets must never call fetchOptionsVolTerm");
    },
  );
});

test("#476: unconfigured fetchOptionsVolTerm renders empty no-data without throwing or setting error", async () => {
  const mod = await loadOptionsExpectedMoveModule();
  assert.ok(mod?.optionsExpectedMoveIndicatorDefinition, "optionsExpectedMoveIndicatorDefinition must exist");
  const def = mod.optionsExpectedMoveIndicatorDefinition;

  const series = new FootprintSeries({ intervalMs: HOUR_MS, priceStep: 1 });
  series.loadBars([makeBar(Date.UTC(2026, 11, 2, 0, 0, 0), 100_000)]);

  await withDataSource({ fetchOptionsVolTerm: undefined }, () => {
    const recorder = makeCanvasRecorder();
    const ctx = {
      ctx: recorder.canvas,
      view: makeView(1),
      series,
      rect: { top: 20, height: 320 },
      range: [0, 1],
      instance: { id: "em-unconf", type: "options-expected-move", title: "Options Expected Move", visible: true, paneId: "main", order: 0, settings: def.defaultSettings() },
      settings: def.defaultSettings(),
      chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1h", intervalMs: HOUR_MS },
      requestRefresh: () => {},
    };
    const prepared = def.prepareData(ctx);
    assert.equal(prepared.status, "no-data");
    assert.equal(prepared.error, undefined);
    assert.doesNotThrow(() => def.drawPriceOverlay(ctx, prepared));
    assert.equal(recorder.strokes.length, 0);
    assert.equal(recorder.fills.length, 0);
  });
});

test("#476: current period only and period boundary transition (UTC day & Monday 00:00 UTC week)", async () => {
  const mod = await loadOptionsExpectedMoveModule();
  assert.ok(mod?.optionsExpectedMoveIndicatorDefinition, "optionsExpectedMoveIndicatorDefinition must exist");
  const def = mod.optionsExpectedMoveIndicatorDefinition;

  // Sunday 2026-12-06 -> Monday 2026-12-07 00:00 UTC (with Nov 30 bar for 1M month boundary)
  const nov30Start = Date.UTC(2026, 10, 30, 0, 0, 0);
  const dec1Start = Date.UTC(2026, 11, 1, 0, 0, 0);
  const sunStart = Date.UTC(2026, 11, 6, 0, 0, 0);
  const monStart = Date.UTC(2026, 11, 7, 0, 0, 0);
  const nowMs = monStart + 4 * HOUR_MS;
  const realNow = Date.now;
  Date.now = () => nowMs;

  const snapshot = makeTermSnapshot(nowMs, nowMs - 30_000);
  const bars = [
    makeBar(nov30Start, 91_000, 91_500),     // prev month
    makeBar(dec1Start, 98_000, 98_400),      // current month open = 98_000
    makeBar(sunStart, 95_000, 95_500),       // prev day & prev week
    makeBar(sunStart + 12 * HOUR_MS, 96_000, 96_200),
    makeBar(monStart, 102_000, 102_500),     // current day & current week open = 102_000
    makeBar(monStart + 2 * HOUR_MS, 103_000, 103_100),
  ];
  const series = new FootprintSeries({ intervalMs: HOUR_MS, priceStep: 1 });
  series.loadBars(bars);

  try {
    await withDataSource(
      { fetchOptionsVolTerm: async () => snapshot },
      async () => {
        const recorder = makeCanvasRecorder();
        const view = makeView(bars.length, 85_000, 120_000);
        const ctx = {
          ctx: recorder.canvas,
          view,
          series,
          rect: { top: 20, height: 320 },
          range: [0, bars.length],
          instance: { id: "em-boundary", type: "options-expected-move", title: "Options Expected Move", visible: true, paneId: "main", order: 0, settings: def.defaultSettings() },
          settings: { ...def.defaultSettings(), show1d: true, show1w: true, show1m: false },
          chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1h", intervalMs: HOUR_MS },
          requestRefresh: () => {},
        };

        def.prepareData(ctx);
        await Promise.resolve();
        await Promise.resolve();

        const prepared = def.prepareData(ctx);
        assert.equal(prepared.status, "ok");
        assert.equal(prepared.meta.bands.length, 2, "only current 1D and current 1W bands must be prepared");
        for (const band of prepared.meta.bands) {
          assert.equal(band.periodStart, monStart, "only Monday 00:00 UTC period must be active");
          assert.equal(band.referencePrice, 102_000, "must use current period open (102_000), NOT Sunday open (95_000)");
        }

        def.drawPriceOverlay(ctx, prepared);
        // Every drawn rect/line must start at or after Monday bar x (>= xOfIndex(4)), never in Sunday's range [0..4)
        const mondayX = view.xOfIndex(4);
        assert.ok(recorder.fills.length >= 2);
        assert.ok(recorder.fills.every((fill) => fill.x >= mondayX - 1e-6), "old Sunday period must NOT be drawn");
        assert.ok(recorder.moves.every((pt) => pt.x >= mondayX - 1e-6), "band lines must NOT extend into old period");

        // 1M uses UTC calendar month open (Dec 1 = 98_000, not Nov 30 = 91_000)
        const prepared1m = def.prepareData({
          ...ctx,
          settings: { ...def.defaultSettings(), show1d: false, show1w: false, show1m: true },
        });
        assert.equal(prepared1m.status, "ok");
        assert.equal(prepared1m.meta.bands.length, 1);
        assert.equal(prepared1m.meta.bands[0].periodStart, dec1Start);
        assert.equal(prepared1m.meta.bands[0].referencePrice, 98_000);
      },
    );
  } finally {
    Date.now = realNow;
  }
});

test("#476: replay (asOfTime set) is blocked immediately with live-only status, no fetch, and no drawing", async () => {
  const mod = await loadOptionsExpectedMoveModule();
  assert.ok(mod?.optionsExpectedMoveIndicatorDefinition, "optionsExpectedMoveIndicatorDefinition must exist");
  const def = mod.optionsExpectedMoveIndicatorDefinition;

  const sunStart = Date.UTC(2026, 11, 6, 0, 0, 0);
  const monStart = Date.UTC(2026, 11, 7, 0, 0, 0);
  const nowMs = monStart + 4 * HOUR_MS;
  const realNow = Date.now;
  Date.now = () => nowMs;

  const series = new FootprintSeries({ intervalMs: HOUR_MS, priceStep: 1 });
  series.loadBars([
    makeBar(sunStart, 95_000, 95_500),
    makeBar(sunStart + 12 * HOUR_MS, 96_000, 96_200),
    makeBar(monStart, 102_000, 102_500),
  ]);

  let fetchCount = 0;
  try {
    await withDataSource(
      {
        fetchOptionsVolTerm: async () => {
          fetchCount++;
          return makeTermSnapshot(nowMs, nowMs - 30_000);
        },
      },
      () => {
        const recorder = makeCanvasRecorder();
        const replayCtx = {
          ctx: recorder.canvas,
          view: makeView(3, 85_000, 120_000),
          series,
          rect: { top: 20, height: 320 },
          range: [0, 3],
          instance: { id: "em-replay", type: "options-expected-move", title: "Options Expected Move", visible: true, paneId: "main", order: 0, settings: def.defaultSettings() },
          settings: def.defaultSettings(),
          chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1h", intervalMs: HOUR_MS, asOfTime: sunStart + 12 * HOUR_MS },
          requestRefresh: () => {},
        };

        const prepared = def.prepareData(replayCtx);
        assert.equal(prepared.status, "unsupported");
        assert.equal(prepared.meta.bands.length, 0);
        assert.match(prepared.message ?? "", /yalnız canlı grafikte|live chart only/i);
        assert.equal(fetchCount, 0, "replay must NOT fetch options vol term");

        def.drawPriceOverlay(replayCtx, prepared);
        assert.equal(recorder.fills.length, 0, "replay must draw 0 fills");
        assert.equal(recorder.strokes.length, 0, "replay must draw 0 strokes");
        assert.equal(def.getReadout(replayCtx, prepared, 0), null);

        const header = def.getHeaderLabel({ settings: replayCtx.settings, chart: replayCtx.chart, prepared });
        assert.match(header, /yalnız canlı grafikte|live chart only/i);
      },
    );
  } finally {
    Date.now = realNow;
  }
});

test("#476: timeframe skip omits horizons smaller than chart interval (1W skips 1D; 1M skips 1D+1W)", async () => {
  const mod = await loadOptionsExpectedMoveModule();
  assert.ok(mod?.optionsExpectedMoveIndicatorDefinition, "optionsExpectedMoveIndicatorDefinition must exist");
  const def = mod.optionsExpectedMoveIndicatorDefinition;

  const prevWeekStart = Date.UTC(2026, 10, 30, 0, 0, 0);
  const monStart = Date.UTC(2026, 11, 7, 0, 0, 0);
  const nowMs = Date.UTC(2026, 11, 9, 12, 0, 0); // Wednesday in same week
  const realNow = Date.now;
  Date.now = () => nowMs;

  const weeklySeries = new FootprintSeries({ intervalMs: WEEK_MS, priceStep: 1 });
  weeklySeries.loadBars([
    makeBar(prevWeekStart, 94_000, 96_000),
    makeBar(monStart, 101_000, 102_000),
  ]);

  let fetchCount = 0;
  try {
    await withDataSource(
      {
        fetchOptionsVolTerm: async () => {
          fetchCount++;
          return makeTermSnapshot(nowMs, nowMs - 30_000);
        },
      },
      async () => {
        const weeklyRec = makeCanvasRecorder();
        const weeklyCtx = {
          ctx: weeklyRec.canvas,
          view: makeView(2, 85_000, 125_000),
          series: weeklySeries,
          rect: { top: 20, height: 320 },
          range: [0, 2],
          instance: { id: "em-1w", type: "options-expected-move", title: "Options Expected Move", visible: true, paneId: "main", order: 0, settings: def.defaultSettings() },
          settings: { ...def.defaultSettings(), show1d: true, show1w: true, show1m: false },
          chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1W", intervalMs: WEEK_MS },
          requestRefresh: () => {},
        };

        def.prepareData(weeklyCtx);
        await Promise.resolve();
        await Promise.resolve();

        const weeklyPrepared = def.prepareData(weeklyCtx);
        assert.equal(weeklyPrepared.status, "ok");
        assert.equal(weeklyPrepared.meta.bands.length, 1, "1W chart must skip 1D and keep only 1W");
        assert.equal(weeklyPrepared.meta.bands[0].horizon, "1w");
        assert.equal(weeklyPrepared.meta.bands[0].periodStart, monStart);
        assert.equal(weeklyPrepared.meta.bands[0].referencePrice, 101_000);

        def.drawPriceOverlay(weeklyCtx, weeklyPrepared);
        assert.ok(weeklyRec.strokes.length >= 2);
        assert.equal(weeklyRec.texts.some((t) => t.text.includes("1D") || t.text.includes("1G")), false, "1D must not be drawn on 1W chart");
        assert.ok(weeklyRec.texts.some((t) => t.text.includes("1W") || t.text.includes("1H")), "1W must be drawn on 1W chart");

        // 3d chart skips 1D and keeps 1W (Dec 6 & Dec 9 align to 3 * DAY_MS)
        const threeDaySeries = new FootprintSeries({ intervalMs: 3 * DAY_MS, priceStep: 1 });
        threeDaySeries.loadBars([
          makeBar(monStart - DAY_MS, 99_000, 100_000),
          makeBar(monStart + 2 * DAY_MS, 101_500, 102_200),
        ]);
        const threeDayPrepared = def.prepareData({
          ...weeklyCtx,
          series: threeDaySeries,
          chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "3d", intervalMs: 3 * DAY_MS },
        });
        assert.equal(threeDayPrepared.status, "ok");
        assert.equal(threeDayPrepared.meta.bands.length, 1, "3d chart must skip 1D and keep only 1W");
        assert.equal(threeDayPrepared.meta.bands[0].horizon, "1w");
        assert.equal(threeDayPrepared.meta.bands[0].referencePrice, 101_500);

        // 1M chart with only 1D and 1W enabled skips all horizons without fetching
        const monthlySeries = new FootprintSeries({ intervalMs: MONTH_TOKEN_MS, priceStep: 1 });
        monthlySeries.loadBars([makeBar(Date.UTC(2026, 11, 1, 0, 0, 0), 98_000, 101_000)]);
        const prevFetchCount = fetchCount;
        const monthlyRec = makeCanvasRecorder();
        const monthlyCtx = {
          ctx: monthlyRec.canvas,
          view: makeView(1, 80_000, 130_000),
          series: monthlySeries,
          rect: { top: 20, height: 320 },
          range: [0, 1],
          instance: { id: "em-1m-skip", type: "options-expected-move", title: "Options Expected Move", visible: true, paneId: "main", order: 0, settings: def.defaultSettings() },
          settings: { ...def.defaultSettings(), show1d: true, show1w: true, show1m: false },
          chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1M", intervalMs: MONTH_TOKEN_MS },
          requestRefresh: () => {},
        };

        const monthlyPrepared = def.prepareData(monthlyCtx);
        assert.equal(monthlyPrepared.status, "unsupported");
        assert.equal(monthlyPrepared.meta.bands.length, 0);
        assert.match(monthlyPrepared.message ?? "", /zaman dilimi|timeframe/i);
        assert.equal(fetchCount, prevFetchCount, "all-skipped horizons must not trigger fetchOptionsVolTerm");
        const monthlyHeader = def.getHeaderLabel({ settings: monthlyCtx.settings, chart: monthlyCtx.chart, prepared: monthlyPrepared });
        assert.match(monthlyHeader, /zaman dilimi|timeframe/i);
        def.drawPriceOverlay(monthlyCtx, monthlyPrepared);
        assert.equal(monthlyRec.strokes.length, 0);
        assert.equal(monthlyRec.fills.length, 0);
      },
    );
  } finally {
    Date.now = realNow;
  }
});

test("#476: 1h chart today anchors 1D to Date.now() 00:00 UTC open and data lag skips stale 1D period", async () => {
  const mod = await loadOptionsExpectedMoveModule();
  assert.ok(mod?.optionsExpectedMoveIndicatorDefinition, "optionsExpectedMoveIndicatorDefinition must exist");
  const def = mod.optionsExpectedMoveIndicatorDefinition;

  const sunStart = Date.UTC(2026, 11, 6, 0, 0, 0);
  const monStart = Date.UTC(2026, 11, 7, 0, 0, 0);
  const tueStart = Date.UTC(2026, 11, 8, 0, 0, 0);
  const realNow = Date.now;
  let fakeNow = monStart + 12 * HOUR_MS;
  Date.now = () => fakeNow;

  const todaySeries = new FootprintSeries({ intervalMs: HOUR_MS, priceStep: 1 });
  todaySeries.loadBars([
    makeBar(sunStart + 23 * HOUR_MS, 99_000, 99_500), // yesterday
    makeBar(monStart, 102_000, 102_400),               // today 00:00 UTC open = 102_000
    makeBar(monStart + 6 * HOUR_MS, 103_500, 103_800), // today 06:00 UTC
  ]);

  try {
    await withDataSource(
      {
        fetchOptionsVolTerm: async () => makeTermSnapshot(fakeNow, fakeNow - 30_000),
      },
      async () => {
        const recToday = makeCanvasRecorder();
        const viewToday = makeView(3, 85_000, 120_000);
        const ctxToday = {
          ctx: recToday.canvas,
          view: viewToday,
          series: todaySeries,
          rect: { top: 20, height: 320 },
          range: [0, 3],
          instance: { id: "em-today", type: "options-expected-move", title: "Options Expected Move", visible: true, paneId: "main", order: 0, settings: def.defaultSettings() },
          settings: { ...def.defaultSettings(), show1d: true, show1w: false, show1m: false },
          chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1h", intervalMs: HOUR_MS },
          requestRefresh: () => {},
        };

        def.prepareData(ctxToday);
        await Promise.resolve();
        await Promise.resolve();

        const preparedToday = def.prepareData(ctxToday);
        assert.equal(preparedToday.status, "ok");
        assert.equal(preparedToday.meta.bands.length, 1);
        assert.equal(preparedToday.meta.bands[0].referencePrice, 102_000);
        assert.equal(preparedToday.meta.bands[0].startBarIndex, 1);

        def.drawPriceOverlay(ctxToday, preparedToday);
        const todayStartX = viewToday.xOfIndex(1);
        assert.ok(recToday.fills.length >= 1);
        assert.ok(recToday.fills.every((f) => f.x >= todayStartX - 1e-6), "1D must start at today 00:00 UTC bar");

        // Data lag: series ends on Sunday 23:00 UTC while Date.now() is Monday 12:00 UTC -> 1D NOT drawn!
        const laggingSeries = new FootprintSeries({ intervalMs: HOUR_MS, priceStep: 1 });
        laggingSeries.loadBars([
          makeBar(sunStart, 95_000, 95_500),
          makeBar(sunStart + 23 * HOUR_MS, 96_000, 96_200),
        ]);
        const recLag = makeCanvasRecorder();
        const ctxLag = {
          ...ctxToday,
          ctx: recLag.canvas,
          view: makeView(2, 85_000, 120_000),
          series: laggingSeries,
          range: [0, 2],
          settings: { ...def.defaultSettings(), show1d: true, show1w: false, show1m: false },
        };
        const preparedLag = def.prepareData(ctxLag);
        assert.equal(preparedLag.status, "no-data");
        assert.equal(preparedLag.meta.bands.length, 0);
        def.drawPriceOverlay(ctxLag, preparedLag);
        assert.equal(recLag.fills.length, 0);
        assert.equal(recLag.strokes.length, 0);

        // Data lag on Tuesday when last bar is Monday 23:00 UTC: 1D is absent, 1W still uses Monday open!
        fakeNow = tueStart + 12 * HOUR_MS;
        const monLagSeries = new FootprintSeries({ intervalMs: HOUR_MS, priceStep: 1 });
        monLagSeries.loadBars([
          makeBar(monStart, 102_000, 102_400),
          makeBar(monStart + 23 * HOUR_MS, 103_000, 103_200),
        ]);
        const recMonLag = makeCanvasRecorder();
        const ctxMonLag = {
          ...ctxToday,
          ctx: recMonLag.canvas,
          view: makeView(2, 85_000, 120_000),
          series: monLagSeries,
          range: [0, 2],
          settings: { ...def.defaultSettings(), show1d: true, show1w: true, show1m: false },
        };
        const preparedMonLag = def.prepareData(ctxMonLag);
        assert.equal(preparedMonLag.status, "ok");
        assert.equal(preparedMonLag.meta.bands.length, 1, "only 1W must survive when data lags from Monday to Tuesday");
        assert.equal(preparedMonLag.meta.bands[0].horizon, "1w");
        assert.equal(preparedMonLag.meta.bands[0].referencePrice, 102_000);
      },
    );
  } finally {
    Date.now = realNow;
  }
});

test("#476: stale (>3h) and fetch error fallback dim bands and include eski veri, Tahmini, expiry and IV timestamp", async (t) => {
  useTurkish(t);
  const mod = await loadOptionsExpectedMoveModule();
  assert.ok(mod?.optionsExpectedMoveIndicatorDefinition, "optionsExpectedMoveIndicatorDefinition must exist");
  const def = mod.optionsExpectedMoveIndicatorDefinition;

  const dayStart = Date.UTC(2026, 11, 2, 0, 0, 0);
  const nowMs = Date.UTC(2026, 11, 2, 12, 0, 0);
  const realNow = Date.now;
  let fakeNow = nowMs;
  Date.now = () => fakeNow;

  const series = new FootprintSeries({ intervalMs: HOUR_MS, priceStep: 1 });
  series.loadBars([makeBar(dayStart, 100_000, 100_500)]);

  let shouldFail = false;
  let updatedAtMs = nowMs - 10 * 60_000;
  let fetchCount = 0;

  try {
    await withDataSource(
      {
        fetchOptionsVolTerm: async () => {
          fetchCount++;
          if (shouldFail) throw new Error("network down");
          return makeTermSnapshot(nowMs, updatedAtMs);
        },
      },
      async () => {
        const freshRec = makeCanvasRecorder();
        const queuedFresh = [];
        const baseCtx = {
          view: makeView(1, 80_000, 120_000),
          series,
          rect: { top: 20, height: 320 },
          range: [0, 1],
          instance: { id: "em-stale", type: "options-expected-move", title: "Options Expected Move", visible: true, paneId: "main", order: 0, settings: def.defaultSettings() },
          settings: { ...def.defaultSettings(), show1d: true, show1w: false, show1m: false },
          chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1h", intervalMs: HOUR_MS },
          requestRefresh: () => {},
        };

        // 1. Fresh snapshot + TTL deduplication
        def.prepareData({ ...baseCtx, ctx: freshRec.canvas });
        def.prepareData({ ...baseCtx, ctx: freshRec.canvas });
        assert.equal(fetchCount, 1, "concurrent/repeated calls within TTL must deduplicate");
        await Promise.resolve();
        await Promise.resolve();

        const freshPrepared = def.prepareData({ ...baseCtx, ctx: freshRec.canvas, queuePriceLabel: (p, t, c, pr) => queuedFresh.push({ p, t, c, pr }) });
        assert.equal(freshPrepared.status, "ok");
        assert.equal(freshPrepared.meta.stale, false);
        def.drawPriceOverlay({ ...baseCtx, ctx: freshRec.canvas, queuePriceLabel: (p, t, c, pr) => queuedFresh.push({ p, t, c, pr }) }, freshPrepared);
        const freshStrokeAlpha = Math.max(...freshRec.strokes.map((s) => s.alpha));
        const freshFillAlpha = Math.max(...freshRec.fills.map((f) => f.alpha));
        assert.ok(queuedFresh.some((l) => l.t.includes("Tahmini")), "price label must include Tahmini");
        assert.ok(freshRec.texts.some((t) => t.text.includes("Tahmini") && (t.text.includes("1D") || t.text.includes("1G"))), "canvas text must include Tahmini and horizon");
        assert.equal(freshRec.texts.some((t) => t.text.includes("eski veri")), false);

        // 2. Fetch failure after TTL expiry keeps last snapshot marked stale
        fakeNow = nowMs + 65_000;
        shouldFail = true;
        def.prepareData({ ...baseCtx, ctx: freshRec.canvas });
        await Promise.resolve();
        await Promise.resolve();
        assert.equal(fetchCount, 2);

        const errorFallbackRec = makeCanvasRecorder();
        const errPrepared = def.prepareData({ ...baseCtx, ctx: errorFallbackRec.canvas });
        assert.equal(errPrepared.status, "error");
        assert.equal(errPrepared.meta.stale, true);
        def.drawPriceOverlay({ ...baseCtx, ctx: errorFallbackRec.canvas }, errPrepared);
        const staleStrokeAlpha = Math.max(...errorFallbackRec.strokes.map((s) => s.alpha));
        const staleFillAlpha = Math.max(...errorFallbackRec.fills.map((f) => f.alpha));
        assert.ok(staleStrokeAlpha < freshStrokeAlpha, "stale bands must render with reduced stroke alpha");
        assert.ok(staleFillAlpha < freshFillAlpha, "stale bands must render with reduced fill alpha");
        assert.ok(errorFallbackRec.texts.some((t) => t.text.includes("eski veri")), "stale error fallback label must include eski veri");

        // 3. > 3h stale timestamp even when fetch succeeds
        fakeNow = nowMs + 5 * HOUR_MS;
        shouldFail = false;
        updatedAtMs = fakeNow - 4 * HOUR_MS;
        def.prepareData({ ...baseCtx, ctx: errorFallbackRec.canvas });
        await Promise.resolve();
        await Promise.resolve();

        const oldRec = makeCanvasRecorder();
        const oldPrepared = def.prepareData({ ...baseCtx, ctx: oldRec.canvas });
        assert.equal(oldPrepared.status, "ok");
        assert.equal(oldPrepared.meta.stale, true);
        def.drawPriceOverlay({ ...baseCtx, ctx: oldRec.canvas }, oldPrepared);
        assert.ok(Math.max(...oldRec.strokes.map((s) => s.alpha)) < freshStrokeAlpha);
        assert.ok(oldRec.texts.some((t) => t.text.includes("eski veri") && t.text.includes("Tahmini")));

        const header = def.getHeaderLabel({ settings: baseCtx.settings, chart: baseCtx.chart, prepared: oldPrepared });
        assert.match(header, /Tahmini/);
        assert.match(header, /eski veri/);

        const readout = def.getReadout({ ...baseCtx, ctx: oldRec.canvas }, oldPrepared, 0);
        assert.ok(readout);
        assert.match(readout.title ?? "", /Tahmini/);
        assert.match(readout.title ?? "", /eski veri/);
        assert.ok(readout.time && readout.time.length > 0, "readout must include IV timestamp");
        assert.ok(readout.items.some((item) => item.label.includes("3DEC26") && item.label.includes("4DEC26")), "readout must include used expiries");
      },
    );
  } finally {
    Date.now = realNow;
  }
});
