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
const INTERVAL_1H = 60 * 60_000;
const DAY_MS = 86_400_000;

function makeBrowserBars(
  count: number,
  intervalMs: number,
  opts: { missingIndex?: number; ohlcvOnly?: boolean } = {},
): WireBar[] {
  const start = Date.UTC(2026, 0, 12);
  return Array.from({ length: count }, (_, i) => {
    const t = start + i * intervalMs;
    const dayIdx = Math.floor((t - start) / DAY_MS);
    const base = 60_000 + dayIdx * 120 + (i % 6) * 20;
    const open = base;
    const close = base + (i % 2 === 0 ? 30 : -20);
    const low = Math.min(open, close) - 30;
    const high = Math.max(open, close) + 40;
    const missing = opts.ohlcvOnly || i === opts.missingIndex;
    const buyA = 12 + (i % 5) * 3;
    const sellA = 8 + (i % 4) * 2;
    const buyB = 9 + (i % 3) * 4;
    const sellB = 15 + (i % 6) * 3;
    const cells = missing
      ? []
      : [
          [Math.floor(low / 10) * 10, buyA, sellA, 0, 0, 10, 6, 4],
          [Math.floor(open / 10) * 10, buyB, sellB, 0, 0, 14, 5, 9],
          [Math.floor(high / 10) * 10, 6, 9, 0, 0, 5, 2, 3],
        ];
    return {
      t,
      o: open,
      h: high,
      l: low,
      c: close,
      v: buyA + sellA + buyB + sellB + 15,
      d: buyA + buyB + 6 - (sellA + sellB + 9),
      n: missing ? 0 : 29,
      cells,
      lb: 0,
      ls: 0,
      completeness: "complete",
      updatedAt: FROZEN_NOW,
    };
  });
}

