import { expect, test } from "@playwright/test";
import { FUNCTIONAL_WEBGL_ARGS, openHarness } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";

test.use({ launchOptions: chromiumLaunchOptions(FUNCTIONAL_WEBGL_ARGS) });

const M1 = 60_000;
const M3 = 3 * M1;
const OPEN = Date.UTC(2026, 0, 15, 12, 0, 0);
const NOW = OPEN + 100_000;
const BARS_3M = 20;
const FIRST = OPEN - BARS_3M * M3;
const STEP = 10;
const MISMATCH = OPEN - 14 * M3 + M1;
const label = process.env.EVIDENCE_LABEL ?? "x";

function minute(t: number, mismatch: boolean) {
  const i = (t - FIRST) / M1;
  const base = 60_000 + Math.round(Math.sin(i / 8) * 5) * STEP;
  const cells = Array.from({ length: 6 }, (_, c) => {
    const buy = Number((1 + ((i * 7 + c * 3) % 23) * 0.37).toFixed(2));
    const sell = Number((1 + ((i * 5 + c * 11) % 19) * 0.41).toFixed(2));
    return [base + (c - 3) * STEP, buy, sell, 0, 0, 2, 1, 1];
  });
  const v = cells.reduce((s, c) => s + c[1] + c[2], 0);
  const d = cells.reduce((s, c) => s + c[1] - c[2], 0);
  const completeness = t + M1 > NOW ? "provisional" : mismatch && t === MISMATCH ? "partial" : "complete";
  return { t, o: base - 10, h: base + 20, l: base - 30, c: base + 10, v, d, n: 12, cells, completeness, updatedAt: t + M1 };
}

for (const scenario of ["acik-mum", "uyumsuz-dakika"] as const) {
  test(`${scenario}`, async ({ page }) => {
    const mismatch = scenario === "uyumsuz-dakika";
    await page.setViewportSize({ width: 1280, height: 560 });
    await page.clock.setFixedTime(new Date(NOW));
    const log: string[] = [];
    await page.route(/\/history(?:\?|$)/, async (route) => {
      const url = new URL(route.request().url());
      const p = url.searchParams;
      const from = Number(p.get("from"));
      const to = Number(p.get("to"));
      const interval = Number(p.get("interval"));
      const candlesOnly = p.get("includeFootprint") === "0";
      const repair = !candlesOnly && p.get("stream") !== "1";
      log.push(`${candlesOnly ? "candles" : repair ? "repair" : "cells"} ${interval / M1}m ${(to + 1 - from) / M3}x3m`);
      // Scene 1 shows the chart right after the load, before the 36 h repair answers.
      if (repair && !mismatch) return;
      let bars = [];
      for (let t = Math.max(FIRST, Math.ceil(from / M1) * M1); t <= Math.min(to, NOW); t += M1) bars.push(minute(t, mismatch && !candlesOnly));
      if (candlesOnly) bars = bars.map((b) => ({ ...b, cells: [] }));
      const partial = bars.some((b) => b.completeness !== "complete") ? "partial" : "complete";
      const mismatched = bars.filter((b) => b.completeness === "partial").length;
      const coveredThrough = Math.min(to, NOW - 2_000);
      const market = p.get("markets");
      await route.fulfill({ contentType: "application/json", body: JSON.stringify({
        ok: true,
        data: { bars },
        meta: {
          schemaVersion: 2,
          generatedAt: NOW,
          provenance: [{ source: "binance-klines", market, completeness: partial, from, to }],
          candleCoverage: {
            schemaVersion: 1, source: "binance-klines", instrument: market, ownership: "snapshot", status: "verified",
            requestedFrom: from, requestedTo: to, snapshotAt: NOW, closedThrough: Math.floor(NOW / interval) * interval - 1, reasonCode: null,
          },
          ...(mismatched ? { degraded: true } : {}),
          footprint: { allowed: true, available: true, priceStep: STEP, droppedBars: 0, ...(mismatched ? { mismatchedBars: mismatched } : {}) },
          ...(candlesOnly ? {} : { footprintCoverage: {
            schemaVersion: 1, source: "binance-usdm-aggTrade", instrument: market, authority: "mixed",
            status: coveredThrough === to ? "complete" : "pending", requestedFrom: from, requestedTo: to,
            coveredFrom: from, coveredThrough, durableThroughId: null, projectionThroughId: "100",
            authorityToken: "token", reasonCode: null,
          } }),
        },
      }) });
    });
    await openHarness(page, `?chart=BINANCE_FUTURES:btcusdt&timeframe=3m&priceStep=${STEP}&fit=22`);
    const hook = page.locator('[data-testid="chart-hook"]:not([data-ft-synthetic="1"])');
    await expect(hook).toHaveAttribute("data-history-loading", "false", { timeout: 30_000 });
    await page.waitForTimeout(5_000);
    const state = await page.evaluate(async () => {
      const harness = await import("/harness/chart.ts" as string);
      const series = harness.listChartRuntimes()[0].pipeline?.series;
      return series ? series.listReadonly().map((b: any) => `${new Date(b.startTime).toISOString().slice(11, 16)}:${b.cells.size}${b.completeness === "partial" ? "p" : ""}`) : null;
    });
    console.log(`EVIDENCE ${label} ${scenario} requests=${JSON.stringify(log)}`);
    console.log(`EVIDENCE ${label} ${scenario} bars=${JSON.stringify(state)}`);
    await page.screenshot({ path: `evidence/${scenario}-${label}.png` });
  });
}
