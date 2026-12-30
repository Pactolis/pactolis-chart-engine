import fs from "node:fs";
import { expect, test } from "@playwright/test";
import { FROZEN_NOW, installHistory, INTERVAL_MS, openHarness } from "./support/history.js";
const read = (n: string) => JSON.parse(fs.readFileSync(`tests/fixtures/bookProfile834/${n}`, "utf8"));
const depth = (n: string) => { const j = read(n); const f = (a: string[][]) => a.map(([p, q]) => [Number(p), Number(q)]); return { bids: f(j.bids), asks: f(j.asks), ts: j.E, unit: "base" }; };
const bars = (mid: number, half: number) => Array.from({ length: 160 }, (_, i) => {
  const at = (k: number) => mid + half * (0.62 * Math.sin(k / 11) + 0.25 * Math.sin(k / 3.7)) * (1 - 0.75 * (k / 160)) ;
  const o = at(i), c = at(i + 1);
  return { t: Math.floor(FROZEN_NOW / INTERVAL_MS) * INTERVAL_MS - (159 - i) * INTERVAL_MS, o, h: Math.max(o, c) + half * 0.09, l: Math.min(o, c) - half * 0.09, c, v: 10 + (i % 7), d: (i % 5) - 2, n: 20, cells: [], lb: 0, ls: 0, completeness: "complete", updatedAt: FROZEN_NOW };
});
fs.mkdirSync("shots", { recursive: true });
const agg = read("btc-aggregate-flow.json");
const scenes = [
  { name: "btc-tek-5", step: 5, mid: 48881, half: 170, snap: depth("btcusdt-depth-1000.json") },
  { name: "btc-toplu-25", step: 25, mid: 48948, half: 420, snap: { bids: agg.bids, asks: agg.asks, flow: agg.flow, ts: agg.ts, unit: "usd" } },
  { name: "eth-tek-025", step: 0.25, mid: 0, half: 13, snap: depth("ethusdt-depth-1000.json") },
];
for (const size of [{ n: "genis", width: 1100, height: 620, q: "" }, { n: "390", width: 390, height: 560, q: "&density=compact&fit=60&axisw=62&axish=32" }])
  for (const scene of scenes) test(`${scene.name} ${size.n}`, async ({ page }) => {
    await page.setViewportSize({ width: size.width, height: size.height });
    const mid = scene.mid || scene.snap.bids[0][0];
    await installHistory(page, { bars: bars(mid, scene.half) as never });
    await openHarness(page, `?gpu=canvas2d${size.q}`);
    await page.evaluate(async ({ step, snap }) => {
      const h = await import("/harness/chart.ts"); const { createHarnessServices } = await import("/harness/services.ts");
      document.body.replaceChildren(); const root = document.createElement("div"); root.style.cssText = "position:fixed;inset:0"; document.body.append(root);
      h.updateOrderbookHeatmapSettings({ bucketStep: step } as never);
      h.mountChart(root, { type: "chart", market: "FIXTURE:sample", timeframe: "15m", scaleMode: "linear", chartType: "candlestick", candles: true } as never, createHarnessServices(), "p", h.createChartSurfaceModel());
      const w = window as never as { rt: any };
      for (let i = 0; i < 400; i++) { w.rt = h.getChartRuntime("p"); if (w.rt && w.rt.pipeline.series.length >= 160) break; await new Promise((r) => setTimeout(r, 20)); }
      w.rt.setBookProfile(snap); w.rt.setBookProfileSettings({ enabled: true, width: 120 }); await w.rt.whenBookProfileReady();
    }, { step: scene.step, snap: scene.snap });
    for (const [label, s] of [["kapali", { showFlow: false, highlightWalls: false }], ["akis", { showFlow: true, highlightWalls: false }], ["duvar", { showFlow: false, highlightWalls: true }], ["ikisi", { showFlow: true, highlightWalls: true }], ["ikisi-sol", { showFlow: true, highlightWalls: true, position: "toolbar" }], ["ikisi-kumulatif", { showFlow: true, highlightWalls: true, position: "price-axis", cumulative: true }]] as const) {
      const info = await page.evaluate(async (settings) => { const rt = (window as any).rt; rt.setBookProfileSettings(settings); for (let i = 0; i < 6; i++) { rt.invalidate(); await new Promise((r) => requestAnimationFrame(() => r(0))); } const b = rt.bookProfile.renderer.lastBars(); return { step: rt.bookProfile.lastStep, bars: b.length, h: b[0]?.height, walls: b.filter((x: any) => x.wall).map((x: any) => [x.side, x.price]), flow: rt.bookProfile.renderer.lastFlowBars().length, area: rt.view.area }; }, s);
      console.log("SHOT", scene.name, size.n, label, JSON.stringify(info));
      if (!(size.n === "390" && label.startsWith("ikisi-"))) await page.screenshot({ path: `shots/${scene.name}_${size.n}_${label}.png` });
    }
  });
