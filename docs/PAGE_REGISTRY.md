# Huseynovlar Terminal — Page, Tab & Window Registry

Authoritative registry of all production routes, secondary Tauri windows, error/auth shells, layout archetypes, scroll owners, RBAC scope, and implementation paths in `frontend/src/routes/`.

**Audit Date:** 2026-12-08 (Stage 3 Verified — 129 `.tsx` route files, 100% covered)  
**Detailed Stage Coverage & Mutating Actions Delta:** [`docs/ROUTE_COVERAGE_REGISTRY.md`](./ROUTE_COVERAGE_REGISTRY.md)

---

## 1. Document Shells, Auth, Lock & Secondary Windows

| ID | Route / Entry | Implementation Path | Layout Kind | Scroll Owner | Access |
|---|---|---|---|---|---|
| `SHELL-ROOT` | Root Document | `frontend/src/routes/__root.tsx` | Document Shell | None (`overflow: hidden`) | Public |
| `SHELL-MAIN` | Authenticated AppShell | `frontend/src/framework/TerminalShellLayout.tsx` | AppShell (Sidebar 216/48, Topbar 44) | Inner page `scroll-owner` | Authenticated |
| `SHELL-AUTH-LOGIN` | `/auth/v2/login` | `frontend/src/routes/(main)/auth/v2/login/route.tsx`, `AuthShowcasePanel.tsx` | Auth Shell | Form container | Public |
| `SHELL-LOCK` | Lock Screen (`Cmd/Ctrl+Shift+L`) | `frontend/src/framework/components/LockScreenOverlay.tsx` | Fullscreen Overlay (0ms unlock) | None | Authenticated (Locked) |
| `SHELL-UNAUTH` | `/unauthorized` | `frontend/src/routes/(main)/unauthorized.tsx` | Standalone Shell | None | Public |
| `SHELL-EXTERNAL` | `/` | `frontend/src/routes/(external)/index.tsx` | Redirect | None | Public |
| `SHELL-DOWNLOAD` | `/download` | `frontend/src/routes/download.tsx` | Standalone | Page | Public |
| `WIN-PIP` | `/pip` | `frontend/src/routes/pip.tsx` | Secondary Tauri Window | Internal | Authenticated |
| `WIN-POPOVER` | `/popover` | `frontend/src/routes/popover.tsx` | macOS Tray Popover | Internal | Authenticated |
| `ERR-NOTFOUND` | 404 | `frontend/src/routes/-components/not-found.tsx` | Error View | None | Any |
| `ERR-ROOT` | Root Error Boundary | `frontend/src/routes/-components/root-error.tsx` | Error View | Diagnostic `<pre>` | Any |

---

## 2. Primary Terminal Routes (`/(main)/_terminal/*`)

