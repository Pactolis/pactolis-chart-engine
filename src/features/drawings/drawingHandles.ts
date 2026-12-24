/** Handle geometry: which dots a drawing shows, what each one edits, and which one a pointer is on. Pure; the caller supplies the view and time mapping. */
import type { View } from "../../core/engine/view.js";
import type { Drawing, DrawingContext, DrawingPoint } from "../../core/drawingTypes.js";
import { distance, hasThreeAnchors, isMultiVertexTool, isPositionTool, isSinglePointTool, isZoneTool, screenPoint } from "./drawingPrimitives.js";

/** Radius of the dots drawn on a selected drawing. */
export const DRAWING_HANDLE_RADIUS_PX = 6;
export const TOUCH_DRAWING_HANDLE_RADIUS_PX = 10;
/** How far a pointer may be from a handle's centre and still grab it. Wider than the dot on purpose. */
export const DRAWING_HANDLE_HIT_RADIUS_PX = 12;
export const TOUCH_DRAWING_HANDLE_HIT_RADIUS_PX = 22;
/** A box side shows its middle handle from this many hit radii on, so the three never crowd each other. */
const EDGE_HANDLE_MIN_RADII = 4;

/** The anchor whose time and the anchor whose price a handle edits; a box side edits only one of the two. */
export interface DrawingHandleTarget {
  readonly time: number | null;
  readonly price: number | null;
}

export interface DrawingHandle extends DrawingHandleTarget {
  readonly x: number;
  readonly y: number;
  readonly cursor: string;
}

export function sameHandle(a: DrawingHandleTarget | null, b: DrawingHandleTarget | null): boolean {
  return a === b || (a !== null && b !== null && a.time === b.time && a.price === b.price);
}

export function handleHitRadius(touch: boolean): number {
  return touch ? TOUCH_DRAWING_HANDLE_HIT_RADIUS_PX : DRAWING_HANDLE_HIT_RADIUS_PX;
}

function boxHandles(a: { x: number; y: number }, b: { x: number; y: number }, touch: boolean): DrawingHandle[] {
  const xs = [a.x, b.x];
  const ys = [a.y, b.y];
  const handles: DrawingHandle[] = [];
  for (let time = 0; time < 2; time++) {
    for (let price = 0; price < 2; price++) {
      const right = xs[time]! > xs[1 - time]!;
      const bottom = ys[price]! > ys[1 - price]!;
      handles.push({ time, price, x: xs[time]!, y: ys[price]!, cursor: right === bottom ? "nwse-resize" : "nesw-resize" });
    }
  }
  const minSide = EDGE_HANDLE_MIN_RADII * handleHitRadius(touch);
  if (Math.abs(b.x - a.x) >= minSide) {
    for (let price = 0; price < 2; price++) handles.push({ time: null, price, x: (a.x + b.x) / 2, y: ys[price]!, cursor: "ns-resize" });
  }
  if (Math.abs(b.y - a.y) >= minSide) {
    for (let time = 0; time < 2; time++) handles.push({ time, price: null, x: xs[time]!, y: (a.y + b.y) / 2, cursor: "ew-resize" });
  }
  return handles;
}

/** The handles a drawing shows, in screen pixels. A brush stroke has none: it only moves as a whole. */
export function drawingHandles(drawing: Drawing, view: View, time: DrawingContext, touch: boolean): DrawingHandle[] {
  if (drawing.points.length < 2 || drawing.type === "brush") return [];
  if (isZoneTool(drawing.type)) {
    const a = screenPoint(drawing.points[0]!, view, time);
    const b = screenPoint(drawing.points[1]!, view, time);
    if (drawing.type !== "session-box") return boxHandles(a, b, touch);
    // A session box fills the plot's height whatever its anchors' price, so its two sides are its only handles.
    const y = view.area.top + view.area.height / 2;
    return [a, b].map(({ x }, index) => ({ time: index, price: null, x, y, cursor: "ew-resize" }));
  }
  const count = isSinglePointTool(drawing.type)
    ? 1
    : isMultiVertexTool(drawing.type)
      ? drawing.points.length
      : hasThreeAnchors(drawing.type) && drawing.points[2] ? 3 : 2;
  // Position levels keep their time, so they only go up and down.
  const cursor = isPositionTool(drawing.type) ? "ns-resize" : "grab";
  return drawing.points.slice(0, count).map((point, index) => ({ time: index, price: index, ...screenPoint(point, view, time), cursor }));
}

/**
 * The handle nearest to the pointer, if the pointer is close enough to it. Handles that sit close
 * together shrink to a third of their gap (never below the visible dot), which leaves room between
 * them to grab the drawing itself.
 */
export function nearestHandle(handles: readonly DrawingHandle[], screen: { x: number; y: number }, touch: boolean): DrawingHandle | null {
  let handle: DrawingHandle | null = null;
  let best = handleHitRadius(touch);
  for (const item of handles) {
    const gap = distance(item, screen);
    if (gap <= best && (handle === null || gap < best)) {
      handle = item;
      best = gap;
    }
  }
  if (!handle) return null;
  let spacing = Infinity;
  for (const item of handles) if (item !== handle) spacing = Math.min(spacing, distance(item, handle));
  const radius = Math.max(touch ? TOUCH_DRAWING_HANDLE_RADIUS_PX : DRAWING_HANDLE_RADIUS_PX, spacing / 3);
  return best <= radius ? handle : null;
}

/** The anchors after a box handle was dragged to `point`: only the sides the handle holds move. */
export function boxPointsAfterEdit(points: readonly DrawingPoint[], target: DrawingHandleTarget, point: DrawingPoint): DrawingPoint[] {
  return points.map((item, index) => ({
    time: index === target.time ? point.time : item.time,
    price: index === target.price ? point.price : item.price,
  }));
}
