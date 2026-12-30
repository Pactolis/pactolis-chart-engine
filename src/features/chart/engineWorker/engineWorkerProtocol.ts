/**
 * Messages between a page and the worker its charts run in (CE #842): input, surface, output
 * events and life cycle. Reading chart state, commands and data services are not here; that
 * contract is CE #843, and until then a worker brings its own services.
 *
 * Everything is plain data, so both sides can be tested without a browser.
 */
import type { ChartPanelState } from "../../../core/chartPanelState.js";
import type { DevicePixelBox } from "../../../core/surface/surfaceRealm.js";
import type { IndicatorPaneHeaderLayer, IndicatorPaneHeaderView } from "../../indicators/indicatorPaneHeaders.js";
import type { IndicatorSettingsModalCloseReason, IndicatorSettingsModalDismissDetail, IndicatorSettingsModalRequestDetail } from "../../indicators/indicatorSettingsModalContract.js";
import type { IndicatorSettings } from "../../indicators/types.js";
import type { ChartPanelMaximizeAction, ChartPanelMaximizeState } from "../chartPanelFocus.js";
import type { ChartCanvasRect, ShortcutOwner } from "../chartPanelSurface.js";
import type { ChartSurfaceStatus } from "../chartSurfaceModel.js";

/** Marks engine messages, so a host can use the same worker for messages of its own. */
export const ENGINE_WORKER_CHANNEL = "pactolis-chart-engine";

/** Facts of the window every chart of one worker is shown in. */
export interface EnginePageState {
  readonly visibilityState: DocumentVisibilityState;
  readonly devicePixelRatio: number;
  /** The page's query string: GPU settings can be overridden there. */
  readonly search: string;
  readonly coarsePointer: boolean;
}

/** Size of the panel a chart fills, in CSS pixels and, when the browser knows it, in physical ones. */
export interface EnginePanelBox {
  readonly width: number;
  readonly height: number;
  readonly devicePixels: DevicePixelBox | null;
}

/** A canvas handed over to the worker. The page keeps the element and finds it by this id. */
export interface EngineCanvas {
  readonly id: number;
  readonly canvas: OffscreenCanvas;
}

export type EnginePointerEventType =
  | "pointerenter" | "pointermove" | "pointerleave" | "pointerdown" | "pointerup" | "pointercancel"
  | "lostpointercapture" | "wheel" | "contextmenu" | "dblclick";

interface EngineInputBase {
  /** Order the page saw the events in, per chart. */
  readonly seq: number;
  /** When the event happened, in milliseconds since the epoch: both sides can read this clock. */
  readonly time: number;
  /** The canvas box, sent when it changed since the last event. */
  readonly rect?: ChartCanvasRect;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  /** Whether the hosting panel can be or is maximized; sent where the engine asks for it. */
  readonly maximize?: ChartPanelMaximizeState;
}

export interface EnginePointerInput extends EngineInputBase {
  readonly type: EnginePointerEventType;
  /** False for a pointer released outside the chart it was pressed on. */
  readonly onCanvas: boolean;
  readonly clientX: number;
  readonly clientY: number;
  readonly button: number;
  readonly buttons: number;
  readonly pointerId: number;
  readonly pointerType: string;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaMode: number;
  /** Positions the browser or the page merged into this move, oldest first: x, y, time. */
  readonly coalesced?: readonly (readonly [x: number, y: number, time: number])[];
}

export interface EngineKeyInput extends EngineInputBase {
  readonly type: "keydown" | "keyup";
  readonly onCanvas: boolean;
  readonly key: string;
  readonly typing: boolean;
  readonly owner: ShortcutOwner;
}

export interface EngineBlurInput extends EngineInputBase {
  readonly type: "blur";
}

/** An action the host's menu sent back to the chart. */
export interface EngineOverlayActionInput extends EngineInputBase {
  readonly type: "overlay-action";
  readonly detail: unknown;
}

export type EngineInput = EnginePointerInput | EngineKeyInput | EngineBlurInput | EngineOverlayActionInput;

/** What an indicator pane header on the page asks the engine to do. */
export type EngineHeaderCommand =
  | { readonly command: "toggleCollapsed" | "toggleVisible" | "openSettings" | "remove"; readonly id: string }
  | { readonly command: "move"; readonly id: string; readonly direction: -1 | 1 }
  | { readonly command: "refresh" | "undoRemove" | "dismissUndo" }
  | { readonly command: "resizeStart"; readonly id: string; readonly clientY: number }
  | { readonly command: "resizeMove"; readonly clientY: number }
  | { readonly command: "resizeEnd" };

export type EngineSettingsAction =
  | { readonly action: "preview" | "save"; readonly settings: IndicatorSettings }
  | { readonly action: "close"; readonly reason: IndicatorSettingsModalCloseReason };

