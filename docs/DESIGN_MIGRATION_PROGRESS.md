# Huseynovlar Terminal — Design Migration Progress & Handoff

**Current Stage:** Stage 1 / 4 — Design System Foundation (**COMPLETED — v1.3 NORMATIVE, READY FOR STAGE 2**)  
**Date:** 2026-12-08  
**Branch:** `main` (strict direct commits with `[skip ci]`, zero extra branches, zero PRs, zero production deploys)  
**Baseline SHA (Start of Stage 1):** `d3cf6743dfc1c9785d124f7eb19c5efb2916d325`  
**Last Implementation Commit SHA (Stage 1, v1.3):** `9a7892fc1b281c8b6d4d1faa10a8b935c6a66f0b`

> **IMPORTANT FOR STAGE 2/3/4 AGENTS — Normative Spec v1.3 Overrides:**
> 1. **Control & Input Heights (`40 / 36 / 32 / 24 px`):** Legacy v1.2 heights (`36 / 32 / 28 / 24 px`) are **REPLACED** by `--control-lg: 40px`, `--control-md: 36px`, `--control-sm: 32px`, `--control-xs: 24px` across buttons, inputs, selects, search, and `SegmentedControl` (`sm: 32px`, `xs: 24px`). Topbar (`44px`), PageHeader (`44px`), PageToolbar (`40px`, adapted padding for 32px controls), Sidebar (`216/48px`, row `32px`), Table rows (`30/24px`), Panel gap (`8px`), and fonts remain **UNCHANGED**. Actions inside table rows MUST use `xs` (`24px`) so rows never expand.
> 2. **Zero Empty Bottom Strips / Full Viewport Reach:** Never render non-functional empty bottom bars, reserve strips, decorative footers, or hardcoded `calc(100dvh - X)` gaps. AppShell fills `100%` of viewport height and the last active workspace block reaches the exact bottom edge. Use `StatusBar` (`26px`, range `24–28px`) ONLY when carrying real functional telemetry; empty `StatusBar` returns `null`.

---

## 1. Stage 1 Gate Status Summary

| Gate | Status | Evidence / Notes |
|---|---|---|
| **A. Pre-change Audit & Inventories** | **PASS** | [docs/ROUTE_COVERAGE_REGISTRY.md](./ROUTE_COVERAGE_REGISTRY.md), [docs/REQUIREMENTS_TRACEABILITY_MATRIX.md](./REQUIREMENTS_TRACEABILITY_MATRIX.md), [docs/TERMINAL_DESIGN_SYSTEM.md](./TERMINAL_DESIGN_SYSTEM.md) (v1.3) |
| **B. Foundation (Tokens, Themes, Inter, Formatters)** | **PASS** | `tokens.css` (v1.3 `40/36/32/24px`), `design-system/tokens/index.ts`, local Inter OFL (`/fonts/inter/*`), WCAG AA >= 4.5:1 verified in `design-system-foundation.test.ts` |
| **C. AppShell (Sidebar A, Topbar A, ProfilePopover, Appearance)** | **PASS (Code/Build)** | `TerminalShellLayout.tsx` (216/48px sidebar, 44px topbar, full-height stretch with zero bottom gap), `TerminalHeaderControls.tsx`, `account-switcher.tsx` (320px/6px), `AppearanceSettingsCard.tsx` wired into `/settings` |
| **D. Layout Engine & Workspace Manager** | **PASS** | `FixedLayout`, `AnalyticsLayout`, `MultiPaneLayout`, `DashboardLayout`, `StatusBar` (26px), `Splitter` (1px/6px), `useWorkspaceLayout`, `TerminalWorkspaceShell.tsx` (removed hardcoded `calc(100dvh-104px)` & `pb-2` bottom gap) |
| **E. CRUD / Modal / Inspector Foundation** | **PASS** | `RecordModal` (360/480/640/800, 6px, 44/56px), `RecordInspector` (360px resizable), `RecordEditor`, `useUnsavedChangesGuard`; normalized `TerminalModal` & `SplitViewInspector` |
| **F. Motion Foundation (MD §31.1–31.3)** | **PASS (Stage 1 Gate)** | Normative `--motion-*`/`--ease-*` tokens, `Standard/Fast/Reduced/Off` with OS `prefers-reduced-motion` precedence, removed button scale-on-press, removed financial count-up from `AnimatedNumber`, targeted surface theme crossfade (`<= 160ms`) |
| **Monitoring & Analytics First (MD §0.2)** | **PASS** | Zero manual BUY/SELL order forms exist (`MD §20 = NOT APPLICABLE`); zero new trading write paths added; backend/WSS/MT5/auth untouched |
| **Live Desktop Tauri Visual / Hardware FPS Capture** | **BLOCKED (Env)** | Headless Ubuntu 24.04 VM without Tauri desktop WebView or live backend; deferred to Stage 3 QA & Stage 4 Motion Profiling |

