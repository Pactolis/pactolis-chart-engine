// The harness's engine worker: the engine with the harness's ports and services, plus a few
// questions specs may ask it. A host's own worker file looks like the first half of this one.
import { startChartEngineWorker } from "../src/features/chart/engineWorker/engineWorker.js";
import type { EngineWorkerCommand } from "../src/features/chart/engineWorker/engineWorkerProtocol.js";
import type { EngineChartHostData } from "./engineCharts.js";
import "./ports.js";
import { OFFSCREEN_PRESENT_WORKER, installWebGpuOffscreenPresent } from "./webgpuOffscreenPresent.js";
import { PROBE_CHANNEL, notePaintOf, runProbe, services, type ProbeAnswer, type ProbeQuestion } from "./engineProbe.js";

if (self.name === OFFSCREEN_PRESENT_WORKER) installWebGpuOffscreenPresent();

/** When the message at hand got here. */
let arrived = 0;
addEventListener("message", ({ data }: MessageEvent<EngineWorkerCommand>) => {
  arrived = performance.now();
  if (data.type !== "mount" || !(data.mount.hostData as EngineChartHostData).presentSceneOnly) return;
  // Same drawing, but only the scene canvas is connected to the page and has frames to hand over.
  for (const canvas of [data.mount.annotation, data.mount.interaction]) {
    Object.assign(canvas, { canvas: new OffscreenCanvas(canvas.canvas.width, canvas.canvas.height) });
  }
});

startChartEngineWorker({
  services: ({ hostData }) => {
    services.setPriceStep((hostData as EngineChartHostData).priceStep);
    return services;
  },
});

// Registered after the engine's own listener, so the engine has handled the input when this runs.
addEventListener("message", (event: MessageEvent) => {
  const command = event.data as EngineWorkerCommand | ProbeQuestion;
  if (command.channel === PROBE_CHANNEL) {
    const { id, panelId, argument } = command;
    const answer = (rest: Partial<ProbeAnswer>): void => postMessage({ channel: PROBE_CHANNEL, id, ...rest });
    runProbe(command.name, panelId, argument).then((result) => answer({ result }), (error: unknown) => answer({ error: String(error) }));
    return;
  }
  if (command.type !== "input") return;
  for (const input of command.events) {
    if (input.type === "pointermove" || input.type === "wheel") {
      const moves = input.type === "pointermove" ? input.coalesced : undefined;
      notePaintOf(command.panelId, { time: moves?.[0]?.[2] ?? input.time, inputs: moves?.length ?? 1 }, arrived);
    }
  }
});
