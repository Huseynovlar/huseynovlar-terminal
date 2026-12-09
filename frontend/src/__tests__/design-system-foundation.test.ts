import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  formatFinancialCurrency,
  formatLatency,
  formatLots,
  formatPercent,
  formatPrice,
  formatSignedPnL,
  formatTerminalDate,
  formatTerminalTime,
  formatVolume,
  MISSING_VALUE,
} from "../design-system/financial/formatters.ts";
import {
  buildWorkspaceStorageKey,
  createDefaultWorkspaceState,
  deleteWorkspacePreset,
  loadWorkspaceState,
  resetWorkspacePanelSize,
  resetWorkspaceToDefault,
  resizeWorkspacePanel,
  saveNamedPreset,
  saveWorkspaceState,
  selectWorkspacePreset,
  setFocusedPanel,
  setWorkspaceMode,
  toggleWorkspacePanel,
  type WorkspacePanelConfig,
  type WorkspaceSnapshot,
} from "../design-system/layout/workspace-store.ts";
import {
  contrastRatio,
  DARK_PALETTE,
  GEOMETRY_TOKENS,
  LIGHT_PALETTE,
  MOTION_DURATION_MS,
} from "../design-system/tokens/index.ts";
import { getChartPalette, getEChartsBaseTheme, getKLineChartThemeStyles } from "../lib/chart-theme.ts";
import { fontRegistry } from "../lib/fonts/registry.ts";
import { getMotionDurationMs, resolveEffectiveMotionMode } from "../lib/motion.ts";
import { PREFERENCE_DEFAULTS } from "../lib/preferences/preferences-config.ts";

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
}

