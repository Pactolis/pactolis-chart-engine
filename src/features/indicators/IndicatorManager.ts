import type { View } from "../../core/engine/view.js";
import type { Canvas2dContext } from "../../core/gpu/canvasTarget.js";
import type { FootprintSeries } from "../../core/model/footprint.js";
import { ChartChange } from "../../core/render/scene/chartScene.js";
import type { AnalysisIndicatorSnapshot } from "../../core/analysisSnapshot.js";
import { normalizeOrderFlowProfileSettings } from "../../core/orderFlowProfileSettings.js";
import { uiColor, indicatorPaneBackgroundColor } from "../../core/ui/seriesPalette.js";
import {
  defaultIndicatorPlacement,
  getIndicatorDefinition,
  isIndicatorPlacementSupported,
  listIndicatorDefinitions,
  listTradeBarIndicatorDefinitions,
  preloadIndicatorDefinition,
} from "./registry.js";
import { chartLocale } from "../../core/chartLocale.js";
import { incrementPerformanceCounter, measurePerformance } from "../../core/performanceTelemetry.js";
import { IndicatorPrepareCache, type IndicatorPrepareCacheKey } from "./prepareCache.js";
import {
  IndicatorPrepareScheduler,
  sameIndicatorPrepareRevisionStamp,
  type IndicatorPrepareRevisionStamp,
  type IndicatorPrepareRunner,
} from "./prepareScheduler.js";
import { purgeIndicatorBuiltinState, runIndicatorCleanup } from "./builtins/stateRegistry.js";
import { drawMultiSeries, drawMultiSeriesInteraction } from "./builtins/taShared.js";
import { isTradeBarUnsupportedPrepared, tradeBarUnsupportedPrepared } from "./tradeBarGateSlot.js";
import { indicatorPaneScaleMode } from "./scale/indicatorScale.js";
import { buildIndicatorAnalysisSnapshot } from "./analysisSnapshot.js";
import { maxIndicatorWarmupBars, readWarmupMeta, warmingUpLabel } from "./warmup.js";
import {
  createIndicatorPaneHeadersModel,
  type IndicatorPaneHeaderView,
  type IndicatorPaneHeadersModel,
} from "./indicatorPaneHeaders.js";
import {
  INDICATOR_SETTINGS_MODAL_DISMISS_EVENT,
  INDICATOR_SETTINGS_MODAL_REQUEST_EVENT,
  type IndicatorSettingsModalCloseReason,
  type IndicatorSettingsModalDismissDetail,
  type IndicatorSettingsModalRequestDetail,
} from "./indicatorSettingsModalContract.js";
import type {
  IndicatorChartContext,
  IndicatorDefinition,
  IndicatorDrawContext,
  IndicatorInstance,
  IndicatorPaneRect,
  IndicatorPaneScaleMode,
  IndicatorPaneRender,
  IndicatorSettings,
  IndicatorCrosshair,
  IndicatorPlacement,
  IndicatorPreparedData,
} from "./types.js";

const HEADER_H = 24;
const COLLAPSED_PANE_H = 28;
const MIN_PANE_H = 60;
const MIN_MAIN_CHART_H = 80;
const LEGACY_CROSSHAIR_PANE_TYPES = new Set<string>();
const builtinIndicatorTypes = new Set([...listIndicatorDefinitions(), ...listTradeBarIndicatorDefinitions()].map(({ type }) => type));
/** Waits before each automatic retry of a definition that failed to load. */
const DEFINITION_RETRY_DELAYS_MS = [2_000, 10_000, 30_000, 120_000] as const;
/** After those retries only a later restore loads the definition again, at most once per cooldown. */
const DEFINITION_COOLDOWN_MS = 300_000;
const failedDefinitionLoads = new Map<string, { attempts: number; retryAt: number }>();
const definitionLoads = new Map<string, Promise<IndicatorDefinition | undefined>>();

/** One load per type at a time for all charts, so a failure counts and warns once however many charts wait. */
function loadDefinition(type: string): Promise<IndicatorDefinition | undefined> {
  const running = definitionLoads.get(type);
  if (running) return running;
  const load = preloadIndicatorDefinition(type).then(
    (definition) => {
      definitionLoads.delete(type);
      failedDefinitionLoads.delete(type);
      return definition;
    },
    (error: unknown) => {
      definitionLoads.delete(type);
      const attempts = (failedDefinitionLoads.get(type)?.attempts ?? 0) + 1;
      failedDefinitionLoads.set(type, { attempts, retryAt: Date.now() + (DEFINITION_RETRY_DELAYS_MS[attempts - 1] ?? DEFINITION_COOLDOWN_MS) });
      if (attempts === 1) console.warn(`Could not load indicator definition: ${type}`, error);
      throw error;
    },
  );
  definitionLoads.set(type, load);
  return load;
}

interface IndicatorManagerOptions {
  ownerDocument?: Document;
  root?: HTMLElement;
  initial?: IndicatorInstance[];
  onChange: (instances: IndicatorInstance[]) => void;
  onLayoutChange: () => void;
  /** Request a chart frame; omitted `changes` means a full (`ChartChange.All`) invalidation. */
  onInvalidate: (changes?: ChartChange) => void;
  getChartContext?: () => IndicatorChartContext;
  queuePriceLabel?: (price: number, text: string, color: string, priority?: number) => void;
  /** View model the ChartSurface renders pane headers from. */
  headers?: IndicatorPaneHeadersModel;
}

export interface PrewarmPreparedDataOptions {
  budgetMs?: number;
  runner?: IndicatorPrepareRunner<IndicatorPreparedData | undefined, IndicatorDrawContext>;
  now?: () => number;
}

export interface PrewarmPreparedDataResult {
  prepared: number;
  cacheHits: number;
  deferred: number;
  skipped: number;
  completed: Promise<void>;
}

function cloneInstances(value?: IndicatorInstance[]): IndicatorInstance[] {
  if (!value?.length) return [];
  return structuredClone(value)
    .map(normalizeInstance)
    .sort((a, b) => a.order - b.order);
}

function normalizeInstance(item: IndicatorInstance): IndicatorInstance {
  const definition = getIndicatorDefinition(item.type);
  if (!definition) {
    return {
      ...item,
      visible: item.visible !== false,
      collapsed: item.collapsed === true,
      settings: structuredClone(item.settings ?? {}),
    };
  }
  const defaults = structuredClone(definition.defaultSettings()) as IndicatorSettings;
  const rawSettings = structuredClone(item.type === "volume-profile"
    ? normalizeOrderFlowProfileSettings(item.settings as Record<string, unknown>)
    : item.settings);
  migrateLegacyIndicatorSettings(rawSettings);
  migrateLegacyTypeSettings(item.type, rawSettings);
  const settings = { ...defaults, ...rawSettings };
  if ((item.type === "moving-average" || item.type === "vwap") && !Array.isArray(rawSettings.lines)) {
    settings.lines = [];
  }
  const placement = isIndicatorPlacementSupported(definition, item.placement)
    ? item.placement
    : defaultIndicatorPlacement(definition);
  const paneHeight = normalizePaneHeight(item.paneHeight, definition.paneHeightForSettings?.(settings) ?? definition.paneHeight);
  const title = !item.title || (item.type === "volume-profile" && item.title === "Volume Profile")
    ? definition.name
    : item.title;
  return {
    ...item,
    title,
    visible: item.visible !== false,
    paneHeight,
    collapsed: item.collapsed === true,
    placement,
    settings,
  };
}

function normalizePaneHeight(value: unknown, fallback: number): number {
  const numeric = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.max(MIN_PANE_H, Math.round(numeric));
}

