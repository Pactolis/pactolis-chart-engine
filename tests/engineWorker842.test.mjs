import test from "node:test";
import assert from "node:assert/strict";
import { missingEngineWorkerFeatures } from "../dist/features/chart/engineWorker/engineWorkerHost.js";
import { CHART_OVERLAY_ACTION_EVENT } from "../dist/features/chart/chartOverlayAction.js";
import { CHART_PANEL_MAXIMIZE_EVENT } from "../dist/features/chart/chartPanelFocus.js";
import {
  INDICATOR_SETTINGS_MODAL_DISMISS_EVENT,
  INDICATOR_SETTINGS_MODAL_REQUEST_EVENT,
} from "../dist/features/indicators/indicatorSettingsModalContract.js";
import { MARKET, createEngineWorkerPage, createFakePage, key, mountOnPage, panelState, pointer } from "./support/engineWorkerLoopback.mjs";
import { historyBar } from "./support/fakeChartDataSource.mjs";

const HOUR = 3_600_000;
const lastBar = Math.floor(Date.now() / HOUR) * HOUR;
const bars = Array.from({ length: 300 }, (_, i) => {
  const open = 60_000 + Math.round(Math.sin(i / 9) * 900);
  return historyBar(lastBar - (299 - i) * HOUR, { open, close: open + 40, high: open + 120, low: open - 110, volume: 10 + (i % 7) });
});

/** Mounts one chart in a worker and waits until it is ready. */
async function mountedInWorker(t, options = {}) {
  const page = createEngineWorkerPage(t, { bars, ...options });
  const chart = page.mount("a", options.mount);
  await page.settle();
  assert.deepEqual([chart.surface.status, page.errors], ["ready", []]);
  return { ...page, ...chart, view: page.runtimes.get("a").view, runtime: page.runtimes.get("a"), drawings: page.services.get("a").drawings };
}

test("CE #842: a chart in a worker looks like any other chart to its page", async (t) => {
  const chart = await mountedInWorker(t);
  const main = await mountOnPage(t, { bars });

  const describe = ({ root }) => root.children.map((element) => ({
    tag: element.tagName, surface: element.dataset.chartSurface, css: element.style.cssText, zIndex: element.style.zIndex,
    attributes: [...element.attributes.keys()].sort(),
  }));
  assert.deepEqual(describe(chart), describe(main), "same elements, same styles, same attribute names");
  assert.equal(chart.canvas.getAttribute("aria-label"), `${MARKET} 1h`);
  assert.equal(chart.canvas.getAttribute("role"), "application");
  assert.equal(chart.hook.getAttribute("data-series-len"), "300");
  for (const [name, value] of main.hook.attributes) {
    if (name !== "data-panel-id") assert.equal(chart.hook.getAttribute(name), value, name);
  }
  assert.equal(chart.surface.historyOverlay, false);
  assert.ok(chart.root.children.slice(1).every((canvas) => canvas.offscreen.width === 800 || canvas.offscreen.width === 738),
    "the worker sized the canvases for the panel");
});

test("CE #842: a session on the page still says which element and document it belongs to", async (t) => {
  const { runtime, root } = await mountOnPage(t, { bars });
  assert.equal(runtime.session.container, root);
  assert.equal(runtime.session.ownerDocument, root.ownerDocument);
});

/** What an interaction leaves behind, from the view up to the drawings. */
const outcome = ({ runtime, canvas, drawings }) => ({
  offsetX: runtime.view.offsetX,
  colWidth: runtime.view.colWidth,
  priceTop: runtime.view.priceTop,
  pricePerPx: runtime.view.pricePerPx,
  autoScale: runtime.view.isPriceAutoScale(),
  cursor: canvas.style.cursor || "default",
  captured: [...canvas.captured],
  drawings: drawings.listCurrent().map(({ type, points }) => ({ type, points })),
  selected: drawings.getSelectedIds().length,
});

const drag = (from, to, init = {}) => ({ canvas }) => {
  pointer(canvas, "pointermove", ...from, { buttons: 0, ...init });
  pointer(canvas, "pointerdown", ...from, init);
  for (const part of [0.3, 0.7, 1]) pointer(canvas, "pointermove", from[0] + (to[0] - from[0]) * part, from[1] + (to[1] - from[1]) * part, init);
  pointer(canvas, "pointerup", ...to, init);
};
const PRICE_AXIS = 770;
const TIME_AXIS = 590;