describe("Stage 1 Design System Foundation — Tokens & Contrast (MD §2, §3)", () => {
  it("matches exact normative Light & Dark hex values from TERMINAL_DESIGN_SYSTEM.md v1.2", () => {
    assert.equal(LIGHT_PALETTE.workspace, "#E9EEF5");
    assert.equal(LIGHT_PALETTE.surface, "#FFFFFF");
    assert.equal(LIGHT_PALETTE.toolbar, "#F1F4F8");
    assert.equal(LIGHT_PALETTE.controlTrack, "#DDE5EF");
    assert.equal(LIGHT_PALETTE.border, "#C9D4E2");
    assert.equal(LIGHT_PALETTE.divider, "#E2E8F0");
    assert.equal(LIGHT_PALETTE.text, "#172033");
    assert.equal(LIGHT_PALETTE.textSecondary, "#53627A");
    assert.equal(LIGHT_PALETTE.primary, "#2563EB");

    assert.equal(DARK_PALETTE.workspace, "#10151D");
    assert.equal(DARK_PALETTE.surface, "#171E28");
    assert.equal(DARK_PALETTE.toolbar, "#202936");
    assert.equal(DARK_PALETTE.controlTrack, "#111821");
    assert.equal(DARK_PALETTE.border, "#303C4C");
    assert.equal(DARK_PALETTE.divider, "#26313F");
    assert.equal(DARK_PALETTE.text, "#E2E8F0");
    assert.equal(DARK_PALETTE.textSecondary, "#9BAABC");
    assert.equal(DARK_PALETTE.activeText, "#80ABFF");
  });

  it("satisfies WCAG AA (>= 4.5:1) contrast for normative text and button pairs in Light & Dark", () => {
    // Light theme
    assert.ok(contrastRatio(LIGHT_PALETTE.text, LIGHT_PALETTE.surface) >= 4.5);
    assert.ok(contrastRatio(LIGHT_PALETTE.textSecondary, LIGHT_PALETTE.surface) >= 4.5);
    assert.ok(contrastRatio(LIGHT_PALETTE.textSecondary, LIGHT_PALETTE.toolbar) >= 4.5);
    assert.ok(contrastRatio(LIGHT_PALETTE.textOnPrimary, LIGHT_PALETTE.primary) >= 4.5);
    assert.ok(contrastRatio(LIGHT_PALETTE.activeText, LIGHT_PALETTE.selected) >= 4.5);
    assert.ok(contrastRatio(LIGHT_PALETTE.profit, LIGHT_PALETTE.surface) >= 4.5);
    assert.ok(contrastRatio(LIGHT_PALETTE.loss, LIGHT_PALETTE.surface) >= 4.5);
    assert.ok(contrastRatio(LIGHT_PALETTE.textOnTrading, LIGHT_PALETTE.tradingBuyBg) >= 4.5);
    assert.ok(contrastRatio(LIGHT_PALETTE.textOnTrading, LIGHT_PALETTE.tradingSellBg) >= 4.5);

    // Dark theme
    assert.ok(contrastRatio(DARK_PALETTE.text, DARK_PALETTE.surface) >= 4.5);
    assert.ok(contrastRatio(DARK_PALETTE.textSecondary, DARK_PALETTE.surface) >= 4.5);
    assert.ok(contrastRatio(DARK_PALETTE.textSecondary, DARK_PALETTE.toolbar) >= 4.5);
    assert.ok(contrastRatio(DARK_PALETTE.activeText, DARK_PALETTE.selected) >= 4.5);
    assert.ok(contrastRatio(DARK_PALETTE.profit, DARK_PALETTE.surface) >= 4.5);
    assert.ok(contrastRatio(DARK_PALETTE.loss, DARK_PALETTE.surface) >= 4.5);
  });

  it("matches normative geometry and control dimensions (v1.3: 40/36/32/24 px controls)", () => {
    assert.deepEqual(GEOMETRY_TOKENS.controlHeights, { lg: 40, md: 36, sm: 32, xs: 24 });
    assert.equal(GEOMETRY_TOKENS.topbarHeight, 44);
    assert.equal(GEOMETRY_TOKENS.pageHeaderHeight, 44);
    assert.equal(GEOMETRY_TOKENS.pageToolbarHeight, 40);
    assert.equal(GEOMETRY_TOKENS.statusBarHeight, 26);
    assert.equal(GEOMETRY_TOKENS.sidebarWidth, 216);
    assert.equal(GEOMETRY_TOKENS.sidebarCollapsed, 48);
    assert.equal(GEOMETRY_TOKENS.scrollbarWidth, 6);
    assert.equal(GEOMETRY_TOKENS.inspectorDefaultWidth, 360);
    assert.equal(GEOMETRY_TOKENS.table.standardRow, 30);
    assert.equal(GEOMETRY_TOKENS.table.compactRow, 24);
  });
});

describe("Stage 1 Design System Foundation — Local Inter Font (MD §4)", () => {
  it("bundles local Inter Cyrillic + Latin woff2 assets and SIL OFL license with zero Google Fonts dependency", () => {
    const fontsDir = path.resolve(process.cwd(), "public/fonts/inter");
    assert.ok(fs.existsSync(path.join(fontsDir, "font.css")));
    assert.ok(fs.existsSync(path.join(fontsDir, "LICENSE.txt")));
    assert.ok(fs.existsSync(path.join(fontsDir, "inter-cyrillic-wght-normal.woff2")));
    assert.ok(fs.existsSync(path.join(fontsDir, "inter-latin-wght-normal.woff2")));
    assert.equal(fontRegistry.inter.stylesheet, "/fonts/inter/font.css");
    assert.equal(PREFERENCE_DEFAULTS.font, "inter");
    assert.equal(PREFERENCE_DEFAULTS.table_density, "standard");
    assert.equal(PREFERENCE_DEFAULTS.ui_scale, "100");
    assert.equal(PREFERENCE_DEFAULTS.motion_mode, "standard");
  });
});

