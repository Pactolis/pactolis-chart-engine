/**
 * Chart-pattern drawing tools (#785, #786, #787): labelled pivots whose name, ratios and target zones come from the
 * points on every draw, so they follow a dragged point. Each tool is one row of `PATTERN_SHAPES`, and one
 * renderer and one hit test read that table.
 *
 * Loaded on first use together with extendedDrawingTools. The pure helpers are exported for hosts and tests.
 */
import { clampLabelY, placeVerticalLabels } from "../../core/axisLabelUtils.js";
import { tOr } from "../../core/chartLocaleFallbacks.js";
import type { ChartMessageKey } from "../../core/chartLocale.js";
import type {
  AnalysisDrawingPatternSnapshot,
  AnalysisPatternRuleBreak,
  AnalysisPatternValidation,
  AnalysisPatternWarning,
} from "../../core/analysisSnapshot.js";
import type { Drawing, DrawingContext, DrawingPoint, DrawingType, ElliottWaveDegree, HarmonicPatternId } from "../../core/drawingTypes.js";
import type { View } from "../../core/engine/view.js";
import { drawingLabelPillBg, uiColor } from "../../core/ui/seriesPalette.js";
import { clamp01, drawLine, normalizeRatioTolerance, screenPoint, segmentDistance } from "./drawingPrimitives.js";

type ScreenPoint = { x: number; y: number };
type Range = readonly [low: number, high: number];

/** A price ratio between two legs, named as "measured leg / reference leg". */
export type PatternRatio = "AB/XA" | "BC/AB" | "XC/XA" | "CD/BC" | "AD/XA" | "CD/XC";

export interface HarmonicPattern {
  readonly id: HarmonicPatternId;
  readonly labelKey: ChartMessageKey;
  /** Null: point B is not checked. */
  readonly b: Range | null;
  readonly c: { readonly ratio: "BC/AB" | "XC/XA"; readonly range: Range };
  readonly d: { readonly ratio: "AD/XA" | "CD/XC" | "CD/BC"; readonly range: Range };
  /** True when point B legitimately extends past X (only `5-0`). */
  readonly allowBPastX?: boolean;
}

const exactly = (value: number): Range => [value, value];
const RETRACED_C = { ratio: "BC/AB", range: [0.382, 0.886] } as const;

/** Existing 8 patterns checked first in auto mode so matched names for existing drawings never change. */
const BASE_HARMONIC_COUNT = 8;

/** Every ratio the harmonic names and target zones use. The AB leg is always measured as AB/XA. */
export const HARMONIC_PATTERNS: readonly HarmonicPattern[] = [
  { id: "gartley", labelKey: "draw.harmonicPattern.gartley", b: exactly(0.618), c: RETRACED_C, d: { ratio: "AD/XA", range: exactly(0.786) } },
  { id: "bat", labelKey: "draw.harmonicPattern.bat", b: [0.382, 0.5], c: RETRACED_C, d: { ratio: "AD/XA", range: exactly(0.886) } },
  { id: "alt-bat", labelKey: "draw.harmonicPattern.alt-bat", b: exactly(0.382), c: RETRACED_C, d: { ratio: "AD/XA", range: exactly(1.13) } },
  { id: "butterfly", labelKey: "draw.harmonicPattern.butterfly", b: exactly(0.786), c: RETRACED_C, d: { ratio: "AD/XA", range: exactly(1.27) } },
  { id: "crab", labelKey: "draw.harmonicPattern.crab", b: [0.382, 0.618], c: RETRACED_C, d: { ratio: "AD/XA", range: exactly(1.618) } },
  { id: "deep-crab", labelKey: "draw.harmonicPattern.deep-crab", b: exactly(0.886), c: RETRACED_C, d: { ratio: "AD/XA", range: exactly(1.618) } },
  { id: "shark", labelKey: "draw.harmonicPattern.shark", b: null, c: { ratio: "BC/AB", range: [1.13, 1.618] }, d: { ratio: "CD/XC", range: [0.886, 1.13] } },
  { id: "cypher", labelKey: "draw.harmonicPattern.cypher", b: [0.382, 0.618], c: { ratio: "XC/XA", range: [1.272, 1.414] }, d: { ratio: "CD/XC", range: exactly(0.786) } },
  { id: "nen-star", labelKey: "draw.harmonicPattern.nen-star", b: [0.382, 0.618], c: { ratio: "XC/XA", range: [1.414, 2.14] }, d: { ratio: "CD/XC", range: exactly(1.272) } },
  { id: "5-0", labelKey: "draw.harmonicPattern.5-0", b: [1.13, 1.618], c: { ratio: "BC/AB", range: [1.618, 2.24] }, d: { ratio: "CD/BC", range: exactly(0.5) }, allowBPastX: true },
];

/** Fibonacci ratio ranges for the 6-point Three Drives reversal pattern (`0 -> 1 -> A -> 2 -> B -> 3`). */
export const THREE_DRIVES_RATIOS = {
  "A/1": [0.618, 0.786] as Range,
  "2/A": [1.272, 1.618] as Range,
  "B/2": [0.618, 0.786] as Range,
  "3/B": [1.272, 1.618] as Range,
} as const;

/** The dashed line between two points and the ratio written on it; `b`, `c` and `d` follow the pattern in force. */
interface PatternConnector {
  readonly from: number;
  readonly to: number;
  readonly ratio: "b" | "c" | "d" | "CD/BC";
}

interface PatternShape {
  /** One label per point, null for a point without one. A Wyckoff drawing stores its own in `pointLabels`. */
  readonly labels: readonly (string | null)[];
  /** Wyckoff tools: events whose first occurrence sets the trading range, and the one that is phase C. */
  readonly wyckoff?: { readonly range: readonly [string, string]; readonly phaseC: string; readonly lastPoint: string };
  /** Harmonic tools: index of point A, so both read their legs the same way. */
  readonly a?: number;
  readonly fills?: readonly (readonly [number, number, number])[];
  readonly connectors?: readonly PatternConnector[];
  /** Elliott tools: the wave each wave is measured against, by point index. */
  readonly waves?: Readonly<Record<number, number>>;
  /** Sides that run through two points up to the time of a third one. */
  readonly sides?: readonly { readonly from: number; readonly to: number; readonly until: number }[];
}

const PATTERN_SHAPES: Partial<Record<DrawingType, PatternShape>> = {
  "harmonic-xabcd": {
    labels: ["X", "A", "B", "C", "D"],
    a: 1,
    fills: [[0, 1, 2], [2, 3, 4]],
    connectors: [
      { from: 0, to: 2, ratio: "b" },
      { from: 1, to: 3, ratio: "c" },
      { from: 2, to: 4, ratio: "CD/BC" },
      { from: 0, to: 4, ratio: "d" },
    ],
  },
  "harmonic-abcd": {
    labels: ["A", "B", "C", "D"],
    a: 0,
    fills: [],
    connectors: [{ from: 0, to: 2, ratio: "c" }, { from: 1, to: 3, ratio: "CD/BC" }],
  },
  "three-drives": {
    labels: ["0", "1", "A", "2", "B", "3"],
    connectors: [
      { from: 0, to: 2, ratio: "b" },
      { from: 1, to: 3, ratio: "c" },
      { from: 2, to: 4, ratio: "CD/BC" },
      { from: 3, to: 5, ratio: "d" },
    ],
  },
  "elliott-impulse": { labels: [null, "1", "2", "3", "4", "5"], waves: { 2: 1, 3: 1, 4: 3, 5: 1 } },
  "elliott-correction": { labels: [null, "A", "B", "C"], waves: { 2: 1, 3: 2 } },
  "elliott-triangle": {
    labels: [null, "A", "B", "C", "D", "E"],
    waves: { 2: 1, 3: 2, 4: 3, 5: 4 },
    sides: [{ from: 1, to: 3, until: 5 }, { from: 2, to: 4, until: 5 }],
  },
  "elliott-double": { labels: [null, "W", "X", "Y"], waves: { 2: 1, 3: 2 } },
  "elliott-triple": { labels: [null, "W", "X", "Y", "X", "Z"], waves: { 2: 1, 3: 2, 4: 3, 5: 4 } },
  "wyckoff-accumulation": { labels: [], wyckoff: { range: ["SC", "AR"], phaseC: "Spring", lastPoint: "LPS" } },
  "wyckoff-distribution": { labels: [], wyckoff: { range: ["BC", "AR"], phaseC: "UTAD", lastPoint: "LPSY" } },
  "power-of-three": { labels: ["A0", "A1", "M", "D"] },
  "swing-failure-pattern": { labels: ["Swing", "Sweep", "Close"] },
};