---

## 2. Implementation Commits (Stage 1 on `main`)

1. `c052535ecd16a596d3f2cf81090372feb7061602` — `feat(design-system): add local Inter font, centralized Light/Dark tokens, Motion Foundation, and Appearance preferences [skip ci]`
2. `01f85db8c6ba4dee6db429504955480f919f6b31` — `feat(design-system): add shared UI primitives, financial formatters, Layout Engine, Workspace store, and CRUD patterns [skip ci]`
3. `92b7e3693d76221ce18abb6d6f170ea44ece743e` — `feat(shell): normalize AppShell Sidebar/Topbar/ProfilePopover, PageHeader A, Appearance settings, and Stage 1 tests [skip ci]`
4. `7238fa13a80ee1eadacfdd226a34df5a780e5b74` — `docs(design-system): add Stage 1 handoff report in DESIGN_MIGRATION_PROGRESS.md [skip ci]`
5. `9a7892fc1b281c8b6d4d1faa10a8b935c6a66f0b` — `feat(design-system): adopt v1.3 control heights (40/36/32/24px), eliminate empty bottom strips, and add compact StatusBar [skip ci]`

---

## 3. Actual Architecture & Canonical Imports for Stage 2

All Stage 2 feature migrations MUST import from the single canonical barrel:
```ts
import {
  // Primitives
  TerminalButton, IconButton,
  TerminalInput, TerminalNumberInput, TerminalSearchInput, TerminalCheckbox, TerminalSwitch, FormField,
  PageTabs, SegmentedControl,
  Panel, PanelHeader, PanelFooter, ScrollArea,
  StatusIndicator, DataSourceStatus, EmptyState, ErrorState, StaleState, LoadingState,
  // Financial
  FinancialNumber, PriceDisplay, PnLDisplay, MetricGrid, MetricStrip,
  formatFinancialCurrency, formatSignedPnL, formatPrice, formatPercent, formatLots, formatVolume, formatLatency,
  formatTerminalDate, formatTerminalTime, MISSING_VALUE,
  // Layout Engine & Workspace Manager
  FixedLayout, AnalyticsLayout, MultiPaneLayout, DashboardLayout, WorkspaceToolbar, Splitter, useWorkspaceLayout,
  // CRUD Patterns
  RecordModal, RecordInspector, RecordEditor, useUnsavedChangesGuard,
  // Motion & Chart Adapters
  resolveEffectiveMotionMode, getMotionDurationMs, useEffectiveMotionMode, useAnimatedPresence,
  getChartPalette, getEChartsBaseTheme, getKLineChartThemeStyles,
  // Normalized Existing Core Components
  DataTable, PageHeader, ConfirmDialog, ContextMenu, DropSelect, TerminalModal, SplitViewInspector,
} from "@/design-system";
```

Full component catalog and prop reference: [docs/UI_COMPONENTS.md](./UI_COMPONENTS.md).

### Key Architectural Decisions
- **Local Inter Variable Font:** Bundled Cyrillic + Cyrillic-ext + Latin + Latin-ext `.woff2` (~177 KB total) + SIL OFL 1.1 `LICENSE.txt` in `frontend/public/fonts/inter/`; removed Google Fonts preconnect/IBM Plex Sans link from `__root.tsx`; switched default `PREFERENCE_REGISTRY.font` to `"inter"`.
- **Single Source of Visual Truth:** `frontend/src/styles/tokens.css` defines all normative MD §2 Light/Dark colors, geometry, typography, table density, and motion mode overrides. Legacy CSS variables (`--bg-canvas`, `--bg-panel`, `--bg-elevated`, `--bull`, `--bear`, `--dur-*`, `--ease-pro`) are aliased to normative tokens during Stage 2 transition and scheduled for removal in Stage 3.
- **Cross-Window Appearance Sync:** `preferences-store.ts` + `preferences-provider.tsx` synchronize `theme_mode`, `table_density`, `ui_scale`, `motion_mode`, and `quote_flash` via `ht_appearance_sync_v1` `storage` events without touching Tauri session or Lock/Unlock state.
- **Node ESM Test Compatibility:** Pure logic modules (`chart-theme.ts`, `motion.ts`, `preferences-config.ts`, `workspace-store.ts`) use relative `.ts` imports so both Vite and `node --experimental-strip-types --test` run cleanly.

