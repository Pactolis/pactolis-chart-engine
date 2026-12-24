import { openHarness } from "./support/history.js";
import { expect, test } from "@playwright/test";
import { chromiumLaunchOptions } from "./support/launch.js";

test.use({ launchOptions: chromiumLaunchOptions(["--use-gl=angle", "--use-angle=swiftshader-webgl", "--enable-unsafe-swiftshader"]) });

test("the WebGL pen draws the lines the canvas would, in the same order and clip (#757)", async ({ page }) => {
  await openHarness(page);
  const results = await page.evaluate(async () => {
    const { configurePolylinePen, openPolylinePen, polylinePenBackend } = await import("/src/core/render/polylinePen.ts");
    type Pen = ReturnType<typeof openPolylinePen>;

    const wave = (pen: Pen, y: number, from = 0, to = 200) => {
      for (let i = from; i < to; i++) (i === from ? pen.moveTo : pen.lineTo).call(pen, 10 + i * 1.9, y + Math.sin(i / 7) * 22 + (i % 5) * 3);
    };
    const scenes: Record<string, (ctx: CanvasRenderingContext2D, pen: Pen) => void> = {
      crossing(_, pen) {
        for (const [color, width, y] of [["#2962ff", 1.5, 60], ["rgb(255, 109, 0)", 3, 70], ["white", 1, 80]] as const) {
          pen.begin(color, width); wave(pen, y); pen.end();
        }
      },
      gaps(_, pen) {
        pen.begin("#26a69a", 2); wave(pen, 60, 0, 70); wave(pen, 60, 90, 200);
        pen.lineTo(NaN, 10); pen.lineTo(395, 130); pen.end();
      },
      translucentBetween(_, pen) {
        pen.begin("#2962ff", 4); wave(pen, 60); pen.end();
        pen.begin("rgba(255, 0, 0, 0.4)", 6); wave(pen, 64); pen.end();
        pen.begin("#ffffff", 2); wave(pen, 68); pen.end();
      },
      fillBetween(ctx, pen) {
        pen.begin("#2962ff", 4); wave(pen, 60); pen.end();
        pen.flush();
        ctx.fillStyle = "#333333"; ctx.fillRect(100, 0, 100, 150);
        pen.begin("#ff6d00", 2); wave(pen, 66); pen.end();
      },
      // Joints that fall on pixel centres and between them: a flat line may not have holes.
      flat(_, pen) {
        for (const [step, y] of [[8, 40.5], [7.3, 60.2], [2.1, 80.8]]) {
          pen.begin("#ffffff", 1.5);
          for (let x = 0; x < 400; x += step) (x ? pen.lineTo : pen.moveTo).call(pen, x + 0.5, y);
          pen.end();
        }
      },
      few(_, pen) { pen.begin("#2962ff", 2); wave(pen, 60, 0, 20); pen.end(); },
    };
    const paint = (scene: (ctx: CanvasRenderingContext2D, pen: Pen) => void, dpr: number) => {
      const canvas = document.createElement("canvas");
      canvas.width = 420 * dpr; canvas.height = 150 * dpr;
      const ctx = canvas.getContext("2d", { willReadFrequently: false })!;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = "#101014"; ctx.fillRect(0, 0, 420, 150);
      const bounds = { left: 30, top: 20, width: 330.5, height: 100 };
      ctx.beginPath(); ctx.rect(bounds.left, bounds.top, bounds.width, bounds.height); ctx.clip();
      ctx.lineJoin = ctx.lineCap = "round";
      const pen = openPolylinePen(ctx, bounds);
      scene(ctx, pen);
      pen.flush();
      return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    };
    const compare = async (scene: (ctx: CanvasRenderingContext2D, pen: Pen) => void, dpr: number) => {
      await configurePolylinePen({ native: true });
      const expected = paint(scene, dpr), native = polylinePenBackend();
      await configurePolylinePen({ allowSoftware: true });
      const actual = paint(scene, dpr), webgl = polylinePenBackend();
      let sum = 0, painted = 0, far = 0;
      for (let i = 0; i < expected.length; i += 4) {
        const off = Math.max(...[0, 1, 2].map((c) => Math.abs(expected[i + c] - actual[i + c])));
        if (expected[i] !== 16 || expected[i + 1] !== 16 || expected[i + 2] !== 20 || off) { painted++; sum += off; if (off > 96) far++; }
      }
      return { native, webgl, painted, mean: sum / painted, far: far / painted };
    };
    // The WebGL part is fetched for the first line, not with the chart.
    const fetched = () => performance.getEntriesByType("resource").some(({ name }) => name.includes("polylinePenGl"));
    const fetchedEarly = fetched();
    paint(scenes.crossing, 1);
    while (!fetched()) await new Promise((resolve) => setTimeout(resolve, 20));

    const out: Record<string, Awaited<ReturnType<typeof compare>>> = {};
    for (const [name, scene] of Object.entries(scenes)) for (const dpr of [1, 1.25, 2]) out[`${name}@${dpr}`] = await compare(scene, dpr);

    // A lost context: the lines of that frame still arrive, and later ones come from a new context.
    await configurePolylinePen({ native: true });
    const expected = paint(scenes.crossing, 1);
    await configurePolylinePen({ allowSoftware: true });
    let lose = () => {};
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, ...args: unknown[]) {
      const context = (getContext as (...args: unknown[]) => RenderingContext | null).apply(this, args);
      if (args[0] === "webgl2") lose = () => (context as WebGL2RenderingContext).getExtension("WEBGL_lose_context")!.loseContext();
      return context;
    } as typeof getContext;
    const lost = paint((ctx, pen) => { scenes.crossing(ctx, pen); lose(); }, 1);
    HTMLCanvasElement.prototype.getContext = getContext;
    paint(scenes.crossing, 1);
    const lossSafe = lost.every((value, i) => Math.abs(value - expected[i]) <= 2);
    const recovered = polylinePenBackend();
    await configurePolylinePen({});
    paint(scenes.crossing, 1);
    return { out, fetchedEarly, lossSafe, recovered, softwareByDefault: polylinePenBackend() };
  });

  for (const [name, result] of Object.entries(results.out)) {
    expect(result.native, name).toBe("canvas2d");
    expect(result.webgl, name).toBe("webgl2");
    expect(result.painted, name).toBeGreaterThan(50);
    expect(result.mean, name).toBeLessThan(14);
    expect(result.far, name).toBeLessThan(name.startsWith("flat") ? 1e-9 : 0.005);
  }
  expect(results.fetchedEarly).toBe(false);
  expect(results.lossSafe).toBe(true);
  expect(results.recovered).toBe("webgl2");
  // An emulated WebGL is slower than the strokes it would replace.
  expect(results.softwareByDefault).toBe("canvas2d");
});
