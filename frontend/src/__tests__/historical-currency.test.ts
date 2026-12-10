import assert from "node:assert/strict";
import test from "node:test";
import { formatUsd as chartUsd } from "../components/m5/chart-indicators.ts";
import { accountAmountToUsd, formatSignedUsd, formatUscWithUsd } from "../lib/format-currency.ts";

test("historical display distinguishes missing FX from a confirmed zero", () => {
  assert.equal(accountAmountToUsd(9, "EUR", 1), null);
  assert.equal(formatSignedUsd(null), "—");
  assert.equal(chartUsd(null), "—");
  assert.equal(formatUscWithUsd(null), "—");
  assert.equal(chartUsd(0), "$0.00");
  assert.equal(accountAmountToUsd(100, "USC", 100), 1);
});
