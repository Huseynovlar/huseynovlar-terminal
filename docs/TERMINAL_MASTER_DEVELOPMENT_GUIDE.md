# Huseynovlar Institutional Terminal — Master Development Guide

> **Document Version:** 1.3 (Stage 5.1 Final UI Consistency & ASSET-04 Complete — Institutional Terminal UI v1.0, rev 1.4)  
> **Date:** 2026-12-09  
> **Repository:** `Huseynovlar/huseynovlar-terminal` (`main` branch)  
> **Stage 5.1 Baseline:** `420e6d22` + Stage 5.1 UI Consistency v1.4, Dashboard 12-Widget Preset, Multi View & ASSET-04 commits  
> **Self-Contained Usage:** This document is designed to work both inside the repository AND as a standalone attachment in future AI/engineering chats.

---

## 1. Mission, Scope & Hard Prohibitions

**Monitoring & Analytics First (MD §0.2):**
Huseynovlar Terminal is a private, self-hosted institutional desktop & web terminal (`https://terminal.huseynovlar.org`, NetBird VPN only) for **monitoring, analyzing, and supervising automated trading** across MT5 containers, Exness accounts, multi-asset markets, macro/options/on-chain intelligence, and risk telemetry.

### Non-Negotiable Prohibitions
1. **NO Manual Order Execution:** NEVER add manual BUY/SELL order forms, execution endpoints, trading hotkeys, drag-to-trade, or new trading write paths (`MD §20 = NOT APPLICABLE`). Preserve only existing authorized operational controls (e.g., 2FA `KillSwitchModal`, MT5 Docker container lifecycle, accounts/robots/treasury CRUD).
2. **NO Unauthorized Backend / Financial / Protocol Changes:** Do not alter robot algorithms, MT5 Bridge (`mql5/`), `ep_ipc`, financial math (`USC ÷ 100 → USD`), WSS protocols, PostgreSQL/Redis schemas, RBAC, or auth/session flows during UI work.
3. **NO Fake Zeros, Fake Fallbacks, or Fake `LIVE` Badges:**
   - Missing financial values MUST render `MISSING_VALUE` (`"—"`), NEVER `0.00`, `+0.00%`, `0.0%` CPU/RAM, `-0.00R`, or fabricated `50 Neutral` / `fx_metals` fallbacks; loading deal counters MUST render `Сделки (…)` instead of synthetic `0`.
   - Empty portfolios with no positions, cashflows, realized PnL, or cash balance MUST return `twr_pct: null` (`—`), while true capital loss preserves `-100.00%`.
   - `LIVE` MUST verify BOTH active transport AND fresh data timestamp (`isLiveDataFresh` / `resolveLiveFreshnessState`), NEVER `livePrice !== null` or open-WS alone.
4. **NO AI-Template / Consumer SaaS UI:** Zero decorative page subtitles, zero marketing clichés, zero glassmorphism (`backdrop-blur`), zero gradients/glow, zero oversized cards, zero `animate-pulse`, zero `transition-all`, zero button scale-on-hover/press, zero financial number count-up.
5. **NO Legacy CSS Aliases, Detached Tab Containers, Nested Tab Borders, or 28px (`h-7`) Controls:** Always use v1.4 normative tokens (`--bg-workspace`, `--bg-surface`, `--bg-toolbar`, `--border-default`, `--text-primary`, `--text-secondary`, `--color-primary`, `--color-profit`, `--color-loss`, `--color-warning`, `--page-tabs-height: 40px`, `--table-footer-height: 36px`, `--motion-*`, `--ease-*`) and the `40/36/32/24px` control scale. Primary tabs (`PageTabs` / `SegmentedTabs`) MUST live inside the unified white `PageHeader` `toolbar={...}` row (single outer header border, thin `1px --border-subtle` horizontal divider, **zero gap, zero border/frame/shadow on the tab container or inactive buttons**, solid blue active tab with white text, keyboard `focus-visible` preserved, **Inter 11px/500 primary tabs, 10px/500 compact panel tabs, 600 active**). Tabular pages/tabs MUST use `FixedLayout` (`data-layout-kind="fixed"`) with `min-h-0 flex-1` through `TerminalDataPanel` and `DataTable` so `PageHeader`, tabs, filters, sticky `thead`, and white `36px` pagination (`--bg-surface`) remain stationary while ONLY table rows scroll.
6. **NO Modifications to `frontend/src/components/ui/` or `frontend/src/components/calendar/`:** Keep shadcn `base-nova` wrappers intact; customize at call sites or build on `@/design-system` (and `motion.css` overrides for `[data-slot="sidebar-*"]`).
7. **NO Empty Bottom Strips, Cyclic Sidebar Tokens, or Generic Route Skeletons:** Never use `h-[calc(100vh-X)]` hacks, cyclic `--sidebar-width: var(--sidebar-width, ...)`, or flash `TableSkeleton` before Asset Terminal / MultiChart.
8. **Single Global AI Entrypoint (v1.4 §1.4):** `AI Сводка` lives exclusively in the global Topbar (`TerminalShellLayout` → `TopbarAiEntrypoint`) reading `getActiveAiPageContext()` and optional `aiContextActions` (`AI Прогноз`, `AI Обзор` on Asset Terminal); `PageHeader` / `TerminalPageShell` default `showAiButton = false`, zero standalone AI buttons in page headers.

