import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";

import {
  createDefaultWorkspaceState,
  resetWorkspaceToDefault,
  resizeWorkspacePanel,
  saveNamedPreset,
  selectWorkspacePreset,
  setFocusedPanel,
  setWorkspaceMode,
  toggleWorkspacePanel,
  type WorkspacePanelConfig,
  type WorkspaceSnapshot,
} from "../design-system/layout/workspace-store.ts";

const SRC_ROOT = resolve(import.meta.dirname, "..");

const ASSET_PANELS: WorkspacePanelConfig[] = [
  { id: "watchlist", label: "Watchlist", visible: false, size: 230, defaultSize: 230, minSize: 200, maxSize: 360 },
  { id: "microstructure", label: "DOM / Tick Tape", visible: true, size: 300, defaultSize: 300, minSize: 280, maxSize: 480 },
  { id: "dock", label: "Позиции и данные", visible: true, size: 220, defaultSize: 220, minSize: 160, maxSize: 420 },
];

describe("Stage 2 — Asset Terminal Workspace & Chart State Preservation (MD §12)", () => {
  it("preserves Watchlist/DOM/Dock sizes across hide/show, non-first Focus, Esc restore, and Named Presets", () => {
    let state: WorkspaceSnapshot = {
      ...createDefaultWorkspaceState("asset-terminal-market", ASSET_PANELS, "split"),
      focusedPanelId: null,
    };

    // 1. Show Watchlist & resize all 3 panels
    state = toggleWorkspacePanel(state, "watchlist", true);
    state = resizeWorkspacePanel(state, "watchlist", 275);
    state = resizeWorkspacePanel(state, "microstructure", 360);
    state = resizeWorkspacePanel(state, "dock", 260);
    assert.equal(state.panels.find((p) => p.id === "watchlist")?.visible, true);
    assert.equal(state.panels.find((p) => p.id === "watchlist")?.size, 275);
    assert.equal(state.panels.find((p) => p.id === "microstructure")?.size, 360);
    assert.equal(state.panels.find((p) => p.id === "dock")?.size, 260);

    // 2. Save Named Preset ("Scalping Desk")
    state = saveNamedPreset(state, "Scalping Desk");
    const savedPresetId = state.activePresetId;
    assert.ok(state.presets.some((p) => p.name === "Scalping Desk"));

    // 3. Hide Watchlist & DOM independently -> sizes must be preserved when restored
    state = toggleWorkspacePanel(state, "watchlist", false);
    state = toggleWorkspacePanel(state, "microstructure", false);
    assert.equal(state.panels.find((p) => p.id === "watchlist")?.size, 275);
    assert.equal(state.panels.find((p) => p.id === "microstructure")?.size, 360);

    // 4. Focus a NON-FIRST panel ("dock"), then restore (Esc -> null): must not mutate visibility/sizes or presets
    state = setFocusedPanel(state, "dock");
    assert.equal(state.focusedPanelId, "dock");
    state = setFocusedPanel(state, null);
    assert.equal(state.focusedPanelId, null);
    assert.equal(state.panels.find((p) => p.id === "watchlist")?.visible, false);
    assert.equal(state.panels.find((p) => p.id === "dock")?.size, 260);

    // 5. Switch to Single mode, then re-select Named Preset -> exact saved layout restored
    state = setWorkspaceMode(state, "single");
    state = selectWorkspacePreset(state, savedPresetId);
    assert.equal(state.mode, "split");
    assert.equal(state.panels.find((p) => p.id === "watchlist")?.visible, true);
    assert.equal(state.panels.find((p) => p.id === "watchlist")?.size, 275);
    assert.equal(state.panels.find((p) => p.id === "microstructure")?.visible, true);
    assert.equal(state.panels.find((p) => p.id === "microstructure")?.size, 360);

    // 6. Reset restores defaults without adding extra panels
    state = resetWorkspaceToDefault(state, ASSET_PANELS, "split");
    assert.equal(state.panels.length, 3);
    assert.equal(state.panels.find((p) => p.id === "watchlist")?.visible, false);
    assert.equal(state.panels.find((p) => p.id === "microstructure")?.size, 300);
  });

  it("keeps KLineChartPro mainPane permanently mounted in TerminalWorkspaceShell (CSS hide only, never unmounted)", () => {
    const shellSrc = readFileSync(resolve(SRC_ROOT, "framework/templates/TerminalWorkspaceShell.tsx"), "utf8");
    // mainPane MUST NOT be conditionally unmounted via `{showChart ? mainPane : null}`
    assert.doesNotMatch(shellSrc, /\{\s*showChart\s*\?\s*mainPane\s*:\s*null\s*\}/);
    // Instead mainPane stays mounted in a wrapper toggled via CSS "hidden" class
    assert.match(shellSrc, /showChart\s*\?\s*"[^"]*"\s*:\s*"hidden"/);
    assert.match(shellSrc, /\{mainPane\}/);

    // AssetTerminalView MUST NOT key KLineChartPro by workspace layout / focus / panel visibility
    const viewSrc = readFileSync(resolve(SRC_ROOT, "components/terminal/AssetTerminalView.tsx"), "utf8");
    const chartStart = viewSrc.indexOf("<KLineChartPro");
    assert.ok(chartStart > 0, "KLineChartPro invocation must exist in AssetTerminalView");
    const chartBlock = viewSrc.slice(chartStart, chartStart + 600);
    assert.doesNotMatch(chartBlock, /focusedPanel|workspace\.state|watchlistPanel|microPanel|dockPanel/);
  });
});

describe("Stage 2 — Control Heights (v1.3) & LIVE Freshness Integrity", () => {
  it("enforces v1.3 40/36/32/24px scale on SegmentedTabs & DropSelect (30px restricted to PageToolbar)", () => {
    const segSrc = readFileSync(resolve(SRC_ROOT, "components/core/SegmentedTabs.tsx"), "utf8");
    assert.match(segSrc, /xs:\s*"h-\[var\(--control-xs\)\]/);
    assert.match(segSrc, /toolbar:\s*"h-\[30px\]/);
    assert.match(segSrc, /sm:\s*"h-\[var\(--control-sm\)\]/);
    assert.match(segSrc, /md:\s*"h-\[var\(--control-md\)\]/);

    const dropSrc = readFileSync(resolve(SRC_ROOT, "components/core/DropSelect.tsx"), "utf8");
    assert.match(dropSrc, /--control-lg/);
    assert.match(dropSrc, /--control-md/);
    assert.match(dropSrc, /--control-sm/);
    assert.match(dropSrc, /--control-xs/);
  });

  it("never renders static LIVE on unauthenticated login or non-live chart states", () => {
    const authSrc = readFileSync(resolve(SRC_ROOT, "framework/components/AuthShowcasePanel.tsx"), "utf8");
    assert.doesNotMatch(authSrc, />\s*LIVE\s*</);

    const canvasSrc = readFileSync(resolve(SRC_ROOT, "components/m5/InteractiveChartCanvas.tsx"), "utf8");
    assert.match(canvasSrc, /resolveLiveFreshnessState/);
    assert.match(canvasSrc, /title=\{chartFreshness\}/);
    assert.doesNotMatch(canvasSrc, /livePrice !== null \? "LIVE"/);
  });
});
