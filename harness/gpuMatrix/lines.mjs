// #757: other ways to paint the long lines of indicators. Every `stroke()` of a path with more
// than MIN_POINTS points is taken over on the annotation context; the rest of the frame is the
// engine's own. Research code: it costs what the candidate costs, but ignores clips and dashes.
const MIN_POINTS = 20;

const VERT = `#version 300 es
layout(location = 0) in vec4 a_ends;
layout(location = 1) in float a_width;
layout(location = 2) in vec4 a_color;
uniform vec2 u_size;
flat out vec4 v_ends; flat out float v_half; flat out vec4 v_color; out vec2 v_at;
void main() {
  vec2 along = a_ends.zw - a_ends.xy;
  float len = max(length(along), 1e-4);
  vec2 dir = along / len, side = vec2(-dir.y, dir.x);
  float reach = a_width * 0.5 + 1.0;
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  v_at = a_ends.xy + dir * mix(-reach, len + reach, corner.x) + side * mix(-reach, reach, corner.y);
  v_ends = a_ends; v_half = a_width * 0.5; v_color = a_color;
  gl_Position = vec4(v_at / u_size * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
}`;
const FRAG = `#version 300 es
precision highp float;
flat in vec4 v_ends; flat in float v_half; flat in vec4 v_color; in vec2 v_at;
out vec4 color;
void main() {
  vec2 along = v_ends.zw - v_ends.xy, from = v_at - v_ends.xy;
  float t = clamp(dot(from, along) / max(dot(along, along), 1e-8), 0.0, 1.0);
  color = v_color * clamp(v_half + 0.5 - length(from - along * t), 0.0, 1.0);
}`;
const FLOATS = 9;

function webglLines(ctx) {
  const canvas = document.createElement("canvas");
  canvas.width = ctx.canvas.width;
  canvas.height = ctx.canvas.height;
  const gl = canvas.getContext("webgl2", { antialias: false, depth: false });
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  gl.uniform2f(gl.getUniformLocation(program, "u_size"), canvas.width, canvas.height);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  for (const [at, size, offset] of [[0, 4, 0], [1, 1, 16], [2, 4, 20]]) {
    gl.enableVertexAttribArray(at);
    gl.vertexAttribPointer(at, size, gl.FLOAT, false, FLOATS * 4, offset);
    gl.vertexAttribDivisor(at, 1);
  }
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  const data = new Float32Array(1 << 19);
  let count = 0;
  return {
    add(points) {
      const m = ctx.getTransform(), width = ctx.lineWidth * m.a, [r, g, b, a] = parseColor(ctx.strokeStyle), alpha = a * ctx.globalAlpha;
      for (let i = 1; i < points.length; i++) {
        const p = points[i], q = points[i - 1];
        if (p[2]) continue;
        data.set([q[0] * m.a + m.e, q[1] * m.d + m.f, p[0] * m.a + m.e, p[1] * m.d + m.f, width, r * alpha, g * alpha, b * alpha, alpha], count++ * FLOATS);
      }
    },
    flush() {
      if (!count) return;
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.bufferData(gl.ARRAY_BUFFER, data.subarray(0, count * FLOATS), gl.STREAM_DRAW);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
      count = 0;
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.drawImage(canvas, 0, 0);
      ctx.restore();
    },
  };
}

/** Canvas2D reports a colour as #rrggbb or rgba(r, g, b, a). */
export function parseColor(style) {
  if (style[0] === "#") return [1, 3, 5].map(i => parseInt(style.slice(i, i + 2), 16) / 255).concat(1);
  const [r, g, b, a = 1] = style.match(/[\d.]+/g).map(Number);
  return [r / 255, g / 255, b / 255, a];
}

function trace(target, points) {
  for (const [x, y, start] of points) if (start) target.moveTo(x, y); else target.lineTo(x, y);
  return target;
}

/** The part of a line that a new trade can change. */
const tail = points => points.slice(-3).map(([x, y], i) => [x, y, i === 0]);

