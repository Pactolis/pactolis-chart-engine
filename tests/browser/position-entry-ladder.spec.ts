import { expect, test } from "@playwright/test";
import { installHistory, openHarness, FROZEN_NOW } from "./support/history.js";

test("long-position entry ladder renders rungs, avg entry, and invalid rangeEnd warning in browser canvas", async ({ page }) => {
  test.setTimeout(60_000);
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1") return route.continue();
    return route.abort("blockedbyclient");
  });
  await installHistory(page);
  await page.addInitScript(() => {
    const probe = window as typeof window & { __ladderTexts: Array<{ text: string; fillStyle: string }> };
    probe.__ladderTexts = [];
    const originalFillText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text: string, x: number, y: number, ...rest: number[]) {
      probe.__ladderTexts.push({ text: String(text), fillStyle: String(this.fillStyle) });
      return originalFillText.call(this, text, x, y, ...rest);
    };
  });
  await page.addInitScript((frozenNow: number) => {
    const RealDate = Date;
    class FrozenDate extends RealDate {
      constructor(...args: unknown[]) { super(...((args.length ? args : [frozenNow]) as [value?: number])); }
      static now() { return frozenNow; }
    }
    (window as unknown as Record<string, unknown>).Date = FrozenDate;
  }, FROZEN_NOW);

  await openHarness(page);

  const evidence = await page.evaluate(async () => {
    const [{ mountChart, createChartSurfaceModel, getChartRuntime }, { DrawingManager, positionRiskMetrics, DEFAULT_POSITION_RISK_SETTINGS }, { DEFAULT_VOLUME_PROFILE_SETTINGS }, { normalizePreviousWeekStrategySettings }, { normalizeMondayRangeSettings }] = await Promise.all([
      import("/harness/chart.ts"),
      import("/src/features/drawings/drawingManager.ts"),
      import("/src/core/analysis/volumeProfile.ts"),
      import("/src/core/analysis/previousWeekStrategy.ts"),
      import("/src/core/analysis/mondayRange.ts"),
    ]);
    const market = "BINANCE_FUTURES:btcusdt";
    const drawings = new DrawingManager(() => {});
    drawings.setMarket(market);
    const context = {
      market,
      profileSettings: { ...DEFAULT_VOLUME_PROFILE_SETTINGS, enabled: false },
      previousWeekStrategySettings: normalizePreviousWeekStrategySettings({ enabled: false }),
      mondayRangeSettings: normalizeMondayRangeSettings({ enabled: false }),
      nakedPocs: [],
      previousWeekStrategyLevels: [],
      mondayRangeLevels: [],
      referenceLevels: [],
      drawings,
    };
    const services = {
      subscribeToTrades: () => () => {},
      fetchPriceStep: async () => 0.1,
      fetchPricePrecision: async () => 1,
      getAnalysisContext: () => context,
      getAnalysisRevisionSnapshot: () => ({
        market,
        revision: 1,
        canonical: { status: "complete", market, runKey: "position-ladder-browser", generation: 1, revision: 1, failedPeriods: [] },
      }),
      getAutomaticLevelsAsOf: () => null,
      subscribeAnalysis: () => () => {},
      subscribeAnalysisRevision: () => () => {},
      updateAnalysisFromSeries() {},
      fetchNpocSnapshot: () => new Promise(() => {}),
      notifyActiveMarket() {},
      notifyInteractiveCandlesReady() {},
      notifyInteractiveHistorySettled() {},
      triggerAutoSync() {},
      notifyBarClose() {},
      notify() {},
      isFootprintSyncBusy: () => false,
    };
    const root = document.createElement("div");
    root.style.cssText = "position:fixed;left:8px;top:16px;width:960px;height:640px;overflow:hidden;";
    document.body.appendChild(root);
    const panelId = "position-entry-ladder-browser";
    const handle = mountChart(root, {
      type: "chart",
      market,
      timeframe: "15m",
      scaleMode: "linear",
      chartType: "candlestick",
      candles: true,
    } as never, services as never, panelId, createChartSurfaceModel());

    const waitFor = async (predicate: () => boolean, description: string) => {
      for (let attempt = 0; attempt < 750; attempt++) {
        if (predicate()) return;
        await new Promise((resolve) => window.setTimeout(resolve, 20));
      }
      throw new Error(`Timed out waiting for ${description}`);
    };
    await waitFor(() => Boolean(getChartRuntime(panelId)), "chart runtime");
    const runtime = getChartRuntime(panelId) as unknown as {
      pipeline: { series: { length: number; at(index: number): { startTime: number; close: number }; indexOfTime(time: number): number } };
      view: { scrollToIndex(index: number, rightPadCols?: number): void };
      session: { invalidate(): void };
    };
    await waitFor(() => runtime.pipeline.series.length > 30, "mock history bars");
    const series = runtime.pipeline.series;
    const t0 = series.at(series.length - 20).startTime;
    const t1 = series.at(series.length - 5).startTime;
    const refClose = series.at(series.length - 10).close;
    const entry = refClose;
    const rangeEnd = refClose * 0.992;
    const stop = refClose * 0.985;
    const target = refClose * 1.02;

    const probe = window as typeof window & { __ladderTexts: Array<{ text: string; fillStyle: string }> };
    const settleRender = async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    };

    try {
      drawings.replace([{
        id: "ladder-pos-1",
        type: "long-position",
        points: [
          { time: t0, price: entry },
          { time: t1, price: stop },
          { time: t1, price: target },
        ],
        color: "#3fe0a0",
        lineWidth: 1.5,
        locked: false,
        visible: true,
        market,
        ladder: {
          count: 5,
          rangeEnd,
          sizeMode: "fixed",
          firstOrderUsd: 100,
          stepUsd: 0,
          multiplier: 1,
          sizeBasis: "amount",
        },
      } as never]);
      runtime.view.scrollToIndex(series.length - 1, 4);
      probe.__ladderTexts = [];
      runtime.session.invalidate();
      await settleRender();
      const validTexts = [...probe.__ladderTexts];

      drawings.replace([{
        id: "ladder-pos-invalid",
        type: "long-position",
        points: [
          { time: t0, price: entry },
          { time: t1, price: stop },
          { time: t1, price: target },
        ],
        color: "#3fe0a0",
        lineWidth: 1.5,
        locked: false,
        visible: true,
        market,
        ladder: {
          count: 5,
          rangeEnd: stop,
          sizeMode: "fixed",
          firstOrderUsd: 100,
          stepUsd: 0,
          multiplier: 1,
          sizeBasis: "amount",
        },
      } as never]);
      probe.__ladderTexts = [];
      runtime.session.invalidate();
      await settleRender();
      const invalidTexts = [...probe.__ladderTexts];
      const invalidDrawing = drawings.list()[0];
      const invalidErrorMessage = invalidDrawing
        ? (() => {
            const m = positionRiskMetrics(invalidDrawing, DEFAULT_POSITION_RISK_SETTINGS);
            return m.ladder && !m.ladder.valid ? m.ladder.errorMessage : "";
          })()
        : "";

      return { validTexts, invalidTexts, invalidErrorMessage };
    } finally {
      handle.dispose();
      root.remove();
    }
  });

  expect(evidence.validTexts.filter((item) => item.text.includes("100 USD")).length).toBeGreaterThanOrEqual(1);
  expect(evidence.validTexts.some((item) => item.text.includes("Avg"))).toBe(true);
  expect(evidence.invalidTexts.some((item) => item.text === "Invalid ladder" || item.text === "Merdiven geçersiz")).toBe(true);
  expect(evidence.invalidErrorMessage).toMatch(/stop < rangeEnd < entry/i);
  expect(evidence.invalidTexts.filter((item) => item.text.includes("100 USD")).length).toBe(0);
});
