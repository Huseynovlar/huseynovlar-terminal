# Huseynovlar Terminal — Full Route, Window, Tab & Mutating Actions Registry

**Baseline SHA:** `d3cf6743dfc1c9785d124f7eb19c5efb2916d325`  
**Audit Date:** 2026-12-08  
**Stage:** Stage 1 (Design System Foundation) — Full codebase audit prior to Stage 2 page migration.

---

## 1. Shells, Auth, Lock & Secondary Windows

| ID | Route / Entry | Implementation Path | Layout Kind | Scroll Owner | Status (Stage 1) |
|---|---|---|---|---|---|
| `SHELL-ROOT` | Root HTML Document | `frontend/src/routes/__root.tsx` | Document Shell | None (`overflow: hidden`) | **MIGRATED (Stage 1)** — local Inter, tokens, appearance attrs |
| `SHELL-MAIN` | Authenticated Terminal Shell (`/_terminal`, `/dashboard`) | `frontend/src/framework/TerminalShellLayout.tsx` | AppShell (Sidebar 216/48, Topbar 44) | Workspace container / inner page scroll owner | **MIGRATED (Stage 1)** — Sidebar A, Topbar A, ProfilePopover, live metrics |
| `SHELL-AUTH-LOGIN` | `/auth/v2/login` | `frontend/src/routes/(main)/auth/v2/login/route.tsx` | Specialized Auth Shell | Form container | PENDING (Stage 2) |
| `SHELL-AUTH-LAYOUT` | `/auth/v2` | `frontend/src/routes/(main)/auth/v2/route.tsx` | Specialized Auth Shell | None | PENDING (Stage 2) |
| `SHELL-LOCK` | Lock Screen Overlay (`Cmd/Ctrl+Shift+L`) | `frontend/src/framework/components/LockScreenOverlay.tsx` | Fullscreen Overlay (0ms) | None | PENDING (Stage 2) — 0ms motion preserved |
| `SHELL-UNAUTH` | `/unauthorized` | `frontend/src/routes/(main)/unauthorized.tsx` | Standalone Shell | Body | PENDING (Stage 2) |
| `SHELL-EXTERNAL` | `/` (Landing / Redirect) | `frontend/src/routes/(external)/index.tsx` | Standalone | Page | PENDING (Stage 2) |
| `SHELL-DOWNLOAD` | `/download` | `frontend/src/routes/download.tsx` | Standalone | Page | PENDING (Stage 2) |
| `WIN-PIP` | `/pip` (Picture-in-Picture mini window) | `frontend/src/routes/pip.tsx` | Lightweight Secondary Window | Internal | PENDING (Stage 2) |
| `WIN-POPOVER` | `/popover` (macOS tray popover) | `frontend/src/routes/popover.tsx` | Lightweight Secondary Window | Internal | PENDING (Stage 2) |
| `ERR-NOTFOUND` | 404 Not Found | `frontend/src/routes/-components/not-found.tsx` | Error View | None | PENDING (Stage 2) |
| `ERR-ROOT` | Root Error Boundary | `frontend/src/routes/-components/root-error.tsx` | Error View | None | PENDING (Stage 2) |

---

## 2. Primary Terminal Routes (`/(main)/_terminal/*`)

