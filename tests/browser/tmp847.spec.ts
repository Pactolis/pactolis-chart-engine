import fs from "node:fs";
import { expect, test } from "@playwright/test";
import { FROZEN_NOW, installHistory, INTERVAL_MS, openHarness } from "./support/history.js";
const V = process.env.SURUM ?? "yeni";
const read = (n: string) => JSON.parse(fs.readFileSync(`tests/fixtures/bookProfile847/${n}-aggregate.json`, "utf8"));
const bars = (mid: number, half: number) => Array.from({ length: 160 }, (_, i) => {
  const at = (k: number) => mid + half * (0.62 * Math.sin(k / 11) + 0.25 * Math.sin(k / 3.7)) * (1 - 0.95 * (k / 160));
  const o = at(i), c = at(i + 1);
  return { t: Math.floor(FROZEN_NOW / INTERVAL_MS) * INTERVAL_MS - (159 - i) * INTERVAL_MS, o, h: Math.max(o, c) + half * 0.09, l: Math.min(o, c) - half * 0.09, c, v: 10 + (i % 7), d: (i % 5) - 2, n: 20, cells: [], lb: 0, ls: 0, completeness: "complete", updatedAt: FROZEN_NOW };
});
fs.mkdirSync("shots", { recursive: true });
const eth = read("eth"), btc = read("btc");
const scenes = [
  { name: "eth-05-yuzde2", step: 0.5, half: 40, snap: eth }, { name: "eth-025-yuzde1", step: 0.25, half: 19, snap: eth },
  { name: "btc-10-yuzde2", step: 10, half: 1250, snap: btc },
];
for (const size of [{ n: "genis", width: 1000, height: 700, q: "" }, { n: "390", width: 390, height: 640, q: "&density=compact&fit=60&axisw=62&axish=32" }])
  for (const scene of scenes) test(`${scene.name} ${size.n}`, async ({ page }) => {
    await page.setViewportSize({ width: size.width, height: size.height });
    await installHistory(page, { bars: bars(scene.snap.mid, scene.half) as never });
    await openHarness(page, `?gpu=canvas2d${size.q}`);
    const info = await page.evaluate(async ({ step, snap }) => {
      const h = await import("/harness/chart.ts"); const { createHarnessServices } = await import("/harness/services.ts");
      document.body.replaceChildren(); const root = document.createElement("div"); root.style.cssText = "position:fixed;inset:0"; document.body.append(root);
      h.updateOrderbookHeatmapSettings({ bucketStep: step } as never);
      h.mountChart(root, { type: "chart", market: "FIXTURE:sample", timeframe: "15m", scaleMode: "linear", chartType: "candlestick", candles: true } as never, createHarnessServices(), "p", h.createChartSurfaceModel());
      let rt: any;
      for (let i = 0; i < 400; i++) { rt = h.getChartRuntime("p"); if (rt && rt.pipeline.series.length >= 160) break; await new Promise((r) => setTimeout(r, 20)); }
      rt.setBookProfile(snap); rt.setBookProfileSettings({ enabled: true, width: 120, highlightWalls: true }); await rt.whenBookProfileReady();
      for (let i = 0; i < 10; i++) { rt.invalidate(); await new Promise((r) => requestAnimationFrame(() => r(0))); }
      const b = rt.bookProfile.renderer.lastBars(); const n = (s: string) => `${b.filter((x: any) => x.side === s && x.wall).length}/${b.filter((x: any) => x.side === s).length}`;
      return { step: rt.bookProfile.lastStep, h: b[0]?.height, bid: n("bid"), ask: n("ask") };
    }, { step: scene.step, snap: scene.snap });
    console.log("SHOT", V, scene.name, size.n, JSON.stringify(info));
    await page.screenshot({ path: `shots/${scene.name}_${size.n}_${V}.png` });
  });
if (V === "yeni") for (const run of [1, 2, 3]) test(`paint compare ${run}`, async ({ page }) => {
  await page.goto("/harness/blank.html");
  const out = await page.evaluate(async (books) => {
    const base = await import("/src/features/orderbook/bookProfileBase.ts" as never) as any; const next = await import("/src/features/orderbook/bookProfile.ts") as any;
    const c = document.createElement("canvas"); c.width = 1500; c.height = 800; const ctx = c.getContext("2d", { willReadFrequently: true })!;
    const st = (a: number[]) => { a.sort((x, y) => x - y); return [a[Math.floor(a.length / 2)], a[Math.floor(a.length * 0.95)]].map((x) => +x.toFixed(3)); };
    const res: any = {};
    for (const [name, s, step] of [["eth 0.1", books.eth, 0.1], ["eth 0.5", books.eth, 0.5], ["btc 10", books.btc, 10]] as any) {
      const area = { left: 0, top: 0, width: 1500, height: 800 }; const top = s.mid * 1.02, ppp = s.mid * 0.04 / 800;
      const view = (d: number) => ({ area, priceTop: top + d, pricePerPx: ppp, pixelRatio: 1, isLogScale: () => false, yOfPrice: (p: number) => (top + d - p) / ppp });
      const rs = [["once", base], ["sonra", next]].map(([n, m]: any) => { const r = new m.BookProfileRenderer(); r.setSettings({ enabled: true, width: 140, highlightWalls: true }); r.setSnapshot(s); return { n, r, t: [] as number[] }; });
      for (let i = 0; i < 260; i++) for (const row of i % 2 ? rs : [...rs].reverse()) {
        const v = view((i % 40) * ppp * 0.5); const t = performance.now(); row.r.draw(ctx, v, step); ctx.getImageData(1450, 300, 1, 1); if (i >= 60) row.t.push(performance.now() - t);
      }
      res[name] = Object.fromEntries(rs.map((r) => [r.n, st(r.t)]));
    }
    return res;
  }, { eth, btc } as never);
  console.log("PAINT", JSON.stringify(out)); expect(out).toBeTruthy();
});
