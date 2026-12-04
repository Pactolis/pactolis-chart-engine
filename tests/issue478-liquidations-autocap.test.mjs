import test from "node:test";
import assert from "node:assert/strict";

globalThis.$state ??= (value) => value;

const indicatorScale = await import("../dist/features/indicators/scale/indicatorScale.js");
const liquidationsMod = await import("../dist/features/indicators/builtins/liquidations.js");
const { FootprintSeries } = await import("../dist/core/model/footprint.js");
const { View } = await import("../dist/core/engine/view.js");
const { configureChartLocale, chartLocale } = await import("../dist/core/chartLocale.js");
const { tOr } = await import("../dist/core/chartLocaleFallbacks.js");
const { configureIndicatorDataSource, indicatorDataSource } = await import(
  "../dist/features/indicators/indicatorDataSource.js"
);
const { compactUsd } = await import("../dist/features/indicators/render/indicatorPaneUi.js");
const { drawIndicatorScaleControls } = await import("../dist/core/render/axisControlsRenderer.js");
const { Overlay } = await import("../dist/core/render/overlay.js");
const { IndicatorManager } = await import("../dist/features/indicators/IndicatorManager.js");
const { createIndicatorPaneHeadersModel } = await import("../dist/features/indicators/indicatorPaneHeaders.js");
const { executeChartAction } = await import("../dist/features/chart/chartCommands.js");

const MIN_MS = 60_000;
const T0 = Date.UTC(2026, 10, 10, 0, 0, 0);

function makeBars(count) {
  return Array.from({ length: count }, (_, i) => ({
    startTime: T0 + i * MIN_MS,
    open: 90_000,
    high: 90_100,
    low: 89_900,
    close: 90_050,
    volume: 100,
    delta: 0,
    count: 10,
    cells: new Map(),
    hasRef: true,
    cellRevision: 0,
  }));
}

function makeCanvasRecorder() {
  const fillRects = [];
  const fillTexts = [];
  const strokes = [];
  const controlRects = [];
  let path = [];

  const ctx = {
    canvas: { width: 700, height: 420 },
    font: "",
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    globalAlpha: 1,
    textAlign: "left",
    textBaseline: "alphabetic",
    save() {},
    restore() {},
    setLineDash() {},
    beginPath() {
      path = [];
    },
    moveTo(x, y) {
      path.push({ op: "moveTo", x, y });
    },
    lineTo(x, y) {
      path.push({ op: "lineTo", x, y });
    },
    stroke() {
      strokes.push({
        strokeStyle: this.strokeStyle,
        lineWidth: this.lineWidth,
        path: [...path],
      });
    },
    fillRect(x, y, w, h) {
      fillRects.push({ x, y, w, h, fillStyle: this.fillStyle, globalAlpha: this.globalAlpha });
    },
    strokeRect(x, y, w, h) {
      controlRects.push({ x, y, w, h, strokeStyle: this.strokeStyle });
    },
    roundRect(x, y, w, h) {
      path.push({ op: "roundRect", x, y, w, h });
    },
    fill() {
      const roundRect = path.find((entry) => entry.op === "roundRect");
      if (roundRect) {
        controlRects.push({ ...roundRect, fillStyle: this.fillStyle });
      }
    },
    measureText(text) {
      return { width: String(text).length * 6 };
    },
    fillText(text, x, y) {
      fillTexts.push({ text: String(text), x, y, fillStyle: this.fillStyle, font: this.font });
    },
  };

  return { ctx, fillRects, fillTexts, strokes, controlRects };
}

function withLocale(localeTag, fn) {
  let prev = null;
  try {
    prev = chartLocale();
  } catch {
    prev = null;
  }
  configureChartLocale({
    locale: () => localeTag,
    timeZone: () => "UTC",
    translate: (key) => key,
    onLocaleChange: () => () => {},
  });
  try {
    return fn();
  } finally {
    if (prev !== null) configureChartLocale(prev);
  }
}

function withLiquidationSource(points, fn) {
  let prev = null;
  try {
    prev = indicatorDataSource();
  } catch {
    prev = null;
  }
  configureIndicatorDataSource({
    requestLiquidationSeries: () => ({
      status: "ready",
      data: {
        interval: "1m",
        from: points[0]?.time ?? T0,
        to: (points[points.length - 1]?.time ?? T0) + MIN_MS,
        symbols: ["BTCUSDT"],
        truncated: false,
        points,
      },
    }),
    requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
    requestFuturesPositioningSeries: () => ({ status: "idle" }),
    requestOpenInterestSeries: () => ({ status: "idle" }),
    fetchOptionsGexSurface: async () => {
      throw new Error("unused");
    },
  });
  try {
    return fn();
  } finally {
    if (prev !== null) configureIndicatorDataSource(prev);
  }
}