const interactions = {
  "a horizontal drag": drag([300, 200], [420, 200]),
  "a vertical drag once the price scale is free": (chart) => {
    pointer(chart.canvas, "wheel", 300, 200, { deltaY: 120, altKey: true });
    drag([PRICE_AXIS, 200], [PRICE_AXIS, 260])(chart);
    drag([300, 200], [300, 280])(chart);
  },
  "a price axis drag": drag([PRICE_AXIS, 200], [PRICE_AXIS, 300]),
  "a time axis drag": drag([300, TIME_AXIS], [380, TIME_AXIS]),
  "a double click on the price axis": (chart) => {
    drag([PRICE_AXIS, 200], [PRICE_AXIS, 300])(chart);
    pointer(chart.canvas, "dblclick", PRICE_AXIS, 200);
  },
  "wheel zoom and wheel scroll": ({ canvas }) => {
    pointer(canvas, "wheel", 300, 200, { deltaY: -240 });
    pointer(canvas, "wheel", 300, 200, { deltaX: 90 });
    pointer(canvas, "wheel", 300, 200, { deltaY: 60, shiftKey: true });
  },
  "a touch drag": drag([300, 200], [420, 210], { pointerType: "touch", pointerId: 7 }),
  "a pinch": ({ canvas }) => {
    const finger = (id) => ({ pointerType: "touch", pointerId: id });
    pointer(canvas, "pointerdown", 300, 200, finger(7));
    pointer(canvas, "pointerdown", 400, 200, finger(8));
    pointer(canvas, "pointermove", 260, 200, finger(7));
    pointer(canvas, "pointermove", 460, 200, finger(8));
    pointer(canvas, "pointerup", 460, 200, finger(8));
    pointer(canvas, "pointerup", 260, 200, finger(7));
  },
  "drawing a line and moving it": (chart) => {
    chart.drawings.setTool("trend");
    const { canvas } = chart;
    for (const [x, y] of [[200, 200], [420, 260]]) {
      pointer(canvas, "pointermove", x, y, { buttons: 0 });
      pointer(canvas, "pointerdown", x, y);
      pointer(canvas, "pointerup", x, y);
    }
    drag([310, 230], [340, 250])(chart);
  },
  "a press that ends in a cancel": ({ canvas }) => {
    pointer(canvas, "pointerdown", 300, 200);
    pointer(canvas, "pointermove", 360, 200);
    pointer(canvas, "pointercancel", 360, 200);
  },
  "deleting a drawing from the keyboard": (chart) => {
    interactions["drawing a line and moving it"](chart);
    key(chart.canvas, "Delete");
  },
};

for (const [name, act] of Object.entries(interactions)) {
  test(`CE #842: ${name} ends the same in a worker as on the main thread`, async (t) => {
    const worker = await mountedInWorker(t);
    const main = await mountOnPage(t, { bars });
    const before = outcome(main);
    assert.deepEqual(outcome(worker), before);
    for (const chart of [main, worker]) {
      act(chart);
      await chart.settle(4);
    }
    assert.deepEqual(outcome(worker), outcome(main));
    if (name !== "a double click on the price axis" && name !== "deleting a drawing from the keyboard") {
      assert.notDeepEqual(outcome(main), before, "the interaction did something");
    }
    assert.deepEqual(worker.errors, []);
  });
}

test("CE #842: the page answers the browser at once: wheel and menu stay on the chart, a drag keeps its pointer", async (t) => {
  const { canvas, settle } = await mountedInWorker(t);
  assert.equal(pointer(canvas, "wheel", 300, 200, { deltaY: 10 }).defaultPrevented, true);
  assert.equal(pointer(canvas, "contextmenu", 300, 200, { button: 2 }).defaultPrevented, true);
  pointer(canvas, "pointerdown", 300, 200);
  assert.deepEqual([...canvas.captured], [1], "captured before the worker heard of the press");
  await settle(2);
  assert.deepEqual([...canvas.captured], [1]);
  assert.equal(canvas.focused, 0, "a mouse press is focused by the browser itself");
  pointer(canvas, "pointerup", 300, 200);
  pointer(canvas, "pointerdown", 300, 200, { pointerType: "touch", pointerId: 9 });
  assert.equal(canvas.focused, 1);
});