---

## 2. System Architecture & Repository Map

```text
Huseynovlar/huseynovlar-terminal/
├── frontend/                   # TanStack Start + React 19 + TypeScript 6 + Vite 8 + Nitro SSR + Tailwind v4
│   ├── public/fonts/inter/     # Local Inter variable font (Cyrillic/Latin, SIL OFL 1.1)
│   └── src/
│       ├── styles/             # tokens.css (SSOT v1.3), motion.css (§31 + Sidebar + ::after tick flash), styles.css, presets/terminal-pro.css
│       ├── design-system/      # Canonical UI library (@/design-system) + examples/ReferenceTemplates.tsx
│       ├── components/         # core/ (DataTable, PageHeader, RouteSkeleton, TerminalSkeleton, DropSelect), terminal/ (AssetTerminalView, AssetIntelligencePanel, KLineChartPro, MicrostructurePanel), m5/, pro/, ui/
│       ├── framework/          # TerminalShellLayout, api-client (WS-RPC + HTTP), use-live-socket (LiveEventBus), terminal-store, i18n (ru/en/az)
│       ├── stores/             # preferences/ (Theme, Density, Scale 90-150%, Motion, Quote Flash), market-quotes-store
│       ├── services/           # tauriBridge.ts, desktopTransportCoordinator.ts
│       ├── routes/             # 129 .tsx files ((main)/_terminal/*, (main)/dashboard/*, auth, pip, popover, download)
│       └── __tests__/          # 15 automated Node test suites (90 tests)
├── apps/desktop/               # Tauri v2 Desktop App (Rust: lib.rs, menu.rs, biometric.rs, secure_store.rs, keep_awake.rs, vpn_check.rs)
├── backend/                    # FastAPI (Python 3.12, SQLAlchemy 2 Async, PostgreSQL 16, Redis 7, 25 modules in app/modules/)
├── worker/                     # Async collector (RSS, ForexFactory, Yahoo Treemap, Alerts -> Redis Pub/Sub terminal:live)
├── mql5/                       # ExnessPanelBridge.mq5 + ExnessPanelHook.mqh (Zero-Latency Dual-EA)
├── config/                     # YAML seed catalogs (assets, alerts, treemap, news_sources, providers)
└── deploy/                     # Hardened Docker Compose (panel_internal, panel_egress, exness_mt5_ingest, panel_docker_proxy)
```

---

## 3. Design System v1.0 (rev 1.3) — Single Source of Visual Truth