function migrateLegacyTypeSettings(type: string, settings: IndicatorSettings): void {
  if (type === "cvd") {
    delete settings.tradeSizeFilter;
    delete settings.marketTypes;
    delete settings.exchanges;
    return;
  }

  if (type === "cross-exchange-open-interest") {
    delete settings.marketTypes;
    if (settings.unit !== "usd" && settings.unit !== "base") {
      settings.unit = "usd";
    }
    const rawExchanges = settings.exchanges;
    if (rawExchanges && typeof rawExchanges === "object" && !Array.isArray(rawExchanges)) {
      const legacy = rawExchanges as Record<string, unknown>;
      const mapped: Record<string, boolean> = {
        binance: false,
        bybit: false,
        okx: false,
        hyperliquid: false,
      };
      const keyMap: Record<string, string> = {
        binance: "binance",
        binancef: "binance",
        bybit: "bybit",
        bybitf: "bybit",
        okx: "okx",
        okxf: "okx",
        hyperliquid: "hyperliquid",
      };
      for (const [k, v] of Object.entries(legacy)) {
        const target = keyMap[k];
        if (!target || typeof v !== "boolean") continue;
        if (k === target || !(target in legacy)) {
          mapped[target] = v;
        }
      }
      if (!Object.values(mapped).some(Boolean)) {
        mapped.binance = true;
        mapped.bybit = true;
        mapped.okx = true;
        mapped.hyperliquid = true;
      }
      settings.exchanges = mapped;
    }
    return;
  }

  if (type === "moving-average" && !Array.isArray(settings.lines)) {
    const hasLegacy = ["periods", "method", "sourceTimeframe", "color1", "color2", "color3"]
      .some((key) => Object.prototype.hasOwnProperty.call(settings, key));
    if (!hasLegacy) return;
    const periods = String(settings.periods ?? "")
      .split(",")
      .map((value) => Number(value.trim()))
      .filter((value) => Number.isInteger(value) && value > 0)
      .slice(0, 8);
    const method = settings.method === "ema" ? "ema" : "sma";
    const timeframe = settings.sourceTimeframe === "daily" || settings.sourceTimeframe === "weekly"
      ? settings.sourceTimeframe
      : "chart";
    settings.lines = periods.map((period, index) => ({
      id: `legacy-${index}`,
      method,
      period,
      timeframe,
      color: typeof settings[`color${index + 1}`] === "string"
        ? settings[`color${index + 1}`]
        : undefined,
      enabled: true,
    }));
    return;
  }

  if (type === "vwap" && !Array.isArray(settings.lines)) {
    const hasLegacy = ["family", "period", "rollingWindowDays", "color", "showBands", "bandSigma", "bandColor"]
      .some((key) => Object.prototype.hasOwnProperty.call(settings, key));
    if (!hasLegacy) return;
    const family = settings.family === "rolling" || settings.family === "previous" ? settings.family : "current";
    const allowedPeriods = new Set(["daily", "weekly", "monthly", "quarterly", "half-yearly", "yearly"]);
    const period = allowedPeriods.has(String(settings.period)) ? settings.period : "daily";
    settings.lines = [{
      id: "legacy-0",
      enabled: true,
      family,
      period,
      rollingWindowDays: typeof settings.rollingWindowDays === "number" ? settings.rollingWindowDays : 1,
      color: settings.color,
      showBands: settings.showBands === true,
      bandSigma: typeof settings.bandSigma === "number" ? settings.bandSigma : 1,
      bandColor: settings.bandColor,
    }];
  }
}

function migrateLegacyIndicatorSettings(settings: IndicatorSettings): void {
  const legacyScaleLabel = settings.showScaleLabel;
  if (typeof legacyScaleLabel !== "boolean") return;
  if (typeof settings.showLastValueLabel !== "boolean") settings.showLastValueLabel = legacyScaleLabel;
  if (typeof settings.showReadout !== "boolean") settings.showReadout = legacyScaleLabel;
}

function instancePlacement(instance: IndicatorInstance): IndicatorPlacement {
  const definition = getIndicatorDefinition(instance.type);
  if (!definition) return instance.placement ?? "separate-pane";
  return isIndicatorPlacementSupported(definition, instance.placement)
    ? instance.placement
    : defaultIndicatorPlacement(definition);
}

function isSeparatePane(instance: IndicatorInstance): boolean {
  return instancePlacement(instance) === "separate-pane";
}

/**
 * New pane height when a definition sizes its pane from settings and the change moves that size;
 * undefined when the height should stay as it is (including a height the user dragged).
 */
function autoPaneHeightChange(current: IndicatorInstance | undefined, nextSettings: IndicatorSettings): number | undefined {
  if (!current) return undefined;
  const definition = getIndicatorDefinition(current.type);
  if (!definition?.paneHeightForSettings) return undefined;
  const before = definition.paneHeightForSettings(current.settings);
  const after = definition.paneHeightForSettings(nextSettings);
  return before === after ? undefined : normalizePaneHeight(after, definition.paneHeight);
}

function paneHeightForInstance(instance: IndicatorInstance): number {
  if (instance.collapsed) return COLLAPSED_PANE_H;
  const definition = getIndicatorDefinition(instance.type);
  return normalizePaneHeight(instance.paneHeight, definition?.paneHeight ?? 96);
}

function colorVisibilityKey(key: string): string {
  return `${key}Visible`;
}

function effectiveSettings(definition: IndicatorDefinition, settings: IndicatorSettings): IndicatorSettings {
  let effective: IndicatorSettings | null = null;
  for (const section of definition.settingsSchema.sections) {
    for (const field of section.fields) {
      if (field.kind !== "color" || settings[colorVisibilityKey(field.key)] !== false) continue;
      effective ??= { ...settings };
      effective[field.key] = "transparent";
    }
  }
  return effective ?? settings;
}

type TimeframeVisibilityUnit = "seconds" | "minutes" | "hours" | "days" | "weeks" | "months";

interface TimeframeVisibilityRule {
  enabled?: boolean;
  min?: number;
  max?: number;
}

const TIMEFRAME_VISIBILITY_LIMITS: Record<TimeframeVisibilityUnit, { min: number; max: number }> = {
  seconds: { min: 1, max: 59 },
  minutes: { min: 1, max: 59 },
  hours: { min: 1, max: 24 },
  days: { min: 1, max: 366 },
  weeks: { min: 1, max: 52 },
  months: { min: 1, max: 12 },
};

function timeframeVisibility(settings: IndicatorSettings): Record<string, TimeframeVisibilityRule> {
  return asObject(settings.timeframeVisibility) as Record<string, TimeframeVisibilityRule>;
}

function timeframeUnitAndValue(timeframe: string, intervalMs: number): { unit: TimeframeVisibilityUnit; value: number } {
  const match = /^(\d+)([smhdwM])$/.exec(timeframe);
  if (match) {
    const value = Math.max(1, Number(match[1]));
    const unitBySuffix: Record<string, TimeframeVisibilityUnit> = {
      s: "seconds", m: "minutes", h: "hours", d: "days", w: "weeks", M: "months",
    };
    return { unit: unitBySuffix[match[2]], value };
  }
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  if (intervalMs < minute) return { unit: "seconds", value: Math.max(1, Math.round(intervalMs / 1000)) };
  if (intervalMs < hour) return { unit: "minutes", value: Math.max(1, Math.round(intervalMs / minute)) };
  if (intervalMs < day) return { unit: "hours", value: Math.max(1, Math.round(intervalMs / hour)) };
  if (intervalMs < 7 * day) return { unit: "days", value: Math.max(1, Math.round(intervalMs / day)) };
  return { unit: "weeks", value: Math.max(1, Math.round(intervalMs / (7 * day))) };
}

