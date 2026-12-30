import { test, expect } from "@playwright/test";
import { buildBars, installHistory, openHarness, FUNCTIONAL_WEBGL_ARGS } from "./support/history.js";
test.use({ launchOptions: { args: [...FUNCTIONAL_WEBGL_ARGS] }, viewport: { width: 560, height: 380 } });
test("shot", async ({ page }) => {
  const shots: string[] = [];
  for (const mode of ["page", "shared"] as const) {
    await installHistory(page, { bars: buildBars(240) });
    await openHarness(page, "?gpu=webgl2");
    await page.evaluate(async (mode) => { const { openCharts } = await import("/harness/engineCharts.ts"); (window as any).__charts = openCharts({ mode, states: [{ market: "BINANCE_FUTURES:btcusdt", indicators: [{ id: "rsi-1", type: "rsi", title: "RSI", settings: {}, visible: true, pane: "separate", order: 0 }] } as any] }); }, mode);
    await expect(page.locator('[data-testid="chart-hook"]')).toHaveAttribute("data-series-len", "240");
    await page.evaluate(async () => { const [c] = (window as any).__charts; await c.probe("zoomTo", 70); await c.probe("tool", "trend"); });
    await page.mouse.click(120, 200); await page.mouse.click(330, 90); await page.mouse.move(250, 150);
    await page.waitForTimeout(600);
    shots.push((await page.screenshot()).toString("base64"));
  }
  await page.setViewportSize({ width: 1140, height: 420 });
  await page.setContent(`<body style="margin:0;background:#121418;color:#ddd;font:14px system-ui;display:flex;gap:16px;padding:4px">${shots.map((s, i) => `<div>${i ? "worker" : "ana thread"}<br><img src="data:image/png;base64,${s}"></div>`).join("")}</body>`);
  await page.waitForTimeout(200);
  console.log("SHOT engine " + (await page.screenshot()).toString("base64"));
});
