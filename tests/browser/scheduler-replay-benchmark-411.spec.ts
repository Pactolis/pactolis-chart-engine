import { expect, test, type Page } from "@playwright/test";
import type { ChartPanelState } from "../../src/core/chartPanelState.js";
import { FUNCTIONAL_WEBGL_ARGS, openHarness } from "./support/history.js";

// #411 1/4/8-panel heatmap + footprint replay scheduler benchmark.
// Measures GlobalRenderScheduler vs legacy per-session RAF and pre-#418 unbudgeted-urgent
// behavior under sustained replay steps, resize bursts (urgent: true), and live pointer input.
const VIEWPORT = { width: 1280, height: 720 };

test.use({
  launchOptions: {
    args: [
      ...FUNCTIONAL_WEBGL_ARGS,
      "--enable-precise-memory-info",
      "--js-flags=--expose-gc",
    ],
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
  },
  viewport: VIEWPORT,
});

const MARKET = "BINANCE_FUTURES:btcusdt";
const TIMEFRAME = "15m";
const INTERVAL_MS = 15 * 60_000;
const BUCKET_STEP = 25;
const BARS_COUNT = 250;
const START_CURSOR = 200;
const REPLAY_STEPS = 20;
const LEVELS_PER_BAR = 40;
const BASE_PRICE = 50_000;
const FIXED_CEILING_BTC = 200;
const THRESHOLD_BTC = 10;

interface ReplayWireBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  d: number;
  n: number;
  cells: Array<[number, number, number, number, number, number, number, number]>;
  lb: number;
  ls: number;
  completeness: "complete";
  updatedAt: number;
}

interface HeatmapWireBar {
  t: number;
  cells: Array<[number, number, number]>;
}

function buildReplayHeatmapFootprintFixture(): {
  bars: ReplayWireBar[];
  heatmapBars: HeatmapWireBar[];
  firstTime: number;
  lastTime: number;
  seekTime: number;
  anchorNow: number;
} {
  const anchorNow = Date.now();
  const lastTime = Math.floor(anchorNow / INTERVAL_MS) * INTERVAL_MS;
  const firstTime = lastTime - (BARS_COUNT - 1) * INTERVAL_MS;
  const bars: ReplayWireBar[] = [];
  const heatmapBars: HeatmapWireBar[] = [];

  for (let barIndex = 0; barIndex < BARS_COUNT; barIndex++) {
    const t = firstTime + barIndex * INTERVAL_MS;
    const midIdx = Math.floor(LEVELS_PER_BAR / 2) + ((barIndex % 5) - 2);
    const openPrice = BASE_PRICE + (midIdx - 2) * BUCKET_STEP;
    const closePrice = BASE_PRICE + (midIdx + (barIndex % 2 === 0 ? 3 : -3)) * BUCKET_STEP;
    const lowPrice = Math.min(openPrice, closePrice) - 5 * BUCKET_STEP;
    const highPrice = Math.max(openPrice, closePrice) + 5 * BUCKET_STEP;

    const fpCells: ReplayWireBar["cells"] = [];
    let totalVol = 0;
    let totalDelta = 0;
    let totalCount = 0;
    for (let k = 0; k < 16; k++) {
      const priceBin = lowPrice + Math.round((k * (highPrice - lowPrice)) / 15 / BUCKET_STEP) * BUCKET_STEP;
      const buyVol = 2.5 + ((barIndex + k) % 7) * 0.6;
      const sellVol = 2.0 + ((barIndex * 3 + k) % 6) * 0.55;
      const liqBuy = k === 2 ? 0.4 : 0;
      const liqSell = k === 13 ? 0.35 : 0;
      const buyCount = 8 + ((barIndex + k) % 5);
      const sellCount = 7 + ((barIndex + k * 2) % 5);
      const count = buyCount + sellCount;
      fpCells.push([priceBin, buyVol, sellVol, liqBuy, liqSell, count, buyCount, sellCount]);
      totalVol += buyVol + sellVol;
      totalDelta += buyVol - sellVol;
      totalCount += count;
    }

    bars.push({
      t,
      o: openPrice,
      h: highPrice,
      l: lowPrice,
      c: closePrice,
      v: Math.round(totalVol * 100) / 100,
      d: Math.round(totalDelta * 100) / 100,
      n: totalCount,
      cells: fpCells,
      lb: 0.4,
      ls: 0.35,
      completeness: "complete",
      updatedAt: anchorNow,
    });

    const hmCells: HeatmapWireBar["cells"] = [];
    for (let level = 0; level < LEVELS_PER_BAR; level++) {
      const price = BASE_PRICE + level * BUCKET_STEP;
      const middle = price + BUCKET_STEP / 2;
      let btcValue: number;
      if (level % 10 === 0) btcValue = 5;
      else if (level % 10 === 1) btcValue = 10;
      else btcValue = 14 + ((barIndex * 7 + level * 11) % 146);
      const totalUsd = Math.round(btcValue * middle);
      const bidUsd = Math.floor(totalUsd / 2);
      hmCells.push([price, bidUsd, totalUsd - bidUsd]);
    }
    heatmapBars.push({ t, cells: hmCells });
  }

  return {
    bars,
    heatmapBars,
    firstTime,
    lastTime,
    seekTime: bars[START_CURSOR - 1].t + INTERVAL_MS,
    anchorNow,
  };
}

