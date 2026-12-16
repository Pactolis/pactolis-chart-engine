import { summarize } from "./plan.mjs";

export const tick = () => new Promise(resolve => requestAnimationFrame(resolve));

export async function measure({ duration, warmup }, render, gpu = []) {
  for (let i = 0; i < warmup; i++) {
    await tick();
    render(i, false);
  }
  const metrics = { frameMs: [] };
  let previous = await tick();
  const start = previous;
  let count = 0;
  do {
    const sample = render(count++, true);
    for (const [key, value] of Object.entries(sample)) (metrics[key] ??= []).push(value);
    const now = await tick();
    metrics.frameMs.push(now - previous);
    previous = now;
  } while (previous - start < duration || count < 3);
  return () => Object.fromEntries(Object.entries({ ...metrics, gpuMs: gpu })
    .map(([key, samples]) => [key, summarize(samples)]));
}

export async function pixelHash(bytes) {
  if (!bytes.some(Boolean)) throw new Error("Empty render target");
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
}
