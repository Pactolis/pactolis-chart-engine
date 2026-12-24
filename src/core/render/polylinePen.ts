import { isSoftwareRendererName } from "../gpu/selectBackend.js";
import { createScratchCanvas, getCanvasOwnerDocument, type CanvasTarget } from "../gpu/canvasTarget.js";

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

/** Below this many segments the copy costs more than the strokes it replaces. */
const MIN_SEGMENTS = 64;
/** Ends of the segment, its width, and its colour as four bytes. */
const WORDS = 6;
const STRIDE = WORDS * 4;
const MAX_CONTEXTS = 3;
/** This many slow copies in a row mean the 2D canvas is not on the GPU and reads the pixels back. */
const SLOW_COPY_MS = 4;
const SLOW_COPY_LIMIT = 24;

const VERTEX = `#version 300 es
layout(location = 0) in vec4 a_ends;
layout(location = 1) in float a_width;
layout(location = 2) in vec4 a_color;
layout(location = 3) in vec4 a_before;
layout(location = 4) in vec4 a_after;
uniform vec2 u_origin;
uniform vec2 u_size;
flat out vec4 v_ends;
flat out float v_half;
flat out vec4 v_color;
flat out vec4 v_near;
flat out vec2 v_joined;
void main() {
  vec4 ends = a_ends - u_origin.xyxy;
  vec2 along = ends.zw - ends.xy;
  float len = length(along);
  vec2 dir = len > 0.0 ? along / len : vec2(1.0, 0.0);
  float reach = a_width * 0.5 + 1.0;
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vec2 at = ends.xy + dir * mix(-reach, len + reach, corner.x) + vec2(-dir.y, dir.x) * mix(-reach, reach, corner.y);
  v_ends = ends;
  v_half = a_width * 0.5;
  v_color = a_color;
  v_near = vec4(a_before.xy, a_after.zw) - u_origin.xyxy;
  v_joined = vec2(a_before.zw == a_ends.xy, a_after.xy == a_ends.zw);
  gl_Position = vec4(at / u_size * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
}`;

// Distance to the segment gives round joins and caps, like the canvas settings it replaces. A pixel
// that a joined segment is closer to is left to that one, or soft edges would be painted twice.
// Where both are about as close they both paint, so that rounding cannot leave a hole.
const FRAGMENT = `#version 300 es
precision highp float;
flat in vec4 v_ends;
flat in float v_half;
flat in vec4 v_color;
flat in vec4 v_near;
flat in vec2 v_joined;
uniform vec2 u_size;
out vec4 color;
float away(vec2 a, vec2 b) {
  // Not an interpolated position: that differs a little between the quads of joined segments.
  vec2 along = b - a, from = vec2(gl_FragCoord.x, u_size.y - gl_FragCoord.y) - a;
  return length(from - along * clamp(dot(from, along) / max(dot(along, along), 1e-8), 0.0, 1.0));
}
void main() {
  float own = away(v_ends.xy, v_ends.zw);
  if (v_joined.x > 0.0 && away(v_near.xy, v_ends.xy) < own + 0.002) discard;
  if (v_joined.y > 0.0 && away(v_ends.zw, v_near.zw) < own - 0.006) discard;
  color = v_color * clamp(v_half + 0.5 - own, 0.0, 1.0);
}`;

interface LineGl {
  readonly canvas: CanvasTarget;
  readonly gl: WebGL2RenderingContext;
  readonly origin: WebGLUniformLocation | null;
  readonly size: WebGLUniformLocation | null;
}

let shared: LineGl | null = null;
let contexts = 0;
let slowCopies = 0;
let softwareAllowed = false;
let nativeOnly = false;
let backend: "webgl2" | "canvas2d" | null = null;

// One recording buffer for the page: a pen is opened, filled and flushed within one draw call.
// The first record and the one after the last stay empty, as neighbours of the outer segments.
let floats = new Float32Array(1024 * WORDS);
let bytes = new Uint8Array(floats.buffer);

/** For tests and measurements: draw every line natively, or accept an emulated WebGL. */
export function configurePolylinePen(options: { native?: boolean; allowSoftware?: boolean }): void {
  nativeOnly = options.native ?? false;
  softwareAllowed = options.allowSoftware ?? false;
  shared?.gl.getExtension("WEBGL_lose_context")?.loseContext();
  shared = backend = null;
  contexts = slowCopies = 0;
}

/** Whether the last pen could use WebGL; null before the first one. */
export function polylinePenBackend(): "webgl2" | "canvas2d" | null { return backend; }

