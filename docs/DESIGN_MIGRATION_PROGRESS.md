# Huseynovlar Terminal — Design Migration Progress & Handoff

**Current Stage:** Stage 2 / 4 — Full Terminal UI Migration (**COMPLETED — v1.3 NORMATIVE + COMPLETENESS AUDIT + UI COPY STANDARD + DOCS CLEANUP, READY FOR STAGE 3**)  
**Date:** 2026-12-08  
**Branch:** `main` (strict direct commits with `[skip ci]`, zero extra branches, zero PRs, zero production deploys)  
**Stage 1 Baseline SHA:** `d3cf6743dfc1c9785d124f7eb19c5efb2916d325`  
**Stage 2 Baseline SHA:** `0f285b5`  
**Last Implementation Commit SHA (Stage 2):** `bdeade34bf87ddd0a851d7349334152a67b30852`

> **Normative Spec v1.3 + UI Copy Standard Invariants:**
> 1. **Control & Input Heights (`40 / 36 / 32 / 24 px`):** `--control-lg: 40px`, `--control-md: 36px`, `--control-sm: 32px`, `--control-xs: 24px`. `30px` is restricted strictly to `SegmentedTabs size="toolbar"` / `PageTabs` inside 40px `PageToolbar` (MD §6). Topbar (`44px`), PageHeader (`44px`), PageToolbar (`40px`), Sidebar (`216/48px`, row `32px`), Table rows (`30/24px`), Panel gap (`8px`).
> 2. **Zero Empty Bottom Strips / Full Viewport Reach:** Zero page-level `h-[calc(100vh-X)]` / `h-[calc(100dvh-X)]` hacks remain across `frontend/src/routes/`. AppShell + Layout templates fill 100% of viewport height with explicit inner `scroll-owner` and zero double scrollbars (`has-data-[layout-kind]:overflow-hidden`).
> 3. **UI Copy & Content Standard ([docs/UI_COPY_STANDARD.md](./UI_COPY_STANDARD.md)):** Zero marketing subtitles, zero AI-template fluff, zero technical `/ws/...` URLs in UI headers, zero static `LIVE` badges on unauthenticated or non-live views.

---

## 1. Stage 2 Gate Status Summary

| Gate | Status | Evidence / Notes |
|---|---|---|
| **A. Pre-change Sync & Stage 1 Audit** | **PASS** | Synced `main` (`0f285b5`), verified Stage 1 foundation (`lint:safety`, `typecheck`, 45/45 tests). |
| **B. Core, Analytics & Secondary Page Migration** | **PASS (Shell + Core/Workspace)** / **PARTIAL (234 inline `h-7` controls in secondary routes deferred to Stage 3)** | Migrated `TerminalPageShell`, `SettingsPageShell`, `TerminalShellLayout`, `AppSidebar` (44px header, scroll-owner + `pb-2`, compact footer), `SegmentedTabs` (`24/32/36px` + `toolbar: 30px`), `DropSelect` (`40/36/32/24px`), Dashboard, Accounts, Robots, Containers, Journal, Treasury, Infrastructure, Multi-Chart, Treemap/Heatmap, BMAP Global Map, Console, News, Auth/Login, LockScreen, 404/RootError/Unauthorized, PiP, Popover. Full route table in [docs/ROUTE_COVERAGE_REGISTRY.md](./ROUTE_COVERAGE_REGISTRY.md). |
| **C. Asset Terminal & Multi-Chart Workspace Manager (MD §12)** | **PASS** | `TerminalWorkspaceShell.tsx` + `AssetTerminalView.tsx` wired with `useWorkspaceLayout` + `WorkspaceToolbar`: independent Watchlist (left), DOM/Tick Tape (right), and Bottom Dock hide/show/resize, Single/Split/Multi, transient Focus Mode for ANY panel (including non-first) with `Esc` restore, Named Presets, and zero `KLineChartPro` unmount (verified in `stage2-workspace-and-freshness.test.ts`). |
| **D. UI Copy & Content Standard + `LIVE` Freshness Audit** | **PASS** | Created [docs/UI_COPY_STANDARD.md](./UI_COPY_STANDARD.md); cleaned subtitles, `/ws/ai`, `ru.ts` `brandSubtitle`, `profile/route.tsx`, `AuthShowcasePanel.tsx` (removed static `LIVE`), and gated `InteractiveChartCanvas.tsx` `LIVE` tooltip strictly on `livePrice !== null`. |
| **E. Motion System Adoption (MD §31)** | **PASS (Stage 2 Gate)** | Zero `animate-pulse`, zero `transition-all`, and zero `active:scale-` remain anywhere outside untouched `components/ui/` shadcn wrappers. Enforced **0ms instant unlock** in `LockScreenOverlay.tsx`; normalized `.ht-tab-panel-enter` & `.ht-chart-reveal` in `motion.css` to `--motion-fast` (120ms) / `--motion-distance-xs` (4px). |
| **F. Documentation Cleanup (`docs/`)** | **PASS** | Created [docs/README.md](./README.md) catalog; migrated unique future specs (Rule «29 000» & `ExnessPanelHook.mqh` v2) from obsolete `docs/HANDOFF_NEXT_CHAT.md` into `docs/ROADMAP_TODO.md` and deleted `docs/HANDOFF_NEXT_CHAT.md`; aligned `docs/ARCHITECTURE.md`, `docs/ROADMAP_TODO.md`, and `frontend/AGENTS.md` with v1.3; preserved all future specs (`ROADMAP_TODO.md`, `market-data-v2/*`, `MT5_AND_KEYS_GUIDE_RU.md`, `market-data-engine-v2-runbook.md`). |
| **Monitoring & Analytics First (MD §0.2)** | **PASS** | Zero manual BUY/SELL order forms or new trading write paths added (`MD §20 = NOT APPLICABLE`). Backend, WSS, MT5 Bridge, Kill Switch, and auth contracts untouched. |
| **Live Desktop Tauri Visual / Playwright E2E / Hardware FPS** | **BLOCKED (Env)** | Headless Ubuntu 24.04 VM without Tauri desktop WebView, Playwright frontend suite, or live PostgreSQL/Redis backend; deferred to Stage 3 visual QA & Stage 4 Motion Profiling. |