| ID | Route | Implementation Path | Target Layout | Scroll Owner | CRUD Pattern | Status |
|---|---|---|---|---|---|---|
| `PG-DASHBOARD` | `/dashboard` | `frontend/src/routes/(main)/dashboard/index.tsx` | `DashboardLayout` | Widget Grid | Widget Builder Modal | PENDING (Stage 2) |
| `PG-PORTFOLIO` | `/portfolio` | `frontend/src/routes/(main)/_terminal/portfolio.index.tsx` | `FixedLayout` / `MultiPaneLayout` | Table / Panels | Inspector + External Pos Modal | PENDING (Stage 2) |
| `PG-PORTFOLIO-CODE` | `/portfolio/$code` | `frontend/src/routes/(main)/_terminal/portfolio.$code.tsx` | `MultiPaneLayout` | Pane scroll owners | Inspector | PENDING (Stage 2) |
| `PG-ACCOUNTS` | `/accounts` | `frontend/src/routes/(main)/_terminal/accounts.tsx` (wraps `dashboard/accounts/index.tsx`) | `FixedLayout` | Table rows | Modal (create) / Inspector (view/edit) | PENDING (Stage 2) |
| `PG-ROBOTS` | `/robots` | `frontend/src/routes/(main)/_terminal/robots.tsx` (wraps `dashboard/robots/index.tsx`) | `FixedLayout` / `MultiPaneLayout` | Table + Inspector | Editor (complex) + KillSwitchModal | PENDING (Stage 2) |
| `PG-JOURNAL` | `/journal` | `frontend/src/routes/(main)/_terminal/journal.tsx` (wraps `dashboard/journal/index.tsx`) | `FixedLayout` | Table rows | Read-only Inspector | PENDING (Stage 2) |
| `PG-TREASURY` | `/treasury` | `frontend/src/routes/(main)/_terminal/treasury.tsx` (wraps `dashboard/treasury/index.tsx`) | `FixedLayout` | Table rows | Modal (create/edit) / Inspector | PENDING (Stage 2) |
| `PG-ANALYTICS` | `/analytics` | `frontend/src/routes/(main)/_terminal/analytics.tsx` | `AnalyticsLayout` | Single vertical scroll | Read-only | PENDING (Stage 2) |
| `PG-DIVIDENDS` | `/dividends` | `frontend/src/routes/(main)/_terminal/dividends.tsx` | `AnalyticsLayout` / `FixedLayout` | Single vertical / Table | Read-only | PENDING (Stage 2) |
| `PG-BRIEFS` | `/briefs` | `frontend/src/routes/(main)/_terminal/briefs.tsx` | `AnalyticsLayout` | Single vertical scroll | Read-only + Export | PENDING (Stage 2) |
| `PG-ALERTS` | `/alerts` | `frontend/src/routes/(main)/_terminal/alerts.tsx` | `FixedLayout` | Table rows | Modal CRUD + Inspector | PENDING (Stage 2) |
| `PG-CALCULATORS` | `/calculators` | `frontend/src/routes/(main)/_terminal/calculators.tsx` | `AnalyticsLayout` | Single vertical scroll | Local form | PENDING (Stage 2) |
| `PG-CONSOLE` | `/console` | `frontend/src/routes/(main)/_terminal/console.tsx` | `FixedLayout` | Console output | Command input | PENDING (Stage 2) |
| `PG-RES-MARKETS` | `/research/markets` | `frontend/src/routes/(main)/_terminal/research.markets.tsx` | `MultiPaneLayout` | Table + Inspector | Read-only + Inspector | PENDING (Stage 2) |
| `PG-RES-LISTS` | `/research/lists` | `frontend/src/routes/(main)/_terminal/research.lists.tsx` | `FixedLayout` | Table rows | Modal CRUD | PENDING (Stage 2) |
| `PG-MARKETS` | `/markets` | `frontend/src/routes/(main)/_terminal/markets.index.tsx` | `FixedLayout` | Table rows | Modal CRUD | PENDING (Stage 2) |
| `PG-ASSET-TERM` | `/markets/$symbol`, `/asset/$symbol`, `/assets/$symbol` | `frontend/src/routes/(main)/_terminal/markets.$symbol.tsx`, `asset.$symbol.tsx`, `assets.$symbol.tsx` (`AssetTerminalView.tsx`) | `MultiPaneLayout` | Independent Watchlist/DOM/Tape/Positions | Read-only + Chart drawings/alerts | PENDING (Stage 2) |
| `PG-MULTICHART` | `/multichart` | `frontend/src/routes/(main)/_terminal/multichart.tsx` | `MultiPaneLayout` | Chart panes | Workspace presets | PENDING (Stage 2) |
| `PG-HEATMAP` | `/heatmap` | `frontend/src/routes/(main)/_terminal/heatmap.tsx` | `FixedLayout` | Canvas fills remaining height | Read-only + Focus | PENDING (Stage 2) |
| `PG-STAT-ARB` | `/stat-arb` | `frontend/src/routes/(main)/_terminal/stat-arb.tsx` | `MultiPaneLayout` | Linked panes | Pair config | PENDING (Stage 2) |
| `PG-DIVERSIF` | `/diversification` | `frontend/src/routes/(main)/_terminal/diversification.tsx` | `AnalyticsLayout` | Single vertical scroll | Read-only | PENDING (Stage 2) |
| `PG-OPTIONS` | `/options` | `frontend/src/routes/(main)/_terminal/options.tsx` | `MultiPaneLayout` / `FixedLayout` | Chain rows / Surface | Read-only + External position | PENDING (Stage 2) |
| `PG-SEASONALITY` | `/seasonality` | `frontend/src/routes/(main)/_terminal/seasonality.tsx` | `AnalyticsLayout` | Single vertical scroll | Read-only | PENDING (Stage 2) |
| `PG-ONCHAIN` | `/onchain` | `frontend/src/routes/(main)/_terminal/onchain.tsx` | `AnalyticsLayout` | Single vertical scroll | Wallets CRUD | PENDING (Stage 2) |
| `PG-VALUATION` | `/valuation` | `frontend/src/routes/(main)/_terminal/valuation.tsx` | `AnalyticsLayout` | Single vertical scroll | Read-only | PENDING (Stage 2) |
| `PG-COMMODITIES` | `/commodities` | `frontend/src/routes/(main)/_terminal/commodities.tsx` | `AnalyticsLayout` / `FixedLayout` | Table / Blocks | Read-only | PENDING (Stage 2) |
| `PG-MACRO` | `/macro` | `frontend/src/routes/(main)/_terminal/macro.tsx` | `AnalyticsLayout` | Single vertical scroll | Read-only | PENDING (Stage 2) |
| `PG-OWNERSHIP` | `/ownership` | `frontend/src/routes/(main)/_terminal/ownership.tsx` | `FixedLayout` / `AnalyticsLayout` | Per-tab | Read-only | PENDING (Stage 2) |
| `PG-BMAP` | `/bmap` | `frontend/src/routes/(main)/_terminal/bmap.tsx` | `MultiPaneLayout` | MapLibre + Inspector | Read-only | PENDING (Stage 2) |
| `PG-CALENDARS` | `/calendars` | `frontend/src/routes/(main)/_terminal/calendars.tsx` | `FixedLayout` | Table rows | Read-only | PENDING (Stage 2) |
| `PG-NEWS` | `/news` | `frontend/src/routes/(main)/_terminal/news.tsx` | `MultiPaneLayout` | List + Article Inspector | Sources CRUD | PENDING (Stage 2) |
| `PG-INFRA` | `/infrastructure` | `frontend/src/routes/(main)/_terminal/infrastructure.tsx` | `FixedLayout` | Container table + Logs | Start/Stop/Restart + Editor | PENDING (Stage 2) |
| `PG-SETTINGS` | `/settings` | `frontend/src/routes/(main)/_terminal/settings.index.tsx` | `MultiPaneLayout` / `AnalyticsLayout` | Section body | Immediate Appearance + Explicit Save | **PARTIAL (Stage 1)** — `AppearanceSettingsCard` wired; full layout in Stage 2 |
| `PG-SETTINGS-ERR` | `/settings/errors` | `frontend/src/routes/(main)/_terminal/settings.errors.tsx` | `FixedLayout` | Error log rows | Export / Clear | PENDING (Stage 2) |
| `PG-SETTINGS-ABOUT` | `/settings/about` | `frontend/src/routes/(main)/_terminal/settings.about.tsx` | `AnalyticsLayout` | Vertical scroll | Update check | PENDING (Stage 2) |