| ID | Route | Implementation Path | Layout Kind | Scroll Owner | Permissions |
|---|---|---|---|---|---|
| `PG-DASHBOARD` | `/dashboard` | `frontend/src/routes/(main)/dashboard/index.tsx`, `home/index.tsx` | `DashboardLayout` | Widget grid `ScrollArea` | All Authenticated |
| `PG-PORTFOLIO` | `/portfolio` | `frontend/src/routes/(main)/_terminal/portfolio.index.tsx` → `dashboard/hubs/index.tsx` | `AnalyticsLayout` | Inner `ScrollArea` + `DataTable` | All Authenticated |
| `PG-PORTFOLIO-CODE` | `/portfolio/$code` | `frontend/src/routes/(main)/_terminal/portfolio.$code.tsx` (`AssetTerminalView.tsx`, `AssetIntelligencePanel.tsx`) | `MultiPaneLayout` (`TerminalWorkspaceShell`) | Independent Asset Intelligence (`240px`) / DOM (`280px`) / Dock (`188px`) | All Authenticated |
| `PG-ACCOUNTS` | `/accounts` | `frontend/src/routes/(main)/_terminal/accounts.tsx` → `dashboard/accounts/index.tsx` | `FixedLayout` | `DataTable` + Inspector | View: All / Mutate: Operator+ |
| `PG-ROBOTS` | `/robots` | `frontend/src/routes/(main)/_terminal/robots.tsx` → `dashboard/robots/index.tsx` | `FixedLayout` | `DataTable` + Inspector | View: All / Kill Switch: Operator+ (2FA) |
| `PG-JOURNAL` | `/journal` | `frontend/src/routes/(main)/_terminal/journal.tsx` → `dashboard/journal/index.tsx` | `FixedLayout` / `AnalyticsLayout` | `DataTable` (`trades`) / Inner `ScrollArea` | All Authenticated |
| `PG-TREASURY` | `/treasury` | `frontend/src/routes/(main)/_terminal/treasury.tsx` → `dashboard/treasury/index.tsx` | `AnalyticsLayout` | Inner `ScrollArea` + `DataTable` | View: All / Mutate: Operator+ |
| `PG-ANALYTICS` | `/analytics` | `frontend/src/routes/(main)/_terminal/analytics.tsx` → `dashboard/analytics/route.tsx` | `AnalyticsLayout` | Inner `ScrollArea` | All Authenticated |
| `PG-DIVIDENDS` | `/dividends` | `frontend/src/routes/(main)/_terminal/dividends.tsx` | `AnalyticsLayout` | Inner `ScrollArea` | All Authenticated |
| `PG-BRIEFS` | `/briefs` | `frontend/src/routes/(main)/_terminal/briefs.tsx` | `AnalyticsLayout` | Inner `ScrollArea` | All Authenticated |
| `PG-ALERTS` | `/alerts` | `frontend/src/routes/(main)/_terminal/alerts.tsx` | `FixedLayout` | `DataTable` rows scroll | All Authenticated |
| `PG-CALCULATORS` | `/calculators` | `frontend/src/routes/(main)/_terminal/calculators.tsx` | `AnalyticsLayout` | Inner `ScrollArea` | All Authenticated |
| `PG-CONSOLE` | `/console` | `frontend/src/routes/(main)/_terminal/console.tsx` | `FixedLayout` | Output `scroll-owner` | All Authenticated |
| `PG-RES-MARKETS` | `/research/markets` | `frontend/src/routes/(main)/_terminal/research.markets.tsx` | `FixedLayout` | Table + Inspector | All Authenticated |
| `PG-RES-LISTS` | `/research/lists` | `frontend/src/routes/(main)/_terminal/research.lists.tsx` | `AnalyticsLayout` | Table + Inspector | All Authenticated |
| `PG-MARKETS` | `/markets` | `frontend/src/routes/(main)/_terminal/markets.index.tsx` → `dashboard/tickers/index.tsx` | `FixedLayout` | Table `ScrollArea` + sticky `thead` | All Authenticated |
| `PG-ASSET-TERM` | `/markets/$symbol`, `/asset/$symbol`, `/assets/$symbol` | `AssetTerminalView.tsx`, `AssetIntelligencePanel.tsx`, `KLineChartPro.tsx`, `MicrostructurePanel.tsx` | `MultiPaneLayout` (`TerminalWorkspaceShell`) | Independent Asset Intelligence (`240px`) / DOM (`280px`) / Dock (`188px`) | All Authenticated |
| `PG-MULTICHART` | `/multichart` | `frontend/src/routes/(main)/_terminal/multichart.tsx` → `dashboard/multichart/index.tsx` | `MultiPaneLayout` | Chart panes | All Authenticated |
| `PG-HEATMAP` | `/heatmap` | `frontend/src/routes/(main)/_terminal/heatmap.tsx` → `dashboard/treemap/route.tsx` | `FixedLayout` | Treemap canvas fills viewport | All Authenticated |
| `PG-STAT-ARB` | `/stat-arb` | `frontend/src/routes/(main)/_terminal/stat-arb.tsx` → `dashboard/stat-arb/index.tsx` | `AnalyticsLayout` | Linked panes | All Authenticated |
| `PG-DIVERSIF` | `/diversification` | `frontend/src/routes/(main)/_terminal/diversification.tsx` | `AnalyticsLayout` | Inner `ScrollArea` | All Authenticated |
| `PG-OPTIONS` | `/options` | `frontend/src/routes/(main)/_terminal/options.tsx` | `AnalyticsLayout` | Chain rows / Surface | All Authenticated |
| `PG-SEASONALITY` | `/seasonality` | `frontend/src/routes/(main)/_terminal/seasonality.tsx` | `AnalyticsLayout` | Inner `ScrollArea` | All Authenticated |
| `PG-ONCHAIN` | `/onchain` | `frontend/src/routes/(main)/_terminal/onchain.tsx` → `dashboard/derivatives/index.tsx` | `AnalyticsLayout` | Inner `ScrollArea` | All Authenticated |
| `PG-VALUATION` | `/valuation` | `frontend/src/routes/(main)/_terminal/valuation.tsx` | `AnalyticsLayout` | Inner `ScrollArea` | All Authenticated |
| `PG-COMMODITIES` | `/commodities` | `frontend/src/routes/(main)/_terminal/commodities.tsx` | `AnalyticsLayout` | Inner `ScrollArea` | All Authenticated |
| `PG-MACRO` | `/macro` | `frontend/src/routes/(main)/_terminal/macro.tsx` → `dashboard/macro/index.tsx` | `AnalyticsLayout` | Inner `ScrollArea` | All Authenticated |
| `PG-OWNERSHIP` | `/ownership` | `frontend/src/routes/(main)/_terminal/ownership.tsx` → `dashboard/ownership/index.tsx` | `AnalyticsLayout` | Inner `ScrollArea` | All Authenticated |
| `PG-BMAP` | `/bmap` | `frontend/src/routes/(main)/_terminal/bmap.tsx` → `dashboard/global-map/index.tsx` | `MultiPaneLayout` | MapLibre canvas + Inspector | All Authenticated |
| `PG-CALENDARS` | `/calendars` | `frontend/src/routes/(main)/_terminal/calendars.tsx` → `dashboard/calendar/index.tsx` | `FixedLayout` (table tabs) / `AnalyticsLayout` (nowcast/FDA) | Table `ScrollArea` + sticky `thead` + `25/50/100` pagination | All Authenticated |
| `PG-NEWS` | `/news` | `frontend/src/routes/(main)/_terminal/news.tsx` → `dashboard/news/index.tsx` | `FixedLayout` | List + Article Inspector | All Authenticated |
| `PG-INFRA` | `/infrastructure` | `frontend/src/routes/(main)/_terminal/infrastructure.tsx` → `dashboard/infrastructure/route.tsx` | `AnalyticsLayout` | Inner `ScrollArea` + logs | Operator / Admin |
| `PG-SETTINGS` | `/settings`, `/settings/errors`, `/settings/about` | `frontend/src/routes/(main)/_terminal/settings.*.tsx`, `dashboard/settings/index.tsx` | `AnalyticsLayout` (`SettingsPageShell`) | Inner `ScrollArea` | All Authenticated |

