import { expect, test } from "@playwright/test";
import { buildBars, FROZEN_NOW, FUNCTIONAL_WEBGL_ARGS, openHarness } from "./support/history.js";

test.use({
  launchOptions: {
    args: [...FUNCTIONAL_WEBGL_ARGS],
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
  },
});

/**
 * Given a BTCUSDT perp chart with acknowledged books and the private GPU
 * density opt-in on,
 * When frames render with performance telemetry off and then on,
 * Then `chart.gpu.heatmap.render.ms` gets a sample for every frame rendered
 * with telemetry on, `chart.gpu.heatmap.prepare.ms` one for each frame that
 * really prepares (the first pan frame prepares the WebGL2 motion window,
 * later pan frames reuse it), none before, and the density was really GPU-owned.
 * The run path is held with its test seam for that part. Measurement starts once
 * the lazily loaded GPU renderer owns the density, and the quiet-chart live tick
 * is held while it runs (CE #570). On the linear-axis
 * data texture path (CE #542) the same frames record `render.ms` every frame
 * and no `prepare.ms` at all: pan reads no cells.
 */
type RuntimeProbe = {
  heatmapTexturePrototypeEnabled: boolean;
  heatmapGpuFrame: unknown;
  view: { offsetX: number; colWidth: number };
  invalidate(): void;
  orderbookHeatmap: {
    bars: Map<number, { t: number; cells: number[][] }>;
    chunks: Map<number, { status: string }>;
    inFlight: Set<AbortController>;
    setLiveTickHeldForTest(held: boolean): void;
  };
  pipeline: { series: { length: number; timeOfIndex(index: number): number } };
  heatmapGpuCoordinator: {
    setWebGl2TextureSceneDisabledForTest(disabled: boolean): void;
    getDiagnostics(): { webgl2Storage?: string };
  };
  session: { captureCompositePng(): Promise<{ blob: Blob }> };
};
const hookSelector = '[data-testid="chart-hook"]:not([data-ft-synthetic="1"])';
const METRICS = ["chart.gpu.heatmap.prepare.ms", "chart.gpu.heatmap.render.ms"];

