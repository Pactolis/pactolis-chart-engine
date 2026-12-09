import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { checkDefaultImportGraph } from "../scripts/check-default-import-graph.mjs";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(rootDir, "dist");

function writeFixtureFiles(baseDir, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(baseDir, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

test("checkDefaultImportGraph passes on built dist/ with zero core -> features imports", async () => {
  const result = await checkDefaultImportGraph({ distDir, quiet: true });
  assert.equal(result.ok, true, `Unexpected violations: ${result.errors.join("; ")}`);
  assert.deepEqual(result.coreToFeaturesViolations, []);
  assert.deepEqual(result.forbiddenViolations, []);
  assert.ok(result.entries.chartRuntime.moduleCount > 0);
  assert.ok(result.entries.chartRuntime.rawBytes > 0);
  assert.ok(result.entries.chartWorkerRuntime.moduleCount > 0);
  assert.ok(result.entries.chartWorkerRuntime.rawBytes > 0);
  assert.equal(result.staticIndicators.directBuiltins.moduleCount, 0);
  assert.equal(result.staticIndicators.closure.moduleCount, 0);
});

test("checkDefaultImportGraph rejects static built-ins and permits dynamic built-ins in the registry", async () => {
  const tempDist = mkdtempSync(join(tmpdir(), "ce505-indicator-registry-"));
  const registry = "features/indicators/registry.js";
  try {
    writeFixtureFiles(tempDist, {
      "features/chart/ChartRuntime.js": 'import "../indicators/registry.js";\n',
      "features/chart/worker/chartWorkerRuntime.js": 'import "../../indicators/registry.js";\n',
      "features/indicators/builtins/rsi.js": "export const definition = {};\n",
      [registry]: 'export const load = () => import("./builtins/rsi.js");\n',
    });
    const allowed = await checkDefaultImportGraph({ distDir: tempDist, quiet: true });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.staticIndicators.directBuiltins.moduleCount, 0);
    assert.equal(allowed.staticIndicators.closure.rawBytes, 0);

    writeFixtureFiles(tempDist, { [registry]: 'export { definition } from "./builtins/rsi.js";\n' });
    const forbidden = await checkDefaultImportGraph({ distDir: tempDist, quiet: true });
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.staticIndicators.directBuiltins.moduleCount, 1);
    assert.match(forbidden.errors[0], /registry\.js -> features\/indicators\/builtins\/rsi\.js/);
  } finally {
    rmSync(tempDist, { recursive: true, force: true });
  }
});

test("checkDefaultImportGraph fails on synthetic dist/core -> dist/features static runtime import", async () => {
  const tempDist = mkdtempSync(join(tmpdir(), "ce505-core-violation-"));
  try {
    writeFixtureFiles(tempDist, {
      "features/chart/ChartRuntime.js": "export const chart = 1;\n",
      "features/chart/worker/chartWorkerRuntime.js": "export const worker = 1;\n",
      "features/indicators/registry.js": "export const registry = {};\n",
      "features/dummy.js": "export const dummy = 1;\n",
      "core/_violation_probe.js": 'import { dummy } from "../features/dummy.js";\nexport const leaked = dummy;\n',
    });

    const result = await checkDefaultImportGraph({ distDir: tempDist, quiet: true });
    assert.equal(result.ok, false);
    assert.equal(result.coreToFeaturesViolations.length, 1);
    assert.equal(result.coreToFeaturesViolations[0].from, "core/_violation_probe.js");
    assert.equal(result.coreToFeaturesViolations[0].to, "features/dummy.js");
  } finally {
    rmSync(tempDist, { recursive: true, force: true });
  }
});

test("checkDefaultImportGraph fails when chartWorkerRuntime statically imports forbidden GPU/heatmap module", async () => {
  const tempDist = mkdtempSync(join(tmpdir(), "ce505-worker-forbidden-"));
  try {
    writeFixtureFiles(tempDist, {
      "features/chart/ChartRuntime.js": "export const chart = 1;\n",
      "features/chart/worker/chartWorkerRuntime.js":
        'import { overlay } from "../../orderbook/heatmapOverlay.js";\nexport const worker = overlay;\n',
      "features/orderbook/heatmapOverlay.js": "export const overlay = 1;\n",
      "features/indicators/registry.js": "export const registry = {};\n",
      "core/ok.js": "export const ok = true;\n",
    });

    const result = await checkDefaultImportGraph({ distDir: tempDist, quiet: true });
    assert.equal(result.ok, false);
    assert.equal(result.forbiddenViolations.length, 1);
    assert.equal(result.forbiddenViolations[0].entry, "features/chart/worker/chartWorkerRuntime.js");
    assert.equal(result.forbiddenViolations[0].module, "features/orderbook/heatmapOverlay.js");
  } finally {
    rmSync(tempDist, { recursive: true, force: true });
  }
});