/** How each degree writes a count. Roman numerals go with lower-case letters, Arabic numbers with capitals. */
const WAVE_DEGREES: Readonly<Record<ElliottWaveDegree, { readonly roman?: "upper" | "lower"; readonly mark?: "parentheses" | "circle" }>> = {
  supercycle: { roman: "upper", mark: "parentheses" },
  cycle: { roman: "upper" },
  primary: { mark: "circle" },
  intermediate: { mark: "parentheses" },
  minor: {},
  minute: { roman: "lower", mark: "circle" },
  minuette: { roman: "lower", mark: "parentheses" },
  subminuette: { roman: "lower" },
};
const ROMAN = ["I", "II", "III", "IV", "V"];

export interface PatternPointLabel {
  readonly text: string;
  /** Drawn inside a circle, since fonts lack most circled labels. */
  readonly circled: boolean;
}

/** The label of the point at `index` as the drawing writes it, null where there is none. */
export function patternPointMark(drawing: Pick<Drawing, "type" | "waveDegree" | "pointLabels">, index: number): PatternPointLabel | null {
  const shape = PATTERN_SHAPES[drawing.type];
  const label = shape?.wyckoff ? drawing.pointLabels?.[index] : shape?.labels[index];
  if (!shape || !label) return null;
  if (!shape.waves) return { text: label, circled: false };
  const { roman, mark } = WAVE_DEGREES[drawing.waveDegree ?? "minor"] ?? {};
  const number = ROMAN[Number(label) - 1];
  let text = label;
  if (roman) text = number === undefined || roman === "lower" ? (number ?? label).toLowerCase() : number;
  return { text: mark === "parentheses" ? `(${text})` : text, circled: mark === "circle" };
}

/** Text of the label of the point at `index`, null where the tool has none. */
export function patternPointLabel(drawing: Pick<Drawing, "type" | "waveDegree" | "pointLabels">, index: number): string | null {
  return patternPointMark(drawing, index)?.text ?? null;
}

/** The points the user has set: while a drawing is being placed, its last point only follows the pointer. */
function placedPoints(drawing: Drawing): readonly DrawingPoint[] {
  return drawing.dataState === "placing" ? drawing.points.slice(0, -1) : drawing.points;
}

/**
 * The value of a ratio, from price differences only, so a logarithmic axis changes nothing. It is negative when
 * the measured leg runs the wrong way, and NaN while a point it needs is missing or the reference leg is flat.
 */
export function patternRatio(ratio: PatternRatio, points: readonly DrawingPoint[], a: number): number {
  const price = (index: number): number => points[index]?.price ?? Number.NaN;
  const [x, pa, b, c, d] = [price(a - 1), price(a), price(a + 1), price(a + 2), price(a + 3)] as const;
  const [measured, reference] = {
    "AB/XA": [pa - b, pa - x],
    "BC/AB": [c - b, pa - b],
    "XC/XA": [c - x, pa - x],
    "CD/BC": [c - d, c - b],
    "AD/XA": [pa - d, pa - x],
    "CD/XC": [c - d, c - x],
  }[ratio] as [number, number];
  return reference === 0 ? Number.NaN : measured / reference;
}

/** Relative distance of `value` from the range, 0 inside it; Infinity when it is past the tolerance or not a number. */
function rangeDeviation(value: number, [low, high]: Range, tolerance: number): number {
  if (!Number.isFinite(value)) return Number.POSITIVE_INFINITY;
  const deviation = Math.max(0, (low - value) / low, (value - high) / high);
  // The epsilon keeps a value that sits exactly on the limit inside it.
  return deviation <= tolerance + 1e-9 ? deviation : Number.POSITIVE_INFINITY;
}

/** Points run forward in time, every leg turns, and B stays on A's side of X unless `allowBPastX` is set (for `5-0`). */
function isHarmonicShape(points: readonly DrawingPoint[], allowBPastX = false): boolean {
  let previous = 0;
  for (let index = 1; index < points.length; index++) {
    if (points[index]!.time < points[index - 1]!.time) return false;
    const leg = Math.sign(points[index]!.price - points[index - 1]!.price);
    if (leg === 0 || leg === previous) return false;
    previous = leg;
  }
  return allowBPastX || points.length < 3 || patternRatio("AB/XA", points, 1) <= 1;
}

/** Deviation of B and C together; Infinity when one of them does not fit. */
function abcDeviation(pattern: HarmonicPattern, points: readonly DrawingPoint[], tolerance: number): number {
  const b = pattern.b ? rangeDeviation(patternRatio("AB/XA", points, 1), pattern.b, tolerance) : 0;
  return b + rangeDeviation(patternRatio(pattern.c.ratio, points, 1), pattern.c.range, tolerance);
}

function bestHarmonicInList(
  candidates: readonly HarmonicPattern[],
  points: readonly DrawingPoint[],
  limit: number,
  strictShape: boolean,
  extendedShape: boolean,
): HarmonicPatternId | null {
  let best: HarmonicPatternId | null = null;
  let bestDeviation = Number.POSITIVE_INFINITY;
  for (const pattern of candidates) {
    if (pattern.allowBPastX ? !extendedShape : !strictShape) continue;
    const deviation = abcDeviation(pattern, points, limit) + rangeDeviation(patternRatio(pattern.d.ratio, points, 1), pattern.d.range, limit);
    if (deviation < bestDeviation) {
      best = pattern.id;
      bestDeviation = deviation;
    }
  }
  return best;
}

/** The pattern whose ranges X, A, B, C and D fit best, or null. Existing 8 patterns are always tried first. */
export function matchHarmonicPattern(points: readonly DrawingPoint[], tolerance?: number): HarmonicPatternId | null {
  if (points.length !== 5) return null;
  const strictShape = isHarmonicShape(points, false);
  const extendedShape = strictShape || isHarmonicShape(points, true);
  if (!extendedShape) return null;
  const limit = normalizeRatioTolerance(tolerance);
  return (
    bestHarmonicInList(HARMONIC_PATTERNS.slice(0, BASE_HARMONIC_COUNT), points, limit, strictShape, false)
    ?? bestHarmonicInList(HARMONIC_PATTERNS.slice(BASE_HARMONIC_COUNT), points, limit, strictShape, extendedShape)
  );
}

export interface HarmonicTarget {
  /** Null for the ABCD target, which has no pattern name. */
  readonly pattern: HarmonicPatternId | null;
  readonly low: number;
  readonly high: number;
}

/**
 * Where D belongs once X, A, B and C are placed: one price range for each pattern B and C fit, or only
 * for `chosen`. A single ratio is widened by the tolerance; a range is used as it is.
 */
export function harmonicTargets(points: readonly DrawingPoint[], tolerance?: number, chosen?: Drawing["harmonicPattern"]): HarmonicTarget[] {
  if (points.length !== 4) return [];
  const strictShape = isHarmonicShape(points, false);
  const extendedShape = strictShape || isHarmonicShape(points, true);
  if (!extendedShape) return [];
  const [x, a, b, c] = points as [DrawingPoint, DrawingPoint, DrawingPoint, DrawingPoint];
  const limit = normalizeRatioTolerance(tolerance);
  return HARMONIC_PATTERNS
    .filter((pattern) => {
      if (pattern.allowBPastX ? !extendedShape : !strictShape) return false;
      return chosen === undefined || chosen === "auto"
        ? Number.isFinite(abcDeviation(pattern, points, limit))
        : pattern.id === chosen;
    })
    .map((pattern) => {
      const [low, high] = pattern.d.range;
      const from = pattern.d.ratio === "AD/XA" ? a.price : c.price;
      const ref = pattern.d.ratio === "CD/BC" ? b.price : x.price;
      const prices = [low === high ? low * (1 - limit) : low, low === high ? high * (1 + limit) : high]
        .map((ratio) => from - ratio * (from - ref));
      return { pattern: pattern.id, low: Math.min(...prices), high: Math.max(...prices) };
    });
}

