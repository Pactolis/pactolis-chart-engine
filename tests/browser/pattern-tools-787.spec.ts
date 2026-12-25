import { expect, test, type Page } from "@playwright/test";

import { FUNCTIONAL_WEBGL_ARGS } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";
import { click, manager, nextLabel, openPatternChart, tap, type Pivots } from "./support/patterns.js";

/** CE#787 on a real chart: an accumulation placed and relabelled with a mouse, a distribution placed with a finger. */
test.use({ launchOptions: chromiumLaunchOptions(FUNCTIONAL_WEBGL_ARGS) });

const SC = 60_100;
const AR = 60_700;
/** SC, AR, ST, a point between, ST, Spring, Test, SOS, LPS, and the point after it. */
const ACCUMULATION: Pivots = [[5, SC], [11, AR], [17, 60_200], [22, 60_600], [27, 60_250], [33, 60_000], [38, 60_180], [45, 60_900], [50, 60_680], [55, 61_100]];
/** PSY, BC, AR, ST, UT, UTAD, Test, SOW, LPSY. */
const DISTRIBUTION: Pivots = [[4, 60_800], [10, 61_000], [16, 60_300], [23, 60_900], [29, 61_050], [35, 61_150], [40, 60_880], [47, 60_150], [53, 60_420]];

/** A click lands on a pixel, so a price read back is only this close to the pivot it aimed at. */
const PIXEL_PRICE = 8;

const shot = async (page: Page, name: string): Promise<void> => {
  await manager(page, "hasDraft");
  await page.waitForTimeout(400);
  await page.screenshot({ path: `test-results/shots-787/${name}.png` });
};

interface Schematic { labels: Array<string | null>; range: { low: number; high: number } | null; phases: string[] }

function expectRange({ range }: Schematic, low: number, high: number): void {
  expect(Math.abs(range!.low - low)).toBeLessThan(PIXEL_PRICE);
  expect(Math.abs(range!.high - high)).toBeLessThan(PIXEL_PRICE);
}

async function schematic(page: Page): Promise<Schematic> {
  return page.evaluate(async () => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const { loadExtendedDrawingTools } = await import("/src/features/drawings/extendedDrawingToolsLoader.ts");
    const { wyckoffPhases, wyckoffRange } = await loadExtendedDrawingTools();
    const [drawing] = (getChartRuntime("harness-chart")! as any).svc.getAnalysisContext().drawings.list();
    const range = wyckoffRange(drawing);
    return { labels: drawing.pointLabels, range: range && { low: range.low, high: range.high }, phases: wyckoffPhases(drawing).map((phase) => phase.name) };
  });
}

test.describe("mouse", () => {
  test.use({ viewport: { width: 1200, height: 700 } });

  test("an accumulation skips, repeats and leaves out events, and a finished point is renamed in one undo step", async ({ page }) => {
    const pivots = await openPatternChart(page, ACCUMULATION);
    await manager(page, "setTool", "wyckoff-accumulation");
    expect(await nextLabel(page)).toBe("PS");
    expect(await manager(page, "setDraftLabel", "SC")).toBe(true);
    for (const pivot of pivots.slice(0, 3)) await click(page, pivot);
    expect(await nextLabel(page)).toBe("Spring");
    expect(await manager(page, "setDraftLabel", null)).toBe(true);
    await click(page, pivots[3]!);
    expect(await manager(page, "setDraftLabel", "ST")).toBe(true);
    for (const pivot of pivots.slice(4)) await click(page, pivot);
    expect(await nextLabel(page)).toBeNull();
    expect(await manager(page, "finishDraft")).toBe(true);

    const labels = ["SC", "AR", "ST", null, "ST", "Spring", "Test", "SOS", "LPS", null];
    const placed = await schematic(page);
    expect(placed).toMatchObject({ labels, phases: ["A", "B", "C", "D", "E"] });
    expectRange(placed, SC, AR);

    await page.mouse.move(20, 20);
    await shot(page, "accumulation");
    const id = ((await manager(page, "list")) as Array<{ id: string }>)[0]!.id;
    const renamed = labels.map((label, index) => (index === 1 ? null : label));
    await manager(page, "updateWithHistory", id, { pointLabels: renamed });
    expect(await schematic(page)).toMatchObject({ labels: renamed, range: null });
    await shot(page, "accumulation-no-ar");
    await manager(page, "undo");
    expect(await schematic(page)).toEqual(placed);
  });
});

test.describe("touch", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 375, height: 700 }, deviceScaleFactor: 2 });

  test("a distribution is placed with taps, with a Test after its UTAD", async ({ page }) => {
    const pivots = await openPatternChart(page, DISTRIBUTION);
    const cdp = await page.context().newCDPSession(page);
    await manager(page, "setTool", "wyckoff-distribution");
    expect(await manager(page, "setDraftLabel", "Test")).toBe(false);
    for (const pivot of pivots.slice(0, 6)) await tap(cdp, page, pivot);
    expect(await nextLabel(page)).toBe("SOW");
    expect(await manager(page, "setDraftLabel", "Test")).toBe(true);
    for (const pivot of pivots.slice(6)) await tap(cdp, page, pivot);
    expect(await manager(page, "finishDraft")).toBe(true);
    await shot(page, "phone-distribution");
    const placed = await schematic(page);
    expect(placed).toMatchObject({ labels: ["PSY", "BC", "AR", "ST", "UT", "UTAD", "Test", "SOW", "LPSY"], phases: ["A", "B", "C", "D"] });
    expectRange(placed, 60_300, 61_000);
  });
});