function makeSpikeDataset({ spikeIndex = 25, spikeShort = 50_000_000, spikeLong = 0 } = {}) {
  const points = [];
  for (let i = 0; i < 51; i++) {
    if (i === spikeIndex) {
      points.push({
        time: T0 + i * MIN_MS,
        longLiquidationsUsd: spikeLong,
        shortLiquidationsUsd: spikeShort,
        totalLiquidationsUsd: spikeLong + spikeShort,
        liquidationDeltaUsd: spikeShort - spikeLong,
      });
    } else {
      const small = 100_000 + ((i % 5) * 100_000); // $100k - $500k
      points.push({
        time: T0 + i * MIN_MS,
        longLiquidationsUsd: 0,
        shortLiquidationsUsd: small,
        totalLiquidationsUsd: small,
        liquidationDeltaUsd: small,
      });
    }
  }
  return points;
}

test("#478: indicatorPaneScaleMode preserves linear/log/autoCap while indicatorDisplayScaleMode keeps autoCap linear", () => {
  assert.equal(typeof indicatorScale.indicatorPaneScaleMode, "function", "indicatorPaneScaleMode must be exported");
  assert.equal(indicatorScale.indicatorPaneScaleMode(), "linear");
  assert.equal(indicatorScale.indicatorPaneScaleMode({ paneScaleMode: "linear" }), "linear");
  assert.equal(indicatorScale.indicatorPaneScaleMode({ paneScaleMode: "log" }), "log");
  assert.equal(indicatorScale.indicatorPaneScaleMode({ paneScaleMode: "autoCap" }), "autoCap");
  assert.equal(indicatorScale.indicatorDisplayScaleMode({ paneScaleMode: "autoCap" }), "linear");
  assert.equal(indicatorScale.indicatorDisplayScaleMode({ paneScaleMode: "log" }), "log");
});

test("#478: liquidations defaults remain linear, schema exposes autoCap, and computeAutoCapLimit caps outlier spikes", () => {
  const def = liquidationsMod.liquidationsIndicatorDefinition;
  const defaults = def.defaultSettings();
  assert.equal(defaults.paneScaleMode, "linear", "default paneScaleMode must remain linear");
  assert.equal(defaults.autoCapFullScaleOverride, false, "default autoCapFullScaleOverride must be false");

  const displaySection = def.settingsSchema.sections.find((s) => s.title === "Display");
  assert.ok(displaySection, "Display section must exist");
  const scaleField = displaySection.fields.find((f) => f.key === "paneScaleMode");
  assert.ok(scaleField && scaleField.kind === "select", "paneScaleMode select field must exist in Display section");
  assert.equal(scaleField.labelKey, "indicator.liquidations.scaleMode");
  assert.deepEqual(
    scaleField.options.map((opt) => opt.value),
    ["linear", "log", "autoCap"],
  );
  const autoCapOption = scaleField.options.find((opt) => opt.value === "autoCap");
  assert.equal(autoCapOption?.labelKey, "indicator.common.scaleAutoCap");

  withLocale("tr", () => {
    assert.notEqual(tOr("indicator.common.scaleAutoCap"), "indicator.common.scaleAutoCap");
    assert.notEqual(tOr("indicator.liquidations.scaleMode"), "indicator.liquidations.scaleMode");
    assert.notEqual(tOr("indicator.axisControl.fullScale"), "indicator.axisControl.fullScale");
  });
  withLocale("en", () => {
    assert.notEqual(tOr("indicator.common.scaleAutoCap"), "indicator.common.scaleAutoCap");
    assert.notEqual(tOr("indicator.liquidations.scaleMode"), "indicator.liquidations.scaleMode");
    assert.notEqual(tOr("indicator.axisControl.fullScale"), "indicator.axisControl.fullScale");
  });

  assert.equal(typeof liquidationsMod.computeAutoCapLimit, "function", "computeAutoCapLimit must be exported");
  assert.equal(liquidationsMod.computeAutoCapLimit([]), null);
  assert.equal(liquidationsMod.computeAutoCapLimit([100]), null);
  assert.equal(liquidationsMod.computeAutoCapLimit([100, 100]), null);
  assert.equal(liquidationsMod.computeAutoCapLimit([0, -5, Number.NaN, 100]), null);

  const magnitudes = makeSpikeDataset().map((p) => p.shortLiquidationsUsd);
  const cap = liquidationsMod.computeAutoCapLimit(magnitudes);
  assert.ok(typeof cap === "number" && Number.isFinite(cap), "computeAutoCapLimit must return finite number for spike");
  assert.ok(cap >= 500_000, `cap (${cap}) must be >= secondLargest ($500k)`);
  assert.ok(cap < 50_000_000, `cap (${cap}) must be < largest ($50M)`);
});