/** D zones of a drawing that has its C but not yet its D; the point that still follows the pointer does not count. */
export function patternTargets(drawing: Drawing): HarmonicTarget[] {
  const placed = placedPoints(drawing);
  if (drawing.type === "harmonic-xabcd") return harmonicTargets(placed, drawing.ratioTolerance, drawing.harmonicPattern);
  if (drawing.type !== "harmonic-abcd" || placed.length !== 3) return [];
  // CD = AB.
  const target = placed[2]!.price + placed[1]!.price - placed[0]!.price;
  return Number.isFinite(target) ? [{ pattern: null, low: target, high: target }] : [];
}

/** The pattern whose name and ratios a drawing shows: the chosen one, else the one its points match. */
export function drawingHarmonicPattern(drawing: Drawing): HarmonicPattern | null {
  if (drawing.type !== "harmonic-xabcd") return null;
  const chosen = drawing.harmonicPattern;
  const id = chosen === undefined || chosen === "auto" ? matchHarmonicPattern(drawing.points, drawing.ratioTolerance) : chosen;
  return HARMONIC_PATTERNS.find((pattern) => pattern.id === id) ?? null;
}

/**
 * Points of an impulse whose wave breaks a rule, read from the placed points only. Prices that just touch
 * a limit break nothing.
 * - Wave 2 may not pass the start of wave 1.
 * - Wave 3 may not be the shortest of 1, 3 and 5; that needs the end of wave 5.
 * - Wave 4 may not pass the end of wave 1, unless `waveDiagonal` is set.
 */
export function elliottRuleBreaks(drawing: Drawing): number[] {
  if (drawing.type !== "elliott-impulse") return [];
  const prices = placedPoints(drawing).map((point) => point.price);
  const direction = Math.sign(prices[1]! - prices[0]!);
  const length = (wave: number): number => Math.abs(prices[wave]! - prices[wave - 1]!);
  const broken: number[] = [];
  // Comparisons with a point that is not there are false.
  if (direction * (prices[2]! - prices[0]!) < 0) broken.push(2);
  if (length(3) < length(1) && length(3) < length(5)) broken.push(3);
  if (drawing.waveDiagonal !== true && direction * (prices[4]! - prices[1]!) < 0) broken.push(4);
  return broken;
}

/** Low and high of a Wyckoff trading range and the point it starts at; null while one of its two events is missing. */
export function wyckoffRange(drawing: Drawing): { from: number; low: number; high: number } | null {
  const events = PATTERN_SHAPES[drawing.type]?.wyckoff?.range;
  const [climax, rally] = events?.map((event) => drawing.pointLabels?.indexOf(event) ?? -1) ?? [-1, -1];
  const [a, b] = [drawing.points[climax!], drawing.points[rally!]];
  if (!a || !b) return null;
  return { from: Math.min(climax!, rally!), low: Math.min(a.price, b.price), high: Math.max(a.price, b.price) };
}

export interface WyckoffPhase {
  /** One letter, or the first and last of phases whose border has no event, like `B-D`. */
  readonly name: string;
  readonly from: number;
  readonly to: number;
}

/**
 * The phases between the points of a schematic. A ends at the first ST. C starts at the point before the Spring
 * (or UTAD) and ends there, or at a Test right after it. E starts at the last LPS (or LPSY) and needs a point after it.
 */
export function wyckoffPhases(drawing: Drawing): WyckoffPhase[] {
  const events = PATTERN_SHAPES[drawing.type]?.wyckoff;
  if (!events) return [];
  const last = drawing.points.length - 1;
  const labels = drawing.pointLabels ?? [];
  const phases: WyckoffPhase[] = [];
  const add = (name: string, from: number, to: number): void => { if (to > from) phases.push({ name, from, to }); };
  const c = labels.indexOf(events.phaseC);
  const st = labels.indexOf("ST");
  let open = "A";
  let start = 0;
  if (st >= 0 && (c < 0 || st < c)) {
    add("A", 0, st);
    open = "B";
    start = st;
  }
  if (c >= 0) {
    const before = Math.max(start, c - 1);
    add(open === "A" ? "A-B" : "B", start, before);
    start = labels[c + 1] === "Test" ? c + 1 : c;
    add("C", before, start);
    open = "D";
  }
  const lastSupport = labels.lastIndexOf(events.lastPoint);
  const end = lastSupport > start ? lastSupport : last;
  add(open === "D" ? "D" : `${open}-D`, start, end);
  add("E", end, last);
  return phases;
}

export interface PatternRatioLabel {
  readonly from: number;
  readonly to: number;
  readonly text: string;
  /** "Measured leg/reference leg" or "wave/reference wave", also where the text leaves it out. */
  readonly name: string;
  /** The value as the text writes it. */
  readonly value: number;
  /** The user chose the pattern and this ratio is outside its tolerance. */
  readonly warning: boolean;
}

/** The ratios of an Elliott count, each on the leg of the measured wave. */
function waveRatioLabels(points: readonly DrawingPoint[], shape: PatternShape): PatternRatioLabel[] {
  const length = (wave: number): number => Math.abs((points[wave]?.price ?? Number.NaN) - points[wave - 1]!.price);
  return Object.entries(shape.waves!).flatMap(([wave, reference]) => {
    const to = Number(wave);
    const value = to < points.length ? length(to) / length(reference) : Number.NaN;
    if (!Number.isFinite(value)) return [];
    const name = `${shape.labels[to]}/${shape.labels[reference]}`;
    return [{ from: to - 1, to, text: `${name} ${value.toFixed(3)}`, name, value: Number(value.toFixed(3)), warning: false }];
  });
}

function threeDrivesRatios(points: readonly DrawingPoint[], tolerance: number): PatternRatioLabel[] {
  const specs: readonly { from: number; to: number; name: keyof typeof THREE_DRIVES_RATIOS; num: [number, number]; den: [number, number] }[] = [
    { from: 0, to: 2, name: "A/1", num: [1, 2], den: [1, 0] },
    { from: 1, to: 3, name: "2/A", num: [3, 2], den: [1, 2] },
    { from: 2, to: 4, name: "B/2", num: [3, 4], den: [3, 2] },
    { from: 3, to: 5, name: "3/B", num: [5, 4], den: [3, 4] },
  ];
  return specs.flatMap(({ from, to, name, num, den }) => {
    const pNumA = points[num[0]]?.price;
    const pNumB = points[num[1]]?.price;
    const pDenA = points[den[0]]?.price;
    const pDenB = points[den[1]]?.price;
    if (pNumA === undefined || pNumB === undefined || pDenA === undefined || pDenB === undefined) return [];
    const reference = pDenA - pDenB;
    if (reference === 0) return [];
    const value = (pNumA - pNumB) / reference;
    if (!Number.isFinite(value)) return [];
    const text = Math.abs(value).toFixed(3);
    const range = THREE_DRIVES_RATIOS[name];
    return [{
      from,
      to,
      text: `${name} ${text}`,
      name,
      value: Number(text),
      warning: !Number.isFinite(rangeDeviation(value, range, tolerance)),
    }];
  });
}

/** The ratios a drawing writes. A harmonic ratio other than the usual one for its point is named. */
export function patternRatioLabels(drawing: Drawing): PatternRatioLabel[] {
  const shape = PATTERN_SHAPES[drawing.type];
  if (!shape) return [];
  if (shape.waves) return waveRatioLabels(drawing.points, shape);
  const tolerance = normalizeRatioTolerance(drawing.ratioTolerance);
  if (drawing.type === "three-drives") return threeDrivesRatios(drawing.points, tolerance);
  const pattern = drawingHarmonicPattern(drawing);
  const checks: Record<PatternConnector["ratio"], { ratio: PatternRatio; range: Range | null; usual: PatternRatio }> = {
    b: { ratio: "AB/XA", range: pattern?.b ?? null, usual: "AB/XA" },
    c: { ratio: pattern?.c.ratio ?? "BC/AB", range: pattern?.c.range ?? null, usual: "BC/AB" },
    d: { ratio: pattern?.d.ratio ?? "AD/XA", range: pattern?.d.range ?? null, usual: "AD/XA" },
    "CD/BC": { ratio: "CD/BC", range: null, usual: "CD/BC" },
  };
  return (shape.connectors ?? []).flatMap(({ from, to, ratio: key }) => {
    const { ratio, range, usual } = checks[key];
    const value = patternRatio(ratio, drawing.points, shape.a!);
    if (!Number.isFinite(value)) return [];
    const text = Math.abs(value).toFixed(3);
    return [{
      from,
      to,
      text: ratio === usual ? text : `${ratio} ${text}`,
      name: ratio,
      value: Number(text),
      warning: range !== null && !Number.isFinite(rangeDeviation(value, range, tolerance)),
    }];
  });
}