test("paint compare", async ({ page }) => {
  await page.goto("/harness/blank.html");
  const btc = depth("btcusdt-depth-1000.json");
  const out = await page.evaluate(async (book) => {
    const base = await import("/src/features/orderbook/bookProfileBase.ts" as never) as any; const next = await import("/src/features/orderbook/bookProfile.ts") as any;
    const s: any = { ...book, flow: { bids: (book.bids as number[][]).map(([p, q], i) => [p, q, i % 3 ? q / 2 : 0]), asks: (book.asks as number[][]).map(([p, q], i) => [p, i % 2 ? q : 0, q]) } };
    const area = { left: 0, top: 0, width: 1500, height: 800 }; const view = (a: number) => ({ area, priceTop: 49020, pricePerPx: 0.35, pixelRatio: 1, isLogScale: () => false, yOfPrice: (p: number) => (49020 - p) / 0.35, a });
    const c = document.createElement("canvas"); c.width = 1500; c.height = 800; const ctx = c.getContext("2d", { willReadFrequently: true })!;
    const st = (a: number[]) => { a.sort((x, y) => x - y); return [a[Math.floor(a.length / 2)], a[Math.floor(a.length * 0.95)]].map((x) => +x.toFixed(3)); };
    const res: any = {};
    for (const step of [1, 5]) {
      const rows: [string, any, any][] = [["önce 0.24.0", base, {}], ["sonra kapalı", next, {}], ["sonra ikisi açık", next, { showFlow: true, highlightWalls: true }]];
      const rs = rows.map(([n, m, x]) => { const r = new m.BookProfileRenderer(); r.setSettings({ enabled: true, width: 140, ...x }); return { n, m, x, r, rebuild: [] as number[], group: [] as number[], paint: [] as number[] }; });
      for (let i = 0; i < 260; i++) for (const row of rs) {
        let t = performance.now(); row.m.groupBookLevels(s, step, "usd", false); if (row.x.showFlow) row.m.groupBookFlow(s, step, "usd"); const g = performance.now() - t;
        row.r.setSnapshot({ ...s }); t = performance.now(); row.r.draw(ctx, view(i), step); ctx.getImageData(1450, 300, 1, 1); const all = performance.now() - t;
        const v = view(i); v.priceTop += 0.35 * (i % 2 ? 1 : -1) * 0.5; t = performance.now(); row.r.draw(ctx, v, step); ctx.getImageData(1450, 300, 1, 1); const p = performance.now() - t;
        if (i >= 60) { row.rebuild.push(all); row.group.push(g); row.paint.push(p); }
      }
      res[step] = Object.fromEntries(rs.map((r) => [r.n, { gruplama: st(r.group), yerlesimBoyama: st(r.paint), toplam: st(r.rebuild) }]));
    }
    return res;
  }, btc as never);
  console.log("PAINT", JSON.stringify(out)); expect(out).toBeTruthy();
});
