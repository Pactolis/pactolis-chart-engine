import {
  createScratchCanvas,
  getCanvasOwnerDocument,
  getScratch2dContext,
  type CanvasTarget,
} from "../../gpu/canvasTarget.js";
import { MOVE_STREAK_DIRECT_THRESHOLD } from "../axisLayerCache.js";
import { ChartChange } from "../scene/chartScene.js";
import { CHART_RASTER_BUDGET } from "../sharedRasterBudget.js";

/** A pass names its semantic dependencies independently of its physical canvas. */
export interface ChartRenderPass {
  readonly id: string;
  readonly interests: ChartChange;
  readonly captureMain?: boolean;
}

const STATIC_ANNOTATION = ChartChange.All & ~(ChartChange.DataTail | ChartChange.Interaction);

export function isCachePreservingChange(changes: ChartChange): boolean {
  return changes !== ChartChange.None && (changes & ~(ChartChange.DataTail | ChartChange.Interaction)) === 0;
}
export function annotationPass(id: string, live = false): ChartRenderPass {
  if (live) return { id, interests: ChartChange.All };
  if (id === "closed-tpo") return { id, interests: STATIC_ANNOTATION, captureMain: true };
  return { id, interests: ["axis", "drawings", "strategy-levels", "naked-poc", "reference-levels", "book-profile", "closed-footprint-text"].includes(id)
    ? STATIC_ANNOTATION : ChartChange.All };
}

/**
 * Two bitmaps of a 1080p chart. A surface that does not fit is drawn directly, on purpose: at
 * twice the pixel ratio copying two full bitmaps took 19.6 ms of a live frame in software
 * rendering, against 0.9 ms for drawing the passes (CE #676).
 */
const MAX_RETAINED_BYTES = 16 * 1024 * 1024;
const MAX_STALE_FRAMES = 60;
interface Entry<T> { canvas: CanvasTarget; effects: T; key: string; valid: boolean; staleFrames: number }

/** Bounded per-overlay bitmaps; every non-tail change invalidates retained output. */
export class AnnotationPassCache<T> {
  private entries = new Map<string, Entry<T>>();
  private frameKey = "";
  private sameGeometry = false;
  /** Frames in a row in which the viewport or layout moved. */
  private moveStreak = 0;
  private bytes = 0;

  begin(changes: ChartChange, key: string): void {
    this.sameGeometry = key === this.frameKey;
    const moved = !this.sameGeometry && this.frameKey !== ""
      && (changes & (ChartChange.Viewport | ChartChange.Layout)) !== 0;
    this.moveStreak = moved ? this.moveStreak + 1 : 0;
    if (!isCachePreservingChange(changes) || !this.sameGeometry) {
      for (const entry of this.entries.values()) entry.valid = false;
    }
    for (const [id, entry] of this.entries) {
      if (entry.valid) {
        entry.staleFrames = 0;
        continue;
      }
      entry.staleFrames += 1;
      if (entry.staleFrames >= MAX_STALE_FRAMES) {
        this.release(id);
      }
    }
    this.frameKey = key;
  }

  /** Frees one pass's bitmap, for a pass that has nothing to draw. */
  release(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.bytes = Math.max(0, this.bytes - entry.canvas.width * entry.canvas.height * 4);
    entry.canvas.width = 0;
    entry.canvas.height = 0;
    this.entries.delete(id);
    CHART_RASTER_BUDGET.report(this, this.bytes);
  }

  clear(): void {
    for (const { canvas } of this.entries.values()) { canvas.width = 0; canvas.height = 0; }
    this.entries.clear();
    this.frameKey = "";
    this.sameGeometry = false;
    this.moveStreak = 0;
    this.bytes = 0;
    CHART_RASTER_BUDGET.report(this, 0);
  }

  render(ctx: CanvasRenderingContext2D, pass: ChartRenderPass, key: string,
    changes: ChartChange, draw: (target: CanvasRenderingContext2D) => T, replay: (effects: T) => void): "hit" | "miss" | false {
    const retained = this.entries.get(pass.id);
    if (changes === ChartChange.None || (pass.interests & ChartChange.DataTail) !== 0) {
      if (retained) retained.valid = false;
      return false;
    }
    if (isCachePreservingChange(changes) && (pass.interests & changes) === 0 && retained?.valid && retained.key === key) {
      retained.staleFrames = 0;
      replay(retained.effects);
      this.blit(ctx, retained.canvas);
      return "hit";
    }
    // A moving viewport cannot reuse a capture on the following frame, so the
    // first frame that stands still pays for it instead (CE #746). One-shot moves
    // are captured: live frames reuse them.
    if (this.moveStreak >= MOVE_STREAK_DIRECT_THRESHOLD || (pass.captureMain && !this.sameGeometry)) return false;
    const { canvas } = ctx;
    const required = canvas.width * canvas.height * 4;
    const previousBytes = retained ? retained.canvas.width * retained.canvas.height * 4 : 0;
    // Reserve one bitmap for the axis pass, which is last in scene order. At
    // high DPR, earlier static layers must not consume its whole cache budget.
    const reserve = pass.id === "axis" || this.entries.has("axis") ? 0 : required;
    const ownerDoc = getCanvasOwnerDocument(canvas);
    const canCreateScratch = Boolean(
      (ownerDoc && typeof ownerDoc.createElement === "function") || typeof OffscreenCanvas === "function",
    );
    if (!canCreateScratch || !ctx.getTransform || required + reserve > CHART_RASTER_BUDGET.allowance(this, MAX_RETAINED_BYTES) - this.bytes + previousBytes) return false;
    // Reuse each pass's own backing store during full/history frames. Repeated
    // streaming-history invalidations must not allocate fresh full-size canvases.
    const bitmap = retained?.canvas ?? createScratchCanvas(canvas.width, canvas.height, ownerDoc);
    if (!bitmap) return false;
    if (bitmap.width !== canvas.width) bitmap.width = canvas.width;
    if (bitmap.height !== canvas.height) bitmap.height = canvas.height;
    const target = getScratch2dContext(bitmap);
    if (!target) return false;
    target.setTransform(1, 0, 0, 1, 0, 0);
    target.clearRect(0, 0, bitmap.width, bitmap.height);
    let effects: T;
    if (pass.captureMain) {
      // This pass owns the initially empty surface. Capture the original paint
      // so text rasterization and fractional edges match the main context.
      effects = draw(ctx);
      target.drawImage(canvas, 0, 0);
    } else {
      const tx = ctx.getTransform();
      target.setTransform(tx.a, tx.b, tx.c, tx.d, tx.e, tx.f);
      effects = draw(target as CanvasRenderingContext2D);
      this.blit(ctx, bitmap);
    }
    this.entries.set(pass.id, { canvas: bitmap, effects, key, valid: true, staleFrames: 0 });
    this.bytes += required - previousBytes;
    CHART_RASTER_BUDGET.report(this, this.bytes);
    return "miss";
  }

  private blit(ctx: CanvasRenderingContext2D, bitmap: CanvasTarget): void {
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(bitmap, 0, 0);
    ctx.restore();
  }
}