/** Name of the rule behind each point `elliottRuleBreaks` returns. */
const RULE_BREAK_NAMES: Readonly<Record<number, AnalysisPatternRuleBreak>> = {
  2: "wave-2-past-wave-1-start",
  3: "wave-3-shortest",
  4: "wave-4-past-wave-1-end",
};

/** Warning-only CD/BC reference ranges per harmonic pattern; never changes auto-mode matching or existing ratio warning flags. */
export const HARMONIC_CD_BC_RANGES: Partial<Record<HarmonicPatternId, Range>> = {
  gartley: [1.272, 1.618],
  bat: [1.618, 2.618],
  "alt-bat": [2.0, 3.618],
  butterfly: [1.618, 2.618],
  crab: [2.24, 3.618],
  "deep-crab": [2.0, 3.618],
  shark: [1.618, 2.24],
  cypher: [1.13, 2.24],
  "nen-star": [1.272, 2.0],
};

const round3 = (value: number): number => Number(value.toFixed(3));

function checkTimeAndAlternation(points: readonly DrawingPoint[], warnings: AnalysisPatternWarning[]): void {
  let previous = 0;
  for (let i = 1; i < points.length; i++) {
    const curr = points[i]!;
    const prev = points[i - 1]!;
    if (curr.time < prev.time) {
      warnings.push({
        code: "time-not-monotonic",
        category: "time",
        pointIndex: i,
        actual: curr.time,
        expected: `>= ${prev.time}`,
      });
    }
    const leg = Math.sign(curr.price - prev.price);
    if (leg === 0) {
      warnings.push({
        code: "leg-flat",
        category: "structure",
        pointIndex: i,
        actual: curr.price,
        expected: `!= ${prev.price}`,
      });
    } else if (previous !== 0 && leg === previous) {
      warnings.push({
        code: "non-alternating-leg",
        category: "structure",
        pointIndex: i,
        actual: curr.price,
        expected: previous > 0 ? `< ${prev.price}` : `> ${prev.price}`,
      });
    }
    if (leg !== 0) previous = leg;
  }
}

function checkTimeMonotonic(points: readonly DrawingPoint[], warnings: AnalysisPatternWarning[]): void {
  for (let i = 1; i < points.length; i++) {
    if (points[i]!.time < points[i - 1]!.time) {
      warnings.push({
        code: "time-not-monotonic",
        category: "time",
        pointIndex: i,
        actual: points[i]!.time,
        expected: `>= ${points[i - 1]!.time}`,
      });
    }
  }
}

function harmonicInvalidationPrice(pattern: HarmonicPattern, points: readonly DrawingPoint[], tolerance: number): number | null {
  if (points.length < 2) return null;
  const x = points[0]!.price;
  const a = points[1]!.price;
  if (!Number.isFinite(x) || !Number.isFinite(a)) return null;
  if (pattern.id === "5-0") {
    return points.length >= 4 && Number.isFinite(points[3]!.price) ? points[3]!.price : null;
  }
  if (pattern.id === "nen-star") {
    const c = points[3]?.price;
    return c !== undefined && Number.isFinite(c) ? c - pattern.d.range[1] * (1 + tolerance) * (c - x) : null;
  }
  if (pattern.d.ratio === "AD/XA" && pattern.d.range[1] > 1) {
    return a - pattern.d.range[1] * (1 + tolerance) * (a - x);
  }
  return x;
}

/**
 * Structured validation for pattern drawings. For in-progress drawings (`dataState === "placing"`),
 * only already-placed points are checked; unplaced trailing cursor points produce no warnings.
 */