---

## 4. Motion Inventory (Stage 1 Baseline for Stage 2 & Stage 4)

- **Centralized & Compliant:** `tokens.css` (`--motion-instant..price-flash`, `--ease-standard/enter/exit/layout`), `motion.ts` (`Standard/Fast/Reduced/Off` + OS override), `TerminalButton`, `FormControls`, `PageTabs`, `SegmentedControl`, `RecordModal`, `RecordInspector`, `TerminalModal`, `SplitViewInspector`, `AnimatedNumber` (count-up removed), `theme-utils.ts` (targeted surface crossfade <= 160ms).
- **Legacy Animations Deferred to Stage 2 / Stage 4 Cleanup:**
  - `animate-pulse` occurrences in `KLineChartPro.tsx` (lines 2664, 2671), `InteractiveChartCanvas.tsx` (812), `AuthShowcasePanel.tsx` (101), `TerminalSkeleton.tsx` (310), `popover.tsx` (626).
  - `transition-all` occurrences in `SquarifiedTreemap.tsx` (322), `OrderBookAndTicks.tsx` (694), `pip.tsx` (310), and unmodified `components/ui/*` shadcn wrappers.
  - Legacy keyframes in `styles/motion.css` (`ht-bar-grow`, `ht-shimmer`, `ht-marquee` in `TerminalTickerTape.tsx`).
  - Hardware 60/120Hz frame-interval & Long Tasks profiling (deferred to Stage 4).

---

## 5. Verification Results (Stage 1)

| Command | Exit Code | Result |
|---|---|---|
| `npm run lint:safety` (in `frontend/`) | `0` | **PASS** — Checked 374 files in 530ms, 0 errors |
| `npm run typecheck` (in `frontend/`) | `0` | **PASS** — `tsc --noEmit`, 0 errors |
| `npm run build:vite` (in `frontend/`) | `0` | **PASS** — Client (24.71s) + SSR + Nitro (4.06s) built cleanly |
| `node --experimental-strip-types --test src/__tests__/design-system-foundation.test.ts ...` (12 test files) | `0` | **PASS** — **45/45 tests passed, 0 failed** (12 suites) |
| `market-data-v2.test.ts` | N/A | All 14 subtests passed after guarding `document.cookie` in `terminal-store.ts`, but test file leaves an open Node timer handle (pre-existing) |

---

## 6. Exact Next Steps for Stage 2 (Chat 2/4 — Page Migration)

1. Verify `git pull --ff-only origin main` and confirm `HEAD` matches Stage 1 push.
2. Migrate **Core Trading** pages (Stage 6 of MD §26): `/portfolio`, `/accounts`, `/markets/$symbol` (`AssetTerminalView` with independent Watchlist/DOM/Tape/Positions hide/resize/Focus), `/treasury`, `/robots`, `/journal`, `/infrastructure` & `/dashboard/containers`, `/dashboard` (DashboardLayout).
3. Migrate **Analytics** pages (Stage 7 of MD §26): `/analytics`, `/macro`, `/commodities`, `/ownership`, `/valuation`, `/onchain`, `/options`, `/diversification`, `/seasonality`, `/stat-arb`, `/calendars`, `/news`, `/research/*`, `/markets`, `/briefs`, `/dividends`, `/alerts`, `/calculators`, `/console`.
4. Migrate **Specialized & Secondary** views (Stage 8 of MD §26): `/multichart` (Single/Split/Multi/Focus + Named Presets), `/heatmap`, `/bmap`, `/settings` (full MultiPane layout), `/auth/v2/login`, `LockScreenOverlay`, `/pip`, `/popover`, `/dashboard/*` sub-routes.
5. Eliminate legacy `animate-pulse`, `transition-all`, and raw hardcoded hex colors across migrated pages, consuming `@/design-system` tokens & motion helpers.
6. Update `docs/ROUTE_COVERAGE_REGISTRY.md`, `docs/REQUIREMENTS_TRACEABILITY_MATRIX.md`, and `docs/DESIGN_MIGRATION_PROGRESS.md` before pushing to `main` with `[skip ci]`.
