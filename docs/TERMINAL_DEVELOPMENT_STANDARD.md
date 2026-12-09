# Huseynovlar Terminal — Development Standard

Step-by-step engineering standard for adding or extending screens, widgets, CRUD flows, and data integrations in `Huseynovlar/huseynovlar-terminal` under **Institutional Terminal UI v1.0 (rev 1.3)**.

---

## 1. Choosing the Right Layout Archetype (MD §10)

Every authenticated page renders inside `TerminalShellLayout` (`Sidebar 216/48px` + `Topbar 44px`) and MUST declare one of the 4 normative layouts from `@/design-system` (or via `TerminalPageShell` / `SettingsPageShell` / `TerminalWorkspaceShell`):

| Layout | When to Use | Scroll Owner | Reference Template |
|---|---|---|---|
| `FixedLayout` | Dense operational tables/registries (Accounts, Robots, Containers, Journal, Console) where header, filters, and column headers stay pinned | Inner `DataTable` / `ScrollArea` only | `FixedReferenceTemplate` |
| `AnalyticsLayout` | Multi-block analytical screens (Risk Lab, Dividends, Seasonality, Settings) with `MetricGrid`, charts, and summary tables | Single vertical `ScrollArea` below fixed `PageHeader` & `PageTabs` | `AnalyticsReferenceTemplate` |
| `MultiPaneLayout` | Interactive multi-panel workspaces (Asset Terminal, Multi-Chart, BMAP) with resizable panes, Focus Mode, and Named Presets | Independent `ScrollArea` per pane | `MultiPaneReferenceTemplate` |
| `DashboardLayout` | Main overview dashboard ONLY (sole place where standalone KPI widget cards are permitted) | Widget grid `ScrollArea` | `DashboardReferenceTemplate` |

**Hard Layout & Loading Rules:**
- Zero document/body scroll (`overflow: hidden` on shell; explicit `min-h-0 min-w-0` on every flex/grid ancestor).
- Zero `h-[calc(100vh-X)]` or `h-[calc(100dvh-X)]` height hacks.
- Zero non-functional empty bottom strips; render `StatusBar` (`26px`) only with real telemetry.
- Primary page tabs MUST use `PageTabs` inside `PageHeader`/`TerminalPageShell` `toolbar`; tab-specific filters/controls MUST be scoped to their relevant tab.
- `AI Сводка` belongs ONLY in the global Topbar (`TerminalShellLayout`); do NOT set `showAiButton={true}` on `PageHeader` / `TerminalPageShell`.
- Route-level and in-page loading MUST use geometry-matching skeletons (`RouteSkeleton`, `FixedTableSkeleton`, `DashboardSkeleton`, `AnalyticsSkeleton`, `AssetTerminalSkeleton`, `MultiChartSkeleton`, `MapSkeleton`, `InspectorSkeleton`, `FormSkeleton`). Never gate `setLoading(false)` behind `&& !silent` when latest request ID resolves.

---

## 2. Choosing the Right CRUD Pattern (MD §13)

| Complexity | Component (`@/design-system`) | Rules |
|---|---|---|
| Simple Create / Edit (1–8 fields) | `RecordModal` (`sm` 360 / `md` 480 / `lg` 640 / `xl` 800) | 44px header, 56px footer, 16px padding, 6px radius, max 85vh, body-only scroll, Cancel before Primary/Destructive, `isDirty` unsaved guard |
| Quick Details / Read + Inline Actions | `RecordInspector` (360px default, min 280px, max 50vw) | Right-docked with `Splitter` resize, sticky header, independent `ScrollArea` |
| Complex Multi-Section Configuration | `RecordEditor` | Sticky header with unsaved badge + explicit Cancel / Save actions |

Always use `FormField`, `TerminalInput`, `TerminalNumberInput`, `TerminalSearchInput`, `TerminalCheckbox`, `TerminalSwitch`, and `TerminalButton` (`40/36/32/24px`). Inside table rows, action buttons MUST be `size="xs"` (`24px`).

---

## 3. Routing, Co-location & Sidebar Registration

