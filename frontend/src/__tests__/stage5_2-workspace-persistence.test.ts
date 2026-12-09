import assert from "node:assert/strict";
import test from "node:test";

import {
  createDefaultWorkspaceState,
  deleteWorkspacePreset,
  loadWorkspaceState,
  isWorkspacePresetModified,
  resizeWorkspacePanel,
  saveNamedPreset,
  saveWorkspaceState,
  selectWorkspacePreset,
  setFocusedPanel,
  toggleWorkspacePanel,
  type WorkspacePanelConfig,
} from "../design-system/layout/workspace-store.ts";

const PANELS: WorkspacePanelConfig[] = [
  { id: "intelligence", label: "AI", visible: true, size: 240, defaultSize: 240, minSize: 200, maxSize: 360 },
  { id: "microstructure", label: "DOM", visible: true, size: 280, defaultSize: 280, minSize: 240, maxSize: 460 },
  { id: "dock", label: "Dock", visible: true, size: 188, defaultSize: 188, minSize: 140, maxSize: 420 },
] as WorkspacePanelConfig[];
const scope = { userId: "u", pageKey: "asset-terminal-market", windowId: "main" };
const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
};
const snap = () => ({ ...createDefaultWorkspaceState(scope.pageKey, PANELS, "split"), focusedPanelId: null as string | null });

test("built-in Default preset cannot be deleted", () => {
  const s = snap();
  assert.equal(s.presets[0]!.builtIn, true);
  assert.equal(deleteWorkspacePreset(s, "default"), s);
});

test("a persisted/forged 'default' entry never replaces the built-in Default on load", () => {
  const st = mem();
  const s = saveNamedPreset(snap(), "Mine");
  saveWorkspaceState(scope, { ...s, presets: [...s.presets, { ...s.presets[0]!, id: "default", name: "Forged", builtIn: false }] }, st);
  const loaded = loadWorkspaceState(scope, PANELS, "split", st);
  const defaults = loaded.presets.filter((p) => p.id === "default");
  assert.equal(defaults.length, 1);
  assert.equal(defaults[0]!.name, "Default");
  assert.equal(defaults[0]!.builtIn, true);
});

test("panel visibility/size persist and restore automatically", () => {
  const st = mem();
  let s = toggleWorkspacePanel(snap(), "microstructure", false);
  s = resizeWorkspacePanel(s, "intelligence", 300);
  saveWorkspaceState(scope, s, st);
  const loaded = loadWorkspaceState(scope, PANELS, "split", st);
  assert.equal(loaded.panels.find((p) => p.id === "microstructure")!.visible, false);
  assert.equal(loaded.panels.find((p) => p.id === "intelligence")!.size, 300);
});

test("named presets are not overwritten by later panel edits", () => {
  let s = saveNamedPreset(snap(), "Wide", "p1");
  const before = JSON.stringify(s.presets.find((p) => p.id === "p1"));
  s = toggleWorkspacePanel(s, "dock", false);
  s = resizeWorkspacePanel(s, "intelligence", 350);
  assert.equal(JSON.stringify(s.presets.find((p) => p.id === "p1")), before);
  assert.equal(JSON.stringify(s.presets.find((p) => p.id === "default")!.panels), JSON.stringify(PANELS));
});

test("saving under an existing name creates a new preset (no silent overwrite)", () => {
  let s = saveNamedPreset(snap(), "Same");
  const first = s.presets.length;
  s = { ...s, presets: s.presets.map((p) => p) };
  s = saveNamedPreset(s, "Same", "preset-other");
  assert.equal(s.presets.length, first + 1);
});

test("Focus Mode is transient: not persisted, not captured in presets, selecting preset clears it", () => {
  const st = mem();
  let s = setFocusedPanel(snap(), "chart");
  assert.equal(s.focusedPanelId, "chart");
  s = saveNamedPreset(s, "WhileFocused", "p2");
  assert.ok(!("focusedPanelId" in (s.presets.find((p) => p.id === "p2") as object)));
  saveWorkspaceState(scope, s, st);
  assert.ok(!st.m.get([...st.m.keys()][0]!)!.includes("focusedPanelId"));
  assert.equal(selectWorkspacePreset(s, "default").focusedPanelId, null);
  assert.equal(setFocusedPanel(s, null).focusedPanelId, null);
});

test("deleting the active custom preset falls back to Default", () => {
  let s = saveNamedPreset(snap(), "X", "px");
  assert.equal(s.activePresetId, "px");
  s = deleteWorkspacePreset(s, "px");
  assert.equal(s.activePresetId, "default");
  assert.equal(s.presets.length, 1);
});


test("modified preset survives restart, focus alone does not mark it modified", () => {
  const saved = saveNamedPreset(snap(), "Analysis", "p1");
  assert.equal(isWorkspacePresetModified(setFocusedPanel(saved, "chart")), false);
  const edited = resizeWorkspacePanel(saved, "intelligence", 330);
  const storage = mem();
  saveWorkspaceState(scope, edited, storage);
  assert.equal(isWorkspacePresetModified(loadWorkspaceState(scope, PANELS, "split", storage)), true);
  assert.equal(isWorkspacePresetModified(selectWorkspacePreset(edited, "p1")), false);
  assert.equal(saveNamedPreset(edited, "Overwrite", "default"), edited);
});
