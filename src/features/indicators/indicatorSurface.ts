/**
 * What the indicator manager needs from the place its headers live in (CE #842): the settings
 * dialog, the header drag and the room the panes may use. `indicatorDomSurface.ts` answers from
 * the page, the engine worker answers through messages.
 */
import type {
  IndicatorSettingsModalDismissDetail,
  IndicatorSettingsModalRequestDetail,
} from "./indicatorSettingsModalContract.js";

/** The parts of a pointer event a header resize starts from. */
export type PaneDragStart = Pick<PointerEvent, "button" | "clientY" | "pointerId" | "currentTarget" | "preventDefault" | "stopPropagation">;

export interface PaneDrag {
  /** Follows the pointer until it is released; `onEnd` may run more than once. */
  follow(onMove: (clientY: number) => void, onEnd: () => void): void;
  stop(): void;
}

export interface IndicatorSurface {
  /** Identity of the window the headers are in; null when there is none to talk to. */
  readonly owner: object | null;
  /** Height the panes and the main chart share; null when it is unknown. */
  rootHeight(): number | null;
  paneDrag(event: PaneDragStart): PaneDrag | null;
  /** The element that opened the settings, when it still belongs to this window. */
  liveTrigger(trigger: HTMLElement | null): HTMLElement | null;
  /** Gives focus back to the settings button of an indicator after its dialog closed. */
  restoreSettingsFocus(instanceId: string, trigger: HTMLElement | null): void;
  /** Asks the host to open its dialog. False when no host took it, null when it could not be asked. */
  requestSettings(detail: IndicatorSettingsModalRequestDetail): boolean | null;
  dismissSettings(detail: IndicatorSettingsModalDismissDetail): void;
}