async function setupReplayAndHeatmapRoutes(
  page: Page,
  fixture: ReturnType<typeof buildReplayHeatmapFootprintFixture>,
): Promise<void> {
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return ["127.0.0.1", "localhost"].includes(url.hostname)
      ? route.continue()
      : route.abort("blockedbyclient");
  });

  await page.route(/\/history(?:\?.*)?$/, (route) => {
    const q = new URL(route.request().url()).searchParams;
    const from = Number(q.get("from"));
    const to = Number(q.get("to"));
    const candleOnly = q.get("includeFootprint") === "0";
    const matched = Number.isFinite(from) && Number.isFinite(to)
      ? fixture.bars.filter((bar) => bar.t >= from && bar.t <= to)
      : fixture.bars;
    const meta = candleOnly
      ? { schemaVersion: 1, generatedAt: Date.now() }
      : {
          schemaVersion: 1,
          generatedAt: Date.now(),
          footprint: { available: true, allowed: true, priceStep: BUCKET_STEP },
          footprintCoverage: {
            status: "complete",
            requestedFrom: Number.isFinite(from) ? from : fixture.firstTime,
            requestedTo: Number.isFinite(to) ? to : fixture.lastTime,
            coveredFrom: fixture.firstTime,
            coveredThrough: fixture.lastTime + INTERVAL_MS,
          },
        };
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ ok: true, data: { bars: matched }, meta }),
    });
  });

  await page.route(/\/api\/orderbook\/heatmap(?:\?.*)?$/, (route) => {
    const q = new URL(route.request().url()).searchParams;
    const from = Number(q.get("from"));
    const to = Number(q.get("to"));
    const served = Number.isFinite(from) && Number.isFinite(to)
      ? fixture.heatmapBars.filter((bar) => bar.t >= from && bar.t <= to)
      : fixture.heatmapBars;
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        data: {
          schemaVersion: 1,
          generatedAt: Date.now(),
          base: "BTC",
          source: q.get("source") ?? "single",
          resolution: q.get("resolution") ?? TIMEFRAME,
          bucketStep: Number(q.get("bucketStep") ?? BUCKET_STEP),
          from: Number.isFinite(from) ? from : fixture.firstTime,
          to: Number.isFinite(to) ? to : fixture.lastTime,
          bars: served,
        },
      }),
    });
  });
}