---

## 2. Implementation Commits (Stage 1 & Stage 2 on `main`)

### Stage 1 (Foundation)
1. `c052535ecd16a596d3f2cf81090372feb7061602` — `feat(design-system): add local Inter font, centralized Light/Dark tokens, Motion Foundation, and Appearance preferences [skip ci]`
2. `01f85db8c6ba4dee6db429504955480f919f6b31` — `feat(design-system): add shared UI primitives, financial formatters, Layout Engine, Workspace store, and CRUD patterns [skip ci]`
3. `92b7e3693d76221ce18abb6d6f170ea44ece743e` — `feat(shell): normalize AppShell Sidebar/Topbar/ProfilePopover, PageHeader A, Appearance settings, and Stage 1 tests [skip ci]`
4. `7238fa13a80ee1eadacfdd226a34df5a780e5b74` — `docs(design-system): add Stage 1 handoff report in DESIGN_MIGRATION_PROGRESS.md [skip ci]`
5. `9a7892fc1b281c8b6d4d1faa10a8b935c6a66f0b` — `feat(design-system): adopt v1.3 control heights (40/36/32/24px), eliminate empty bottom strips, and add compact StatusBar [skip ci]`
6. `0f285b5` — `docs(design-system): record v1.3 control heights (40/36/32/24px) and bottom-layout rule in DESIGN_MIGRATION_PROGRESS.md [skip ci]`

### Stage 2 (Full Terminal UI Migration + UI Copy Standard + Docs Cleanup + Completeness Audit)
7. `fc8d5fd89491099c5efa80f33947424ddd154df5` — `feat(ui): complete Stage 2 terminal UI migration, Asset Terminal workspace manager, v1.3 layout/motion adoption, and UI copy cleanup [skip ci]`
8. `9e5f98be0ade5cd5d940b19bda85648c5654c6aa` — `docs: add UI_COPY_STANDARD & docs catalog, update Stage 2 registries, and align ROADMAP/ARCHITECTURE with v1.3 [skip ci]`
9. `b71a462f08cdaf0d5d270a2827eff8f35dafc18e` — `docs(design-system): add Stage 2 handoff, UI copy audit, motion inventory, and docs cleanup report [skip ci]`
10. `bdeade34bf87ddd0a851d7349334152a67b30852` — `fix(ui): enforce v1.3 40/36/32/24px on SegmentedTabs/DropSelect, fix Sidebar header/scroll/footer, gate LIVE strictly on live data, and add Stage 2 tests [skip ci]`

---

## 3. Motion Inventory (Stage 2 Updated Baseline for Stage 3 & Stage 4)

- **Resolved in Stage 2 (0 remaining outside untouched `components/ui/`):**
  - Removed `animate-pulse` from `KLineChartPro.tsx`, `InteractiveChartCanvas.tsx`, `AuthShowcasePanel.tsx`, `TerminalSkeleton.tsx`, and `popover.tsx`.
  - Removed `transition-all` from `SquarifiedTreemap.tsx`, `OrderBookAndTicks.tsx`, and `pip.tsx` (replaced with targeted `transition-colors` / `transition-[width]` + `--motion-micro`/`--motion-fast`).
  - Removed forbidden `active:scale-*` button scale-on-press from `SegmentedTabs.tsx`, `accounts/index.tsx`, `robots/index.tsx`, `ExternalBrokerAccountsSection.tsx`, `DropSelect.tsx`, `root-error.tsx`, and `global-map/index.tsx`.
  - Enforced strictly `0ms` instant unlock in `LockScreenOverlay.tsx` (removed 220ms `setTimeout` delay).
  - Normalized `.ht-tab-panel-enter` and `.ht-chart-reveal` in `styles/motion.css` to `--motion-fast` (`120ms`) and `--motion-distance-xs` (`4px`).
