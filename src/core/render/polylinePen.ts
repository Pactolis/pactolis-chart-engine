/**
 * Paints the lines of one indicator (CE #757). A Canvas2D `stroke()` of a long line thicker than
 * one pixel took 0.8 ms on an integrated GPU, so 16 indicators took 30 ms of every frame. The pen
 * collects the lines, draws them together with WebGL and copies the result into the canvas. Where
 * WebGL is missing or emulated it strokes each line as it comes.
 */
export interface PolylinePen {
  /** Starts a line in this colour; width is in CSS pixels. */
  begin(color: string, width: number): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  end(): void;
  /** Puts collected lines on the canvas. Call it before anything that has to cover them. */
  flush(): void;
}

/** CSS-pixel rectangle outside which lines need not be painted. */
export interface PenBounds { left: number; top: number; width: number; height: number }

let glPens: typeof import("./polylinePenGl.js") | null = null;
let loading: Promise<void> | null = null;
let nativeOnly = false;
let allowSoftware = false;
let backend: "webgl2" | "canvas2d" | null = null;

/** Loads the WebGL part once, when the first line is drawn. Without it lines are stroked natively. */
function loadGlPens(): Promise<void> {
  return loading ??= import("./polylinePenGl.js").then((module) => { glPens = module; }, () => {});
}

/**
 * For tests and measurements: draw every line natively, or accept an emulated WebGL. Starts over
 * with a new WebGL context, and resolves when the next pen can use it.
 */
export async function configurePolylinePen(options: { native?: boolean; allowSoftware?: boolean }): Promise<void> {
  nativeOnly = options.native ?? false;
  allowSoftware = options.allowSoftware ?? false;
  backend = null;
  await loadGlPens();
  glPens?.resetWebGlPens();
}

/** Whether the last pen could use WebGL; null before the first one. */
export function polylinePenBackend(): "webgl2" | "canvas2d" | null { return backend; }

/** Strokes each line as it comes. */
export class NativePen implements PolylinePen {
  constructor(protected readonly ctx: CanvasRenderingContext2D) {}

  begin(color: string, width: number): void {
    this.ctx.strokeStyle = color;
    this.ctx.lineWidth = width;
    this.ctx.beginPath();
  }
  moveTo(x: number, y: number): void { this.ctx.moveTo(x, y); }
  lineTo(x: number, y: number): void { this.ctx.lineTo(x, y); }
  end(): void { this.ctx.stroke(); }
  flush(): void {}
}

/** A pen for `ctx` with its current transform, opacity, clip, joins and caps. */
export function openPolylinePen(ctx: CanvasRenderingContext2D, bounds?: PenBounds): PolylinePen {
  const transform = ctx.getTransform?.();
  const upright = transform && transform.a > 0 && transform.a === transform.d && transform.b === 0 && transform.c === 0;
  if (!upright || ctx.globalAlpha !== 1 || !ctx.canvas || typeof ctx.drawImage !== "function") return new NativePen(ctx);
  if (!glPens && !nativeOnly) void loadGlPens();
  const pen = nativeOnly ? null : glPens?.openWebGlPen(ctx, transform, allowSoftware, bounds);
  backend = pen ? "webgl2" : "canvas2d";
  return pen ?? new NativePen(ctx);
}