### 3.1 Color Palette (`frontend/src/styles/tokens.css`)
| Role | Token | Light Theme | Dark Theme |
|---|---|---|---|
| Workspace background | `--bg-workspace` | `#E9EEF5` | `#10151D` |
| Panel / Card surface | `--bg-surface` | `#FFFFFF` | `#171E28` |
| Toolbar / Sidebar / Header | `--bg-toolbar` | `#F1F4F8` | `#202936` |
| Control track | `--bg-control` | `#DDE5EF` | `#111821` |
| Default border | `--border-default` | `#C9D4E2` | `#303C4C` |
| Subtle divider | `--border-subtle` | `#E2E8F0` | `#26313F` |
| Active border | `--border-active` | `#A8B7CA` | `#47586E` |
| Primary text | `--text-primary` | `#172033` | `#E2E8F0` |
| Secondary text | `--text-secondary` | `#53627A` | `#9BAABC` |
| Primary action | `--color-primary` | `#2563EB` | `#2563EB` |
| Profit / Up | `--color-profit` | `#00875F` | `#35C49A` |
| Loss / Down | `--color-loss` | `#DC264C` | `#F0677E` |
| Warning / Stale | `--color-warning` | `#A65D08` | `#E5B35B` |

### 3.2 Geometry, Controls & Tables (v1.3)
- **Control & Input Heights:** `lg = 40px` (`--control-lg`), `md = 36px` (`--control-md`), `sm = 32px` (`--control-sm`), `xs = 24px` (`--control-xs`, mandatory inside table rows).
- **Shell & Layout:** Topbar `44px`, PageHeader `44px`, PageToolbar `40px`, Sidebar `216px` expanded / `48px` collapsed (row `32px`, explicit `--sidebar-width: 216px` + `200ms` `--motion-panel` `--ease-layout` transition), PanelHeader `32px`, StatusBar `26px` (optional, functional only), Scrollbar `6px`, Panel gap `8px`, Inspector default `360px` (min `280px`).
- **Radii:** Control/Panel/Menu `4px`, Modal/Profile Popover `6px`, Docked internal panes `0px`.
- **Tables (MD §7, v1.4):** Standard row `30px` (`--table-row-height`), Compact row `24px` (`--table-row-compact`), controlled globally via `[data-table-density="compact"]` (`--active-table-row-height`). Specialized DOM `22px`, Tick Tape `24px`. **Natural bounded height rule:** `DataTable` and `TerminalDataPanel` use `max-h-full min-h-0 flex-initial` (NEVER unconditional `flex-1`) so short tables (0–5 rows) hug their rows with pagination directly below and `--bg-workspace` visible underneath, while overflowing tables (25–100+ rows) cap at available `FixedLayout` height and scroll ONLY rows with sticky `thead`. Multiple tables stack sequentially with `8px` (`--panel-gap`).
- **WorkspaceToolbar & Chart Toolbar (v1.4):** `WorkspaceToolbar` sits on white `--bg-surface` with borderless `IconButton` panel toggles (transparent inactive, `--bg-selected` light-blue active). All Chart Toolbars (`KLineChartPro` and MultiChart `ChartCell`) use white `--bg-surface`, `32px` bar height, `24px` (`--control-xs`) controls, **Inter `11px` / compact `10px`** (never `font-mono` for button labels), solid blue active timeframe with white text, borderless secondary controls (`Индикаторы (N)`, `HUD`, `Все счета`, short account name + full Tooltip), preserving semantic colors for EA Zones, Deals, Trends, and Connection Statuses.
- **Typography:** Local `Inter` with `.financial-number` (`tabular-nums lining-nums`); `IBM Plex Mono` for technical logs/code only.

---

## 4. Canonical Component Library (`import { ... } from "@/design-system"`)

