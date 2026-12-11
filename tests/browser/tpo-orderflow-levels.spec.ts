import { expect, test } from "@playwright/test";
import { FROZEN_NOW, FUNCTIONAL_WEBGL_ARGS, installHistory, openHarness } from "./support/history.js";
import type { WireBar } from "../../harness/historySource.js";

test.use({
  viewport: { width: 1200, height: 640 },
  deviceScaleFactor: 1,
  launchOptions: {
    args: [...FUNCTIONAL_WEBGL_ARGS],
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
  },
});

const INTERVAL_30M = 30 * 60_000;
const DAY_MS = 86_400_000;

/** BTC-like 30m bars; bracket 17 of the first day has no footprint. */
function makeBtcBars(count: number): WireBar[] {
  const start = Date.UTC(2026, 0, 12);
  return Array.from({ length: count }, (_, i) => {
    const t = start + i * INTERVAL_30M;
    const dayIdx = Math.floor((t - start) / DAY_MS);
    const base = 60_000 + dayIdx * 120 + (i % 6) * 20;
    const open = base;
    const close = base + (i % 2 === 0 ? 30 : -20);
    const low = Math.min(open, close) - 30;
    const high = Math.max(open, close) + 40;
    const missing = i === 17;
    const buyA = 12 + (i % 5) * 3;
    const sellA = 8 + (i % 4) * 2;
    const buyB = 9 + (i % 3) * 4;
    const sellB = 15 + (i % 6) * 3;
    return {
      t,
      o: open,
      h: high,
      l: low,
      c: close,
      v: buyA + sellA + buyB + sellB + 15,
      d: buyA + buyB + 6 - (sellA + sellB + 9),
      n: missing ? 0 : 29,
      cells: missing
        ? []
        : [
            [Math.floor(low / 10) * 10, buyA, sellA, 0, 0, 10, 6, 4],
            [Math.floor(open / 10) * 10, buyB, sellB, 0, 0, 14, 5, 9],
            [Math.floor(high / 10) * 10, 6, 9, 0, 0, 5, 2, 3],
          ],
      lb: 0,
      ls: 0,
      completeness: "complete",
      updatedAt: FROZEN_NOW,
    };
  });
}

test("CE#571 OFP volume levels in every metric, beside TPO levels without overlap, in the runtime analysis snapshot", async ({ page }, testInfo) => {
  test.setTimeout(60_000);
  await page.route("**/*", (route) => {
    const host = new URL(route.request().url()).hostname;
    return host === "127.0.0.1" || host === "localhost" ? route.continue() : route.abort();
  });

  const bars = makeBtcBars(144);
  const { historyRequests } = await installHistory(page, { bars });
  await openHarness(page, "?chart=BINANCE_FUTURES:btcusdt&timeframe=30m&type=tpo&priceStep=10");
  await expect(page.getByTestId("chart-hook")).toHaveAttribute("data-series-len", String(bars.length));
  await expect(page.getByTestId("chart-hook")).toHaveAttribute("data-history-loading", "false");
  const requestsBefore = historyRequests.length;

  const result = await page.evaluate(async () => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const runtime = getChartRuntime("harness-chart")!;
    const overlay = Reflect.get(runtime, "overlay") as import("../../src/core/render/overlay.js").Overlay;
    const { view } = runtime;
    const { series } = runtime.pipeline;
    const nextFrames = async (count = 3) => {
      for (let i = 0; i < count; i++) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    };

    view.colWidth = 7;
    view.offsetX = view.area.width - series.length * 7;
    runtime.setTpoPriceView("open-close");
    const perMetric: Record<string, {
      sessions: Array<{ left: number; right: number; levels: Array<{ kind: string; label: string; labelX: number; labelMaxWidth: number; labelY: number; y: number; left: number; right: number }> }>;
      snapshot: Array<{ poc: number | null; orderFlowLevels?: { poc: number | null; vah: number | null; val: number | null; status: string } }>;
    }> = {};
    for (const metric of ["volume", "delta", "trade-count", "average-trade-size"] as const) {
      runtime.setTpoOrderFlowProfile({ enabled: true, metric, side: "total", allowOhlcvEstimate: false });
      runtime.session.invalidate();
      await nextFrames();
      const meta = overlay.getTpoRenderMeta()!;
      const inView = meta.sessions.filter((s) => s.left >= view.area.left && s.right <= view.area.left + view.area.width);
      perMetric[metric] = {
        sessions: inView.map((s) => ({
          left: s.left,
          right: s.right,
          levels: s.orderFlowLevels.map((l) => ({ kind: l.kind, label: l.label, labelX: l.labelX, labelMaxWidth: l.labelMaxWidth, labelY: l.labelY, y: l.y, left: l.left, right: l.right })),
        })),
        snapshot: (runtime.getAnalysisSnapshot({ now: Date.UTC(2026, 0, 20) }).tpoProfiles ?? []).map((p) => ({ poc: p.poc, orderFlowLevels: p.orderFlowLevels })),
      };
    }

    runtime.setTpoOrderFlowProfile({ levels: { vah: false } });
    runtime.session.invalidate();
    await nextFrames();
    const vahOff = overlay.getTpoRenderMeta()!.sessions.map((s) => s.orderFlowLevels.map((l) => l.kind));
    const settingsAfter = runtime.getTpoOrderFlowProfile();

    runtime.setTpoOrderFlowProfile({ metric: "delta", levels: { vah: true } });
    runtime.session.invalidate();
    await nextFrames();
    return { perMetric, vahOff, settingsAfter };
  });

  expect(historyRequests.length, "levels come from the loaded footprint, no extra request").toBe(requestsBefore);
  for (const [metric, data] of Object.entries(result.perMetric)) {
    expect(data.sessions.length, `${metric}: sessions on the left and right of the view`).toBeGreaterThanOrEqual(2);
    for (const session of [data.sessions[0], data.sessions[data.sessions.length - 1]]) {
      expect(session.levels.map((l) => l.kind).sort(), `${metric}: VPOC, VAH (V), VAL (V)`).toEqual(["poc", "vah", "val"]);
      const tpoLabelX = session.right + 1;
      for (const level of session.levels) {
        expect(level.labelX + level.labelMaxWidth, `${metric}/${level.kind}: label ends before the TPO label`).toBeLessThanOrEqual(tpoLabelX);
        expect(level.labelY).toBeLessThanOrEqual(level.y - 5);
        expect(level.right).toBeGreaterThan(level.left);
      }
    }
    expect(data.snapshot.length).toBeGreaterThanOrEqual(2);
    for (const profile of data.snapshot) {
      expect(profile.orderFlowLevels, `${metric}: analysis snapshot carries OFP levels`).toBeDefined();
      expect(profile.orderFlowLevels!.poc).not.toBeNull();
    }
    expect(data.snapshot[0].orderFlowLevels!.status, "first day has a bracket without footprint").toBe("missing");
    expect(data.snapshot.at(-1)!.orderFlowLevels!.status).toBe("complete");
    expect(data.sessions[0].levels.every((l) => /eksik|missing/.test(l.label))).toBe(true);
  }
  for (const kinds of result.vahOff) expect(kinds).not.toContain("vah");
  expect(result.settingsAfter.levels).toEqual({ poc: true, vah: false, val: true });

  const shot = await page.screenshot({ path: testInfo.outputPath("ce571-tpo-ofp-levels.png") });
  await testInfo.attach("ce571-tpo-ofp-levels", { body: shot, contentType: "image/png" });
});
