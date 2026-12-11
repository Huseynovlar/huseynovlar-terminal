# Huseynovlar Institutional Terminal UI — Component Catalog (v1.0, rev 1.4)

**Canonical Import Path:** `import { ... } from "@/design-system";`  
**Normative Specification:** [`docs/TERMINAL_DESIGN_SYSTEM.md`](./TERMINAL_DESIGN_SYSTEM.md) (**v1.0, rev 1.4**)  
**Verified Reference Templates:** `frontend/src/design-system/examples/ReferenceTemplates.tsx` (8 compilable templates)

> **v1.4 Normative Scale:** Control & input heights are strictly **`40 / 36 / 32 / 24 px`** (`--control-lg: 40px`, `--control-md: 36px`, `--control-sm: 32px`, `--control-xs: 24px`). Primary `PageTabs` sit on a full-width white surface (`--bg-surface`, `40px` height, `32px` tabs, solid blue `#2563EB` active tab with white text). `SegmentedControl` uses `--bg-toolbar` track (`32px` standard / `24px` micro, solid blue active). Table pagination uses `--bg-surface` (`36px` height, `24px` controls, `25/50/100`).

---

## 1. Tokens & Theme System (`frontend/src/styles/tokens.css`)
- **Typed Exports (`@/design-system`):** `LIGHT_PALETTE`, `DARK_PALETTE`, `GEOMETRY_TOKENS`, `MOTION_DURATION_MS`, `MOTION_EASING`, `MOTION_GEOMETRY`, `contrastRatio`, `hexToRgb`, `relativeLuminance`.
- **Fonts:** Local variable `Inter` (`/fonts/inter/font.css`, SIL OFL 1.1) for UI & `.financial-number` (`tabular-nums lining-nums`); `IBM Plex Mono` for technical logs/code only.
- **Themes:** Light (`#E9EEF5` workspace / `#FFFFFF` surface / `#F1F4F8` toolbar / `#C9D4E2` border), Dark (`#10151D` / `#171E28` / `#202936` / `#303C4C`), System (auto-syncs OS + Tauri + cross-window).

---

## 2. Motion Foundation (MD §31 — [`docs/MOTION_SYSTEM.md`](./MOTION_SYSTEM.md))
- **CSS Variables:** `--motion-instant` (0ms), `--motion-micro` (80ms), `--motion-fast` (120ms), `--motion-standard` (160ms), `--motion-panel` (200ms), `--motion-workspace` (240ms), `--motion-price-flash` (300ms); `--ease-standard`, `--ease-enter`, `--ease-exit`, `--ease-layout`.
- **Zero-Reflow Price Flash:** Twin keyframes `.ht-tick-up` / `.ht-tick-up-alt` and `.ht-tick-down` / `.ht-tick-down-alt` (used by `LivePriceCell` & `PriceDisplay`, zero `offsetWidth` forced reflow, disabled automatically when `data-quote-flash="off"` or in `reduced`/`off` modes).
- **JS Helpers (`@/design-system`):** `resolveEffectiveMotionMode`, `getMotionDurationMs`, `applyMotionModeToDom`, `isQuoteFlashEnabled`, `observeResizeRaf`, `useEffectiveMotionMode`, `useAnimatedPresence`, `getEChartsAnimationOption`.

---

## 3. UI Primitives (v1.4: 40 / 36 / 32 / 24 px)