### Primitives
- `TerminalButton` (`variant`: `primary|secondary|ghost|destructive|trading-buy|trading-sell`, `size`: `lg|md|sm|xs`, `loading`, `leftIcon`, `rightIcon`)
- `IconButton` (`label` required, `icon`, `size`, `variant`, `active`, `loading`)
- `TerminalInput`, `TerminalNumberInput` (`suffix`), `TerminalSearchInput` (`value`, `onChange`), `TerminalCheckbox`, `TerminalSwitch`, `FormField` (`label`, `htmlFor`, `error`, `hint`)
- `PageTabs` (Variant A, `items: TabOption[]` with `{ id, label }`, canonical primary page tabs in 40px `PageToolbar`)
- `SegmentedControl` (Variant B, `size`: `sm` 32px / `xs` 24px — secondary/inline toggles only)
- `Panel` (`docked`, `padded`, `scrollable`), `PanelHeader` (`title`, `icon`, `meta`, `actions`, `focused`, `onToggleFocus`, `onClose`), `PanelFooter`, `ScrollArea` (`axis`)
- `StatusIndicator`, `DataSourceStatus` (11 MD §16 states), `isLiveDataFresh`, `resolveLiveFreshnessState`, `EmptyState`, `ErrorState`, `StaleState` (`updatedAt`, `onRefresh`), `LoadingState`
- **Skeleton System (Stage 5):** `RouteSkeleton`, `resolveRouteSkeletonKind`, `DashboardSkeleton`, `AssetTerminalSkeleton`, `MultiChartSkeleton`, `FixedTableSkeleton`, `AnalyticsSkeleton`, `MapSkeleton`, `TreemapSkeleton`, `InspectorSkeleton`, `FormSkeleton`, `TableSkeleton`, `ChartSkeleton`, `KpiGridSkeleton`, `TerminalSkeleton`

### Financial & Data Components
- Formatters: `formatFinancialCurrency`, `formatSignedPnL`, `formatPrice`, `formatPercent`, `formatLots`, `formatVolume`, `formatLatency`, `formatTerminalDate`, `formatTerminalTime`, `MISSING_VALUE` (`"—"`)
- Pluralization & Zero Safety (`@/lib/pluralize`): `pluralizeRu`, `formatRuCount`, `formatTradesCountRu`, `formatSecuritiesCountRu`, `normalizeSignedZero`
- Display: `FinancialNumber`, `PriceDisplay` (`value`, `precision`, `flash`), `PnLDisplay` (`value`, `currency`)
- KPIs: `MetricGrid` (Variant B — standard analytical KPI strip), `MetricStrip` (Variant C — compact Topbar/toolbar strip)
- Table & Core (re-exported): `DataTable` (virtualized 10k+ rows, 30/24px density, 32px toolbar), `PageHeader`, `SegmentedTabs`, `DropSelect`, `ConfirmDialog`, `ContextMenu`, `FreshnessBadge`, `LastUpdatedMeta`, `LivePriceCell`
- Chart Adapters: `getChartPalette`, `getEChartsBaseTheme`, `getKLineChartThemeStyles`, `getResolvedThemeMode`

### Layout Engine, Workspace Manager & CRUD Patterns
- Layouts: `FixedLayout`, `AnalyticsLayout`, `MultiPaneLayout`, `DashboardLayout`, `StatusBar`
- Workspace: `Splitter`, `WorkspaceToolbar` (compact `IconButton` panel toggles + anchored Popover preset save), `useWorkspaceLayout(scope, defaultPanels, defaultMode)` (scoped by `userId`, `pageKey`, `windowId`; transient Focus Mode with `Esc` restore; never unmounts `KLineChartPro` charts; zero auto-added panels on ultrawide)
- CRUD: `RecordModal` (`sm|md|lg|xl`, `isDirty` unsaved guard), `RecordInspector` (docked right, resizable), `RecordEditor`, `useUnsavedChangesGuard`

### Verified Compilable Reference Examples
All 8 canonical patterns are implemented and TypeScript-verified in **`frontend/src/design-system/examples/ReferenceTemplates.tsx`**:
1. `FixedReferenceTemplate`
2. `AnalyticsReferenceTemplate`
3. `MultiPaneReferenceTemplate`
4. `DashboardReferenceTemplate`
5. `CrudReferenceTemplate`
6. `ChartReferenceTemplate`
7. `SettingsReferenceTemplate`
8. `MonitoringReferenceTemplate`

---

## 5. API, WebSocket, State & Tauri Multi-Window Rules

