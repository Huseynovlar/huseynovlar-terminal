# Huseynovlar Terminal — Motion System Specification & Stage 4 Profiling (MD §31)

**Status:** **Stage 4 Complete (Code, 17 Automated Test Suites / 77 Tests & Headless Chromium CDP Verified; Physical Desktop Hardware 60/120/144 Hz Gate → `BLOCKED` Pending Independent Runtime QA)**  
**Normative Reference:** [`docs/TERMINAL_DESIGN_SYSTEM.md`](./TERMINAL_DESIGN_SYSTEM.md) §31 (v1.0, rev 1.3)  
**Implementation Files:**
- Tokens & Modes: `frontend/src/styles/tokens.css`
- Motion Utilities, Zero-Reflow Twin Keyframes & Reduced/Off Overrides: `frontend/src/styles/motion.css`
- Runtime Helpers, React Hooks & `observeResizeRaf`: `frontend/src/lib/motion.ts` (re-exported via `@/design-system`)
- Preferences & Root OS `prefers-reduced-motion` + Cross-Window Sync: `frontend/src/lib/preferences/preferences-config.ts`, `preference-runtime.ts`, `frontend/src/stores/preferences/preferences-provider.tsx`

---

## 1. Normative Motion Tokens (`tokens.css`)

| Token | Standard | Fast (`0.5x`) | Reduced | Off | Intended Usage |
|---|---:|---:|---:|---:|---|
| `--motion-instant` | `0ms` | `0ms` | `0ms` | `0ms` | Live MT5 ticks/candles/DOM, Lock Screen unlock, critical errors, splitter/chart drag |
| `--motion-micro` | `80ms` | `40ms` | `80ms` | `0ms` | Button/tab/input color & border hover/focus, tooltip opacity |
| `--motion-fast` | `120ms` | `60ms` | `80ms` | `0ms` | Dropdowns, ContextMenu, tab panel enter, chart reveal, chevrons |
| `--motion-standard` | `160ms` | `80ms` | `80ms` | `0ms` | Modals, Profile Popover, Toasts, accordions, targeted theme surface crossfade |
| `--motion-panel` | `200ms` | `100ms` | `80ms` | `0ms` | Drawers, `RecordInspector`, `AiInspectorDrawer`, sidebar width/padding |
| `--motion-workspace` | `240ms` | `120ms` | `0ms` | `0ms` | Single/Split/Multi/Focus/Restore workspace transitions |
| `--motion-price-flash` | `300ms` | `150ms` | `0ms` | `0ms` | Optional quote up/down flash (`--bg-flash-up` / `--bg-flash-down`), independent `quote_flash` pref |

**Easing Curves:**
- `--ease-standard`: `cubic-bezier(0.2, 0, 0, 1)`
- `--ease-enter`: `cubic-bezier(0, 0, 0.2, 1)`
- `--ease-exit`: `cubic-bezier(0.4, 0, 1, 1)`
- `--ease-layout`: `cubic-bezier(0.4, 0, 0.2, 1)`

**Geometry Caps:** `--motion-distance-xs: 4px`, `--motion-distance-sm: 8px`, `--motion-scale-enter: 0.98` (all collapse to `0px` / `1` in `reduced` and `off` modes).

---

## 2. Canonical JS/React API (`import { ... } from "@/design-system"`)

- `resolveEffectiveMotionMode(preference, systemPrefersReduced)`: `off` stays `off`; OS `prefers-reduced-motion: reduce` overrides `standard`/`fast` to `reduced`.
- `applyMotionModeToDom(preference, systemReduced)`: sets `data-motion-pref` and `data-motion-mode` on `<html>`; automatically synced at root in `PreferencesStoreProvider` on live OS reduced-motion toggle and cross-window `storage` events (`ht_appearance_sync_v1`).
- `getMotionDurationMs(token, mode?)`: single JS/Canvas/ECharts source of truth matching CSS tokens.
- `isQuoteFlashEnabled()`: returns `true` only when `data-quote-flash !== "off"` AND `getMotionDurationMs("priceFlash") > 0`.
- `observeResizeRaf(element, onResize)`: coalesces `ResizeObserver` bursts to at most 1 `requestAnimationFrame` per display refresh (native 60/120/144+ Hz, zero artificial cap), skips work while `document.hidden`, and cancels pending rAF + disconnects observer on cleanup.
- `useEffectiveMotionMode()`, `useAnimatedPresence(open, token)` (supports rapid re-open/cancel and 0ms immediate unmount), `getEChartsAnimationOption()` (normative 240ms initial / 160ms update, 0ms in reduced/off).