---

## 3. Direct / Role-Specific / Sub-Entity Routes (`/(main)/dashboard/*`)

| ID | Route(s) | Implementation Path(s) | Layout | Status |
|---|---|---|---|---|
| `PG-DASH-ACCOUNTS-SUB` | `/dashboard/accounts/new`, `/$accountId`, `/$accountId/edit` | `frontend/src/routes/(main)/dashboard/accounts/*` | RecordEditor / Inspector | PENDING (Stage 2) |
| `PG-DASH-ROBOTS-SUB` | `/dashboard/robots/new`, `/$robotId`, `/$robotId/edit` | `frontend/src/routes/(main)/dashboard/robots/*` | RecordEditor / Inspector | PENDING (Stage 2) |
| `PG-DASH-CONTAINERS` | `/dashboard/containers`, `/new`, `/$containerId`, `/edit` | `frontend/src/routes/(main)/dashboard/containers/*` | Fixed / RecordEditor | PENDING (Stage 2) |
| `PG-DASH-TREASURY-SUB` | `/dashboard/treasury/new`, `/$opId`, `/$opId/edit` | `frontend/src/routes/(main)/dashboard/treasury/*` | RecordModal / Inspector | PENDING (Stage 2) |
| `PG-DASH-USERS` | `/dashboard/users`, `/new`, `/$userId`, `/edit` | `frontend/src/routes/(main)/dashboard/users/*` | Fixed / RecordInspector | PENDING (Stage 2) |
| `PG-DASH-ROLES` | `/dashboard/roles` | `frontend/src/routes/(main)/dashboard/roles/route.tsx` | Fixed / RecordEditor | PENDING (Stage 2) |
| `PG-DASH-PROFILE` | `/dashboard/profile` | `frontend/src/routes/(main)/dashboard/profile/route.tsx` | Analytics | PENDING (Stage 2) |
| `PG-DASH-PROFILES` | `/dashboard/profiles`, `/$profileId` | `frontend/src/routes/(main)/dashboard/profiles/*` | Fixed / Inspector | PENDING (Stage 2) |
| `PG-DASH-SECURITY` | `/dashboard/security` | `frontend/src/routes/(main)/dashboard/security/index.tsx` | Analytics | PENDING (Stage 2) |
| `PG-DASH-SESSIONS` | `/dashboard/sessions`, `/$sessionId` | `frontend/src/routes/(main)/dashboard/sessions/*` | Fixed / Inspector | PENDING (Stage 2) |
| `PG-DASH-LOGIN-HIST` | `/dashboard/login-history`, `/$entryId` | `frontend/src/routes/(main)/dashboard/login-history/*` | Fixed / Inspector | PENDING (Stage 2) |
| `PG-DASH-AUDIT` | `/dashboard/audit`, `/$auditId` | `frontend/src/routes/(main)/dashboard/audit/*` | Fixed / Inspector | PENDING (Stage 2) |
| `PG-DASH-PREFS` | `/dashboard/preferences`, `/dashboard/hotkeys` | `frontend/src/routes/(main)/dashboard/preferences/index.tsx`, `hotkeys/index.tsx` | Analytics | PENDING (Stage 2) |
| `PG-DASH-SETUP` | `/dashboard/setup` | `frontend/src/routes/(main)/dashboard/setup/index.tsx` | Analytics | PENDING (Stage 2) |
| `PG-DASH-WIKI` | `/dashboard/wiki`, `/new`, `/categories`, `/$slug`, `/edit` | `frontend/src/routes/(main)/dashboard/wiki/*` | MultiPane / RecordEditor | PENDING (Stage 2) |
| `PG-DASH-NEWS-SUB` | `/dashboard/news/$newsId`, `/dashboard/news/sources`, `/new` | `frontend/src/routes/(main)/dashboard/news/*` | MultiPane / Modal | PENDING (Stage 2) |
| `PG-DASH-HUBS-SUB` | `/dashboard/hubs/new`, `/$code`, `/edit` | `frontend/src/routes/(main)/dashboard/hubs/*` | RecordEditor | PENDING (Stage 2) |
| `PG-DASH-MISC` | `/dashboard/academy`, `/chat`, `/crypto`, `/default`, `/explorer`, `/finance`, `/calendar/$eventId`, `/tickers/$symbol`, `/$` | `frontend/src/routes/(main)/dashboard/*` | Redirect / Legacy / Secondary | PENDING (Stage 2) |

