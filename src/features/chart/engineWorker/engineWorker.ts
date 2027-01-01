/**
 * Runs charts inside a dedicated worker (CE #842). A host's worker file configures the engine as
 * its page would (`configureChartHost` and so on) and calls `startChartEngineWorker`; the page
 * side is `engineWorkerHost.ts`. The charts themselves are mounted with the same
 * `mountChartRuntime` the main thread uses.
 */
import { installPageRealm } from "../../../core/surface/surfaceRealm.js";
import type { ChartPanelState } from "../../../core/chartPanelState.js";
import type { PaneDragStart } from "../../indicators/indicatorSurface.js";
import { createIndicatorPaneHeadersModel } from "../../indicators/indicatorPaneHeaders.js";
import { mountChartRuntime, type ChartMountHandle } from "../ChartRuntime.js";
import type { ChartRuntimeServices } from "../ChartServicePorts.js";
import type { ChartSurfaceModel, ChartSurfaceStatus } from "../chartSurfaceModel.js";
import {
  ENGINE_WORKER_CHANNEL,
  isEngineMessage,
  type EngineHeaderCommand,
  type EngineMountRequest,
  type EngineSurfaceView,
  type EngineWorkerCommand,
  type EngineWorkerEvent,
  type Untagged,
} from "./engineWorkerProtocol.js";
import { WorkerPageRealm, WorkerPanelSurface, isValidEnginePageState } from "./workerPanelSurface.js";

/** The part of a dedicated worker's global scope the engine uses. */
export interface EngineWorkerScope {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  addEventListener(type: "unhandledrejection", listener: (event: PromiseRejectionEvent) => void): void;
  requestAnimationFrame(callback: (timestamp: number) => void): number;
  cancelAnimationFrame(handle: number): void;
}

export interface EngineWorkerPanel {
  readonly panelId: string;
  readonly state: ChartPanelState;
  /** What the page passed to `mount`, untouched. */
  readonly hostData: unknown;
}

export interface EngineWorkerOptions {
  /** The data services of one chart, as `mountChartRuntime` takes them. */
  services(panel: EngineWorkerPanel): ChartRuntimeServices;
  /** Defaults to the worker's own global scope. */
  readonly scope?: EngineWorkerScope;
}

const errorText = (error: unknown): string => error instanceof Error ? error.stack ?? error.message : String(error);

/** One chart of this worker: the runtime, and what the page was last told about it. */
class EnginePanel {
  readonly surface: WorkerPanelSurface;
  private readonly model: ChartSurfaceModel;
  private readonly handle: ChartMountHandle;
  private readonly stopFrameWatch: () => void;
  private publishedView = "";
  private publishedEscape = false;
  private publishQueued = false;
  private disposed = false;

  constructor(
    private readonly panelId: string,
    mount: EngineMountRequest,
    private readonly services: ChartRuntimeServices,
    realm: WorkerPageRealm,
    private readonly send: (event: Untagged<EngineWorkerEvent>) => void,
  ) {
    this.surface = new WorkerPanelSurface(realm, panelId, mount, send);
    this.model = this.createModel();
    this.handle = mountChartRuntime(
      this.surface,
      mount.state,
      services,
      panelId,
      this.model,
      (state) => this.send({ type: "state", panelId, state }),
    );
    // Last, so that a mount that throws leaves nothing behind that still runs on every frame (CE #864).
    this.stopFrameWatch = realm.onFrameDone(() => this.publish());
  }

  header(command: EngineHeaderCommand): void {
    const commands = this.model.indicatorHeaders.commands;
    if (!commands) return;
    switch (command.command) {
      case "move": commands.move(command.id, command.direction); return;
      case "openSettings": commands.openSettings(command.id, null); return;
      case "toggleCollapsed":
      case "toggleVisible":
      case "remove": commands[command.command](command.id); return;
      case "resizeStart": commands.beginResize(dragStart(command.clientY), command.id); return;
      case "resizeMove": this.surface.dragPane(command.clientY); return;
      case "resizeEnd": this.surface.endPaneDrag(); return;
      default: commands[command.command]();
    }
  }

  /**
   * Tells the page what changed outside the canvases; most frames change nothing. Never throws: it
   * runs after every chart's frame, and one chart's failure is not the others' (CE #864).
   */
  publish(): void {
    if (this.disposed) return;
    try {
      this.publishChanges();
    } catch (error) {
      this.send({ type: "error", panelId: this.panelId, message: errorText(error) });
    }
  }

  private publishChanges(): void {
    const { historyOverlay, historyBackground, indicatorHeaders } = this.model;
    const { layer, panes, resizable, lastRemovedTitle } = indicatorHeaders;
    const view: EngineSurfaceView = { historyOverlay, historyBackground, headers: { layer, panes, resizable, lastRemovedTitle } };
    const text = JSON.stringify(view);
    if (text !== this.publishedView) {
      this.publishedView = text;
      this.send({ type: "surface", panelId: this.panelId, view });
    }
    const { drawings } = this.services.getAnalysisContext();
    const acts = drawings.activeTool !== null || drawings.getSelectedIds().length > 0;
    if (acts !== this.publishedEscape) {
      this.publishedEscape = acts;
      this.send({ type: "escape", panelId: this.panelId, acts });
    }
  }