function createLineGl(doc: Document | null): LineGl | null {
  if (contexts >= MAX_CONTEXTS) return null;
  contexts++;
  try {
    const canvas = createScratchCanvas(1, 1, doc);
    const gl = canvas?.getContext("webgl2", {
      antialias: false, depth: false, failIfMajorPerformanceCaveat: !softwareAllowed,
    }) as WebGL2RenderingContext | null;
    const program = gl?.createProgram?.();
    if (!canvas || !gl || !program) return noWebGl();
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    if (!softwareAllowed && info && isSoftwareRendererName(String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)))) return noWebGl();
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
      const shader = gl.createShader(type);
      if (!shader) return noWebGl();
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return noWebGl();
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    // Each segment also reads the ends of the one before and the one after it in the buffer.
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, STRIDE, STRIDE);
    gl.vertexAttribPointer(1, 1, gl.FLOAT, false, STRIDE, STRIDE + 16);
    gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, STRIDE, STRIDE + 20);
    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, STRIDE, 0);
    gl.vertexAttribPointer(4, 4, gl.FLOAT, false, STRIDE, 2 * STRIDE);
    for (const at of [0, 1, 2, 3, 4]) {
      gl.enableVertexAttribArray(at);
      gl.vertexAttribDivisor(at, 1);
    }
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    return { canvas, gl, origin: gl.getUniformLocation(program, "u_origin"), size: gl.getUniformLocation(program, "u_size") };
  } catch {
    return noWebGl();
  }
}

/** Asking again would give the same answer, unlike after a lost context. */
function noWebGl(): null {
  contexts = MAX_CONTEXTS;
  return null;
}

function lineGl(ctx: CanvasRenderingContext2D): LineGl | null {
  if (nativeOnly || (slowCopies >= SLOW_COPY_LIMIT && !softwareAllowed)) return null;
  if (shared?.gl.isContextLost()) shared = null;
  return shared ??= createLineGl(getCanvasOwnerDocument(ctx.canvas));
}

class NativePen implements PolylinePen {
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

const colors = new Map<string, readonly [number, number, number] | null>();

/** The colour's bytes, or null when it is translucent: overlapping segments would show. */
function opaqueColor(ctx: CanvasRenderingContext2D, color: string): readonly [number, number, number] | null {
  let rgb = colors.get(color);
  if (rgb === undefined) {
    const before = ctx.strokeStyle;
    ctx.strokeStyle = color;
    // The canvas reports an opaque colour as #rrggbb, whatever notation it was given in.
    const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(ctx.strokeStyle));
    ctx.strokeStyle = before;
    rgb = hex ? [parseInt(hex[1], 16), parseInt(hex[2], 16), parseInt(hex[3], 16)] : null;
    if (colors.size > 256) colors.clear();
    colors.set(color, rgb);
  }
  return rgb;
}

interface Line { readonly color: string; readonly width: number; readonly first: number; readonly rgb: readonly [number, number, number] }

/** Records segments in device pixels and draws them with WebGL when flushed. */
class WebGlPen implements PolylinePen {
  private count = 0;
  private lines: Line[] = [];
  /** Set while a line that WebGL cannot draw goes straight to the canvas. */
  private direct: NativePen | null = null;
  private x = NaN;
  private y = NaN;
  private minX = Infinity;
  private minY = Infinity;
  private maxX = -Infinity;
  private maxY = -Infinity;

  constructor(
    private readonly ctx: CanvasRenderingContext2D,
    private readonly target: LineGl,
    private readonly transform: DOMMatrix,
    private readonly bounds?: PenBounds,
  ) {}

  begin(color: string, width: number): void {
    const rgb = opaqueColor(this.ctx, color);
    if (!rgb) {
      this.flush();
      this.direct = new NativePen(this.ctx);
      this.direct.begin(color, width);
      return;
    }
    this.x = this.y = NaN;
    this.lines.push({ color, width, first: this.count, rgb });
  }

  // A canvas path ignores a point that is not finite, so the line goes on from the one before.
  moveTo(x: number, y: number): void {
    if (this.direct) return this.direct.moveTo(x, y);
    if (!Number.isFinite(x + y)) return;
    this.x = x * this.transform.a + this.transform.e;
    this.y = y * this.transform.d + this.transform.f;
  }