---

## 3. Direct, Role-Specific & Sub-Entity Routes (`/(main)/dashboard/*`)

| Route Group | Paths | Implementation Directory | Access |
|---|---|---|---|
| **Accounts Sub-Routes** | `/dashboard/accounts/new`, `/$accountId`, `/$accountId/edit` | `frontend/src/routes/(main)/dashboard/accounts/` | Operator / Admin |
| **Robots Sub-Routes** | `/dashboard/robots/new`, `/$robotId`, `/$robotId/edit` | `frontend/src/routes/(main)/dashboard/robots/` | Operator / Admin |
| **Containers Ops** | `/dashboard/containers`, `/new`, `/$containerId`, `/edit` | `frontend/src/routes/(main)/dashboard/containers/` | Operator / Admin |
| **Treasury Sub-Routes** | `/dashboard/treasury/new`, `/$opId`, `/$opId/edit` | `frontend/src/routes/(main)/dashboard/treasury/` | Operator / Admin |
| **Users & Roles (RBAC)** | `/dashboard/users/*`, `/dashboard/roles` | `frontend/src/routes/(main)/dashboard/users/`, `roles/` | Admin |
| **Profile, Security & Audit** | `/dashboard/profile`, `/profiles/*`, `/security`, `/sessions/*`, `/login-history/*`, `/audit/*` | `frontend/src/routes/(main)/dashboard/` | Self / Admin (Audit) |
| **Preferences, Hotkeys & Setup** | `/dashboard/preferences`, `/hotkeys`, `/setup` | `frontend/src/routes/(main)/dashboard/` | Authenticated / Operator |
| **Wiki & News Sources** | `/dashboard/wiki/*`, `/dashboard/news/sources/*`, `/dashboard/news/$newsId` | `frontend/src/routes/(main)/dashboard/wiki/`, `news/` | Authenticated / Operator |
| **Hubs & Misc Redirects** | `/dashboard/hubs/*`, `/calendar/$eventId`, `/tickers/$symbol`, `/explorer`, `/chat`, `/crypto`, `/finance`, `/academy`, `/default`, `/$` | `frontend/src/routes/(main)/dashboard/` | Authenticated |

