// A minimal document, window and 2D context for mounting a chart runtime in Node.
// The same shapes as the fakes in chartLifecycleAndA11y223.test.mjs; `search` selects
// the GPU backend the way the page URL does (`?gpu=canvas2d`, `?gpu=auto`).

class FakeResizeObserver {
  observe() {}
  disconnect() {}
}

export function makeFake2dContext(canvas) {
  let tx = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
  return {
    canvas,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    globalAlpha: 1,
    save() {},
    restore() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {},
    rect() {},
    roundRect() {},
    arc() {},
    clip() {},
    fill() {},
    stroke() {},
    fillRect() {},
    strokeRect() {},
    clearRect() {},
    setLineDash() {},
    fillText() {},
    measureText(text) { return { width: String(text).length * 7 }; },
    setTransform(a, b, c, d, e, f) {
      if (typeof a === "number") tx = { a, b, c, d, e, f };
    },
    getTransform() { return { ...tx }; },
    drawImage() {},
    createImageData(w, h) { return { data: new Uint8ClampedArray(w * h * 4) }; },
    putImageData() {},
    getImageData(_x, _y, w, h) { return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }; },
  };
}

export function makeFakeDomEnv(dpr = 2, search = "?gpu=canvas2d") {
  let nextRafId = 1;
  const rafs = new Map();
  const scheduledRafIds = [];
  const cancelledRafIds = [];
  const capturedCallbacks = new Map();
  const mediaListeners = new Set();
  const mediaOps = { add: 0, remove: 0 };
  const docListeners = new Map();
  let doc;

  const makeNode = (tag) => {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    const children = [];
    const el = {
      tagName: String(tag).toUpperCase(),
      id: "",
      dataset: {},
      className: "",
      tabIndex: -1,
      textContent: "",
      width: 0,
      height: 0,
      get ownerDocument() { return doc; },
      parentNode: null,
      parentElement: null,
      children,
      style: { cssText: "", width: "", height: "", cursor: "" },
      classList: {
        add: (name) => classes.add(name),
        remove: (name) => classes.delete(name),
        contains: (name) => classes.has(name),
      },
      setAttribute(name, value) { attrs.set(name, String(value)); },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      removeAttribute(name) { attrs.delete(name); },
      appendChild(child) {
        child.parentNode = el;
        child.parentElement = el;
        children.push(child);
        return child;
      },
      append(...nodes) { for (const n of nodes) el.appendChild(n); },
      replaceWith(next) {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children[idx] = next;
        next.parentNode = el.parentNode;
        next.parentElement = el.parentElement;
        el.parentNode = null;
        el.parentElement = null;
      },
      remove() {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
        el.parentNode = null;
        el.parentElement = null;
      },
      contains(target) { return target === el || children.some((c) => c === target || c.contains?.(target)); },
      getContext(kind) { return kind === "2d" ? makeFake2dContext(el) : null; },
      getBoundingClientRect() { return { left: 0, top: 0, right: 640, bottom: 360, width: 640, height: 360, x: 0, y: 0 }; },
      setPointerCapture() {},
      releasePointerCapture() {},
      hasPointerCapture() { return false; },
      focus() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      dispatchEvent(ev) {
        for (const fn of [...(listeners.get(ev.type) ?? [])]) fn(ev);
        return true;
      },
    };
    return el;
  };

  doc = {
    visibilityState: "visible",
    defaultView: null,
    head: null,
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => doc.head.children.find((n) => n.id === id) ?? null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn); },
  };
  doc.head = makeNode("head");

  const win = {
    devicePixelRatio: dpr,
    location: { search },
    performance: { now: () => Date.now() },
    document: doc,
    ResizeObserver: FakeResizeObserver,
    mediaOps,
    mediaListenerCount: () => mediaListeners.size,
    matchMedia() {
      return {
        addEventListener(_type, cb) { mediaOps.add += 1; mediaListeners.add(cb); },
        removeEventListener(_type, cb) { mediaOps.remove += 1; mediaListeners.delete(cb); },
      };
    },
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      scheduledRafIds.push(id);
      capturedCallbacks.set(id, cb);
      rafs.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      cancelledRafIds.push(id);
      rafs.delete(id);
    },
    queuedRafCount: () => rafs.size,
    scheduledRafIds,
    cancelledRafIds,
    capturedCallbacks,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;

  const makeContainer = () => makeNode("div");
  return { doc, win, makeContainer };
}
