import test from "node:test";
import assert from "node:assert/strict";

globalThis.$state ??= (value) => value;

import { FootprintSeries } from "../dist/core/model/footprint.js";
import { View } from "../dist/core/engine/view.js";
import { chartLocale, configureChartLocale } from "../dist/core/chartLocale.js";
import {
  configurePerformanceTelemetry,
  isPerformanceTelemetryEnabled,
  resetPerformanceTelemetry,
  snapshotPerformanceTelemetry,
} from "../dist/core/performanceTelemetry.js";
import { configureIndicatorDataSource, indicatorDataSource } from "../dist/features/indicators/indicatorDataSource.js";
import { indicatorRegistry } from "../dist/features/indicators/registry.js";
import { ChartWorkerPanelRuntime } from "../dist/features/chart/worker/chartWorkerRuntime.js";
import { WorkerChartHostBridge } from "../dist/features/chart/worker/workerRuntimeAdapter.js";
import * as expectedMoveMod from "../dist/features/indicators/builtins/optionsExpectedMove.js";
import * as liveBubblesMod from "../dist/features/indicators/builtins/liveTradeBubbles.js";

const HOUR_MS = 3_600_000;
const MIN_MS = 60_000;
const DAY_MS = 86_400_000;

function makeBar(startTime, open, close = open) {
  return {
    startTime,
    open,
    high: Math.max(open, close) + 50,
    low: Math.min(open, close) - 50,
    close,
    volume: 100,
    delta: 10,
    count: 15,
    cells: new Map(),
    hasRef: true,
    cellRevision: 0,
  };
}

function makeTermSnapshot(nowMs, updatedAtMs = nowMs - 60_000, ivOffset = 0) {
  return {
    base: "BTC",
    updatedAtMs,
    points: [
      { expiry: "3DEC26", expirationTime: nowMs + 0.5 * DAY_MS, atmIvPct: 60 + ivOffset, rr25Pct: null, fly25Pct: null, totalOiContracts: 100 },
      { expiry: "4DEC26", expirationTime: nowMs + 2.0 * DAY_MS, atmIvPct: 50 + ivOffset, rr25Pct: null, fly25Pct: null, totalOiContracts: 120 },
      { expiry: "12DEC26", expirationTime: nowMs + 10.0 * DAY_MS, atmIvPct: 64 + ivOffset, rr25Pct: null, fly25Pct: null, totalOiContracts: 140 },
      { expiry: "15JAN27", expirationTime: nowMs + 44.0 * DAY_MS, atmIvPct: 72 + ivOffset, rr25Pct: null, fly25Pct: null, totalOiContracts: 160 },
    ],
  };
}

function makeCanvasRecorder() {
  const fills = [];
  const strokes = [];
  const texts = [];
  const arcs = [];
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
    moveTo() {},
    lineTo() {},
    arc(x, y, r) {
      arcs.push({ x, y, r });
    },
    fill() {},
    roundRect() {},
    strokeRect() {},
    stroke() {
      strokes.push({ alpha: this.globalAlpha, color: this.strokeStyle, lineWidth: this.lineWidth });
    },
    fillRect(x, y, width, height) {
      fills.push({ x, y, width, height, alpha: this.globalAlpha, color: this.fillStyle });
    },
    fillText(text, x, y) {
      texts.push({ text: String(text), x, y, alpha: this.globalAlpha, color: this.fillStyle });
    },
    strokeText() {},
    measureText(text) {
      return { width: String(text ?? "").length * 6 };
    },
    getContext(kind) {
      return kind === "2d" ? this : null;
    },
  };
  return { canvas, fills, strokes, texts, arcs };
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

function setTestLocale(localeTag) {
  configureChartLocale({
    locale: () => localeTag,
    timeZone: () => "UTC",
    translate: (key, params) => (params ? `${key} ${JSON.stringify(params)}` : key),
    onLocaleChange: () => () => {},
  });
}

function makeChartView(barsCount, minPrice = 80_000, maxPrice = 120_000) {
  const view = new View();
  view.area = { left: 0, top: 20, width: 800, height: 320 };
  view.setVisibleIndexRange(0, barsCount);
  view.fitPriceRange(minPrice, maxPrice, 0.1);
  return view;
}

