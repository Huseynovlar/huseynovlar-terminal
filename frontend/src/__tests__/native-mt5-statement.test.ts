import assert from "node:assert/strict";
import { test } from "node:test";

import { compareDeals, readMt5Deals } from "../routes/(main)/dashboard/accounts/-components/mt5-statement.ts";

const scope = {
  login: "123456", server: "Exness-MT5Trial15", currency: "USC", day_utc: "2026-12-08",
  from: Date.parse("2026-12-08T00:00:00Z") / 1000, until: Date.parse("2026-12-09T00:00:00Z") / 1000,
};
const ticket = "9007199254740993";
const deal = { ticket, time_msc: scope.from * 1000, commission: "-0.25", swap: "0", fee: "0", profit: "1234.56" };
const identityRow = ["Account:", `${scope.login} (${scope.currency}, 1:100, ${scope.server}, demo)`];
const dealHeader = ["Time", "Deal", "Type", "Commission", "Fee", "Swap", "Profit"];

test("MT5 import uses the Deals table, UTC bounds and exact amounts", () => {
  const imported = readMt5Deals([
    identityRow, ["Orders"], ["Time", "Order"], ["2026.12.08 00:00:00", "122"], ["Deals"], dealHeader,
    ["2026.12.07 23:59:59", "123", "balance", "0", "0", "0", "10"],
    ["2026.12.08 00:00:00", ticket, "sell", "−0,25", "0.00", "0.00", "1\u202f234,560"],
    ["2026.12.09 00:00:00", "125", "balance", "0", "0", "0", "20"],
    ["", "", "", "-0.25", "0", "0", "1234.56"],
  ], scope);
  assert.deepEqual(imported.map((row) => row.ticket), [ticket]);
  assert.deepEqual(compareDeals([{ ...deal, time_msc: deal.time_msc + 999 }], imported, true), {
    matched: 1, missing: 0, extra: 0, mismatches: 0, incomplete: 0,
  });
  assert.equal(compareDeals([{ ...deal, time_msc: deal.time_msc + 1000 }], imported, true).mismatches, 1);
});

test("missing fee remains unknown and account or schema mismatches fail closed", () => {
  const rows = [identityRow, ["Deals"], dealHeader.filter((name) => name !== "Fee"),
    ["2026.12.08 00:00:00", ticket, "swap", "-0.25", "0", "1234.56"],
  ];
  const legacy = readMt5Deals(rows, scope);
  assert.equal(legacy[0].fee, undefined);
  assert.equal(compareDeals([deal], legacy, true).incomplete, 1);
  assert.equal(compareDeals([{ ...deal, profit: "1234.57" }], legacy, true).mismatches, 1);
  assert.throws(() => readMt5Deals(rows, { ...scope, login: "123457" }));
  assert.throws(() => readMt5Deals(rows, { ...scope, server: "Exness-MT5Real1" }));
  assert.throws(() => readMt5Deals(rows, { ...scope, currency: "USD" }));
  assert.throws(() => readMt5Deals(rows.slice(0, 1), scope));
  assert.throws(() => compareDeals([deal], [...legacy, ...legacy], true));
});
