# Huseynovlar Terminal — Motion System Specification & Stage 4 Baseline (MD §31)

**Status:** Stage 3 Preliminary Specification (Code-Verified; Hardware Frame Profiling **PENDING Stage 4**)  
**Normative Reference:** [`docs/TERMINAL_DESIGN_SYSTEM.md`](./TERMINAL_DESIGN_SYSTEM.md) §31  
**Implementation Files:**
- Tokens & Modes: `frontend/src/styles/tokens.css`
- Motion Utilities & Keyframes: `frontend/src/styles/motion.css`
- Runtime Helpers & React Hooks: `frontend/src/lib/motion.ts` (re-exported via `@/design-system`)
- Preferences Integration: `frontend/src/lib/preferences/preferences-config.ts`, `preference-runtime.ts`

---

## 1. Normative Motion Tokens (`tokens.css`)

| Token | Standard | Fast (`0.5x`) | Reduced | Off | Intended Usage |
|---|---:|---:|---:|---:|---|
| `--motion-instant` | `0ms` | `0ms` | `0ms` | `0ms` | Live MT5 ticks/candles/DOM, Lock Screen unlock, critical errors, splitter/chart drag |
| `--motion-micro` | `80ms` | `40ms` | `80ms` | `0ms` | Button/tab/input color & border hover/focus |
| `--motion-fast` | `120ms` | `60ms` | `80ms` | `0ms` | Menus, tab panel enter, chart reveal, chevrons |
| `--motion-standard` | `160ms` | `80ms` | `80ms` | `0ms` | Modals, accordions, targeted theme surface crossfade |
| `--motion-panel` | `200ms` | `100ms` | `80ms` | `0ms` | Drawers, `RecordInspector`, sidebar width/padding |
| `--motion-workspace` | `240ms` | `120ms` | `0ms` | `0ms` | Major workspace mode transitions |
| `--motion-price-flash` | `300ms` | `150ms` | `0ms` | `0ms` | Optional quote up/down flash (`--bg-flash-up` / `--bg-flash-down`) |

**Easing Curves:**
- `--ease-standard`: `cubic-bezier(0.2, 0, 0, 1)`
- `--ease-enter`: `cubic-bezier(0, 0, 0.2, 1)`
- `--ease-exit`: `cubic-bezier(0.4, 0, 1, 1)`
- `--ease-layout`: `cubic-bezier(0.4, 0, 0.2, 1)`

**Geometry Caps:** `--motion-distance-xs: 4px`, `--motion-distance-sm: 8px`, `--motion-scale-enter: 0.98` (all collapse to `0px` / `1` in `reduced` and `off` modes).

---

## 2. Effective Motion Mode Resolution (`@/lib/motion`)

`resolveEffectiveMotionMode(preference, systemPrefersReduced)`:
- `off` → always `off` (`0ms` everywhere).
- `systemPrefersReduced === true` → overrides `standard` and `fast` to `reduced` (0px travel, 1x scale, quote flash disabled, pulse rings disabled).
- Applied via `<html data-motion-mode="standard|fast|reduced|off">` (`applyMotionModeToDom`).
- React hooks: `useEffectiveMotionMode()`, `useAnimatedPresence(open, token)`, `getEChartsAnimationOption(mode)`.

---

## 3. Hard Prohibitions (Enforced by `stage3-audit-and-governance.test.ts`)

1. **Zero `animate-pulse`** outside untouched `src/components/ui/` wrappers.
2. **Zero `transition-all`** outside untouched `src/components/ui/` wrappers.
3. **Zero button or sidebar icon scale-on-hover/press** (`active:scale-*`, `scale(1.04)`, `scale(0.94)` removed).
4. **Zero financial number count-up** (`AnimatedNumber` renders immediate tabular updates with zero interpolation lag).
5. **Strictly `0ms` instant unlock** on `LockScreenOverlay` (`ht-lock-exit` and 220ms `setTimeout` removed).
6. **Zero stagger cascades** (`.ht-stagger` removed).
7. **Zero artificial price smoothing or delayed WSS dispatch** for animation aesthetics.

