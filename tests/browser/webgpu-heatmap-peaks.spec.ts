import { chromium, expect, test, type Browser } from "@playwright/test";
import type { FootprintSeries } from "../../src/core/model/footprint.js";
import { webGpuFlushLaunchArgs } from "../../harness/webgpuNativeBenchmark.mjs";
import { FUNCTIONAL_WEBGL_ARGS, openHarness } from "./support/history.js";

// CE #750: bars below 1 px overlap, and the WebGPU heatmap shows the largest value
// per device pixel there. The WebGL2 heatmap follows the same rule (CE #542, #741)
// and is the reference for every pixel here.

let browser: Browser | null = null;

test.beforeAll(async () => {
  browser = await chromium.launch({
    args: webGpuFlushLaunchArgs({
      kind: "webgpu", variant: "no-vulkan-compositor", hardwareMode: false,
      platform: process.platform, functionalWebglArgs: FUNCTIONAL_WEBGL_ARGS,
    }),
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
  });
});
test.afterAll(async () => { await browser?.close(); });

for (const dpr of [1, 1.5, 2]) {
  test(`CE-750: WebGPU and WebGL2 draw the same heatmap pixels at DPR ${dpr}`, async ({ baseURL }) => {
    const context = await browser!.newContext({ baseURL });
    try {
      const page = await context.newPage();
      await openHarness(page);
      const results = await page.evaluate(async (dpr) => {
        const gpu = (navigator as unknown as { gpu?: GPU }).gpu;
        const adapter = await gpu?.requestAdapter();
        if (!adapter) return null;
        const { buildCells, residentFrame, ORIGIN, ROWS, STEP } = await import("/harness/gpuMatrix/cells.mjs");
        const { WebGpuNativeHeatmapPipeline } = await import("/src/core/gpu/webgpu/webgpuNativeHeatmapPipeline.ts");
        const { HeatmapGpuRenderer } = await import("/src/features/chart/heatmap/gpu/heatmapGpuRenderer.ts");
        const { View } = await import("/src/core/engine/view.ts");
        const { OrderbookHeatmapOverlay } = await import("/src/features/orderbook/heatmapOverlay.ts");
        const { configureOrderbookHeatmapSettingsSource } = await import("/src/features/orderbook/heatmapSettingsSource.ts");

        const device = await adapter.requestDevice();
        const errors: string[] = [];
        device.onuncapturederror = (event) => errors.push(event.error.message);
        const plot = { left: 0, top: 0, width: 400, height: 300, pixelRatio: dpr };
        const [width, height] = [plot.width * dpr, plot.height * dpr];
        const format = "rgba8unorm";
        const target = device.createTexture({ size: [width, height], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
        const pipeline = new WebGpuNativeHeatmapPipeline(device, format);
        const canvas = document.createElement("canvas");
        [canvas.width, canvas.height] = [width, height];
        const gl = canvas.getContext("webgl2", { antialias: false })!;
        // Quad edges are rounded to the subpixel grid, computed edges only to a float. Rows and
        // columns whose center lies that close to an edge may go either way and are not compared.
        const quad = 0.5 / 2 ** gl.getParameter(gl.SUBPIXEL_BITS) + 1e-3;
        const computed = 2e-3;
        /** Pixel rows or columns to skip, from cell starts and the cell size in CSS pixels. */
        const undecided = (starts: number[], size: number, tolerance: number) => new Set(
          starts.flatMap((start) => [start, start + Math.max(1, size)])
            .map((edge) => edge * dpr - 0.5)
            .filter((edge) => Math.abs(edge - Math.round(edge)) < tolerance)
            .map((edge) => Math.round(edge)),
        );

        const compare = async (
          name: string, skipX: Set<number>, skipY: Set<number>, drawGpu: (pass: GPURenderPassEncoder) => boolean, drawGl: () => boolean,
        ) => {
          const encoder = device.createCommandEncoder();
          const pass = encoder.beginRenderPass({
            colorAttachments: [{ view: target.createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }],
          });
          const drawn = drawGpu(pass);
          pass.end();
          const stride = Math.ceil(width / 64) * 256;
          const copy = device.createBuffer({ size: stride * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
          encoder.copyTextureToBuffer({ texture: target }, { buffer: copy, bytesPerRow: stride }, [width, height]);
          device.queue.submit([encoder.finish()]);
          gl.clear(gl.COLOR_BUFFER_BIT);
          const expectedDrawn = drawGl();
          const expected = new Uint8Array(width * height * 4);
          gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, expected);
          await copy.mapAsync(GPUMapMode.READ);
          const actual = new Uint8Array(copy.getMappedRange());
          let painted = 0, different = 0;
          for (let y = 0; y < height; y++) {
            if (skipY.has(y)) continue;
            for (let x = 0; x < width; x++) {
              if (skipX.has(x)) continue;
              const a = y * stride + x * 4, b = ((height - 1 - y) * width + x) * 4;
              if (expected[b + 3] > 0) painted++;
              // Two steps of 255 allow for rounding between the two APIs.
              for (let c = 0; c < 4; c++) if (Math.abs(actual[a + c] - expected[b + c]) > 2) { different++; break; }
            }
          }
          copy.destroy();
          return { name, drawn, expectedDrawn, painted, different };
        };

        const out: Array<Awaited<ReturnType<typeof compare>>> = [];
        const columns = buildCells(60);
        const last = columns.length - 1;
        const linear = (name: string, colWidth: number, changes: Record<string, unknown> = {}) => {
          // From 1 px on nothing is reduced, so levels stay above 1 px there and do not overlap either.
          const rowsPerPx = colWidth < 1 ? 1.337 : 0.3987;
          const priceTop = ORIGIN + (colWidth < 1 ? 700 : 520) * STEP;
          const view = { offsetX: plot.width - columns.length * colWidth - 0.137, colWidth, priceTop, pricePerPx: rowsPerPx * STEP };
          const tolerance = colWidth < 1 ? computed : quad;
          const skipX = undecided(columns.map((_, bar) => view.offsetX + bar * colWidth), colWidth, tolerance);
          const skipY = undecided(Array.from({ length: ROWS }, (_, row) => ((priceTop - ORIGIN) / STEP - row - 1) / rowsPerPx), 1 / rowsPerPx, tolerance);
          const frame = { ...residentFrame(columns, view), liveBarIndex: last, ...changes };
          const reach = 1 / colWidth;
          const visibleRange = [
            Math.max(0, Math.floor(-view.offsetX / colWidth - reach) - 1),
            Math.min(last, Math.ceil((plot.width - view.offsetX) / colWidth)),
          ];
          return compare(name, skipX, skipY,
            (pass) => pipeline.renderResidentIntoPass(pass, width, height, dpr, { ...frame, visibleRange }, plot),
            () => {
              const renderer = new HeatmapGpuRenderer();
              try { return renderer.renderTextureScene(gl, frame, plot) === "drawn"; } finally { renderer.dispose(); }
            });
        };
        out.push(await linear("0.947 px", 0.947));
        out.push(await linear("0.3013 px", 0.3013));
        // The live bar gets a wall the reduction has not seen yet.
        columns[last] = [...columns[last].slice(0, 4), [columns[last][4][0], 990], ...columns[last].slice(5)];
        out.push(await linear("0.3013 px, live bar", 0.3013, { tailSyncRevision: 2 }));
        out.push(await linear("0.3013 px, 40% opacity", 0.3013, { tailSyncRevision: 2, opacity: 0.4 }));
        out.push(await linear("0.1013 px", 0.1013, { tailSyncRevision: 2 }));
        out.push(await linear("1 px", 1, { tailSyncRevision: 2 }));
        out.push(await linear("6 px", 6, { tailSyncRevision: 2 }));
        out.push(await linear("0.4973 px after 6 px", 0.4973, { tailSyncRevision: 2 }));

        // A log axis takes the cells the engine prepared on the CPU.
        const [bars, levels, interval] = [500, 120, 900_000];
        const timeOfIndex = (i: number) => Date.UTC(2026, 0, 1) + i * interval;
        const series = { length: bars, config: { intervalMs: interval, priceStep: STEP }, timeOfIndex } as unknown as FootprintSeries;
        const limits = { btc: 100, usd: 1 };
        configureOrderbookHeatmapSettingsSource({
          settingsFor: () => ({
            mode: "single", unit: "btc", bucketStep: STEP, opacity: 0.85, palette: "viridis",
            scaleMode: "fixed", fixedCeiling: { btc: 500, usd: 1 }, single: limits, aggregated: limits,
          }),
          onChange: () => () => {},
        });
        const overlay = new OrderbookHeatmapOverlay({
          getMarket: () => "BINANCE_FUTURES:btcusdt", now: () => timeOfIndex(bars) - 1,
          fetch: () => new Promise(() => {}), invalidate() {},
        });
        overlay.ingestWorkerHeatmapChunk({
          resolution: "15m", bucketStep: STEP,
          bars: Array.from({ length: bars }, (_, i) => ({
            t: timeOfIndex(i),
            cells: Array.from({ length: levels }, (_, j): [number, number, number] => {
              const price = 57_500 + j * STEP;
              return [price, (110 + (i * i * 7 + j * 11) % 390) * (price + STEP / 2), 0];
            }).filter((_, j) => (i + j) % 5 !== 0),
          })),
        });
        const view = new View();
        view.area = plot;
        view.pixelRatio = dpr;
        view.setScaleMode("log");
        view.fitPriceRange(57_500, 57_500 + levels * STEP, 0);
        const levelTops = Array.from({ length: levels }, (_, j) => view.yOfPrice(57_500 + (j + 1) * STEP));
        const levelSkip = new Set(levelTops.flatMap((top, j) => [...undecided([top], view.yOfPrice(57_500 + j * STEP) - top, quad)]));
        for (const colWidth of [0.947, 0.4973]) {
          view.colWidth = colWidth;
          view.offsetX = -0.1234;
          const renderer = new HeatmapGpuRenderer();
          const frame = overlay.prepareGpuCells(view, series, [0, bars - 1], (bytes) => renderer.reservePreparedPayload(bytes), false, dpr);
          if (!frame) throw new Error("no log frame");
          out.push(await compare(`log ${colWidth} px`, new Set(), levelSkip,
            (pass) => pipeline.renderIntoPass(pass, width, height, dpr, frame, plot),
            () => renderer.renderFrame(gl, frame, plot)));
          frame.preparedLease?.release();
          renderer.dispose();
        }
        overlay.dispose();
        pipeline.dispose();
        target.destroy();
        device.destroy();
        return { errors, out };
      }, dpr);
      if (!results) {
        test.skip(true, "WebGPU adapter unavailable in runtime");
        return;
      }
      expect(results.errors).toEqual([]);
      expect(results.out).toHaveLength(10);
      for (const row of results.out) {
        expect(row, row.name).toMatchObject({ drawn: true, expectedDrawn: true, different: 0 });
        expect(row.painted, row.name).toBeGreaterThan(1000);
      }
    } finally {
      await context.close();
    }
  });
}