export function patternValidation(drawing: Drawing): AnalysisPatternValidation {
  const placed = placedPoints(drawing);
  const warnings: AnalysisPatternWarning[] = [];
  let invalidationPrice: number | null = null;
  let timeRatio: number | null = null;
  let unmatched: boolean | undefined;

  if (drawing.type === "harmonic-xabcd") {
    checkTimeAndAlternation(placed, warnings);
    const chosen = drawing.harmonicPattern;
    const isAuto = chosen === undefined || chosen === "auto";
    const tolerance = normalizeRatioTolerance(drawing.ratioTolerance);
    const matchedId = isAuto
      ? (placed.length === 5 ? matchHarmonicPattern(placed, tolerance) : null)
      : chosen;
    const pattern = HARMONIC_PATTERNS.find((item) => item.id === matchedId) ?? null;

    if (placed.length >= 3) {
      const abXa = patternRatio("AB/XA", placed, 1);
      if (pattern?.allowBPastX !== true && Number.isFinite(abXa) && abXa > 1) {
        warnings.push({
          code: "b-past-x",
          category: "price",
          pointIndex: 2,
          actual: round3(abXa),
          expected: [0, 1],
        });
      }
      if (!isAuto && pattern?.b && !Number.isFinite(rangeDeviation(abXa, pattern.b, tolerance))) {
        warnings.push({
          code: "ratio-outside-range",
          category: "ratio",
          pointIndex: 2,
          actual: Number.isFinite(abXa) ? round3(abXa) : null,
          expected: pattern.b,
        });
      }
    }

    if (placed.length >= 4) {
      const bcAb = patternRatio("BC/AB", placed, 1);
      const isRetracementC = pattern === null || (pattern.c.ratio === "BC/AB" && pattern.c.range[1] <= 1);
      if (isRetracementC && Number.isFinite(bcAb) && bcAb > 1) {
        warnings.push({
          code: "c-past-a",
          category: "price",
          pointIndex: 3,
          actual: round3(bcAb),
          expected: pattern?.c.range ?? [0.382, 0.886],
        });
      }
      if (!isAuto && pattern) {
        const cVal = patternRatio(pattern.c.ratio, placed, 1);
        if (!Number.isFinite(rangeDeviation(cVal, pattern.c.range, tolerance))) {
          warnings.push({
            code: "ratio-outside-range",
            category: "ratio",
            pointIndex: 3,
            actual: Number.isFinite(cVal) ? round3(cVal) : null,
            expected: pattern.c.range,
          });
        }
      }
    }

    if (pattern && placed.length >= 2) {
      invalidationPrice = harmonicInvalidationPrice(pattern, placed, tolerance);
    }

    if (placed.length >= 5) {
      const dtAB = placed[2]!.time - placed[1]!.time;
      const dtCD = placed[4]!.time - placed[3]!.time;
      if (dtAB > 0) timeRatio = round3(dtCD / dtAB);

      if (pattern) {
        if (!isAuto) {
          const dVal = patternRatio(pattern.d.ratio, placed, 1);
          if (!Number.isFinite(rangeDeviation(dVal, pattern.d.range, tolerance))) {
            warnings.push({
              code: "ratio-outside-range",
              category: "ratio",
              pointIndex: 4,
              actual: Number.isFinite(dVal) ? round3(dVal) : null,
              expected: pattern.d.range,
            });
          }
        }
        const cdBcRange = HARMONIC_CD_BC_RANGES[pattern.id];
        if (cdBcRange) {
          const cdBc = patternRatio("CD/BC", placed, 1);
          if (!Number.isFinite(rangeDeviation(cdBc, cdBcRange, tolerance))) {
            warnings.push({
              code: "cd-bc-outside-range",
              category: "ratio",
              pointIndex: 4,
              actual: Number.isFinite(cdBc) ? round3(cdBc) : null,
              expected: cdBcRange,
            });
          }
        }
        if (invalidationPrice !== null) {
          const direction = pattern.id === "5-0"
            ? Math.sign(placed[2]!.price - placed[3]!.price)
            : Math.sign(placed[1]!.price - placed[0]!.price);
          if (direction !== 0 && direction * (placed[4]!.price - invalidationPrice) < 0) {
            warnings.push({
              code: "d-past-invalidation",
              category: "price",
              pointIndex: 4,
              actual: placed[4]!.price,
              expected: direction > 0 ? `>= ${invalidationPrice}` : `<= ${invalidationPrice}`,
            });
          }
        }
      } else if (isAuto) {
        unmatched = true;
        warnings.push({
          code: "harmonic-unmatched",
          category: "structure",
          pointIndex: 4,
          actual: "none",
          expected: "matching-harmonic-pattern",
        });
      }
    }

    return {
      warnings,
      ...(invalidationPrice !== null ? { invalidationPrice } : {}),
      ...(timeRatio !== null ? { timeRatio } : {}),
      ...(unmatched ? { unmatched: true } : {}),
    };
  }

  if (drawing.type === "three-drives") {
    checkTimeAndAlternation(placed, warnings);
    const tolerance = normalizeRatioTolerance(drawing.ratioTolerance);
    const labels = threeDrivesRatios(placed, tolerance);
    for (const item of labels) {
      if (item.warning) {
        warnings.push({
          code: "ratio-outside-range",
          category: "ratio",
          pointIndex: item.to,
          actual: item.value,
          expected: THREE_DRIVES_RATIOS[item.name as keyof typeof THREE_DRIVES_RATIOS],
        });
      }
    }
    if (placed.length >= 6) {
      const dt1 = placed[1]!.time - placed[0]!.time;
      const dt3 = placed[5]!.time - placed[4]!.time;
      if (dt1 > 0) timeRatio = round3(dt3 / dt1);
    }
    return { warnings, ...(timeRatio !== null ? { timeRatio } : {}) };
  }

  if (drawing.type === "harmonic-abcd") {
    checkTimeAndAlternation(placed, warnings);
    const tolerance = normalizeRatioTolerance(drawing.ratioTolerance);
    if (placed.length >= 3) {
      const bcAb = patternRatio("BC/AB", placed, 0);
      const expected: Range = [0.382, 0.886];
      if (!Number.isFinite(rangeDeviation(bcAb, expected, tolerance))) {
        warnings.push({
          code: "bc-ab-outside-range",
          category: "ratio",
          pointIndex: 2,
          actual: Number.isFinite(bcAb) ? round3(bcAb) : null,
          expected,
        });
      }
    }
    if (placed.length >= 4) {
      const cdBc = patternRatio("CD/BC", placed, 0);
      const expected: Range = [1.13, 2.618];
      if (!Number.isFinite(rangeDeviation(cdBc, expected, tolerance))) {
        warnings.push({
          code: "cd-bc-outside-range",
          category: "ratio",
          pointIndex: 3,
          actual: Number.isFinite(cdBc) ? round3(cdBc) : null,
          expected,
        });
      }
      const dtAB = placed[1]!.time - placed[0]!.time;
      const dtCD = placed[3]!.time - placed[2]!.time;
      if (dtAB > 0) timeRatio = round3(dtCD / dtAB);
    }
    return { warnings, ...(timeRatio !== null ? { timeRatio } : {}) };
  }

  if (drawing.type === "elliott-impulse") {
    checkTimeAndAlternation(placed, warnings);
    const prices = placed.map((point) => point.price);
    const dir = prices.length >= 2 ? Math.sign(prices[1]! - prices[0]!) : 0;
    const len = (wave: number): number => Math.abs(prices[wave]! - prices[wave - 1]!);
    if (prices.length >= 3 && dir !== 0 && dir * (prices[2]! - prices[0]!) < 0) {
      warnings.push({
        code: "wave-2-past-wave-1-start",
        category: "price",
        pointIndex: 2,
        actual: prices[2]!,
        expected: dir > 0 ? `>= ${prices[0]!}` : `<= ${prices[0]!}`,
      });
    }
    if (prices.length >= 4 && dir !== 0 && dir * (prices[3]! - prices[1]!) <= 0) {
      warnings.push({
        code: "wave-3-below-wave-1",
        category: "price",
        pointIndex: 3,
        actual: prices[3]!,
        expected: dir > 0 ? `> ${prices[1]!}` : `< ${prices[1]!}`,
      });
    }
    if (prices.length >= 6 && len(3) < len(1) && len(3) < len(5)) {
      warnings.push({
        code: "wave-3-shortest",
        category: "price",
        pointIndex: 3,
        actual: round3(len(3)),
        expected: `>= ${round3(Math.min(len(1), len(5)))}`,
      });
    }
    if (prices.length >= 5 && dir !== 0) {
      if (drawing.waveDiagonal !== true && dir * (prices[4]! - prices[1]!) < 0) {
        warnings.push({
          code: "wave-4-past-wave-1-end",
          category: "price",
          pointIndex: 4,
          actual: prices[4]!,
          expected: dir > 0 ? `>= ${prices[1]!}` : `<= ${prices[1]!}`,
        });
      }
      if (drawing.waveDiagonal === true && dir * (prices[4]! - prices[2]!) < 0) {
        warnings.push({
          code: "diagonal-wave-4-past-wave-2",
          category: "price",
          pointIndex: 4,
          actual: prices[4]!,
          expected: dir > 0 ? `>= ${prices[2]!}` : `<= ${prices[2]!}`,
        });
      }
      const dtW2 = placed[2]!.time - placed[1]!.time;
      const dtW4 = placed[4]!.time - placed[3]!.time;
      if (dtW2 > 0) timeRatio = round3(dtW4 / dtW2);
    }
    return { warnings, ...(timeRatio !== null ? { timeRatio } : {}) };
  }

  if (drawing.type === "elliott-correction" || drawing.type === "elliott-triangle" || drawing.type === "elliott-double" || drawing.type === "elliott-triple") {
    checkTimeAndAlternation(placed, warnings);
    if (drawing.type === "elliott-triangle" && placed.length >= 4) {
      for (let i = 3; i < placed.length; i++) {
        const prevLen = Math.abs(placed[i - 1]!.price - placed[i - 2]!.price);
        const currLen = Math.abs(placed[i]!.price - placed[i - 1]!.price);
        if (prevLen > 0 && currLen > prevLen) {
          warnings.push({
            code: "triangle-leg-expanding",
            category: "structure",
            pointIndex: i,
            actual: round3(currLen),
            expected: `<= ${round3(prevLen)}`,
          });
        }
      }
    }
    return { warnings };
  }

  if (drawing.type === "wyckoff-accumulation" || drawing.type === "wyckoff-distribution") {
    checkTimeMonotonic(placed, warnings);
    const labels = (drawing.pointLabels ?? []).slice(0, placed.length);
    const idxOf = (event: string): number => labels.indexOf(event);
    if (drawing.type === "wyckoff-accumulation") {
      const ps = idxOf("PS");
      const sc = idxOf("SC");
      const ar = idxOf("AR");
      const spring = idxOf("Spring");
      const sos = idxOf("SOS");
      if (ps >= 0 && sc >= 0 && placed[sc]!.price > placed[ps]!.price) {
        warnings.push({ code: "wyckoff-sc-above-ps", category: "price", pointIndex: sc, actual: placed[sc]!.price, expected: `<= ${placed[ps]!.price}` });
      }
      if (sc >= 0 && ar >= 0 && placed[ar]!.price <= placed[sc]!.price) {
        warnings.push({ code: "wyckoff-ar-not-above-sc", category: "price", pointIndex: ar, actual: placed[ar]!.price, expected: `> ${placed[sc]!.price}` });
      }
      if (spring >= 0 && sc >= 0 && placed[spring]!.price >= placed[sc]!.price) {
        warnings.push({ code: "wyckoff-spring-not-below-sc", category: "price", pointIndex: spring, actual: placed[spring]!.price, expected: `< ${placed[sc]!.price}` });
      }
      if (sos >= 0 && ar >= 0 && placed[sos]!.price <= placed[ar]!.price) {
        warnings.push({ code: "wyckoff-sos-not-above-ar", category: "price", pointIndex: sos, actual: placed[sos]!.price, expected: `> ${placed[ar]!.price}` });
      }
    } else {
      const psy = idxOf("PSY");
      const bc = idxOf("BC");
      const ar = idxOf("AR");
      const utad = idxOf("UTAD");
      const sow = idxOf("SOW");
      if (psy >= 0 && bc >= 0 && placed[bc]!.price < placed[psy]!.price) {
        warnings.push({ code: "wyckoff-bc-below-psy", category: "price", pointIndex: bc, actual: placed[bc]!.price, expected: `>= ${placed[psy]!.price}` });
      }
      if (bc >= 0 && ar >= 0 && placed[ar]!.price >= placed[bc]!.price) {
        warnings.push({ code: "wyckoff-ar-not-below-bc", category: "price", pointIndex: ar, actual: placed[ar]!.price, expected: `< ${placed[bc]!.price}` });
      }
      if (utad >= 0 && bc >= 0 && placed[utad]!.price <= placed[bc]!.price) {
        warnings.push({ code: "wyckoff-utad-not-above-bc", category: "price", pointIndex: utad, actual: placed[utad]!.price, expected: `> ${placed[bc]!.price}` });
      }
      if (sow >= 0 && ar >= 0 && placed[sow]!.price >= placed[ar]!.price) {
        warnings.push({ code: "wyckoff-sow-not-below-ar", category: "price", pointIndex: sow, actual: placed[sow]!.price, expected: `< ${placed[ar]!.price}` });
      }
    }
    return { warnings };
  }

  if (drawing.type === "power-of-three") {
    checkTimeMonotonic(placed, warnings);
    if (placed.length >= 3) {
      const accLow = Math.min(placed[0]!.price, placed[1]!.price);
      const accHigh = Math.max(placed[0]!.price, placed[1]!.price);
      const mPrice = placed[2]!.price;
      if (mPrice >= accLow && mPrice <= accHigh) {
        warnings.push({
          code: "po3-manipulation-inside-range",
          category: "price",
          pointIndex: 2,
          actual: mPrice,
          expected: [accLow, accHigh],
        });
      } else {
        invalidationPrice = mPrice;
        if (placed.length >= 4) {
          const dPrice = placed[3]!.price;
          const dirUp = mPrice < accLow;
          if ((dirUp && dPrice <= mPrice) || (!dirUp && dPrice >= mPrice)) {
            warnings.push({
              code: "po3-distribution-wrong-direction",
              category: "price",
              pointIndex: 3,
              actual: dPrice,
              expected: dirUp ? `> ${mPrice}` : `< ${mPrice}`,
            });
          }
        }
      }
    }
    return { warnings, ...(invalidationPrice !== null ? { invalidationPrice } : {}) };
  }

  if (drawing.type === "swing-failure-pattern") {
    checkTimeMonotonic(placed, warnings);
    if (placed.length >= 2) {
      const swingPrice = placed[0]!.price;
      const sweepPrice = placed[1]!.price;
      invalidationPrice = sweepPrice;
      if (sweepPrice === swingPrice) {
        warnings.push({
          code: "sfp-no-sweep",
          category: "price",
          pointIndex: 1,
          actual: sweepPrice,
          expected: `!= ${swingPrice}`,
        });
      } else if (placed.length >= 3) {
        const closePrice = placed[2]!.price;
        const highSweep = sweepPrice > swingPrice;
        if ((highSweep && closePrice > sweepPrice) || (!highSweep && closePrice < sweepPrice)) {
          warnings.push({
            code: "sfp-invalidated",
            category: "price",
            pointIndex: 2,
            actual: closePrice,
            expected: highSweep ? `<= ${sweepPrice}` : `>= ${sweepPrice}`,
          });
        } else if ((highSweep && closePrice >= swingPrice) || (!highSweep && closePrice <= swingPrice)) {
          warnings.push({
            code: "sfp-no-reclaim",
            category: "price",
            pointIndex: 2,
            actual: closePrice,
            expected: highSweep ? `< ${swingPrice}` : `> ${swingPrice}`,
          });
        }
      }
    }
    return { warnings, ...(invalidationPrice !== null ? { invalidationPrice } : {}) };
  }

  return { warnings };
}