test("CE #842: a press the engine has no use for gives the pointer back, and only that press", async (t) => {
  const { canvas, settle, drawings } = await mountedInWorker(t);
  drawings.setTool("trend");
  pointer(canvas, "pointerdown", 300, 200);
  assert.deepEqual([...canvas.captured], [1]);
  await settle(2);
  assert.deepEqual([...canvas.captured], [], "placing a point drags nothing");
  // The release and the next press happen before the answer about this one arrives.
  pointer(canvas, "pointerup", 300, 200);
  pointer(canvas, "pointerdown", 400, 220);
  pointer(canvas, "pointerup", 400, 220);
  pointer(canvas, "pointerdown", 600, 80);
  await settle(1);
  assert.deepEqual([...canvas.captured], [1], "the pan that followed keeps its pointer");
});

test("CE #842: a press released outside the chart still ends its drag", async (t) => {
  const { page, canvas, settle, view } = await mountedInWorker(t);
  pointer(canvas, "pointerdown", 300, 200);
  pointer(canvas, "pointermove", 340, 200);
  canvas.captured.clear();
  const release = new Event("pointerup", { bubbles: true });
  Object.assign(release, { clientX: 900, clientY: 700, button: 0, buttons: 0, pointerId: 1, pointerType: "mouse" });
  page.body.dispatchEvent(release);
  await settle(3);
  const { offsetX } = view;
  pointer(canvas, "pointermove", 500, 200, { buttons: 0 });
  await settle(3);
  assert.equal(view.offsetX, offsetX);
});

test("CE #842: menu, help and maximize requests leave the worker as the events the page listens to", async (t) => {
  const { page, canvas, settle } = await mountedInWorker(t);
  const seen = [];
  page.body.addEventListener("chartcontextmenu", (event) => seen.push(["menu", event.detail]));
  page.body.addEventListener("charthelp", (event) => seen.push(["help", event.detail]));
  let maximized = true;
  page.body.addEventListener(CHART_PANEL_MAXIMIZE_EVENT, (event) => {
    if (event.detail.action === "exit") maximized = false;
    Object.assign(event.detail, { available: true, maximized });
  });

  pointer(canvas, "contextmenu", 300, 200, { button: 2 });
  await settle(2);
  const [[kind, detail]] = seen;
  assert.equal(kind, "menu");
  assert.deepEqual(
    [detail.panelId, detail.market, detail.target, detail.x, detail.y, detail.clientX, detail.clientY],
    ["a", MARKET, "plot", 300, 200, 310, 220],
  );
  assert.deepEqual(detail.paneFocus.panel, { available: true, maximized: true });

  assert.equal(key(canvas, "?").defaultPrevented, true);
  assert.equal(key(canvas, "ContextMenu").defaultPrevented, true);
  await settle(2);
  assert.deepEqual(seen.map(([name]) => name), ["menu", "help", "menu"]);

  assert.equal(key(canvas, "Escape").defaultPrevented, true, "a maximized panel takes Escape");
  await settle(2);
  assert.equal(maximized, false);
  assert.equal(key(canvas, "Escape").defaultPrevented, false, "with nothing to leave, Escape belongs to the page");
});

test("CE #842: an action from the page's menu reaches the chart", async (t) => {
  const { canvas, settle, view } = await mountedInWorker(t);
  assert.equal(view.isPriceAutoScale(), true);
  canvas.dispatchEvent(new CustomEvent(CHART_OVERLAY_ACTION_EVENT, { detail: { action: "toggle-auto-scale" } }));
  await settle(2);
  assert.equal(view.isPriceAutoScale(), false);
});

test("CE #842: what is typed into a field never reaches the worker, and shortcuts go to one chart", async (t) => {
  let active = "b";
  const page = createEngineWorkerPage(t, { bars, host: { keyboardTarget: () => active } });
  const a = page.mount("a");
  const b = page.mount("b");
  await page.settle();
  const keysTo = (id) => page.workers[0].received.filter((m) => m.type === "input" && m.panelId === id).flatMap((m) => m.events).map((e) => e.key);
  const field = page.page.doc.createElement("input");
  page.page.body.appendChild(field);

  for (const name of ["s", "e", "Delete", "x"]) assert.equal(key(field, name).defaultPrevented, false);
  await page.settle(1);
  assert.deepEqual([keysTo("a"), keysTo("b")], [[], []]);

  key(page.page.body, "Delete");
  await page.settle(1);
  assert.deepEqual([keysTo("a"), keysTo("b")], [[], ["Delete"]], "pressed outside every chart: the active one");
  active = "a";
  key(b.canvas, "Delete");
  await page.settle(1);
  assert.deepEqual([keysTo("a"), keysTo("b")], [[], ["Delete", "Delete"]], "pressed on a chart: that one");
  key(a.canvas, "Control", { ctrlKey: true });
  key(a.canvas, "Control", {}, "keyup");
  await page.settle(2);
  assert.deepEqual(keysTo("b").slice(2), ["Control", "Control"], "every chart follows the magnet key");
  key(a.canvas, "s");
  await page.settle(1);
  assert.deepEqual(keysTo("a"), ["Control", "Control"], "a key that is no shortcut stays on the page");
});

