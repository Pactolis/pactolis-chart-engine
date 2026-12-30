/**
 * Keeps input in order on its way to the worker (CE #842). One batch is under way at a time; what
 * happens meanwhile waits, and only there are moves and wheel steps merged, as a browser merges
 * them for a busy page. Presses, releases, cancels and keys are never merged or dropped, and
 * nothing is merged across them.
 */
import { isWithinWheelStep } from "../wheelPolicy.js";
import type { EngineInput, EnginePointerInput } from "./engineWorkerProtocol.js";

const sameModifiers = (a: EngineInput, b: EngineInput): boolean =>
  a.altKey === b.altKey && a.shiftKey === b.shiftKey && a.ctrlKey === b.ctrlKey && a.metaKey === b.metaKey;

/** The event that stands for both, or null when they must stay apart. */
export function mergeInput(earlier: EngineInput, later: EngineInput): EnginePointerInput | null {
  if (earlier.type !== later.type || !sameModifiers(earlier, later)) return null;
  const rect = later.rect ?? earlier.rect;
  if (later.type === "pointermove") {
    const first = earlier as EnginePointerInput;
    if (first.pointerId !== later.pointerId || first.buttons !== later.buttons || first.pointerType !== later.pointerType) return null;
    return {
      ...later,
      ...(rect ? { rect } : {}),
      coalesced: [
        ...(first.coalesced ?? [[first.clientX, first.clientY, first.time] as const]),
        ...(later.coalesced ?? [[later.clientX, later.clientY, later.time] as const]),
      ],
    };
  }
  if (later.type === "wheel") {
    const first = earlier as EnginePointerInput;
    const { deltaMode } = later;
    const sum = { deltaMode, deltaX: first.deltaX + later.deltaX, deltaY: first.deltaY + later.deltaY };
    // The notches of a mouse wheel stay apart: the engine turns each into one zoom step.
    if (first.deltaMode !== deltaMode || ![first, later, sum].every(isWithinWheelStep)) return null;
    return { ...later, ...(rect ? { rect } : {}), ...sum };
  }
  return null;
}

export class EngineInputQueue {
  private waiting: EngineInput[] = [];
  private underWay: number | null = null;
  private closed = false;

  constructor(private readonly send: (events: readonly EngineInput[]) => void) {}

  push(event: EngineInput): void {
    if (this.closed) return;
    const last = this.waiting.at(-1);
    const merged = last ? mergeInput(last, event) : null;
    if (merged) this.waiting[this.waiting.length - 1] = merged;
    else this.waiting.push(event);
    this.flush();
  }

  /** The worker handled everything up to `seq`. */
  done(seq: number): void {
    if (this.underWay === null || seq < this.underWay) return;
    this.underWay = null;
    this.flush();
  }

  close(): void {
    this.closed = true;
    this.waiting = [];
  }

  private flush(): void {
    if (this.closed || this.underWay !== null || this.waiting.length === 0) return;
    const batch = this.waiting;
    this.waiting = [];
    this.underWay = batch[batch.length - 1].seq;
    this.send(batch);
  }
}
