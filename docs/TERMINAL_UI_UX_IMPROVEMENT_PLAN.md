# TERMINAL_UI_UX_IMPROVEMENT_PLAN.md — Stage 5 Systemic UI/UX Plan & Closure

- **Status:** Completed (Stage 5A–5G)
- **Baseline SHA:** `525f6c9e7cf9d392d8d65909f875eb699383b44f`
- **Scope:** Stabilization, navigation & layout unification, Skeleton System, Dashboard default curation, Asset Terminal & MultiChart toolbar ergonomics, Financial Data Integrity, and Motion/Performance remediation.

---

## 1. Systemic Solutions (Adopted as Permanent Terminal Standards)

1. **Shell & Sidebar Geometry (`TerminalShellLayout.tsx`, `motion.css`):**
   - Sidebar width tokens are explicit (`--sidebar-width: 216px`, `--sidebar-width-icon: 48px`) — never cyclic CSS variables.
   - Sidebar expand/collapse transitions override untouched `src/components/ui/sidebar.tsx` via `[data-slot="sidebar-gap"]` and `[data-slot="sidebar-container"]` using `var(--motion-panel) var(--ease-layout)` (`200ms` Standard, `100ms` Fast, `0ms` Off).
   - `[data-slot="sidebar-inset"]` enforces `min-width: 0` so tables, charts, and toolbars never push layout horizontally.
2. **Route-Aware Skeleton System (`RouteSkeleton.tsx`, `route-skeleton-kind.ts`, `TerminalSkeleton.tsx`):**
   - Single global `<Suspense fallback={<RouteSkeleton pathname={routeLoc.pathname} />}>` replaces generic `KpiGridSkeleton + TableSkeleton`.
   - Eight route-matching archetypes: `DashboardSkeleton`, `AssetTerminalSkeleton`, `MultiChartSkeleton`, `FixedTableSkeleton`, `AnalyticsSkeleton`, `MapSkeleton`, `TreemapSkeleton`, `FormSkeleton` (+ `InspectorSkeleton`).
   - Asset Terminal and MultiChart are prohibited from flashing generic table skeletons.
3. **Single Global AI Summary (`TerminalShellLayout.tsx`, `PageHeader.tsx`, `TerminalPageShell.tsx`):**
   - `AI Сводка` lives exclusively in the global Topbar and reads `getActiveAiPageContext()` (current route, URL search filters, symbol, `entityLabel`).
   - `PageHeader` and `TerminalPageShell` default `showAiButton = false` to eliminate duplicate page-level AI buttons.
   - Standalone analytical AI actions inside pages (e.g., `Разобрать риск портфеля` on Analytics) remain intact.
4. **Canonical Primary Page Tabs & Fixed-Table Scroll (`PageTabs`, `FixedLayout`, `ScrollArea`):**
   - Primary route tabs across Portfolio, Analytics, Dividends, Treasury, Calendars, and Robots use canonical `PageTabs` inside `TerminalPageShell` `toolbar`.
   - High-density tabular routes (`Markets Directory`, `Calendars`, `News`, `Journal`, `Accounts`, `Robots`, `Treasury`, `Dividends`) keep headers, tabs, filters, sticky `thead`, and pagination (`25 / 50 / 100`) fixed while only table rows scroll inside `ScrollArea`.
   - Irrelevant tab-specific controls (e.g., MT5-only filters on Portfolio `Внешние`/`Крипто`, `EnvModeSwitcher` on public Dividends screener and Treasury on-chain tabs) are strictly scoped to their relevant tabs.
5. **Professional Default Dashboard (`DashboardWidgetBuilder.tsx`, `backend/app/modules/analytics/router.py`):**
   - Focused 5-row default preset (`kpi_strip`, `equity_curve`, `accounts_pulse`, `robots_pulse`, `open_risk_guard`, `sessions_timeline`, `market_treemap`, single `macro_events`, `breaking_news`, `mt5_health`).
   - Removes duplicate macro widgets (`high_impact_timer` removed from default, retained in catalog) and empty grid voids.
   - Existing saved user layouts are never overwritten.
6. **Asset Terminal & MultiChart Ergonomics (`LayoutTemplates.tsx`, `AssetTerminalView.tsx`, `ChartCell.tsx`, `CompetingRisksPanel.tsx`):**
   - Compact `IconButton` panel toggles (`PanelLeft`, `PanelRight`, `PanelBottom`) and anchored Popover for saving layout presets (never stretches toolbar).
   - Bottom Dock default height tuned to `188px` (`min 140px`, `max 420px`).
   - `ChartCell` reserves `52px` right-axis offset (`setOffsetRightDistance(52)`) to prevent X-axis label clipping.
   - `CompetingRisksPanel` fixes ECharts legend/axis label overlap and signed-zero `-0.000R`.
7. **Financial Data Integrity & Honest Provenance:**
   - Empty external portfolios return `twr_pct: null` (`—`), while portfolios with closed positions, cashflows, realized PnL, or cash balances compute true TWR (preserving real `-100%` capital loss).
   - `FearGreedGaugeWidget` reads backend `label` (with accurate 0–100 band classification fallback) and shows `UNAVAILABLE` / `—` on error instead of fabricated `50 Neutral`.
   - `useMarketListStream` uses nullable `changePct: number | null` (no fabricated `+0.00%`).
   - `Mt5HealthWidget` renders `—` when container CPU/RAM telemetry is absent (no fabricated `0.0%`).
   - `Heatmap` removes fabricated `fx_metals` fallback and resolves `config/treemap.yaml` across deployment paths.
   - Russian pluralization (`pluralizeRu`) and signed-zero normalization (`normalizeSignedZero`) eliminate grammar defects (`1 сделок`, `42 бумаг`) and `-0.00R`.
8. **Compositor-Friendly Quote Flashes (`motion.css`):**
   - `LivePriceCell` tick flashes animate `opacity` on `::after` pseudo-element with `contain: layout paint style` instead of main-thread `background-color` repaints.

---

## 2. Explicit Scope Boundaries (Deferred to Future Stages)

The following roadmap features were intentionally **NOT** implemented in Stage 5 and remain reserved for subsequent stages after stabilization:
- Balance Ledger (Stage 5H)
- Exness MT5 Monitoring Only (Stage 5I)
- Broker Gateway / new broker adapters
- New analytical pages, matrices, or data sources
- Any manual BUY/SELL order execution paths (`MD §0.2`, `MD §20 = NOT APPLICABLE`)
