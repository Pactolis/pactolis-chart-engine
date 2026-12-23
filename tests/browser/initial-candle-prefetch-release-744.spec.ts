import { expect, test } from "@playwright/test";
import { buildBars, FROZEN_NOW, FUNCTIONAL_WEBGL_ARGS, installHistory, openHarness } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";

/** #744: a mounted chart must not keep the opening candle response, a second copy of the bars. */

test.use({ launchOptions: chromiumLaunchOptions(FUNCTIONAL_WEBGL_ARGS) });

test("#744 the chart drops the opening candle response after its first load", async ({ page }) => {
  await page.clock.setFixedTime(FROZEN_NOW);
  const { historyRequests } = await installHistory(page, { bars: buildBars(120) });
  await openHarness(page, "?chart=BINANCE_FUTURES:btcusdt&timeframe=15m");
  const hook = page.locator('[data-testid="chart-hook"]:not([data-ft-synthetic="1"])');
  await expect(hook).toHaveAttribute("data-series-len", "120", { timeout: 30_000 });

  const cdp = await page.context().newCDPSession(page);
  const { result } = await cdp.send("Runtime.evaluate", {
    expression: 'import("/src/features/chart/pipeline/initialCandlePrefetch.ts").then((m) => m.InitialCandlePrefetch.prototype)',
    awaitPromise: true,
  });
  // queryObjects collects garbage first, so only responses something still holds are counted.
  const heldResponses = async (): Promise<unknown> => {
    const { objects } = await cdp.send("Runtime.queryObjects", { prototypeObjectId: result.objectId! });
    const held = await cdp.send("Runtime.callFunctionOn", {
      objectId: objects.objectId!, functionDeclaration: "function () { return this.filter((prefetch) => prefetch.bars).length; }", returnByValue: true,
    });
    return held.result.value;
  };
  await expect.poll(heldResponses).toBe(0);
  // The prefetch served the first load: its candle request was not sent twice.
  expect(historyRequests.filter((url) => url.searchParams.get("includeFootprint") === "0" && url.searchParams.get("candleCoverage") === "required")).toHaveLength(1);
});
