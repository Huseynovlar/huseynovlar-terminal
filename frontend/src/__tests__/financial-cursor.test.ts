import assert from "node:assert/strict";
import test from "node:test";
import { FinancialCursors } from "../framework/financial-cursor.ts";

test("a late recovery response cannot overwrite a newer live account or advance a second account", () => {
  const window = new FinancialCursors();
  assert.equal(window.accept("a", 1), "apply");
  assert.equal(window.accept("a", 3), "gap");
  assert.equal(window.accept("b", 1), "apply");
  assert.equal(window.accept("a", 2), "ignore");
  assert.equal(window.accept("a", 3), "ignore");
  assert.equal(window.accept("a", 4), "apply");
  const secondWindow = new FinancialCursors();
  assert.equal(secondWindow.accept("a", 4), "gap");
  assert.equal(secondWindow.accept("a", 5), "apply");
});
