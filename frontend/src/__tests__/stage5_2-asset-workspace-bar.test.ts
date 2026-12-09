import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const view = readFileSync(new URL("../components/terminal/AssetTerminalView.tsx", import.meta.url), "utf8");

test("Asset Terminal no longer renders a standalone WorkspaceToolbar", () => {
  assert.ok(!view.includes("<WorkspaceToolbar"));
  assert.ok(view.includes("<AssetWorkspaceBar"));
});

test("MTF strip removed from account row (lives in Asset Intelligence)", () => {
  assert.ok(!view.includes("MTF Confluence"));
});

test("Layout actions live in the Asset Header menu", () => {
  for (const s of ["handleOpenMultiChart", "workspace.savePreset", "workspace.resetLayout", "workspace.deletePreset"]) {
    assert.ok(view.includes(s), s);
  }
});
