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
 * Without input the callbacks run when `requestAnimationFrame` would run them. So they do for a
 * while after a late frame: a worker that cannot keep up gains nothing from drawing out of step,
 * and every frame it misses would come later still.
 */
import type { FrameSource } from "../../../core/surface/surfaceRealm.js";

/** The longest a frame waits for input that is probably on its way. */
const MAX_HOLD_MS = 4;
const HOLD_SHARE = 0.25;
/** Input counts as still coming for this many frames after the last one. */
const RECENT_FRAMES = 1.5;
/** A frame is taken to be no longer than this; a slower display is drawn to in step. */
const USUAL_FRAME_MS = 1000 / 60;
const SHORTEST_FRAME_MS = 1000 / 240;
/** A frame that takes this many times longer to come is late; it and those after it are drawn in step. */
const LATE_FRAMES = 1.25;
const FRAMES_IN_STEP = 10;

export class EngineWorkerFrames implements FrameSource {
  private readonly callbacks = new Map<number, (timestamp: number) => void>();
  private lastHandle = 0;
  private request: number | null = null;
  private requestedAt = 0;
  /** Frames still to draw in step after a late one. */
  private inStep = 0;
  /** When the current frame began, as the browser reported it. */
  private frameStart = 0;
  private frameMs = USUAL_FRAME_MS;
  /**
   * When the drawing of the current frame was due: the start of the frame, or the input it was drawn
   * with. Null while it has none. Not when it really ran, which on a busy worker can be much later.
   */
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
    // After a drawing the request also says when the next frame may be drawn; it stays.
    if (this.request === null || this.ranAt !== null) return;
    this.scope.cancelAnimationFrame(this.request);
    this.request = null;
  }

  /** The engine has handled input; what it asked to draw need not wait for the next frame. */
  inputHandled(): void {
    this.inputAt = performance.now();
    if (this.callbacks.size > 0 && this.ranAt === null && this.inStep === 0) this.run(this.inputAt);
  }

  private requestFrame(): void {
    if (this.request !== null) return;
    this.requestedAt = performance.now();
    this.request = this.scope.requestAnimationFrame(this.onFrame);
  }

  private readonly onFrame = (timestamp: number): void => {
    this.request = null;
    if (this.ranAt !== null && timestamp <= this.ranAt) {
      // Asked for within a frame, the browser may report that same frame, and it has been drawn.
      this.requestFrame();
      return;
    }
    this.noteFrame(timestamp);
    this.ranAt = null;
    if (this.callbacks.size === 0) return;
    const inputIsNear = this.inputAt < timestamp && timestamp - this.inputAt < this.frameMs * RECENT_FRAMES;
    if (this.hold !== null || this.inStep > 0 || !inputIsNear) {
      this.run(timestamp);
      return;
    }
    this.hold = setTimeout(() => this.run(timestamp), Math.min(MAX_HOLD_MS, this.frameMs * HOLD_SHARE));
    // Should the timer be late, the next frame does not wait again.
    this.requestFrame();
  };

  /** Learns how long a frame is here, and whether this one came late. */
  private noteFrame(timestamp: number): void {
    const sinceLast = timestamp - this.frameStart;
    // From the start of the last drawing, or, with none in the last frame, from when it was asked for.
    if (timestamp - (this.ranAt ?? this.requestedAt) > this.frameMs * LATE_FRAMES) this.inStep = FRAMES_IN_STEP;
    else if (this.inStep > 0) this.inStep -= 1;
    if (sinceLast >= SHORTEST_FRAME_MS) this.frameMs = Math.min(sinceLast, this.frameMs * 1.01, USUAL_FRAME_MS);
    this.frameStart = timestamp;
  }

  private run(due: number): void {
    this.endHold();
    this.ranAt = due;
    const waiting = [...this.callbacks];
    let failed = false;
    let failure: unknown;
    for (const [handle, callback] of waiting) {
      // One of the callbacks before it may have cancelled it.
      if (!this.callbacks.delete(handle)) continue;
      try {
        callback(this.frameStart);
      } catch (error) {
        if (!failed) failure = error;
        failed = true;
      }
    }
    // One more, even with nothing left to draw: it tells when the next frame may be drawn.
    this.requestFrame();
    this.afterFrame();
    if (failed) throw failure;
  }

  private endHold(): void {
    if (this.hold !== null) clearTimeout(this.hold);
    this.hold = null;
  }
}
