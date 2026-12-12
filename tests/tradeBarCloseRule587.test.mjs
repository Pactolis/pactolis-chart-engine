import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseBarType } from "../dist/core/tradeBars/barType.js";
import { TradeBarBuilder, tradeBarThresholdReached } from "../dist/core/tradeBars/tradeBarBuilder.js";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/trade-bars-close-rule.json", import.meta.url), "utf8"));

test("CE#587 range and volume thresholds use scale-relative f64 tolerance", () => {
  const range10 = 10.25 - 10.15;
  assert.ok(tradeBarThresholdReached(range10, 0.1, Math.max(10.25, 10.15)));

  const range3401 = 3401.27 - 3401.17;
  assert.ok(tradeBarThresholdReached(range3401, 0.1, Math.max(3401.27, 3401.17)));
  assert.ok(tradeBarThresholdReached(0.7 + 0.1, 0.8, 0.7 + 0.1));

  assert.equal(tradeBarThresholdReached(10.24 - 10.15, 0.1, Math.max(10.24, 10.15)), false);
  assert.ok(tradeBarThresholdReached(10.255 - 10.15, 0.105, Math.max(10.255, 10.15)));
  assert.equal(tradeBarThresholdReached(0, 1e-8, 100_000), false);
});

test("CE#587 shared close-rule fixture matches expected ot/ct/close boundaries", () => {
  assert.equal(fixture.version, 1);
  for (const scenario of fixture.cases) {
    const parsed = parseBarType(scenario.barType);
    assert.equal(parsed.ok, true, scenario.id);
    const builder = new TradeBarBuilder(parsed.barType, scenario.priceStep);
    const closed = [];
    for (const trade of scenario.trades) {
      builder.push({ aggId: trade.id, fills: 1, ...trade }, closed);
    }
    builder.finishDay(closed);
    assert.deepEqual(
      closed.map(({ tradeBar }) => ({ ot: tradeBar.openTime, ct: tradeBar.closeTime, close: tradeBar.close })),
      scenario.expected,
      scenario.id,
    );
  }
});