test("CE#514 OptionsExpectedMove: caches band preparation across unchanged/tail-tick/pan frames and invalidates on key changes", async () => {
  const def = expectedMoveMod.optionsExpectedMoveIndicatorDefinition;
  const monStart = Date.UTC(2026, 11, 7, 0, 0, 0);
  const realNow = Date.now;
  let fakeNow = monStart + 4 * HOUR_MS + 5_000;
  Date.now = () => fakeNow;

  let prevLocale = null;
  try {
    prevLocale = chartLocale();
  } catch {
    prevLocale = null;
  }
  setTestLocale("en-US");

  const wasTelemetry = isPerformanceTelemetryEnabled();
  resetPerformanceTelemetry();
  configurePerformanceTelemetry({ enabled: true });

  let ivOffset = 0;
  let updatedAtMs = fakeNow - 30_000;
  const series = new FootprintSeries({ intervalMs: HOUR_MS, priceStep: 1 });
  series.loadBars([
    makeBar(monStart, 100_000, 100_200),
    makeBar(monStart + HOUR_MS, 100_200, 100_500),
    makeBar(monStart + 2 * HOUR_MS, 100_500, 100_800),
  ]);

  try {
    await withDataSource(
      {
        fetchOptionsVolTerm: async () => makeTermSnapshot(fakeNow, updatedAtMs, ivOffset),
      },
      async () => {
        const view = makeChartView(3);
        const instance = {
          id: "em-cache-514",
          type: "options-expected-move",
          title: "Options Expected Move",
          visible: true,
          paneId: "main",
          order: 0,
          settings: { ...def.defaultSettings(), show1d: true, show1w: true, show1m: false },
        };
        const makeCtx = (overrides = {}) => ({
          ctx: makeCanvasRecorder().canvas,
          view,
          series,
          rect: { top: 20, height: 320 },
          range: [0, series.length],
          instance,
          settings: instance.settings,
          chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1h", intervalMs: HOUR_MS },
          requestRefresh: () => {},
          ...overrides,
        });

        // Warm async snapshot
        def.prepareData(makeCtx());
        await Promise.resolve();
        await Promise.resolve();

        resetPerformanceTelemetry();
        const p1 = def.prepareData(makeCtx());
        assert.equal(p1.status, "ok");
        assert.equal(p1.meta.bands.length, 2);

        const c1 = snapshotPerformanceTelemetry().counters;
        assert.equal(c1["optionsExpectedMove.prepare.miss"], 1, "first ok prepare must record 1 miss");
        assert.equal(c1["optionsExpectedMove.prepare.hit"] ?? 0, 0);

        // Unchanged frame + pan/zoom + tail-bar close tick (nonTailRevision unchanged, period open unchanged)
        view.panX(16);
        view.zoomX(1.1, 400);
        series.upsertBar(makeBar(monStart + 2 * HOUR_MS, 100_500, 100_950));
        const p2 = def.prepareData(makeCtx());
        assert.strictEqual(p2, p1, "unchanged key must return cached prepared object");

        const c2 = snapshotPerformanceTelemetry().counters;
        assert.equal(c2["optionsExpectedMove.prepare.hit"], 1, "second frame must hit cache");
        assert.equal(c2["optionsExpectedMove.prepare.miss"], 1, "miss count must stay 1");

        // 1. Minute bucket invalidation
        fakeNow += 60_000;
        const pMinute = def.prepareData(makeCtx());
        assert.notStrictEqual(pMinute, p1);
        assert.equal(snapshotPerformanceTelemetry().counters["optionsExpectedMove.prepare.miss"], 2);

        // 2. Period start bar open price invalidation
        series.upsertBar(makeBar(monStart, 101_000, 101_200));
        const pPeriodOpen = def.prepareData(makeCtx());
        assert.equal(pPeriodOpen.meta.bands[0].referencePrice, 101_000);
        assert.equal(snapshotPerformanceTelemetry().counters["optionsExpectedMove.prepare.miss"], 3);

        // 3. series.nonTailRevision invalidation (new bar appended)
        series.upsertBar(makeBar(monStart + 3 * HOUR_MS, 101_200, 101_500));
        const pNonTail = def.prepareData(makeCtx());
        assert.notStrictEqual(pNonTail, pPeriodOpen);
        assert.equal(snapshotPerformanceTelemetry().counters["optionsExpectedMove.prepare.miss"], 4);

        // 4. series.resetEpoch invalidation
        series.loadBars([
          makeBar(monStart, 102_000, 102_200),
          makeBar(monStart + HOUR_MS, 102_200, 102_400),
        ]);
        const pReset = def.prepareData(makeCtx());
        assert.equal(pReset.meta.bands[0].referencePrice, 102_000);
        assert.equal(snapshotPerformanceTelemetry().counters["optionsExpectedMove.prepare.miss"], 5);

        // 5. Snapshot updatedAtMs / points invalidation after TTL
        fakeNow += 65_000;
        ivOffset = 10;
        updatedAtMs = fakeNow - 10_000;
        def.prepareData(makeCtx()); // triggers async fetch
        await Promise.resolve();
        await Promise.resolve();
        const pSnap = def.prepareData(makeCtx());
        assert.equal(pSnap.meta.updatedAtMs, updatedAtMs);
        assert.notEqual(
          pSnap.meta.bands[0].expectedMove.movePct,
          pReset.meta.bands[0].expectedMove.movePct,
        );

        // 6. Settings invalidation (enable 2-sigma)
        const missBeforeSettings = snapshotPerformanceTelemetry().counters["optionsExpectedMove.prepare.miss"];
        const pSettings = def.prepareData(makeCtx({
          settings: { ...instance.settings, show2Sigma: true },
        }));
        assert.deepEqual(
          pSettings.meta.bands[0].sigmas.map((s) => s.sigma),
          [1, 2],
          "band.sigmas must preserve ascending 1σ, 2σ order",
        );
        assert.equal(
          snapshotPerformanceTelemetry().counters["optionsExpectedMove.prepare.miss"],
          missBeforeSettings + 1,
        );

        // 7. Locale invalidation
        const missBeforeLocale = snapshotPerformanceTelemetry().counters["optionsExpectedMove.prepare.miss"];
        setTestLocale("tr-TR");
        const pLocale = def.prepareData(makeCtx());
        assert.equal(pLocale.meta.bands[0].horizonLabel, "1G");
        assert.equal(
          snapshotPerformanceTelemetry().counters["optionsExpectedMove.prepare.miss"],
          missBeforeLocale + 1,
        );

        // 8. asOfTime replay invalidation
        const pReplay = def.prepareData(makeCtx({
          chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1h", intervalMs: HOUR_MS, asOfTime: monStart + HOUR_MS },
        }));
        assert.equal(pReplay.status, "unsupported");
      },
    );
  } finally {
    Date.now = realNow;
    if (prevLocale !== null) configureChartLocale(prevLocale);
    configurePerformanceTelemetry({ enabled: wasTelemetry });
  }
});