export interface Po3RangeLevel {
  readonly multiplier: -1 | -2 | -2.5 | -4;
  readonly label: string;
  readonly price: number;
}

export interface Po3LevelsResult {
  readonly accLow: number;
  readonly accHigh: number;
  readonly rangeHeight: number;
  /** Direction of distribution expansion after the manipulation sweep, or null if manipulation stayed inside the box. */
  readonly direction: "up" | "down" | null;
  readonly levels: readonly Po3RangeLevel[];
}

const PO3_MULTIPLIERS: readonly (-1 | -2 | -2.5 | -4)[] = [-1, -2, -2.5, -4];

/**
 * Accumulation box bounds and `-1, -2, -2.5, -4` range-multiple projection levels for a `power-of-three` drawing.
 * Downside manipulation sweeps project upward from `accHigh`; upside sweeps project downward from `accLow`.
 */
export function po3Levels(drawing: Pick<Drawing, "type" | "points" | "dataState">): Po3LevelsResult | null {
  if (drawing.type !== "power-of-three") return null;
  const placed = drawing.dataState === "placing" ? drawing.points.slice(0, -1) : drawing.points;
  if (placed.length < 2) return null;
  const accLow = Math.min(placed[0]!.price, placed[1]!.price);
  const accHigh = Math.max(placed[0]!.price, placed[1]!.price);
  const rangeHeight = accHigh - accLow;
  const m = placed[2];
  if (!m || !(rangeHeight > 0)) return { accLow, accHigh, rangeHeight, direction: null, levels: [] };
  const direction = m.price < accLow ? "up" : m.price > accHigh ? "down" : null;
  if (direction === null) return { accLow, accHigh, rangeHeight, direction: null, levels: [] };
  const levels: Po3RangeLevel[] = PO3_MULTIPLIERS.map((multiplier) => ({
    multiplier,
    label: `${multiplier} SD`,
    price: direction === "up"
      ? accHigh + Math.abs(multiplier) * rangeHeight
      : accLow - Math.abs(multiplier) * rangeHeight,
  }));
  return { accLow, accHigh, rangeHeight, direction, levels };
}

/** What a pattern drawing shows, for the analysis snapshot: read from the same helpers the renderer uses. */
export function patternSnapshot(drawing: Drawing): AnalysisDrawingPatternSnapshot {
  const validation = patternValidation(drawing);
  return {
    ...(drawing.type === "harmonic-xabcd" ? { harmonicPattern: drawingHarmonicPattern(drawing)?.id ?? null } : {}),
    ...(PATTERN_SHAPES[drawing.type]?.waves ? { waveDegree: drawing.waveDegree ?? "minor" } : {}),
    ratios: patternRatioLabels(drawing).map(({ name, value, warning }) => ({ name, value, ...(warning ? { outsideRange: true as const } : {}) })),
    ruleBreaks: elliottRuleBreaks(drawing).map((point) => RULE_BREAK_NAMES[point]!),
    validation,
    points: drawing.points.map(({ time, price }, index) => ({ label: patternPointLabel(drawing, index), time, price })),
  };
}

/** The thin lines of a pattern, for drawing and hit testing: connectors between points and extended sides. */
function guideLines(shape: PatternShape, points: readonly ScreenPoint[]): [ScreenPoint, ScreenPoint][] {
  const lines = (shape.connectors ?? []).filter(({ to }) => points[to]).map(({ from, to }): [ScreenPoint, ScreenPoint] => [points[from]!, points[to]!]);
  for (const { from, to, until } of shape.sides ?? []) {
    const [start, through, limit] = [points[from], points[to], points[until]];
    if (!start || !through) continue;
    const extended = limit !== undefined && limit.x > through.x && through.x > start.x;
    lines.push([start, extended ? { x: limit.x, y: start.y + ((through.y - start.y) * (limit.x - start.x)) / (through.x - start.x) } : through]);
  }
  return lines;
}

const LETTER_FONT = "bold 12px ui-monospace, monospace";
const TEXT_FONT = "10px ui-monospace, monospace";
/** Advance of one 10px monospace character, close enough to size a background without measuring. */
const TEXT_CHAR_PX = 6.1;
const TEXT_BOX_PX = 13;
/** Distance from a pivot to the middle of its letter; clears the biggest selection handle. */
const LETTER_GAP_PX = 18;
const LETTER_CHAR_PX = 7.3;
/** Phase names sit below the labels of the lowest points. */
const PHASE_GAP_PX = 42;
/** Half the gap a phase border leaves around its point: the label and its text height. */
const EVENT_CLEARANCE_PX = LETTER_GAP_PX + 8;
const CIRCLE_MIN_RADIUS_PX = 8;
const TARGET_MIN_WIDTH_PX = 90;

/** A pivot above its neighbour carries its letter on top, one below it underneath. */
function outwardSide(points: readonly ScreenPoint[], index: number): 1 | -1 {
  const neighbour = points[index === 0 ? 1 : index - 1]!;
  return points[index]!.y <= neighbour.y ? -1 : 1;
}

function centredText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number): void {
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, x, y);
}