test("#478: autoCap renders legible small bars, clamps $50M spike with cut mark + real label, and autoCapFullScaleOverride uncapped", () => {
  const def = liquidationsMod.liquidationsIndicatorDefinition;
  const series = new FootprintSeries({ intervalMs: MIN_MS, priceStep: 1 });
  series.loadBars(makeBars(51));

  const view = new View();
  view.area = { left: 0, top: 0, width: 600, height: 300 };
  view.colWidth = 10;
  view.offsetX = 0;
  view.priceAxisW = 62;

  const rect = { top: 0, height: 120 };
  const plotTop = 24 + 32; // HEADER_H (24) + topInset (32) = 56
  const plotBottom = 120 - 5; // 115
  const points = makeSpikeDataset({ spikeIndex: 25, spikeShort: 50_000_000 });

  const renderWithSettings = (id, overrideSettings) => {
    const recorder = makeCanvasRecorder();
    const merged = { ...def.defaultSettings(), showAxisTicks: true, showReadout: false, showLastValueLabel: false, ...overrideSettings };
    const ctx = {
      ctx: recorder.ctx,
      view,
      series,
      rect,
      range: [0, 51],
      instance: { id, type: "liquidations", title: "Liquidations", visible: true, paneId: "p-liq", order: 0, settings: merged },
      settings: merged,
      chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1m", intervalMs: MIN_MS },
      requestRefresh() {},
    };
    const prepared = withLocale("en", () => withLiquidationSource(points, () => def.prepareData(ctx)));
    withLocale("en", () => def.drawSubPane(ctx, prepared));
    return { recorder, prepared };
  };

  // 1. Auto-Cap enabled
  const capped = renderWithSettings("liq-autocap", { paneScaleMode: "autoCap", autoCapFullScaleOverride: false });
  assert.equal(capped.prepared.status, "ok");
  assert.equal(capped.prepared.meta.maxAbs, 50_000_000);
  assert.ok(typeof capped.prepared.meta.autoCapLimit === "number" && capped.prepared.meta.autoCapLimit < 50_000_000);
  assert.equal(capped.prepared.range.max, capped.prepared.meta.autoCapLimit);

  // Small $500k bars (bar width = 3.4px -> x = index * 10 + 5 - 3.4) must have height >= 10px
  const barFillRects = capped.recorder.fillRects.filter((r) => Math.abs(r.w - 3.4) < 0.01);
  assert.equal(barFillRects.length, 51, "all 51 short bars must be drawn");

  const smallHeights = barFillRects.filter((_, idx) => idx !== 25).map((r) => r.h);
  const maxSmallHeight = Math.max(...smallHeights);
  assert.ok(maxSmallHeight >= 10, `expected small $500k bar height >= 10px under autoCap, got ${maxSmallHeight}`);

  // Spike bar at index 25 must be clamped within [plotTop, plotBottom]
  const spikeRect = barFillRects[25];
  assert.ok(spikeRect.y >= plotTop, `spike bar y (${spikeRect.y}) must not overflow above plotTop (${plotTop})`);
  assert.ok(spikeRect.y + spikeRect.h <= plotBottom, `spike bar bottom must stay inside plotBottom (${plotBottom})`);

  // Cut/notch mark diagonal strokes across the capped bar top edge
  const diagonalCutStrokes = capped.recorder.strokes.filter((s) =>
    s.path.length === 2
    && s.path[0].op === "moveTo"
    && s.path[1].op === "lineTo"
    && s.path[0].x !== s.path[1].x
    && s.path[0].y !== s.path[1].y
    && s.path[0].x >= spikeRect.x - 3
    && s.path[1].x <= spikeRect.x + spikeRect.w + 3
  );
  assert.ok(diagonalCutStrokes.length >= 2, "capped spike bar must draw diagonal cut/notch mark strokes");

  // Real formatted value label ($50.00M) drawn inside the plot area near the capped bar
  const expectedSpikeText = compactUsd(50_000_000);
  const spikeLabel = capped.recorder.fillTexts.find(
    (entry) => (entry.text === expectedSpikeText || /^\$50(?:\.00)?M$/.test(entry.text))
      && entry.x >= view.area.left
      && entry.x <= view.area.left + view.area.width
      && entry.y >= plotTop
      && entry.y <= plotBottom,
  );
  assert.ok(spikeLabel, `expected formatted real value label (${expectedSpikeText}) inside plot area`);

  // 2. Full-scale override keeps paneScaleMode="autoCap" while rendering uncapped $50M axis
  const fullScale = renderWithSettings("liq-full", { paneScaleMode: "autoCap", autoCapFullScaleOverride: true });
  assert.equal(fullScale.prepared.meta.autoCapLimit, null);
  assert.equal(fullScale.prepared.range.max, 50_000_000);
  const fullBarRects = fullScale.recorder.fillRects.filter((r) => Math.abs(r.w - 3.4) < 0.01);
  assert.ok(Math.max(...fullBarRects.filter((_, idx) => idx !== 25).map((r) => r.h)) <= 2.5, "small bars collapse when full scale override is active");
  const fullScaleAxisLabel = fullScale.recorder.fillTexts.find(
    (entry) => entry.text === compactUsd(54_000_000) && entry.x >= view.area.left + view.area.width,
  );
  assert.ok(fullScaleAxisLabel, "uncapped $50M+ axis scale tick ($54.00M with 8% pad) must appear on the axis gutter");
  const fullScaleCutLabel = fullScale.recorder.fillTexts.find(
    (entry) => entry.text === expectedSpikeText && entry.x < view.area.left + view.area.width,
  );
  assert.equal(fullScaleCutLabel, undefined, "uncapped full-scale view must not draw a capped-bar label on the plot");

  // 3. Long liquidation spike (negative side) also clamps and draws cut mark + label
  const longPoints = makeSpikeDataset({ spikeIndex: 10, spikeShort: 0, spikeLong: 50_000_000 });
  const longRecorder = makeCanvasRecorder();
  const longSettings = { ...def.defaultSettings(), paneScaleMode: "autoCap", autoCapFullScaleOverride: false, showAxisTicks: false, showReadout: false, showLastValueLabel: false };
  const longCtx = {
    ctx: longRecorder.ctx,
    view,
    series,
    rect,
    range: [0, 51],
    instance: { id: "liq-long-cap", type: "liquidations", title: "Liquidations", visible: true, paneId: "p-liq", order: 0, settings: longSettings },
    settings: longSettings,
    chart: { market: "BINANCE_FUTURES:btcusdt", timeframe: "1m", intervalMs: MIN_MS },
    requestRefresh() {},
  };
  const longPrepared = withLocale("en", () => withLiquidationSource(longPoints, () => def.prepareData(longCtx)));
  withLocale("en", () => def.drawSubPane(longCtx, longPrepared));
  const longSpikeLabel = longRecorder.fillTexts.find(
    (entry) => entry.text === expectedSpikeText
      && entry.x >= view.area.left
      && entry.x <= view.area.left + view.area.width
      && entry.y >= plotTop
      && entry.y <= plotBottom,
  );
  assert.ok(longSpikeLabel, "long spike bar must also draw real formatted value label inside plot area");
});