function visibleAtTimeframe(settings: IndicatorSettings, chart?: IndicatorChartContext): boolean {
  if (!chart) return true;
  const { unit, value } = timeframeUnitAndValue(chart.timeframe, chart.intervalMs);
  const limits = TIMEFRAME_VISIBILITY_LIMITS[unit];
  const rule = timeframeVisibility(settings)[unit];
  if (rule?.enabled === false) return false;
  const min = Math.max(limits.min, Number.isFinite(rule?.min) ? Number(rule.min) : limits.min);
  const max = Math.min(limits.max, Number.isFinite(rule?.max) ? Number(rule.max) : limits.max);
  return value >= Math.min(min, max) && value <= Math.max(min, max);
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export class IndicatorManager {
  private ownerDocument?: Document;
  private readonly root?: HTMLElement;
  private readonly onChange: (instances: IndicatorInstance[]) => void;
  private readonly onLayoutChange: () => void;
  private readonly onInvalidate: (changes?: ChartChange) => void;
  private readonly getChartContext?: () => IndicatorChartContext;
  private readonly queuePriceLabel?: (price: number, text: string, color: string, priority?: number) => void;
  private readonly headers: IndicatorPaneHeadersModel;
  private readonly unsubscribeHeaderLocale: () => void;
  private instances: IndicatorInstance[];
  private disposed = false;
  private readonly pendingDefinitions = new Map<string, Promise<void>>();
  private readonly definitionRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private latestView: View | null = null;
  private lastVisibilityTimeframe = "";
  private maximizedPane: "chart" | string | null = null;
  private readonly preparedDataCache = new IndicatorPrepareCache();
  private readonly lastPreparedByInstance = new Map<string, {
    generation: number;
    definitionType: string;
    settingsRevision: number;
    settings: IndicatorSettings;
    series: FootprintSeries;
    resetEpoch: number;
    revision: number;
    structureRevision: number;
    rangeFrom: number;
    rangeTo: number;
    market: string;
    timeframe: string;
    intervalMs: number;
    prepared: IndicatorPreparedData;
  }>();
  private readonly prepareScheduler = new IndicatorPrepareScheduler();
  private managerGeneration = 0;
  private readonly instanceSettingsRevisions = new Map<string, number>();
  private settingsModalToken = 0;
  private lastRemovedSnapshot: IndicatorInstance[] | null = null;
  private activeSettingsSession: {
    instanceId: string;
    token: number;
    disposed: boolean;
  } | null = null;

  private renderRevision = 0;
  private cachedPaneRenderRevision = -1;
  private cachedPaneRenderMaximized: "chart" | string | null = null;
  private cachedPaneRenderSubPanesH = -1;
  private cachedPaneRenderTimeframe = "";
  private cachedPaneRenders: IndicatorPaneRender[] = [];

  private cachedInteractionPaneRevision = -1;
  private cachedInteractionPaneMaximized: "chart" | string | null = null;
  private cachedInteractionPaneSubPanesH = -1;
  private cachedInteractionPaneTimeframe = "";
  private cachedInteractionPaneBaseRef: readonly IndicatorPaneRender[] | null = null;
  private cachedInteractionPaneRenders: IndicatorPaneRender[] = [];
  private cachedRequiresInteractionRedraw = false;

  private cachedPriceOverlayRevision = -1;
  private cachedPriceOverlayTimeframe = "";
  private cachedPriceOverlayRenders: IndicatorPaneRender[] = [];

  constructor(options: IndicatorManagerOptions) {
    this.ownerDocument = options.ownerDocument;
    this.root = options.root;
    this.instances = cloneInstances(options.initial);
    this.onChange = options.onChange;
    this.onLayoutChange = options.onLayoutChange;
    this.onInvalidate = options.onInvalidate;
    this.getChartContext = options.getChartContext;
    this.queuePriceLabel = options.queuePriceLabel;

    this.headers = options.headers ?? createIndicatorPaneHeadersModel();
    this.headers.commands = {
      toggleCollapsed: (id) => this.toggleCollapsed(id),
      move: (id, direction) => this.moveIndicator(id, direction),
      toggleVisible: (id) => this.toggleVisible(id),
      openSettings: (id, trigger) => {
        const instance = this.instances.find((item) => item.id === id);
        if (instance) this.requestSettings(instance, trigger);
      },
      refresh: () => this.onInvalidate(),
      remove: (id) => this.removeIndicator(id),
      undoRemove: () => this.undoRemoveIndicator(),
      dismissUndo: () => this.dismissRemoveUndo(),
      beginResize: (event, id) => this.beginPaneResize(event, id),
    };
    this.renderHeaders();
    this.unsubscribeHeaderLocale = chartLocale().onLocaleChange(() => {
      // Prepared data can hold labels in the previous language.
      this.preparedDataCache.clear();
      this.lastPreparedByInstance.clear();
      this.renderRevision++;
      this.renderHeaders();
      this.onInvalidate();
    });
    void this.loadMissingDefinitions();
  }

  dispose(): void {
    this.disposed = true;
    this.pendingDefinitions.clear();
    for (const timer of this.definitionRetryTimers.values()) clearTimeout(timer);
    this.definitionRetryTimers.clear();
    this.managerGeneration++;
    this.prepareScheduler.dispose();
    this.instanceSettingsRevisions.clear();
    this.dismissSettingsSession("dispose");
    this.unsubscribeHeaderLocale();
    this.preparedDataCache.clear();
    this.clearInteractionCache();
    for (const instance of this.instances) purgeIndicatorBuiltinState(instance.id);
    this.headers.panes = [];
    this.headers.lastRemovedTitle = "";
    this.lastRemovedSnapshot = null;
    this.headers.commands = null;
  }

  updateOwnerDocument(ownerDocument?: Document): void {
    if (!ownerDocument || ownerDocument === this.ownerDocument) return;
    this.dismissSettingsSession("dispose");
    this.ownerDocument = ownerDocument;
    this.renderHeaders();
  }

  peekInstances(): readonly IndicatorInstance[] {
    return this.instances;
  }

  /**
   * Prepared indicator data held for reuse: entries in the prepare cache and the last prepared
   * value per instance, with the bars their ranges cover. Counters only; read on request.
   */
  getCacheStats(): { entries: number; samples: number } {
    const cache = this.preparedDataCache.getStats();
    let entries = cache.entries;
    let samples = cache.samples;
    for (const last of this.lastPreparedByInstance.values()) {
      entries++;
      samples += Math.max(0, last.rangeTo - last.rangeFrom + 1);
    }
    return { entries, samples };
  }

  getRenderRevision(): number {
    return this.renderRevision;
  }

  restore(instances?: IndicatorInstance[]): Promise<void> | undefined {
    if (this.lastRemovedSnapshot) this.dismissRemoveUndo();
    const prevIds = this.instances.map((item) => item.id);
    this.managerGeneration++;
    this.prepareScheduler.cancelAll();
    this.instanceSettingsRevisions.clear();
    this.preparedDataCache.clear();
    this.lastPreparedByInstance.clear();
    this.instances = cloneInstances(instances);
    const nextIds = new Set(this.instances.map((item) => item.id));
    for (const prevId of prevIds) {
      if (!nextIds.has(prevId)) purgeIndicatorBuiltinState(prevId);
    }
    for (const instance of this.instances) {
      if (!instance.visible) runIndicatorCleanup(instance.id);
    }
    this.refreshRestoredLayout();
    return this.loadMissingDefinitions();
  }

  private loadMissingDefinitions(): Promise<void> | undefined {
    const pending = new Set<Promise<void>>();
    for (const { type } of this.instances) {
      const existing = this.pendingDefinitions.get(type);
      if (existing) {
        pending.add(existing);
        continue;
      }
      if (!builtinIndicatorTypes.has(type) || getIndicatorDefinition(type)) continue;
      if ((failedDefinitionLoads.get(type)?.retryAt ?? 0) > Date.now()) {
        this.scheduleDefinitionRetry(type);
        continue;
      }
      const loading = loadDefinition(type).then(
        (definition) => {
          this.pendingDefinitions.delete(type);
          if (definition) this.applyLoadedDefinition(type);
        },
        () => {
          this.pendingDefinitions.delete(type);
          this.scheduleDefinitionRetry(type);
        },
      );
      this.pendingDefinitions.set(type, loading);
      pending.add(loading);
    }
    return pending.size > 0 ? Promise.all(pending).then(() => undefined) : undefined;
  }

  private applyLoadedDefinition(type: string): void {
    if (this.disposed || !this.instances.some((item) => item.type === type)) return;
    // Use current instances so an intervening restore, edit or removal wins.
    this.instances = this.instances.map((item) => item.type === type ? normalizeInstance(item) : item);
    this.refreshRestoredLayout();
  }

  private scheduleDefinitionRetry(type: string): void {
    const failed = failedDefinitionLoads.get(type);
    if (this.disposed || !failed || failed.attempts > DEFINITION_RETRY_DELAYS_MS.length || this.definitionRetryTimers.has(type)) return;
    this.definitionRetryTimers.set(type, setTimeout(() => {
      this.definitionRetryTimers.delete(type);
      // Another chart or the indicator menu may have loaded it meanwhile.
      if (getIndicatorDefinition(type)) this.applyLoadedDefinition(type);
      else void this.loadMissingDefinitions();
    }, Math.max(0, failed.retryAt - Date.now())));
  }

  private refreshRestoredLayout(): void {
    this.renderRevision++;
    this.clearInteractionCache();
    this.renderHeaders();
    if (this.latestView) this.layout(this.latestView);
    this.onLayoutChange();
    this.onInvalidate();
  }

  serialize(): IndicatorInstance[] {
    return structuredClone(this.instances);
  }

  /**
   * Largest warm-up claim among visible indicators whose definitions are loaded (CE #541).
   * Definitions load lazily, so an indicator still loading adds nothing until it is ready.
   */
  warmupBars(): number {
    return maxIndicatorWarmupBars(this.instances);
  }

  /** Higher-timeframe candles the visible, loaded indicators read (CE #541). */
  higherTimeframeRequests(): Array<{ timeframe: "daily" | "weekly"; warmupBars: number }> {
    const byTimeframe = new Map<"daily" | "weekly", number>();
    for (const instance of this.instances) {
      if (!instance.visible) continue;
      const definition = getIndicatorDefinition(instance.type);
      if (!definition?.higherTimeframeRequests) continue;
      let requests: ReadonlyArray<{ timeframe: "daily" | "weekly"; warmupBars: number }>;
      try {
        requests = definition.higherTimeframeRequests(instance.settings);
      } catch {
        continue;
      }
      for (const request of requests) {
        if (request.timeframe !== "daily" && request.timeframe !== "weekly") continue;
        const bars = Number.isFinite(request.warmupBars) ? Math.max(0, Math.ceil(request.warmupBars)) : 0;
        byTimeframe.set(request.timeframe, Math.max(byTimeframe.get(request.timeframe) ?? 0, bars));
      }
    }
    return [...byTimeframe].map(([timeframe, warmupBars]) => ({ timeframe, warmupBars }));
  }

  listInstances(): IndicatorInstance[] {
    return this.serialize();
  }

  getAnalysisSnapshots(
    series: FootprintSeries,
    chart: IndicatorChartContext,
    range: [number, number],
    maxSamples = 20,
  ): AnalysisIndicatorSnapshot[] {
    return this.instances.map((instance) => buildIndicatorAnalysisSnapshot(
      instance,
      getIndicatorDefinition(instance.type),
      series,
      chart,
      range,
      maxSamples,
    ));
  }

  setIndicatorVisible(id: string, visible: boolean): void {
    const current = this.instances.find((item) => item.id === id);
    if (!current || current.visible === visible) return;
    this.dismissRemoveUndo();
    if (!visible) runIndicatorCleanup(id);
    this.instances = this.instances.map((item) => item.id === id ? { ...item, visible } : item);
    this.emit(true, ChartChange.Visibility);
  }

  /**
   * Drop prepared data so every indicator prepares again, e.g. after the chart context changed,
   * the warm-up mode was toggled or higher-timeframe candles arrived (CE #541).
   */
  invalidatePreparedData(): void {
    if (this.disposed) return;
    this.managerGeneration++;
    this.prepareScheduler.cancelAll();
    this.preparedDataCache.clear();
    this.lastPreparedByInstance.clear();
    this.renderRevision++;
    this.clearInteractionCache();
    this.onInvalidate(ChartChange.Style);
  }

  handleMarketChange(market?: string): void {
    void market;
    this.managerGeneration++;
    this.prepareScheduler.cancelAll();
    this.preparedDataCache.clear();
    this.lastPreparedByInstance.clear();
    for (const instance of this.instances) runIndicatorCleanup(instance.id);
    this.renderRevision++;
    this.clearInteractionCache();
    this.renderHeaders();
    this.onInvalidate(ChartChange.Style);
  }

  deleteIndicator(id: string): void {
    this.removeIndicator(id);
  }

  openIndicatorSettings(id: string): void {
    const instance = this.instances.find((item) => item.id === id);
    if (instance) this.requestSettings(instance, null);
  }

  totalPaneHeight(maximizedHeight?: number): number {
    if (this.maximizedPane === "chart") return 0;
    if (this.maximizedPane && typeof maximizedHeight === "number") return Math.max(1, maximizedHeight);
    return this.separateInstances().reduce((sum, instance) => sum + paneHeightForInstance(instance), 0);
  }

  toggleMaximizedPaneAt(y: number): boolean {
    const view = this.latestView;
    if (!view) return false;
    let target: "chart" | string | null = y < view.area.top + view.area.height ? "chart" : null;
    if (!target) {
      let top = view.area.top + view.area.height;
      for (const instance of this.renderedSeparateInstances()) {
        const height = this.maximizedPane === instance.id ? view.subPanesH : paneHeightForInstance(instance);
        if (y >= top && y < top + height) {
          target = instance.id;
          break;
        }
        top += height;
      }
    }
    if (!target) return false;
    this.setMaximizedPane(this.maximizedPane === target ? null : target);
    return true;
  }

  /** Shows only the chart pane, or brings every indicator pane back. */
  toggleChartPaneMaximized(): void {
    this.setMaximizedPane(this.maximizedPane === "chart" ? null : "chart");
  }

  private setMaximizedPane(target: "chart" | string | null): void {
    if (this.maximizedPane === target) return;
    this.maximizedPane = target;
    this.renderRevision++;
    this.renderHeaders();
    this.onLayoutChange();
    this.onInvalidate(ChartChange.Layout);
  }

  isChartPaneMaximized(): boolean {
    return this.maximizedPane === "chart";
  }

  hasSeparatePanes(): boolean {
    return this.separateInstances().length > 0;
  }

  isIndicatorPaneMaximized(): boolean {
    return this.maximizedPane !== null && this.maximizedPane !== "chart";
  }

  scalePane(id: string, factorMultiplier: number, persist = true): boolean {
    const instance = this.instances.find((item) => item.id === id && isSeparatePane(item));
    if (!instance) return false;
    const factor = Math.max(0.05, Math.min(20, (Number(instance.settings.paneScaleFactor) || 1) * factorMultiplier));
    const nextSettings = { ...instance.settings, paneScaleAuto: false, paneScaleFactor: factor };
    if (!persist) {
      this.bumpSettingsRevision(id);
      this.prepareScheduler.cancel(id);
      this.instances = this.instances.map((item) => item.id === id ? { ...item, settings: nextSettings } : item);
      this.renderRevision++;
      this.onInvalidate(ChartChange.Style);
      return true;
    }
    this.updateSettings(id, nextSettings);
    return true;
  }

  /** Switches the pane between auto and manual scale; the manual zoom factor survives the round trip. */
  togglePaneAutoScale(id: string): boolean {
    const instance = this.instances.find((item) => item.id === id && isSeparatePane(item));
    if (!instance) return false;
    this.updateSettings(id, { ...instance.settings, paneScaleAuto: instance.settings.paneScaleAuto === false });
    return true;
  }

  resetPaneScale(id: string): boolean {
    const instance = this.instances.find((item) => item.id === id && isSeparatePane(item));
    if (!instance) return false;
    const settings = { ...instance.settings };
    delete settings.paneScaleAuto;
    delete settings.paneScaleFactor;
    delete settings.autoCapFullScaleOverride;
    this.updateSettings(id, settings);
    return true;
  }

  togglePaneAutoCapFullScale(id: string): boolean {
    const instance = this.instances.find((item) => item.id === id && isSeparatePane(item));
    if (!instance || indicatorPaneScaleMode(instance.settings) !== "autoCap") return false;
    const next = instance.settings.autoCapFullScaleOverride !== true;
    this.updateSettings(id, { ...instance.settings, autoCapFullScaleOverride: next });
    return next;
  }

  private separateInstances(): IndicatorInstance[] {
    const chart = this.getChartContext?.();
    return this.instances.filter((instance) =>
      isSeparatePane(instance) && instance.visible !== false && visibleAtTimeframe(instance.settings, chart));
  }

  private renderedSeparateInstances(): IndicatorInstance[] {
    const instances = this.separateInstances();
    if (this.maximizedPane === "chart") return [];
    if (this.maximizedPane) return instances.filter((instance) => instance.id === this.maximizedPane);
    return instances;
  }

  getPaneRenders(): IndicatorPaneRender[] {
    const subPanesH = this.latestView?.subPanesH ?? 0;
    const timeframe = this.getChartContext?.()?.timeframe ?? "";

    if (
      this.cachedPaneRenderRevision === this.renderRevision
      && this.cachedPaneRenderMaximized === this.maximizedPane
      && this.cachedPaneRenderSubPanesH === subPanesH
      && this.cachedPaneRenderTimeframe === timeframe
    ) {
      return this.cachedPaneRenders;
    }

    const result = this.renderedSeparateInstances().map((instance) => {
      const definition = getIndicatorDefinition(instance.type);
      const height = this.maximizedPane === instance.id
        ? Math.max(1, this.latestView?.subPanesH ?? paneHeightForInstance(instance))
        : paneHeightForInstance(instance);
      const placement = instancePlacement(instance);
      const scaleMode = indicatorPaneScaleMode(instance.settings);
      const autoCapFullScale = scaleMode === "autoCap" && instance.settings.autoCapFullScaleOverride === true;
      return {
        id: instance.id,
        title: instance.title,
        height,
        visible: instance.visible,
        collapsed: instance.collapsed === true,
        placement,
        scaleMode,
        toggleScaleMode: () => {
          const next: IndicatorPaneScaleMode = scaleMode === "log" ? "linear" : "log";
          const nextSettings: IndicatorSettings = { ...instance.settings, paneScaleMode: next };
          delete nextSettings.autoCapFullScaleOverride;
          this.updateSettings(instance.id, nextSettings);
          return next;
        },
        autoCapFullScale,
        toggleAutoCapFullScale: () => this.togglePaneAutoCapFullScale(instance.id),
        draw: (ctx, view, series, rect, range, crosshair?: IndicatorCrosshair) => {
          if (instance.collapsed || definition?.inputSource === "view" || !definition?.drawSubPane) return;
          const drawSubPane = definition.drawSubPane;
          const drawContext = {
            ctx,
            view,
            series,
            rect,
            range,
            instance: instance as IndicatorInstance<IndicatorSettings>,
            settings: effectiveSettings(definition, instance.settings),
            chart: this.getChartContext?.(),
            crosshair,
            requestRefresh: () => this.onInvalidate(),
            queuePriceLabel: this.queuePriceLabel,
          };
          const prepared = this.prepareData(instance, definition, drawContext);
          incrementPerformanceCounter(`indicator.draw.${instance.type}`);
          this.updateHeaderLabel(instance, definition, prepared);
          // CE #533: an indicator that needs clock time is not drawn on tick, volume or range bars.
          if (isTradeBarUnsupportedPrepared(prepared)) return;
          measurePerformance(`indicator.draw.${instance.type}`, () => drawSubPane(drawContext, prepared));
        },
      } satisfies IndicatorPaneRender;
    });

    this.cachedPaneRenderRevision = this.renderRevision;
    this.cachedPaneRenderMaximized = this.maximizedPane;
    this.cachedPaneRenderSubPanesH = subPanesH;
    this.cachedPaneRenderTimeframe = timeframe;
    this.cachedPaneRenders = result;
    return result;
  }

  clearInteractionCache(): void {
    this.cachedInteractionPaneRevision = -1;
    this.cachedInteractionPaneMaximized = null;
    this.cachedInteractionPaneSubPanesH = -1;
    this.cachedInteractionPaneTimeframe = "";
    this.cachedInteractionPaneBaseRef = null;
    this.cachedInteractionPaneRenders = [];
    this.cachedRequiresInteractionRedraw = false;
  }

  /** Shared DOM-free interaction wrapper for both main-thread and worker sub-pane renderers. */
  getPaneRendersWithInteraction(): IndicatorPaneRender[] {
    const basePanes = this.getPaneRenders();
    const subPanesH = this.latestView?.subPanesH ?? 0;
    const timeframe = this.getChartContext?.()?.timeframe ?? "";

    if (
      this.cachedInteractionPaneBaseRef === basePanes
      && this.cachedInteractionPaneRevision === this.renderRevision
      && this.cachedInteractionPaneMaximized === this.maximizedPane
      && this.cachedInteractionPaneSubPanesH === subPanesH
      && this.cachedInteractionPaneTimeframe === timeframe
    ) {
      return this.cachedInteractionPaneRenders;
    }

    const instances = new Map(this.instances.map((instance) => [instance.id, instance]));
    const result: IndicatorPaneRender[] = basePanes.map((pane) => {
      const instance = instances.get(pane.id);
      const definition = instance ? getIndicatorDefinition(instance.type) : undefined;
      const drawInteraction = definition?.drawInteraction
        ?? (definition?.drawSubPane === drawMultiSeries ? drawMultiSeriesInteraction : undefined);
      const requiresInteractionRedraw = Boolean(
        instance
        && LEGACY_CROSSHAIR_PANE_TYPES.has(instance.type)
        && !definition?.drawInteraction,
      );
      if (!instance || !drawInteraction || !definition?.prepareData || definition.inputSource === "view") {
        return requiresInteractionRedraw ? { ...pane, requiresInteractionRedraw: true } : pane;
      }
      const resolvedSettings = effectiveSettings(
        definition,
        { ...definition.defaultSettings(), ...instance.settings },
      );
      return {
        ...pane,
        drawInteraction: (
          ctx: CanvasRenderingContext2D,
          view: View,
          series: FootprintSeries,
          rect: IndicatorPaneRect,
          range: [number, number],
          crosshair: IndicatorCrosshair,
        ) => {
          if (definition.inputSource === "view") return;
          const drawContext: IndicatorDrawContext<IndicatorSettings> = {
            ctx,
            view,
            series,
            rect,
            range,
            instance: instance as IndicatorInstance<IndicatorSettings>,
            settings: resolvedSettings,
            chart: this.getChartContext?.(),
            crosshair,
            requestRefresh: () => this.onInvalidate(),
            queuePriceLabel: this.queuePriceLabel,
          };
          const prepared = this.getOrPrepareInteractionData(instance, definition, drawContext)
            ?? { status: "no-data", points: [] };
          drawInteraction(drawContext, prepared);
        },
      };
    });

    this.cachedInteractionPaneBaseRef = basePanes;
    this.cachedInteractionPaneRevision = this.renderRevision;
    this.cachedInteractionPaneMaximized = this.maximizedPane;
    this.cachedInteractionPaneSubPanesH = subPanesH;
    this.cachedInteractionPaneTimeframe = timeframe;
    this.cachedInteractionPaneRenders = result;
    this.cachedRequiresInteractionRedraw = result.some((pane) => !pane.collapsed && pane.requiresInteractionRedraw === true);
    return result;
  }

  /** Renders active sub-pane indicator interaction overlays onto the given 2D interaction context. */
  renderPaneInteractions(
    ctx: Canvas2dContext,
    view: View,
    series: FootprintSeries,
    range: [number, number],
    crosshair: IndicatorCrosshair,
  ): void {
    let top = view.area.top + view.area.height;
    for (const pane of this.getPaneRendersWithInteraction()) {
      const rect = { top, height: pane.height };
      if (!pane.collapsed) {
        pane.drawInteraction?.(ctx as CanvasRenderingContext2D, view, series, rect, range, crosshair);
      }
      top += pane.height;
    }
  }

  requiresAnnotationInteractionRedraw(): boolean {
    this.getPaneRendersWithInteraction();
    return this.cachedRequiresInteractionRedraw;
  }

  getPriceOverlayRenders(): IndicatorPaneRender[] {
    const chart = this.getChartContext?.();
    const timeframe = chart?.timeframe ?? "";

    if (
      this.cachedPriceOverlayRevision === this.renderRevision
      && this.cachedPriceOverlayTimeframe === timeframe
    ) {
      return this.cachedPriceOverlayRenders;
    }

    const result = this.instances.filter((instance) =>
      instancePlacement(instance) === "price-overlay" && visibleAtTimeframe(instance.settings, chart)).map((instance) => {
      const definition = getIndicatorDefinition(instance.type);
      return {
        id: instance.id,
        title: instance.title,
        height: 0,
        visible: instance.visible,
        collapsed: false,
        placement: "price-overlay",
        scaleMode: "linear",
        toggleScaleMode: () => "linear",
        draw: (ctx, view, series, rect, range, crosshair?: IndicatorCrosshair) => {
          if (definition?.inputSource === "view" || !definition?.drawPriceOverlay || instance.visible === false) return;
          const drawPriceOverlay = definition.drawPriceOverlay;
          const drawContext = {
            ctx,
            view,
            series,
            rect,
            range,
            instance: instance as IndicatorInstance<IndicatorSettings>,
            settings: effectiveSettings(definition, instance.settings),
            chart: this.getChartContext?.(),
            crosshair,
            requestRefresh: () => this.onInvalidate(),
            queuePriceLabel: this.queuePriceLabel,
          };
          const prepared = this.prepareData(instance, definition, drawContext);
          incrementPerformanceCounter(`indicator.draw.${instance.type}`);
          if (isTradeBarUnsupportedPrepared(prepared)) return;
          measurePerformance(`indicator.draw.${instance.type}`, () => drawPriceOverlay(drawContext, prepared));
        },
      } satisfies IndicatorPaneRender;
    });

    this.cachedPriceOverlayRevision = this.renderRevision;
    this.cachedPriceOverlayTimeframe = timeframe;
    this.cachedPriceOverlayRenders = result;
    return result;
  }

  layout(view: View): void {
    this.latestView = view;
    const visibilityTimeframe = this.getChartContext?.().timeframe ?? "";
    if (visibilityTimeframe !== this.lastVisibilityTimeframe) {
      this.lastVisibilityTimeframe = visibilityTimeframe;
      this.renderRevision++;
      this.renderHeaders();
      queueMicrotask(() => {
        this.onLayoutChange();
        this.onInvalidate(ChartChange.Visibility | ChartChange.Layout);
      });
    }
    this.positionHeaders(view);
  }

  private positionHeaders(view: View): void {
    const layer = this.headers.layer;
    if (layer.left !== view.area.left) layer.left = view.area.left;
    if (layer.top !== view.area.top) layer.top = view.area.top;
    if (layer.width !== view.area.width) layer.width = view.area.width;
    const layerHeight = view.area.height + view.subPanesH;
    if (layer.height !== layerHeight) layer.height = layerHeight;

    const instances = new Map(this.instances.map((instance) => [instance.id, instance]));
    let offset = 0;
    for (const pane of this.headers.panes) {
      const instance = instances.get(pane.id);
      if (!instance) continue;
      const height = this.maximizedPane === instance.id ? view.subPanesH : paneHeightForInstance(instance);
      const top = view.area.height + offset;
      const resizeTop = view.area.height + Math.max(HEADER_H, offset + height - 3);
      if (pane.top !== top) pane.top = top;
      if (pane.resizeTop !== resizeTop) pane.resizeTop = resizeTop;
      offset += height;
    }
  }

  prewarmPreparedData(
    view: View,
    series: FootprintSeries,
    range: [number, number],
    options?: PrewarmPreparedDataOptions,
  ): PrewarmPreparedDataResult {
    const now = options?.now ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
    const budgetMs = options?.budgetMs ?? 4;
    const startMs = now();
    const chart = this.getChartContext?.();

    const separateCandidates = this.renderedSeparateInstances().filter((instance) => !instance.collapsed);
    const overlayCandidates = this.instances.filter((instance) =>
      instancePlacement(instance) === "price-overlay"
      && instance.visible !== false
      && visibleAtTimeframe(instance.settings, chart));
    const candidates = [...separateCandidates, ...overlayCandidates];

    let prepared = 0;
    let cacheHits = 0;
    let deferred = 0;
    let skipped = 0;
    let appliedDeferred = 0;
    const deferredPromises: Promise<unknown>[] = [];

    for (const instance of candidates) {
      const definition = getIndicatorDefinition(instance.type);
      if (!definition?.prepareData || definition.inputSource === "view" || !definition.prepareCache) {
        skipped++;
        continue;
      }

      const maxAgeMs = typeof definition.prepareCache === "string" ? 0 : Math.max(1, definition.prepareCache.maxAgeMs);
      const timeBucket = maxAgeMs > 0 ? Math.floor(Date.now() / maxAgeMs) : 0;
      const key = this.buildPrepareKey(instance, definition, series, range, chart, timeBucket);

      if (this.preparedDataCache.peek(instance.id, key) !== undefined) {
        cacheHits++;
        continue;
      }

      const rect: IndicatorPaneRect = isSeparatePane(instance)
        ? { top: view.area.top + view.area.height, height: paneHeightForInstance(instance) }
        : { top: view.area.top, height: view.area.height };
      const drawContext: IndicatorDrawContext = {
        ctx: undefined as unknown as CanvasRenderingContext2D,
        view,
        series,
        rect,
        range,
        instance: instance as IndicatorInstance<IndicatorSettings>,
        settings: effectiveSettings(definition, instance.settings),
        chart,
        requestRefresh: () => this.onInvalidate(),
        queuePriceLabel: this.queuePriceLabel,
      };

      const budgetExhausted = budgetMs <= 0 || (prepared > 0 && (now() - startMs) >= budgetMs);
      if (!budgetExhausted && !options?.runner) {
        const value = measurePerformance(
          `indicator.prepare.${instance.type}`,
          () => definition.prepareData!(drawContext),
        );
        this.preparedDataCache.store(instance.id, key, value);
        prepared++;
        continue;
      }

      deferred++;
      const stamp = this.buildRevisionStamp(key);
      const runner: IndicatorPrepareRunner<IndicatorPreparedData | undefined, IndicatorDrawContext> = options?.runner
        ?? ((req) => Promise.resolve().then(() => {
          if (req.signal.aborted) return undefined;
          return measurePerformance(
            `indicator.prepare.${instance.type}`,
            () => definition.prepareData!(req.context),
          );
        }));

      const job = this.prepareScheduler.schedule({
        instanceId: instance.id,
        definitionType: instance.type,
        stamp,
        context: drawContext,
        runner,
        onApply: (value, appliedStamp) => {
          const currentInstance = this.instances.find((item) => item.id === instance.id);
          if (!currentInstance) {
            incrementPerformanceCounter(`indicator.prepare.staleDropped.${instance.type}`);
            return;
          }
          const currentKey = this.buildPrepareKey(
            currentInstance,
            definition,
            series,
            range,
            this.getChartContext?.(),
            timeBucket,
          );
          const currentStamp = this.buildRevisionStamp(currentKey);
          if (!sameIndicatorPrepareRevisionStamp(currentStamp, appliedStamp)) {
            incrementPerformanceCounter(`indicator.prepare.staleDropped.${instance.type}`);
            return;
          }
          this.preparedDataCache.store(instance.id, currentKey, value);
          appliedDeferred++;
        },
      });
      deferredPromises.push(job);
    }

    const completed = deferredPromises.length === 0
      ? Promise.resolve()
      : Promise.all(deferredPromises).then(() => {
        if (appliedDeferred > 0 && !this.prepareScheduler.isDisposed) {
          this.onInvalidate(ChartChange.Data);
        }
      });

    return {
      prepared,
      cacheHits,
      deferred,
      skipped,
      completed,
    };
  }

  private getSettingsRevision(id: string): number {
    return this.instanceSettingsRevisions.get(id) ?? 0;
  }

  private bumpSettingsRevision(id: string): number {
    const next = this.getSettingsRevision(id) + 1;
    this.instanceSettingsRevisions.set(id, next);
    this.lastPreparedByInstance.delete(id);
    return next;
  }

  private buildPrepareKey(
    instance: IndicatorInstance,
    definition: IndicatorDefinition,
    series: FootprintSeries,
    range: readonly [number, number],
    chart?: IndicatorChartContext,
    timeBucket = 0,
  ): IndicatorPrepareCacheKey {
    return {
      definitionType: definition.type,
      instance,
      series,
      rangeFrom: range[0],
      rangeTo: range[1],
      market: chart?.market ?? "",
      timeframe: chart?.timeframe ?? "",
      intervalMs: chart?.intervalMs ?? series.config.intervalMs,
      timeBucket,
      generation: this.managerGeneration,
      nonTailRevision: series.nonTailRevision,
      resetEpoch: series.resetEpoch,
      settingsRevision: this.getSettingsRevision(instance.id),
    };
  }

  private buildRevisionStamp(key: IndicatorPrepareCacheKey): IndicatorPrepareRevisionStamp {
    return {
      generation: key.generation ?? this.managerGeneration,
      market: key.market,
      timeframe: key.timeframe,
      intervalMs: key.intervalMs,
      seriesRevision: key.series.revision,
      nonTailRevision: key.nonTailRevision ?? key.series.nonTailRevision ?? 0,
      resetEpoch: key.resetEpoch ?? key.series.resetEpoch ?? 0,
      settingsRevision: key.settingsRevision ?? 0,
      rangeFrom: key.rangeFrom,
      rangeTo: key.rangeTo,
      timeBucket: key.timeBucket ?? 0,
    };
  }

  private prepareData(
    instance: IndicatorInstance,
    definition: IndicatorDefinition,
    drawContext: IndicatorDrawContext,
  ): IndicatorPreparedData | undefined {
    const tradeBarUnsupported = tradeBarUnsupportedPrepared(instance.type, drawContext.chart, instance.settings);
    if (tradeBarUnsupported) return tradeBarUnsupported;
    if (!definition.prepareData || definition.inputSource === "view") return undefined;
    const compute = () => measurePerformance(
      `indicator.prepare.${instance.type}`,
      () => definition.prepareData!(drawContext),
    );
    const cachePolicy = definition.prepareCache;
    if (!cachePolicy) {
      const prepared = compute();
      const chart = drawContext.chart;
      this.lastPreparedByInstance.set(instance.id, {
        generation: this.managerGeneration,
        definitionType: definition.type,
        settingsRevision: this.getSettingsRevision(instance.id),
        settings: instance.settings,
        series: drawContext.series,
        resetEpoch: drawContext.series.resetEpoch,
        revision: drawContext.series.revision,
        structureRevision: drawContext.series.structureRevision,
        rangeFrom: drawContext.range[0],
        rangeTo: drawContext.range[1],
        market: chart?.market ?? "",
        timeframe: chart?.timeframe ?? "",
        intervalMs: chart?.intervalMs ?? drawContext.series.config.intervalMs,
        prepared,
      });
      return prepared;
    }
    const maxAgeMs = typeof cachePolicy === "string" ? 0 : Math.max(1, cachePolicy.maxAgeMs);

    const key = this.buildPrepareKey(
      instance,
      definition,
      drawContext.series,
      drawContext.range,
      drawContext.chart,
      maxAgeMs > 0 ? Math.floor(Date.now() / maxAgeMs) : 0,
    );
    const invalidation = this.preparedDataCache.classifyInvalidation(instance.id, key);
    const tailUpdater = definition.prepareDataTail
      ? (candidate: { value: IndicatorPreparedData | undefined }) => {
        if (!candidate.value) return undefined;
        return measurePerformance(
          `indicator.prepare.tail.${instance.type}`,
          () => definition.prepareDataTail!(drawContext, candidate.value!),
        );
      }
      : undefined;
    const resolution = this.preparedDataCache.resolveWithTail(
      instance.id,
      key,
      compute,
      tailUpdater,
    );
    const computed = resolution.mode !== "hit";
    if (computed) {
      incrementPerformanceCounter(`indicator.prepare.invalidation.${invalidation}.${instance.type}`);
      if (resolution.mode === "tail") {
        incrementPerformanceCounter(`indicator.prepare.tail.${instance.type}`);
      }
    }
    incrementPerformanceCounter(`indicator.prepare.cache.${computed ? "miss" : "hit"}.${instance.type}`);
    return resolution.value;
  }

  getOrPrepareInteractionData(
    instance: IndicatorInstance,
    definition: IndicatorDefinition,
    drawContext: IndicatorDrawContext,
  ): IndicatorPreparedData | undefined {
    const tradeBarUnsupported = tradeBarUnsupportedPrepared(instance.type, drawContext.chart, instance.settings);
    if (tradeBarUnsupported) return tradeBarUnsupported;
    if (!definition.prepareData || definition.inputSource === "view") return undefined;
    if (definition.prepareCache) {
      return this.prepareData(instance, definition, drawContext);
    }
    const chart = drawContext.chart;
    const cached = this.lastPreparedByInstance.get(instance.id);
    if (
      cached
      && cached.generation === this.managerGeneration
      && cached.definitionType === definition.type
      && cached.settingsRevision === this.getSettingsRevision(instance.id)
      && cached.settings === instance.settings
      && cached.series === drawContext.series
      && cached.resetEpoch === drawContext.series.resetEpoch
      && cached.revision === drawContext.series.revision
      && cached.structureRevision === drawContext.series.structureRevision
      && cached.rangeFrom === drawContext.range[0]
      && cached.rangeTo === drawContext.range[1]
      && cached.market === (chart?.market ?? "")
      && cached.timeframe === (chart?.timeframe ?? "")
      && cached.intervalMs === (chart?.intervalMs ?? drawContext.series.config.intervalMs)
    ) {
      return cached.prepared;
    }
    return this.prepareData(instance, definition, drawContext);
  }

  private headerLabel(
    instance: IndicatorInstance,
    definition = getIndicatorDefinition(instance.type),
    prepared?: IndicatorPreparedData,
  ): string {
    const label = this.baseHeaderLabel(instance, definition, prepared);
    // CE #541: say so while part of the visible range is still warming up.
    return readWarmupMeta(prepared)?.visibleUnwarmed ? `${label} · ${warmingUpLabel()}` : label;
  }

  private baseHeaderLabel(
    instance: IndicatorInstance,
    definition: IndicatorDefinition | undefined,
    prepared?: IndicatorPreparedData,
  ): string {
    if (isTradeBarUnsupportedPrepared(prepared)) return `${instance.title} · ${prepared.message}`;
    if (!definition?.getHeaderLabel) return instance.title;
    if (definition.inputSource === "view") return instance.title;
    try {
      const label = definition.getHeaderLabel({
        instance: instance as IndicatorInstance<IndicatorSettings>,
        settings: instance.settings,
        chart: this.getChartContext?.(),
        prepared,
      });
      return label.trim() || instance.title;
    } catch {
      return instance.title;
    }
  }

  private updateHeaderLabel(instance: IndicatorInstance, definition: IndicatorDefinition | undefined, prepared?: IndicatorPreparedData): void {
    const pane = this.headers.panes.find((item) => item.id === instance.id);
    if (!pane) return;
    const label = this.headerLabel(instance, definition, prepared);
    if (pane.label !== label) pane.label = label;
  }

  private removeIndicator(id: string): void {
    const instance = this.instances.find((item) => item.id === id);
    if (!instance) return;
    this.lastRemovedSnapshot = this.serialize();
    this.headers.lastRemovedTitle = instance.title;
    if (this.activeSettingsSession?.instanceId === id) this.dismissSettingsSession("dispose");
    this.prepareScheduler.cancel(id);
    this.instanceSettingsRevisions.delete(id);
    this.preparedDataCache.delete(id);
    this.lastPreparedByInstance.delete(id);
    purgeIndicatorBuiltinState(id);
    this.instances = this.instances.filter((item) => item.id !== id).map((item, order) => ({ ...item, order }));
    this.emit(true);
  }

  private undoRemoveIndicator(): void {
    const snapshot = this.lastRemovedSnapshot;
    if (!snapshot) return;
    this.lastRemovedSnapshot = null;
    this.headers.lastRemovedTitle = "";
    this.restore(snapshot);
    this.onChange(this.serialize());
  }

  private dismissRemoveUndo(): void {
    this.lastRemovedSnapshot = null;
    this.headers.lastRemovedTitle = "";
  }

  private toggleVisible(id: string): void {
    this.dismissRemoveUndo();
    let becameHidden = false;
    this.instances = this.instances.map((item) => {
      if (item.id !== id) return item;
      const nextVisible = !item.visible;
      if (!nextVisible) becameHidden = true;
      return { ...item, visible: nextVisible };
    });
    if (becameHidden) runIndicatorCleanup(id);
    this.emit(true, ChartChange.Visibility);
  }

  private toggleCollapsed(id: string): void {
    this.dismissRemoveUndo();
    this.instances = this.instances.map((item) => item.id === id ? { ...item, collapsed: !item.collapsed } : item);
    this.emit(true, ChartChange.Visibility);
  }

  private moveIndicator(id: string, direction: -1 | 1): void {
    const next = [...this.instances].sort((a, b) => a.order - b.order);
    const index = next.findIndex((item) => item.id === id);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= next.length) return;
    this.dismissRemoveUndo();
    [next[index], next[target]] = [next[target], next[index]];
    this.instances = next.map((item, order) => ({ ...item, order }));
    this.emit(true, ChartChange.Style);
  }

  private setPaneHeight(id: string, height: number, persist: boolean): void {
    this.instances = this.instances.map((item) => item.id === id
      ? { ...item, collapsed: false, paneHeight: normalizePaneHeight(height, paneHeightForInstance(item)) }
      : item);
    this.renderRevision++;
    if (this.latestView) this.layout(this.latestView);
    this.onLayoutChange();
    this.onInvalidate(ChartChange.Layout);
    if (persist) { this.dismissRemoveUndo(); this.onChange(this.serialize()); }
  }

  private updateSettings(id: string, settings: IndicatorSettings): void {
    const current = this.instances.find((item) => item.id === id);
    const nextSettings = indicatorPaneScaleMode(settings) === "autoCap" || !("autoCapFullScaleOverride" in settings)
      ? settings
      : (() => {
          const copy = { ...settings };
          delete copy.autoCapFullScaleOverride;
          return copy;
        })();
    const visibilityChanged = JSON.stringify(current?.settings.timeframeVisibility ?? null)
      !== JSON.stringify(nextSettings.timeframeVisibility ?? null);
    this.dismissRemoveUndo();
    this.bumpSettingsRevision(id);
    this.prepareScheduler.cancel(id);
    const autoHeight = autoPaneHeightChange(current, nextSettings);
    this.instances = this.instances.map((item) => item.id === id
      ? { ...item, settings: nextSettings, ...(autoHeight === undefined ? {} : { paneHeight: autoHeight }) }
      : item);
    const layoutChanged = visibilityChanged || autoHeight !== undefined;
    this.emit(layoutChanged, visibilityChanged ? ChartChange.Style | ChartChange.Visibility : ChartChange.Style);
  }

  /** `changes` names what the caller changed; a layout change is added when panes were re-laid out. */
  private emit(layoutChanged: boolean, changes: ChartChange = ChartChange.All): void {
    this.renderRevision++;
    this.renderHeaders();
    if (this.latestView) this.layout(this.latestView);
    this.onChange(this.serialize());
    if (layoutChanged) this.onLayoutChange();
    this.onInvalidate(layoutChanged ? changes | ChartChange.Layout : changes);
  }

  private renderHeaders(): void {
    const ordered = this.renderedSeparateInstances();
    this.headers.panes = ordered.map((instance, index): IndicatorPaneHeaderView => ({
      id: instance.id,
      type: instance.type,
      title: instance.title,
      label: this.headerLabel(instance),
      showLabel: instance.settings.showPlotLabel !== false,
      collapsed: instance.collapsed === true,
      visible: instance.visible !== false,
      canMoveUp: index > 0,
      canMoveDown: index < ordered.length - 1,
      top: 0,
      resizeTop: 0,
    }));
    this.headers.resizable = this.maximizedPane === null;
    if (this.latestView) this.positionHeaders(this.latestView);
  }

  private beginPaneResize(event: PointerEvent, id: string): void {
    if (event.button !== 0) return;
    const target = (typeof HTMLElement !== "undefined" && event.currentTarget instanceof HTMLElement)
      ? event.currentTarget
      : null;
    const doc = target?.ownerDocument ?? this.root?.ownerDocument ?? this.ownerDocument;
    if (!doc) return;
    event.preventDefault();
    event.stopPropagation();
    const instance = this.instances.find((item) => item.id === id);
    if (!instance) return;
    const startY = event.clientY;
    const startHeight = Math.max(MIN_PANE_H, paneHeightForInstance(instance));
    const maxHeight = this.maxPaneHeightFor(id);
    const win = doc.defaultView;
    try { target?.setPointerCapture(event.pointerId); } catch { /* synthetic/browser edge case */ }

    const onMove = (move: PointerEvent): void => {
      const nextHeight = Math.max(MIN_PANE_H, Math.min(maxHeight, startHeight - (move.clientY - startY)));
      this.setPaneHeight(id, nextHeight, false);
    };

    let ended = false;
    const onUp = (): void => {
      if (ended) return;
      ended = true;
      doc.removeEventListener("pointermove", onMove);
      doc.removeEventListener("pointerup", onUp);
      win?.removeEventListener("pointerup", onUp);
      this.dismissRemoveUndo();
      this.emit(true);
    };

    doc.addEventListener("pointermove", onMove);
    doc.addEventListener("pointerup", onUp, { once: true });
    win?.addEventListener("pointerup", onUp, { once: true });
  }

  private maxPaneHeightFor(id: string): number {
    if (!this.root) return Math.max(MIN_PANE_H, 360);
    const rootHeight = this.root.getBoundingClientRect().height;
    const otherPanes = this.separateInstances()
      .filter((item) => item.id !== id)
      .reduce((sum, item) => sum + paneHeightForInstance(item), 0);
    const timeAxisHeight = this.latestView?.chartLayoutOptions.timeAxisHeight ?? 24;
    const available = rootHeight - timeAxisHeight - MIN_MAIN_CHART_H - otherPanes;
    return Math.max(MIN_PANE_H, Math.round(Number.isFinite(available) ? available : 360));
  }

  private currentSettingsTrigger(instanceId: string, fallback: HTMLElement | null): HTMLElement | null {
    if (!this.root || !this.ownerDocument) return null;
    for (const candidate of this.root.querySelectorAll<HTMLElement>("[data-indicator-settings-trigger]")) {
      if (candidate.dataset.indicatorSettingsTrigger === instanceId) return candidate;
    }
    return fallback?.ownerDocument === this.ownerDocument ? fallback : null;
  }

  private requestSettings(instance: IndicatorInstance, trigger: HTMLElement | null): void {
    if (!this.ownerDocument) return;
    const definition = getIndicatorDefinition(instance.type);
    if (!definition) return;
    const previous = this.activeSettingsSession;
    if (previous && previous.instanceId === instance.id) {
      this.dispatchSettingsRequest(instance, trigger, previous.token);
      return;
    }
    if (previous) this.invalidateSettingsSession(previous);
    const session = { instanceId: instance.id, token: ++this.settingsModalToken, disposed: false };
    this.activeSettingsSession = session;
    this.dispatchSettingsRequest(instance, trigger, session.token);
  }

  private dispatchSettingsRequest(instance: IndicatorInstance, trigger: HTMLElement | null, token: number): void {
    if (!this.ownerDocument) return;
    const session = this.activeSettingsSession;
    if (!session || session.instanceId !== instance.id || session.token !== token || session.disposed) return;
    const liveTrigger = trigger?.ownerDocument === this.ownerDocument ? trigger : null;
    const definition = getIndicatorDefinition(instance.type);
    if (!definition) return;
    const detail: IndicatorSettingsModalRequestDetail = {
      instanceId: instance.id,
      title: instance.title,
      schema: structuredClone(definition.settingsSchema),
      initialSettings: structuredClone(instance.settings),
      trigger: liveTrigger,
      restoreFocus: () => {
        const currentTrigger = this.currentSettingsTrigger(instance.id, liveTrigger);
        if (currentTrigger?.isConnected && !currentTrigger.matches(":disabled")) currentTrigger.focus({ preventScroll: true });
      },
      token,
      commands: {
        preview: (settings) => {
          if (!this.isLiveSettingsSession(session) || !this.instances.some((item) => item.id === instance.id)) return;
          this.updateSettings(instance.id, structuredClone(settings));
        },
        save: (settings) => {
          if (!this.isLiveSettingsSession(session) || !this.instances.some((item) => item.id === instance.id)) return;
          this.updateSettings(instance.id, structuredClone(settings));
        },
        close: (reason) => {
          if (!this.isLiveSettingsSession(session)) return;
          this.invalidateSettingsSession(session);
          void reason;
        },
      },
    };
    const CustomEventCtor = this.ownerDocument.defaultView?.CustomEvent ?? (typeof CustomEvent === "function" ? CustomEvent : null);
    if (!CustomEventCtor) return;
    const event = new CustomEventCtor(INDICATOR_SETTINGS_MODAL_REQUEST_EVENT, { bubbles: false, cancelable: true, detail });
    this.ownerDocument.dispatchEvent(event);
    if (!event.defaultPrevented && this.activeSettingsSession?.token === token) this.invalidateSettingsSession(session);
  }

  private isLiveSettingsSession(session: { instanceId: string; token: number; disposed: boolean }): boolean {
    return this.activeSettingsSession === session
      && !session.disposed
      && this.instances.some((item) => item.id === session.instanceId);
  }

  private invalidateSettingsSession(session: { instanceId: string; token: number; disposed: boolean }): void {
    if (this.activeSettingsSession === session) this.activeSettingsSession = null;
    session.disposed = true;
  }

  private dismissSettingsSession(reason: IndicatorSettingsModalCloseReason): void {
    const session = this.activeSettingsSession;
    if (!session) return;
    const detail: IndicatorSettingsModalDismissDetail = { instanceId: session.instanceId, token: session.token, reason };
    const doc = this.ownerDocument;
    this.invalidateSettingsSession(session);
    if (!doc) return;
    const CustomEventCtor = doc.defaultView?.CustomEvent ?? (typeof CustomEvent === "function" ? CustomEvent : null);
    if (!CustomEventCtor) return;
    doc.dispatchEvent(new CustomEventCtor(INDICATOR_SETTINGS_MODAL_DISMISS_EVENT, { bubbles: false, cancelable: true, detail }));
  }
}

export function drawIndicatorPaneBackground(
  ctx: CanvasRenderingContext2D,
  view: View,
  rect: IndicatorPaneRect,
): void {
  ctx.fillStyle = indicatorPaneBackgroundColor;
  ctx.fillRect(view.area.left, rect.top, view.area.width, rect.height);
  ctx.strokeStyle = uiColor.separator;
  ctx.beginPath();
  ctx.moveTo(view.area.left, rect.top + 0.5);
  ctx.lineTo(view.area.left + view.area.width, rect.top + 0.5);
  ctx.stroke();
}