function drawTargets(ctx: CanvasRenderingContext2D, drawing: Drawing, points: readonly ScreenPoint[], view: View): void {
  const targets = patternTargets(drawing);
  if (!targets.length) return;
  const c = PATTERN_SHAPES[drawing.type]!.a! + 2;
  const left = points[c]!.x;
  const width = Math.max(TARGET_MIN_WIDTH_PX, left - points[c - 2]!.x);
  const labels = targets.map((target) => {
    const top = view.yOfPrice(target.high);
    const bottom = view.yOfPrice(target.low);
    ctx.save();
    ctx.globalAlpha *= clamp01(drawing.fillOpacity ?? 0.12);
    ctx.fillRect(left, top, width, bottom - top);
    ctx.restore();
    drawLine(ctx, left, top, left + width, top);
    if (bottom !== top) drawLine(ctx, left, bottom, left + width, bottom);
    const name = target.pattern ? tOr(HARMONIC_PATTERNS.find((pattern) => pattern.id === target.pattern)!.labelKey) : "AB = CD";
    return { desiredY: (top + bottom) / 2, priority: 0, boxH: TEXT_BOX_PX, name };
  });
  const visible = labels.filter((label) => label.desiredY >= view.area.top && label.desiredY <= view.area.top + view.area.height);
  const right = Math.min(left + width, view.area.left + view.area.width) - 4;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  for (const label of placeVerticalLabels(visible, view.area.top, view.area.top + view.area.height)) ctx.fillText(label.name, right, label.y);
}

/** The trading range behind a Wyckoff schematic and its phases under it, both up to the last point. */
function drawWyckoff(ctx: CanvasRenderingContext2D, drawing: Drawing, points: readonly ScreenPoint[], view: View): void {
  const right = points[points.length - 1]!.x;
  const range = drawing.showRange === false ? null : wyckoffRange(drawing);
  if (range) {
    const left = points[range.from]!.x;
    const [top, bottom] = [view.yOfPrice(range.high), view.yOfPrice(range.low)];
    ctx.save();
    ctx.globalAlpha *= clamp01(drawing.fillOpacity ?? 0.08);
    ctx.fillRect(left, top, right - left, bottom - top);
    ctx.restore();
    drawLine(ctx, left, top, right, top);
    drawLine(ctx, left, bottom, right, bottom);
  }
  if (drawing.showPhases === false) return;
  const top = Math.min(...points.map((point) => point.y));
  const y = Math.max(...points.map((point) => point.y)) + PHASE_GAP_PX;
  const phases = wyckoffPhases(drawing);
  phases.forEach(({ name, from, to }, index) => {
    if (index > 0) {
      // The border leaves its own point and event readable.
      const { x, y: pointY } = points[from]!;
      if (pointY - EVENT_CLEARANCE_PX > top) drawLine(ctx, x, top, x, pointY - EVENT_CLEARANCE_PX);
      drawLine(ctx, x, pointY + EVENT_CLEARANCE_PX, x, y);
    }
    centredText(ctx, name, (points[from]!.x + points[to]!.x) / 2, y);
  });
}

const BADGE_HEIGHT_PX = 14;
const BADGE_PAD_X_PX = 4;
const BADGE_OFFSET_X_PX = 6;

function drawPatternWarningBadge(
  ctx: CanvasRenderingContext2D,
  view: View,
  labelX: number,
  labelY: number,
  labelHalf: number,
  validation: AnalysisPatternValidation,
): void {
  const count = validation.warnings.length;
  if (count === 0 && validation.unmatched !== true) return;
  const text = count > 0 ? `! ${count}` : "!";
  const width = Math.max(BADGE_HEIGHT_PX, text.length * TEXT_CHAR_PX + BADGE_PAD_X_PX * 2);
  const minLeft = view.area.left + 1;
  const maxLeft = Math.max(minLeft, view.area.left + view.area.width - width - 1);
  const rightCandidate = labelX + labelHalf + BADGE_OFFSET_X_PX;
  const leftCandidate = labelX - labelHalf - BADGE_OFFSET_X_PX - width;
  const preferredLeft = rightCandidate <= maxLeft ? rightCandidate : leftCandidate;
  const left = Math.max(minLeft, Math.min(maxLeft, preferredLeft));
  const centerY = clampLabelY(view, labelY, BADGE_HEIGHT_PX);
  const top = centerY - BADGE_HEIGHT_PX / 2;

  ctx.save();
  ctx.setLineDash?.([]);
  ctx.lineWidth = 1;
  ctx.fillStyle = drawingLabelPillBg;
  ctx.fillRect(left, top, width, BADGE_HEIGHT_PX);
  ctx.strokeStyle = uiColor.warn;
  ctx.strokeRect(left, top, width, BADGE_HEIGHT_PX);
  ctx.font = TEXT_FONT;
  ctx.fillStyle = uiColor.warn;
  centredText(ctx, text, left + width / 2, centerY);
  ctx.restore();
}

