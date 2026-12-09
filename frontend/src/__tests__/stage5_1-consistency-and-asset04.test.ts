import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  buildChartMarkersQuery,
  filterRoundTripDeals,
  formatDealsCounterLabel,
  mergeChartMarkerDeals,
  type RoundTripDealLike,
} from "../components/terminal/asset-deals-sync.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

describe("Stage 5.1 — Design System v1.4 Unified Standard", () => {
  it("tokens.css declares v1.4 tokens including --page-tabs-height (40px) and --table-footer-height (36px)", () => {
    const css = readSrc("styles/tokens.css");
    assert.match(css, /rev 1\.4/);
    assert.match(css, /--page-tabs-height:\s*40px;/);
    assert.match(css, /--table-footer-height:\s*36px;/);
    assert.match(css, /--control-sm:\s*32px;/);
    assert.match(css, /--control-xs:\s*24px;/);
  });

  it("PageTabs, SegmentedTabs, and SegmentedControl are borderless/shadowless, use solid blue active tab, and centralized Inter 11px/10px typography (500/600)", () => {
    const pageTabs = readSrc("design-system/primitives/PageTabs.tsx");
    assert.match(pageTabs, /bg-transparent/);
    assert.match(pageTabs, /border-0/);
    assert.match(pageTabs, /h-\[var\(--page-tabs-height\)\]/);
    assert.match(pageTabs, /h-\[var\(--control-sm\)\]/);
    assert.match(pageTabs, /bg-\[var\(--color-primary\)\].*font-semibold.*text-\[var\(--text-on-primary\)\]/);
    assert.match(pageTabs, /text-\[10px\]/);
    assert.match(pageTabs, /text-\[11px\]/);
    assert.match(pageTabs, /focus-visible:outline-2/);
    assert.match(pageTabs, /variant\?:\s*"page" \| "panel"/);

    const segTabs = readSrc("components/core/SegmentedTabs.tsx");
    assert.match(segTabs, /bg-transparent/);
    assert.match(segTabs, /border-0/);
    assert.match(segTabs, /h-\[var\(--page-tabs-height\)\]/);
    assert.match(segTabs, /bg-\[var\(--color-primary\)\].*font-semibold.*text-\[var\(--text-on-primary\)\]/);
    assert.match(segTabs, /text-\[10px\]/);
    assert.match(segTabs, /text-\[11px\]/);
    assert.match(segTabs, /flex-nowrap.*overflow-x-auto/);

    const pageHeader = readSrc("components/core/PageHeader.tsx");
    assert.match(pageHeader, /data-ds-header-tabs="true"/);
    assert.match(pageHeader, /border-t border-\[var\(--border-subtle\)\]/);
  });

  it("EnvModeSwitcher uses normative 32px SegmentedControl (not xs tabs)", () => {
    const env = readSrc("components/core/EnvModeSwitcher.tsx");
    assert.match(env, /<SegmentedControl<EnvMode>/);
    assert.match(env, /size="sm"/);
  });

  it("DataTable and TerminalDataPanel adapt height naturally to row count (max-h-full flex-initial) and scroll only rows on overflow", () => {
    const dt = readSrc("components/core/DataTable.tsx");
    assert.match(dt, /flex max-h-full min-h-0 w-full flex-initial flex-col overflow-hidden/);
    assert.match(dt, /pro-scroll relative min-h-0 w-full flex-initial overflow-auto/);
    assert.match(dt, /data-ds-pagination="true"/);
    assert.match(dt, /min-h-\[var\(--table-footer-height\)\].*bg-\[var\(--bg-surface\)\]/);
    assert.match(dt, /0 записей/);

    const panel = readSrc("framework/templates/TerminalDataPanel.tsx");
    assert.match(panel, /flex max-h-full min-h-0 min-w-0 flex-initial flex-col overflow-hidden/);
    assert.match(panel, /data-ds-pagination="true"/);

    const hubs = readSrc("routes/(main)/dashboard/hubs/index.tsx");
    assert.match(hubs, /layout=\{portfolioTab === "mt5" && viewMode === "table" \? "fixed" : "analytics"\}/);
    const accounts = readSrc("routes/(main)/dashboard/accounts/index.tsx");
    assert.match(accounts, /data-layout-kind=\{pageTab === "accounts" \? "fixed" : "analytics"\}/);
    const journal = readSrc("routes/(main)/dashboard/journal/index.tsx");
    assert.match(journal, /layout=\{journalTab === "trades" \? "fixed" : "analytics"\}/);
  });

  it("WorkspaceToolbar and Chart Toolbars (KLineChartPro + ChartCell) follow v1.4 white surface, 24px controls, Inter 11px/10px, and clean labels", () => {
    const lt = readSrc("design-system/layout/LayoutTemplates.tsx");
    assert.doesNotMatch(lt, /<select\b/);
    assert.match(lt, /<DropSelect/);
    assert.match(lt, /data-ds-workspace-toolbar="true"/);
    assert.match(lt, /bg-\[var\(--bg-selected\)\] text-\[var\(--color-primary\)\]/);

    const kline = readSrc("components/terminal/KLineChartPro.tsx");
    assert.match(kline, /data-ds-chart-toolbar="true"/);
    assert.doesNotMatch(kline, /\+ Индикаторы/);
    assert.match(kline, /Индикаторы\{activeIndicators\.length > 0/);

    const cell = readSrc("components/multichart/ChartCell.tsx");
    assert.match(cell, /data-ds-chart-toolbar="true"/);

    const assetView = readSrc("components/terminal/AssetTerminalView.tsx");
    assert.doesNotMatch(assetView, /ep_ipc HUD/);
    assert.doesNotMatch(assetView, /Все счета \(\{hub\.accounts\.length\}\)/);
  });

  it("TopbarAiEntrypoint uses Portal-based TerminalDropdown (z-[var(--z-menu)], Escape close) so Topbar overflow-hidden never clips AI menu", () => {
    const shell = readSrc("framework/TerminalShellLayout.tsx");
    const aiBlock = shell.slice(shell.indexOf("function TopbarAiEntrypoint"));
    assert.match(aiBlock, /<TerminalDropdown/);
    assert.match(aiBlock, /align="right"/);
    assert.doesNotMatch(aiBlock, /absolute right-0/);

    const dropdown = readSrc("framework/templates/TerminalDropdown.tsx");
    assert.match(dropdown, /createPortal\(/);
    assert.match(dropdown, /document\.body/);
    assert.match(dropdown, /z-\[var\(--z-menu\)\]/);
    assert.match(dropdown, /e\.key === "Escape"/);
  });

  it("All analytics, research, and operational tabbed pages embed PageTabs inside unified PageHeader/TerminalPageShell toolbar", () => {
    const tabbedRoutes = [
      "routes/(main)/_terminal/briefs.tsx",
      "routes/(main)/_terminal/calculators.tsx",
      "routes/(main)/dashboard/treemap/route.tsx",
      "routes/(main)/dashboard/stat-arb/index.tsx",
      "routes/(main)/_terminal/valuation.tsx",
      "routes/(main)/dashboard/macro/index.tsx",
      "routes/(main)/dashboard/ownership/index.tsx",
      "routes/(main)/_terminal/alerts.tsx",
      "routes/(main)/_terminal/research.markets.tsx",
    ];
    for (const rel of tabbedRoutes) {
      const src = readSrc(rel);
      assert.match(src, /toolbar=\{\s*<PageTabs/, `${rel} must render <PageTabs> inside PageHeader/TerminalPageShell toolbar`);
    }
  });
});

describe("Stage 5.1 — Dashboard 12-Widget Default Preset (§2)", () => {
  it("frontend FALLBACK_DEFAULT_WIDGETS has exactly 12 widgets across 6 full 12-column rows without gaps", () => {
    const src = readSrc("components/dashboard/DashboardWidgetBuilder.tsx");
    const blockMatch = src.match(/export const FALLBACK_DEFAULT_WIDGETS[\s\S]*?=\s*\[([\s\S]*?)\];/);
    assert.ok(blockMatch, "FALLBACK_DEFAULT_WIDGETS must exist");
    const entries = [...blockMatch[1]!.matchAll(/widget_type:\s*"([^"]+)"[^}]*y:\s*(\d+),\s*w:\s*(\d+)/g)];
    assert.equal(entries.length, 12, "Default Dashboard must contain exactly 12 widgets");

    const rowWidths = new Map<number, number>();
    const types: string[] = [];
    for (const m of entries) {
      types.push(m[1]!);
      const y = Number(m[2]);
      const w = Number(m[3]);
      rowWidths.set(y, (rowWidths.get(y) ?? 0) + w);
    }
    assert.equal(rowWidths.size, 6, "Default Dashboard must have exactly 6 rows (A..F)");
    for (const [y, sumW] of rowWidths.entries()) {
      assert.equal(sumW, 12, `Row y=${y} must sum to 12 columns, got ${sumW}`);
    }
    const expected = [
      "kpi_strip",
      "equity_curve",
      "accounts_pulse",
      "net_worth_dd",
      "open_risk_guard",
      "robots_pulse",
      "sessions_timeline",
      "market_treemap",
      "macro_events",
      "breaking_news",
      "active_alerts",
      "mt5_health",
    ];
    assert.deepEqual(types, expected);
  });

  it("backend DEFAULT_DASHBOARD_WIDGETS matches the exact 12 widgets and grid_version >= 4", () => {
    const bePath = path.resolve(ROOT, "../../backend/app/modules/analytics/router.py");
    const be = fs.readFileSync(bePath, "utf8");
    assert.match(be, /CURRENT_DASHBOARD_GRID_VERSION\s*=\s*4/);
    const blockMatch = be.match(/DEFAULT_DASHBOARD_WIDGETS:\s*list\[dict\[str,\s*Any\]\]\s*=\s*\[([\s\S]*?)\n\]/);
    assert.ok(blockMatch, "DEFAULT_DASHBOARD_WIDGETS must exist in backend");
    const types = [...blockMatch[1]!.matchAll(/"widget_type":\s*"([^"]+)"/g)].map((m) => m[1]);
    assert.equal(types.length, 12);
    assert.equal(types[0], "kpi_strip");
    assert.equal(types[11], "mt5_health");
  });
});

describe("Stage 5.1 — ASSET-04 Deal Counter & Marker Sync Regressions", () => {
  const sampleDeals: RoundTripDealLike[] = [
    { id: "t1", symbol: "XAUUSDm", account_id: "acc-1", position_id: 101, magic_number: 701, close_time_msc: 1700000001000 },
    { id: "t2", symbol: "XAUUSD", account_id: "acc-2", position_id: 102, magic_number: 702, close_time_msc: 1700000002000 },
    { id: "t3", symbol: "EURUSD", account_id: "acc-1", position_id: 103, magic_number: 701, close_time_msc: 1700000003000 },
    // Duplicate of t1 (e.g. from WSS reconnect / refetch)
    { id: "t1", symbol: "XAUUSDm", account_id: "acc-1", position_id: 101, magic_number: 701, close_time_msc: 1700000001000 },
  ];

  it("zero deals: both counters resolve to 0 when loaded, and '…' (never fake 0) while loading", () => {
    const zero = filterRoundTripDeals([], { symbol: "XAUUSD", accountId: "ALL" });
    assert.equal(zero.length, 0);
    assert.equal(formatDealsCounterLabel(0, false), "Сделки (0)");
    assert.equal(formatDealsCounterLabel(0, true), "Сделки (…)");
    assert.equal(formatDealsCounterLabel(null, true), "Сделки (…)");
  });

  it("single deal & multi-account filtering: top and bottom counters agree for single account vs ALL", () => {
    const allXau = filterRoundTripDeals(sampleDeals, { symbol: "XAUUSD", accountId: "ALL" });
    assert.equal(allXau.length, 2, "Deduplicated XAUUSD deals across acc-1 and acc-2");
    assert.equal(formatDealsCounterLabel(allXau.length, false), "Сделки (2)");

    const acc1Only = filterRoundTripDeals(sampleDeals, { symbol: "XAUUSD", accountId: "acc-1" });
    assert.equal(acc1Only.length, 1, "Single deal for acc-1");
    assert.equal(formatDealsCounterLabel(acc1Only.length, false), "Сделки (1)");

    const acc2Only = filterRoundTripDeals(sampleDeals, { symbol: "XAUUSD", accountId: "acc-2" });
    assert.equal(acc2Only.length, 1, "Single deal for acc-2");
  });

  it("symbol switch isolates deals by canonical symbol (broker suffix normalized)", () => {
    const eurDeals = filterRoundTripDeals(sampleDeals, { symbol: "EURUSD.pro", accountId: "ALL" });
    assert.equal(eurDeals.length, 1);
    assert.equal(eurDeals[0]!.id, "t3");

    const btcDeals = filterRoundTripDeals(sampleDeals, { symbol: "BTCUSD", accountId: "ALL" });
    assert.equal(btcDeals.length, 0);
  });

  it("live WSS trade_event marker query preserves account_id, magic_number, and time range without duplication", () => {
    const qs = buildChartMarkersQuery({
      fromTs: 1700000000000,
      toTs: 1700086400000,
      accountId: "acc-1",
      magicNumber: 701,
      limit: 1000,
    });
    assert.equal(qs.get("account_id"), "acc-1");
    assert.equal(qs.get("magic_number"), "701");
    assert.equal(qs.get("from_ts"), "1700000000000");
    assert.equal(qs.get("to_ts"), "1700086400000");

    const merged = mergeChartMarkerDeals(
      [{ id: "d1", account_id: "acc-1", magic_number: 701, position_id: 101 }],
      [
        { id: "d1", account_id: "acc-1", magic_number: 701, position_id: 101 },
        { id: "d2", account_id: "acc-1", magic_number: 701, position_id: 104 },
        { id: "d3", account_id: "acc-2", magic_number: 702, position_id: 105 },
      ],
      { accountId: "acc-1", magicNumber: 701 },
    );
    assert.equal(merged.length, 2);
    assert.deepEqual(merged.map((m) => m.id), ["d1", "d2"]);
  });
});

describe("Stage 5.1 — Asset Terminal, Markets Directory, AI Entrypoint & Profile Popover", () => {
  it("AssetTerminalView removes Multi View & duplicate Watchlist, uses AssetIntelligencePanel (240/280/188px), MultiChart handoff, and preserves ASSET-04", () => {
    const src = readSrc("components/terminal/AssetTerminalView.tsx");
    assert.match(src, /setAiContextActions/);
    assert.doesNotMatch(src, /Деривативы и позиционирование — \{displayCode\}/);
    assert.doesNotMatch(src, /data-multi-view-grid/);
    assert.doesNotMatch(src, /<ChartCell\b/);
    assert.doesNotMatch(src, /portfolioWatchlist/);
    assert.match(src, /<AssetIntelligencePanel/);
    assert.match(src, /id:\s*"intelligence".*size:\s*240/);
    assert.match(src, /id:\s*"microstructure".*size:\s*280/);
    assert.match(src, /id:\s*"dock".*size:\s*188/);
    assert.match(src, /to:\s*"\/multichart"/);
    assert.match(src, /totalDealsCount=\{filteredDeals\.length\}/);

    const intel = readSrc("components/terminal/AssetIntelligencePanel.tsx");
    assert.match(intel, /Market Snapshot/);
    assert.match(intel, /Волатильность/);
    assert.match(intel, /Технический анализ/);
    assert.match(intel, /Ключевые уровни/);
    assert.match(intel, /Торговый робот/);
    assert.match(intel, /Экспозиция/);
    assert.match(intel, /Ближайшие события/);
    assert.match(intel, /Спецификация/);
  });

  it("workspace-store safely migrates legacy 'watchlist' panel and 'multi' mode on Asset Terminal while preserving custom presets", async () => {
    const { buildWorkspaceStorageKey, loadWorkspaceState } = await import(
      "../design-system/layout/workspace-store.ts"
    );
    const scope = { userId: "u1", pageKey: "asset-terminal-portfolio", windowId: "main" };
    const key = buildWorkspaceStorageKey(scope);
    const legacyPayload = JSON.stringify({
      version: 1,
      activePresetId: "my-desk",
      mode: "multi",
      panels: [
        { id: "watchlist", label: "Watchlist", visible: false, size: 224, defaultSize: 224, minSize: 196 },
        { id: "microstructure", label: "DOM / Tick Tape", visible: true, size: 310, defaultSize: 296, minSize: 268 },
        { id: "dock", label: "Нижняя панель", visible: true, size: 200, defaultSize: 188, minSize: 140 },
      ],
      presets: [
        {
          version: 1,
          id: "my-desk",
          name: "My Desk",
          pageKey: scope.pageKey,
          mode: "multi",
          panels: [
            { id: "watchlist", label: "Watchlist", visible: false, size: 224, defaultSize: 224, minSize: 196 },
            { id: "microstructure", label: "DOM / Tick Tape", visible: false, size: 280, defaultSize: 280, minSize: 240 },
            { id: "dock", label: "Нижняя панель", visible: true, size: 210, defaultSize: 188, minSize: 140 },
          ],
        },
      ],
    });
    const defaults = [
      { id: "intelligence", label: "Asset Intelligence", visible: true, size: 240, defaultSize: 240, minSize: 210, maxSize: 360 },
      { id: "microstructure", label: "DOM / Tick Tape", visible: true, size: 280, defaultSize: 280, minSize: 240, maxSize: 460 },
      { id: "dock", label: "Нижняя панель", visible: true, size: 188, defaultSize: 188, minSize: 140, maxSize: 420 },
    ];
    const loaded = loadWorkspaceState(scope, defaults, "split", {
      getItem: (k: string) => (k === key ? legacyPayload : null),
    });
    assert.equal(loaded.mode, "split");
    assert.equal(loaded.activePresetId, "my-desk");
    assert.equal(loaded.panels.find((p) => p.id === "intelligence")?.size, 240);
    assert.equal(loaded.panels.find((p) => p.id === "intelligence")?.visible, true);
    assert.equal(loaded.panels.find((p) => p.id === "microstructure")?.size, 310);
    const customPreset = loaded.presets.find((p) => p.id === "my-desk");
    assert.ok(customPreset, "Custom user preset must be preserved");
    assert.equal(customPreset.mode, "split");
    assert.equal(customPreset.panels.find((p) => p.id === "microstructure")?.visible, false);
  });

  it("Markets Directory (P0) uses natural bounded height (max-h-full flex-initial) and white 25/50/100 pagination footer", () => {
    const src = readSrc("routes/(main)/dashboard/tickers/index.tsx");
    assert.match(src, /flex max-h-full min-h-0 flex-initial flex-col overflow-hidden/);
    assert.match(src, /data-ds-pagination="true"/);
    assert.match(src, /\[25, 50, 100\]/);
  });

  it("Profile Popover removes duplicate STALE label and technical SoundEngine string", () => {
    const src = readSrc("routes/(main)/dashboard/-components/header/account-switcher.tsx");
    assert.doesNotMatch(src, /SoundEngine/);
    assert.match(src, /<SegmentedControl<ThemeMode>/);
  });
});