1. **Primary Terminal Routes:** Place under `frontend/src/routes/(main)/_terminal/<name>.tsx` (or delegate to co-located feature screens under `frontend/src/routes/(main)/dashboard/<feature>/`).
2. **Co-located Code:** Keep screen-specific subcomponents in `-components/` (ignored by TanStack Router generator). Never edit `frontend/src/routeTree.gen.ts` manually — run `npm run generate-routes`.
3. **Sidebar Registration:** Add navigation entries to `frontend/src/navigation/sidebar/sidebar-items.ts` using i18n keys (`ru` / `en` / `az`).
4. **Permissions & RBAC:** Respect existing `ADMIN` / `OPERATOR` / `VIEWER` role guards from backend & `TerminalShellLayout`. Never expose admin-only mutations to read-only roles.

---

## 4. State, Persistence & Cross-Window Sync

- **Global Terminal State:** `frontend/src/framework/terminal-store.ts` (user profile, live portfolio, privacy mode, sound, language, timezone, lock screen, WS telemetry).
- **Appearance Preferences:** `frontend/src/stores/preferences/preferences-store.ts` (theme `light|dark|system`, table density `standard|compact`, UI scale `90..150%`, motion mode `standard|fast|reduced|off`, quote flash). Applies immediately and syncs across Tauri windows and server `/profile/preferences`.
- **Workspace Layouts:** `useWorkspaceLayout({ userId, pageKey, windowId }, defaultPanels, defaultMode)` from `@/design-system`. Versioned per user/page/window; Focus Mode is transient (`Esc` restores exact layout without mutating saved presets or unmounting charts).

---

## 5. Financial Formatting, Data Provenance & Freshness (MD §16, §18)

1. Use `@/design-system` formatters (`formatFinancialCurrency`, `formatSignedPnL`, `formatPrice`, `formatPercent`, `formatLots`, `formatVolume`, `formatLatency`) and `<FinancialNumber>` / `<PriceDisplay>` / `<PnLDisplay>`.
2. Missing values MUST render as `MISSING_VALUE` (`"—"`), NEVER `0.00`.
3. Every live metric or chart MUST verify real freshness with `isLiveDataFresh` / `resolveLiveFreshnessState` (`connected && fresh timestamp <= maxAgeMs`) and display honest `DataSourceStatus` (`LIVE`, `DELAYED`, `SNAPSHOT`, `STALE`, `MARKET_CLOSED`, `UNAVAILABLE`, etc.).
4. Preserve all risk warnings inline (never hide critical risk/data-staleness warnings inside tooltips).

---

## 6. i18n & UI Copy Standard

- Add all user-facing strings to `frontend/src/framework/i18n/ru.ts`, `en.ts`, and `az.ts` (key parity is enforced by `m4-core.test.ts`).
- Follow [`docs/UI_COPY_STANDARD.md`](./UI_COPY_STANDARD.md): single-line `PageHeader` titles without decorative subtitles, zero SaaS/AI marketing clichés, zero `/ws/...` or `/api/...` paths in UI titles.

---

## 7. Review Gates & Definition of Done

Before committing any new page or feature:

1. `npm run lint:safety` passes (0 errors).
2. `npm run typecheck` passes (0 errors).
3. All unit & governance tests pass (`node --experimental-strip-types --test src/__tests__/*.test.ts` — enforces zero legacy CSS vars, zero unjustified `h-7` controls, zero hardcoded `duration-*` / `transition-all` / permanent `will-change` / forced `offsetWidth` reflows, Motion System §31 compliance, LIVE freshness, and Market Data Engine v2 invariants).
4. `npm run build:vite` succeeds cleanly.
5. Charts, maps, and virtualized tables MUST coalesce resize/scroll updates via `observeResizeRaf` / `requestAnimationFrame` with clean unmount cancellation (zero idle rAF spin-loops, zero artificial 60 FPS cap).
6. Verified in Light & Dark themes, RU & EN locales, Standard & Compact table density, Standard/Fast/Reduced/Off motion modes, and keyboard navigation (`Tab`, `Esc`, focus ring).
7. Updated [`docs/PAGE_REGISTRY.md`](./PAGE_REGISTRY.md), [`docs/UI_COMPONENTS.md`](./UI_COMPONENTS.md), [`docs/MOTION_SYSTEM.md`](./MOTION_SYSTEM.md), and [`docs/TERMINAL_MASTER_DEVELOPMENT_GUIDE.md`](./TERMINAL_MASTER_DEVELOPMENT_GUIDE.md) if routes, components, or contracts changed.

Choose control size by action and container. Use the same `SegmentedControl size="sm"` in all regular filter bars. The order of tables on a page does not affect sizing. See TERMINAL_DESIGN_SYSTEM.md, “Control placement”.