interface QuantileStats {
  count: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

interface BudgetEval {
  targetFrameMs: number;
  jsBudgetMs: number;
  jsOverBudgetCount: number;
  jsOverBudgetPct: number;
  jsOverTargetCount: number;
  jsOverTargetPct: number;
  wallFrameOverTargetCount: number;
  wallFrameOverTargetPct: number;
  missedRafIntervalsCount: number;
  missedRafIntervalsPct: number;
}

interface RegimeResult {
  regime: string;
  config: { enabled: boolean; frameBudgetMs: number; maxStalenessMs: number };
  callbackDurationMs: QuantileStats;
  queueWaitMs: QuantileStats;
  deferredAgeMs: QuantileStats;
  deferredCount: number;
  frameWorkMs: QuantileStats;
  rafJsWorkMs: QuantileStats;
  rafIntervalMs: QuantileStats;
  inputLatencyMs: QuantileStats;
  budget60Hz: BudgetEval;
  budget120Hz: BudgetEval;
  schedulerTelemetry: {
    frames: number;
    deferred: number;
    starvationBoost: number;
    urgentFlush: number;
    overbudgetFrames: number;
    schedulerFrameMs: { count: number; totalMs: number; p50Ms: number; p95Ms: number; p99Ms: number; maxMs: number } | null;
    chartFrameRenderMs: { count: number; totalMs: number; p50Ms: number; p95Ms: number; p99Ms: number; maxMs: number } | null;
  };
  heapDeltaBytes: number | null;
  longTasksCount: number;
  maxLongTaskMs: number;
  idleCheck: {
    idleRafCalls: number;
    idleSchedulerFramesDelta: number;
    idleRafFramesDelta: number;
    idleRafStacks: string[];
  };
  correctness: {
    allPanelsCompletedSteps: boolean;
    allPanelsRendered: boolean;
    panelRenderCounts: number[];
    heatmapVisibleCells: number;
    annotationHasPixels: boolean;
  };
}

interface ScenarioReport {
  charts: number;
  grid: string;
  viewportPerChart: string;
  regimes: RegimeResult[];
  baselineComparison: Array<Record<string, unknown>>;
}

const SCENARIOS = [
  { charts: 1, columns: 1, rows: 1 },
  { charts: 4, columns: 2, rows: 2 },
  { charts: 8, columns: 4, rows: 2 },
] as const;

const scenarioReports: ScenarioReport[] = [];

test.describe.serial("#411 1/4/8 panel heatmap+footprint scheduler replay benchmark", () => {
  test.afterAll(() => {
    if (scenarioReports.length === 0) return;
    console.log("SCHEDULER_REPLAY_BENCHMARK_411_SUMMARY", JSON.stringify(scenarioReports));
  });

  for (const scenario of SCENARIOS) {
    test(`${scenario.charts} panel(s) (${scenario.columns}x${scenario.rows}) heatmap+footprint replay baseline vs 60Hz/120Hz scheduler`, async ({ page }, testInfo) => {
      test.setTimeout(120_000);

      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));

      const fixture = buildReplayHeatmapFootprintFixture();
      await setupReplayAndHeatmapRoutes(page, fixture);
      await openHarness(page, "?fit=60");

      const report = await page.evaluate(
        async (cfg) => {
          const [harness, { createHarnessServices }, telemetry, schedulerMod, sessionMod] = await Promise.all([
            import("/harness/chart.ts"),
            import("/harness/services.ts"),
            import("/src/core/performanceTelemetry.ts"),
            import("/src/features/chart/globalRenderScheduler.ts"),
            import("/src/features/chart/ChartSession.ts"),
          ]);

          const cellWidth = Math.floor(cfg.viewport.width / cfg.columns);
          const cellHeight = Math.floor(cfg.viewport.height / cfg.rows);
          const origRaf = window.requestAnimationFrame.bind(window);
          const prevTelemetryEnabled = telemetry.isPerformanceTelemetryEnabled();
          const prevSchedulerCfg = schedulerMod.getGlobalRenderSchedulerConfig();

          const nextOrigFrames = async (count = 2) => {
            for (let i = 0; i < count; i++) {
              await new Promise<void>((resolve) => origRaf(() => resolve()));
            }
          };

          const waitUntil = async (pred: () => boolean, label: string, timeoutMs = 20_000) => {
            const deadline = performance.now() + timeoutMs;
            while (!pred()) {
              if (performance.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
              await new Promise((r) => setTimeout(r, 20));
            }
          };

          const summarize = (values: readonly number[]): QuantileStats => {
            const valid = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
            const n = valid.length;
            if (n === 0) return { count: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
            const r3 = (x: number) => Math.round(x * 1_000) / 1_000;
            const at = (q: number) => valid[Math.min(n - 1, Math.max(0, Math.ceil(q * n) - 1))];
            const total = valid.reduce((a, b) => a + b, 0);
            return {
              count: n,
              meanMs: r3(total / n),
              p50Ms: r3(at(0.5)),
              p95Ms: r3(at(0.95)),
              p99Ms: r3(at(0.99)),
              maxMs: r3(valid[n - 1]),
            };
          };

          const evalBudget = (
            rafJsWorkMs: readonly number[],
            frameWorkMs: readonly number[],
            rafIntervalMs: readonly number[],
            jsBudgetMs: number,
            targetFrameMs: number,
            missedIntervalThresholdMs: number,
          ): BudgetEval => {
            const r2 = (x: number) => Math.round(x * 100) / 100;
            const jn = rafJsWorkMs.length || 1;
            const fn = frameWorkMs.length || 1;
            const rn = rafIntervalMs.length || 1;
            const jsOver = rafJsWorkMs.filter((v) => v > jsBudgetMs).length;
            const jsOverTarget = rafJsWorkMs.filter((v) => v > targetFrameMs).length;
            const wallOver = frameWorkMs.filter((v) => v > targetFrameMs).length;
            const missed = rafIntervalMs.filter((v) => v > missedIntervalThresholdMs).length;
            return {
              targetFrameMs,
              jsBudgetMs,
              jsOverBudgetCount: jsOver,
              jsOverBudgetPct: rafJsWorkMs.length ? r2((jsOver * 100) / jn) : 0,
              jsOverTargetCount: jsOverTarget,
              jsOverTargetPct: rafJsWorkMs.length ? r2((jsOverTarget * 100) / jn) : 0,
              wallFrameOverTargetCount: frameWorkMs.length ? wallOver : 0,
              wallFrameOverTargetPct: frameWorkMs.length ? r2((wallOver * 100) / fn) : 0,
              missedRafIntervalsCount: missed,
              missedRafIntervalsPct: rafIntervalMs.length ? r2((missed * 100) / rn) : 0,
            };
          };

          type RuntimeProbe = ReturnType<typeof harness.getChartRuntime> & {
            view: { fitPriceRange(lo: number, hi: number, pad?: number): void };
            orderbookHeatmap: {
              bars: Map<number, unknown>;
              chunks: Map<number, { status: string }>;
              inFlight: Set<unknown>;
              prepareGpuCells(view: unknown, series: unknown, range: [number, number]): { main: unknown[] } | null;
            } | null;
          };

          const roots: HTMLDivElement[] = [];
          const handles: Array<{ dispose(): void }> = [];
          const panelIds: string[] = [];

          interface ActiveCollector {
            callbackDurationMs: number[];
            queueWaitMs: number[];
            deferredAgeMs: number[];
            frameWorkMs: number[];
            rafJsWorkMs: number[];
            rafIntervalMs: number[];
            inputLatencyMs: number[];
            longTasks: number[];
            panelRenderCounts: number[];
            pendingInputAt: number | null;
          }

          let activeRegime: ActiveCollector | null = null;
          let rawRafCalls = 0;
          let capturingIdleStacks = false;
          let idleRafStacks: string[] = [];
          let currentRafTurn = 0;
          let turnActive = false;
          let turnStartMs = 0;
          let turnJsWorkMs = 0;
          let turnHadBenchmarkCallback = false;

          const pendingMeta = new Map<object, { enqueuedAt: number; enqueuedTurn: number }>();
          const sessionToPanelIdx = new Map<object, number>();
          const sessionProto = sessionMod.ChartSession.prototype as unknown as {
            startRaf: (...args: unknown[]) => unknown;
            executeScheduledFrame: (...args: unknown[]) => unknown;
          };
          const origStartRaf = sessionProto.startRaf;
          const origExecuteScheduledFrame = sessionProto.executeScheduledFrame;
          const schedulerProto = schedulerMod.GlobalRenderScheduler.prototype;
          const origUnregister = schedulerProto.unregister;

          const endTurnMc = new MessageChannel();
          endTurnMc.port1.onmessage = () => {
            const now = performance.now();
            if (activeRegime !== null && turnActive && turnHadBenchmarkCallback && turnStartMs > 0) {
              activeRegime.frameWorkMs.push(Math.max(0, now - turnStartMs));
              activeRegime.rafJsWorkMs.push(turnJsWorkMs);
            }
            turnActive = false;
            turnStartMs = 0;
            turnJsWorkMs = 0;
            turnHadBenchmarkCallback = false;
          };

          let observer: PerformanceObserver | null = null;
          try {
            observer = new PerformanceObserver((list) => {
              if (activeRegime === null) return;
              for (const entry of list.getEntries()) {
                activeRegime.longTasks.push(entry.duration);
              }
            });
            observer.observe({ type: "longtask", buffered: false });
          } catch {
            observer = null;
          }

          try {
            document.body.replaceChildren();
            document.body.style.margin = "0";
            document.body.style.overflow = "hidden";
            const board = document.createElement("div");
            board.style.cssText = "position:fixed;inset:0;overflow:hidden;background:#121418;";
            document.body.appendChild(board);

            for (let i = 0; i < cfg.charts; i++) {
              const root = document.createElement("div");
              root.dataset.benchPanel = String(i);
              root.style.cssText = `position:fixed;left:${(i % cfg.columns) * cellWidth}px;top:${Math.floor(i / cfg.columns) * cellHeight}px;width:${cellWidth}px;height:${cellHeight}px;overflow:hidden;`;
              board.appendChild(root);
              roots.push(root);

              const panelId = `sched-411-${cfg.charts}-${i}`;
              panelIds.push(panelId);
              const services = createHarnessServices({ priceStep: cfg.bucketStep, priceStepResolved: true });
              const initialState: ChartPanelState = {
                type: "chart",
                market: cfg.market,
                timeframe: cfg.timeframe,
                scaleMode: "linear",
                chartType: "footprint",
                candles: true,
              };
              handles.push(harness.mountChart(root, initialState, services, panelId, harness.createChartSurfaceModel()));
            }

            await waitUntil(() => {
              return panelIds.every((id) => {
                const rt = harness.getChartRuntime(id) as RuntimeProbe | undefined;
                return Boolean(rt && rt.pipeline.series.length >= cfg.barsCount);
              });
            }, "history settlement");

            harness.updateOrderbookHeatmapSettings({
              mode: "single",
              unit: "btc",
              bucketStep: cfg.bucketStep,
              contrast: "medium",
              scaleMode: "auto",
              opacity: 0.85,
              fixedCeiling: { usd: 100_000_000, btc: cfg.fixedCeilingBtc },
              single: { usd: 1_000_000, btc: cfg.thresholdBtc },
              aggregated: { usd: 5_000_000, btc: cfg.thresholdBtc },
            });
            harness.setOrderbookHeatmapModeFor(cfg.market, "single");

            const runtimes = panelIds.map((id) => harness.getChartRuntime(id) as RuntimeProbe);
            // Isı haritası yalnız görünen aralığın parçalarını ister. Fikstür Date.now()'a
            // bağlı olduğu için 250 bar bazı saatlerde iki 15m parçasına bölünür; tüm barlar
            // görünür yapılmazsa eski parça hiç istenmez ve bekleme zaman aşımına düşer.
            runtimes.forEach((rt) => {
              const s = rt.pipeline.series;
              rt.setVisibleTimeRange({ from: s.timeOfIndex(0), to: s.timeOfIndex(s.length - 1) });
            });
            await waitUntil(() => runtimes.every((r) => {
              const hm = r.orderbookHeatmap;
              return Boolean(
                hm
                && hm.bars.size >= cfg.barsCount
                && hm.inFlight.size === 0
                && hm.chunks.size > 0
                && [...hm.chunks.values()].every((c) => c.status === "ready"),
              );
            }), "heatmap settlement");

            const topPrice = cfg.basePrice + (cfg.levelsPerBar - 1) * cfg.bucketStep;
            runtimes.forEach((rt, idx) => {
              sessionToPanelIdx.set(rt.session as unknown as object, idx);
              rt.session.setRenderPriority(idx === 0 ? "active" : "visible");
              const s = rt.pipeline.series;
              rt.setVisibleTimeRange({
                from: s.timeOfIndex(Math.max(0, cfg.startCursor - 60)),
                to: s.timeOfIndex(cfg.startCursor - 1),
              });
              rt.view.fitPriceRange(cfg.basePrice - 100, topPrice + 100, 0.05);
              rt.startReplay();
              rt.replaySeek(cfg.seekTime);
            });
            await nextOrigFrames(4);

            // Install instrumentation hooks cleanly before running regimes.
            window.requestAnimationFrame = ((callback: FrameRequestCallback): number => {
              rawRafCalls += 1;
              if (capturingIdleStacks && idleRafStacks.length < 4) {
                idleRafStacks.push(String(new Error("idle-raf").stack ?? "").split("\n").slice(1, 6).join(" | "));
              }
              return origRaf((ts: number) => {
                if (!turnActive) {
                  turnActive = true;
                  currentRafTurn += 1;
                  turnStartMs = performance.now();
                  turnJsWorkMs = 0;
                  turnHadBenchmarkCallback = false;
                  endTurnMc.port2.postMessage(undefined);
                }
                const started = performance.now();
                try {
                  callback(ts);
                } finally {
                  turnJsWorkMs += Math.max(0, performance.now() - started);
                  turnHadBenchmarkCallback = true;
                }
              });
            }) as typeof window.requestAnimationFrame;

            sessionProto.startRaf = function (...args: unknown[]) {
              if (activeRegime !== null && !pendingMeta.has(this as object)) {
                pendingMeta.set(this as object, {
                  enqueuedAt: performance.now(),
                  enqueuedTurn: currentRafTurn,
                });
              }
              return origStartRaf.apply(this, args);
            };

            sessionProto.executeScheduledFrame = function (...args: unknown[]) {
              const panelIdx = sessionToPanelIdx.get(this as object);
              const meta = pendingMeta.get(this as object);
              pendingMeta.delete(this as object);
              const cbStart = performance.now();
              if (activeRegime !== null && panelIdx !== undefined && meta) {
                const waitMs = Math.max(0, cbStart - meta.enqueuedAt);
                activeRegime.queueWaitMs.push(waitMs);
                const hops = Math.max(0, currentRafTurn - meta.enqueuedTurn);
                if (hops > 1) {
                  activeRegime.deferredAgeMs.push(waitMs);
                }
              }
              try {
                return origExecuteScheduledFrame.apply(this, args);
              } finally {
                if (activeRegime !== null && panelIdx !== undefined) {
                  const end = performance.now();
                  activeRegime.callbackDurationMs.push(Math.max(0, end - cbStart));
                  activeRegime.panelRenderCounts[panelIdx] += 1;
                  if (panelIdx === 0 && activeRegime.pendingInputAt !== null) {
                    activeRegime.inputLatencyMs.push(Math.max(0, end - activeRegime.pendingInputAt));
                    activeRegime.pendingInputAt = null;
                  }
                }
              }
            };

            schedulerProto.unregister = function (token: object) {
              pendingMeta.delete(token);
              return origUnregister.call(this, token);
            };

            const scheduler = schedulerMod.getGlobalRenderScheduler(window);
            const waitUntilSchedulerIdle = async () => {
              await waitUntil(
                () => pendingMeta.size === 0 && (!scheduler || (scheduler.getPendingCount() === 0 && !scheduler.isRafScheduled())),
                "scheduler idle",
                15_000,
              );
              await nextOrigFrames(3);
            };

            const regimesToRun: Array<{
              regime: string;
              config: { enabled: boolean; frameBudgetMs: number; maxStalenessMs: number };
            }> = [
              { regime: "baseline_legacy_raf", config: { enabled: false, frameBudgetMs: 10, maxStalenessMs: 100 } },
              ...(cfg.charts > 1
                ? [{ regime: "baseline_unbudgeted_urgent", config: { enabled: true, frameBudgetMs: 1_000_000, maxStalenessMs: 100 } }]
                : []),
              { regime: "budgeted_60hz", config: { enabled: true, frameBudgetMs: 10, maxStalenessMs: 100 } },
              { regime: "budgeted_120hz", config: { enabled: true, frameBudgetMs: 5, maxStalenessMs: 50 } },
            ];

            const results: RegimeResult[] = [];
            const perfWithMem = performance as Performance & { memory?: { usedJSHeapSize: number } };
            const maybeGc = (globalThis as { gc?: () => void }).gc;

            for (const entry of regimesToRun) {
              activeRegime = null;
              pendingMeta.clear();
              roots.forEach((root) => { root.style.width = `${cellWidth}px`; });
              runtimes.forEach((rt) => {
                rt.replaySeek(cfg.seekTime);
                const s = rt.pipeline.series;
                rt.setVisibleTimeRange({
                  from: s.timeOfIndex(Math.max(0, cfg.startCursor - 60)),
                  to: s.timeOfIndex(cfg.startCursor - 1),
                });
                rt.view.fitPriceRange(cfg.basePrice - 100, topPrice + 100, 0.05);
              });
              await waitUntilSchedulerIdle();

              schedulerMod.configureGlobalRenderScheduler(entry.config);
              telemetry.resetPerformanceTelemetry();
              telemetry.configurePerformanceTelemetry({ enabled: true });
              maybeGc?.();
              const heapBefore = perfWithMem.memory?.usedJSHeapSize ?? null;

              const collector: ActiveCollector = {
                callbackDurationMs: [],
                queueWaitMs: [],
                deferredAgeMs: [],
                frameWorkMs: [],
                rafJsWorkMs: [],
                rafIntervalMs: [],
                inputLatencyMs: [],
                longTasks: [],
                panelRenderCounts: new Array<number>(cfg.charts).fill(0),
                pendingInputAt: null,
              };
              activeRegime = collector;

              let samplingRaf = true;
              let lastSamplerTs: number | null = null;
              const samplerLoop = (ts: number) => {
                if (!samplingRaf) return;
                if (lastSamplerTs !== null) {
                  collector.rafIntervalMs.push(Math.max(0, ts - lastSamplerTs));
                }
                lastSamplerTs = ts;
                origRaf(samplerLoop);
              };
              origRaf(samplerLoop);

              const interactionCanvas0 = roots[0].querySelector<HTMLCanvasElement>('canvas[data-chart-surface="interaction"]');
              const resizeSteps = new Set([1, 5, 9, 13, 17, 19]);
              const shrinkSteps = new Set([1, 9, 17]);

              for (let step = 0; step < cfg.replaySteps; step++) {
                // Step visible panels first, then active panel 0 to test starvation/priority fairness.
                for (let p = 1; p < cfg.charts; p++) {
                  runtimes[p].replayStep();
                }
                runtimes[0].replayStep();

                if (resizeSteps.has(step)) {
                  const targetW = shrinkSteps.has(step) ? cellWidth - 2 : cellWidth;
                  if (cfg.charts === 1) {
                    roots[0].style.width = `${targetW}px`;
                  } else {
                    for (let p = 1; p < cfg.charts; p++) {
                      roots[p].style.width = `${targetW}px`;
                    }
                  }
                }

                if (step % 2 === 0 && interactionCanvas0) {
                  const rect = interactionCanvas0.getBoundingClientRect();
                  const clientX = Math.round(rect.left + rect.width * (0.25 + ((step / 2) % 6) * 0.08));
                  const clientY = Math.round(rect.top + rect.height * (0.3 + ((step / 2) % 5) * 0.08));
                  // Do not overwrite an unmeasured pending probe under 8-panel 5ms budget contention;
                  // wait briefly for panel 0 to render and record its input latency sample.
                  if (collector.pendingInputAt === null) {
                    collector.pendingInputAt = performance.now();
                    interactionCanvas0.dispatchEvent(new PointerEvent("pointermove", {
                      clientX,
                      clientY,
                      bubbles: true,
                      cancelable: true,
                      pointerId: 1,
                      pointerType: "mouse",
                    }));
                  }
                  const probeDeadline = performance.now() + 250;
                  while (collector.pendingInputAt !== null && performance.now() < probeDeadline) {
                    await new Promise((r) => setTimeout(r, 10));
                  }
                } else {
                  await new Promise((r) => setTimeout(r, 20));
                }
              }

              await waitUntilSchedulerIdle();
              samplingRaf = false;
              activeRegime = null;

              maybeGc?.();
              const heapAfter = perfWithMem.memory?.usedJSHeapSize ?? null;
              const snap = telemetry.snapshotPerformanceTelemetry();

              // Let 400ms heatmap motion/scale settle timers + hover debounce fire and drain before
              // measuring true quiescent zero-idle RAF behavior over 250ms. Multi-panel deferred renders
              // can re-arm one-shot settle timers later, so drain until quiescent (bounded <= 3 passes).
              interactionCanvas0?.dispatchEvent(new PointerEvent("pointerleave", { bubbles: true, cancelable: true }));
              for (let pass = 0; pass < 3; pass++) {
                const rafBeforeDrain = rawRafCalls;
                await new Promise((r) => setTimeout(r, 500));
                await waitUntilSchedulerIdle();
                if (rawRafCalls === rafBeforeDrain) break;
              }

              const preIdleSnap = telemetry.snapshotPerformanceTelemetry();
              const rawRafBeforeIdle = rawRafCalls;
              const schedFramesBeforeIdle = preIdleSnap.counters["chart.scheduler.frames"] ?? 0;
              const rafFramesBeforeIdle = preIdleSnap.counters["chart.raf.frames"] ?? 0;
              idleRafStacks = [];
              capturingIdleStacks = true;
              await new Promise((r) => setTimeout(r, 250));
              capturingIdleStacks = false;
              const afterIdleSnap = telemetry.snapshotPerformanceTelemetry();

              const annotation0 = roots[0].querySelector<HTMLCanvasElement>('canvas[data-chart-surface="annotation"]');
              const annCtx = annotation0?.getContext("2d");
              let annotationHasPixels = false;
              if (annotation0 && annCtx && annotation0.width > 0 && annotation0.height > 0) {
                const cols = 16;
                const rows = 16;
                for (let gx = 0; gx < cols && !annotationHasPixels; gx++) {
                  for (let gy = 0; gy < rows; gy++) {
                    const px = Math.min(annotation0.width - 1, Math.floor(((gx + 0.5) * annotation0.width) / cols));
                    const py = Math.min(annotation0.height - 1, Math.floor(((gy + 0.5) * annotation0.height) / rows));
                    const alpha = annCtx.getImageData(px, py, 1, 1).data[3];
                    if (alpha > 0) {
                      annotationHasPixels = true;
                      break;
                    }
                  }
                }
              }

              const series0 = runtimes[0].pipeline.series;
              const hm0 = runtimes[0].orderbookHeatmap;
              const visibleCells = hm0
                ? (hm0.prepareGpuCells(runtimes[0].view, series0, [0, series0.length - 1])?.main.length ?? 0)
                : 0;

              const schedFrame = snap.metrics["chart.scheduler.frame.ms"];
              const chartFrame = snap.metrics["chart.frame.render.ms"];

              results.push({
                regime: entry.regime,
                config: entry.config,
                callbackDurationMs: summarize(collector.callbackDurationMs),
                queueWaitMs: summarize(collector.queueWaitMs),
                deferredAgeMs: summarize(collector.deferredAgeMs),
                deferredCount: collector.deferredAgeMs.length,
                frameWorkMs: summarize(collector.frameWorkMs),
                rafJsWorkMs: summarize(collector.rafJsWorkMs),
                rafIntervalMs: summarize(collector.rafIntervalMs),
                inputLatencyMs: summarize(collector.inputLatencyMs),
                budget60Hz: evalBudget(collector.rafJsWorkMs, collector.frameWorkMs, collector.rafIntervalMs, 10, 16.67, 25),
                budget120Hz: evalBudget(collector.rafJsWorkMs, collector.frameWorkMs, collector.rafIntervalMs, 5, 8.33, 12.5),
                schedulerTelemetry: {
                  frames: snap.counters["chart.scheduler.frames"] ?? 0,
                  deferred: snap.counters["chart.scheduler.deferred"] ?? 0,
                  starvationBoost: snap.counters["chart.scheduler.starvationBoost"] ?? 0,
                  urgentFlush: snap.counters["chart.scheduler.urgentFlush"] ?? 0,
                  overbudgetFrames: snap.counters["chart.scheduler.overbudgetFrames"] ?? 0,
                  schedulerFrameMs: schedFrame
                    ? {
                        count: schedFrame.count,
                        totalMs: Math.round(schedFrame.totalMs * 1_000) / 1_000,
                        p50Ms: Math.round(schedFrame.p50Ms * 1_000) / 1_000,
                        p95Ms: Math.round(schedFrame.p95Ms * 1_000) / 1_000,
                        p99Ms: Math.round(schedFrame.p99Ms * 1_000) / 1_000,
                        maxMs: Math.round(schedFrame.maxMs * 1_000) / 1_000,
                      }
                    : null,
                  chartFrameRenderMs: chartFrame
                    ? {
                        count: chartFrame.count,
                        totalMs: Math.round(chartFrame.totalMs * 1_000) / 1_000,
                        p50Ms: Math.round(chartFrame.p50Ms * 1_000) / 1_000,
                        p95Ms: Math.round(chartFrame.p95Ms * 1_000) / 1_000,
                        p99Ms: Math.round(chartFrame.p99Ms * 1_000) / 1_000,
                        maxMs: Math.round(chartFrame.maxMs * 1_000) / 1_000,
                      }
                    : null,
                },
                heapDeltaBytes: heapBefore !== null && heapAfter !== null ? heapAfter - heapBefore : null,
                longTasksCount: collector.longTasks.length,
                maxLongTaskMs: collector.longTasks.length ? Math.round(Math.max(...collector.longTasks) * 1_000) / 1_000 : 0,
                idleCheck: {
                  idleRafCalls: rawRafCalls - rawRafBeforeIdle,
                  idleSchedulerFramesDelta: (afterIdleSnap.counters["chart.scheduler.frames"] ?? 0) - schedFramesBeforeIdle,
                  idleRafFramesDelta: (afterIdleSnap.counters["chart.raf.frames"] ?? 0) - rafFramesBeforeIdle,
                  idleRafStacks,
                },
                correctness: {
                  allPanelsCompletedSteps: runtimes.every((r) => r.pipeline.series.length === cfg.startCursor + cfg.replaySteps),
                  allPanelsRendered: collector.panelRenderCounts.every((c) => c > 0),
                  panelRenderCounts: collector.panelRenderCounts,
                  heatmapVisibleCells: visibleCells,
                  annotationHasPixels,
                },
              });
            }

            const byName = new Map(results.map((r) => [r.regime, r]));
            const comparePair = (candName: string, baseName: string) => {
              const cand = byName.get(candName);
              const base = byName.get(baseName);
              if (!cand || !base) return null;
              const r3 = (x: number) => Math.round(x * 1_000) / 1_000;
              return {
                candidate: candName,
                baseline: baseName,
                jsFrameP95DeltaMs: r3(cand.rafJsWorkMs.p95Ms - base.rafJsWorkMs.p95Ms),
                jsFrameP99DeltaMs: r3(cand.rafJsWorkMs.p99Ms - base.rafJsWorkMs.p99Ms),
                frameP95DeltaMs: r3(cand.frameWorkMs.p95Ms - base.frameWorkMs.p95Ms),
                frameP99DeltaMs: r3(cand.frameWorkMs.p99Ms - base.frameWorkMs.p99Ms),
                frameMaxDeltaMs: r3(cand.frameWorkMs.maxMs - base.frameWorkMs.maxMs),
                callbackP95DeltaMs: r3(cand.callbackDurationMs.p95Ms - base.callbackDurationMs.p95Ms),
                inputLatencyP95DeltaMs: r3(cand.inputLatencyMs.p95Ms - base.inputLatencyMs.p95Ms),
              };
            };

            const baselineComparison = [
              comparePair("budgeted_60hz", "baseline_legacy_raf"),
              comparePair("budgeted_60hz", "baseline_unbudgeted_urgent"),
              comparePair("budgeted_120hz", "baseline_legacy_raf"),
              comparePair("budgeted_120hz", "baseline_unbudgeted_urgent"),
            ].filter((x): x is NonNullable<typeof x> => x !== null);

            return {
              charts: cfg.charts,
              grid: `${cfg.columns}x${cfg.rows}`,
              viewportPerChart: `${cellWidth}x${cellHeight}`,
              regimes: results,
              baselineComparison,
            };
          } finally {
            activeRegime = null;
            observer?.disconnect();
            endTurnMc.port1.close();
            endTurnMc.port2.close();
            window.requestAnimationFrame = origRaf;
            sessionProto.startRaf = origStartRaf;
            sessionProto.executeScheduledFrame = origExecuteScheduledFrame;
            schedulerProto.unregister = origUnregister;
            for (const h of handles) h.dispose();
            schedulerMod.configureGlobalRenderScheduler(prevSchedulerCfg);
            telemetry.configurePerformanceTelemetry({ enabled: prevTelemetryEnabled });
          }
        },
        {
          charts: scenario.charts,
          columns: scenario.columns,
          rows: scenario.rows,
          market: MARKET,
          timeframe: TIMEFRAME,
          bucketStep: BUCKET_STEP,
          barsCount: BARS_COUNT,
          startCursor: START_CURSOR,
          replaySteps: REPLAY_STEPS,
          levelsPerBar: LEVELS_PER_BAR,
          basePrice: BASE_PRICE,
          fixedCeilingBtc: FIXED_CEILING_BTC,
          thresholdBtc: THRESHOLD_BTC,
          seekTime: fixture.seekTime,
          viewport: VIEWPORT,
        },
      );

      scenarioReports.push(report);
      console.log(`SCHEDULER_REPLAY_BENCHMARK_411_${report.charts}`, JSON.stringify(report));
      await testInfo.attach(`scheduler-replay-benchmark-411-${report.charts}.json`, {
        body: JSON.stringify(report, null, 2),
        contentType: "application/json",
      });

      expect(pageErrors).toEqual([]);
      for (const r of report.regimes) {
        expect(r.correctness.allPanelsCompletedSteps, `${r.regime} steps`).toBe(true);
        expect(r.correctness.allPanelsRendered, `${r.regime} rendered`).toBe(true);
        expect(r.correctness.heatmapVisibleCells, `${r.regime} heatmap cells`).toBeGreaterThan(0);
        expect(r.correctness.annotationHasPixels, `${r.regime} annotation pixels`).toBe(true);
        expect(r.inputLatencyMs.count, `${r.regime} input samples`).toBeGreaterThanOrEqual(5);
        expect(r.idleCheck.idleRafCalls, `${r.regime} zero-idle RAF: stacks=${JSON.stringify(r.idleCheck.idleRafStacks)}`).toBe(0);
        expect(r.idleCheck.idleSchedulerFramesDelta, `${r.regime} zero-idle scheduler`).toBe(0);
        expect(r.idleCheck.idleRafFramesDelta, `${r.regime} zero-idle raf frames`).toBe(0);
      }

      const r60 = report.regimes.find((r) => r.regime === "budgeted_60hz");
      const r120 = report.regimes.find((r) => r.regime === "budgeted_120hz");
      expect(r60).toBeTruthy();
      expect(r120).toBeTruthy();
      expect(r60!.schedulerTelemetry.frames).toBeGreaterThan(0);
      expect(r60!.schedulerTelemetry.urgentFlush).toBeGreaterThan(0);
      expect(r120!.schedulerTelemetry.frames).toBeGreaterThan(0);
      expect(r120!.schedulerTelemetry.urgentFlush).toBeGreaterThan(0);
      if (scenario.charts === 8) {
        expect(r120!.schedulerTelemetry.deferred + r120!.schedulerTelemetry.overbudgetFrames).toBeGreaterThan(0);
      }
    });
  }

  test("heavy single-callback overbudget telemetry & scheduler allocation comparison vs baseline", async ({ page }, testInfo) => {
    test.setTimeout(60_000);
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      return ["127.0.0.1", "localhost"].includes(url.hostname)
        ? route.continue()
        : route.abort("blockedbyclient");
    });
    await openHarness(page);

    const microReport = await page.evaluate(async () => {
      const [telemetry, schedulerMod] = await Promise.all([
        import("/src/core/performanceTelemetry.ts"),
        import("/src/features/chart/globalRenderScheduler.ts"),
      ]);

      const prevTelemetryEnabled = telemetry.isPerformanceTelemetryEnabled();
      const prevSchedulerCfg = schedulerMod.getGlobalRenderSchedulerConfig();

      try {
        // Part 1: Single heavy callback exceeding frameBudgetMs shows up in telemetry with zero idle RAF.
        schedulerMod.configureGlobalRenderScheduler({ enabled: true, frameBudgetMs: 5, maxStalenessMs: 50 });
        telemetry.resetPerformanceTelemetry();
        telemetry.configurePerformanceTelemetry({ enabled: true });

        const realScheduler = schedulerMod.getGlobalRenderScheduler(window)!;
        const heavyToken = { id: "heavy-single-callback" };
        await new Promise<void>((resolve) => {
          realScheduler.schedule(heavyToken, () => {
            const start = performance.now();
            while (performance.now() - start < 11) {
              // Intentional busy loop to exceed 5ms budget in 1 callback.
            }
            resolve();
          }, { priority: "active", urgent: true });
        });
        await new Promise((r) => setTimeout(r, 30));

        const afterHeavySnap = telemetry.snapshotPerformanceTelemetry();
        const heavyFramesBeforeIdle = afterHeavySnap.counters["chart.scheduler.frames"] ?? 0;
        await new Promise((r) => setTimeout(r, 150));
        const afterIdleSnap = telemetry.snapshotPerformanceTelemetry();
        const heavyIdleFramesDelta = (afterIdleSnap.counters["chart.scheduler.frames"] ?? 0) - heavyFramesBeforeIdle;

        const heavyCallbackCheck = {
          overbudgetFrames: afterHeavySnap.counters["chart.scheduler.overbudgetFrames"] ?? 0,
          schedulerFrameMsMax: Math.round((afterHeavySnap.metrics["chart.scheduler.frame.ms"]?.maxMs ?? 0) * 1_000) / 1_000,
          rafScheduledAfterDrain: realScheduler.isRafScheduled(),
          idleFramesDelta: heavyIdleFramesDelta,
        };

        // Part 2: Allocation comparison across 2,000 flush frames x 8 tokens
        // (pre-#418 per-frame spread array allocation vs current queue reuse).
        telemetry.configurePerformanceTelemetry({ enabled: false });
        const FRAMES = 2_000;
        const TOKENS = 8;
        const perfWithMem = performance as Performance & { memory?: { usedJSHeapSize: number } };
        const maybeGc = (globalThis as { gc?: () => void }).gc;

        const baselineTokens = Array.from({ length: TOKENS }, (_, idx) => ({
          id: `b-${idx}`,
          priority: idx === 1 ? "active" : idx === 7 ? "hidden" : "visible",
          urgent: idx === 0,
        }));
        const baselinePending = new Map<object, { token: object; priority: string; urgent: boolean; enqueuedAt: number; callback: () => void }>();

        let baselineExecuted = 0;
        const baselineStep = (frameIdx: number) => {
          const frameStart = frameIdx * 16;
          const starved: Array<{ token: object; callback: () => void }> = [];
          const urgent: Array<{ token: object; callback: () => void }> = [];
          const active: Array<{ token: object; callback: () => void }> = [];
          const visible: Array<{ token: object; callback: () => void }> = [];
          const hidden: Array<{ token: object; callback: () => void }> = [];
          for (const entry of baselinePending.values()) {
            if (entry.priority !== "active" && frameStart - entry.enqueuedAt >= 100) starved.push(entry);
            else if (entry.urgent) urgent.push(entry);
            else if (entry.priority === "active") active.push(entry);
            else if (entry.priority === "visible") visible.push(entry);
            else hidden.push(entry);
          }
          const ordered = [...starved, ...urgent, ...active, ...visible, ...hidden];
          for (const entry of ordered) {
            baselinePending.delete(entry.token);
            entry.callback();
          }
        };

        maybeGc?.();
        const baselineHeapBefore = perfWithMem.memory?.usedJSHeapSize ?? null;
        const baselineStart = performance.now();
        for (let f = 0; f < FRAMES; f++) {
          for (const t of baselineTokens) {
            baselinePending.set(t, {
              token: t,
              priority: t.priority,
              urgent: t.urgent,
              enqueuedAt: f * 16,
              callback: () => { baselineExecuted += 1; },
            });
          }
          baselineStep(f);
        }
        const baselineElapsedMs = Math.round((performance.now() - baselineStart) * 1_000) / 1_000;
        const baselineHeapAfter = perfWithMem.memory?.usedJSHeapSize ?? null;
        const baselineHeapDeltaBytes = baselineHeapBefore !== null && baselineHeapAfter !== null
          ? Math.max(0, baselineHeapAfter - baselineHeapBefore)
          : null;

        let queuedRaf: ((ts: number) => void) | null = null;
        const fakeWin = {
          requestAnimationFrame(cb: (ts: number) => void) {
            queuedRaf = cb;
            return 1;
          },
          cancelAnimationFrame() {
            queuedRaf = null;
          },
        };
        let fakeNow = 0;
        schedulerMod.configureGlobalRenderScheduler({ enabled: true, frameBudgetMs: 1_000, maxStalenessMs: 100 });
        const fakeScheduler = new schedulerMod.GlobalRenderScheduler(fakeWin, () => fakeNow);
        const currentTokens = Array.from({ length: TOKENS }, (_, idx) => ({
          id: `c-${idx}`,
          priority: (idx === 1 ? "active" : idx === 7 ? "hidden" : "visible") as "active" | "visible" | "hidden",
          urgent: idx === 0,
        }));
        let currentExecuted = 0;
        const noopCb = () => { currentExecuted += 1; };

        maybeGc?.();
        const currentHeapBefore = perfWithMem.memory?.usedJSHeapSize ?? null;
        const currentStart = performance.now();
        for (let f = 0; f < FRAMES; f++) {
          fakeNow = f * 16;
          for (const t of currentTokens) {
            fakeScheduler.schedule(t, noopCb, { priority: t.priority, urgent: t.urgent });
          }
          const cb = queuedRaf;
          queuedRaf = null;
          cb?.(fakeNow);
        }
        const currentElapsedMs = Math.round((performance.now() - currentStart) * 1_000) / 1_000;
        const currentHeapAfter = perfWithMem.memory?.usedJSHeapSize ?? null;
        const currentHeapDeltaBytes = currentHeapBefore !== null && currentHeapAfter !== null
          ? Math.max(0, currentHeapAfter - currentHeapBefore)
          : null;

        return {
          heavyCallbackCheck,
          allocationComparison: {
            frames: FRAMES,
            tokensPerFrame: TOKENS,
            baselineExecuted,
            currentExecuted,
            baselineElapsedMs,
            currentElapsedMs,
            baselineHeapDeltaBytes,
            baselineBytesPerFrame: baselineHeapDeltaBytes !== null ? Math.round((baselineHeapDeltaBytes / FRAMES) * 100) / 100 : null,
            currentHeapDeltaBytes,
            currentBytesPerFrame: currentHeapDeltaBytes !== null ? Math.round((currentHeapDeltaBytes / FRAMES) * 100) / 100 : null,
          },
        };
      } finally {
        schedulerMod.configureGlobalRenderScheduler(prevSchedulerCfg);
        telemetry.configurePerformanceTelemetry({ enabled: prevTelemetryEnabled });
      }
    });

    console.log("SCHEDULER_REPLAY_BENCHMARK_411_MICRO", JSON.stringify(microReport));
    await testInfo.attach("scheduler-replay-benchmark-411-micro.json", {
      body: JSON.stringify(microReport, null, 2),
      contentType: "application/json",
    });

    expect(microReport.heavyCallbackCheck.overbudgetFrames).toBeGreaterThanOrEqual(1);
    expect(microReport.heavyCallbackCheck.schedulerFrameMsMax).toBeGreaterThan(5);
    expect(microReport.heavyCallbackCheck.rafScheduledAfterDrain).toBe(false);
    expect(microReport.heavyCallbackCheck.idleFramesDelta).toBe(0);
    expect(microReport.allocationComparison.baselineExecuted).toBe(16_000);
    expect(microReport.allocationComparison.currentExecuted).toBe(16_000);
  });
});
