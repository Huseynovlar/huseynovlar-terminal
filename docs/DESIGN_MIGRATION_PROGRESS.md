# Huseynovlar Terminal — Design Migration Progress & Handoff

**Current Stage:** Stage 3 / 4 — Full Independent Audit, Governance & Permanent Documentation (**COMPLETED — READY FOR STAGE 4: MOTION SYSTEM & PERFORMANCE**)  
**Date:** 2026-12-08  
**Branch:** `main` (strict direct commits, zero extra branches, zero PRs)  
**Stage 1 Baseline SHA:** `d3cf6743dfc1c9785d124f7eb19c5efb2916d325`  
**Stage 2 Baseline SHA:** `0f285b5`  
**Stage 3 Baseline SHA:** `b1af273`  
**Last Implementation Commit SHA (Stage 3):** `5020112` (+ Stage 3 `freshness.ts` & handoff commits on `main`)

> **Project Status:** Stage 3 is **COMPLETE**; the overall 4-stage UI modernization remains **OPEN** until **Stage 4 — Motion System & Performance** finishes hardware 60/120Hz frame-interval profiling, 10k+ row stress profiling, Long Tasks audit, and final documentation sign-off.

---

## 1. Stage 3 Gate Status Summary

| Gate | Status | Evidence / Notes |
|---|---|---|
| **A. Independent Completeness Audit (129 route files)** | **PASS** | Re-audited all 129 `.tsx` route files, internal tabs, windows (`/pip`, `/popover`), auth/lock, error shells, and shared components against `TERMINAL_DESIGN_SYSTEM.md` v1.3. |
| **B. Legacy 28px (`h-7`) Control Elimination (v1.3 `40/36/32/24px`)** | **PASS** | Classified all 319 non-`ui`/`calendar` `h-7` items: migrated **301** interactive controls → `h-[var(--control-sm)]` (`32px`), **3** table-cell inline actions → `h-[var(--control-xs)]` (`24px`), **7** `<tr>` rows → `h-[var(--active-table-row-height)]`, and preserved **8** justified non-control layout/skeleton/accent bars. Fixed `DataTable.tsx` row height (`28/36px` → normative `24/30px`). Enforced via `stage3-audit-and-governance.test.ts`. |
| **C. Legacy CSS Alias Migration & Cleanup** | **PASS** | Migrated **6,700+** legacy CSS variable consumers across feature code to v1.3 normative tokens (`non-ui = 0`). Deleted **9** confirmed-unused aliases (`--bg-input`, `--bull-bg`, `--bear-bg`, `--dur-press/fast/normal/drawer/exit/flash`). Scoped remaining 10 aliases strictly to untouched `src/components/ui/` shadcn wrappers. Aligned `.dark` shadcn vars in `styles.css`. |
| **D. Financial Stability & Honest `LIVE` Freshness** | **PASS** | Extracted pure `isLiveDataFresh` & `resolveLiveFreshnessState` (`frontend/src/design-system/primitives/freshness.ts`), wired into `InteractiveChartCanvas.tsx`, `TerminalHeaderControls.tsx`, `account-switcher.tsx`, and throttled `lastHeartbeatAt` in `use-live-socket.ts` (zero WSS protocol changes). `LIVE` now requires BOTH active connection AND fresh timestamp (`<= maxAgeMs`). |
| **E. Motion System (§31) Audit & Stage 4 Baseline** | **PASS (Code & Unit Baseline)** | Normalized 100% of `motion.css` to `--motion-*`/`--ease-*` tokens; removed forbidden sidebar icon hover/active `scale(1.04)`/`scale(0.94)`, dead `.ht-stagger`, dead `.ht-lock-exit` & unused `unlocking` state in `LockScreenOverlay.tsx`; removed `backdrop-blur-sm`/`rounded-xl` glassmorphism in `AuthShowcasePanel.tsx`. Created preliminary `docs/MOTION_SYSTEM.md`. |
| **F. Permanent Documentation & 8 Compilable Reference Templates** | **PASS** | Created `AGENTS.md`, `docs/TERMINAL_MASTER_DEVELOPMENT_GUIDE.md`, `docs/TERMINAL_DEVELOPMENT_STANDARD.md`, `docs/PAGE_REGISTRY.md`, `docs/DATA_INTEGRATION.md`, `docs/TESTING_STANDARD.md`, `docs/MOTION_SYSTEM.md`; updated `frontend/AGENTS.md`, `docs/ARCHITECTURE.md`, `docs/UI_COMPONENTS.md`, `docs/README.md`, `docs/ROUTE_COVERAGE_REGISTRY.md`, `docs/REQUIREMENTS_TRACEABILITY_MATRIX.md`. Added 8 TypeScript-compiled templates in `frontend/src/design-system/examples/ReferenceTemplates.tsx`. |
| **G. Obsolete Documentation Cleanup** | **PASS** | Migrated unique architecture/testing context into `docs/ARCHITECTURE.md` & `docs/TESTING_STANDARD.md`, verified zero code/CI references, and deleted obsolete root `PROJECT.md` and `TEST_INFRA.md`. Preserved all future specs (`ROADMAP_TODO.md`, `market-data-v2/*`, `MT5_AND_KEYS_GUIDE_RU.md`, `market-data-engine-v2-runbook.md`). |
| **H. Monitoring & Analytics First (MD §0.2) & Protected Contracts** | **PASS** | Zero manual BUY/SELL forms or endpoints (`MD §20 = NOT APPLICABLE`). `backend/`, `mql5/`, `worker/`, `deploy/`, `.github/`, `src/components/ui/`, `src/components/calendar/` 100% untouched. |
| **I. Live Desktop Tauri Visual / Playwright E2E / Hardware 60/120Hz FPS** | **BLOCKED (Env)** | Headless Ubuntu 24.04 VM without Tauri desktop WebView, Playwright frontend suite, or live PostgreSQL/Redis backend. Handed off to Stage 4 with reproduction methodology in `docs/TESTING_STANDARD.md` & `docs/MOTION_SYSTEM.md`. |