| Component | Exact Key Props | Spec Reference |
|---|---|---|
| `TerminalButton` | `variant` (`primary\|secondary\|ghost\|destructive\|trading-buy\|trading-sell`), `size` (`lg` 40 / `md` 36 / `sm` 32 / `xs` 24), `loading`, `leftIcon`, `rightIcon` | MD v1.4 §1.1 |
| `IconButton` | `label` (required a11y + tooltip), `icon`, `size` (`lg\|md\|sm\|xs`), `variant`, `active`, `loading` | MD v1.4 §1.1 |
| `TerminalInput`, `TerminalNumberInput`, `TerminalSearchInput` | `size` (`lg` 40 / `md` 36 / `sm` 32 / `xs` 24), `invalid`, `suffix` (`NumberInput`), `value` + `onChange(string)` (`SearchInput`) | MD v1.4 §1.1 |
| `TerminalCheckbox`, `TerminalSwitch`, `FormField` | 14×14 checkbox (`indeterminate`), 30×16 switch (`checked`, `onChange`), `FormField` (`label`, `htmlFor`, `error`, `hint`) | MD §5 |
| `PageTabs` | `items`, `value`, `onChange`, `variant` (`"page"` 40px / 32px tabs / Inter `11px`, `"panel"` 32px / 24px tabs / Inter `10px`), `fullWidth` — borderless/shadowless container embedded in unified white `PageHeader` `toolbar` (thin top divider, zero gap, solid blue active tab with white text `600`, transparent inactive `500`, `focus-visible` ring preserved) | MD v1.4 §1.1, §6 |
| `SegmentedControl` | `items`, `value`, `onChange`, `size` (`sm` 32px / `11px`, `xs` 24px / `10px`), `equalWidth` — `--bg-toolbar` track, solid blue active (`600`, inactive `500`) | MD v1.4 §1.1 |
| `Panel`, `PanelHeader`, `PanelFooter`, `ScrollArea` | `Panel` (`docked`, `padded`, `scrollable`); `PanelHeader` (`title`, `icon`, `meta`, `actions`, `focused`, `onToggleFocus`, `onClose`); `ScrollArea` (`axis`) | MD §3, §10, §12 |
| `StatusIndicator`, `DataSourceStatus` | 6px dot (zero pulse), 11 MD §16 states (`LIVE`, `DELAYED`, `SNAPSHOT`, `LATEST_RELEASE`, `HISTORICAL`, `DERIVED`, `ESTIMATED`, `STALE`, `UNAVAILABLE`, `MARKET_CLOSED`, `NO_DATA`) | MD §15, §16 |
| `isLiveDataFresh`, `resolveLiveFreshnessState` | Pure freshness helpers (`DEFAULT_LIVE_FRESHNESS_MS = 30_000`): requires BOTH `connected === true` AND recent `lastUpdatedAt` for `LIVE` | MD §16 |
| `EmptyState`, `ErrorState`, `StaleState`, `LoadingState` | `StaleState` (`updatedAt`, `onRefresh`, `message`); preserves last known values without fake zeros | MD §15 |

---

## 4. Financial Components & Formatters

- **Formatters:** `formatFinancialCurrency`, `formatSignedPnL`, `formatPrice`, `formatPercent`, `formatLots`, `formatVolume`, `formatLatency`, `formatTerminalDate`, `formatTerminalTime`, `MISSING_VALUE` (`"—"`).
- **Display:** `FinancialNumber`, `PriceDisplay` (`value`, `precision`, `flash`), `PnLDisplay` (`value`, `currency`).
- **KPIs:** `MetricGrid` (Variant B — `items`, `columns`), `MetricStrip` (Variant C — compact Topbar/workspace strip).

---

## 5. Layout Engine & Workspace Manager

- **Layouts:** `FixedLayout` (`header`, `kpi`, `toolbar`, `inspector`, `children`), `AnalyticsLayout` (`header`, `tabs`, `filters`, `children`), `MultiPaneLayout` (`header`, `toolbar`, `docked`, `children`), `DashboardLayout` (`header`, `toolbar`, `children`).
- **StatusBar:** `StatusBar` (`left`, `right` — 26px; returns `null` when empty).
- **Splitter:** `Splitter` (`orientation`, `value`, `min`, `max`, `defaultSize`, `reverse`, `onResize`, `onCommit`, `onReset`).
- **WorkspaceToolbar:** `WorkspaceToolbar` (`mode?`, `onModeChange?`, `panels`, `onTogglePanel`, `focusedPanelId`, `onFocusChart?`, `onExitFocus`, `extraActions?`, `presets`, `activePresetId`, `onSelectPreset`, `onSavePreset`, `onResetLayout`) — compact `IconButton` panel toggles (`intelligence` / `microstructure` / `dock`), Chart Focus/Restore, optional `MultiChart` handoff action, and anchored Popover preset naming.
- **AssetIntelligencePanel:** `frontend/src/components/terminal/AssetIntelligencePanel.tsx` — left-pane `240px` institutional analytics panel for Asset Terminal (8 collapsible real-data blocks: Market Snapshot, Volatility/ATR, Technical Analysis + MTF matrix, Key Levels EA+S/R, Trading Robot, Exposure, Upcoming Economic Events, Instrument Specification; asset-class aware, independent vertical scroll, matching skeleton).
- **State Hook:** `useWorkspaceLayout(scope, defaultPanels, defaultMode)` → `{ state, setMode, togglePanel, commitPanelSize, resetPanelSize, focusPanel, savePreset, selectPreset, deletePreset, resetLayout }` (includes safe migration of legacy `watchlist` → `intelligence` and `multi` → `split` on `asset-terminal-*` preserving custom user presets).