---

## 4. Motion Inventory (End of Stage 3)

| Category | Status | Details |
|---|---|---|
| Global controls (`button`, `[role="tab"]`, `.ht-pressable`) | **COMPLIANT** | Color/border/opacity only (`--motion-micro` 80ms), zero scale |
| Route / Tab / Chart reveal (`.ht-page-enter`, `.ht-tab-panel-enter`, `.ht-chart-reveal`) | **COMPLIANT** | `--motion-fast` (120ms), `--motion-distance-xs` (4px) |
| Modals / Inspectors / Menus (`RecordModal`, `RecordInspector`, `TerminalModal`, `SplitViewInspector`) | **COMPLIANT** | `useAnimatedPresence` + `--motion-standard`/`--motion-panel`/`--motion-fast` |
| Price flash (`.ht-tick-up` / `.ht-tick-down`, `PriceDisplay`, `LivePriceCell`) | **COMPLIANT** | `--motion-price-flash` (300ms), disabled in `reduced`/`off` or when `quote_flash = false` |
| Lock Screen (`LockScreenOverlay.tsx`) | **COMPLIANT** | 0ms instant unlock; `ht-touchid-scanning` disabled in `reduced`/`off` |
| BMAP alert ring (`.ht-bmap-pulse-ring` in `BmapChunk8Overlay.tsx`) | **EXCEPTION (Tracked for Stage 4)** | Geospatial alert marker ring; disabled in `reduced`/`off` modes; evaluate compositor cost in Stage 4 |
| Untouched shadcn wrappers (`frontend/src/components/ui/*`) | **EXCLUDED (AGENTS.md)** | Kept intact per `frontend/AGENTS.md`; Stage 4 to evaluate whether any runtime jank originates here |

---

## 5. Performance Baseline & Pending Stage 4 Measurements

### Stage 3 Verified Software Baseline (Headless Linux VM)
- **Environment:** Ubuntu 24.04 Linux VM, Node.js v22, Vite 8.3.8, React 19.3.1, TypeScript 6.0.3 (no GPU/display, no Tauri WKWebView/WebView2 runtime).
- **Automated Event-Bus & Frame-Budget Unit Tests:**
  - `opt4-event-bus.test.ts` (**PASS**): Coalescible `tick`/`orderbook`/`bar_update` rAF batching + lossless FIFO for `trade_event`/`kill_switch.ack`/`ea_telemetry_update` + zero dangling listeners on unmount.
  - `render-perf.test.ts` (**PASS**): 60 Hz & 120 Hz frame-interval tracker, missed vsync counter, hidden-tab gap exclusion, latency channel separation.
- **Production Bundle Build (`npm run build:vite`):** Verified clean (0 errors).

### Pending Hardware Profiling (BLOCKED in Headless VM → Stage 4 Scope)
The following measurements **MUST** be executed on target desktop hardware (macOS WKWebView / Windows WebView2 + Chromium) during **Stage 4 — Motion System & Performance** (do NOT treat as PASS until measured):
1. **60 FPS / 120 Hz Native Refresh Frame-Interval Traces** during high-frequency MT5 tick bursts (`XAUUSD` + `USTEC` simultaneous quotes + DOM + Tick Tape).
2. **10,000+ Row `DataTable` Stress Test** (scroll, sort, filter, column resize, bulk selection, standard vs compact density).
3. **Multi-Window Tauri Relay Latency & CPU/Memory Budget** (Main window + detached Asset Terminal + PiP + Popover).
4. **Long Tasks (>50ms) & Layout Thrashing Audit** during Workspace Splitter drag, Focus/Restore, and Light/Dark theme switch.
5. **Final Motion & Performance Audit** + finalization of this document (`docs/MOTION_SYSTEM.md`), `AGENTS.md`, and `docs/TERMINAL_MASTER_DEVELOPMENT_GUIDE.md`.
