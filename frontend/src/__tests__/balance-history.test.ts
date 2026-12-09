import assert from "node:assert/strict";
import test from "node:test";
import { balanceStepPath } from "../components/terminal/balance-history.ts";

test("account history preserves precision, reverses API order and breaks at unresolved events", () => {
  const rows = [
    { time_msc: 3, balance_before: "9007199254740993.01", balance_after: "9007199254740993.02" },
    { time_msc: 2, balance_before: null, balance_after: null },
    { time_msc: 1, balance_before: "9007199254740993.00", balance_after: "9007199254740993.01" },
  ];
  assert.equal(balanceStepPath(rows), "M0,78 V40 M600,40 V2");
  assert.equal(balanceStepPath([rows[1]]), "");
});
