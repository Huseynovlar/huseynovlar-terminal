import assert from "node:assert/strict";
import test from "node:test";
import {
  balanceDifference,
  brokerTime,
  coveredTime,
  period,
} from "../routes/(main)/dashboard/accounts/-components/ledger-sync-format.ts";

test("ledger panel keeps broker bounds independent of browser timezone", () => {
  assert.equal(period([0, 1000]), "1970-01-01 00:00:00.000 — 1970-01-01 00:00:01.000");
  assert.equal(brokerTime(Number.NaN), "—");
  assert.equal(period(), "—");
  assert.equal(
    coveredTime(
      [2000, 9000],
      [
        [1000, 3000],
        [6000, 10000],
      ],
    ),
    "4 / 7 с",
  );
});

test("ledger panel preserves exact USC, privacy, zero and unavailable amounts", () => {
  assert.equal(balanceDifference("1.250000000000", "USC", "0.012500000000"), "1.250000000000 USC (0.012500000000 USD)");
  assert.equal(balanceDifference("0", "USD"), "0 USD");
  assert.equal(balanceDifference("1.25", "USC", "0.0125", true), "••••");
  assert.equal(balanceDifference(undefined, "USD"), "—");
});