test("CE #842: panel size, pixel ratio and a hidden page follow the page", async (t) => {
  const { page, settle, runtime, root, workers } = await mountedInWorker(t);
  const interaction = root.children.at(-1).offscreen;
  assert.deepEqual([interaction.width, interaction.height], [800, 600]);

  page.win.box = { left: 0, top: 0, width: 500, height: 400 };
  for (const report of page.win.sizeObservers) report();
  await settle(4);
  assert.deepEqual([interaction.width, interaction.height], [500, 400]);
  const sizes = () => workers[0].received.filter(({ type }) => type === "box").length;
  const sent = sizes();
  for (const report of page.win.sizeObservers) report();
  assert.equal(sizes(), sent, "an unchanged size is not sent again");

  page.win.devicePixelRatio = 2;
  for (const changed of [...page.win.ratioListeners]) changed();
  await settle(4);
  assert.deepEqual([interaction.width, interaction.height], [1000, 800]);

  // A window dragged to another screen may report the new size before the new ratio.
  page.win.devicePixelRatio = 1.5;
  page.win.box = { left: 0, top: 0, width: 600, height: 400 };
  for (const report of page.win.sizeObservers) report();
  await settle(4);
  assert.deepEqual([interaction.width, interaction.height], [900, 600]);

  page.doc.visibilityState = "hidden";
  page.doc.dispatchEvent(new Event("visibilitychange"));
  await settle(1);
  assert.equal(workers[0].received.at(-1).page.visibilityState, "hidden");
  assert.equal(runtime.view.area.width > 0, true);
  page.doc.visibilityState = "visible";
  page.doc.dispatchEvent(new Event("visibilitychange"));
  await settle(4);
  assert.equal(runtime.session.needsRender, false, "back in view, everything was drawn");
});

test("CE #842: indicator headers, their resize handle and their settings work from the page", async (t) => {
  const state = panelState({ indicators: [{ id: "rsi-1", type: "rsi", title: "RSI", settings: { length: 14 }, visible: true, pane: "separate", order: 0 }] });
  const { page, settle, surface, runtime } = await mountedInWorker(t, { mount: { state } });
  const { indicatorHeaders: headers } = surface;
  assert.deepEqual(headers.panes.map(({ id, visible }) => [id, visible]), [["rsi-1", true]]);
  assert.ok(headers.panes[0].top > 0 && headers.layer.width > 0, "the worker placed the header");

  headers.commands.toggleCollapsed("rsi-1");
  await settle(2);
  assert.equal(headers.panes[0].collapsed, true);
  headers.commands.toggleCollapsed("rsi-1");
  await settle(2);

  const height = runtime.view.subPanesH;
  const start = Object.assign(new Event("pointerdown"), { button: 0, clientY: 400, pointerId: 1 });
  headers.commands.beginResize(start, "rsi-1");
  const move = (type, clientY) => page.doc.dispatchEvent(Object.assign(new Event(type), { clientY, pointerId: 1 }));
  move("pointermove", 380);
  move("pointermove", 350);
  move("pointerup", 350);
  await settle(3);
  assert.equal(runtime.view.subPanesH, height + 50);
  move("pointermove", 200);
  await settle(2);
  assert.equal(runtime.view.subPanesH, height + 50, "the drag ended with the release");

  const requests = [];
  const dismissed = [];
  const take = (event) => {
    event.preventDefault();
    requests.push(event.detail);
  };
  page.doc.addEventListener(INDICATOR_SETTINGS_MODAL_REQUEST_EVENT, take);
  page.doc.addEventListener(INDICATOR_SETTINGS_MODAL_DISMISS_EVENT, (event) => dismissed.push(event.detail.reason));
  headers.commands.openSettings("rsi-1", null);
  await settle(2);
  assert.deepEqual([requests[0].instanceId, requests[0].initialSettings.length], ["rsi-1", 14]);
  requests[0].commands.preview({ ...requests[0].initialSettings, length: 21 });
  await settle(2);
  const length = () => runtime.getPersistableState().indicators.find(({ id }) => id === "rsi-1").settings.length;
  assert.equal(length(), 21);
  requests[0].commands.close("save");
  await settle(1);
  requests[0].commands.preview({ ...requests[0].initialSettings, length: 30 });
  await settle(2);
  assert.equal(length(), 21, "a closed dialog changes nothing any more");

  headers.commands.openSettings("rsi-1", null);
  await settle(2);
  headers.commands.remove("rsi-1");
  await settle(2);
  assert.deepEqual([headers.panes.length, headers.lastRemovedTitle !== "", dismissed.length], [0, true, 1]);
  headers.commands.undoRemove();
  await settle(2);
  assert.equal(headers.panes.length, 1);
});

