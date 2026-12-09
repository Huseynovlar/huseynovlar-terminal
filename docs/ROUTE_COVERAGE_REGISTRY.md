# Huseynovlar Terminal — Full Route, Window, Tab & Mutating Actions Registry

**Stage 1 Baseline SHA:** `d3cf6743dfc1c9785d124f7eb19c5efb2916d325`  
**Stage 2 Baseline SHA:** `0f285b5`  
**Stage 3 Baseline SHA:** `b1af273`  
**Audit Date:** 2026-12-08  
**Stage:** Stage 3 / 4 — Full Independent Audit, Governance & Permanent Documentation (129 `.tsx` route files, 100% covered; see also [`docs/PAGE_REGISTRY.md`](./PAGE_REGISTRY.md))

---

## 1. Shells, Auth, Lock & Secondary Windows

| ID | Route / Entry | Implementation Path | Layout Kind | Scroll Owner | Light/Dark | UI Copy Audit | Status (Stage 2) |
|---|---|---|---|---|---|---|---|
| `SHELL-ROOT` | Root HTML Document | `frontend/src/routes/__root.tsx` | Document Shell | None (`overflow: hidden`) | Tokenized | Clean | **MIGRATED (Stage 1)** — local Inter, tokens, appearance attrs |
| `SHELL-MAIN` | Authenticated Terminal Shell (`/_terminal`, `/dashboard`) | `frontend/src/framework/TerminalShellLayout.tsx` | AppShell (Sidebar 216/48, Topbar 44) | Inner page `scroll-owner` (`has-data-[layout-kind]:overflow-hidden`) | Tokenized | Clean (removed `/ws/ai` technical URL & `font-mono` from Topbar buttons) | **MIGRATED (Stage 1+2)** — zero double scroll, v1.3 32px Topbar actions |
| `SHELL-AUTH-LOGIN` | `/auth/v2/login` | `frontend/src/routes/(main)/auth/v2/login/route.tsx`, `AuthShowcasePanel.tsx` | Specialized Auth Shell | Form container | Tokenized | Clean (`REAL-TIME WS` → `LIVE`) | **MIGRATED (Stage 2)** — removed `animate-pulse`, normalized status badge |
| `SHELL-AUTH-LAYOUT` | `/auth/v2` | `frontend/src/routes/(main)/auth/v2/route.tsx` | Specialized Auth Shell | None | Tokenized | Clean | **MIGRATED (Stage 2)** |
| `SHELL-LOCK` | Lock Screen Overlay (`Cmd/Ctrl+Shift+L`) | `frontend/src/framework/components/LockScreenOverlay.tsx` | Fullscreen Overlay (0ms) | None | Tokenized | Clean | **MIGRATED (Stage 2)** — strictly 0ms instant unlock (removed 220ms fade delay) |
| `SHELL-UNAUTH` | `/unauthorized` | `frontend/src/routes/(main)/unauthorized.tsx` | Standalone Shell | None | Tokenized | Clean (RU concise copy) | **MIGRATED (Stage 2)** — v1.3 surface, border, 36px Standard button |
| `SHELL-EXTERNAL` | `/` (Landing / Redirect) | `frontend/src/routes/(external)/index.tsx` | Standalone Redirect | None | Tokenized | Clean | **MIGRATED (Stage 2)** |
| `SHELL-DOWNLOAD` | `/download` | `frontend/src/routes/download.tsx` | Standalone | Page | Tokenized | Clean | **MIGRATED (Stage 2)** |
| `WIN-PIP` | `/pip` (Picture-in-Picture mini window) | `frontend/src/routes/pip.tsx` | Lightweight Secondary Window | Internal | Tokenized | Clean | **MIGRATED (Stage 2)** — removed `transition-all`, normative `--motion-fast` & semantic tokens |
| `WIN-POPOVER` | `/popover` (macOS tray popover) | `frontend/src/routes/popover.tsx` | Lightweight Secondary Window | Internal | Tokenized | Clean | **MIGRATED (Stage 2)** — removed `animate-pulse` from MT5 status dot |
| `ERR-NOTFOUND` | 404 Not Found | `frontend/src/routes/-components/not-found.tsx` | Error View | None | Tokenized | Clean (RU concise copy) | **MIGRATED (Stage 2)** — v1.3 workspace/surface/36px button |
| `ERR-ROOT` | Root Error Boundary | `frontend/src/routes/-components/root-error.tsx` | Error View | Diagnostic `<pre>` (`scroll-owner`) | Tokenized | Clean (concise copy) | **MIGRATED (Stage 2)** — v1.3 tokens, 36px/32px controls, zero scale-on-press |

