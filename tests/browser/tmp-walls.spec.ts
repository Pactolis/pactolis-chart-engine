import { mkdirSync, readFileSync } from "node:fs";
import { test } from "@playwright/test";
import { openHarness } from "./support/history.js";
test("walls before and after", async ({ page }) => {
  mkdirSync("shots", { recursive: true });
  const read = (name: string) => JSON.parse(readFileSync(`tests/fixtures/bookProfile834/${name}`, "utf8"));
  await page.setViewportSize({ width: 640, height: 460 });
  await openHarness(page);
  const levels = (side: string[][]) => side.map(([p, q]) => [Number(p), Number(q)]);
  const btc = read("btcusdt-depth-1000.json"); const agg = read("btc-aggregate-flow.json");
  await page.evaluate(async ({ btc, agg }) => {
    document.body.innerHTML = "";
    document.body.style.cssText = "display:grid;grid-template-columns:repeat(4,150px);gap:8px;padding:8px;font:11px system-ui";
    const cases = [
      ["mid price, 100 USD, 24 px rows", agg, 100, 24, 48850, 3], ["labels, 5 USD, 6 px rows", btc, 5, 6, btc.bids[0][0], 10],
    ] as const;
    for (const [name, snapshot, step, row, best, n] of cases) for (const [when, file] of [["before", "bookProfileBefore"], ["after", "bookProfile"]] as const) {
      const { BookProfileRenderer } = await import(`/src/features/orderbook/${file}.ts`);
      const renderer = new BookProfileRenderer();
      renderer.setSettings({ enabled: true, highlightWalls: true, labelTopN: n, unit: "usd", width: 140 });
      renderer.setSnapshot(snapshot);
      const box = document.createElement("div");
      box.textContent = `${when}: ${name}`;
      const canvas = document.createElement("canvas");
      [canvas.width, canvas.height] = [300, 800]; canvas.style.cssText = "width:150px;height:400px;display:block;background:#121418";
      box.append(canvas); document.body.append(box);
      const ctx = canvas.getContext("2d")!; ctx.scale(2, 2);
      const priceTop = best + (200 / row) * step;
      renderer.draw(ctx, { area: { left: 0, top: 0, width: 150, height: 400 }, priceTop, pricePerPx: step / row, pixelRatio: 2, isLogScale: () => false, yOfPrice: (p: number) => (priceTop - p) * row / step }, step);
    }
  }, { btc: { bids: levels(btc.bids), asks: levels(btc.asks), ts: btc.E, unit: "base" }, agg: { bids: agg.bids, asks: agg.asks, ts: agg.ts, unit: "usd" } });
  await page.screenshot({ path: "shots/walls.png" });
});
