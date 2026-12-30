import { test } from "@playwright/test";
import { openHarness, FUNCTIONAL_WEBGL_ARGS } from "./support/history.js";
test.use({ launchOptions: { args: [...FUNCTIONAL_WEBGL_ARGS] } });
test("limit", async ({ page }) => {
  await openHarness(page);
  const count = `const contexts = Array.from({ length: 20 }, () => new OffscreenCanvas(8, 8).getContext("webgl2"));
    setTimeout(() => done(contexts.map((c) => (c ? (c.isContextLost() ? "lost" : "ok") : "null")).join()), 500);`;
  console.log("DIAG main", await page.evaluate((code) => new Promise((done) => new Function("done", code)(done)), count));
  for (const n of [1, 2]) console.log("DIAG worker", n, await page.evaluate(({ code, n }) => Promise.all(Array.from({ length: n }, () => new Promise((resolve) => { const w = new Worker(URL.createObjectURL(new Blob([`const done = (x) => postMessage(x); ${code}`]))); w.onmessage = (e) => resolve(e.data); }))), { code: count, n }));
});
