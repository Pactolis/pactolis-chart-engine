/** The page side of the indicator surface; part of the surface boundary (CE #842). */
import { customEventFor } from "../../core/surface/domSurface.js";
import {
  INDICATOR_SETTINGS_MODAL_DISMISS_EVENT,
  INDICATOR_SETTINGS_MODAL_REQUEST_EVENT,
} from "./indicatorSettingsModalContract.js";
import type { IndicatorSurface } from "./indicatorSurface.js";

export function domIndicatorSurface(
  { ownerDocument, root }: { ownerDocument?: Document; root?: HTMLElement },
): IndicatorSurface {
  const settingsTrigger = (instanceId: string, fallback: HTMLElement | null): HTMLElement | null => {
    if (!root || !ownerDocument) return null;
    for (const candidate of root.querySelectorAll<HTMLElement>("[data-indicator-settings-trigger]")) {
      if (candidate.dataset.indicatorSettingsTrigger === instanceId) return candidate;
    }
    return fallback?.ownerDocument === ownerDocument ? fallback : null;
  };
  return {
    owner: ownerDocument ?? null,
    rootHeight: () => root ? root.getBoundingClientRect().height : null,
    paneDrag(event) {
      const target = (typeof HTMLElement !== "undefined" && event.currentTarget instanceof HTMLElement)
        ? event.currentTarget
        : null;
      const doc = target?.ownerDocument ?? root?.ownerDocument ?? ownerDocument;
      if (!doc) return null;
      const win = doc.defaultView;
      let stop = (): void => undefined;
      return {
        follow(onMove, onEnd) {
          try { target?.setPointerCapture(event.pointerId); } catch { /* synthetic/browser edge case */ }
          const move = (e: PointerEvent): void => onMove(e.clientY);
          stop = () => {
            doc.removeEventListener("pointermove", move);
            doc.removeEventListener("pointerup", onEnd);
            win?.removeEventListener("pointerup", onEnd);
          };
          doc.addEventListener("pointermove", move);
          doc.addEventListener("pointerup", onEnd, { once: true });
          win?.addEventListener("pointerup", onEnd, { once: true });
        },
        stop: () => stop(),
      };
    },
    liveTrigger: (trigger) => trigger?.ownerDocument === ownerDocument ? trigger : null,
    restoreSettingsFocus(instanceId, trigger) {
      const current = settingsTrigger(instanceId, trigger);
      if (current?.isConnected && !current.matches(":disabled")) current.focus({ preventScroll: true });
    },
    requestSettings(detail) {
      if (!ownerDocument) return null;
      const event = customEventFor(ownerDocument, INDICATOR_SETTINGS_MODAL_REQUEST_EVENT, { bubbles: false, cancelable: true, detail });
      if (!event) return null;
      ownerDocument.dispatchEvent(event);
      return event.defaultPrevented;
    },
    dismissSettings(detail) {
      if (!ownerDocument) return;
      const event = customEventFor(ownerDocument, INDICATOR_SETTINGS_MODAL_DISMISS_EVENT, { bubbles: false, cancelable: true, detail });
      if (event) ownerDocument.dispatchEvent(event);
    },
  };
}
