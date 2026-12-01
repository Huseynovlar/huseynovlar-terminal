import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_HOTKEY_ACTIONS,
  findHotkeyConflict,
  formatHotkeyLabel,
  isForbiddenCombo,
} from "../framework/hotkeys.ts";

describe("Chunk 7 Native Desktop Hotkeys (macOS-safe)", () => {
  it("blocks macOS system shortcuts (Cmd+Q/W/H/M/Space)", () => {
    assert.equal(isForbiddenCombo("Mod+Q"), true);
    assert.equal(isForbiddenCombo("Mod+W"), true);
    assert.equal(isForbiddenCombo("Mod+H"), true);
    assert.equal(isForbiddenCombo("Mod+M"), true);
    assert.equal(isForbiddenCombo("Mod+Space"), true);
    assert.equal(isForbiddenCombo("Alt+M"), false);
    assert.equal(isForbiddenCombo("Mod+Shift+L"), false);
  });

  it("has zero forbidden macOS combos in DEFAULT_HOTKEY_ACTIONS", () => {
    for (const action of DEFAULT_HOTKEY_ACTIONS) {
      assert.equal(
        isForbiddenCombo(action.defaultCombo),
        false,
        `Default hotkey ${action.id} (${action.defaultCombo}) must not use macOS system combo`,
      );
    }
  });

  it("formats macOS and Windows/Linux hotkey labels properly", () => {
    assert.equal(formatHotkeyLabel("Mod+Shift+L", true), "⌘⇧L");
    assert.equal(formatHotkeyLabel("Mod+Shift+L", false), "Ctrl+Shift+L");
    assert.equal(formatHotkeyLabel("Alt+Z", true), "⌥Z");
    assert.equal(formatHotkeyLabel("Alt+Z", false), "Alt+Z");
  });

  it("detects hotkey conflicts", () => {
    const conflict = findHotkeyConflict("action.calc", "Alt+M", {});
    assert.ok(conflict);
    assert.equal(conflict.id, "sound.toggle");
  });
});
