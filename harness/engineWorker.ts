// The harness's engine worker: the engine with the harness's ports and services, plus a few
// questions specs may ask it. A host's own worker file looks like the first half of this one.
import { startChartEngineWorker } from "../src/features/chart/engineWorker/engineWorker.js";
import type { EngineWorkerCommand } from "../src/features/chart/engineWorker/engineWorkerProtocol.js";
import "./ports.js";
import { OFFSCREEN_PRESENT_WORKER, installWebGpuOffscreenPresent } from "./webgpuOffscreenPresent.js";
import { PROBE_CHANNEL, notePaintOf, runProbe, services, type ProbeAnswer, type ProbeQuestion } from "./engineProbe.js";

if (self.name === OFFSCREEN_PRESENT_WORKER) installWebGpuOffscreenPresent();
startChartEngineWorker({ services: () => services });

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
      notePaintOf(command.panelId, input.type === "pointermove" ? input.coalesced?.[0]?.[2] ?? input.time : input.time);
    }
  }
});