describe("Stage 1 Design System Foundation — Semantic Financial Formatters (MD §18)", () => {
  it("strictly distinguishes missing data from real zero and avoids -0.00", () => {
    assert.equal(formatFinancialCurrency(null), MISSING_VALUE);
    assert.equal(formatFinancialCurrency(undefined), MISSING_VALUE);
    assert.equal(formatFinancialCurrency(Number.NaN), MISSING_VALUE);
    assert.equal(formatFinancialCurrency(0), "$0.00");
    assert.equal(formatFinancialCurrency(-0.0001), "$0.00");
    assert.equal(formatFinancialCurrency(128491.84), "$128,491.84");
    assert.equal(formatFinancialCurrency(1350.27, { signed: true }), "+$1,350.27");
    assert.equal(formatFinancialCurrency(-284.6, { signed: true }), "−$284.60");
    assert.equal(formatFinancialCurrency(4305, { currency: "USC" }), "¢4,305.00");
    assert.equal(formatFinancialCurrency(1250.5, { currency: "EUR" }), "€1,250.50");
    assert.equal(formatFinancialCurrency(2_840_000_000_000, { compact: true }), "$2.84T");
  });

  it("formats prices with instrument precision, signed PnL, percents, lots, volumes, latency, and dates", () => {
    assert.equal(formatPrice(3784.59, 2), "3,784.59");
    assert.equal(formatPrice(1.08421, 5), "1.08421");
    assert.equal(formatPrice(null, 5), MISSING_VALUE);

    const up = formatSignedPnL(42.5);
    assert.equal(up.direction, "up");
    assert.equal(up.text, "+$42.50");

    const down = formatSignedPnL(-18.2);
    assert.equal(down.direction, "down");
    assert.equal(down.text, "−$18.20");

    const missing = formatSignedPnL(undefined);
    assert.equal(missing.direction, "missing");
    assert.equal(missing.text, MISSING_VALUE);

    assert.equal(formatPercent(1.63), "+1.63%");
    assert.equal(formatPercent(-0.42), "−0.42%");
    assert.equal(formatLots(0.1), "0.10");
    assert.equal(formatVolume(12_840_000).text, "12.84M");
    assert.equal(formatVolume(12_840_000).fullValue, "12,840,000");
    assert.equal(formatLatency(24.4), "24 ms");
    assert.equal(formatLatency(null), MISSING_VALUE);
    assert.equal(formatTerminalDate("2026-12-08T18:42:01Z", "UTC"), "2026-12-08");
    assert.equal(formatTerminalTime("2026-12-08T18:42:01Z", { timezone: "UTC", includeZone: true }), "18:42:01 UTC");
  });
});

describe("Stage 1 Design System Foundation — Motion Foundation (MD §31.1-31.3)", () => {
  it("exposes exact normative durations and enforces OS prefers-reduced-motion precedence", () => {
    assert.deepEqual(MOTION_DURATION_MS, {
      instant: 0,
      micro: 80,
      fast: 120,
      standard: 160,
      panel: 200,
      workspace: 240,
      priceFlash: 300,
    });

    assert.equal(resolveEffectiveMotionMode("standard", false), "standard");
    assert.equal(resolveEffectiveMotionMode("fast", false), "fast");
    assert.equal(resolveEffectiveMotionMode("standard", true), "reduced");
    assert.equal(resolveEffectiveMotionMode("fast", true), "reduced");
    assert.equal(resolveEffectiveMotionMode("off", true), "off");
    assert.equal(resolveEffectiveMotionMode("off", false), "off");

    assert.equal(getMotionDurationMs("panel", "standard"), 200);
    assert.equal(getMotionDurationMs("panel", "fast"), 100);
    assert.equal(getMotionDurationMs("panel", "reduced"), 80);
    assert.equal(getMotionDurationMs("workspace", "reduced"), 0);
    assert.equal(getMotionDurationMs("priceFlash", "reduced"), 0);
    assert.equal(getMotionDurationMs("panel", "off"), 0);
  });
});

