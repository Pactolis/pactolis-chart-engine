import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { chromium } from "@playwright/test";
import { createServer } from "vite";
import { matrix, issues } from "../harness/gpuMatrix/plan.mjs";
import { buildHeatmapPanBars } from "../harness/heatmapPanBenchmark.mjs";
import { applyPixelParity, rowFailure } from "../harness/gpuMatrix/verdict.mjs";
import { variants } from "./gpu-matrix-variants.mjs";

const { values } = parseArgs({ options: {
  quick: { type: "boolean" }, dpr: { type: "string" },
  full: { type: "boolean" }, hardware: { type: "boolean" }, software: { type: "boolean" }, list: { type: "boolean" },
  issue: { type: "string" }, output: { type: "string" }, headed: { type: "boolean" },
  "expect-rejected": { type: "string" },
} });
if (values.hardware && values.software) throw Error("Choose --hardware or --software");
const measuring = Boolean(values.full && !values.quick);
// The full profile exists to measure a GPU, so it needs one unless --software is explicit.
const hardware = Boolean(values.hardware || (measuring && !values.software));
const expectRejected = (values["expect-rejected"] ?? "").split(",").filter(Boolean).map(Number);
if (values.issue && !issues.includes(Number(values.issue))) throw Error("Unknown issue");
if (values.dpr && !["1", "2"].includes(values.dpr)) throw Error("DPR must be 1 or 2");
const plan = matrix(values.full || values.quick).filter(row =>
  (!values.issue || row.issue === Number(values.issue)) && (!values.dpr || row.dpr === Number(values.dpr)));
if (!plan.length) throw Error("No matching rows");
if (values.list) { console.log(JSON.stringify(plan, null, 2)); process.exit(0); }
const options = measuring ? { duration: 30000, warmup: 60, repeats: 3 } : { duration: 150, warmup: 4, repeats: 1 };
const out = values.output ?? "benchmark-results/matrix-" + Date.now();
await mkdir(out, { recursive: true });
const server = await createServer({
  configFile: false, plugins: [variants()], server: { host: "127.0.0.1", port: 0 }, logLevel: "error",
});
await server.listen();
const base = server.resolvedUrls.local[0];
let browser;
const results = [];
const meta = { profile: values.quick ? "quick" : values.full ? "full" : "smoke", sha: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  timestamp: new Date().toISOString(), platform: process.platform, options, hardwareRequested: hardware };
const args = hardware ? ["--use-gl=angle", "--use-angle=default"] :
  ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--enable-unsafe-webgpu"];
async function fixture(page, issue) {
  const { bars } = buildHeatmapPanBars({ barsCount: issue === 509 ? 500 : 40, levelsPerBar: 24, basePrice: 59600 });
  await page.route(/\/history\?/, route => route.fulfill({ json: {
    ok: true, data: { bars }, meta: { schemaVersion: 1, generatedAt: bars.at(-1).t },
  } }));
  const cells = Array.from({ length: 24 }, (_, j) => {
    const p = 65000 + j * 25;
    return [p, (p === 65175 ? 1000 : 15) * (p + 12.5), 0];
  });
  await page.route(/\/api\/orderbook\/heatmap\?/, route => {
    const q = new URL(route.request().url()).searchParams;
    const from = Number(q.get("from")), to = Number(q.get("to"));
    return route.fulfill({ json: { ok: true, data: {
      schemaVersion: 1, generatedAt: bars.at(-1).t, base: "BTC", bucketStep: 25, source: "single",
      resolution: "15m", from, to, bars: bars.filter(b => b.t >= from && b.t <= to).map(({ t }) => ({ t, cells })),
    } } });
  });
}

async function execute(row, repeat) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: row.dpr });
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  const module = [509, 532].includes(row.issue) ? "charts" : [566, 604].includes(row.issue) ? "webgl" : "webgpu";
  try {
    if (module === "charts") await fixture(page, row.issue);
    await page.goto(base + "harness/?gpu=webgl2");
    const result = await page.evaluate(async ({ module, row, options }) => {
      const bench = await import("/harness/gpuMatrix/" + module + ".mjs");
      return Promise.race([bench.run(row, options), new Promise((_, reject) =>
        setTimeout(() => reject(Error("Benchmark timeout")), 60000 + options.duration))]);
    }, { module, row, options });
    if (errors.length) throw Error(errors.join(" / "));
    if (result.png) {
      result.image = `532-${row.mode}-dpr${row.dpr}.png`;
      await writeFile(out + "/" + result.image, Buffer.from(result.png.split(",")[1], "base64"));
      delete result.png;
    }
    return result;
  } finally { await page.close(); }
}

try {
  browser = await chromium.launch({ headless: !values.headed, executablePath: process.env.CHROMIUM_PATH, args });
  meta.chromium = browser.version();
  for (let repeat = 1; repeat <= options.repeats; repeat++) {
    for (const row of plan) {
      if (repeat > 1 && row.issue === 532) continue;
      let result;
      try { result = await execute(row, repeat); }
      catch (error) { result = { status: "error", reason: error.message }; }
      results.push({ row, repeat, ...result });
      applyPixelParity(results);
      const { status, reason, device, pixelMatch } = results.at(-1);
      console.log(JSON.stringify(row), status, reason ?? device ?? "", pixelMatch ?? "");
      await writeFile(out + "/results.json", JSON.stringify({ ...meta, results }, null, 2));
    }
  }
  // After the last row, so that parity does not depend on the order rows ran in.
  for (const result of results) {
    const failure = rowFailure(result, { requireHardware: hardware, expectRejected });
    if (!failure) continue;
    console.error(`FAILED ${JSON.stringify(result.row)}: ${failure}`);
    process.exitCode = 1;
  }
} finally {
  await browser?.close();
  await server.close();
  const lines = ["# GPU matrix", "", "Profile " + meta.profile + " · " + meta.sha, "",
    "Device requested: " + (hardware ? "hardware" : "software (no performance evidence)"), "",
    "| Issue | Run | Scenario | Device | Result | Pixel match | p95 frame ms | p95 submit ms | p95 GPU ms | p50 bytes |",
    "|---|---|---|---|---|---|---:|---:|---:|---:|"];
  for (const { row, repeat, device, status, reason, pixelMatch, metrics, image } of results) {
    const { issue, ...scenario } = row;
    const detail = Object.entries(scenario).map(([k, v]) => k + "=" + v).join(" ");
    const outcome = image ? "[" + status + "](" + image + ")" : status + (reason ? " " + reason.split("\n")[0] : "");
    lines.push("| " + [issue, repeat, detail, device, outcome, pixelMatch, metrics?.frameMs?.p95,
      metrics?.submitMs?.p95, metrics?.gpuMs?.p95, metrics?.uploadBytes?.p50]
      .map(v => typeof v === "number" ? Math.round(v * 1000) / 1000 : v ?? "—").join(" | ") + " |");
  }
  await writeFile(out + "/summary.md", lines.join("\n") + "\n");
}
console.log(out);