/** Paints long lines the way `variant` says; returns the hooks around one chart frame. */
export function takeOverLines(ctx, variant) {
  const { moveTo, lineTo, beginPath, stroke } = CanvasRenderingContext2D.prototype;
  let points = [], index = 0, warm = 0;
  const paths = [], gl = variant.startsWith("lines-webgl") ? webglLines(ctx) : null;
  let bitmap = null;
  ctx.moveTo = function (x, y) { points.push([x, y, true]); moveTo.call(this, x, y); };
  ctx.lineTo = function (x, y) { points.push([x, y, points.length === 0]); lineTo.call(this, x, y); };
  ctx.beginPath = function () { points = []; beginPath.call(this); };
  const strokeTail = () => {
    beginPath.call(ctx);
    for (const [x, y, start] of tail(points)) (start ? moveTo : lineTo).call(ctx, x, y);
    stroke.call(ctx);
  };
  const hairlines = offsets => {
    ctx.save();
    Object.assign(ctx, { lineWidth: 1, lineJoin: "miter", lineCap: "butt" });
    for (const dy of offsets) {
      beginPath.call(ctx);
      for (const [x, y, start] of points) (start ? moveTo : lineTo).call(ctx, x, y + dy);
      stroke.call(ctx);
    }
    ctx.restore();
  };
  const draw = {
    today() { stroke.call(ctx); },
    "lines-off"() {},
    "lines-1px"() { hairlines([0]); },
    // Two one-pixel lines half a pixel apart look like one of 1.5 pixels where the line is flat.
    "lines-1px-twice"() { hairlines([-0.25, 0.25]); },
    "lines-rects"() {
      ctx.save();
      const m = ctx.getTransform(), w = ctx.lineWidth;
      ctx.fillStyle = ctx.strokeStyle;
      for (let i = 1; i < points.length; i++) {
        if (points[i][2]) continue;
        const [x, y] = points[i - 1], dx = points[i][0] - x, dy = points[i][1] - y, len = Math.hypot(dx, dy) || 1e-4, c = dx / len, s = dy / len;
        ctx.setTransform(m.a * c, m.d * s, -m.a * s, m.d * c, m.a * x + m.e, m.d * y + m.f);
        ctx.fillRect(0, -w / 2, len, w);
      }
      ctx.restore();
    },
    "lines-webgl"() { gl.add(points); },
    // One flush per group, as when the lines of every pane keep their place in the paint order.
    "lines-webgl-8"() { gl.add(points); if (index % 5 === 4) gl.flush(); },
    "lines-path2d"() {
      paths[index] ??= trace(new Path2D(), points.slice(0, -2));
      stroke.call(ctx, paths[index]);
      strokeTail();
    },
    "lines-cached"() {
      // The first frame paints every closed part into one bitmap.
      if (!warm) {
        const target = bitmap.getContext("2d");
        target.setTransform(ctx.getTransform());
        Object.assign(target, { strokeStyle: ctx.strokeStyle, lineWidth: ctx.lineWidth, lineJoin: ctx.lineJoin, lineCap: ctx.lineCap });
        target.beginPath();
        trace(target, points.slice(0, -2)).stroke();
      }
      strokeTail();
    },
  }[variant];
  if (!draw) throw Error("Unknown line variant");
  if (variant === "lines-cached") {
    bitmap = document.createElement("canvas");
    bitmap.width = ctx.canvas.width;
    bitmap.height = ctx.canvas.height;
  }
  ctx.stroke = function (path) {
    if (path || points.length <= MIN_POINTS) return path ? stroke.call(this, path) : stroke.call(this);
    draw();
    index++;
  };
  return {
    end() {
      gl?.flush();
      if (bitmap) {
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.drawImage(bitmap, 0, 0);
        ctx.restore();
        warm++;
      }
      const lines = index;
      index = 0;
      return lines;
    },
  };
}