test("CE#502 browser layout, price views, metrics, hatched missing-footprint, effective bracket, and perf (Profile OFF vs ON)", async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  await page.route("**/*", (route) => {
    const host = new URL(route.request().url()).hostname;
    return host === "127.0.0.1" || host === "localhost" ? route.continue() : route.abort();
  });

  const bars = makeBrowserBars(120, INTERVAL_30M, { missingIndex: 17 });
  const { historyRequests } = await installHistory(page, { bars });
  await openHarness(page, "?chart=BINANCE_FUTURES:btcusdt&timeframe=30m&type=tpo&priceStep=10");
  await expect(page.getByTestId("chart-hook")).toHaveAttribute("data-series-len", String(bars.length));
  await expect(page.getByTestId("chart-hook")).toHaveAttribute("data-history-loading", "false");

  const initialRequestCount = historyRequests.length;

  const result = await page.evaluate(async () => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const { FootprintRenderer } = await import("/src/core/render/footprintRenderer.ts");
    const { ChartChange } = await import("/src/core/render/scene/chartScene.ts");
    const { configurePerformanceTelemetry, resetPerformanceTelemetry, snapshotPerformanceTelemetry } = await import("/src/core/performanceTelemetry.ts");

    const runtime = getChartRuntime("harness-chart")!;
    const overlay = Reflect.get(runtime, "overlay") as import("../../src/core/render/overlay.js").Overlay;
    const renderer = Reflect.get(runtime, "renderer") as InstanceType<typeof FootprintRenderer>;
    const { view } = runtime;
    const { series } = runtime.pipeline;
    const annotationCanvas = document.querySelector<HTMLCanvasElement>('canvas[data-chart-surface="annotation"]')!;
    const ctx = annotationCanvas.getContext("2d")!;

    const nextFrames = async (count = 2) => {
      for (let i = 0; i < count; i++) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
    };

    // 1. Verify legacy default for existing panel without explicit tpoPriceView.
    const legacyPriceView = runtime.getTpoPriceView();
    const initialOfp = runtime.getTpoOrderFlowProfile();

    // 2. Hook FootprintRenderer candle draw methods across normal and pixel-bucket LODs.
    const proto = FootprintRenderer.prototype as unknown as Record<string, (...args: unknown[]) => void>;
    const methodNames = {
      full: "drawFullCandle",
      strip: "drawCandle",
      pixelBucket: "drawPixelBucketCandle",
    } as const;
    const originals = new Map<string, (...args: unknown[]) => void>();
    const counts = { full: 0, strip: 0, pixelBucket: 0 };
    for (const [k, name] of Object.entries(methodNames)) {
      const orig = proto[name];
      originals.set(name, orig);
      proto[name] = function (...args) {
        counts[k as keyof typeof counts]++;
        return orig.apply(this, args);
      };
    }

    const candleCheck: Record<string, Record<string, { full: number; strip: number; pixelBucket: number }>> = {};
    try {
      for (const pv of ["open-close", "session-candle", "chart-candles"] as const) {
        runtime.setTpoPriceView(pv);
        candleCheck[pv] = {};
        for (const width of [8, 0.5]) {
          counts.full = 0;
          counts.strip = 0;
          counts.pixelBucket = 0;
          view.colWidth = width;
          view.offsetX = view.area.width - series.length * width;
          runtime.session.invalidate();
          await nextFrames(3);
          candleCheck[pv][String(width)] = { ...counts };
        }
      }
    } finally {
      for (const [name, orig] of originals) proto[name] = orig;
    }

    // 3. Verify side-profile left / TPO right layout and non-zero canvas pixels on both halves.
    view.colWidth = 8;
    view.offsetX = view.area.width - series.length * 8;
    runtime.setTpoPriceView("open-close");
    runtime.setTpoOrderFlowProfile({ enabled: true, metric: "volume", side: "total", allowOhlcvEstimate: false });
    await nextFrames(3);

    const layoutMeta = overlay.getTpoRenderMeta()!;
    const firstSession = layoutMeta.sessions.find((s) => s.profileRect !== null && s.tpoRect.left >= view.area.left && s.tpoRect.right <= view.area.left + view.area.width) ?? layoutMeta.sessions[0];
    const hasPixelsInRect = (x0: number, x1: number) => {
      const lx = Math.max(0, Math.floor(x0));
      const rx = Math.min(annotationCanvas.width, Math.ceil(x1));
      if (rx <= lx) return false;
      const data = ctx.getImageData(lx, Math.floor(view.area.top), rx - lx, Math.floor(view.area.height)).data;
      for (let i = 3; i < data.length; i += 4) {
        if (data[i] > 0) return true;
      }
      return false;
    };
    const leftProfilePixels = firstSession.profileRect ? hasPixelsInRect(firstSession.profileRect.left, firstSession.profileRect.right) : false;
    const rightTpoPixels = hasPixelsInRect(firstSession.tpoRect.left, firstSession.tpoRect.right);

    // 4. Verify metrics keep TPO POC/VAH/VAL invariant and missing-footprint hatched slice renders.
    const tpoSummaryByMetric: Record<string, { poc: number | null; vah: number | null; val: number | null; totalCount: number }> = {};
    const ofpLabelsByMetric: Record<string, string> = {};
    let hatchedSliceCount = 0;
    let partialEstimatedBarCount = -1;
    for (const metric of ["volume", "delta", "trade-count", "average-trade-size"] as const) {
      runtime.setTpoOrderFlowProfile({ enabled: true, metric, side: "total", allowOhlcvEstimate: false });
      await nextFrames(2);
      const tpoGroups = overlay.tpoCache!.groups;
      tpoSummaryByMetric[metric] = {
        poc: tpoGroups[0].result.poc,
        vah: tpoGroups[0].result.vah,
        val: tpoGroups[0].result.val,
        totalCount: tpoGroups[0].result.totalCount,
      };
      const profs = overlay.getTpoOrderFlowProfiles();
      ofpLabelsByMetric[metric] = profs[0]?.label ?? "";
      if (metric === "delta") {
        partialEstimatedBarCount = profs[0]?.result.estimatedBarCount ?? -1;
        hatchedSliceCount = overlay.getTpoRenderMeta()?.sessions[0]?.hatchedSliceCount ?? 0;
      }
    }

    // 5. Perf measurement: Profile OFF vs Profile ON across 30 DataTail + 30 Viewport frames.
    configurePerformanceTelemetry({ enabled: true });
    const p50 = (xs: number[]) => {
      const s = xs.slice().sort((a, b) => a - b);
      return s[Math.floor(s.length / 2)] ?? 0;
    };
    const p95 = (xs: number[]) => {
      const s = xs.slice().sort((a, b) => a - b);
      return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] ?? 0;
    };
    const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);

    const measureScenario = (profileEnabled: boolean) => {
      runtime.setTpoPriceView(profileEnabled ? "open-close" : "chart-candles");
      runtime.setTpoOrderFlowProfile({ enabled: profileEnabled, metric: "volume", side: "total", allowOhlcvEstimate: false });
      const range = renderer.visibleRange(view, series.length);
      // Warmup frame + capture frame for closed-tpo.
      renderer.render(view, series);
      overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, range, ["tpo"], ChartChange.DataTail);
      overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, range, ["tpo"], ChartChange.DataTail);

      resetPerformanceTelemetry();
      const tailMs: number[] = [];
      const tailTime = series.at(series.length - 1)!.startTime + 5000;
      for (let i = 0; i < 30; i++) {
        series.addTrades([{
          time: tailTime + i * 100,
          price: 60_100,
          qty: 1.5,
          isBuy: i % 2 === 0,
          id: `perf-${profileEnabled ? "on" : "off"}-${i}`,
        }]);
        const t0 = performance.now();
        renderer.render(view, series);
        overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, range, ["tpo"], ChartChange.DataTail);
        tailMs.push(performance.now() - t0);
      }
      const tailSnap = snapshotPerformanceTelemetry();

      resetPerformanceTelemetry();
      const panMs: number[] = [];
      const baseOffsetX = view.offsetX;
      for (let i = 1; i <= 30; i++) {
        view.offsetX = baseOffsetX + i * 2;
        const panRange = renderer.visibleRange(view, series.length);
        const t0 = performance.now();
        renderer.render(view, series);
        overlay.renderAnnotations(view, series, { x: 0, y: 0, visible: false }, panRange, ["tpo"], ChartChange.Viewport);
        panMs.push(performance.now() - t0);
      }
      view.offsetX = baseOffsetX;
      const panSnap = snapshotPerformanceTelemetry();

      return {
        liveUpdate: {
          p50Ms: Number(p50(tailMs).toFixed(3)),
          p95Ms: Number(p95(tailMs).toFixed(3)),
          meanMs: Number(mean(tailMs).toFixed(3)),
          prepareCalls: tailSnap.counters["chart.tpo.orderflow.prepare.calls"] ?? 0,
          accumulateBars: tailSnap.counters["chart.tpo.orderflow.accumulate.bars"] ?? 0,
          cacheHits: tailSnap.counters["chart.tpo.orderflow.cache.hit"] ?? 0,
          tailIncremental: tailSnap.counters["chart.tpo.orderflow.cache.tailIncremental"] ?? 0,
          cacheMisses: tailSnap.counters["chart.tpo.orderflow.cache.miss"] ?? 0,
          closedTpoReuse: tailSnap.counters["chart.annotation.pass.closed-tpo.reuse"] ?? 0,
        },
        panZoom: {
          p50Ms: Number(p50(panMs).toFixed(3)),
          p95Ms: Number(p95(panMs).toFixed(3)),
          meanMs: Number(mean(panMs).toFixed(3)),
          prepareCalls: panSnap.counters["chart.tpo.orderflow.prepare.calls"] ?? 0,
          accumulateBars: panSnap.counters["chart.tpo.orderflow.accumulate.bars"] ?? 0,
          cacheHits: panSnap.counters["chart.tpo.orderflow.cache.hit"] ?? 0,
          tailIncremental: panSnap.counters["chart.tpo.orderflow.cache.tailIncremental"] ?? 0,
          cacheMisses: panSnap.counters["chart.tpo.orderflow.cache.miss"] ?? 0,
        },
      };
    };

    const perfOff = measureScenario(false);
    const perfOn = measureScenario(true);

    return {
      legacyPriceView,
      initialOfp,
      candleCheck,
      layout: {
        profileRect: firstSession.profileRect,
        tpoRect: firstSession.tpoRect,
        leftProfilePixels,
        rightTpoPixels,
      },
      tpoSummaryByMetric,
      ofpLabelsByMetric,
      hatchedSliceCount,
      partialEstimatedBarCount,
      perf: { off: perfOff, on: perfOn },
    };
  });

  // Verify zero extra network requests were triggered by TPO side profile / price views.
  expect(historyRequests.length).toBe(initialRequestCount);

  expect(result.legacyPriceView).toBe("chart-candles");
  expect(result.initialOfp.enabled).toBe(false);

  // Per-bar GPU candles suppressed in BOTH normal (8px) and pixel-bucket (0.5px) LOD for open-close & session-candle.
  for (const pv of ["open-close", "session-candle"] as const) {
    for (const w of ["8", "0.5"] as const) {
      expect(result.candleCheck[pv][w].full, `${pv} w=${w} full`).toBe(0);
      expect(result.candleCheck[pv][w].strip, `${pv} w=${w} strip`).toBe(0);
      expect(result.candleCheck[pv][w].pixelBucket, `${pv} w=${w} pixelBucket`).toBe(0);
    }
  }
  expect(result.candleCheck["chart-candles"]["8"].full).toBeGreaterThan(0);
  expect(result.candleCheck["chart-candles"]["0.5"].pixelBucket).toBeGreaterThan(0);

  // Side profile on left, TPO on right, both painted.
  expect(result.layout.profileRect).not.toBeNull();
  expect(result.layout.profileRect!.right).toBeLessThanOrEqual(result.layout.tpoRect.left);
  expect(result.layout.leftProfilePixels).toBe(true);
  expect(result.layout.rightTpoPixels).toBe(true);

  // TPO POC/VAH/VAL/count unchanged across metrics.
  const baseTpo = result.tpoSummaryByMetric["volume"];
  for (const metric of ["delta", "trade-count", "average-trade-size"] as const) {
    expect(result.tpoSummaryByMetric[metric]).toEqual(baseTpo);
  }
  expect(result.partialEstimatedBarCount).toBe(0);
  expect(result.hatchedSliceCount).toBeGreaterThanOrEqual(1);

  // Cache & incremental invariants.
  expect(result.perf.off.liveUpdate.prepareCalls).toBe(0);
  expect(result.perf.off.liveUpdate.accumulateBars).toBe(0);
  expect(result.perf.off.panZoom.prepareCalls).toBe(0);
  expect(result.perf.off.panZoom.accumulateBars).toBe(0);

  expect(result.perf.on.liveUpdate.tailIncremental).toBe(30);
  expect(result.perf.on.liveUpdate.accumulateBars).toBe(30);
  expect(result.perf.on.liveUpdate.cacheMisses).toBe(0);
  expect(result.perf.on.liveUpdate.closedTpoReuse).toBe(30);
  expect(result.perf.on.panZoom.cacheMisses).toBe(0);
  expect(result.perf.on.panZoom.accumulateBars).toBe(0);

  // Print structured CI perf measurement for PR evidence.
  const perfJson = JSON.stringify(result.perf);
  console.log(`CE502_PERF_JSON=${perfJson}`);
  testInfo.annotations.push({ type: "ce502-perf", description: perfJson });

  // Verify 1h chart with 30m TPO bracket shows effective bracket label with 0 extra requests.
  const bars1h = makeBrowserBars(48, INTERVAL_1H);
  await page.unroute(/\/history(?:\?|$)/);
  const { historyRequests: req1h } = await installHistory(page, { bars: bars1h });
  await openHarness(page, "?chart=BINANCE_FUTURES:btcusdt&timeframe=1h&type=tpo&priceStep=10");
  await expect(page.getByTestId("chart-hook")).toHaveAttribute("data-series-len", String(bars1h.length));
  await expect(page.getByTestId("chart-hook")).toHaveAttribute("data-history-loading", "false");
  const reqCountBefore1hTpo = req1h.length;

  const effectiveLabel = await page.evaluate(async () => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const runtime = getChartRuntime("harness-chart")!;
    const overlay = Reflect.get(runtime, "overlay") as import("../../src/core/render/overlay.js").Overlay;
    runtime.setTpoBracketSize("30m");
    runtime.setTpoOrderFlowProfile({ enabled: true, metric: "volume", side: "total", allowOhlcvEstimate: false });
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
    return overlay.getTpoRenderMeta()?.effectiveBracketLabel ?? null;
  });
  expect(effectiveLabel).toBe("30m -> 1h");
  expect(req1h.length).toBe(reqCountBefore1hTpo);
});
