# Huseynovlar Terminal — Design Migration Progress & Stage 5.1 Closure

**Current Stage:** **Stage 5.1 — Final UI Consistency & ASSET-04 (COMPLETED at code/test/build level)**  
**Date:** 2026-12-09  
**Branch:** `main` (strict direct commits, zero extra branches, zero PRs)  
**Stage 1 Baseline SHA:** `d3cf6743dfc1c9785d124f7eb19c5efb2916d325`  
**Stage 2 Baseline SHA:** `0f285b5`  
**Stage 3 Baseline SHA:** `b1af273`  
**Stage 4 Baseline SHA:** `17156a5e6f398afea2c25550cff9cd1e59a5edee`  
**Stage 5 Baseline SHA:** `525f6c9e7cf9d392d8d65909f875eb699383b44f`  
**Stage 5.1 Baseline SHA:** `420e6d22c584c120edf57e82c08f4c3017dc0eb0`

> **Honest Acceptance Status:** Stages 1–5.1 are **COMPLETE at code, automated unit/governance/regression tests, backend static `ruff` checks, and production build (`vite` + Nitro) levels**. Physical macOS/Windows Tauri desktop hardware checks (60/120/144 Hz GPU FPS, WKWebView/WebView2 multi-window, live WSS soak) and full PostgreSQL/Redis `pytest` remain **`BLOCKED` (Environment)** in the headless Linux VM.

---

## 0. Stage 5.1 Gate Status Summary (Design System v1.4 + ASSET-04)

| Gate | Status | Evidence / Notes |
|---|---|---|
| **5.1A. Unified Visual Standard v1.4** | **PASS** | Borderless/shadowless `PageTabs` & `SegmentedTabs` embedded directly in unified white `PageHeader` `toolbar={...}` row (single outer header border, thin `1px --border-subtle` top divider, zero gap, `40px` bar / `32px` tabs / Inter `11px`, `32px` panel bar / `24px` tabs / Inter `10px`, solid `#2563EB` active tab with white text `600`, transparent inactive `500`, `focus-visible` preserved); `32px` `SegmentedControl` (`--bg-toolbar` track, blue active) including `EnvModeSwitcher`; white `36px` `DataTable` pagination (`--bg-surface`, `24px` controls, `25/50/100`, explicit `0 записей`); `DropSelect` in `WorkspaceToolbar`. |
| **5.1B. Markets Directory P0, Unified PageHeader & Global Table Scroll Ownership** | **PASS** | Enforced global `FixedLayout` (`data-layout-kind="fixed"`) + `min-h-0 flex-1` scroll chain across `DataTable`, `TerminalDataPanel`, `Portfolio` (`hubs`), `Accounts & Brokers`, `Markets Directory` (`tickers`), `Journal`, `Audit Logs`, `Docker Containers`, `Active Sessions`, `Login History`, `Options`, and `Calendars` so `PageHeader`, tabs, filters, sticky `thead`, and white pagination stay stationary while ONLY table rows scroll (analytics tabs and Dashboard preserve normal scroll). Consolidated all primary page tabs into unified `PageHeader` `toolbar={...}` across `Accounts`, `Markets`, `News`, `Journal`, `Audit`, `Derivatives`, `Commodities`, `Seasonality`, `Diversification`, `Options`, `Portfolio`, `Treasury`, `Robots`, `Dividends`, `Calendars`. |
| **5.1C. Dashboard 12-Widget Default Preset** | **PASS** | Updated `FALLBACK_DEFAULT_WIDGETS` and backend `DEFAULT_DASHBOARD_WIDGETS` (`CURRENT_DASHBOARD_GRID_VERSION = 4`) to exact 12 widgets across 6 full 12-column rows without gaps; adapted `Mt5HealthWidget` into compact 4-column strip without duplicate robot metric; cleaned raw paths from catalog descriptions; custom user presets preserved. |
| **5.1D. Asset Terminal Final Optimization (Asset Intelligence, Single Chart, AI, Dock, Derivatives)** | **PASS** | Removed duplicate Multi View and left Watchlist from Asset Terminal (preserving standalone `/multichart` and global Topbar Watchlist); built left `AssetIntelligencePanel` (`240px` default, 8 collapsible real-data blocks, asset-class aware, matching skeleton); layout defaults `240px` Intelligence / center single `KLineChartPro` / `280px` DOM / `188px` Bottom Dock with independent hide/resize, Chart Focus/Restore without chart remount, compact `MultiChart` handoff passing current symbol & timeframe, and safe migration of legacy `watchlist`/`multi` layouts preserving custom presets; consolidated `AI Прогноз` & `AI Обзор` into Topbar `AI Сводка`; removed repeated Derivatives title line. |
| **5.1E. ASSET-04 Deal Counter & Chart Marker Sync** | **PASS** | Separated total round-trip count (`filterRoundTripDeals` shared between top button and Bottom Dock tab, `Сделки (…)` while loading) from range-based chart marker loading; fixed `market_only` on timeframe switch, historical marker auto-fetch on `isOlderChunk`, and `account_id`/`magic_number` preservation on WSS `trade_event` & filter switch. Covered by regression tests (0 / 1 / many / multi-account / symbol switch / WSS / loading). |
| **5.1F. Documentation v1.4 & Reference Templates** | **PASS** | Updated `TERMINAL_DESIGN_SYSTEM.md`, `TERMINAL_MASTER_DEVELOPMENT_GUIDE.md`, `UI_COMPONENTS.md`, `TERMINAL_BUG_REGISTRY.md`, `DESIGN_MIGRATION_PROGRESS.md`, `AGENTS.md`, `frontend/AGENTS.md`, and `ReferenceTemplates.tsx` to rev 1.4. |
| **5.1G. Physical Tauri Desktop QA & Full DB `pytest`** | **BLOCKED (Env)** | Headless Linux VM cannot run physical macOS WKWebView / Windows WebView2 or full PostgreSQL/Redis DB `pytest`. |