function renderPo3(ctx: CanvasRenderingContext2D, drawing: Drawing, view: View, time: DrawingContext, displayName: string): void {
  const points = drawing.points.map((point) => screenPoint(point, view, time));
  if (points.length < 2) return;
  const left = Math.min(points[0]!.x, points[1]!.x);
  const right = Math.max(points[0]!.x, points[1]!.x);
  const top = Math.min(points[0]!.y, points[1]!.y);
  const bottom = Math.max(points[0]!.y, points[1]!.y);
  const validation = patternValidation(drawing);
  const manipInvalid = validation.warnings.some((w) => w.code === "po3-manipulation-inside-range");

  ctx.save();
  // Accumulation box
  if (drawing.showRange !== false) {
    ctx.save();
    ctx.globalAlpha *= clamp01(drawing.fillOpacity ?? 0.12);
    ctx.fillRect(left, top, right - left, bottom - top);
    ctx.restore();
    ctx.strokeRect(left, top, right - left, bottom - top);
    ctx.font = TEXT_FONT;
    centredText(ctx, "A", (left + right) / 2, top + Math.min(10, Math.max(0, (bottom - top) / 2)));
  }

  // Optional UTC daily open reference line
  if (typeof drawing.openPrice === "number" && Number.isFinite(drawing.openPrice)) {
    const openY = view.yOfPrice(drawing.openPrice);
    const maxRight = Math.max(...points.map((p) => p.x));
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 1;
    drawLine(ctx, left, openY, maxRight, openY);
    ctx.restore();
  }

  // Manipulation leg & marker
  if (points[2]) {
    ctx.save();
    ctx.setLineDash([4, 4]);
    drawLine(ctx, points[1]!.x, points[1]!.y, points[2]!.x, points[2]!.y);
    ctx.restore();
    ctx.fillStyle = manipInvalid ? uiColor.warn : drawing.color;
    ctx.beginPath();
    ctx.arc(points[2]!.x, points[2]!.y, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.font = LETTER_FONT;
    centredText(ctx, "M", points[2]!.x, points[2]!.y + outwardSide(points, 2) * LETTER_GAP_PX);
  }

  // Distribution leg
  if (points[3]) {
    ctx.fillStyle = drawing.color;
    drawLine(ctx, points[2]!.x, points[2]!.y, points[3]!.x, points[3]!.y);
    ctx.font = LETTER_FONT;
    centredText(ctx, "D", points[3]!.x, points[3]!.y + outwardSide(points, 3) * LETTER_GAP_PX);
  }

  if (drawing.showLabel !== false) {
    const last = points[points.length - 1]!;
    const labelY = clampLabelY(view, last.y - LETTER_GAP_PX - TEXT_BOX_PX, TEXT_BOX_PX);
    ctx.font = TEXT_FONT;
    ctx.fillStyle = drawing.color;
    centredText(ctx, displayName, last.x, labelY);
    drawPatternWarningBadge(ctx, view, last.x, labelY, (displayName.length * TEXT_CHAR_PX) / 2, validation);
  }
  ctx.restore();
}

function po3HitTest(drawing: Drawing, p: ScreenPoint, view: View, time: DrawingContext, tolerance: number): boolean {
  const points = drawing.points.map((point) => screenPoint(point, view, time));
  if (points.length < 2) return false;
  const left = Math.min(points[0]!.x, points[1]!.x);
  const right = Math.max(points[0]!.x, points[1]!.x);
  const top = Math.min(points[0]!.y, points[1]!.y);
  const bottom = Math.max(points[0]!.y, points[1]!.y);
  const segments: [ScreenPoint, ScreenPoint][] = [
    [{ x: left, y: top }, { x: right, y: top }],
    [{ x: right, y: top }, { x: right, y: bottom }],
    [{ x: right, y: bottom }, { x: left, y: bottom }],
    [{ x: left, y: bottom }, { x: left, y: top }],
  ];
  if (points[2]) segments.push([points[1]!, points[2]!]);
  if (points[3]) segments.push([points[2]!, points[3]!]);
  if (typeof drawing.openPrice === "number" && Number.isFinite(drawing.openPrice)) {
    const openY = view.yOfPrice(drawing.openPrice);
    segments.push([{ x: left, y: openY }, { x: Math.max(...points.map((pt) => pt.x)), y: openY }]);
  }
  return segments.some(([from, to]) => segmentDistance(p, from, to) <= tolerance);
}

function renderSfp(ctx: CanvasRenderingContext2D, drawing: Drawing, view: View, time: DrawingContext, displayName: string): void {
  const points = drawing.points.map((point) => screenPoint(point, view, time));
  if (points.length < 2) return;
  const validation = patternValidation(drawing);
  const hasIssue = validation.warnings.some((w) => w.category === "price");
  const refY = points[0]!.y;
  const maxRight = Math.max(...points.map((pt) => pt.x));

  ctx.save();
  // Reference swing level dashed horizontal line
  ctx.save();
  ctx.setLineDash([4, 4]);
  drawLine(ctx, points[0]!.x, refY, maxRight, refY);
  ctx.restore();

  // Sweep and reclaim legs
  ctx.strokeStyle = hasIssue ? uiColor.warn : drawing.color;
  ctx.fillStyle = hasIssue ? uiColor.warn : drawing.color;
  ctx.beginPath();
  ctx.moveTo(points[0]!.x, points[0]!.y);
  for (const pt of points.slice(1)) ctx.lineTo(pt.x, pt.y);
  ctx.stroke();

  // Sweep wick extreme marker
  ctx.beginPath();
  ctx.arc(points[1]!.x, points[1]!.y, 3.5, 0, Math.PI * 2);
  ctx.fill();

  const labels = ["Swing", "Sweep", "Close"];
  ctx.font = TEXT_FONT;
  points.forEach((pt, index) => {
    const label = labels[index];
    if (!label) return;
    centredText(ctx, label, pt.x, pt.y + outwardSide(points, index) * LETTER_GAP_PX);
  });

  if (drawing.showLabel !== false) {
    const last = points[points.length - 1]!;
    const labelY = clampLabelY(view, last.y - LETTER_GAP_PX - TEXT_BOX_PX, TEXT_BOX_PX);
    centredText(ctx, displayName, last.x, labelY);
    drawPatternWarningBadge(ctx, view, last.x, labelY, (displayName.length * TEXT_CHAR_PX) / 2, validation);
  }
  ctx.restore();
}

function sfpHitTest(drawing: Drawing, p: ScreenPoint, view: View, time: DrawingContext, tolerance: number): boolean {
  const points = drawing.points.map((point) => screenPoint(point, view, time));
  if (points.length < 2) return false;
  const refY = points[0]!.y;
  const maxRight = Math.max(...points.map((pt) => pt.x));
  const segments: [ScreenPoint, ScreenPoint][] = [
    [{ x: points[0]!.x, y: refY }, { x: maxRight, y: refY }],
    [points[0]!, points[1]!],
  ];
  if (points[2]) segments.push([points[1]!, points[2]!]);
  return segments.some(([from, to]) => segmentDistance(p, from, to) <= tolerance);
}

/** Draws a pattern tool from its anchors. `displayName` is the drawing's text or, without one, its numbered type name. */
export function renderPattern(ctx: CanvasRenderingContext2D, drawing: Drawing, view: View, time: DrawingContext, displayName: string): void {
  if (drawing.type === "power-of-three") {
    renderPo3(ctx, drawing, view, time, displayName);
    return;
  }
  if (drawing.type === "swing-failure-pattern") {
    renderSfp(ctx, drawing, view, time, displayName);
    return;
  }
  const shape = PATTERN_SHAPES[drawing.type];
  if (!shape) return;
  const points = drawing.points.map((point) => screenPoint(point, view, time));
  ctx.save();

  ctx.save();
  ctx.globalAlpha *= clamp01(drawing.fillOpacity ?? 0.12);
  for (const corners of shape.fills ?? []) {
    if (corners.some((index) => !points[index])) continue;
    ctx.beginPath();
    ctx.moveTo(points[corners[0]]!.x, points[corners[0]]!.y);
    ctx.lineTo(points[corners[1]]!.x, points[corners[1]]!.y);
    ctx.lineTo(points[corners[2]]!.x, points[corners[2]]!.y);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();

  ctx.beginPath();
  ctx.moveTo(points[0]!.x, points[0]!.y);
  for (const point of points.slice(1)) ctx.lineTo(point.x, point.y);
  ctx.stroke();

  ctx.font = TEXT_FONT;
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 4]);
  for (const [from, to] of guideLines(shape, points)) drawLine(ctx, from.x, from.y, to.x, to.y);
  drawTargets(ctx, drawing, points, view);
  if (shape.wyckoff) drawWyckoff(ctx, drawing, points, view);
  ctx.setLineDash([]);

  if (drawing.showRatios !== false) {
    for (const { from, to, text, warning } of patternRatioLabels(drawing)) {
      const x = (points[from]!.x + points[to]!.x) / 2;
      const y = (points[from]!.y + points[to]!.y) / 2;
      const width = text.length * TEXT_CHAR_PX + 6;
      ctx.fillStyle = drawingLabelPillBg;
      ctx.fillRect(x - width / 2, y - TEXT_BOX_PX / 2, width, TEXT_BOX_PX);
      ctx.fillStyle = warning ? uiColor.warn : drawing.color;
      centredText(ctx, text, x, y);
    }
  }

  const broken = elliottRuleBreaks(drawing);
  ctx.font = LETTER_FONT;
  points.forEach((point, index) => {
    const label = patternPointMark(drawing, index);
    if (!label) return;
    const y = point.y + outwardSide(points, index) * LETTER_GAP_PX;
    ctx.fillStyle = ctx.strokeStyle = broken.includes(index) ? uiColor.warn : drawing.color;
    centredText(ctx, label.text, point.x, y);
    if (!label.circled) return;
    ctx.beginPath();
    ctx.arc(point.x, y, Math.max(CIRCLE_MIN_RADIUS_PX, (label.text.length * LETTER_CHAR_PX) / 2 + 2), 0, Math.PI * 2);
    ctx.stroke();
  });
  ctx.fillStyle = drawing.color;

  if (drawing.showLabel !== false) {
    const pattern = drawing.text?.trim() ? null : drawingHarmonicPattern(drawing);
    const name = pattern ? tOr(pattern.labelKey) : displayName;
    const last = points.length - 1;
    const half = (name.length * TEXT_CHAR_PX) / 2 + 2;
    const { left, width } = view.area;
    const labelX = Math.max(left + half, Math.min(left + width - half, points[last]!.x));
    const labelY = clampLabelY(view, points[last]!.y + outwardSide(points, last) * (LETTER_GAP_PX + TEXT_BOX_PX), TEXT_BOX_PX);
    ctx.font = TEXT_FONT;
    centredText(ctx, name, labelX, labelY);
    drawPatternWarningBadge(ctx, view, labelX, labelY, half, patternValidation(drawing));
  }
  ctx.restore();
}

/** True when the pointer is on one of the pattern's legs or thin lines, within `tolerance` pixels. */
export function patternHitTest(drawing: Drawing, p: ScreenPoint, view: View, time: DrawingContext, tolerance: number): boolean {
  if (drawing.type === "power-of-three") return po3HitTest(drawing, p, view, time, tolerance);
  if (drawing.type === "swing-failure-pattern") return sfpHitTest(drawing, p, view, time, tolerance);
  const shape = PATTERN_SHAPES[drawing.type];
  if (!shape) return false;
  const points = drawing.points.map((point) => screenPoint(point, view, time));
  const legs = points.slice(1).map((point, index): [ScreenPoint, ScreenPoint] => [points[index]!, point]);
  return [...legs, ...guideLines(shape, points)].some(([from, to]) => segmentDistance(p, from, to) <= tolerance);
}
