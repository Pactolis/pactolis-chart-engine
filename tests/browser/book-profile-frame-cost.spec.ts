import { expect, test } from "@playwright/test";
import type { ChartPanelState } from "../../src/core/chartPanelState.js";
import { buildBars, installHistory, openHarness, PRICE_STEP } from "./support/history.js";

// #537 measurement in a real browser. One chart, 300 visible bars, panned by whole bars while
// a fresh order book snapshot arrives four times a second, as the host's depth feed would send
// it. Frame time is the engine's own `chart.frame.render.ms`. "Önce" has the profile off (and
// snapshots still arriving), "sonra" has it on at each edge. The profile's own counters show
// how often grouping, layout and painting ran against the frames drawn. Absolute times depend
// on the runner, so they are logged and attached only. The test also checks the pixels: the
// strip changes only its own edge of the annotation canvas. #834 adds the two layers over the
// strip (added/reduced column, wall highlight) as conditions of their own, and times one rebuild
// of the strip (grouping, layout and painting for a new snapshot) with the layers off and on.
const BAR_COUNT = 600;
const VISIBLE_BARS = 300;
const PAN_FRAMES = 120;
const WARMUP_FRAMES = 8;
const SNAPSHOT_INTERVAL_MS = 250;

test.use({ viewport: { width: 1600, height: 900 } });

