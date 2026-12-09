# Huseynovlar Terminal — Testing & Quality Assurance Standard

Authoritative reference for automated verification commands, test suites, CI gates, visual/accessibility/performance acceptance criteria, and environment boundaries.

---

## 1. Frontend Verification Commands (`frontend/`)

Run from `frontend/`:

| Gate | Command | What It Verifies |
|---|---|---|
| **Safety Lint** | `npm run lint:safety` | Biome correctness & suspicious rules (`noUndeclaredVariables`, `useHookAtTopLevel`, `noConstAssign`, `noDuplicateObjectKeys`, etc.) |
| **Typecheck** | `npm run typecheck` | Strict `tsc --noEmit` across all routes, design system, and `ReferenceTemplates.tsx` |
| **Unit & Governance Tests** | `node --experimental-strip-types --test src/__tests__/*.test.ts` | All 17 files / 23 suites (90 tests) covering design tokens/WCAG contrast, workspace layout/chart preservation, LIVE freshness, v1.3 governance, Stage 4 motion/performance governance, **Stage 5 review & data integrity** (`resolveRouteSkeletonKind`, `classifyRuntimeError`, RU pluralization, signed-zero normalization, Sidebar non-cyclic width & smooth motion, compositor `::after` tick flash, single global AI Summary, loading race guards, Dashboard preset, financial integrity), Market Data Engine v2, event bus QoS, render perf tracker, WebAuthn, i18n parity, indicators, treemap, hotkeys, desktop bridge |
| **Production Build** | `npm run build:vite` (or `npm run build`) | Full TanStack Start + Vite 8 client + Nitro SSR bundle |
| **Full Biome Check** | `npm run check` | Formatting + full lint rules |

*Note on `market-data-v2.test.ts`:* Previously excluded in Stage 3 because its mock `window.setInterval`/`setTimeout` shims kept Node's event loop alive after all 14/14 assertions passed. Fixed in Stage 4 via `.unref?.()` on mock timers; all 14/14 tests now run and exit cleanly as part of `src/__tests__/*.test.ts`.

---

## 2. Backend & Infrastructure Verification Commands

Run from `backend/` (when backend is in scope — untouched in UI stages):

```bash
ruff check app tests ../worker
PYTHONPATH=.:.. pytest -q
```

Docker Compose schema validation (matches `.github/workflows/ci.yml`):

```bash
source deploy/network.env
export BACKEND_PRIVATE_BIND_IP="$MAIN_NETBIRD_IP"
docker compose -f deploy/docker-compose.yml config --quiet
```

---

## 3. CI Pipelines (`.github/workflows/`)

- **`ci.yml`** (PRs & `workflow_dispatch`): runs `docker-compose-validate`, `backend-check` (`ruff` + `pytest`), and `frontend-check` (`npm ci`, `lint:safety`, `typecheck`, `build:vite`).
- **`deploy-production.yml`** (`push` to `main` & `workflow_dispatch`): selective change detection + verification + VPS deployment.
- **`release-desktop.yml`**: Tauri desktop build pipeline (never trigger accidentally with `[build-desktop]`).

---

## 4. Test Suites Inventory (`frontend/src/__tests__/`)

| Suite File | Coverage |
|---|---|
| `design-system-foundation.test.ts` | Light/Dark palette WCAG AA (>=4.5:1) contrast, v1.3 `40/36/32/24px` geometry, financial formatters (`—` vs `0.00`), Motion tokens/modes, Workspace store, Chart theme adapter |
| `stage2-workspace-and-freshness.test.ts` | Asset Terminal Watchlist/DOM/Dock persistence, non-first Focus + `Esc` restore, permanent `KLineChartPro` mount, `SegmentedTabs`/`DropSelect` v1.3 heights, `LIVE` gating |
| `stage3-audit-and-governance.test.ts` | `isLiveDataFresh` / `resolveLiveFreshnessState` semantics, zero legacy CSS vars in feature code, zero unjustified `h-7` controls, `DataTable` 30/24px density, `motion.css` compliance, all 8 Reference Templates |
| `stage4-motion-and-performance.test.ts` | Normative §31 duration & mode scaling (`standard`/`fast`/`reduced`/`off`), OS `prefers-reduced-motion` precedence, zero hardcoded `duration-*` / `transition-all` / permanent `will-change` / forced `offsetWidth` reflows, twin tick-flash keyframes, `observeResizeRaf` rAF coalescing & cleanup, ECharts defaults, `MicrostructurePanel`/`DataTable`/`Splitter` performance guards |
| `market-data-v2.test.ts` | Market Data Engine v2 (14/14 tests): BID/LAST basis, intrabar extremes under rAF burst, DST boundaries, provider switch cancellation, secondary window replay resume, hidden window analytics, locked window relay block, truthful DOM sizes |
| `opt4-event-bus.test.ts` | Event isolation, lossless vs coalesced QoS, cleanup on unmount & reconnect resync |
| `render-perf.test.ts` | 60 Hz / 120 Hz frame-interval tracker, missed vsync detection, hidden-tab exclusion |
| `m4-core.test.ts` | WebAuthn base64url & `Uint8Array` conversions, `ru`/`en`/`az` i18n dictionary key parity |
| `m5-core.test.ts` | Squarified 2D Treemap layout, EMA/BB/RSI/VWAP indicators, USD/signed/privacy formatters |
| `bug8-overlays.test.ts`, `bug12-asset-deals-table.test.ts`, `trade-chart-utils.test.ts` | MT5 UTC candle snapping, same-candle multi-order overlays, asset deals table |
| `chunk6-desktop.test.ts`, `chunk8-satellites.test.ts`, `hotkeys.test.ts`, `core-utils.test.ts` | Desktop bridge, satellite overlay math, macOS-safe hotkeys (`Cmd+Q/W/H/M/Space` blocked), combobox helpers |