test("GPU heatmap stage times reach performance telemetry only while it is on", async ({ page }) => {
  await page.setViewportSize({ width: 1800, height: 1000 });
  // Four unit trades per bar: open 250, low 50, high 350, close 260.
  const bars = buildBars(500).map((bar) => ({
    ...bar, o: 250, h: 350, l: 50, c: 260, v: 4, d: 0, n: 4,
    cells: [[50, 0, 1, 0, 0, 1, 0, 1], [250, 1, 1, 0, 0, 2, 1, 1], [350, 1, 0, 0, 0, 1, 1, 0]], lb: 0, ls: 0,
  }));
  await page.route(/\/history(?:\?.*)?$/, (route) => {
    const q = new URL(route.request().url()).searchParams;
    const from = Number(q.get("from")), to = Number(q.get("to"));
    const candleOnly = q.get("includeFootprint") === "0";
    const meta = candleOnly ? { schemaVersion: 1, generatedAt: FROZEN_NOW } : {
      schemaVersion: 1, generatedAt: FROZEN_NOW,
      footprint: { available: true, allowed: true, priceStep: 25 },
      footprintCoverage: { status: "complete", requestedFrom: from, requestedTo: to, coveredFrom: from, coveredThrough: to },
    };
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, data: { bars }, meta }) });
  });
  let acknowledgements = 0;
  // DIAGNOSTIC (temporary): when heatmap requests arrive, to line them up with the frames.
  const diagHeatmapRequests: Array<{ at: number; from: number; to: number }> = [];
  await page.route(/\/api\/orderbook\/heatmap(?:\?.*)?$/, async (route) => {
    const q = new URL(route.request().url()).searchParams;
    diagHeatmapRequests.push({ at: Date.now(), from: Number(q.get("from")), to: Number(q.get("to")) });
    const from = Number(q.get("from")), to = Number(q.get("to"));
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({
      ok: true, data: {
        schemaVersion: 1, generatedAt: FROZEN_NOW, base: "BTC", source: "single",
        resolution: "15m", bucketStep: 50, from, to,
        // 32 BTC at 125 and 64 BTC at 225 clear the 16 BTC threshold.
        bars: bars.filter((bar) => bar.t >= from && bar.t <= to).map((bar) => ({
          t: bar.t, cells: [[50, 0, 0], [100, 2000, 2000], [200, 7200, 7200]],
        })),
      },
    }) });
    acknowledgements++;
  });
  // DIAGNOSTIC (temporary): a slow GPU heatmap renderer module load (1.5 s) must not reach
  // the measured frames once the spec waits for the renderer.
  const diagRendererRequests: number[] = [];
  await page.route(/\/src\/features\/chart\/heatmap\/gpu\/heatmapGpuRenderer\.ts(?:\?.*)?$/, async (route) => {
    diagRendererRequests.push(Date.now());
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await route.continue();
  });
  await openHarness(page, "?chart=BINANCE_FUTURES:btcusdt&timeframe=15m&priceStep=50&priceStepResolved=0");
  const hook = page.locator(hookSelector);
  await expect(hook).toHaveCount(1);
  await expect(hook).toHaveAttribute("data-history-loading", "false");
  await expect(hook).toHaveAttribute("data-series-len", "500");
  const id = await hook.getAttribute("data-panel-id");
  if (!id) throw new Error("Fixture: missing actual panel id");

  await page.evaluate(async (id) => {
    const harness = await import("/harness/chart.ts");
    const { settings } = await import("/src/core/settings.ts");
    const r = harness.getChartRuntime(id) as unknown as RuntimeProbe;
    settings.grid = false;
    harness.updateOrderbookHeatmapSettings({ unit: "btc", bucketStep: 50, single: { usd: 0, btc: 16 } });
    harness.setOrderbookHeatmapModeFor("BINANCE_FUTURES:btcusdt", "single");
    r.invalidate();
  }, id);
  await expect.poll(() => acknowledgements).toBeGreaterThan(0);
  await expect.poll(() => page.evaluate(async (id) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const r = getChartRuntime(id) as unknown as RuntimeProbe;
    const s = r.pipeline.series, book = r.orderbookHeatmap;
    return book.bars.get(s.timeOfIndex(s.length - 1))?.cells.length === 3
      && book.inFlight.size === 0 && book.chunks.size > 0
      && [...book.chunks.values()].every((chunk) => chunk.status === "ready");
  }, id)).toBe(true);

  const result = await page.evaluate(async ({ id, metrics }) => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const telemetry = await import("/src/core/performanceTelemetry.ts");
    const r = getChartRuntime(id) as unknown as RuntimeProbe;
    const counts = () => Object.fromEntries(
      metrics.map((metric) => [metric, telemetry.snapshotPerformanceTelemetry().metrics[metric]?.count ?? 0]),
    );
    // DIAGNOSTIC (temporary): who asks for a frame the test did not request, and which
    // frame prepares.
    const diagSession = r.session as unknown as { invalidate(changes?: number): void };
    const diagOriginal = diagSession.invalidate.bind(diagSession);
    let diagOwn = false;
    let diagLabel = "setup";
    const diagForeign: Array<{ label: string; at: number; changes: number | undefined; stack: string }> = [];
    const diagFrames: Array<{ label: string; at0: number; at1: number; prepares: number; gpuOwned: boolean }> = [];
    const diagNow = () => performance.timeOrigin + performance.now();
    diagSession.invalidate = (changes?: number) => {
      if (!diagOwn) diagForeign.push({ label: diagLabel, at: diagNow(), changes, stack: String(new Error().stack).split("\n").slice(1, 10).join(" | ") });
      diagOriginal(changes);
    };
    let diagPhase = "";
    // Each capture renders one frame of all three surfaces.
    const frames = async (n: number, pan = false) => {
      for (let i = 0; i < n; i++) {
        diagLabel = `${diagPhase}#${i}`;
        const at0 = diagNow();
        const before = telemetry.snapshotPerformanceTelemetry().metrics["chart.gpu.heatmap.prepare.ms"]?.count ?? 0;
        if (pan) r.view.offsetX += Math.max(1, Math.ceil(r.view.colWidth) + 2);
        diagOwn = true;
        r.invalidate();
        diagOwn = false;
        await r.session.captureCompositePng();
        const after = telemetry.snapshotPerformanceTelemetry().metrics["chart.gpu.heatmap.prepare.ms"]?.count ?? 0;
        diagFrames.push({ label: diagLabel, at0, at1: diagNow(), prepares: after - before, gpuOwned: r.heatmapGpuFrame !== null });
        diagLabel = `${diagPhase}#${i}:after`;
      }
    };
    // Counts since `base`, so the second storage starts from zero.
    const since = (base: Record<string, number>) => {
      const now = counts();
      return Object.fromEntries(metrics.map((metric) => [metric, now[metric] - base[metric]]));
    };
    const run = async () => {
      telemetry.configurePerformanceTelemetry({ enabled: false });
      const base = counts();
      diagPhase = `${r.heatmapGpuCoordinator.getDiagnostics().webgl2Storage ?? "?"}:off`;
      await frames(2);
      const whileOff = since(base);
      telemetry.configurePerformanceTelemetry({ enabled: true });
      diagPhase = diagPhase.replace(":off", ":cached");
      await frames(3);
      const whileOnCached = since(base);
      diagPhase = diagPhase.replace(":cached", ":panned");
      await frames(3, true);
      const whileOnPanned = since(base);
      return {
        whileOff,
        whileOnCached,
        whileOnPanned,
        gpuOwned: r.heatmapGpuFrame !== null,
        storage: r.heatmapGpuCoordinator.getDiagnostics().webgl2Storage ?? null,
      };
    };
    const wasEnabled = telemetry.isPerformanceTelemetryEnabled();
    const liveTicksHeldBefore = telemetry.snapshotPerformanceTelemetry().counters["chart.cpu.heatmap.liveTick.heldForTest"] ?? 0;
    // The quiet-chart live tick redraws every few seconds; it must not add frames to the
    // measured ones (CE #570). Held ticks are counted and reported.
    r.orderbookHeatmap.setLiveTickHeldForTest(true);
    try {
      r.heatmapTexturePrototypeEnabled = true;
      // The run path: the storage of the log axis and of every texture fallback.
      r.heatmapGpuCoordinator.setWebGl2TextureSceneDisabledForTest(true);
      // CE #570: the opt-in loads the GPU heatmap renderer module lazily. Until it arrives
      // the density draws on the CPU, and its first GPU prepare would land in whichever
      // measured frame comes next. Measurement starts once the renderer owns the density.
      telemetry.configurePerformanceTelemetry({ enabled: false });
      const rendererDeadline = performance.now() + 10_000;
      while (r.heatmapGpuFrame === null) {
        if (performance.now() > rendererDeadline) throw new Error("the GPU heatmap renderer never took the density");
        r.invalidate();
        await r.session.captureCompositePng();
        if (r.heatmapGpuFrame === null) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const runPath = await run();
      r.heatmapGpuCoordinator.setWebGl2TextureSceneDisabledForTest(false);
      const texturePath = await run();
      const snapshot = telemetry.snapshotPerformanceTelemetry().metrics;
      const liveTicksHeld = (telemetry.snapshotPerformanceTelemetry().counters["chart.cpu.heatmap.liveTick.heldForTest"] ?? 0)
        - liveTicksHeldBefore;
      return {
        ...runPath,
        texturePath,
        liveTicksHeld,
        diag: { foreign: diagForeign, frames: diagFrames },
        snapshot: Object.fromEntries(metrics.map((metric) => [metric, snapshot[metric]])),
      };
    } finally {
      r.orderbookHeatmap.setLiveTickHeldForTest(false);
      r.heatmapGpuCoordinator.setWebGl2TextureSceneDisabledForTest(false);
      r.heatmapTexturePrototypeEnabled = false;
      telemetry.configurePerformanceTelemetry({ enabled: wasEnabled });
      diagSession.invalidate = diagOriginal;
    }
  }, { id, metrics: METRICS });

  console.log("heatmap-gpu-stage-telemetry " + JSON.stringify(result));
  console.log("heatmap-gpu-stage-telemetry-diag-requests " + JSON.stringify({ heatmap: diagHeatmapRequests, renderer: diagRendererRequests }));
  expect(result.gpuOwned, "the density must really be GPU-owned").toBe(true);
  expect(result.storage, "the first part runs on the run path").toBe("runs");
  for (const metric of METRICS) {
    expect(result.whileOff[metric], `${metric}: no sample while telemetry is off`).toBe(0);
  }
  expect(
    result.whileOnCached["chart.gpu.heatmap.prepare.ms"],
    "chart.gpu.heatmap.prepare.ms: cached unchanged frames skip CPU prepare",
  ).toBe(0);
  expect(
    result.whileOnCached["chart.gpu.heatmap.render.ms"],
    "chart.gpu.heatmap.render.ms: a sample for every unchanged frame rendered with telemetry on",
  ).toBeGreaterThanOrEqual(3);
  const pannedPrepares = result.whileOnPanned["chart.gpu.heatmap.prepare.ms"] - result.whileOnCached["chart.gpu.heatmap.prepare.ms"];
  expect(pannedPrepares, "chart.gpu.heatmap.prepare.ms: the panned frames prepare (motion window)").toBeGreaterThanOrEqual(1);
  expect(pannedPrepares, "chart.gpu.heatmap.prepare.ms: one sample per prepare, at most one per frame").toBeLessThanOrEqual(3);
  expect(
    result.whileOnPanned["chart.gpu.heatmap.render.ms"] - result.whileOnCached["chart.gpu.heatmap.render.ms"],
    "chart.gpu.heatmap.render.ms: a sample for every viewport-changed frame rendered with telemetry on",
  ).toBeGreaterThanOrEqual(3);
  for (const metric of METRICS) {
    expect(result.snapshot[metric].p95Ms, `${metric}: p95`).toBeGreaterThanOrEqual(0);
  }

  // CE #542: the data texture path.
  const tex = result.texturePath;
  expect(tex.gpuOwned, "texture path: the density must really be GPU-owned").toBe(true);
  expect(tex.storage, "texture path: the linear axis draws from the data texture").toBe("texture");
  for (const metric of METRICS) {
    expect(tex.whileOff[metric], `texture path: ${metric}: no sample while telemetry is off`).toBe(0);
  }
  expect(tex.whileOnCached["chart.gpu.heatmap.prepare.ms"], "texture path: unchanged frames read no cells").toBe(0);
  expect(
    tex.whileOnCached["chart.gpu.heatmap.render.ms"],
    "texture path: chart.gpu.heatmap.render.ms: a sample for every unchanged frame",
  ).toBeGreaterThanOrEqual(3);
  expect(
    tex.whileOnPanned["chart.gpu.heatmap.prepare.ms"],
    "texture path: pan frames read no cells (no prepare sample)",
  ).toBe(0);
  expect(
    tex.whileOnPanned["chart.gpu.heatmap.render.ms"] - tex.whileOnCached["chart.gpu.heatmap.render.ms"],
    "texture path: chart.gpu.heatmap.render.ms: a sample for every panned frame",
  ).toBeGreaterThanOrEqual(3);
});