test("re-exports from features/** preserve exact identity and compatibility with core/** homes", async () => {
  const [
    corePalette,
    featureHeatmapModel,
    coreRgba,
    featureNativeCapture,
    coreOiDelta,
    featureOiDelta,
  ] = await Promise.all([
    import("../dist/core/orderbookHeatmap/paletteWgsl.js"),
    import("../dist/features/orderbook/heatmapModel.js"),
    import("../dist/core/render/rgbaPixels.js"),
    import("../dist/features/chart/nativeCapture.js"),
    import("../dist/core/analysis/oiDeltaProfile.js"),
    import("../dist/features/indicators/builtins/oiDeltaProfile.js"),
  ]);

  assert.equal(featureHeatmapModel.HEATMAP_PALETTE_STOPS_BY_ID, corePalette.HEATMAP_PALETTE_STOPS_BY_ID);
  assert.equal(featureHeatmapModel.heatmapPaletteIndex, corePalette.heatmapPaletteIndex);
  assert.equal(featureHeatmapModel.buildHeatmapPaletteGlslBranch, corePalette.buildHeatmapPaletteGlslBranch);
  assert.equal(featureHeatmapModel.buildHeatmapPaletteWgslBranch, corePalette.buildHeatmapPaletteWgslBranch);

  const pixels = new Uint8Array([
    10, 20, 30, 40, 50, 60, 70, 80,
    90, 100, 110, 120, 130, 140, 150, 160,
  ]);
  assert.deepEqual(
    [...featureNativeCapture.flipRgbaRows(pixels, 2, 2)],
    [...coreRgba.flipRgbaRows(pixels, 2, 2)],
  );
  assert.throws(
    () => featureNativeCapture.flipRgbaRows(new Uint8Array(4), 2, 2),
    (err) => err instanceof featureNativeCapture.ChartCaptureError && err.code === "CAPTURE_FAILED",
  );
  assert.throws(() => coreRgba.flipRgbaRows(new Uint8Array(4), 2, 2));

  assert.equal(featureOiDelta.buildOiRevisionKey, coreOiDelta.buildOiRevisionKey);
  assert.equal(featureOiDelta.buildOiSeriesRevisionKey, coreOiDelta.buildOiSeriesRevisionKey);
  assert.equal(featureOiDelta.computeBarOiDeltas, coreOiDelta.computeBarOiDeltas);
  assert.equal(featureOiDelta.computeIntervalVenueDelta, coreOiDelta.computeIntervalVenueDelta);
  assert.equal(featureOiDelta.formatOiDeltaBadge, coreOiDelta.formatOiDeltaBadge);
  assert.equal(featureOiDelta.parseOiResolutionMs, coreOiDelta.parseOiResolutionMs);
});