---

## 5. Manual & Runtime QA Matrix (Browser vs Tauri Desktop)

Browser verification is **NOT** equivalent to Tauri desktop verification. Always classify each check as `PASS`, `FAIL`, `BLOCKED`, or `NOT APPLICABLE` with evidence:

1. **Themes & Locales:** Light, Dark, System auto-sync; RU, EN, AZ without text clipping or overflow.
2. **Viewports & DPI Scaling:** `1280×720`, `1920×1080`, `2560×1440`, `3440×1440` (ultrawide: verify zero auto-added panels/columns), UI Scale `90% / 100% / 110% / 125% / 150%`.
3. **Layout & Scroll Discipline:** Zero global body scroll, sticky table headers, zero clipped panels, zero empty bottom strips.
4. **Workspace Manager:** Hide/show/resize Watchlist, DOM/Tape, Bottom Dock; Single/Split/Multi; Focus non-first panel + `Esc` restore; Named Presets; chart indicators/drawings preserved across layout switches.
5. **Financial & WSS Resilience (Mock/Sandbox Only — Never Live Production Mutations):** Balance/Equity/Floating/Today P&L consistency; reconnect & stale transitions (`LIVE` → `STALE`, zero fake zeros); no duplicate subscriptions.
6. **Accessibility & Keyboard:** `Tab` / `Shift+Tab` order, visible `:focus-visible` ring, `Esc` closes modals/popovers/Focus Mode, WCAG AA contrast, `prefers-reduced-motion: reduce`.
7. **Tauri Multi-Window (Desktop Runtime Required):** Single window per action, shared session & unified 0ms Lock/Unlock, no false re-login, independent per-window workspace layouts.

---

## 6. Environment Constraints & `BLOCKED` Methodology

In headless cloud VMs without a display server, Tauri WebView runtime, or live PostgreSQL/Redis stack:
- **Mark as `BLOCKED`** (never `PASS`): Live Tauri WKWebView/WebView2 visual captures, native Touch ID / Keychain, Playwright E2E against live backend, and hardware 60/120Hz FPS profiling.
- **Unblocking Methodology:** Run `npm run tauri dev` (or release binary) on macOS/Windows target hardware against a staging/mock backend with fixed fixtures and capture Chromium/WebKit DevTools Performance traces + screenshots at `1280×720`, `1920×1080`, `2560×1440`, `3440×1440` in Light/Dark & 150% scale.

### Stage 5.3 owner runtime checklist (BLOCKED until executed)
1. In the new build open each entry in PAGE_REGISTRY, including inner tabs, secondary windows, profile popover and forms. In light/dark, RU/EN and keyboard navigation compare toolbar filters at 32px, table actions/pagination at 24px, modal actions at 36px and auth controls at 40px. Compare both Accounts archive filters side by side.
2. At 1280×720 and 150% scale, then 1920×1080 and ultrawide, scroll ordinary tables. Check that headers/footer stay fixed and only rows scroll. Open tooltips and the Asset Terminal overflow menu at the right edge and dismiss with Escape.
3. Save a named layout, resize/hide panes, focus/restore and restart. Verify modified marker, restored working sizes, original saved preset, immutable Default. Open MultiChart and compare symbol and timeframe.
4. With a read-only feed or replay compare chart and intelligence OHLC through late/duplicate ticks, gaps, UTC midnight, timeframe/provider change and reconnect. Compare only matching indicator methods/volume types. Keep the quote live while EA and account data pause; status should age independently. Switch accounts and instruments and verify positions, P&L, levels and heartbeat against their respective sources. Record source timestamps, screenshots and runtime/build version.

## Stage 6 balance ledger

Run test_balance_ledger.py and test_balance_ledger_workflow.py offline. test_balance_ledger_postgres.py requires a disposable PostgreSQL database and explicit authorization. [Contract and rollout gates](./BALANCE_LEDGER.md)