- **Deferred to Stage 3 / Stage 4:**
  - Untouched shadcn wrappers in `frontend/src/components/ui/*` (per `frontend/AGENTS.md` rule not to modify `src/components/ui/`).
  - Legacy CSS variable aliases (`--bg-canvas`, `--bg-panel`, `--bg-elevated`, `--dur-*`, `--ease-pro`, etc.) and 234 remaining inline `h-7` (28px) secondary controls across analytics/sub-entity routes scheduled for Stage 3 audit cleanup.
  - Hardware 60/120Hz frame-interval, Long Tasks, and 10k+ row stress profiling (Stage 4).

---

## 4. Documentation Cleanup Report (Stage 2)

| Action | File(s) | Reason / Details |
|---|---|---|
| **Deleted** | `docs/HANDOFF_NEXT_CHAT.md` | Obsolete temporary handoff from Nov 2026 M1–M6 overhaul. Unique future specs (Rule «29 000» & `ExnessPanelHook.mqh` v2) were first migrated into `docs/ROADMAP_TODO.md` before deletion. Verified zero remaining references in code/CI/docs. |
| **Created** | `docs/UI_COPY_STANDARD.md` | Normative UI Copy & Content Standard (RU/EN) for all current & future pages. |
| **Created** | `docs/README.md` | Complete catalog of all active documentation in `docs/`, purpose, and status. |
| **Updated / Merged** | `docs/ROADMAP_TODO.md` | Migrated Rule «29 000» and `ExnessPanelHook.mqh` v2 specs into v3.0 backlog; aligned design standard note to v1.3. |
| **Updated** | `docs/ARCHITECTURE.md` | Updated visual standard note from legacy `tangerine`/`floating` to Institutional Terminal UI v1.0 (rev 1.3). |
| **Updated** | `docs/ROUTE_COVERAGE_REGISTRY.md`, `docs/REQUIREMENTS_TRACEABILITY_MATRIX.md`, `docs/UI_COMPONENTS.md`, `docs/DESIGN_MIGRATION_PROGRESS.md`, `frontend/AGENTS.md` | Updated with complete Stage 2 coverage, traceability, shell templates, UI Copy Audit, and handoff. |
| **Preserved (Future Specs & Ops)** | `docs/TERMINAL_DESIGN_SYSTEM.md` (v1.3), `docs/MT5_AND_KEYS_GUIDE_RU.md`, `docs/market-data-engine-v2-runbook.md`, `docs/market-data-v2/MARKET_DATA_V211_ULTRA_LOW_LATENCY.md` | Active normative specs, operational guides, and future architecture specifications preserved untouched. |
| **Needs Additional Review (Stage 3)** | Root `PROJECT.md`, `TEST_INFRA.md` | Historical M1–M6 project & test infrastructure docs; left intact in Stage 2 for Stage 3 final documentation review. |

---

## 5. Verification Results (Stage 2 Final)

| Command | Exit Code | Result |
|---|---|---|
| `npm run lint:safety` (in `frontend/`) | `0` | **PASS** — Checked 375 files, 0 errors |
| `npm run typecheck` (in `frontend/`) | `0` | **PASS** — `tsc --noEmit`, 0 errors |
| `npm run build:vite` (in `frontend/`) | `0` | **PASS** — Client + SSR + Nitro built cleanly |
| `node --experimental-strip-types --test $(ls src/__tests__/*.test.ts \| grep -v market-data-v2.test.ts)` (13 test files) | `0` | **PASS** — **49/49 tests passed, 0 failed** (14 suites, incl. `stage2-workspace-and-freshness.test.ts`) |
| Static `rg` motion & viewport audit | `0` | **PASS** — 0 `animate-pulse`, 0 `transition-all`, 0 `active:scale-` (outside `components/ui/`), 0 page-level `h-[calc(100d?vh-...)]` |
| Frontend Playwright E2E / Backend `test_e2e_full_journey.py` / Live Tauri WebView | — | **BLOCKED (Env)** — No frontend Playwright suite in repo; backend E2E requires live PostgreSQL/Redis; Tauri WebView unavailable in headless VM |

---

## 6. Exact Next Steps for Stage 3 (Chat 3/4 — Full Design Audit & QA)

1. Sync `main` (`git pull --ff-only origin main`) and verify remote `HEAD` against this Stage 2 handoff.
2. Convert the remaining **234 inline `h-7` (28px)** secondary inputs/buttons inside analytics & sub-entity routes (`calculators.tsx`, `dividends.tsx`, `valuation.tsx`, `seasonality.tsx`, `diversification.tsx`, etc.) to v1.3 `h-[var(--control-sm)]` (`32px`) or `h-[var(--control-xs)]` (`24px` inside table rows).
3. Perform full visual & accessibility QA (Light/Dark, RU/EN, 1280×720 / 1920×1080 / 2560×1440 / 3440×1440, 150% UI Scale, keyboard navigation, Focus/Restore on non-first panels, and live runtime verification of `KLineChartPro` indicators/drawings/WSS).
4. Audit and retire remaining legacy CSS variable aliases (`--bg-canvas`, `--bg-panel`, `--bg-elevated`, `--dur-*`, `--ease-pro`) once all consumers are confirmed on normative tokens.
5. Capture baseline screenshots and prepare Stage 3 → Stage 4 Motion & Performance profiling handoff.