test("CE #842: state changes and the host's own data cross the boundary", async (t) => {
  const states = [];
  const asked = [];
  const { canvas, settle } = await mountedInWorker(t, {
    services: (panel, create) => {
      asked.push([panel.panelId, panel.state.market, panel.hostData]);
      return create();
    },
    mount: { hostData: { feed: 3 }, onStateChange: (next) => states.push(next) },
  });
  assert.deepEqual(asked, [["a", MARKET, { feed: 3 }]]);
  states.length = 0;
  canvas.dispatchEvent(new CustomEvent(CHART_OVERLAY_ACTION_EVENT, { detail: { action: "toggle-log-scale" } }));
  await settle(3);
  assert.equal(states.at(-1)?.scaleMode, "log");
});

test("CE #842: a GPU backend that does not come up is replaced on the page, too", async (t) => {
  const page = createFakePage({ search: "?gpu=auto" });
  const { root, workers, settle, hook } = await mountedInWorker(t, { page });
  await settle(4);
  assert.equal(hook.getAttribute("data-gpu-backend"), "canvas2d");
  const scenes = root.children.filter(({ dataset }) => dataset.chartSurface === "gpu-scene");
  assert.equal(scenes.length, 1);
  assert.equal(root.children.indexOf(scenes[0]), 1, "the replacement took the place under the other canvases");
  const shown = workers[0].sent.filter(({ type }) => type === "scene-canvas");
  if (shown.length > 0) assert.ok(scenes[0].style.cssText.includes("z-index:1"));
  const { mount } = workers[0].received.find(({ type }) => type === "mount");
  assert.equal(mount.spares.length, 2);
  assert.equal(workers[0].received.filter(({ type }) => type === "spare").length, workers[0].sent.filter(({ type }) => type === "spare-needed").length);
});

test("CE #842: several charts share a worker; it ends with the last one and starts again for the next", async (t) => {
  const page = createEngineWorkerPage(t, { bars });
  const a = page.mount("a");
  const b = page.mount("b");
  await page.settle();
  assert.equal(page.workers.length, 1);
  assert.throws(() => page.mount("a"), /already mounted/);

  a.handle.dispose();
  assert.equal(a.root.children.length, 0, "its elements leave at once");
  await page.settle(3);
  assert.deepEqual([page.runtimes.has("a"), page.runtimes.has("b"), page.workers[0].terminated], [false, true, false]);
  const before = page.runtimes.get("b").view.offsetX;
  drag([300, 200], [380, 200])(b);
  await page.settle(3);
  assert.notEqual(page.runtimes.get("b").view.offsetX, before, "the other chart goes on");

  b.handle.dispose();
  b.handle.dispose();
  assert.equal(page.workers[0].terminated, false, "the worker may clean up first");
  await page.settle(3);
  assert.deepEqual([page.workers[0].terminated, page.host.worker, page.runtimes.size], [true, null, 0]);
  assert.equal(page.page.frames.callbacks.size, 0, "no frame callback is left on the page");
  assert.deepEqual([page.page.win.sizeObservers.size, page.page.win.viewObservers.size, page.page.win.ratioListeners.size], [0, 0, 0]);

  const again = page.mount("a");
  await page.settle();
  assert.deepEqual([page.workers.length, again.surface.status], [2, "ready"]);
});

test("CE #842: a chart closed and reopened under the same id hears nothing of the old one", async (t) => {
  const page = createEngineWorkerPage(t, { bars });
  page.mount("keeps-the-worker");
  const old = page.mount("a");
  await page.settle();
  old.handle.dispose();
  const next = page.mount("a", { state: panelState({ timeframe: "4h" }) });
  assert.equal(next.surface.status, "loading");
  await page.settle();
  assert.deepEqual([next.surface.status, next.canvas.getAttribute("aria-label"), page.errors], ["ready", `${MARKET} 4h`, []]);
});