- **HTTP / WS-RPC (`frontend/src/framework/api-client.ts`):** `apiRequest<T>(path, init)` multiplexes over WS-RPC when live with HTTP fallback and single-flight `401 -> POST /api/v1/auth/refresh -> retry`.
- **WebSocket (`frontend/src/framework/use-live-socket.ts`):** `WS /api/v1/ws/live` backed by Redis Pub/Sub `terminal:live`. `LiveEventBus` coalesces high-frequency `tick`/`orderbook`/`bar_update` at 60fps via `rAF` while keeping `trade_event`/`kill_switch.ack`/`account_update`/`ea_telemetry_update`/`positions_update` 100% lossless ordered FIFO (`MAX_LOSSLESS_QUEUE = 2000`).
- **Tauri v2 Multi-Window (`apps/desktop/src/lib.rs`, `desktopTransportCoordinator.ts`):** Shared `DesktopSessionState`, unified 0ms `Lock/Unlock`, single transport owner (zero duplicate WSS connections or duplicate chimes across windows), independent workspace layouts per `windowId`.
- **RBAC Roles:** `ADMIN` / `OPERATOR` / `VIEWER`. Never expose mutating controls to unauthorized roles.

---

## 6. Motion System (MD §31) & Performance Standard

- **Tokens (`tokens.css` & `motion.css`):** `--motion-instant` (0ms), `--motion-micro` (80ms), `--motion-fast` (120ms), `--motion-standard` (160ms), `--motion-panel` (200ms), `--motion-workspace` (240ms), `--motion-price-flash` (300ms); `--ease-standard`, `--ease-enter`, `--ease-exit`, `--ease-layout`. Zero hardcoded Tailwind `duration-*` or `transition-all` in feature code.
- **Modes (`@/lib/motion` & `PreferencesStoreProvider`):** `standard`, `fast` (`0.5x`), `reduced` (`0px` travel, `1x` scale, flashes/pulses off), `off` (`0ms`). Root `matchMedia("(prefers-reduced-motion: reduce)")` overrides `standard`/`fast` to `reduced` live across all windows; `quote_flash` (`data-quote-flash="off"`) is independently toggleable via `isQuoteFlashEnabled()`.
- **Critical 0ms Paths:** Live MT5 ticks/candles/DOM, Lock Screen unlock, critical errors, splitter & chart drag (no artificial 60 FPS cap — native 60/120/144+ Hz refresh).
- **Mandatory Performance Primitives:**
  - **Zero-Reflow Price Flash:** `LivePriceCell` & `PriceDisplay` alternate twin CSS keyframes (`.ht-tick-up`/`.ht-tick-up-alt`, `.ht-tick-down`/`.ht-tick-down-alt`) with `contain: style` — zero `offsetWidth` forced reflows, zero extra React state re-renders.
  - **rAF-Coalesced Resize:** All charts (`KLineChartPro`, `ChartCell`, `InteractiveChartCanvas`, ECharts) and maps (`MapLibre`) MUST use `observeResizeRaf(el, cb)` from `@/design-system` (skips hidden tabs, cancels pending rAF on unmount).
  - **On-Demand Canvas & Virtualized Tables:** Zero always-on idle rAF spin-loops (`MicrostructurePanel`, `BmapChunk8Overlay`); `DataTable` scroll & column drag-resize and `Splitter` drag coalesce via `requestAnimationFrame` and defer `localStorage` writes to `mouseup`/`pointerup`.
- **Verification & Hardware Boundary:** Code, 17 unit/governance suites (77/77 tests), and Headless Chromium CDP before/after profiling are verified in [`docs/MOTION_SYSTEM.md`](./MOTION_SYSTEM.md); physical macOS WKWebView / Windows WebView2 hardware frame-interval traces (60/120/144 Hz) are tracked for independent Runtime QA.

---

## 7. Verification Commands & Definition of Done

Run inside `frontend/` before every commit:
```bash
npm run lint:safety
npm run typecheck
node --experimental-strip-types --test src/__tests__/*.test.ts
npm run build:vite
```

