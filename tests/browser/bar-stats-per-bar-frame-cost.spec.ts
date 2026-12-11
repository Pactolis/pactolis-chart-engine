import { expect, test } from "@playwright/test";
import type { ChartPanelState } from "../../src/core/chartPanelState.js";
import { buildBars, installHistory, openHarness } from "./support/history.js";

// #538 measurement in a real browser. One chart, 300 visible bars, the Bar Stats pane in
// three conditions: no pane, the existing one-line mode (before) and the per-bar table with
// five rows (after). The view pans back and forth by whole bars and every frame's render time
// is read from the engine's own `chart.frame.render.ms` telemetry. A second zoom level with
// wide bars covers the path that also draws cell text. Absolute times depend on the runner, so
// they are logged and attached as annotations only; the test gates on the pane being mounted
// and every frame being measured.
const BAR_COUNT = 600;
const PAN_FRAMES = 60;
const WARMUP_FRAMES = 8;

test.use({ viewport: { width: 1600, height: 900 } });

test("#538: Bar Stats per-bar table frame cost while panning (300 bars, 5 rows)", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await installHistory(page, { bars: buildBars(BAR_COUNT) });
  await openHarness(page, "?gpu=canvas2d");

  const report = await page.evaluate(async ({ barCount, panFrames, warmupFrames }) => {
    const harness = await import("/harness/chart.ts");
    const { createHarnessServices } = await import("/harness/services.ts");
    const telemetry = await import("/src/core/performanceTelemetry.ts");
    const registry = await import("/src/features/indicators/registry.ts");

    const waitNextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const waitUntil = async (pred: () => boolean, label: string, timeoutMs = 20_000) => {
      const deadline = performance.now() + timeoutMs;
      while (!pred()) {
        if (performance.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    const summarize = (values: number[]) => {
      const sorted = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
      const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] ?? 0;
      const round3 = (n: number) => Math.round(n * 1000) / 1000;
      return { count: sorted.length, p50Ms: round3(at(0.5)), p95Ms: round3(at(0.95)), maxMs: round3(sorted.at(-1) ?? 0) };
    };

    document.body.replaceChildren();
    document.body.style.margin = "0";
    const root = document.createElement("div");
    root.style.cssText = "position:fixed;left:0;top:0;width:1600px;height:900px;";
    document.body.append(root);
    const baseState = {
      type: "chart", market: "FIXTURE:sample", timeframe: "15m", scaleMode: "linear", chartType: "candlestick", candles: true,
    } as ChartPanelState;
    const handle = harness.mountChart(root, baseState, createHarnessServices(), "bar-stats-bench", harness.createChartSurfaceModel());
    type Runtime = {
      pipeline: { series: { length: number; timeOfIndex(index: number): number } };
      view: { colWidth: number; panX(dx: number): void };
      getState(): ChartPanelState;
      updateState(state: ChartPanelState): void;
      setVisibleTimeRange(range: { from: number; to: number }): void;
      invalidate(): void;
      indicatorController: { listInstances(): Array<{ paneHeight?: number }> };
    };
    let runtime: Runtime | undefined;
    await waitUntil(() => {
      runtime = harness.getChartRuntime("bar-stats-bench") as unknown as Runtime | undefined;
      return !!runtime && runtime.pipeline.series.length >= barCount;
    }, "history");
    const chart = runtime!;
    await registry.preloadIndicatorDefinition("bar-stats");
    const definition = registry.getIndicatorDefinition("bar-stats")!;
    telemetry.configurePerformanceTelemetry({ enabled: true });

    const instanceFor = (mode: string) => ({
      id: "bench-bar-stats", type: "bar-stats", title: "Bar Stats", visible: true, paneId: "bench-pane", order: 0,
      collapsed: false, placement: "separate-pane",
      settings: { ...definition.defaultSettings(), mode },
    });

    const results: Array<Record<string, unknown>> = [];
    const conditions = [
      { label: "pane yok", indicators: [] as unknown[] },
      { label: "önce: latest modu", indicators: [instanceFor("latest")] },
      { label: "sonra: per-bar, 5 satır", indicators: [instanceFor("per-bar")] },
    ];
    for (const visibleBars of [300, 80]) {
      for (const condition of conditions) {
        chart.updateState({ ...chart.getState(), indicators: condition.indicators as ChartPanelState["indicators"] });
        await waitUntil(() => chart.indicatorController.listInstances().length === condition.indicators.length, `${condition.label} mounted`);
        const s = chart.pipeline.series;
        chart.setVisibleTimeRange({ from: s.timeOfIndex(s.length - visibleBars), to: s.timeOfIndex(s.length - 1) });
        for (let i = 0; i < warmupFrames; i++) { chart.invalidate(); await waitNextFrame(); }
        const colWidth = chart.view.colWidth;
        const frameMs: number[] = [];
        for (let step = 0; step < panFrames; step++) {
          const before = telemetry.snapshotPerformanceTelemetry().metrics["chart.frame.render.ms"];
          // Ten bars one way, ten back, so the table rebuilds for a new range every frame.
          chart.view.panX((Math.floor(step / 10) % 2 === 0 ? 1 : -1) * colWidth);
          chart.invalidate();
          await waitNextFrame();
          const after = telemetry.snapshotPerformanceTelemetry().metrics["chart.frame.render.ms"];
          const count = (after?.count ?? 0) - (before?.count ?? 0);
          if (count > 0) frameMs.push(((after?.totalMs ?? 0) - (before?.totalMs ?? 0)) / count);
        }
        const state = chart.indicatorController.listInstances();
        results.push({
          visibleBars,
          colWidth: Math.round(colWidth * 100) / 100,
          label: condition.label,
          paneHeight: state[0]?.paneHeight ?? null,
          indicatorCount: state.length,
          frame: summarize(frameMs),
        });
      }
    }
    handle.dispose();
    return results;
  }, { barCount: BAR_COUNT, panFrames: PAN_FRAMES, warmupFrames: WARMUP_FRAMES });

  console.log(`BAR_STATS_PER_BAR_FRAME_COST ${JSON.stringify(report)}`);
  for (const row of report as Array<{ visibleBars: number; colWidth: number; label: string; paneHeight: number | null; indicatorCount: number; frame: { count: number; p50Ms: number; p95Ms: number; maxMs: number } }>) {
    testInfo.annotations.push({
      type: `frame-cost ${row.visibleBars} bar / ${row.label}`,
      description: `colWidth ${row.colWidth}px, pane ${row.paneHeight ?? "-"}px, p50 ${row.frame.p50Ms} ms, p95 ${row.frame.p95Ms} ms, max ${row.frame.maxMs} ms (${row.frame.count} kare)`,
    });
    expect(row.frame.count, `${row.label}: every pan frame is measured`).toBeGreaterThanOrEqual(PAN_FRAMES * 0.9);
    expect(row.indicatorCount, row.label).toBe(row.label === "pane yok" ? 0 : 1);
    if (row.label.startsWith("sonra")) expect(row.paneHeight, "the per-bar pane is sized for its five rows").toBe(102);
    if (row.label.startsWith("önce")) expect(row.paneHeight).toBe(60);
  }
});