test("CE#514 OptionsExpectedMove: exact parity, outer-before-inner draw order, multi-panel isolation, and worker parity", async () => {
  const def = expectedMoveMod.optionsExpectedMoveIndicatorDefinition;
  const monStart = Date.UTC(2026, 11, 7, 0, 0, 0);
  const realNow = Date.now;
  const nowMs = monStart + 4 * HOUR_MS;
  Date.now = () => nowMs;

  let prevLocale = null;
  try {
    prevLocale = chartLocale();
  } catch {
    prevLocale = null;
  }
  setTestLocale("en-US");

  const wasTelemetry = isPerformanceTelemetryEnabled();
  resetPerformanceTelemetry();
  configurePerformanceTelemetry({ enabled: true });

  const snapshot = makeTermSnapshot(nowMs, nowMs - 45_000);
  const seriesA = new FootprintSeries({ intervalMs: HOUR_MS, priceStep: 1 });
  seriesA.loadBars([makeBar(monStart, 100_000, 100_500), makeBar(monStart + HOUR_MS, 100_500, 100_900)]);

  const seriesB = new FootprintSeries({ intervalMs: HOUR_MS, priceStep: 1 });
  seriesB.loadBars([makeBar(monStart, 95_000, 95_200), makeBar(monStart + HOUR_MS, 95_200, 95_400)]);

  try {
    await withDataSource(
      { fetchOptionsVolTerm: async () => snapshot },
      async () => {
        const view = makeChartView(2, 80_000, 120_000);
        const settings = { ...def.defaultSettings(), show1d: true, show1w: true, show1m: false, show2Sigma: true };
        const instA = { id: "em-panel-a", type: "options-expected-move", title: "Options Expected Move", visible: true, paneId: "main", order: 0, settings };
        const instB = { id: "em-panel-b", type: "options-expected-move", title: "Options Expected Move", visible: true, paneId: "main", order: 0, settings };

        // Warm snapshot
        def.prepareData({ ctx: makeCanvasRecorder().canvas, view, series: seriesA, rect: { top: 20, height: 320 }, range: [0, 2], instance: instA, settings, chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1h", intervalMs: HOUR_MS }, requestRefresh: () => {} });
        await Promise.resolve();
        await Promise.resolve();

        resetPerformanceTelemetry();
        const recCached = makeCanvasRecorder();
        const queuedCached = [];
        const ctxA = {
          ctx: recCached.canvas,
          view,
          series: seriesA,
          rect: { top: 20, height: 320 },
          range: [0, 2],
          instance: instA,
          settings,
          chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1h", intervalMs: HOUR_MS },
          requestRefresh: () => {},
          queuePriceLabel: (p, t, c, pr) => queuedCached.push({ p, t, c, pr }),
        };
        const prepA1 = def.prepareData(ctxA);
        const prepA2 = def.prepareData(ctxA);
        assert.strictEqual(prepA2, prepA1);

        // Multi-panel isolation: preparing instB on seriesB does not evict instA on seriesA
        const ctxB = { ...ctxA, series: seriesB, instance: instB };
        const prepB1 = def.prepareData(ctxB);
        assert.equal(prepB1.meta.bands[0].referencePrice, 95_000);
        const prepA3 = def.prepareData(ctxA);
        assert.strictEqual(prepA3, prepA1, "panel B must not thrash panel A cache");
        const prepB2 = def.prepareData(ctxB);
        assert.strictEqual(prepB2, prepB1, "panel B second frame must hit its own cache");

        // Fresh uncached reference calculation on separate instance
        const recFresh = makeCanvasRecorder();
        const queuedFresh = [];
        const ctxFresh = {
          ...ctxA,
          ctx: recFresh.canvas,
          instance: { ...instA, id: "em-panel-fresh" },
          queuePriceLabel: (p, t, c, pr) => queuedFresh.push({ p, t, c, pr }),
        };
        const prepFresh = def.prepareData(ctxFresh);
        assert.deepEqual(prepA2, prepFresh);

        def.drawPriceOverlay(ctxA, prepA2);
        def.drawPriceOverlay(ctxFresh, prepFresh);
        assert.deepEqual(recCached.texts, recFresh.texts);
        assert.deepEqual(recCached.fills, recFresh.fills);
        assert.deepEqual(recCached.strokes, recFresh.strokes);
        assert.deepEqual(queuedCached, queuedFresh);

        // Verify outer 2σ drawn before inner 1σ while band.sigmas stays ascending [1, 2]
        assert.deepEqual(prepA2.meta.bands[0].sigmas.map((s) => s.sigma), [1, 2]);
        assert.match(recCached.texts[0].text, /±2σ/);
        assert.match(recCached.texts[1].text, /±1σ/);

        assert.equal(
          def.getHeaderLabel({ instance: instA, settings, chart: ctxA.chart, prepared: prepA2 }),
          def.getHeaderLabel({ instance: ctxFresh.instance, settings, chart: ctxFresh.chart, prepared: prepFresh }),
        );
        assert.deepEqual(
          def.getReadout(ctxA, prepA2, 0),
          def.getReadout(ctxFresh, prepFresh, 0),
        );
        assert.deepEqual(
          def.analysisExport(ctxA, prepA2),
          def.analysisExport(ctxFresh, prepFresh),
        );

        // Worker runtime parity & cache hit check
        const prevDef = indicatorRegistry["options-expected-move"];
        const annotationRecorder = makeCanvasRecorder();
        const scratchRecorder = makeCanvasRecorder();
        const mainPorts = makePortPair();
        const historyPorts = makePortPair();
        const runtime = new ChartWorkerPanelRuntime({
          panelId: "worker-em-514",
          marketId: "BINANCE_FUTURES:btcusdt",
          timeframe: "1h",
          intervalMs: HOUR_MS,
          priceStep: 1,
          pricePrecision: 2,
          backendPreference: "canvas2d",
          createScratchCanvas: () => makeWorkerMockCanvas(scratchRecorder, 800, 400),
        });
        runtime.attachPorts({ mainPort: mainPorts.portB, historyPort: historyPorts.portB });
        const bridge = new WorkerChartHostBridge({ panelId: "worker-em-514", marketId: "BINANCE_FUTURES:btcusdt" });
        bridge.attachPorts({ mainPort: mainPorts.portA });
        bridge.sendInit(
          [
            { role: "gpu-scene", zIndex: 0, width: 800, height: 400, dpr: 1 },
            { role: "annotation", zIndex: 1, width: 800, height: 400, dpr: 1 },
            { role: "interaction", zIndex: 2, width: 800, height: 400, dpr: 1 },
          ],
          { width: 800, height: 400, dpr: 1 },
          { backendPreference: "canvas2d", offscreenCanvases: { annotation: makeWorkerMockCanvas(annotationRecorder, 800, 400) } },
        );
        await runtime.waitUntilReady();
        historyPorts.portA.postMessage({
          channel: "history",
          kind: "history:chunk",
          panelId: "worker-em-514",
          marketId: "BINANCE_FUTURES:btcusdt",
          generation: 0,
          seq: 1,
          revision: 1,
          payload: {
            timeframe: "1h",
            hasMore: false,
            chunkIndex: 0,
            bars: [
              { time: monStart, open: 100_000, high: 104_000, low: 96_000, close: 100_500, volume: 10 },
              { time: monStart + HOUR_MS, open: 100_500, high: 104_200, low: 96_500, close: 100_900, volume: 12 },
            ],
          },
        });
        resetPerformanceTelemetry();
        bridge.sendStateUpdate({
          indicators: [{
            id: "em-worker-514",
            type: "options-expected-move",
            title: "Options Expected Move",
            visible: true,
            paneId: "main",
            order: 0,
            placement: "price-overlay",
            settings,
          }],
        });
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(runtime.renderNow(), true);
        const hitsAfter1 = snapshotPerformanceTelemetry().counters["optionsExpectedMove.prepare.hit"] ?? 0;
        const missesAfter1 = snapshotPerformanceTelemetry().counters["optionsExpectedMove.prepare.miss"] ?? 0;
        assert.equal(missesAfter1, 1);

        // Second render on worker (pan/zoom via wheel) must hit cache
        bridge.sendInput({ type: "wheel", x: 400, y: 200, deltaY: -100 });
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(runtime.renderNow(), true);
        const hitsAfter2 = snapshotPerformanceTelemetry().counters["optionsExpectedMove.prepare.hit"] ?? 0;
        const missesAfter2 = snapshotPerformanceTelemetry().counters["optionsExpectedMove.prepare.miss"] ?? 0;
        assert.ok(hitsAfter2 > hitsAfter1, "worker second render must hit OptionsExpectedMove cache");
        assert.equal(missesAfter2, missesAfter1);

        runtime.dispose();
        bridge.dispose();
        if (prevDef) indicatorRegistry["options-expected-move"] = prevDef;
      },
    );
  } finally {
    Date.now = realNow;
    if (prevLocale !== null) configureChartLocale(prevLocale);
    configurePerformanceTelemetry({ enabled: wasTelemetry });
  }
});

test("CE#514 LiveTradeBubbles: buffer revision bumps monotonically on pushLiveTradeEvents and clearLiveTradeEvents", () => {
  liveBubblesMod.clearLiveTradeEvents();
  assert.equal(typeof liveBubblesMod.getLiveTradeBufferRevision, "function");
  assert.equal(liveBubblesMod.getLiveTradeBufferRevision("BTCUSDT", "base"), 0);

  const ev1 = {
    id: "rev-1",
    kind: "trade",
    time: 1_700_000_000_000,
    price: 50_000,
    qty: 2,
    notionalUsd: 100_000,
    side: "buy",
    venue: "binance",
  };
  liveBubblesMod.pushLiveTradeEvents("BTCUSDT", [ev1], "base");
  const rev1 = liveBubblesMod.getLiveTradeBufferRevision("BTCUSDT", "base");
  assert.ok(rev1 > 0);

  // Duplicate event does not change buffer contents
  liveBubblesMod.pushLiveTradeEvents("BTCUSDT", [ev1], "base");
  assert.equal(liveBubblesMod.getLiveTradeBufferRevision("BTCUSDT", "base"), rev1);

  // New event bumps revision monotonically
  liveBubblesMod.pushLiveTradeEvents("BTCUSDT", [{ ...ev1, id: "rev-2", time: ev1.time + 1_000 }], "base");
  const rev2 = liveBubblesMod.getLiveTradeBufferRevision("BTCUSDT", "base");
  assert.ok(rev2 > rev1);

  // clearLiveTradeEvents bumps revision monotonically
  liveBubblesMod.clearLiveTradeEvents("BTCUSDT", "base");
  const rev3 = liveBubblesMod.getLiveTradeBufferRevision("BTCUSDT", "base");
  assert.ok(rev3 > rev2);
  assert.equal(liveBubblesMod.getLiveTradeEvents("BTCUSDT", "base").length, 0);

  liveBubblesMod.pushLiveTradeEvents("BTCUSDT", [{ ...ev1, id: "rev-3", time: ev1.time + 2_000 }], "base");
  const rev4 = liveBubblesMod.getLiveTradeBufferRevision("BTCUSDT", "base");
  assert.ok(rev4 > rev3);

  liveBubblesMod.clearLiveTradeEvents();
});

test("CE#514 LiveTradeBubbles: two-stage cache skips filtering/clustering on hover, skips Stage 1 on pan/zoom, and preserves #504 parity", async () => {
  liveBubblesMod.clearLiveTradeEvents();
  const def = liveBubblesMod.liveTradeBubblesIndicatorDefinition;
  const baseTime = 1_700_000_040_000;
  const bars = Array.from({ length: 12 }, (_, i) => makeBar(baseTime + i * MIN_MS, 50_000 + i * 10, 50_020 + i * 10));
  const series = new FootprintSeries({ intervalMs: MIN_MS, priceStep: 10 });
  series.loadBars(bars);

  const wasTelemetry = isPerformanceTelemetryEnabled();
  resetPerformanceTelemetry();
  configurePerformanceTelemetry({ enabled: true });

  let evalCalls = 0;
  try {
    await withDataSource(
      {
        subscribeLiveTradeEvents: () => () => {},
        evaluateLiveTradeThresholds(req) {
          evalCalls++;
          return req.events.map((ev) => ({
            pass: ev.notionalUsd >= 30_000,
            thresholdUsd: 35_000,
            multiplier: 0.7,
            mode: "auto",
          }));
        },
      },
      async () => {
        liveBubblesMod.pushLiveTradeEvents("BINANCE_FUTURES:btcusdt", [
          { id: "b-pass-1", kind: "trade", time: bars[2].startTime + 15_000, price: 50_020, qty: 0.8, notionalUsd: 40_000, side: "buy", venue: "binance" },
          { id: "b-pass-2", kind: "trade", time: bars[4].startTime + 30_000, price: 50_040, qty: 2.0, notionalUsd: 100_000, side: "sell", venue: "bybit" },
          { id: "b-reject", kind: "trade", time: bars[5].startTime + 10_000, price: 50_050, qty: 0.2, notionalUsd: 10_000, side: "buy", venue: "okx" },
          { id: "l-pass-1", kind: "liquidation", time: bars[6].startTime + 20_000, price: 50_060, qty: 1.0, notionalUsd: 50_000, side: "long", venue: "binance", sampled: true },
        ]);

        const view = makeChartView(bars.length, 49_800, 50_300);
        const settings = { ...def.defaultSettings(), thresholdMode: "auto", minTradeNotionalUsd: 100_000 };
        const instance = {
          id: "bubbles-cache-514",
          type: "live-trade-bubbles",
          title: "Live Trade Bubbles",
          visible: true,
          paneId: "main",
          order: 0,
          settings,
        };
        const makeCtx = (overrides = {}) => ({
          ctx: makeCanvasRecorder().canvas,
          view,
          series,
          rect: { top: 20, height: 320 },
          range: [0, bars.length],
          instance,
          settings,
          chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1m", intervalMs: MIN_MS },
          requestRefresh: () => {},
          ...overrides,
        });

        // Frame 1: cold miss on Stage 1 and Stage 2
        const p1 = def.prepareData(makeCtx());
        assert.equal(p1.status, "ok");
        assert.equal(p1.meta.bubbles.length, 3);
        assert.equal(evalCalls, 1);
        let counters = snapshotPerformanceTelemetry().counters;
        assert.equal(counters["liveTradeBubbles.stage1.miss"], 1);
        assert.equal(counters["liveTradeBubbles.stage2.miss"], 1);

        // Frame 2: unchanged -> hits BOTH Stage 1 & Stage 2
        const p2 = def.prepareData(makeCtx());
        assert.equal(evalCalls, 1);
        assert.strictEqual(p2.meta.bubbles, p1.meta.bubbles, "unchanged frame must reuse cached bubbles array");
        counters = snapshotPerformanceTelemetry().counters;
        assert.equal(counters["liveTradeBubbles.stage1.hit"], 1);
        assert.equal(counters["liveTradeBubbles.stage2.hit"], 1);

        // Frame 3: pure crosshair hover -> hits BOTH Stage 1 & Stage 2, runs hitTestBubble only
        const targetBubble = p1.meta.bubbles.find((b) => b.kind === "trade" && b.notionalUsd === 40_000);
        assert.ok(targetBubble);
        const pHover = def.prepareData(makeCtx({ crosshair: { x: targetBubble.x, y: targetBubble.y, visible: true } }));
        assert.equal(evalCalls, 1);
        assert.strictEqual(pHover.meta.bubbles, p1.meta.bubbles, "crosshair hover must reuse cached bubbles array");
        assert.ok(pHover.meta.hovered);
        assert.equal(pHover.meta.hovered.thresholdMode, "auto");
        assert.equal(pHover.meta.hovered.appliedThresholdUsd, 35_000);
        assert.equal(pHover.meta.hovered.appliedMultiplier, 0.7);
        counters = snapshotPerformanceTelemetry().counters;
        assert.equal(counters["liveTradeBubbles.stage1.hit"], 2);
        assert.equal(counters["liveTradeBubbles.stage2.hit"], 2);

        // Frame 4: pan + zoom -> skips Stage 1 (evalCalls stays 1), recomputes Stage 2
        view.panX(24);
        view.zoomX(1.25, 350);
        view.panY(12);
        const pPan = def.prepareData(makeCtx());
        assert.equal(evalCalls, 1, "pan/zoom must skip Stage 1 threshold evaluation");
        assert.notStrictEqual(pPan.meta.bubbles, p1.meta.bubbles, "pan/zoom must recompute Stage 2 projection");
        counters = snapshotPerformanceTelemetry().counters;
        assert.equal(counters["liveTradeBubbles.stage1.hit"], 3);
        assert.equal(counters["liveTradeBubbles.stage2.miss"], 2);

        // Verify exact numeric & #504 parity against fresh uncached instance
        const pFresh = def.prepareData(makeCtx({
          instance: { ...instance, id: "bubbles-uncached-ref" },
        }));
        assert.deepEqual(pPan.meta.bubbles, pFresh.meta.bubbles);
        assert.deepEqual(
          liveBubblesMod.buildBubbleReadout(pHover.meta.hovered),
          liveBubblesMod.buildBubbleReadout({ ...targetBubble, radius: pHover.meta.hovered.radius, color: pHover.meta.hovered.color }),
        );

        // Frame 5: sizeScale change -> Stage 1 hit, Stage 2 miss
        const pSize = def.prepareData(makeCtx({
          settings: { ...settings, sizeScale: 1.8 },
        }));
        assert.equal(evalCalls, 2, "sizeScale change must not re-run Stage 1 (pFresh ran 2nd eval)");
        assert.notStrictEqual(pSize.meta.bubbles, pPan.meta.bubbles);

        // Frame 6: pushLiveTradeEvents invalidates Stage 1 & Stage 2
        liveBubblesMod.pushLiveTradeEvents("BINANCE_FUTURES:btcusdt", [
          { id: "b-pass-3", kind: "trade", time: bars[7].startTime + 15_000, price: 50_070, qty: 1.5, notionalUsd: 75_000, side: "buy", venue: "binance" },
        ]);
        const pPush = def.prepareData(makeCtx());
        assert.equal(evalCalls, 3, "pushLiveTradeEvents must invalidate Stage 1");
        assert.equal(pPush.meta.bubbles.length, 4);

        // Multi-panel isolation: second panel on separate series doesn't thrash first
        const seriesB = new FootprintSeries({ intervalMs: MIN_MS, priceStep: 10 });
        seriesB.loadBars(bars);
        const viewB = makeChartView(bars.length, 49_800, 50_300);
        const pPanelB = def.prepareData(makeCtx({
          series: seriesB,
          view: viewB,
          instance: { ...instance, id: "bubbles-panel-b" },
        }));
        assert.equal(pPanelB.meta.bubbles.length, 4);
        const evalsAfterPanelB = evalCalls;
        const pPanelAAgain = def.prepareData(makeCtx());
        assert.strictEqual(pPanelAAgain.meta.bubbles, pPush.meta.bubbles, "panel B must not thrash panel A Stage 2 cache");
        assert.equal(evalCalls, evalsAfterPanelB);

        // Worker runtime parity
        const annotationRecorder = makeCanvasRecorder();
        const scratchRecorder = makeCanvasRecorder();
        const mainPorts = makePortPair();
        const historyPorts = makePortPair();
        const runtime = new ChartWorkerPanelRuntime({
          panelId: "worker-bubbles-514",
          marketId: "BINANCE_FUTURES:btcusdt",
          timeframe: "1m",
          intervalMs: MIN_MS,
          priceStep: 10,
          pricePrecision: 2,
          backendPreference: "canvas2d",
          createScratchCanvas: () => makeWorkerMockCanvas(scratchRecorder, 800, 400),
        });
        runtime.attachPorts({ mainPort: mainPorts.portB, historyPort: historyPorts.portB });
        const bridge = new WorkerChartHostBridge({ panelId: "worker-bubbles-514", marketId: "BINANCE_FUTURES:btcusdt" });
        bridge.attachPorts({ mainPort: mainPorts.portA });
        bridge.sendInit(
          [
            { role: "gpu-scene", zIndex: 0, width: 800, height: 400, dpr: 1 },
            { role: "annotation", zIndex: 1, width: 800, height: 400, dpr: 1 },
            { role: "interaction", zIndex: 2, width: 800, height: 400, dpr: 1 },
          ],
          { width: 800, height: 400, dpr: 1 },
          { backendPreference: "canvas2d", offscreenCanvases: { annotation: makeWorkerMockCanvas(annotationRecorder, 800, 400) } },
        );
        await runtime.waitUntilReady();
        historyPorts.portA.postMessage({
          channel: "history",
          kind: "history:chunk",
          panelId: "worker-bubbles-514",
          marketId: "BINANCE_FUTURES:btcusdt",
          generation: 0,
          seq: 1,
          revision: 1,
          payload: {
            timeframe: "1m",
            hasMore: false,
            chunkIndex: 0,
            bars: bars.map((b) => ({ time: b.startTime, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume })),
          },
        });
        const evalsBeforeWorker = evalCalls;
        bridge.sendStateUpdate({
          indicators: [{
            id: "bubbles-worker-514",
            type: "live-trade-bubbles",
            title: "Live Trade Bubbles",
            visible: true,
            paneId: "main",
            order: 0,
            placement: "price-overlay",
            settings,
          }],
        });
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(runtime.renderNow(), true);
        assert.equal(evalCalls, evalsBeforeWorker + 1);
        assert.ok(annotationRecorder.arcs.length >= 4, "worker must render live trade bubbles");

        // Worker pan/zoom frame skips Stage 1
        const s1HitsBefore = snapshotPerformanceTelemetry().counters["liveTradeBubbles.stage1.hit"] ?? 0;
        bridge.sendInput({ type: "wheel", x: 400, y: 200, deltaY: -100 });
        await new Promise((r) => setTimeout(r, 25));
        assert.equal(runtime.renderNow(), true);
        assert.equal(evalCalls, evalsBeforeWorker + 1, "worker zoom must skip Stage 1 threshold evaluation");
        const s1HitsAfter = snapshotPerformanceTelemetry().counters["liveTradeBubbles.stage1.hit"] ?? 0;
        assert.ok(s1HitsAfter > s1HitsBefore, "worker zoom must record Stage 1 cache hit");

        // clearLiveTradeEvents invalidates Stage 1 & Stage 2
        liveBubblesMod.clearLiveTradeEvents("BINANCE_FUTURES:btcusdt", "base");
        const pCleared = def.prepareData(makeCtx());
        assert.equal(pCleared.meta.bubbles.length, 0);

        runtime.dispose();
        bridge.dispose();
      },
    );
  } finally {
    liveBubblesMod.clearLiveTradeEvents();
    configurePerformanceTelemetry({ enabled: wasTelemetry });
  }
});