- **Asset Terminal (`/dashboard/tickers/$symbol`, `/dashboard/hubs/$code`) — Stage 5.2:** Asset Header (`⋮`: MultiChart handoff, presets, reset) → `AssetWorkspaceBar` → Asset Intelligence | Chart Toolbar + `KLineChartPro` | DOM/Tick Tape → Bottom Dock. No standalone `WorkspaceToolbar`; MTF lives in Asset Intelligence «Технический анализ».

### Stage 5.3 coverage
Static TSX control inventory traversed all 129 route files plus shared TSX, including auth, dashboard, settings, popovers, Asset Terminal and MultiChart. Accounts and Asset Terminal received targeted changes. Static inspection cannot establish computed geometry, clipping, keyboard interaction, or coverage of every mounted state. Runtime coverage for these routes remains **BLOCKED**; use the matrix above and the checklist in TESTING_STANDARD.md.

## Stage 6 balance ledger

Account detail displays balance history for approved accounts. Journal and Asset Terminal use closing-execution boundaries. [Contract and rollout gates](./BALANCE_LEDGER.md)

The selected account on Accounts & Brokers includes Ledger delivery progress, durable checkpoint, gaps and a separate financial assessment. [Status contract](./BALANCE_LEDGER.md)

Account Details and the selected account on Accounts & Brokers use the same Balance Ledger history. Journal and Treasury expose that history for the selected account when reads are enabled. Portfolio uses the existing hub route and the ledger portfolio summary.

Accounts & Brokers includes one MT5 read-only form in Add Account. Select Exness and DEMO or REAL, then choose a result or enter an exact name. The form checks the server policy before accepting credentials and automatically assigns the connection to Native. The Inspector shows available lifecycle actions and exports a redacted active-session report. Server approval uses the separate administrator API. [Stage 7 Broker Directory](MT5_NATIVE_ACCOUNT_R4.md#broker-directory)

## Stage 7 monitoring

Accounts & Brokers exposes Monitoring Only lifecycle and history coverage in the existing inspector. Account Details uses the same account ID for ledger status and orders.

Add Account takes Broker, Server, Login and Investor Password. The server selector groups admitted entries by DEMO and REAL. Registration revalidates the selected catalog entry on the Backend. Journal, Treasury and Analytics refresh their existing account filters on account changes or session recovery. [Canonical account integration](MT5_NATIVE_ACCOUNT_UNIFIED_PRODUCTION_INTEGRATION.md)

Asset Terminal refreshes historical chart markers on committed account history. Analytics Overview and Execution Quality refresh their existing data sources when committed history changes or the account socket reconnects.

Asset Terminal draws current pending order levels in portfolio mode when Positions and Orders is enabled. The order overlay respects account selection and requires a current canonical Monitoring Only projection with a healthy account stream.

Add Account registers Monitoring Only connections by broker and server. A registration appears in the main table immediately under its connection UUID. When the backend links an account UUID, the table uses that ID and merges the connection with the canonical row. The selected connection stays open in the Inspector, including during collector assignment or a bootstrap failure.

After Disconnect, submitting Add Account for the same server, login, owner and mode restores the stopped registration and retains its existing history. The Native Inspector shows the most recent nonempty history observation alongside the latest observation when they differ.

An administrator can request deals for a completed UTC day from the selected active Native connection. The Inspector downloads the private JSON and compares it locally with the original MetaTrader 5 history report. [History export and statement format](MT5_NATIVE_PROTOCOL_CORE_COMPLETION.md#одна-операторская-сверка-за-8-декабря)

Accounts & Brokers uses the Terminal directory view for both assignment owners. Exness DEMO and REAL use the same read-only form. The account's verified type comes from the canonical account after the initial financial commit. [Native account integration](MT5_NATIVE_ACCOUNT_GATEWAY_RUNBOOK.md)

### Accounts & Brokers Native admission

The Native Inspector accepts 1–31 completed UTC days for diagnostic export, with Yesterday, Last 7 days, Last 30 days and custom ranges. Independent admission uses MT5 HTML reconciliation and the one-time MT5 script export. The Inspector displays the separate Trusted DEMO admission when a pilot profile applies. It distinguishes delivered history, an earlier gap awaiting retry and unverified archive depth. [Operator acceptance](MT5_NATIVE_ACCOUNT_UNIFIED_PRODUCTION_INTEGRATION.md)