---

## 2. Primary Terminal Routes (`/(main)/_terminal/*`)

*All pages using `TerminalPageShell` and `SettingsPageShell` inherit Design System v1.3 `AnalyticsLayout` / `FixedLayout`, fixed `PageHeader` A (44px + optional 40px toolbar), explicit `ScrollArea`, `8px` panel gap, zero decorative page subtitles, normalized `SegmentedTabs` Variant A (zero scale-on-press), and `DropSelect` (`32px` Compact).*

| ID | Route | Implementation Path | Layout Kind | Scroll Owner | CRUD / Controls | UI Copy Audit | Status (Stage 2) |
|---|---|---|---|---|---|---|---|
| `PG-DASHBOARD` | `/dashboard` | `frontend/src/routes/(main)/dashboard/index.tsx`, `home/index.tsx` | `DashboardLayout` | Widget grid | Widget Builder Modal (View/Edit preserved) | Clean | **MIGRATED (Stage 2)** — removed `min-h-[calc(100vh-52px)]`, semantic workspace tokens |
| `PG-PORTFOLIO` | `/portfolio` | `frontend/src/routes/(main)/_terminal/portfolio.index.tsx` → `dashboard/hubs/index.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Inner `ScrollArea` + `DataTable` | Inspector + External Pos Modal | Clean | **MIGRATED (Stage 2)** |
| `PG-PORTFOLIO-CODE` | `/portfolio/$code` | `frontend/src/routes/(main)/_terminal/portfolio.$code.tsx` (`AssetTerminalView.tsx`) | `MultiPaneLayout` (`TerminalWorkspaceShell`) | Independent Watchlist / DOM / Tape / Dock | Workspace Presets + Focus | Clean | **MIGRATED (Stage 2)** — full `useWorkspaceLayout` + Watchlist/DOM/Dock hide/resize/Focus |
| `PG-ACCOUNTS` | `/accounts` | `frontend/src/routes/(main)/_terminal/accounts.tsx` → `dashboard/accounts/index.tsx` | `FixedLayout` / `PageHeader` A | Table + Inspector | Modal + Inspector + ExternalBroker | Clean | **MIGRATED (Stage 2)** — v1.3 32px header actions, zero scale-on-press |
| `PG-ROBOTS` | `/robots` | `frontend/src/routes/(main)/_terminal/robots.tsx` → `dashboard/robots/index.tsx` | `FixedLayout` / `PageHeader` A + `toolbar` | Table + Inspector | Editor + `KillSwitchModal` (untouched contract) | Clean | **MIGRATED (Stage 2)** — unified `PageHeader` toolbar tabs, v1.3 32px button, zero scale-on-press |
| `PG-JOURNAL` | `/journal` | `frontend/src/routes/(main)/_terminal/journal.tsx` → `dashboard/journal/index.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Inner `ScrollArea` + `DataTable` | Read-only Inspector + Export | Clean (removed verbose subtitle) | **MIGRATED (Stage 2)** |
| `PG-TREASURY` | `/treasury` | `frontend/src/routes/(main)/_terminal/treasury.tsx` → `dashboard/treasury/index.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Inner `ScrollArea` + `DataTable` | Modal CRUD + Inspector | Clean | **MIGRATED (Stage 2)** |
| `PG-ANALYTICS` | `/analytics` | `frontend/src/routes/(main)/_terminal/analytics.tsx` → `dashboard/analytics/route.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Inner `ScrollArea` | Read-only + ECharts theme adapter | Clean | **MIGRATED (Stage 2)** |
| `PG-DIVIDENDS` | `/dividends` | `frontend/src/routes/(main)/_terminal/dividends.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Inner `ScrollArea` | Read-only | Clean | **MIGRATED (Stage 2)** |
| `PG-BRIEFS` | `/briefs` | `frontend/src/routes/(main)/_terminal/briefs.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Inner `ScrollArea` | Read-only + Export | Clean | **MIGRATED (Stage 2)** |
| `PG-ALERTS` | `/alerts` | `frontend/src/routes/(main)/_terminal/alerts.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Inner `ScrollArea` + `DataTable` | Modal CRUD + Inspector | Clean | **MIGRATED (Stage 2)** |
| `PG-CALCULATORS` | `/calculators` | `frontend/src/routes/(main)/_terminal/calculators.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Inner `ScrollArea` | Local form | Clean | **MIGRATED (Stage 2)** |
| `PG-CONSOLE` | `/console` | `frontend/src/routes/(main)/_terminal/console.tsx` | `FixedLayout` | Console output `scroll-owner` | Command input | Clean (shortened badge to `REPL`) | **MIGRATED (Stage 2)** — removed `h-[calc(100vh-56px)]`, v1.3 32px controls |
| `PG-RES-MARKETS` | `/research/markets` | `frontend/src/routes/(main)/_terminal/research.markets.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Table + Inspector | Read-only + Inspector | Clean | **MIGRATED (Stage 2)** |
| `PG-RES-LISTS` | `/research/lists` | `frontend/src/routes/(main)/_terminal/research.lists.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Table + Inspector | Modal CRUD | Clean | **MIGRATED (Stage 2)** |
| `PG-MARKETS` | `/markets` | `frontend/src/routes/(main)/_terminal/markets.index.tsx` → `dashboard/tickers/index.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Table rows | Modal CRUD | Clean | **MIGRATED (Stage 2)** |
| `PG-ASSET-TERM` | `/markets/$symbol`, `/asset/$symbol`, `/assets/$symbol` | `AssetTerminalView.tsx`, `KLineChartPro.tsx`, `OrderBookAndTicks.tsx`, `InteractiveChartCanvas.tsx` | `MultiPaneLayout` (`TerminalWorkspaceShell`) | Independent Watchlist / DOM / Tape / Dock | `WorkspaceToolbar` + Presets + Focus | Clean | **MIGRATED (Stage 2)** — Watchlist/DOM/Dock independent hide/resize/Focus, zero chart unmount, removed `animate-pulse` & `transition-all` |
| `PG-MULTICHART` | `/multichart` | `frontend/src/routes/(main)/_terminal/multichart.tsx` → `dashboard/multichart/index.tsx` | `MultiPaneLayout` | Chart panes | Layout switcher + Focus + Named Presets + Replay | Clean | **MIGRATED (Stage 2)** — removed `h-[calc(100vh-52px)]`, v1.3 32px controls, Focus exit button |
| `PG-HEATMAP` | `/heatmap` | `frontend/src/routes/(main)/_terminal/heatmap.tsx` → `dashboard/treemap/route.tsx`, `SquarifiedTreemap.tsx` | `FixedLayout` (`TerminalPageShell layout="fixed"`) | Canvas fills viewport | Read-only + Inspector | Clean | **MIGRATED (Stage 2)** — removed `h-[calc(100vh-116px)]`, removed `transition-all`, v1.3 32px tabs |
| `PG-STAT-ARB` | `/stat-arb` | `frontend/src/routes/(main)/_terminal/stat-arb.tsx` → `dashboard/stat-arb/index.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Linked panes | Pair config | Clean | **MIGRATED (Stage 2)** |
| `PG-DIVERSIF` | `/diversification` | `frontend/src/routes/(main)/_terminal/diversification.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Inner `ScrollArea` | Read-only + Inspector | Clean | **MIGRATED (Stage 2)** |
| `PG-OPTIONS` | `/options` | `frontend/src/routes/(main)/_terminal/options.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Chain rows / Surface | Read-only + External position | Clean | **MIGRATED (Stage 2)** |
| `PG-SEASONALITY` | `/seasonality` | `frontend/src/routes/(main)/_terminal/seasonality.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Inner `ScrollArea` | Read-only + Inspector | Clean | **MIGRATED (Stage 2)** |
| `PG-ONCHAIN` | `/onchain` | `frontend/src/routes/(main)/_terminal/onchain.tsx` → `dashboard/derivatives/index.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Inner `ScrollArea` | Wallets CRUD + Inspector | Clean | **MIGRATED (Stage 2)** |
| `PG-VALUATION` | `/valuation` | `frontend/src/routes/(main)/_terminal/valuation.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Inner `ScrollArea` | Read-only | Clean | **MIGRATED (Stage 2)** |
| `PG-COMMODITIES` | `/commodities` | `frontend/src/routes/(main)/_terminal/commodities.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Inner `ScrollArea` | Read-only + Inspector | Clean | **MIGRATED (Stage 2)** |
| `PG-MACRO` | `/macro` | `frontend/src/routes/(main)/_terminal/macro.tsx` → `dashboard/macro/index.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Inner `ScrollArea` | Read-only + Inspector | Clean | **MIGRATED (Stage 2)** |
| `PG-OWNERSHIP` | `/ownership` | `frontend/src/routes/(main)/_terminal/ownership.tsx` → `dashboard/ownership/index.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Inner `ScrollArea` | Read-only + Inspector | Clean | **MIGRATED (Stage 2)** |
| `PG-BMAP` | `/bmap` | `frontend/src/routes/(main)/_terminal/bmap.tsx` → `dashboard/global-map/index.tsx` | `MultiPaneLayout` | MapLibre canvas + Inspector | Read-only | Clean | **MIGRATED (Stage 2)** — eliminated `h-[calc(100dvh-84px)]` 40px bottom gap, v1.3 32px controls |
| `PG-CALENDARS` | `/calendars` | `frontend/src/routes/(main)/_terminal/calendars.tsx` → `dashboard/calendar/index.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Inner `ScrollArea` + `DataTable` | Read-only + Inspector | Clean | **MIGRATED (Stage 2)** |
| `PG-NEWS` | `/news` | `frontend/src/routes/(main)/_terminal/news.tsx` → `dashboard/news/index.tsx` | `FixedLayout` (`TerminalPageShell layout="fixed"`) | List + Article Inspector | Sources CRUD | Clean | **MIGRATED (Stage 2)** — eliminated `h-[calc(100vh-148px)]`, v1.3 32px controls |
| `PG-INFRA` | `/infrastructure` | `frontend/src/routes/(main)/_terminal/infrastructure.tsx` → `dashboard/infrastructure/route.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Inner `ScrollArea` + logs | Start/Stop/Restart | Clean (removed verbose subtitle) | **MIGRATED (Stage 2)** |
| `PG-SETTINGS` | `/settings` | `frontend/src/routes/(main)/_terminal/settings.index.tsx`, `dashboard/settings/index.tsx` | `AnalyticsLayout` (`SettingsPageShell` / `TerminalPageShell`) | Inner `ScrollArea` | Immediate Appearance + Explicit Save | Clean (removed "Единый хаб управления...") | **MIGRATED (Stage 2)** |
| `PG-SETTINGS-ERR` | `/settings/errors` | `frontend/src/routes/(main)/_terminal/settings.errors.tsx` | `AnalyticsLayout` (`SettingsPageShell`) | Error log rows | Export / Clear | Clean | **MIGRATED (Stage 2)** |
| `PG-SETTINGS-ABOUT` | `/settings/about` | `frontend/src/routes/(main)/_terminal/settings.about.tsx` | `AnalyticsLayout` (`SettingsPageShell`) | Inner `ScrollArea` | Update check | Clean | **MIGRATED (Stage 2)** |

