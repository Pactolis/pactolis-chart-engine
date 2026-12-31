import { chromium } from "@playwright/test";
for (const channel of ["chromium", undefined]) for (const args of [[], ["--enable-blink-features=ForceEagerMeasureMemory"]]) {
  const browser = await chromium.launch({ channel, args: ["--use-gl=angle","--use-angle=swiftshader-webgl","--enable-unsafe-swiftshader", ...args] });
  for (const kind of ["raf", "timer"]) for (const draw of [false, true]) {
    const page = await browser.newPage(); await page.setContent("<canvas id=c width=600 height=400></canvas>");
    const r = await page.evaluate(async ({ kind, draw }) => {
      const out = { loaf: 0, blocking: 0, long: 0, late: 0 }; let end = Infinity;
      const o = new PerformanceObserver(l => { for (const e of l.getEntries()) { if (performance.now() > end) out.late++; out.loaf++; out.blocking += e.blockingDuration; } }); o.observe({ type: "long-animation-frame" });
      const p = new PerformanceObserver(l => { out.long += l.getEntries().length; }); p.observe({ type: "longtask" });
      const ctx = document.getElementById("c").getContext("2d"); let n = 0, on = true;
      const busy = () => { const e = performance.now() + 80; while (performance.now() < e); if (draw) { ctx.fillStyle = `rgb(${n++ % 255},0,0)`; ctx.fillRect(0, 0, 600, 400); } };
      if (kind === "raf") { const f = () => { if (!on) return; busy(); requestAnimationFrame(f); }; requestAnimationFrame(f); } else { const i = setInterval(() => { if (!on) return clearInterval(i); busy(); }, 100); }
      await new Promise(r => setTimeout(r, 2500)); on = false; end = performance.now(); await new Promise(r => setTimeout(r, 500)); return out;
    }, { kind, draw });
    console.log("LOAF", channel ?? "shell", args.length, kind, draw, JSON.stringify(r)); await page.close();
  }
  await browser.close();
}