  dispose(): void {
    // What the runtime resets on its way out is no news; the next chart may have the same id.
    this.disposed = true;
    this.stopFrameWatch();
    this.handle.dispose();
  }

  private createModel(): ChartSurfaceModel {
    let status: ChartSurfaceStatus = "loading";
    let historyOverlay = false;
    let historyBackground = false;
    const { panelId, send } = this;
    const queue = (): void => this.queuePublish();
    return {
      get status() { return status; },
      set status(next) {
        if (next === status) return;
        status = next;
        send({ type: "status", panelId, status });
      },
      get historyOverlay() { return historyOverlay; },
      set historyOverlay(next) {
        historyOverlay = next;
        queue();
      },
      get historyBackground() { return historyBackground; },
      set historyBackground(next) {
        historyBackground = next;
        queue();
      },
      indicatorHeaders: createIndicatorPaneHeadersModel(),
    };
  }

  /** The history cover must not wait for a frame: a hidden page draws none. */
  private queuePublish(): void {
    if (this.publishQueued) return;
    this.publishQueued = true;
    queueMicrotask(() => {
      this.publishQueued = false;
      this.publish();
    });
  }
}

/** Whether an input command can be handled and answered: events, the last of them with its number. */
function isInputBatch(events: unknown): boolean {
  return Array.isArray(events) && typeof (events[events.length - 1] as { seq?: unknown } | undefined)?.seq === "number";
}

/** The page starts a header drag only for the primary button and follows the pointer itself. */
function dragStart(clientY: number): PaneDragStart {
  return { button: 0, clientY, pointerId: 0, currentTarget: null, preventDefault: () => undefined, stopPropagation: () => undefined };
}

export function startChartEngineWorker(options: EngineWorkerOptions): void {
  const scope = options.scope ?? (globalThis as unknown as EngineWorkerScope);
  const panels = new Map<string, EnginePanel>();
  let realm: WorkerPageRealm | null = null;

  const post = (event: Untagged<EngineWorkerEvent>): void => {
    scope.postMessage({ channel: ENGINE_WORKER_CHANNEL, ...event });
  };
  const report = (panelId: string | null, error: unknown): void => post({ type: "error", panelId, message: errorText(error) });
  const send = (event: Untagged<EngineWorkerEvent>): void => {
    try {
      post(event);
    } catch (error) {
      // Something in the message cannot be cloned; the page has to hear at least that.
      report("panelId" in event ? event.panelId : null, error);
    }
  };

  const mount = (panelId: string, request: EngineMountRequest): void => {
    if (!realm) throw new Error("the page has to describe itself before it mounts a chart");
    if (panels.has(panelId)) throw new Error(`a chart is already mounted under ${panelId}`);
    const services = options.services({ panelId, state: request.state, hostData: request.hostData });
    panels.set(panelId, new EnginePanel(panelId, request, services, realm, send));
  };

  const run = (command: EngineWorkerCommand): void => {
    if (command.type === "page") {
      if (!isValidEnginePageState(command.page)) throw new TypeError("invalid page state");
      if (realm) realm.update(command.page);
      else installPageRealm(realm = new WorkerPageRealm(command.page, scope));
      return;
    }
    if (command.type === "ping") {
      send({ type: "pong", id: command.id });
      return;
    }
    const { panelId } = command;
    if (command.type === "mount") {
      try {
        mount(panelId, command.mount);
      } catch (error) {
        report(panelId, error);
        send({ type: "status", panelId, status: "failed" });
      }
      return;
    }
    const panel = panels.get(panelId);
    if (command.type === "dispose") {
      panels.delete(panelId);
      try {
        panel?.dispose();
      } finally {
        send({ type: "disposed", panelId });
      }
      return;
    }
    if (!panel) return;
    const { surface } = panel;
    switch (command.type) {
      case "box": surface.setBox(command.box); return;
      case "in-view": surface.setInView(command.inView); return;
      case "spare": surface.addSpare(command.canvas); return;
      case "header": panel.header(command.command); panel.publish(); return;
      case "settings": surface.answerSettings(command.token, command.answer); panel.publish(); return;
      case "input":
        // Without an event there is no `seq` to answer with (CE #862).
        if (!isInputBatch(command.events)) throw new Error("an input command needs at least one event");
        for (const event of command.events) {
          try {
            surface.inputSurface.handle(event);
          } catch (error) {
            // One event that failed must not take the ones after it, or the page's queue, with it.
            report(panelId, error);
          }
        }
        panel.publish();
        send({ type: "input-done", panelId, seq: command.events[command.events.length - 1].seq });
    }
  };

  scope.addEventListener("message", (event) => {
    const { data } = event;
    if (!isEngineMessage(data)) return;
    try {
      run(data as EngineWorkerCommand);
    } catch (error) {
      // A command that is broken or fails concerns its own chart, not the worker's others (CE #862).
      const { panelId } = data as { panelId?: unknown };
      report(typeof panelId === "string" ? panelId : null, error);
    }
  });
  // Uncaught errors reach the page as the worker's own error event; rejections do not.
  scope.addEventListener("unhandledrejection", (event) => report(null, event.reason));
  send({ type: "ready" });
}