---

## 3. Direct / Role-Specific / Sub-Entity Routes (`/(main)/dashboard/*`)

| ID | Route(s) | Implementation Path(s) | Layout | UI Copy Audit | Status (Stage 2) |
|---|---|---|---|---|---|
| `PG-DASH-ACCOUNTS-SUB` | `/dashboard/accounts/new`, `/$accountId`, `/$accountId/edit` | `frontend/src/routes/(main)/dashboard/accounts/*` | `AnalyticsLayout` (`TerminalPageShell`) | Clean (deprecated `subtitle` ignored by shell) | **MIGRATED (Stage 2)** |
| `PG-DASH-ROBOTS-SUB` | `/dashboard/robots/new`, `/$robotId`, `/$robotId/edit` | `frontend/src/routes/(main)/dashboard/robots/*` | `AnalyticsLayout` (`TerminalPageShell`) | Clean | **MIGRATED (Stage 2)** |
| `PG-DASH-CONTAINERS` | `/dashboard/containers`, `/new`, `/$containerId`, `/edit` | `frontend/src/routes/(main)/dashboard/containers/*` | `FixedLayout` / `TerminalPageShell` | Clean (shortened header title) | **MIGRATED (Stage 2)** — v1.3 32px header controls |
| `PG-DASH-TREASURY-SUB` | `/dashboard/treasury/new`, `/$opId`, `/$opId/edit` | `frontend/src/routes/(main)/dashboard/treasury/*` | `AnalyticsLayout` (`TerminalPageShell`) | Clean | **MIGRATED (Stage 2)** |
| `PG-DASH-USERS` | `/dashboard/users`, `/new`, `/$userId`, `/edit` | `frontend/src/routes/(main)/dashboard/users/*` | `AnalyticsLayout` (`SettingsPageShell` / `TerminalPageShell`) | Clean | **MIGRATED (Stage 2)** |
| `PG-DASH-ROLES` | `/dashboard/roles` | `frontend/src/routes/(main)/dashboard/roles/route.tsx` | `AnalyticsLayout` (`SettingsPageShell`) | Clean | **MIGRATED (Stage 2)** |
| `PG-DASH-PROFILE` | `/dashboard/profile` | `frontend/src/routes/(main)/dashboard/profile/route.tsx` | `AnalyticsLayout` (`SettingsPageShell`) | Clean | **MIGRATED (Stage 2)** |
| `PG-DASH-PROFILES` | `/dashboard/profiles`, `/$profileId` | `frontend/src/routes/(main)/dashboard/profiles/*` | `AnalyticsLayout` (`TerminalPageShell`) | Clean | **MIGRATED (Stage 2)** |
| `PG-DASH-SECURITY` | `/dashboard/security` | `frontend/src/routes/(main)/dashboard/security/index.tsx` | `AnalyticsLayout` (`SettingsPageShell`) | Clean | **MIGRATED (Stage 2)** |
| `PG-DASH-SESSIONS` | `/dashboard/sessions`, `/$sessionId` | `frontend/src/routes/(main)/dashboard/sessions/*` | `AnalyticsLayout` (`SettingsPageShell`) | Clean | **MIGRATED (Stage 2)** |
| `PG-DASH-LOGIN-HIST` | `/dashboard/login-history`, `/$entryId` | `frontend/src/routes/(main)/dashboard/login-history/*` | `AnalyticsLayout` (`SettingsPageShell`) | Clean | **MIGRATED (Stage 2)** |
| `PG-DASH-AUDIT` | `/dashboard/audit`, `/$auditId` | `frontend/src/routes/(main)/dashboard/audit/*` | `AnalyticsLayout` (`SettingsPageShell`) | Clean | **MIGRATED (Stage 2)** |
| `PG-DASH-PREFS` | `/dashboard/preferences`, `/dashboard/hotkeys` | `frontend/src/routes/(main)/dashboard/preferences/index.tsx`, `hotkeys/index.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Clean | **MIGRATED (Stage 2)** |
| `PG-DASH-SETUP` | `/dashboard/setup` | `frontend/src/routes/(main)/dashboard/setup/index.tsx` | `AnalyticsLayout` (`TerminalPageShell`) | Clean | **MIGRATED (Stage 2)** |
| `PG-DASH-WIKI` | `/dashboard/wiki`, `/new`, `/categories`, `/$slug`, `/edit` | `frontend/src/routes/(main)/dashboard/wiki/*` | `AnalyticsLayout` (`TerminalPageShell`) | Clean | **MIGRATED (Stage 2)** |
| `PG-DASH-NEWS-SUB` | `/dashboard/news/$newsId`, `/dashboard/news/sources`, `/new` | `frontend/src/routes/(main)/dashboard/news/*` | `AnalyticsLayout` (`TerminalPageShell`) | Clean | **MIGRATED (Stage 2)** |
| `PG-DASH-HUBS-SUB` | `/dashboard/hubs/new`, `/$code`, `/edit` | `frontend/src/routes/(main)/dashboard/hubs/*` | `AnalyticsLayout` (`TerminalPageShell`) | Clean | **MIGRATED (Stage 2)** |
| `PG-DASH-MISC` | `/dashboard/academy`, `/chat`, `/crypto`, `/default`, `/explorer`, `/finance`, `/calendar/$eventId`, `/tickers/$symbol`, `/$` | `frontend/src/routes/(main)/dashboard/*` | Redirect / `TerminalPageShell` / `AssetTerminalView` | Clean | **MIGRATED (Stage 2)** |

---

## 4. Mutating Actions Inventory — Monitoring & Analytics First Audit (MD §0.2)

**Result (Stage 3 Independently Verified):** **ZERO manual BUY/SELL order execution forms or endpoints exist** in `frontend/src/`. MD §20 remains **NOT APPLICABLE**. Zero new trading write paths were added in Stage 3; `backend/`, `mql5/`, `worker/`, WSS protocols, Kill Switch, and auth contracts are 100% untouched.

| Domain | Existing Mutating Endpoints | Entry Point | Stage 2 Delta |
|---|---|---|---|
| **Auth & Security** | `POST /auth/login`, `/auth/logout`, `/auth/bootstrap`, `/auth/2fa/*`, `/auth/sessions/*` | Login, LockScreen, Security, Sessions | Unchanged |
| **Profile & Preferences** | `PATCH /profile/preferences`, `POST/DELETE /profile/avatar` | Settings, Profile, `terminal-store.ts`, `preferences-store.ts` | Unchanged |
| **Risk / Kill Switch** | `POST /robots/kill-switch` (`PAUSE_EA`, `PAUSE_AND_BE`, `EMERGENCY_CLOSE_ALL` + 2FA) | `KillSwitchModal.tsx` | Unchanged |
| **MT5 Docker Ops** | `POST /ops/containers/:name/:action`, `PATCH/DELETE /ops/containers/:id` | `dashboard/containers/*`, `infrastructure.tsx` | Unchanged |
| **Accounts / Brokers / Robots / Treasury** | CRUD `POST/PATCH/DELETE` on `/accounts`, `/robots`, `/treasury`, `/portfolio/external/*` | Existing feature routes | Unchanged |
| **Dashboard Layouts & Charts** | `POST/PATCH /dashboard/layouts/*`, `PUT` chart drawings (`KLineChartPro.tsx`) | `DashboardWidgetBuilder.tsx`, `KLineChartPro.tsx`, `AssetTerminalView.tsx` (client-only workspace presets) | Unchanged server contracts |
| **Manual Order Execution (BUY/SELL)** | **NONE** | **NONE** | **NONE (NOT APPLICABLE)** |
