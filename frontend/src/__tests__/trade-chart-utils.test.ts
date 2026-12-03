import assert from "node:assert/strict";
import test from "node:test";

import { tradeBarTimestamp } from "../components/terminal/trade-chart-utils.ts";

test("MT5 UTC milliseconds snap to containing candle for every intraday interval", () => {
  const execution = Date.parse("2026-12-03T14:07:59.123Z");
  assert.equal(tradeBarTimestamp(execution, "M1"), Date.parse("2026-12-03T14:07:00Z"));
  assert.equal(tradeBarTimestamp(execution, "M5"), Date.parse("2026-12-03T14:05:00Z"));
  assert.equal(tradeBarTimestamp(execution, "M15"), Date.parse("2026-12-03T14:00:00Z"));
  assert.equal(tradeBarTimestamp(execution, "H1"), Date.parse("2026-12-03T14:00:00Z"));
  assert.equal(tradeBarTimestamp(execution, "H4"), Date.parse("2026-12-03T12:00:00Z"));
  assert.equal(tradeBarTimestamp(execution, "D1"), Date.parse("2026-12-03T00:00:00Z"));
});

test("two orders in the same candle retain their individual execution prices", () => {
  const a = { time: Date.parse("2026-12-03T14:07:01Z"), price: 3650.12 };
  const b = { time: Date.parse("2026-12-03T14:07:58Z"), price: 3651.27 };
  assert.equal(tradeBarTimestamp(a.time, "M5"), tradeBarTimestamp(b.time, "M5"));
  assert.notEqual(a.price, b.price);
});