---

## 6. CRUD, Modal & Inspector Patterns

- `useUnsavedChangesGuard(isDirty)` — protects against accidental discard.
- `RecordModal` (`open`, `onClose`, `title`, `width: sm|md|lg|xl`, `isDirty`, `submitting`, `serverError`, `onSubmit`).
- `RecordInspector` (`open`, `onClose`, `title`, right-docked 360px resizable via `Splitter`).
- `RecordEditor` (`title`, `isDirty`, `onCancel`, `onSave`, `children`).

---

## 7. Shared Core Components, Skeleton System & Chart Adapters (Re-exported from `@/design-system`)

- **Core:** `DataTable` (MD §7 `30px` standard / `24px` compact, virtualized for 10k+ rows, `32px` toolbar controls), `PageHeader` (Variant A, 44px, `showAiButton = false` by default — single global `AI Сводка` in Topbar), `SegmentedTabs`, `DropSelect`, `ConfirmDialog`, `ContextMenu`, `FreshnessBadge`, `LastUpdatedMeta`, `LivePriceCell`, `TerminalModal`, `SplitViewInspector`, `AssetIcon`, `UserAvatar`.
- **Unified Skeleton System (Stage 5):** `RouteSkeleton`, `resolveRouteSkeletonKind`, `DashboardSkeleton`, `AssetTerminalSkeleton`, `MultiChartSkeleton`, `FixedTableSkeleton`, `AnalyticsSkeleton`, `MapSkeleton`, `TreemapSkeleton`, `InspectorSkeleton`, `FormSkeleton`, `TableSkeleton`, `ChartSkeleton`, `KpiGridSkeleton`, `TerminalSkeleton`.
- **Shell Templates:** `TerminalPageShell`, `SettingsPageShell`, `TerminalWorkspaceShell`.
- **Chart Adapters:** `getChartPalette`, `getEChartsBaseTheme`, `getKLineChartThemeStyles`, `getResolvedThemeMode`.

---

## 8. Stage 3 Legacy CSS Alias Cleanup Status

- **Deleted (0 consumers anywhere):** `--bg-input`, `--bull-bg`, `--bear-bg`, `--dur-press`, `--dur-fast`, `--dur-normal`, `--dur-drawer`, `--dur-exit`, `--dur-flash`.
- **Feature Code Consumers:** **0** remaining across all routes, framework, and feature components (enforced by `stage3-audit-and-governance.test.ts`).
- **Shadcn `components/ui/` Compatibility Bridge Only (forbidden in feature code):** `--bg-canvas`, `--bg-panel`, `--bg-elevated`, `--border-strong`, `--text-muted`, `--bull`, `--bear`, `--accent-amber`, `--accent-blue`, `--ease-pro` remain mapped in `tokens.css` solely for untouched shadcn wrappers in `frontend/src/components/ui/`.

- **AssetWorkspaceBar (Stage 5.2):** `AssetWorkspaceBar` (`accounts`, `robots`, `selectedAccountId`, `onSelectAll`, `onSelectAccount`, `onOpenHud`, `panels`, `onTogglePanel`, `focusedPanelId`, `onFocus`, `onExitFocus`) — 40px unified Asset Terminal row. `WorkspaceToolbar` is no longer rendered on Asset Terminal (kept for other pages). `AssetIntelligencePanel` additionally takes `lastTickAt`, `lastTickTimeMs`, `feedHealth`, `timeframe`, is `React.memo`, and shows LIVE/STALE/SNAPSHOT in the header meta.