test("#537: order book profile frame cost with 4 Hz snapshots while panning", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await installHistory(page, { bars: buildBars(BAR_COUNT) });
  await openHarness(page, "?gpu=canvas2d");

  const report = await page.evaluate(async ({ barCount, visibleBars, panFrames, warmupFrames, snapshotIntervalMs, priceStep }) => {
    const bookProfile = await import("/src/features/orderbook/bookProfile.ts");
    const harness = await import("/harness/chart.ts");
    const { createHarnessServices } = await import("/harness/services.ts");
    const telemetry = await import("/src/core/performanceTelemetry.ts");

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
    const state = {
      type: "chart", market: "FIXTURE:sample", timeframe: "15m", scaleMode: "linear", chartType: "candlestick", candles: true,
    } as ChartPanelState;
    const handle = harness.mountChart(root, state, createHarnessServices(), "book-profile-bench", harness.createChartSurfaceModel());
    type Snapshot = { bids: Array<[number, number]>; asks: Array<[number, number]>; ts: number; unit: "base" | "usd"; flow: { bids: Array<[number, number, number]>; asks: Array<[number, number, number]> } };
    type Runtime = {
      pipeline: { series: { length: number; timeOfIndex(index: number): number; at(index: number): { close: number } | undefined } };
      view: { colWidth: number; pixelRatio: number | null; area: { left: number; top: number; width: number; height: number }; panX(dx: number): void };
      setVisibleTimeRange(range: { from: number; to: number }): void;
      invalidate(): void;
      setBookProfile(snapshot: Snapshot | null): void;
      setBookProfileSettings(settings: Record<string, unknown>): void;
      whenBookProfileReady(): Promise<void>;
    };
    let runtime: Runtime | undefined;
    await waitUntil(() => {
      runtime = harness.getChartRuntime("book-profile-bench") as unknown as Runtime | undefined;
      return !!runtime && runtime.pipeline.series.length >= barCount;
    }, "history");
    const chart = runtime!;
    const s = chart.pipeline.series;
    chart.setVisibleTimeRange({ from: s.timeOfIndex(s.length - visibleBars), to: s.timeOfIndex(s.length - 1) });
    telemetry.configurePerformanceTelemetry({ enabled: true });

    // 400 levels a side around the last close, sizes moving a little per snapshot, with one far
    // larger level a side and added/reduced amounts on every level.
    const mid = s.at(s.length - 1)!.close;
    let seq = 0;
    const makeSnapshot = (): Snapshot => {
      seq += 1;
      const bids: Array<[number, number]> = [];
      const asks: Array<[number, number]> = [];
      const flow: Snapshot["flow"] = { bids: [], asks: [] };
      for (let i = 0; i < 400; i++) {
        const wobble = 1 + 0.3 * Math.sin(seq * 0.7 + i * 0.13);
        const bid = mid - priceStep * (0.5 + i * 0.5);
        const ask = mid + priceStep * (0.5 + i * 0.5);
        const wall = i === 12 ? 12 : 1;
        bids.push([bid, (1 + (i % 17)) * wobble * wall]);
        asks.push([ask, (1 + (i % 13)) * wobble * wall]);
        flow.bids.push([bid, (i % 5) * wobble, (i % 7) * wobble]);
        flow.asks.push([ask, (i % 7) * wobble, (i % 4) * wobble]);
      }
      return { bids, asks, ts: Date.now(), unit: "base", flow };
    };

    const annotationCanvas = Array.from(root.querySelectorAll("canvas")).find((c) => (c as HTMLCanvasElement).dataset.chartSurface === "annotation") as HTMLCanvasElement | undefined;
    const area = chart.view.area;
    const dpr = chart.view.pixelRatio ?? window.devicePixelRatio ?? 1;
    const grab = () => {
      const ctx = annotationCanvas?.getContext("2d");
      return ctx ? ctx.getImageData(0, 0, annotationCanvas!.width, annotationCanvas!.height) : null;
    };
    // Pixels that differ between two captures inside a CSS-px x range of the plot, with the
    // device-px box they span (for the log when the check fails).
    const diffBox = (a: ImageData | null, b: ImageData | null, x0: number, x1: number) => {
      if (!a || !b) return { changed: -1, box: null as null | { x0: number; x1: number; y0: number; y1: number } };
      let changed = 0;
      let box: null | { x0: number; x1: number; y0: number; y1: number } = null;
      const px0 = Math.max(0, Math.floor(x0 * dpr));
      const px1 = Math.min(a.width, Math.ceil(x1 * dpr));
      const py0 = Math.max(0, Math.floor(area.top * dpr));
      const py1 = Math.min(a.height, Math.ceil((area.top + area.height) * dpr));
      for (let y = py0; y < py1; y++) {
        for (let x = px0; x < px1; x++) {
          const i = (y * a.width + x) * 4;
          if (a.data[i] !== b.data[i] || a.data[i + 1] !== b.data[i + 1] || a.data[i + 2] !== b.data[i + 2] || a.data[i + 3] !== b.data[i + 3]) {
            changed++;
            box = box ? { x0: Math.min(box.x0, x), x1: Math.max(box.x1, x), y0: Math.min(box.y0, y), y1: Math.max(box.y1, y) } : { x0: x, x1: x, y0: y, y1: y };
          }
        }
      }
      return { changed, box };
    };
    const changedPixels = (a: ImageData | null, b: ImageData | null, x0: number, x1: number) => diffBox(a, b, x0, x1).changed;

    // Redraws until two captures in a row are identical, so time-based settling left over from
    // the previous pan (or the lazy profile import) is not counted as a change made by the strip.
    const settle = async () => {
      let previous = grab();
      for (let i = 0; i < 180; i++) {
        chart.invalidate();
        await waitNextFrame();
        const next = grab();
        if (previous && next && previous.data.length === next.data.length && previous.data.every((v, j) => v === next.data[j])) return { frames: i + 1, settled: true, image: next };
        previous = next;
      }
      return { frames: 180, settled: false, image: previous };
    };

    const counterNames = ["group", "layout", "paint", "blit", "direct"].map((n) => `chart.bookProfile.${n}`);
    const readCounters = () => {
      const c = telemetry.snapshotPerformanceTelemetry().counters;
      return Object.fromEntries(counterNames.map((n) => [n.slice("chart.bookProfile.".length), c[n] ?? 0]));
    };

    const results: Array<Record<string, unknown>> = [];
    const pixels: Record<string, { ownEdge: number; flowColumn: number; otherEdge: number; otherBox: unknown; firstEnable: unknown }> = {};
    const settledFrames: Record<string, { off: number; on: number; settled: boolean }> = {};
    const conditions = [
      { label: "önce: profil kapalı", settings: { enabled: false } },
      { label: "sonra: price-axis (sağ)", settings: { enabled: true, position: "price-axis", width: 140, unit: "usd", labelTopN: 3 } },
      { label: "sonra: toolbar (sol)", settings: { enabled: true, position: "toolbar", width: 140, unit: "usd", labelTopN: 3 } },
      { label: "sonra: iki katman açık (sağ)", settings: { enabled: true, position: "price-axis", width: 140, unit: "usd", labelTopN: 3, showFlow: true, highlightWalls: true } },
      { label: "sonra: iki katman açık (sol)", settings: { enabled: true, position: "toolbar", width: 140, unit: "usd", labelTopN: 3, showFlow: true, highlightWalls: true } },
    ];
    for (const condition of conditions) {
      chart.setBookProfileSettings({ enabled: false, showFlow: false, highlightWalls: false });
      chart.setBookProfile(makeSnapshot());
      const firstOff = (await settle()).image;
      chart.setBookProfileSettings(condition.settings);
      // CE #574: the controller loads on first enable; this waits for it and its renderer.
      await chart.whenBookProfileReady();
      for (let i = 0; i < warmupFrames; i++) { chart.invalidate(); await waitNextFrame(); }
      if (condition.settings.enabled) {
        // Pixel check: the same frame with the strip on, then off again. Both captures come
        // after the strip has been drawn once. In CI the first enable coincided with the
        // annotation canvas changing raster path (the dashed last-price line's anti-aliasing
        // moved by about 2/255 in alpha, all across the plot, and stayed so with the strip off
        // again), which says nothing about where the strip draws. That change is logged as
        // `firstEnable`, not asserted.
        const onCapture = await settle();
        const on = onCapture.image;
        chart.setBookProfileSettings({ enabled: false });
        const offCapture = await settle();
        const off = offCapture.image;
        settledFrames[condition.label] = { off: offCapture.frames, on: onCapture.frames, settled: offCapture.settled && onCapture.settled };
        const right = [area.left + area.width - 140, area.left + area.width] as const;
        const left = [area.left, area.left + 140] as const;
        const own = condition.settings.position === "toolbar" ? left : right;
        const other = condition.settings.position === "toolbar" ? right : left;
        const otherDiff = diffBox(off, on, other[0], other[1]);
        pixels[condition.label] = {
          ownEdge: changedPixels(off, on, own[0], own[1]),
          // The added/reduced column takes the 44 px next to the strip's inner edge.
          flowColumn: condition.settings.position === "toolbar"
            ? changedPixels(off, on, own[1] + 1, own[1] + 44)
            : changedPixels(off, on, own[0] - 44, own[0] - 1),
          otherEdge: otherDiff.changed,
          otherBox: otherDiff.box,
          firstEnable: diffBox(firstOff, off, other[0], other[1]),
        };
        chart.setBookProfileSettings(condition.settings);
        for (let i = 0; i < warmupFrames; i++) { chart.invalidate(); await waitNextFrame(); }
      }

      const before = readCounters();
      let snapshots = 0;
      const timer = setInterval(() => { chart.setBookProfile(makeSnapshot()); snapshots += 1; }, snapshotIntervalMs);
      const colWidth = chart.view.colWidth;
      const frameMs: number[] = [];
      const startedAt = performance.now();
      for (let step = 0; step < panFrames; step++) {
        const t0 = telemetry.snapshotPerformanceTelemetry().metrics["chart.frame.render.ms"];
        chart.view.panX((Math.floor(step / 10) % 2 === 0 ? 1 : -1) * colWidth);
        chart.invalidate();
        await waitNextFrame();
        const t1 = telemetry.snapshotPerformanceTelemetry().metrics["chart.frame.render.ms"];
        const count = (t1?.count ?? 0) - (t0?.count ?? 0);
        if (count > 0) frameMs.push(((t1?.totalMs ?? 0) - (t0?.totalMs ?? 0)) / count);
      }
      clearInterval(timer);
      const after = readCounters();
      const delta = Object.fromEntries(Object.keys(after).map((k) => [k, (after as Record<string, number>)[k] - (before as Record<string, number>)[k]]));
      results.push({
        label: condition.label,
        visibleBars,
        seconds: Math.round((performance.now() - startedAt) / 100) / 10,
        snapshots,
        counters: delta,
        frame: summarize(frameMs),
      });
    }

    // One rebuild per new snapshot, apart from the rest of the frame: grouping, layout and
    // painting into the strip's raster, then one read-back so that the painting is included.
    const rebuildMs: Record<string, ReturnType<typeof summarize>> = {};
    const target = document.createElement("canvas");
    target.width = 1600;
    target.height = 900;
    const targetContext = target.getContext("2d", { willReadFrequently: true })!;
    for (const [label, layers] of [["katmanlar kapalı", {}], ["iki katman açık", { showFlow: true, highlightWalls: true }]] as const) {
      const renderer = new bookProfile.BookProfileRenderer();
      renderer.setSettings({ enabled: true, width: 140, ...layers });
      const times: number[] = [];
      for (let i = 0; i < 120; i++) {
        const snapshot = makeSnapshot();
        const start = performance.now();
        renderer.setSnapshot(snapshot);
        renderer.draw(targetContext, chart.view as never, priceStep);
        targetContext.getImageData(1500, 400, 1, 1);
        if (i >= 20) times.push(performance.now() - start);
      }
      renderer.dispose();
      rebuildMs[label] = summarize(times);
    }
    handle.dispose();
    return { results, pixels, settledFrames, rebuildMs };
  }, { barCount: BAR_COUNT, visibleBars: VISIBLE_BARS, panFrames: PAN_FRAMES, warmupFrames: WARMUP_FRAMES, snapshotIntervalMs: SNAPSHOT_INTERVAL_MS, priceStep: PRICE_STEP });

  console.log(`BOOK_PROFILE_FRAME_COST ${JSON.stringify(report)}`);
  type Row = { label: string; snapshots: number; seconds: number; counters: Record<string, number>; frame: { count: number; p50Ms: number; p95Ms: number; maxMs: number } };
  for (const row of report.results as Row[]) {
    testInfo.annotations.push({
      type: `frame-cost ${row.label}`,
      description: `p50 ${row.frame.p50Ms} ms, p95 ${row.frame.p95Ms} ms, max ${row.frame.maxMs} ms (${row.frame.count} kare, ${row.snapshots} snapshot / ${row.seconds} s); sayaçlar ${JSON.stringify(row.counters)}`,
    });
    expect(row.frame.count, `${row.label}: every pan frame is measured`).toBeGreaterThanOrEqual(PAN_FRAMES * 0.9);
    expect(row.snapshots, `${row.label}: snapshots kept arriving`).toBeGreaterThan(0);
    if (row.label.startsWith("önce")) {
      expect(row.counters.group + row.counters.layout + row.counters.paint, "nothing runs while the profile is off").toBe(0);
    } else {
      // Grouping runs once per snapshot (plus at most one for the first frame), never per frame.
      expect(row.counters.group).toBeLessThanOrEqual(row.snapshots + 1);
      expect(row.counters.group).toBeLessThan(row.frame.count);
      expect(row.counters.blit + row.counters.direct, "the strip is drawn on frames").toBeGreaterThan(0);
    }
  }
  for (const [label, row] of Object.entries(report.rebuildMs)) {
    testInfo.annotations.push({ type: `rebuild ${label}`, description: `yeni snapshot başına p50 ${row.p50Ms} ms, p95 ${row.p95Ms} ms (${row.count} ölçüm)` });
    expect(row.count).toBe(100);
  }
  for (const [label, frames] of Object.entries(report.settledFrames)) {
    expect(frames.settled, `${label}: the canvas stops changing before the pixel check`).toBe(true);
  }
  for (const [label, p] of Object.entries(report.pixels)) {
    testInfo.annotations.push({ type: `pixels ${label}`, description: `kendi kenarı ${p.ownEdge} piksel değişti, karşı kenar ${p.otherEdge}; karşı kenar kutusu ${JSON.stringify(p.otherBox)}; ilk açılıştan önceki kareye göre karşı kenar ${JSON.stringify(p.firstEnable)}` });
    expect(p.ownEdge, `${label}: the strip draws on its own edge`).toBeGreaterThan(0);
    expect(p.otherEdge, `${label}: the other edge is untouched`).toBe(0);
    if (label.includes("iki katman")) expect(p.flowColumn, `${label}: the column is drawn beside the strip`).toBeGreaterThan(0);
    else expect(p.flowColumn, `${label}: nothing is drawn beside the strip`).toBe(0);
  }
});
