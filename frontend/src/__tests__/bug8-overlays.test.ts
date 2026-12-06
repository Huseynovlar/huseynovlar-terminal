import assert from "node:assert/strict";
import test from "node:test";
import { executionIndex, separateLabels } from "../components/terminal/chart-overlay-utils.ts";
import { telemetryAge, freshnessLabel, extractTelemetryNum } from "../components/terminal/robot-telemetry.ts";

test("executions in one candle retain distinct sub-bar coordinates and exact prices", () => {
  const bars = [{ timestamp: 1000000 }, { timestamp: 1300000 }];
  assert.equal(executionIndex(bars, 1150000, 300000), 0.5);
  assert.equal(executionIndex(bars, 1450000, 300000), 1.5);
  assert.equal(executionIndex(bars, 700000, 300000), -1);
  assert.equal(
    new Set(Array.from({ length: 10 }, (_, i) => executionIndex(bars, 1000000 + i * 1000, 300000))).size,
    10,
  );
});
test("zone badges preserve at least 20 pixels spacing independent of input order", () => {
  const labels = separateLabels([100, 102, 99, 101, 103, 98]).sort((a, b) => a - b);
  labels.slice(1).forEach((y, i) => assert.ok(y - labels[i]! >= 20));
});
test("freshness follows EA timestamp and missing fields stay missing", () => {
  assert.equal(telemetryAge({ updated_at_msc: 1000 }, 122000), 121);
  assert.equal(telemetryAge({}, 122000), Infinity);
  assert.match(freshnessLabel(121), /STALE \(EA\)/);
  assert.match(freshnessLabel(3), /LIVE · 3с/);
  assert.equal(extractTelemetryNum({ telemetry: { balance: null } }, "balance"), null);
  assert.equal(extractTelemetryNum({ telemetry: { balance: 0 } }, "balance"), 0);
});