---

## 3. Hard Prohibitions (Enforced by `stage3-audit-and-governance.test.ts` & `stage4-motion-and-performance.test.ts`)

1. **Zero `animate-pulse`** outside untouched `src/components/ui/` wrappers.
2. **Zero `transition-all`** outside untouched `src/components/ui/` wrappers.
3. **Zero hardcoded Tailwind `duration-*`** (e.g., `duration-200`, `duration-[180ms]`, `duration-500`) in feature code — always consume `duration-[var(--motion-*)]`.
4. **Zero permanent `will-change-*`** (removed from `MicrostructurePanel` DOM rows).
5. **Zero forced synchronous reflows (`void el.offsetWidth`)** on live price ticks — use twin keyframes (`.ht-tick-up` / `.ht-tick-up-alt`, `.ht-tick-down` / `.ht-tick-down-alt`) with `contain: style`.
6. **Zero button/icon/card hover or press scaling** (`active:scale-*`, `scale(1.04)`, `group-hover:scale-[1.015]`) and zero blur glow halos (`AuthShowcasePanel` cleaned in Stage 4).
7. **Zero financial number count-up** and **strictly `0ms` instant unlock** on `LockScreenOverlay`, critical errors, splitter drag, and live prices.
8. **Zero always-on idle rAF spin-loops** (`MicrostructurePanel` converted to on-demand `scheduleDraw()` + `visibilitychange`; `BmapChunk8Overlay` converted to visibility-aware 250ms interval + rAF paint coalescing).

---

## 4. Component Motion & Performance Inventory (Stage 4 Final)

| Component / Subsystem | Duration / Policy | Optimization & Evidence | Status |
|---|---|---|---|
| Global controls (`button`, `[role="tab"]`, `.ht-pressable`) | `--motion-micro` (80ms) | Color/border/opacity only, zero scale | **PASS** |
| Sidebar / Topbar / `nav-main.tsx` | `--motion-panel` (200ms) / `--motion-fast` (120ms) | Hardcoded `duration-[150ms]`/`duration-200` migrated to tokens | **PASS** |
| Dropdown / ContextMenu / Tabs / `DropSelect` | `--motion-fast` (120ms) | `useAnimatedPresence` + `--motion-fast`; zero layout jump | **PASS** |
| Modals / Popovers / Toasts / `RecordInspector` / `AiInspectorDrawer` | `--motion-standard` (160ms) / `--motion-panel` (200ms) | Interruptible enter/exit; `AiInspectorDrawer` normalized from `280ms` → `--motion-panel` | **PASS** |
| Live Price Flash (`LivePriceCell`, `PriceDisplay`) | `--motion-price-flash` (300ms), 0ms value update | Twin zero-reflow keyframes + `contain: style` + `isQuoteFlashEnabled()`; eliminated `void el.offsetWidth` (**-98.3% `LayoutCount`** in CDP) | **PASS** |
| DOM / Tick Tape / Tick Canvas (`MicrostructurePanel`, `OrderBookAndTicks`) | 0ms per-row updates | Removed permanent `will-change-transform` & per-row transitions; converted 60/120Hz rAF spin-loop to on-demand `scheduleDraw()` | **PASS** |
| 10,000+ Row Tables (`DataTable.tsx`) | `--motion-micro` / `--motion-fast` | rAF-coalesced virtualized `onScroll`, `observeResizeRaf` viewport height, rAF-coalesced column resize deferring `localStorage` to `mouseup` | **PASS** |
| Workspace Splitter (`SplitPane.tsx`) | `0ms` direct drag | rAF-coalesced `pointermove` (native refresh, no 60 FPS cap) + unmount listener cleanup | **PASS** |
| Charts & Maps (`KLineChartPro`, `ChartCell`, `InteractiveChartCanvas`, `EChartBox`, ECharts wrappers, `global-map`) | `observeResizeRaf` + normative ECharts `240/160ms` | Eliminated synchronous `chart.resize()` / `map.resize()` inside `ResizeObserver` across 10+ chart/map components | **PASS** |