test("#478: mode switching, F button rendering/highlight, and one-click toggleAutoCapFullScale round-trip", () => {
  withLocale("en", () => {
    const def = liquidationsMod.liquidationsIndicatorDefinition;
    const manager = new IndicatorManager({
      ownerDocument: {},
      root: {},
      initial: [
        {
          id: "liq-1",
          type: "liquidations",
          title: "Liquidations",
          visible: true,
          paneId: "p-liq",
          order: 0,
          paneHeight: 120,
          collapsed: false,
          placement: "separate-pane",
          settings: { ...def.defaultSettings() },
        },
      ],
      onChange() {},
      onLayoutChange() {},
      onInvalidate() {},
      headers: createIndicatorPaneHeadersModel(),
    });

    try {
      let pane = manager.getPaneRenders()[0];
      assert.equal(pane.scaleMode, "linear");
      assert.equal(pane.autoCapFullScale, false);

      // Linear mode: only O and L buttons
      const linearRec = makeCanvasRecorder();
      const linearControls = drawIndicatorScaleControls(
        linearRec.ctx,
        600,
        62,
        { id: pane.id, top: 300, height: 120, scaleMode: pane.scaleMode, autoCapFullScale: pane.autoCapFullScale },
        { x: 620, y: 360, visible: true },
      );
      assert.deepEqual(linearControls.map((c) => c.id), ["autoScale", "logarithmic"]);
      assert.deepEqual(linearRec.fillTexts.map((t) => t.text), ["O", "L"]);

      // Switch to autoCap via restore / settings update
      manager.restore([{
        ...manager.listInstances()[0],
        settings: { ...def.defaultSettings(), paneScaleMode: "autoCap" },
      }]);
      pane = manager.getPaneRenders()[0];
      assert.equal(pane.scaleMode, "autoCap");
      assert.equal(pane.autoCapFullScale, false);
      assert.equal(typeof pane.toggleAutoCapFullScale, "function");

      // AutoCap mode: F button appears left of O and L, initially inactive
      const autoCapRec = makeCanvasRecorder();
      const autoCapControls = drawIndicatorScaleControls(
        autoCapRec.ctx,
        600,
        62,
        { id: pane.id, top: 300, height: 120, scaleMode: pane.scaleMode, autoCapFullScale: pane.autoCapFullScale },
        { x: 620, y: 360, visible: true },
      );
      assert.deepEqual(autoCapControls.map((c) => c.id), ["fullScale", "autoScale", "logarithmic"]);
      assert.deepEqual(autoCapRec.fillTexts.map((t) => t.text), ["F", "O", "L"]);
      const [btnF, btnO, btnL] = autoCapControls;
      assert.ok(btnF.x + btnF.w <= btnO.x && btnO.x + btnO.w <= btnL.x, "F must sit left of O and L");
      assert.ok(btnF.x >= 600 && btnL.x + btnL.w <= 662, "all three buttons must fit inside 62px axis gutter");

      // One-click toggle via pane / Overlay / executeChartAction
      const overlay = new Overlay(
        makeCanvasRecorder().ctx,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        () => manager.getPaneRenders(),
      );
      assert.equal(overlay.toggleIndicatorAutoCapFullScale("liq-1"), true);
      assert.equal(manager.peekInstances()[0].settings.paneScaleMode, "autoCap");
      assert.equal(manager.peekInstances()[0].settings.autoCapFullScaleOverride, true);

      pane = manager.getPaneRenders()[0];
      assert.equal(pane.autoCapFullScale, true);

      // F button should now be highlighted (active sky-blue tint)
      const activeRec = makeCanvasRecorder();
      drawIndicatorScaleControls(
        activeRec.ctx,
        600,
        62,
        { id: pane.id, top: 300, height: 120, scaleMode: pane.scaleMode, autoCapFullScale: pane.autoCapFullScale },
        { x: 620, y: 360, visible: true },
      );
      assert.equal(activeRec.controlRects[0].fillStyle, "rgba(56, 189, 248, 0.16)", "F button must highlight when autoCapFullScale is true");

      // Second click via command toggles back to false
      let commandCalled = false;
      executeChartAction(
        { kind: "indicator-toggle-autocap-full-scale", paneId: "liq-1" },
        {
          toggleIndicatorAutoCapFullScaleFromControl(paneId) {
            commandCalled = true;
            return overlay.toggleIndicatorAutoCapFullScale(paneId);
          },
        },
        {},
      );
      assert.equal(commandCalled, true);
      assert.equal(manager.peekInstances()[0].settings.autoCapFullScaleOverride, false);
      assert.equal(manager.getPaneRenders()[0].autoCapFullScale, false);

      // Reset scale clears autoCapFullScaleOverride
      overlay.toggleIndicatorAutoCapFullScale("liq-1");
      assert.equal(manager.peekInstances()[0].settings.autoCapFullScaleOverride, true);
      manager.resetPaneScale("liq-1");
      assert.notEqual(manager.peekInstances()[0].settings.autoCapFullScaleOverride, true);

      // Switching away from autoCap -> log clears autoCapFullScaleOverride and hides F button
      overlay.toggleIndicatorAutoCapFullScale("liq-1");
      assert.equal(manager.peekInstances()[0].settings.autoCapFullScaleOverride, true);
      assert.equal(overlay.toggleIndicatorScaleMode("liq-1"), "log");
      pane = manager.getPaneRenders()[0];
      assert.equal(pane.scaleMode, "log");
      assert.equal(pane.autoCapFullScale, false);
      assert.notEqual(manager.peekInstances()[0].settings.autoCapFullScaleOverride, true);

      const logControls = drawIndicatorScaleControls(
        makeCanvasRecorder().ctx,
        600,
        62,
        { id: pane.id, top: 300, height: 120, scaleMode: pane.scaleMode, autoCapFullScale: pane.autoCapFullScale },
        { x: 620, y: 360, visible: true },
      );
      assert.deepEqual(logControls.map((c) => c.id), ["autoScale", "logarithmic"]);
    } finally {
      manager.dispose();
    }
  });
});