---

## 4. Mutating Actions Inventory — Monitoring & Analytics First Audit (MD §0.2)

**Result:** **ZERO manual BUY/SELL order execution forms or endpoints exist** in `frontend/src/`. MD §20 is therefore **NOT APPLICABLE**. No new trading write paths were added in Stage 1.

| Domain | Existing Mutating Endpoints | Entry Point | Stage 1 Delta |
|---|---|---|---|
| **Auth & Security** | `POST /auth/login`, `/auth/logout`, `/auth/bootstrap`, `/auth/2fa/*`, `/auth/sessions/*` | Login, LockScreen, Security, Sessions | Unchanged |
| **Profile & Preferences** | `PATCH /profile/preferences`, `POST/DELETE /profile/avatar` | Settings, Profile, `terminal-store.ts`, `preferences-store.ts` | Unchanged contract; added client-side Appearance keys (`table_density`, `ui_scale`, `motion_mode`, `quote_flash`) |
| **Risk / Kill Switch** | `POST /robots/kill-switch` (`PAUSE_EA`, `PAUSE_AND_BE`, `EMERGENCY_CLOSE_ALL` + 2FA) | `KillSwitchModal.tsx` | Unchanged |
| **MT5 Docker Ops** | `POST /ops/containers/:name/:action`, `PATCH/DELETE /ops/containers/:id` | `dashboard/containers/*`, `infrastructure.tsx` | Unchanged |
| **Accounts / Brokers / Robots / Treasury** | CRUD `POST/PATCH/DELETE` on `/accounts`, `/robots`, `/treasury`, `/portfolio/external/*` | Existing feature routes | Unchanged |
| **Dashboard Layouts & Charts** | `POST/PATCH /dashboard/layouts/*`, `PUT` chart drawings (`KLineChartPro.tsx`) | `DashboardWidgetBuilder.tsx`, `KLineChartPro.tsx` | Unchanged |
| **Manual Order Execution (BUY/SELL)** | **NONE** | **NONE** | **NONE (NOT APPLICABLE)** |
