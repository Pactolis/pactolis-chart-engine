/**
 * The frame clock of the charts in a worker (CE #848). A browser tells the page about a pointer at
 * the very start of a frame; by the time the message is here, the worker's own callback of that
 * frame may have run, and a drawing that waits for the next one is a frame late. So input that
 * waits to be drawn is drawn as soon as it is handled, still at most once per frame:
 *
 * - The callbacks that wait run with the first input of a frame, unless they ran in it already.
 * - While input keeps coming, a frame that has only other work to draw gives the input a moment to
 *   arrive, so that both are drawn together instead of the input a frame later.
 *
 * Without input this is the browser's own `requestAnimationFrame`.
 */
import type { FrameSource } from "../../../core/surface/surfaceRealm.js";

/** The longest a frame waits for input that is probably on its way. */
const MAX_HOLD_MS = 4;
const HOLD_SHARE = 0.25;
/** Input counts as still coming for this many frames after the last one. */
const RECENT_FRAMES = 1.5;
const USUAL_FRAME_MS = 1000 / 60;
/** Longer gaps are pauses, not frames. */
const MAX_FRAME_MS = 50;

export class EngineWorkerFrames implements FrameSource {
  private readonly callbacks = new Map<number, (timestamp: number) => void>();
  private lastHandle = 0;
  private request: number | null = null;
  /** When the current frame began, as the browser reported it. */
  private frameStart = 0;
  private frameMs = USUAL_FRAME_MS;
  /** When the callbacks ran in the current frame; null while they still may. */
  private ranAt: number | null = null;
  private inputAt = -Infinity;
  private hold: ReturnType<typeof setTimeout> | null = null;

  /** `afterFrame` runs after the callbacks of a frame. */
  constructor(private readonly scope: FrameSource, private readonly afterFrame: () => void) {}

  requestAnimationFrame(callback: (timestamp: number) => void): number {
    this.callbacks.set(++this.lastHandle, callback);
    this.requestFrame();
    return this.lastHandle;
  }

  cancelAnimationFrame(handle: number): void {
    this.callbacks.delete(handle);
    if (this.callbacks.size > 0) return;
    this.endHold();
    if (this.request === null) return;
    this.scope.cancelAnimationFrame(this.request);
    this.request = null;
  }

  /** The engine has handled input; what it asked to draw need not wait for the next frame. */
  inputHandled(): void {
    this.inputAt = performance.now();
    if (this.callbacks.size > 0 && this.ranAt === null) this.run();
  }

  private requestFrame(): void {
    this.request ??= this.scope.requestAnimationFrame(this.onFrame);
  }

  private readonly onFrame = (timestamp: number): void => {
    this.request = null;
    if (this.ranAt !== null && timestamp <= this.ranAt) {
      // Asked for within a frame, the browser may report that same frame, and it has been drawn.
      this.requestFrame();
      return;
    }
    const sinceLast = timestamp - this.frameStart;
    if (sinceLast > 0 && sinceLast <= MAX_FRAME_MS) this.frameMs = sinceLast;
    this.frameStart = timestamp;
    this.ranAt = null;
    if (this.callbacks.size === 0) return;
    const inputIsNear = this.inputAt < timestamp && timestamp - this.inputAt < this.frameMs * RECENT_FRAMES;
    if (this.hold !== null || !inputIsNear) {
      this.run();
      return;
    }
    this.hold = setTimeout(() => this.run(), Math.min(MAX_HOLD_MS, this.frameMs * HOLD_SHARE));
    // Should the timer be late, the next frame does not wait again.
    this.requestFrame();
  };

  private run(): void {
    this.endHold();
    this.ranAt = performance.now();
    const due = [...this.callbacks];
    let failed = false;
    let failure: unknown;
    for (const [handle, callback] of due) {
      // One of the callbacks before it may have cancelled it.
      if (!this.callbacks.delete(handle)) continue;
      try {
        callback(this.frameStart);
      } catch (error) {
        if (!failed) failure = error;
        failed = true;
      }
    }
    // Tells when the next frame begins, so that its first input is drawn at once, too.
    if (this.ranAt - this.inputAt < this.frameMs * RECENT_FRAMES) this.requestFrame();
    this.afterFrame();
    if (failed) throw failure;
  }

  private endHold(): void {
    if (this.hold !== null) clearTimeout(this.hold);
    this.hold = null;
  }
}