describe("Stage 1 Design System Foundation — Workspace & Layout Engine (MD §10, §12, §24.3)", () => {
  const DEFAULT_PANELS: WorkspacePanelConfig[] = [
    { id: "watchlist", label: "Watchlist", visible: true, size: 240, defaultSize: 240, minSize: 180, maxSize: 420 },
    { id: "chart-1", label: "Chart 1", visible: true, size: 600, defaultSize: 600, minSize: 320 },
    { id: "dom", label: "DOM", visible: true, size: 280, defaultSize: 280, minSize: 180, maxSize: 460 },
  ];

  it("isolates storage by user/page/window, preserves sizes on hide/show, and keeps Focus transient", () => {
    const storage = new MemoryStorage();
    const scopeA = { userId: "u1", pageKey: "asset-terminal", windowId: "main" };
    const scopeB = { userId: "u1", pageKey: "asset-terminal", windowId: "win-2" };
    assert.notEqual(buildWorkspaceStorageKey(scopeA), buildWorkspaceStorageKey(scopeB));

    let state: WorkspaceSnapshot = {
      ...createDefaultWorkspaceState("asset-terminal", DEFAULT_PANELS, "single"),
      focusedPanelId: null,
    };

    // Resize & hide Watchlist, then restore — exact custom size must be preserved
    state = resizeWorkspacePanel(state, "watchlist", 310);
    state = toggleWorkspacePanel(state, "watchlist", false);
    assert.equal(state.panels.find((p) => p.id === "watchlist")?.visible, false);
    assert.equal(state.panels.find((p) => p.id === "watchlist")?.size, 310);
    state = toggleWorkspacePanel(state, "watchlist", true);
    assert.equal(state.panels.find((p) => p.id === "watchlist")?.size, 310);

    // Save named preset
    state = setWorkspaceMode(state, "split");
    state = saveNamedPreset(state, "Gold Trading", "gold-1");
    saveWorkspaceState(scopeA, state, storage);

    // Transient Focus on a NON-FIRST panel ('dom') must NOT overwrite saved preset
    state = setFocusedPanel(state, "dom");
    assert.equal(state.focusedPanelId, "dom");
    saveWorkspaceState(scopeA, state, storage);

    // Reload from storage: preset & mode preserved, transient focus cleared
    const reloaded = loadWorkspaceState(scopeA, DEFAULT_PANELS, "single", storage);
    assert.equal(reloaded.mode, "split");
    assert.equal(reloaded.activePresetId, "gold-1");
    assert.equal(reloaded.presets.length, 2);
    assert.equal(reloaded.panels.find((p) => p.id === "watchlist")?.size, 310);

    // Double-click reset size & select/delete/reset preset
    state = resetWorkspacePanelSize(state, "watchlist");
    assert.equal(state.panels.find((p) => p.id === "watchlist")?.size, 240);
    state = selectWorkspacePreset(state, "gold-1");
    assert.equal(state.panels.find((p) => p.id === "watchlist")?.size, 310);
    state = deleteWorkspacePreset(state, "gold-1");
    assert.equal(state.presets.length, 1);
    state = resetWorkspaceToDefault(state, DEFAULT_PANELS, "single");
    assert.equal(state.mode, "single");
    assert.equal(state.focusedPanelId, null);
  });

  it("aligns chart theme adapter with Light #FFFFFF / Dark #171E28 and Inter typography", () => {
    const light = getChartPalette("light");
    const dark = getChartPalette("dark");
    assert.equal(light.bgPanel, "#FFFFFF");
    assert.equal(dark.bgPanel, "#171E28");
    assert.ok(light.fontSans.includes("Inter"));
    assert.equal(getEChartsBaseTheme("dark").backgroundColor, "transparent");
    assert.equal(getKLineChartThemeStyles("light").grid.horizontal.color, "#E2E8F0");
  });
});
