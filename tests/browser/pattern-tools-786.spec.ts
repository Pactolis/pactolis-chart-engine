import { expect, test, type Page } from "@playwright/test";

import { FUNCTIONAL_WEBGL_ARGS } from "./support/history.js";
import { chromiumLaunchOptions } from "./support/launch.js";
import { click, manager, nextLabel, openPatternChart, tap, type Pivots } from "./support/patterns.js";

/** CE#786 on a real chart: an impulse placed and edited with a mouse, the other four counts placed with a finger. */
test.use({ launchOptions: chromiumLaunchOptions(FUNCTIONAL_WEBGL_ARGS) });

/** A rising impulse that keeps every rule: 0 to 5. */
const IMPULSE: Pivots = [[6, 60_000], [15, 60_400], [22, 60_150], [35, 61_000], [43, 60_600], [52, 61_200]];
/** A narrowing triangle: 0, then A to E. */
const TRIANGLE: Pivots = [[6, 61_200], [16, 60_000], [26, 60_900], [35, 60_250], [44, 60_700], [51, 60_400]];

const shot = async (page: Page, name: string): Promise<void> => {
  await manager(page, "hasDraft");
  await page.waitForTimeout(400);
  await page.screenshot({ path: `test-results/shots-786/${name}.png` });
};

type Count = { type: string; points: number; broken: number[] };

async function counts(page: Page): Promise<Count[]> {
  return page.evaluate(async () => {
    const { getChartRuntime } = await import("/harness/chart.ts");
    const { loadExtendedDrawingTools } = await import("/src/features/drawings/extendedDrawingToolsLoader.ts");
    const { elliottRuleBreaks } = await loadExtendedDrawingTools();
    const { drawings } = (getChartRuntime("harness-chart")! as any).svc.getAnalysisContext();
    return drawings.list().map((drawing: any) => ({ type: drawing.type, points: drawing.points.length, broken: elliottRuleBreaks(drawing) }));
  });
}

test.describe("mouse", () => {
  test.use({ viewport: { width: 1200, height: 700 } });

  test("an impulse is placed with clicks, resumed for its last wave, and checked again when a point is dragged", async ({ page }) => {
    const pivots = await openPatternChart(page, IMPULSE);
    await manager(page, "setTool", "elliott-impulse");
    for (const [index, pivot] of pivots.slice(0, 5).entries()) {
      await click(page, pivot);
      await expect.poll(() => nextLabel(page)).toBe("12345"[index]);
    }
    expect(await manager(page, "finishDraft")).toBe(true);
    expect(await counts(page)).toEqual([{ type: "elliott-impulse", points: 5, broken: [] }]);

    const id = ((await manager(page, "list")) as Array<{ id: string }>)[0]!.id;
    expect(await manager(page, "resumeDraft", id)).toBe(true);
    await click(page, pivots[5]!);
    expect(await manager(page, "hasDraft")).toBe(false);
    expect(await counts(page)).toEqual([{ type: "elliott-impulse", points: 6, broken: [] }]);

    await page.mouse.move(20, 20);
    await shot(page, "impulse");
    await manager(page, "updateWithHistory", id, { waveDegree: "primary" });
    await shot(page, "impulse-primary");
    await manager(page, "updateWithHistory", id, { waveDegree: "minor" });
    // Wave 4 down into wave 1: past its end at 60 400, still above its start.
    await manager(page, "select", id);
    const fourth = pivots[4]!;
    const pricePx = (pivots[0]!.y - pivots[1]!.y) / 400;
    await page.mouse.move(fourth.x, fourth.y);
    await page.mouse.down();
    await page.mouse.move(fourth.x, fourth.y + 300 * pricePx, { steps: 5 });
    await page.mouse.up();
    expect(await counts(page)).toEqual([{ type: "elliott-impulse", points: 6, broken: [4] }]);
    await page.mouse.move(20, 20);
    await shot(page, "impulse-broken");
    await manager(page, "updateWithHistory", id, { waveDiagonal: true });
    expect(await counts(page)).toEqual([{ type: "elliott-impulse", points: 6, broken: [] }]);
  });
});

test.describe("touch", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 375, height: 700 }, deviceScaleFactor: 2 });

  test("the other four counts are placed with taps and finish on their last point", async ({ page }) => {
    const pivots = await openPatternChart(page, TRIANGLE);
    const cdp = await page.context().newCDPSession(page);
    for (const [type, labels] of [["elliott-correction", "ABC"], ["elliott-double", "WXY"], ["elliott-triple", "WXYXZ"], ["elliott-triangle", "ABCDE"]] as const) {
      await manager(page, "replace", []);
      await manager(page, "setTool", type);
      for (const [index, pivot] of pivots.slice(0, labels.length + 1).entries()) {
        await tap(cdp, page, pivot);
        if (index < labels.length) await expect.poll(() => nextLabel(page)).toBe(labels[index]);
      }
      expect(await manager(page, "hasDraft")).toBe(false);
      expect(await counts(page)).toEqual([{ type, points: labels.length + 1, broken: [] }]);
      await shot(page, `phone-${type}`);
    }
  });
});