---

## 1. Stage 5 Gate Status Summary (Historical Baseline `420e6d22`)

| Gate | Status | Evidence / Notes |
|---|---|---|
| **5A. Sidebar Overlap & Smooth Motion (`BUG-01`, §8)** | **PASS** | Fixed cyclic `--sidebar-width` in `TerminalShellLayout.tsx` and overrode `[data-slot="sidebar-gap"]` / `[data-slot="sidebar-container"]` transitions in `motion.css` (`200ms` `--motion-panel --ease-layout`). Playwright verified `216px ↔ 48px`, `0px` overlap, `0.2s` computed transition. |
| **5B. Navigation, Loading Races & Error Classification (`BUG-02`, `BUG-03`, `MAP-01`, `ERR-01`)** | **PASS** | Fixed `&& !silent` infinite-skeleton race in 5 pages (`analytics`, `treasury`, `treemap`, `journal`, `news`); hardened `config.py` `load_yaml_config()` for `treemap.yaml` (`sp500_top`); removed fake `fx_metals` fallback; added `classifyRuntimeError()` in `error-logger.ts`. |
| **5C. Unified Route-Aware Skeleton System (`SKEL-01`, `NAV-04`)** | **PASS** | Added `RouteSkeleton`, `resolveRouteSkeletonKind` (`route-skeleton-kind.ts`), `FixedTableSkeleton`, `DashboardSkeleton`, `AnalyticsSkeleton`, `AssetTerminalSkeleton`, `MultiChartSkeleton`, `InspectorSkeleton`, `FormSkeleton`, `MapSkeleton`, `TreemapSkeleton`. Asset Terminal & MultiChart never flash table skeletons. |
| **5D. Dashboard Preset, Single AI Summary, UI Unification & Asset Terminal (`DASH-01`, `AI-01`, `TAB-01`, `CAL-01`, `ASSET-01..03`)** | **PASS** | Curated default Dashboard preset; unified single global `AI Сводка` in Topbar; unified `PageTabs`; added `FixedLayout` + sticky headers + `25/50/100` pagination on Calendars; compact `IconButton` + Popover preset save in `WorkspaceToolbar`; `ChartCell` right-axis offset `52px`; `CompetingRisksPanel` legend/axis fix; RU pluralization & signed-zero helpers (`pluralize.ts`). |
| **5E. Financial Data Integrity (`FIN-01..08`)** | **PASS** | Empty external portfolios return `twr_pct: null` (`—`) while preserving real `-100%` loss; `FearGreedGaugeWidget` reads backend `label` (no fake `50 Neutral`); nullable `changePct` across market stream & widgets (no fake `+0.00%`); nullable CPU/RAM in `Mt5HealthWidget` (no fake `0.0%`); `ANT` provenance audited clean; separated Account WS / Market / News / MT5 Bridge statuses. |
| **5F. Stage 4 FPS Regression & Playwright Runtime QA (`PERF-01`)** | **PASS** | Migrated `.ht-tick-*` flashes to compositor-only `::after` `opacity` + `contain: layout paint style`. Chrome 158 CDP headless software FPS recovered from `10.6 FPS` → **`16.10–18.92 FPS`** (`quote_flash=on`) and **`54.07–60.46 FPS`** (`quote_flash=off`), `LayoutCount = 90–91`, zero `page_errors`, `0px` horizontal overflow across `1280×720..3440×1440`. |