test("CE #842: a chart closed while it loads says nothing after its goodbye", async (t) => {
  const page = createEngineWorkerPage(t, { bars: new Promise(() => {}) });
  page.mount("keeps-the-worker");
  const chart = page.mount("a");
  await page.settle();
  assert.equal(chart.surface.historyOverlay, true, "the cover is up");
  chart.handle.dispose();
  await page.settle();
  assert.equal(page.workers[0].sent.filter(({ panelId }) => panelId === "a").at(-1).type, "disposed", "the next chart may have the same id");
});

test("CE #842: closing a chart before the worker's script has loaded leaves nothing behind", async (t) => {
  const page = createEngineWorkerPage(t, { bars });
  const chart = page.mount("a");
  chart.handle.dispose();
  await page.settle();
  assert.deepEqual([page.workers[0].terminated, page.runtimes.size, chart.root.children.length, page.errors], [true, 0, 0, []]);
});

test("CE #842: a worker that stops answering takes only its own charts, which open again in a new one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = createEngineWorkerPage(t, { bars });
  const crashes = [];
  const chart = page.mount("a", { onCrash: (message) => crashes.push(message) });
  await page.settle();
  const [worker] = page.workers;

  worker.fail("a script error the worker survived");
  await page.settle(1);
  t.mock.timers.tick(60_000);
  assert.deepEqual([crashes, chart.surface.status], [[], "ready"], "one error is no crash");
  assert.deepEqual(page.errors, ["a script error the worker survived"]);

  worker.hangs = true;
  pointer(chart.canvas, "pointerdown", 300, 200);
  t.mock.timers.tick(10_000);
  assert.deepEqual(crashes, [], "slow is not gone: it is asked first");
  t.mock.timers.tick(10_000);
  assert.deepEqual([crashes.length, chart.surface.status, worker.terminated, chart.root.children.length], [1, "failed", true, 0]);
  chart.handle.dispose();

  const again = page.mount("a");
  await page.settle();
  assert.deepEqual([page.workers.length, again.surface.status], [2, "ready"]);
});

test("CE #842: a worker script that cannot be loaded fails its charts at once", async (t) => {
  const page = createEngineWorkerPage(t, { bars });
  const crashes = [];
  const chart = page.mount("a", { onCrash: (message) => crashes.push(message) });
  page.workers[0].fail("script not found");
  assert.deepEqual([crashes, chart.surface.status, page.workers[0].terminated], [["script not found"], "failed", true]);
});

test("CE #842: services that fail, and events that throw, are reported and break nothing else", async (t) => {
  const own = [];
  const page = createEngineWorkerPage(t, {
    bars,
    services(panel, create) {
      if (panel.panelId === "broken") throw new Error("no feed for this chart");
      return create();
    },
  });
  const broken = page.mount("broken", { onError: (message) => own.push(message) });
  const fine = page.mount("a");
  await page.settle();
  assert.deepEqual([broken.surface.status, fine.surface.status, page.errors], ["failed", "ready", []]);
  assert.match(own[0], /no feed for this chart/);
  assert.equal(broken.root.children.length, 0, "nothing of it stays on the page");

  const { view } = page.runtimes.get("a");
  const { zoomY, panX } = view;
  const before = view.offsetX;
  page.services.get("a").drawings.pointerDown = () => { throw new Error("a broken tool"); };
  pointer(fine.canvas, "pointerdown", 300, 200);
  pointer(fine.canvas, "pointerup", 300, 200);
  pointer(fine.canvas, "wheel", 300, 200, { deltaX: 80 });
  await page.settle(3);
  assert.match(page.errors[0], /a broken tool/);
  assert.notEqual(view.offsetX, before, "the events after it were handled");
  assert.deepEqual([view.zoomY, view.panX], [zoomY, panX]);
});

test("CE #842: one worker serves one window", async (t) => {
  const page = createEngineWorkerPage(t, { bars });
  page.mount("a");
  const other = createFakePage();
  assert.throws(() => page.host.mount(other.createRoot(), panelState(), "b", { status: "loading", indicatorHeaders: {} }), /same window/);
});

test("CE #842: what a browser lacks is named", () => {
  class Canvas { transferControlToOffscreen() {} }
  const complete = { Worker: class {}, OffscreenCanvas: class {}, HTMLCanvasElement: Canvas };
  assert.deepEqual(missingEngineWorkerFeatures(complete), []);
  assert.deepEqual(missingEngineWorkerFeatures({ Worker: complete.Worker, HTMLCanvasElement: class {} }), ["OffscreenCanvas", "transferControlToOffscreen"]);
});
