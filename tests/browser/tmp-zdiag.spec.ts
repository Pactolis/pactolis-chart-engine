import { test, chromium } from "@playwright/test";
import { readFileSync } from "node:fs";
import { openHarness } from "./support/history.js";
test("dpr", async ({ page }) => {
  await openHarness(page);
  await page.evaluate(() => { const w = window as any; w.log = []; const q = matchMedia(`(resolution: ${devicePixelRatio}dppx)`); q.addEventListener("change", () => w.log.push("mq " + devicePixelRatio)); new ResizeObserver((e) => w.log.push("ro " + JSON.stringify(e[0].devicePixelContentBoxSize[0].inlineSize))).observe(document.body, { box: "device-pixel-content-box" }); });
  await page.setViewportSize({ width: 700, height: 500 });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 700, height: 500, deviceScaleFactor: 2, mobile: false });
  await page.waitForTimeout(500);
  console.log("DIAG dpr", await page.evaluate(() => [devicePixelRatio, (window as any).log]));
});
test("memory", async ({ baseURL }) => {
  for (const channel of [undefined, "chromium"]) for (const isolated of [true]) {
    const browser = await chromium.launch({ ...(channel ? { channel } : {}), args: ["--enable-blink-features=ForceEagerMeasureMemory"] });
    const page = await browser.newPage();
    await page.route("**/harness/blank.html", async (route) => { const r = await route.fetch(); await route.fulfill({ response: r, headers: { ...r.headers(), "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" } }); });
    await page.goto(new URL("/harness/blank.html", baseURL).toString());
    console.log("DIAG mem", channel, await page.evaluate(async () => {
      const p = performance as any;
      const worker = new Worker(URL.createObjectURL(new Blob(["postMessage([typeof performance.memory, performance.memory && performance.memory.usedJSHeapSize])"])));
      const inWorker = await new Promise((resolve) => { worker.onmessage = (e) => resolve(e.data); worker.onerror = (e) => resolve(String(e.message)); setTimeout(resolve, 2000, "timeout"); });
      let measured: unknown;
      try { measured = typeof p.measureUserAgentSpecificMemory === "function" ? await Promise.race([p.measureUserAgentSpecificMemory(), new Promise((r) => setTimeout(r, 10000, "timeout"))]) : "none"; } catch (e) { measured = String(e); }
      return JSON.stringify({ isolated: crossOriginIsolated, inWorker, memory: typeof p.memory, measured });
    }));
    await browser.close();
  }
});
test("walls picture", async ({}) => { console.log("SHOT walls " + readFileSync("shots/walls.png").toString("base64")); });