### Checklist for Any New Page or Feature
- [ ] Uses one of the 4 normative layouts (`FixedLayout`, `AnalyticsLayout`, `MultiPaneLayout`, `DashboardLayout`) with explicit `scroll-owner` and zero `100d?vh-X` hacks.
- [ ] Imports UI/financial/CRUD primitives from `@/design-system`; zero legacy CSS vars; zero `h-7` interactive controls; table row buttons are `size="xs"` (24px).
- [ ] Follows `UI_COPY_STANDARD.md` (single-line `PageHeader`, zero SaaS fluff, RU/EN/AZ keys in `i18n/`).
- [ ] Missing data renders `—` (`MISSING_VALUE`); `LIVE` uses `isLiveDataFresh` / `resolveLiveFreshnessState`.
- [ ] Respects Motion System (§31): normative `--motion-*`/`--ease-*` tokens only, zero hardcoded `duration-*`, zero permanent `will-change`, zero forced `offsetWidth` reflows, `observeResizeRaf` on charts/maps, and Light/Dark/System themes.
- [ ] Updates `docs/PAGE_REGISTRY.md`, `docs/UI_COMPONENTS.md`, `docs/DATA_INTEGRATION.md`, `docs/MOTION_SYSTEM.md`, and this guide in the same commit set.

---

## 8. Companion Documentation Map (`docs/`)

- [`TERMINAL_DESIGN_SYSTEM.md`](./TERMINAL_DESIGN_SYSTEM.md) — Full normative UI/UX spec v1.0 (rev 1.3)
- [`TERMINAL_DEVELOPMENT_STANDARD.md`](./TERMINAL_DEVELOPMENT_STANDARD.md) — Step-by-step development workflow
- [`ARCHITECTURE.md`](./ARCHITECTURE.md) — Full-stack & Tauri v2 system architecture
- [`UI_COMPONENTS.md`](./UI_COMPONENTS.md) — Real component catalog & props
- [`UI_COPY_STANDARD.md`](./UI_COPY_STANDARD.md) — RU/EN UI copy rules
- [`PAGE_REGISTRY.md`](./PAGE_REGISTRY.md) — Complete route/tab/window registry
- [`DATA_INTEGRATION.md`](./DATA_INTEGRATION.md) — Real REST/WSS/MT5 contracts
- [`MOTION_SYSTEM.md`](./MOTION_SYSTEM.md) — Finalized Motion System (§31), inventory, Chromium CDP before/after profiling & QA methodology
- [`TESTING_STANDARD.md`](./TESTING_STANDARD.md) — Commands, suites, CI & QA matrix
- [`DESIGN_MIGRATION_PROGRESS.md`](./DESIGN_MIGRATION_PROGRESS.md) — Complete 4-stage migration log & Stage 5 / Runtime QA handoff
- [`ROADMAP_TODO.md`](./ROADMAP_TODO.md) — Future backlog (Balance Ledger, Exness Monitoring Only, Broker Gateway, etc. — do NOT start until Stage 5)

## Stage 5.2 — Asset Terminal workspace & Asset Intelligence live architecture
- **Layout (top to bottom):** Asset Header (with `⋮` Portal dropdown) → `AssetWorkspaceBar` (40px) → [Asset Intelligence | Chart Toolbar 32px + `KLineChartPro` | DOM / Tick Tape] → Bottom Dock. The standalone `WorkspaceToolbar` row is **not** used on Asset Terminal (it remains a shared component for other pages/templates). Global Watchlist stays an independent Topbar panel.
- **`AssetWorkspaceBar`** (`components/terminal/AssetWorkspaceBar.tsx`): left = «Все счета», trading accounts, HUD; right = panel toggles (`intelligence`, `microstructure`, `dock`) + Focus/Restore. `--bg-surface`, 1px `--border-subtle` bottom, 32px text buttons, 32×32 `IconButton`, Inter 11px, 500/600 weights, 4px radius, no mono labels. Overflow scrolls horizontally inside the bar, never overlaps.
- **Layout menu (`⋮`)**: Open in MultiChart (passes symbol + current timeframe), select preset, save as new, delete custom presets (built-in Default is protected by `builtIn`), restore default layout. Panel visibility/size autosave per `{userId,pageKey,windowId}`; named presets are written only by explicit Save; Focus Mode is transient (never persisted, never captured in presets).
- **Asset Intelligence live data (single-source rule):** no WSS of its own. Ticks come from the one `useMarketStream` subscription in `AssetTerminalView` (shared `marketWsHub`). Throttle quote display to 1 Hz. Analytics consumes the chart’s reconciled bars before its own 1 Hz publication. See DATA_INTEGRATION.md for timestamp units, volume basis and source-specific freshness. Robots/positions/EA zones/heartbeat come from the existing `hub` state fed by the live-socket events (`robot.*`, `zones`, `entity.changed`) and are already filtered by the selected account. MTF (`/charts/mtf-confluence`) and calendar/spec are periodic: MTF refreshes every 60 s while the tab is visible and on `ht:ws-resync`; never per tick.
- **Freshness:** `resolveIntelligenceFreshness` → LIVE only for connected feed + tick ≤30 s; otherwise last values stay with `STALE`; no tick yet → `SNAPSHOT`; never `0` for missing data (`MISSING_VALUE`). A 5 s clock ages the badge on a quiet stream. Skeleton only when there is no data at all.
- **Context switch:** on symbol/mode change `latestBars`, `liveTick`, MTF, calendar, stats are reset and the throttle cancelled; account switch re-filters robots/positions; reconnect triggers `ht:ws-resync` → silent `loadData`.
- Panel is `React.memo`; re-renders ≤1 Hz from ticks.