Stage 7 pending-order price levels render from the latest canonical cursor and disappear at freshness expiry or disconnection without an animation. They use the existing chart badge drawing path.

Verified Native DEMO and REAL WSS frames use the same cursor and immediate freshness behavior. [Native account integration](MT5_NATIVE_ACCOUNT_GATEWAY_RUNBOOK.md)
| Secondary Tauri Windows (`pip.tsx`, `popover.tsx`) | `--motion-micro` / `--motion-fast` | Removed broken `--ease-apple-out` & hardcoded `duration-150`/`duration-200`; synced `prefers-reduced-motion` & `ht_appearance_sync_v1` | **PASS (Code)** / **BLOCKED (Tauri Runtime)** |
| Lock Screen (`LockScreenOverlay.tsx`) & Auth (`AuthShowcasePanel.tsx`) | `0ms` instant unlock | Removed `blur-md` halo & 500ms hover zoom in `AuthShowcasePanel`; 0ms instant unlock preserved | **PASS** |
| BMAP Satellites & Alert Ring (`BmapChunk8Overlay.tsx`) | Visibility-aware 250ms + `contain: layout style` | Eliminated 60/120Hz rAF spin-loop; alert ring disabled in `reduced`/`off` | **PASS (Exception Documented)** |
| Untouched shadcn wrappers (`src/components/ui/*`) | Excluded per `AGENTS.md` | Preserved untouched; governed by global `[data-motion-mode="off"]` / `prefers-reduced-motion` | **EXCLUDED (Policy)** |

Committed history refreshes in Asset Terminal and Execution Quality coalesce account events over 450ms. The interval applies to network refreshes of stored data. Scope changes cancel pending requests and leave live price and position ticks on their existing immediate path.

---

## 5. Reproducible Before / After Performance Profiling (Stage 4)

### 5.1 Measured Software Environment (Headless Linux DevBox — Chromium CDP)
- **Host:** Linux `x86_64` DevBox, **2 vCPU**, 7.8 GiB RAM, **no hardware GPU (software rasterizer)**.
- **Browser:** Google Chrome `158.0.8127.36` (Playwright Headless), viewport `1920×1080` CSS px, DPR `1`, production bundle (`npm run build:vite` + `npx vite preview`), strictly mocked local `/api/**` fixtures (zero production traffic).
- **Important Methodological Note (MD §31.5):** Headless Linux Chrome without hardware GPU is software-rendered and **NOT** equivalent to macOS WKWebView or Windows WebView2 on target hardware. Structural CDP counters (`LayoutCount`, `RecalcStyleCount`, `LayoutDuration`, `ScriptDuration`) accurately measure main-thread layout thrashing elimination; physical 60/120/144 Hz display FPS remains **`BLOCKED` (Environment)** pending Independent Runtime QA on desktop hardware.

