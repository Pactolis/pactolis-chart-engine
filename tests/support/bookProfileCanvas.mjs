/**
 * 2D context that records every call with the state that decides its result. `drawImage` keeps
 * only its numeric arguments. Strokes and fills carry the colours and alpha they were made with.
 */
export function makeRecordingContext(canvas = { width: 600, height: 400 }) {
  const ops = [];
  const state = {
    fillStyle: "", strokeStyle: "", lineWidth: 1, lineJoin: "miter", globalAlpha: 1,
    globalCompositeOperation: "source-over", font: "", textAlign: "start", textBaseline: "alphabetic",
  };
  const stack = [];
  const ctx = {
    canvas,
    ops,
    save() { stack.push({ ...state }); ops.push({ op: "save" }); },
    restore() { Object.assign(state, stack.pop()); ops.push({ op: "restore" }); },
  };
  for (const key of Object.keys(state)) {
    Object.defineProperty(ctx, key, { get: () => state[key], set: (value) => { state[key] = value; } });
  }
  const paint = { fill: "fillStyle", fillRect: "fillStyle", stroke: "strokeStyle", strokeRect: "strokeStyle" };
  for (const op of ["beginPath", "rect", "clip", "fill", "fillRect", "stroke", "strokeRect", "clearRect", "setTransform", "drawImage"]) {
    ctx[op] = (...args) => {
      const entry = { op, args: args.filter((arg) => typeof arg === "number") };
      if (paint[op]) entry.style = state[paint[op]];
      if (paint[op] || op === "drawImage") {
        entry.alpha = state.globalAlpha;
        if (state.globalCompositeOperation !== "source-over") entry.composite = state.globalCompositeOperation;
      }
      ops.push(entry);
    };
  }
  for (const op of ["fillText", "strokeText"]) {
    ctx[op] = (text, x, y) => ops.push({
      op, args: [text, x, y], style: op === "fillText" ? state.fillStyle : state.strokeStyle,
      alpha: state.globalAlpha, font: state.font, align: state.textAlign, baseline: state.textBaseline,
    });
  }
  return ctx;
}

/** A target canvas whose document hands out a recording scratch canvas for the strip's raster. */
export function makeRasterTarget() {
  const scratch = { width: 0, height: 0 };
  const raster = makeRecordingContext(scratch);
  scratch.getContext = () => raster;
  const target = makeRecordingContext({ width: 600, height: 400, ownerDocument: { createElement: () => scratch } });
  return { target, raster };
}

/** Linear price axis: `priceTop` at the top of a plot that is `width` x `height` CSS px. */
export function linearView({ priceTop, pricePerPx, left = 0, top = 0, width = 600, height = 400, pixelRatio = 1 }) {
  return {
    area: { left, top, width, height },
    priceTop,
    pricePerPx,
    pixelRatio,
    isLogScale: () => false,
    yOfPrice: (price) => top + (priceTop - price) / pricePerPx,
  };
}
