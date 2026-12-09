# UI_RUNTIME_AUDIT.md — Stage 5 Independent Runtime QA & Performance Report

- **Date:** 2026-12-09
- **Stage:** Stage 5 — Independent Final Review, Bug Fix & Data Integrity
- **Branch:** `main`
- **Test Environment (Automated Runtime QA):**
  - Host: Linux `x86_64` DevBox (2 vCPU, 7.8 GiB RAM, software rasterizer, no physical GPU)
  - Browser: Google Chrome `158.0.8127.36` (Playwright Headless)
  - Target: Local production bundle (`npm run build:vite` + `npx vite preview --port 4173/4175`) with deterministic mocked `/api/v1/**` fixtures (zero production traffic)

---

## 1. Shell, Sidebar Geometry & Motion Verification (BUG-01 / §8)

| Check | Measured Value | Expected | Status |
|---|---|---|---|
| Sidebar Expanded (`[data-slot="sidebar-container"]`) | `width = 216px`, `right = 216px` | `216px` | **PASS** |
| Sidebar Gap (`[data-slot="sidebar-gap"]`) | `width = 216px` | `216px` | **PASS** |
| Workspace Inset (`[data-slot="sidebar-inset"]`) | `left = 216px`, `overlapPx = 0` | `0px` overlap | **PASS** |
| Sidebar Collapse (1 click on `[data-sidebar="trigger"]`) | `width = 48px`, `inset.left = 48px`, `overlapPx = 0` | `48px`, `0px` overlap | **PASS** |
| Computed CSS Transition Duration (Standard mode) | `sidebar-container: 0.2s, 0.2s`; `sidebar-gap: 0.2s` | `200ms` (`--motion-panel`) | **PASS** |
| Global `AI Сводка` button count on Home | `1` (Topbar only, 0 duplicate in `PageHeader`) | `1` | **PASS** |

---

## 2. Route, Theme & Viewport Matrix

| Category | Scope Verified | Result | Status |
|---|---|---|---|
| **Routes (14 primary routes)** | `/dashboard`, `/analytics`, `/heatmap`, `/treasury`, `/dividends`, `/briefs`, `/markets`, `/markets/XAUUSD`, `/multichart`, `/bmap`, `/calendars`, `/news`, `/robots`, `/settings` | All 14 routes resolved to expected pathnames; `/briefs` remained on `/briefs?period=all&outcome=all&env=live` (no redirect to `/dividends`); `/heatmap` showed zero `Unknown treemap universe` error; zero uncaught `pageerror` exceptions (`[]`); `bodyOverflowX = 0` across all routes. | **PASS** |
| **Viewports** | `1280×720`, `1920×1080`, `2560×1440`, `3440×1440` | `bodyOverflowX = 0` across all 4 viewports. | **PASS** |
| **Themes (Light / Dark)** | Dark (`html.dark`) & Light (`data-theme="light"`) | Exact normative workspace backgrounds verified: Dark `rgb(16, 21, 29)` (`#10151D`), Light `rgb(233, 238, 245)` (`#E9EEF5`). | **PASS** |
| **Automated Governance & Unit Suites** | `frontend/src/__tests__/*.test.ts` | **90 / 90 tests passed** (23 suites, 17 files, 0 failed), including `stage5-review-and-integrity.test.ts` (12 tests). | **PASS** |
| **Backend Static & Logic Checks** | `backend/` (`ruff`, AST, `treemap.yaml`, TWR matrix) | `ruff check app tests ../worker` = 0 errors; `config/treemap.yaml` (`sp500_top`) resolved via fallback path; TWR decision matrix verified (empty → `None`, cash-only → `0.0%`, real 100% loss → `-100.0%`). | **PASS** |

---

## 3. Stage 4 → Stage 5 CDP Performance Benchmark (`quote_flash` ON vs OFF)

**Root Cause of Stage 4 FPS Drop (`15.1 → 10.6 FPS`):**
In Stage 4, twin keyframes (`.ht-tick-up` / `.ht-tick-up-alt`, `.ht-tick-down` / `.ht-tick-down-alt`) animated `background-color` directly on 60 DOM nodes every frame, triggering continuous CPU paint & software rasterization on every tick.

**Stage 5 Fix (`frontend/src/styles/motion.css`):**
Migrated `.ht-tick-*` and `.ht-flash-*` animations to a compositor-friendly `opacity` keyframe on `::after` pseudo-elements with `position: relative; isolation: isolate; contain: layout paint style;`, preserving zero forced `offsetWidth` reflows and zero permanent `will-change`.

| Benchmark (60 cells × 90 frames = 5,400 ticks, Chrome 158 Headless Software) | Stage 4 (`background-color`) | Stage 5 (`::after` `opacity`, `quote_flash=on`) | Stage 5 (`quote_flash=off`) |
|---|---:|---:|---:|
| **Measured Headless Software FPS** | `10.6 FPS` | **`16.10–18.92 FPS`** (**+52% to +78.5%**) | **`54.07–60.46 FPS`** |
| **Elapsed Time (90 frames)** | `~8,490 ms` | **`4,758–5,591 ms`** | **`1,488–1,664 ms`** |
| **`LayoutCount` Delta** | `90` | **`90–91`** | **`90`** |
| **`RecalcStyleCount` Delta** | `90` | **`90–92`** | **`90`** |
| **`TaskDuration`** | — | `4,661–5,311 ms` | **`547–600 ms`** |

*Note:* Headless Linux Chrome runs on software rasterization (2 vCPU, no GPU). Physical 60/120/144 Hz GPU FPS is **not** claimed from headless measurements.

---

## 4. Environment Limitations (`BLOCKED (Env)`)

The following checks cannot be executed in this headless Linux cloud VM and are honestly marked **`BLOCKED (Env)`**:
1. **Physical Tauri v2 Desktop Runtime (macOS WKWebView 60/120 Hz ProMotion & Windows WebView2 60/144 Hz):** Native multi-window creation, shared desktop session relay, native Touch ID / Keychain, GPU compositor FPS, and 15-minute live WSS soak.
2. **Full FastAPI + PostgreSQL/Redis `pytest` Suite:** Cloud VM lacks `backend/.venv` (`httpx`, `pyyaml`, PostgreSQL/Redis services). Verified via `ruff check` and pure-Python AST/config/TWR unit verification; full `pytest` runs automatically in GitHub Actions CI (`ci.yml`).