  lineTo(x: number, y: number): void {
    if (this.direct) return this.direct.lineTo(x, y);
    if (!Number.isFinite(x + y)) return;
    if (Number.isNaN(this.x)) return this.moveTo(x, y);
    const at = (this.count + 1) * WORDS;
    if (at + 2 * WORDS > floats.length) {
      const grown = new Float32Array(floats.length * 2);
      grown.set(floats);
      floats = grown;
      bytes = new Uint8Array(floats.buffer);
    }
    const nextX = x * this.transform.a + this.transform.e, nextY = y * this.transform.d + this.transform.f;
    const line = this.lines[this.lines.length - 1];
    floats[at] = this.x;
    floats[at + 1] = this.y;
    floats[at + 2] = nextX;
    floats[at + 3] = nextY;
    floats[at + 4] = line.width * this.transform.a;
    bytes[at * 4 + 20] = line.rgb[0];
    bytes[at * 4 + 21] = line.rgb[1];
    bytes[at * 4 + 22] = line.rgb[2];
    bytes[at * 4 + 23] = 255;
    this.minX = Math.min(this.minX, this.x, nextX);
    this.maxX = Math.max(this.maxX, this.x, nextX);
    this.minY = Math.min(this.minY, this.y, nextY);
    this.maxY = Math.max(this.maxY, this.y, nextY);
    this.x = nextX;
    this.y = nextY;
    this.count++;
  }

  end(): void {
    this.direct?.end();
    this.direct = null;
  }

  flush(): void {
    if (this.count > 0 && (this.count < MIN_SEGMENTS || !this.drawWithGl())) this.strokeNatively();
    this.count = 0;
    this.lines = [];
    this.minX = this.minY = Infinity;
    this.maxX = this.maxY = -Infinity;
  }

  private drawWithGl(): boolean {
    const { ctx, transform: { a, d, e, f }, bounds, target: { canvas, gl, origin, size } } = this;
    const margin = Math.max(...this.lines.map((line) => line.width)) * a / 2 + 1;
    const left = Math.max(0, Math.floor(Math.max(this.minX - margin, bounds ? bounds.left * a + e : 0)));
    const top = Math.max(0, Math.floor(Math.max(this.minY - margin, bounds ? bounds.top * d + f : 0)));
    const right = Math.min(ctx.canvas.width, Math.ceil(Math.min(this.maxX + margin, bounds ? (bounds.left + bounds.width) * a + e : Infinity)));
    const bottom = Math.min(ctx.canvas.height, Math.ceil(Math.min(this.maxY + margin, bounds ? (bounds.top + bounds.height) * d + f : Infinity)));
    const width = right - left, height = bottom - top;
    if (width <= 0 || height <= 0) return true;
    if (canvas.width < width) canvas.width = width;
    if (canvas.height < height) canvas.height = height;
    if (gl.drawingBufferWidth < width || gl.drawingBufferHeight < height) return false;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform2f(origin, left, top);
    gl.uniform2f(size, canvas.width, canvas.height);
    floats.fill(-1, 0, 4);
    floats.fill(-1, (this.count + 1) * WORDS, (this.count + 1) * WORDS + 4);
    gl.bufferData(gl.ARRAY_BUFFER, floats, gl.STREAM_DRAW, 0, (this.count + 2) * WORDS);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.count);
    if (gl.isContextLost()) return false;
    const startedAt = performance.now();
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(canvas, 0, 0, width, height, left, top, width, height);
    ctx.restore();
    slowCopies = performance.now() - startedAt > SLOW_COPY_MS ? slowCopies + 1 : 0;
    return true;
  }

  private strokeNatively(): void {
    const { ctx, transform: { a, d, e, f } } = this;
    this.lines.forEach((line, i) => {
      const end = this.lines[i + 1]?.first ?? this.count;
      ctx.strokeStyle = line.color;
      ctx.lineWidth = line.width;
      ctx.beginPath();
      const first = (line.first + 1) * WORDS;
      for (let at = first; at < (end + 1) * WORDS; at += WORDS) {
        const joined = at > first && floats[at] === floats[at - WORDS + 2] && floats[at + 1] === floats[at - WORDS + 3];
        if (!joined) ctx.moveTo((floats[at] - e) / a, (floats[at + 1] - f) / d);
        ctx.lineTo((floats[at + 2] - e) / a, (floats[at + 3] - f) / d);
      }
      ctx.stroke();
    });
  }
}

/** A pen for `ctx` with its current transform, opacity, clip, joins and caps. */
export function openPolylinePen(ctx: CanvasRenderingContext2D, bounds?: PenBounds): PolylinePen {
  const transform = ctx.getTransform?.();
  const upright = transform && transform.a > 0 && transform.a === transform.d && transform.b === 0 && transform.c === 0;
  if (!upright || ctx.globalAlpha !== 1 || !ctx.canvas || typeof ctx.drawImage !== "function") return new NativePen(ctx);
  const target = lineGl(ctx);
  backend = target ? "webgl2" : "canvas2d";
  return target ? new WebGlPen(ctx, target, transform, bounds) : new NativePen(ctx);
}