Accounts and external accounts share the 32px segmented archive filter. A 32px chart toolbar contains 24px tools. Named workspace edits are compared to the saved mode, visibility and sizes; focusing a pane does not change that comparison.

## Stage 6 balance ledger

AccountBalanceLedger renders masked native values, revision-fenced pages and a step chart with segment breaks. [Contract and rollout gates](./BALANCE_LEDGER.md)

LedgerSyncPanel lives in the existing Accounts & Brokers inline details. It displays confirmed broker-time intervals, exact masked amounts and a reason for incomplete financial verification. It refreshes only for the selected account.

AccountBalanceLedger is reused in account details, Accounts & Brokers, Treasury and Journal. Shared ledger columns include the verification status in displays and exports. Account price snapshots do not reset ledger pagination.

## Stage 7 monitoring

`MonitorRegistrationForm` uses the existing form controls for Broker, Server, Login and Investor Password. `MonitorConnectionInspector` shows the admitted history interval, any earlier gap, and the unverified archive boundary. `MonitorHistoryExport` displays the active admission method and keeps the operator reference submission in the independent flow. [Terms and acceptance](MT5_NATIVE_ACCOUNT_UNIFIED_PRODUCTION_INTEGRATION.md)

MonitorRegistrationForm registers a read-only connection in Add Account. MonitorConnectionInspector shows the backend phase, diagnostics, status receipt time, financial update time, investor access, source selection and history coverage. Lifecycle controls require administrator access. LedgerSyncPanel displays delivery and financial reconciliation when the canonical account is available. DataTable adds new default-visible columns to existing preferences and keeps the visibility of previously configured columns.

Journal, Treasury, chart markers and financial KPI formatters display a dash for an unavailable historical USD amount. Journal round trips and treasury operations retain the native currency for inspection.

KLineChartPro coalesces committed account history invalidations and re-reads the active marker range. ExecutionQualityPanel refreshes its existing report after relevant committed history and socket reconnect.

KLineChartPro displays active pending-order price levels in the portfolio chart beside open positions. The shared toggle controls both. Pending levels use dashed primary-token badges and follow the account, broker symbol and current transport freshness.

MonitorConnections renders broker, environment and exact-server selection with automatic validation. The Inspector displays server availability, broker sign-in, Investor Mode, diagnostic observation, financial admission and history sync separately. It enables lifecycle actions using the Backend response. Disconnect requires confirmation and clears the password. Delete confirms removal or archive after disconnect. Labels are localized in Russian, English and Azerbaijani. [Stage 7 Broker Directory](MT5_NATIVE_ACCOUNT_R4.md#broker-directory)

The Native report shows when the independent source is unconfigured and identifies a separate nonempty history observation when available. The Inspector and administrator export show deal type counts and observation bounds with the existing redacted report. [Native protocol evidence](MT5_NATIVE_PROTOCOL_CORE_COMPLETION.md)


The monitoring directory hook uses the Terminal view of the existing collection. It merges a verified DEMO or REAL account by canonical UUID. A registration awaiting verified identity has a nullable account type and no financial projection. [Monitoring API](DATA_INTEGRATION.md)

`useTradingAccountOptions` serves the Journal, Treasury and Analytics account filters from the canonical account list. It refreshes on `entity.changed` for accounts and on `welcome`, scopes each request to the selected environment and cancels obsolete requests. [Monitoring API](DATA_INTEGRATION.md)

### Native history and financial admission

`MonitorHistoryExport` compares original MT5 history HTML or textual SpreadsheetML with an account-scoped UTC range. Yesterday, the last 7 days and the last 30 days end before the current UTC day. Custom ranges follow the same 31-day limit as the API. Comparison keeps deal tickets as strings and flags missing amounts. The administrator can submit separate financial admission evidence. Journal shows unavailable strategy attribution as a missing value. [Operator acceptance](MT5_NATIVE_PROTOCOL_CORE_COMPLETION.md#единая-приёмка-в-terminal)