export interface EngineMountRequest {
  readonly state: ChartPanelState;
  readonly gpu: EngineCanvas;
  readonly annotation: EngineCanvas;
  readonly interaction: EngineCanvas;
  /** Canvases that can take the GPU scene canvas's place after a lost context or another backend. */
  readonly spares: readonly EngineCanvas[];
  readonly box: EnginePanelBox;
  readonly rect: ChartCanvasRect;
  readonly inView: boolean;
  /** Passed on to the worker's own services; anything that can be cloned. */
  readonly hostData?: unknown;
}

type Tagged<T> = { readonly channel: typeof ENGINE_WORKER_CHANNEL } & T;

export type EngineWorkerCommand = Tagged<
  | { readonly type: "page"; readonly page: EnginePageState }
  | { readonly type: "ping"; readonly id: number }
  | { readonly type: "mount"; readonly panelId: string; readonly mount: EngineMountRequest }
  | { readonly type: "box"; readonly panelId: string; readonly box: EnginePanelBox }
  | { readonly type: "in-view"; readonly panelId: string; readonly inView: boolean }
  | { readonly type: "input"; readonly panelId: string; readonly events: readonly EngineInput[] }
  | { readonly type: "header"; readonly panelId: string; readonly command: EngineHeaderCommand }
  | { readonly type: "settings"; readonly panelId: string; readonly token: number; readonly answer: EngineSettingsAction }
  | { readonly type: "spare"; readonly panelId: string; readonly canvas: EngineCanvas }
  | { readonly type: "dispose"; readonly panelId: string }
>;

export interface EngineSurfaceView {
  readonly historyOverlay: boolean;
  readonly historyBackground: boolean;
  readonly headers: {
    readonly layer: IndicatorPaneHeaderLayer;
    readonly panes: readonly IndicatorPaneHeaderView[];
    readonly resizable: boolean;
    readonly lastRemovedTitle: string;
  };
}

/** The settings request without its callbacks; the page adds its own, which answer by `token`. */
export type EngineSettingsRequest = Omit<IndicatorSettingsModalRequestDetail, "trigger" | "restoreFocus" | "commands">;

export type EngineWorkerEvent = Tagged<
  | { readonly type: "ready" }
  | { readonly type: "pong"; readonly id: number }
  | { readonly type: "error"; readonly panelId: string | null; readonly message: string }
  | { readonly type: "status"; readonly panelId: string; readonly status: ChartSurfaceStatus }
  | { readonly type: "disposed"; readonly panelId: string }
  | { readonly type: "surface"; readonly panelId: string; readonly view: EngineSurfaceView }
  | { readonly type: "hook"; readonly panelId: string; readonly attributes: Readonly<Record<string, string>> }
  | { readonly type: "label"; readonly panelId: string; readonly market: string; readonly timeframe: string }
  | { readonly type: "cursor"; readonly panelId: string; readonly cursor: string }
  /**
   * Whether Escape would put a tool away or clear a selection. The other answers to the browser
   * follow from the event alone; this one depends on the engine, which keeps the page informed.
   */
  | { readonly type: "escape"; readonly panelId: string; readonly acts: boolean }
  /** `press` is the `seq` of the pointerdown this is about, so a late answer cannot touch the next press. */
  | { readonly type: "capture"; readonly panelId: string; readonly pointerId: number; readonly press: number; readonly captured: boolean }
  | { readonly type: "focus"; readonly panelId: string }
  | { readonly type: "event"; readonly panelId: string; readonly name: string; readonly detail: unknown }
  | { readonly type: "maximize"; readonly panelId: string; readonly action: ChartPanelMaximizeAction }
  | { readonly type: "settings-request"; readonly panelId: string; readonly request: EngineSettingsRequest }
  | { readonly type: "settings-dismiss"; readonly panelId: string; readonly dismiss: IndicatorSettingsModalDismissDetail }
  | { readonly type: "scene-canvas"; readonly panelId: string; readonly canvasId: number }
  | { readonly type: "spare-needed"; readonly panelId: string }
  | { readonly type: "state"; readonly panelId: string; readonly state: ChartPanelState }
  | { readonly type: "input-done"; readonly panelId: string; readonly seq: number }
>;

/** Drops the tag from one side of the contract, for callers that add it when they send. */
export type Untagged<T> = T extends unknown ? Omit<T, "channel"> : never;

export function isEngineMessage(data: unknown): data is { channel: typeof ENGINE_WORKER_CHANNEL; type: string } {
  return typeof data === "object" && data !== null && (data as { channel?: unknown }).channel === ENGINE_WORKER_CHANNEL;
}