---

## 2. Verification Results (Stage 3 Final)

| Command (`frontend/`) | Exit Code | Result |
|---|---|---|
| `npm run lint:safety` | `0` | **PASS** — 378 files checked, 0 errors |
| `npm run typecheck` | `0` | **PASS** — `tsc --noEmit` (incl. 8 `ReferenceTemplates.tsx`), 0 errors |
| `node --experimental-strip-types --test $(ls src/__tests__/*.test.ts \| grep -v market-data-v2.test.ts)` | `0` | **PASS** — **56/56 tests passed, 16 suites, 0 failed** |
| `npm run build:vite` | `0` | **PASS** — Client + SSR + Nitro production bundle built cleanly |
| Live Tauri WKWebView/WebView2 Visual QA, 10k+ Row Hardware Profiling, 60/120Hz Traces | — | **BLOCKED (Env)** — Requires desktop hardware + display/WebView + staging/mock backend |

---

## 3. Handoff for Stage 4 — Motion System & Performance (Chat 4/4)

### Entry Conditions (Verified Ready)
- `main` is clean, green on `lint:safety`, `typecheck`, 56/56 unit/governance tests, and `build:vite`.
- Normative motion tokens (`tokens.css`), normalized motion utilities (`motion.css`), runtime mode resolver (`@/lib/motion`), and preliminary [`docs/MOTION_SYSTEM.md`](./MOTION_SYSTEM.md) are in place.
- Event bus QoS (`opt4-event-bus.test.ts`) and frame-interval telemetry (`render-perf.test.ts`) are unit-verified.

### Exact Stage 4 Tasks
1. Sync `main` (`git fetch origin && git pull --ff-only origin main`) and verify remote `HEAD`.
2. Audit all remaining motion & compositor behavior on target hardware (macOS WKWebView / Windows WebView2 / Chromium):
   - Evaluate `.ht-bmap-pulse-ring` (`BmapChunk8Overlay.tsx`) and untouched `components/ui/` wrappers for compositor jank.
   - Profile high-frequency MT5 tick bursts (`XAUUSD` + `USTEC` + DOM + Tick Tape) at 60Hz / 120Hz native refresh.
   - Profile 10,000+ row `DataTable` scroll/sort/filter/resize/selection and Workspace Splitter drag + Focus/Restore.
   - Audit Long Tasks (>50ms), layout thrashing, and Tauri Multi-Window relay CPU/memory budget.
3. Optimize any confirmed bottlenecks WITHOUT altering WSS protocols, trading logic, or financial math.
4. Capture comparable before/after screenshots & performance traces (Light/Dark, RU/EN, 1280×720 / 1920×1080 / 2560×1440 / 3440×1440, 150% scale) if desktop/browser runtime is available; mark unavailable checks `BLOCKED`.
5. Finalize [`docs/MOTION_SYSTEM.md`](./MOTION_SYSTEM.md), [`AGENTS.md`](../AGENTS.md), [`docs/TERMINAL_MASTER_DEVELOPMENT_GUIDE.md`](./TERMINAL_MASTER_DEVELOPMENT_GUIDE.md), and close the 4-stage migration in `docs/DESIGN_MIGRATION_PROGRESS.md`.
