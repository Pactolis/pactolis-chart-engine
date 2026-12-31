// node olc.mjs <eski-dizin> <yeni-dizin>
import { spawn } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
const [oldDir, newDir] = process.argv.slice(2).map((d) => resolve(d));
const { chromium } = createRequire(newDir + "/package.json")("@playwright/test");
const REPS = Number(process.env.REPS ?? 5), ONLY = process.env.ONLY ?? "";
const servers = [[oldDir, 4271], [newDir, 4272]].map(([cwd, port]) => spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--configLoader", "native", "--port", String(port)], { cwd, stdio: "inherit" }));
const up = async (port) => { for (let i = 0; i < 100; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/harness/`)).ok) return; } catch {} await new Promise((r) => setTimeout(r, 200)); } throw Error("no server " + port); };
const q = (v, p) => { const s = [...v].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))] ?? NaN; };
const med = (v) => q(v, 0.5), f1 = (n) => n.toFixed(1);
const VARIANTS = [["once", 4271, ""], ["kapali", 4272, "&smoothaxis=0"], ["sonra", 4272, ""]];
mkdirSync("out", { recursive: true });
try {
  await up(4271); await up(4272);
  const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader-webgl", "--enable-unsafe-swiftshader"] });
  console.log("chromium", browser.version());
  const open = async (port, search, viewport) => { const page = await browser.newPage({ viewport }); page.on("pageerror", (e) => console.log("PAGEERROR", e.message)); await page.goto(`http://127.0.0.1:${port}/harness/${search}`); await page.waitForFunction(() => window.__chartHarnessReady === true); return page; };
  if (ONLY !== "film") for (const [scene, cfg] of [["yogun webgl2", { renderer: "webgl2", dense: true, sweepPx: 1800 }], ["yogun canvas2d", { renderer: "canvas2d", dense: true, sweepPx: 1800 }]].filter(([n]) => !process.env.SCENE || n.endsWith(process.env.SCENE))) {
    const rows = Object.fromEntries(VARIANTS.map(([n]) => [n, []]));
    for (let rep = 0; rep < REPS; rep++) for (const [name, port, extra] of rep % 2 ? [...VARIANTS].reverse() : VARIANTS) {
      const page = await open(port, `?gpu=${cfg.renderer}${extra}`, { width: 1600, height: 900 });
      const r = await page.evaluate(async (c) => (await import("/harness/tmp851.mjs")).pan(c), { ...cfg, repeats: 3, idleMs: 0 });
      await page.close();
      rows[name].push({ draws: med(r.out.map((o) => o.draws)), after: med(r.out.map((o) => o.after)), settle: med(r.out.map((o) => o.settleMs)),
        p50: q(r.out.flatMap((o) => o.done), 0.5), p95: q(r.out.flatMap((o) => o.done), 0.95), during95: q(r.out.flatMap((o) => o.during), 0.95), after50: q(r.out.flatMap((o) => o.late), 0.5), after95: q(r.out.flatMap((o) => o.late), 0.95), cpu95: q(r.out.flatMap((o) => o.cpu), 0.95), int95: q(r.out.flatMap((o) => o.intervals), 0.95),
        jump: med(r.out.map((o) => o.biggestJumpPx)), builds: med(r.out.map((o) => o.builds)), idle: r.idle, drift: Math.max(...r.out.map((o) => Math.abs(o.drift))), gpu: r.gpu });
    }
    for (const [name, list] of Object.entries(rows)) console.log(`P95 | ${scene} | ${name} | ${list.map((x) => f1(x.p95)).join(" ")}`);
    for (const [name, list] of Object.entries(rows)) console.log(`OLCUM | ${scene} | ${name} | ` + ["draws", "after", "settle", "p50", "p95", "during95", "after50", "after95", "cpu95", "int95", "jump", "builds", "idle", "drift"].map((k) => { const v = list.map((x) => x[k]); return `${k} ${f1(med(v))} (${f1(Math.min(...v))}-${f1(Math.max(...v))})`; }).join(" | "));
    console.log("GPU", rows.once[0].gpu);
  }
  if (process.env.SCENE) { await browser.close(); process.exitCode = 0; for (const s of servers) s.kill(); process.exit(0); }
  const sheets = [];
  for (const [label, port] of [["Önce", 4271], ["Sonra", 4272]]) { const page = await open(port, "?gpu=canvas2d", { width: 1000, height: 694 }); sheets.push(await page.evaluate(async (l) => (await import("/harness/tmp851.mjs")).film({ label: l }), label)); await page.close(); }
  const page = await browser.newPage();
  const png = await page.evaluate(async (urls) => { const imgs = await Promise.all(urls.map(async (u) => { const i = new Image(); i.src = u; await i.decode(); return i; })); const c = document.createElement("canvas"); c.width = imgs[0].width; c.height = imgs.reduce((h, i) => h + i.height, 0); const g = c.getContext("2d"); let y = 0; for (const i of imgs) { g.drawImage(i, 0, y); y += i.height; } return c.toDataURL("image/png"); }, sheets);
  writeFileSync("out/kare-dizisi.png", Buffer.from(png.split(",")[1], "base64"));
  await browser.close();
} finally { for (const s of servers) s.kill(); }
