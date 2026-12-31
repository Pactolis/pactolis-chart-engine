import { readdirSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
const RE = /Dispatch|Submit|Swap|Aggregat|Pipeline|Present|Commit|DrawFrame|Surface|OffscreenCanvas|EventDispatch|FireAnimationFrame|InputLatency|EventLatency/i;
for (const file of readdirSync("traces").filter((f) => !process.argv[2] || f.includes(process.argv[2]))) {
  const { traceEvents } = JSON.parse(gunzipSync(readFileSync(`traces/${file}`)).toString());
  const thread = new Map(traceEvents.filter((e) => e.name === "thread_name").map((e) => [`${e.pid}:${e.tid}`, e.args.name]));
  const n = (e) => thread.get(`${e.pid}:${e.tid}`) ?? "?";
  const counts = new Map();
  for (const e of traceEvents) if (RE.test(e.name)) { const k = `${n(e)} | ${e.cat} | ${e.name} ${e.ph}`; counts.set(k, (counts.get(k) ?? 0) + 1); }
  console.log("D ==", file);
  for (const [k, v] of [...counts].filter(([, v]) => v > 20).sort()) console.log("D c", v, k);
  const start = traceEvents.find((e) => e.name === "engine-benchmark-start").ts + 1_000_000;
  for (const e of traceEvents.filter((e) => e.ts >= start && e.ts < start + 50_000 && RE.test(e.name)).sort((a, b) => a.ts - b.ts).slice(0, 170))
    console.log("D e", ((e.ts - start) / 1000).toFixed(2), e.dur === undefined ? "-" : (e.dur / 1000).toFixed(2), n(e), e.ph, e.name, e.id ?? e.id2?.local ?? "", e.bind_id ?? "", JSON.stringify(e.args).slice(0, 200));
}
