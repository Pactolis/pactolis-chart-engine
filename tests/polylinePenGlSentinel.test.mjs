import test from "node:test";
import assert from "node:assert/strict";
import { openWebGlPen, resetWebGlPens } from "../dist/core/render/polylinePenGl.js";

function makeFakeGl() {
  const shaders = [];
  let uploaded = null;
  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    FLOAT: 0x1406,
    UNSIGNED_BYTE: 0x1401,
    BLEND: 0x0be2,
    ONE: 1,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    COLOR_BUFFER_BIT: 0x4000,
    STREAM_DRAW: 0x88e0,
    TRIANGLE_STRIP: 0x0005,
    drawingBufferWidth: 800,
    drawingBufferHeight: 600,
    isContextLost() { return false; },
    getExtension() { return null; },
    createProgram() { return {}; },
    createShader(type) { return { type, source: "" }; },
    shaderSource(shader, source) {
      shader.source = source;
      shaders.push(source);
    },
    compileShader() {},
    attachShader() {},
    linkProgram() {},
    getProgramParameter() { return true; },
    useProgram() {},
    createBuffer() { return {}; },
    bindBuffer() {},
    vertexAttribPointer() {},
    enableVertexAttribArray() {},
    vertexAttribDivisor() {},
    enable() {},
    blendFunc() {},
    getUniformLocation(_prog, name) { return name; },
    viewport() {},
    clear() {},
    uniform2f() {},
    bufferData(_target, data, _usage, srcOffset = 0, length = data.length) {
      uploaded = Float32Array.from(data.subarray(srcOffset, srcOffset + length));
    },
    drawArraysInstanced() {},
  };
  return { gl, getShaders: () => shaders, getUploaded: () => uploaded };
}

test("#813: polylinePenGl uses NaN neighbor sentinels so real (-1, -1) endpoints are never treated as joined", () => {
  resetWebGlPens();
  const fake = makeFakeGl();
  const scratchCanvas = {
    width: 1,
    height: 1,
    getContext(kind) {
      return kind === "webgl2" ? fake.gl : null;
    },
  };
  const ownerDocument = {
    createElement(tag) {
      assert.equal(tag, "canvas");
      return scratchCanvas;
    },
  };
  const ctx = {
    canvas: { width: 800, height: 600, ownerDocument },
    strokeStyle: "#000000",
    save() {},
    restore() {},
    setTransform() {},
    drawImage() {},
  };
  const identity = { a: 1, d: 1, e: 0, f: 0 };

  try {
    const pen = openWebGlPen(ctx, identity, true);
    assert.ok(pen, "expected WebGL pen to initialize with mocked WebGL2 context");
    pen.begin("#ffffff", 2);
    // First segment starts at (-1, -1), last segment ends at (-1, -1).
    pen.moveTo(-1, -1);
    for (let i = 1; i <= 63; i++) {
      pen.lineTo(i * 2, i * 2);
    }
    pen.lineTo(-1, -1);
    pen.end();
    pen.flush();

    const vertexShader = fake.getShaders()[0];
    assert.ok(vertexShader.includes("!isnan(a_before.z)"), "vertex shader must guard a_before against NaN sentinel");
    assert.ok(vertexShader.includes("!isnan(a_after.x)"), "vertex shader must guard a_after against NaN sentinel");

    const uploaded = fake.getUploaded();
    assert.ok(uploaded, "expected bufferData upload");
    const words = 6;
    const count = 64;
    // Leading sentinel record must be NaN, not -1.
    for (let i = 0; i < 4; i++) {
      assert.ok(Number.isNaN(uploaded[i]), `leading sentinel[${i}] must be NaN, got ${uploaded[i]}`);
    }
    // Trailing sentinel record must be NaN, not -1.
    const tailOffset = (count + 1) * words;
    for (let i = 0; i < 4; i++) {
      assert.ok(Number.isNaN(uploaded[tailOffset + i]), `trailing sentinel[${i}] must be NaN, got ${uploaded[tailOffset + i]}`);
    }
    // Real (-1, -1) endpoints stay intact.
    assert.equal(uploaded[words], -1);
    assert.equal(uploaded[words + 1], -1);
    assert.equal(uploaded[count * words + 2], -1);
    assert.equal(uploaded[count * words + 3], -1);
  } finally {
    resetWebGlPens();
  }
});