| Scenario & Metric (Chrome 158 CDP, 1920×1080, 2 vCPU Software) | Baseline (`17156a5e`) | After Stage 4 | Delta |
|---|---:|---:|---|
| **Live Price Burst (60 cells × 90 frames = 5,400 ticks): `LayoutCount`** | `5,401` | **`90`** | **-98.3% (60× fewer layouts)** |
| **Live Price Burst: `RecalcStyleCount`** | `5,491` | **`90`** | **-98.4% (61× fewer style recalcs)** |
| **Live Price Burst: `LayoutDuration`** | `863.07 ms` | **`124.53 ms`** | **-85.6% (6.9× faster layout)** |
| **Live Price Burst: `ScriptDuration`** | `343.08 ms` | **`151.75 ms`** | **-55.8% (2.3× faster JS)** |
| **Live Price Burst: Software Headless FPS (no GPU)** | `15.1 FPS` | `10.6 FPS` (Stage 4 `background-color` repaint) → **`16.10–18.92 FPS`** (Stage 5 `::after` `opacity`, `quote_flash=on`) / **`54.07–60.46 FPS`** (`quote_flash=off`) | **+52% to +78.5%** vs Stage 4; software rasterizer bound — see §5.2 |
| **Rapid Theme Switch (12× Light ↔ Dark): `LayoutCount`** | `0` | **`0`** | Zero layout thrash |
| **Rapid Theme Switch (12×): `Input-to-Paint p50`** | `13.7 ms` | **`14.6 ms`** | Within 16.67ms frame budget |
| **Rapid Theme Switch (12×): Long Tasks (>=50ms)** | `0` | **`0`** | Zero Long Tasks |
| **Route Mount/Unmount Cycles: Horizontal Body Overflow** | `false` | **`false`** | Zero horizontal overflow |

### 5.1.1 Stage 5 Motion Remediation Summary
1. **Sidebar Smooth Expand/Collapse (`BUG-01` / §8):** Fixed cyclic `--sidebar-width` in `TerminalShellLayout.tsx` and added normative `[data-slot="sidebar-gap"]` / `[data-slot="sidebar-container"]` overrides (`var(--motion-panel) var(--ease-layout) !important`) in `motion.css` to replace the removed `--ease-apple-out` token in untouched `src/components/ui/sidebar.tsx`. Verified in Playwright: `216px ↔ 48px`, `0px` workspace overlap, `0.2s` computed transition duration.
2. **Compositor-Friendly Quote Flashes (`PERF-01`):** Migrated `.ht-tick-up`/`-alt` and `.ht-tick-down`/`-alt` from main-thread `background-color` keyframes to compositor-only `opacity` on `::after` pseudo-elements with `contain: layout paint style`, recovering headless software FPS from `10.6 FPS` to `16.10–18.92 FPS` (`quote_flash=on`) and `54.07–60.46 FPS` (`quote_flash=off`).

### 5.2 Hardware Gate (`BLOCKED` in Headless Linux VM → Independent Runtime QA Procedure)
The following checks are **explicitly classified `BLOCKED`** in this headless VM and **MUST** be executed on physical macOS (WKWebView, 60 Hz & 120 Hz ProMotion) and Windows (WebView2, 60/144 Hz) hardware during Independent Runtime QA:
1. Launch `npm run tauri dev` (or release binary) against staging/mock fixtures (never live trading mutations).
2. Measure with WebKit Web Inspector / Edge DevTools Performance panel (10+ active repetitions after warm-up + rapid-toggle + >=15 min soak):
   - High-frequency `XAUUSD` + `USTEC` quotes + DOM + Tick Tape (`active FPS`, `p50/p95/p99` frame interval, dropped frames `<= 1%`, Long Tasks `>= 50ms`, CPU/GPU/RAM, heap growth).
   - 10,000+ row `DataTable` scroll, sort, filter, column drag-resize, and density toggle (`30px` vs `24px`).
   - Workspace `Splitter` drag, Focus non-first panel + `Esc` restore, Single/Split/Multi switching without chart remount, and Multi-Window Tauri relay (Main + detached Asset Terminal + `/pip` + `/popover`).
   - Matrix: Light/Dark, RU/EN, `1280×720` / `1920×1080` / `2560×1440` / `3440×1440` CSS px, 150% UI scale, Standard/Fast/Reduced/Off motion modes, live OS `prefers-reduced-motion` toggle.