---

## 2. Next Roadmap Stages (Out of Scope for Stage 5.1)
- **Stage 5H:** Balance Ledger
- **Stage 5I:** Exness MT5 Monitoring Only & Broker Gateway

## Stage 5.2 — Asset Terminal workspace polish (partial)
- Done: standalone `WorkspaceToolbar` removed from Asset Terminal; new `AssetWorkspaceBar` (40px: accounts + HUD left, panel toggles + Focus right); layout actions (MultiChart handoff with symbol+TF, presets select/save/delete, reset) moved into the Asset Header `⋮` Portal dropdown; MTF strip removed from the account row (equivalent data already in Asset Intelligence «Технический анализ»). `WorkspaceToolbar` kept for other pages.
- NOT done / BLOCKED: §12 Asset Intelligence live-WSS audit and tests, DATA_INTEGRATION/Master Guide architecture notes, runtime Light/Dark & resize checks, Chart Toolbar audit, Tauri checks.

### Stage 5.2 — completion update
Implemented in addition to the earlier partial entry: live architecture for Asset Intelligence (`asset-intelligence-live.ts`, 1 Hz throttle, tick→forming-candle fold, STALE/LIVE badge, 60 s visible-only MTF refresh, context resets incl. previously missed `latestBars` reset on symbol change), delete-button guard via `builtIn`, tests `stage5_2-*.test.ts` (workspace persistence/Focus/Default protection, live updates, bar). Browser runtime audit (Light/Dark, resize, Chart Toolbar overflow) NOT performed by owner request (no local runs): BLOCKED. Tauri: BLOCKED.

## Stage 5.3 — 2026-12-09
Base `9e117b8`. Source changes cover control sizing, workspace dirty state, canonical chart-to-intelligence bars, UTC-day metrics and independent source status. Contracts and known MTF limitations are in DATA_INTEGRATION.md. Browser/Tauri live-feed, all-route computed styles, display scale and restart acceptance are **BLOCKED** pending the owner checklist in TESTING_STANDARD.md. No deployment or trading write paths changed.

Validation: 34 targeted tests passed; full frontend regression 127/127 with zero skipped. `npm run lint:safety`, `npm run typecheck`, Node unit/governance tests and `npm run build:vite` all exited 0. Source inventory examined 332 TSX files and 1,629 control-like JSX elements for explicit legacy heights. This covers literal size classes, not runtime computed styles or indirect component composition.

## Stage 6 balance ledger

Stage 6 is awaiting integration and runtime acceptance. [Contract and rollout gates](./BALANCE_LEDGER.md)