test("#505: analysis drawings request OI only through the render option and show no-data without it", async () => {
  const [
    { tOr },
    { chartLocale, configureChartLocale },
    { FootprintSeries },
    { drawAnalysisDrawings },
    { configureIndicatorDataSource, indicatorDataSource },
  ] = await Promise.all([
    import("../dist/core/chartLocaleFallbacks.js"),
    import("../dist/core/chartLocale.js"),
    import("../dist/core/model/footprint.js"),
    import("../dist/core/render/analysisDrawings.js"),
    import("../dist/features/indicators/indicatorDataSource.js"),
  ]);

  try {
    chartLocale();
  } catch {
    configureChartLocale({
      locale: () => "en-US",
      timeZone: () => "UTC",
      translate: (key) => key,
      onLocaleChange: () => () => {},
    });
  }

  let prevDataSource = null;
  try {
    prevDataSource = indicatorDataSource();
  } catch {
    prevDataSource = null;
  }

  const T0 = Date.UTC(2026, 2, 1, 0, 0, 0);
  const MIN = 60_000;
  const series = new FootprintSeries({ priceStep: 1, intervalMs: MIN });
  series.loadBars([
    {
      startTime: T0,
      open: 100,
      high: 103,
      low: 99,
      close: 102,
      volume: 40,
      delta: 10,
      count: 2,
      hasRef: true,
      cellRevision: 1,
      completeness: "complete",
      sources: ["history"],
      cells: new Map([[100, { priceBin: 100, buyVol: 25, sellVol: 15 }]]),
    },
  ]);

  const view = {
    area: { left: 0, top: 0, width: 1000, height: 500 },
    colWidth: 12,
    priceAxisW: 60,
    xOfIndex: (idx) => 40 + idx * 16,
    indexOfX: (x) => Math.floor((x - 40) / 16),
    yOfPrice: (p) => 450 - (p - 95) * 20,
    priceRange: () => ({ minValue: () => 95, maxValue: () => 110 }),
    series,
  };
  const timeCtx = {
    indexForTime: (t) => series.indexOfTime(t),
    timeForIndex: (i) => series.timeOfIndex(Math.round(i)),
  };
  const makeCtx = () => {
    const fillTexts = [];
    const fillRects = [];
    const noop = () => {};
    return {
      fillTexts,
      fillRects,
      ctx: {
        font: "",
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        globalAlpha: 1,
        textAlign: "left",
        textBaseline: "alphabetic",
        save: noop,
        restore: noop,
        beginPath: noop,
        rect: noop,
        clip: noop,
        setLineDash: noop,
        moveTo: noop,
        lineTo: noop,
        stroke: noop,
        measureText: (t) => ({ width: String(t).length * 6 }),
        fillRect(x, y, w, h) {
          fillRects.push({ x, y, w, h });
        },
        fillText(text) {
          fillTexts.push(String(text));
        },
      },
    };
  };

  const makeDrawing = (id) => ({
    id,
    type: "fixed-range-volume-profile",
    points: [
      { time: T0, price: 99 },
      { time: T0, price: 103 },
    ],
    color: "#ffffff",
    lineWidth: 1,
    locked: false,
    visible: true,
    market: "BINANCE_FUTURES:btcusdt",
    profileMetric: "oi-delta",
    profileSide: "total",
  });

  const readyResponse = {
    status: "ready",
    data: {
      unit: "base",
      resolution: "1m",
      venues: [
        {
          venue: "binance",
          points: [
            { time: T0, value: 1000 },
            { time: T0 + MIN, value: 1080 },
          ],
        },
      ],
    },
  };

  try {
    let dataSourceRequests = 0;
    configureIndicatorDataSource({
      requestLiquidationSeries: () => ({ status: "idle" }),
      requestCoinalyzeDerivativeSeries: () => ({ status: "idle" }),
      requestFuturesPositioningSeries: () => ({ status: "idle" }),
      requestOpenInterestSeries: () => {
        dataSourceRequests++;
        return readyResponse;
      },
      fetchOptionsGexSurface: async () => { throw new Error("unused"); },
    });

    const unconfiguredCanvas = makeCtx();
    drawAnalysisDrawings(unconfiguredCanvas.ctx, view, series, timeCtx, [makeDrawing("d-none")], "BINANCE_FUTURES:btcusdt");
    const expectedNoData = tOr("indicator.volumeProfile.oiNoData");
    assert.ok(unconfiguredCanvas.fillTexts.some((t) => t === expectedNoData));
    assert.equal(unconfiguredCanvas.fillRects.length, 0);

    let explicitRequests = 0;
    const explicitCanvas = makeCtx();
    drawAnalysisDrawings(
      explicitCanvas.ctx,
      view,
      series,
      timeCtx,
      [makeDrawing("d-explicit")],
      "BINANCE_FUTURES:btcusdt",
      undefined,
      { timeframe: "1m", requestOpenInterestSeries: () => {
        explicitRequests++;
        return readyResponse;
      } },
    );
    assert.ok(explicitCanvas.fillRects.length > 0);

    assert.equal(explicitRequests, 1);
    assert.equal(dataSourceRequests, 0);
  } finally {
    if (prevDataSource !== null) configureIndicatorDataSource(prevDataSource);
  }
});
