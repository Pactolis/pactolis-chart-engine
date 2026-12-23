import { expect, test } from "@playwright/test";
import { buildBars, FUNCTIONAL_WEBGL_ARGS, installHistory, openHarness } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";

/**
 * FE#1484: the main-thread ChartRuntime reports per-resource memory estimates only when asked,
 * keeps peaks across calls and forgets them on reset.
 */

test.use({ launchOptions: chromiumLaunchOptions(FUNCTIONAL_WEBGL_ARGS) });

test("FE#1484 main-thread getDiagnostics memory section", async ({ page }) => {
  await installHistory(page, { bars: buildBars(120) });
  await openHarness(page, "?chart=BINANCE_FUTURES:btcusdt&timeframe=15m");
  const hook = page.locator('[data-testid="chart-hook"]:not([data-ft-synthetic="1"])');
  await expect(hook).toHaveCount(1);
  await expect(hook).toHaveAttribute("data-series-len", "120", { timeout: 30_000 });
  const id = await hook.getAttribute("data-panel-id");
  if (!id) throw new Error("missing panel id");

  const result = await page.evaluate(async (panelId) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const { CHART_MEMORY_ESTIMATE_BYTES } = await import("/src/features/chart/chartMemoryDiagnostics.ts");
    const runtime = getChartRuntime(panelId)! as any;
    const plain = runtime.getDiagnostics();
    const series = runtime.pipeline.series;
    let cells = 0;
    for (let i = 0; i < series.length; i++) cells += series.at(i)?.cells.size ?? 0;
    // CE #574: the memory module loads on first use; wait for it, then start from fresh peaks.
    await runtime.requestMemoryDiagnostics();
    runtime.resetMemoryPeaks();
    const withMemory = runtime.getDiagnostics({ memory: true });
    runtime.resetMemoryPeaks();
    const afterReset = runtime.getDiagnostics({ memory: true }).memory;
    return {
      hasMemoryByDefault: "memory" in plain,
      memory: withMemory.memory,
      afterReset,
      expectedFootprintBytes: series.length * CHART_MEMORY_ESTIMATE_BYTES.footprintBar + cells * CHART_MEMORY_ESTIMATE_BYTES.footprintCell,
    };
  }, id);

  expect(result.hasMemoryByDefault).toBe(false);
  expect(result.memory.estimated).toBe(true);
  const ids = result.memory.resources.map((r: { id: string }) => r.id);
  expect(ids).toEqual([
    "footprint-series",
    "heatmap-cells",
    "heatmap-raster-cache",
    "heatmap-gpu-texture",
    "indicator-caches",
    "drawings",
  ]);
  const footprint = result.memory.resources.find((r: { id: string }) => r.id === "footprint-series");
  expect(footprint.bytes).toBe(result.expectedFootprintBytes);
  expect(footprint.bytes).toBeGreaterThan(0);
  const drawings = result.memory.resources.find((r: { id: string }) => r.id === "drawings");
  expect(drawings.available).toBe(true);
  expect(result.memory.totalBytes).toBeGreaterThanOrEqual(footprint.bytes);
  expect(result.afterReset.peakTotalBytes).toBe(result.afterReset.totalBytes);
});