## Stage 6 balance ledger

Financial projections use account-scoped native postings, independent broker evidence and revision-fenced reads. [Contract and rollout gates](./BALANCE_LEDGER.md)

Stage 6D.1 exposes account-scoped Bridge history delivery through the ingest API after migration 0009. The [Ledger contract](./BALANCE_LEDGER.md) defines leases, replay and the distinction between delivery and verification.

Stage 6D.4–6 adds periodic native financial comparison, Accounts & Brokers operational status and migration 0010. [Operator rollout, verification and rollback](./BALANCE_LEDGER.md#production-rollout-and-rollback-operator-procedure)

The [financial surface checklist](./BALANCE_LEDGER.md#financial-surface-acceptance) covers account-scoped history, statement exports, reconnect and LIVE account versus portfolio scope.

## Stage 7 Exness MT5 monitoring

The default-off Trusted DEMO profile admits supported DEMO accounts with Broker, Server, Login and Investor Password. It uses a dedicated key and repeated historical anchors within the existing Stage 7 transport and canonical account. The independently verified route remains the REAL admission policy. Migrations 0020 and 0021 preserve nullable Margin Level and canonical Ledger enrollment. [Trusted DEMO security contract and acceptance](MT5_NATIVE_ACCOUNT_UNIFIED_PRODUCTION_INTEGRATION.md)

Canonical account creation, identity edits and first Stage 7 binding share the directory update lock. Linked accounts retain their broker identity and Ledger scope. A signed history page with conflicting evidence loses the entire page write and keeps the prior coverage and receipt. The account and disputed ticket remain available for reconciliation. The R4 receiver requires the candidate Backend image's single Alembic head to match the approved database revision. [Production acceptance and rollback](MT5_NATIVE_ACCOUNT_UNIFIED_PRODUCTION_INTEGRATION.md#runbook-для-huseynovlar-main)

The Native MT5 Account Gateway is disabled by default. A single Go process supervises independent DEMO and REAL sessions and reuses the existing Stage 7 registration, vault and financial transport. Migration 0016 assigns distinct ownership and fences credential claims. The audited transfer command preserves the canonical account and history across an operator-confirmed handoff. The existing pipeline stages the disabled release candidate. The synthetic integration exercises signed financial delivery through the existing WSS and Balance Ledger. Broker-backed delivery requires independent proof of Investor Access, identity and mode in the same session, reconciled financial fields and accepted history coverage. [Native account runbook](MT5_NATIVE_ACCOUNT_GATEWAY_RUNBOOK.md) · [Deployment and rollback](MT5_NATIVE_ACCOUNT_DEPLOYMENT_R3.md)

R4 adds the PostgreSQL Broker Directory, exact-name lookup and operator approval in migration 0017. Migration 0018 adds redacted session reporting and time-limited directory candidates. The Accounts & Brokers Inspector exposes the report to administrators. Native heartbeat renews a fenced lease independently of the financial and history lanes. Automatic updates require a signed report and the approved TLS binding. Catalog policy supersedes typed installation entries after an audited approval. `MT5_MONITOR_NATIVE_FINANCIAL_ENABLED` gates the optional external verifier. Disabled release candidates are scoped to the GitHub Actions build attempt. [REAL Standard Cent deployment and acceptance](MT5_NATIVE_ACCOUNT_FINAL_INTEGRATION.md)

The Native report retains recent nonempty history observations and displays the independent-source configuration state. Repeat registration after Disconnect restores the existing ID and advances the credential version and epoch. The protocol matrix, rollout order and remaining broker acceptance checks are maintained with the Gateway evidence. [Native protocol completion](MT5_NATIVE_PROTOCOL_CORE_COMPLETION.md)


Stage 7 committed history invalidates Asset Terminal markers and existing Analytics reports through the account event bus. Verify propagation through both windows of the existing Terminal during broker-backed acceptance. [Native runtime acceptance](STAGE_7_RUNTIME_ACCEPTANCE_CHECKLIST.md#native-account-gateway-r3)

Asset Terminal uses the canonical financial projection for pending orders and hides levels on transport loss or data expiry. The Native service uses the existing backend network and TLS ingress. Same-session broker evidence and authoritative totals remain prerequisites for Native financial publication.

The [gateway implementation and acceptance record](MT5_MONITORING_AND_BROKER_ACCOUNT_GATEWAY.md) tracks the separate Compose project on huseynovlar-main, installation-level isolation, monitoring lifecycle and financial history delivery. Keep MT5_MONITOR_ENABLED off pending isolated acceptance.

Accounts & Brokers lists monitoring registrations before the first financial snapshot. The connection UUID becomes the canonical account UUID on identity assignment and the Inspector follows the connection across the change. Lifecycle controls use the existing administrator-only monitoring endpoints.

Stage 7 history WSS uses a signed page manifest and a separate short-lived transport permit. See [gateway history delivery](MT5_MONITORING_AND_BROKER_ACCOUNT_GATEWAY.md#history-delivery).

Historical financial projections preserve native postings and require event-specific FX evidence for non-USD/USC currencies. See the [Stage 7 verification matrix](STAGE_7_COMPLETION_HANDOFF.md) and [demo acceptance checklist](STAGE_7_RUNTIME_ACCEPTANCE_CHECKLIST.md).

The MT5 Gateway prepares a private portable terminal from a versioned broker catalog. Release evidence and the MAIN procedure are tracked in the [broker bootstrap runbook](MT5_GATEWAY_BOOTSTRAP_RUNBOOK.md). The runbook also defines the credential-free probe, scoped image update and rollback with the original persistent state. Server runtime acceptance is tracked separately.

Monitoring Only HTTPS depends on the Caddy, Nginx and Uvicorn trust boundary. Run the proxy network preflight before applying Caddy or changing services. The installed deploy entrypoint repeats the check under its deploy lock. [Proxy acceptance and release procedure](MT5_GATEWAY_BOOTSTRAP_RUNBOOK.md#приёмка-https-reverse-proxy)

### Native WSS financial monitoring

Stage 7 owns WSS account admission, profile checks and canonical publication. The Go protocol core decodes the broker data and the Gateway calculates supported account totals in original currency. Terminal consumes the same financial projection and ledger notices used by its existing modules. Only admitted accounts publish data, and a validated reconnect automatically restores the profile. [Architecture and acceptance](MT5_NATIVE_PROTOCOL_CORE_COMPLETION.md#контракт-доверия-wss-only)

Native and Bridge share the existing trading account, equity snapshots, Balance Ledger and portfolio. Stage 7 selects the financial source per account and preserves authenticated Bridge robot telemetry and operational responses when Native owns the projection. The retained history interval and independent financial admission have separate guarantees. [Unified architecture and production acceptance](MT5_NATIVE_ACCOUNT_UNIFIED_PRODUCTION_INTEGRATION.md)

Trusted REAL Pilot is a distinct, default-off Stage 7 admission for one explicitly approved Exness Standard Cent USC registration. Financial output requires independently reconciled profile fields and a newly checked Gateway session. Revocation preserves the canonical account, Bridge ownership and committed history. [Pilot trust and production acceptance](MT5_NATIVE_ACCOUNT_UNIFIED_PRODUCTION_INTEGRATION.md#trusted-real-pilot)
