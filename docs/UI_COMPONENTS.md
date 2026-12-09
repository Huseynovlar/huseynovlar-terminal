# Huseynovlar Institutional Terminal UI — Component Catalog (Stage 1, v1.3)

**Canonical Import Path:** `import { ... } from "@/design-system";`  
**Normative Specification:** [docs/TERMINAL_DESIGN_SYSTEM.md](./TERMINAL_DESIGN_SYSTEM.md) (v1.0, **редакция 1.3**)

> **v1.3 Normative Override:** Прежние размеры элементов управления `36 / 32 / 28 / 24 px` заменены на **`40 / 36 / 32 / 24 px`** (`--control-lg: 40px`, `--control-md: 36px`, `--control-sm: 32px`, `--control-xs: 24px`). Topbar (`44px`), PageHeader (`44px`), PageToolbar (`40px`), Sidebar (`216/48px`, row `32px`), таблицы (`30/24px`) и шрифты остаются без изменений.

---

## 1. Tokens & Theme System
- **CSS Single Source of Truth:** `frontend/src/styles/tokens.css` (imported first in `frontend/src/styles/styles.css`).
- **Typed JS/TS Tokens:** `LIGHT_PALETTE`, `DARK_PALETTE`, `GEOMETRY_TOKENS`, `MOTION_DURATION_MS`, `MOTION_EASING`, `MOTION_GEOMETRY`, `contrastRatio` from `@/design-system`.
- **Fonts:** Local variable `Inter` (`/fonts/inter/font.css`, SIL OFL 1.1) for UI & financial numbers (`.financial-number` / `tabular-nums lining-nums`); `IBM Plex Mono` for technical logs/code only.
- **Themes:** Light (`#E9EEF5` workspace / `#FFFFFF` surface / `#F1F4F8` toolbar / `#C9D4E2` border), Dark (`#10151D` / `#171E28` / `#202936` / `#303C4C`), System (auto-syncs OS + Tauri + cross-window).

## 2. Motion Foundation (MD §31.1–31.3)
- **CSS Variables:** `--motion-instant` (0ms), `--motion-micro` (80ms), `--motion-fast` (120ms), `--motion-standard` (160ms), `--motion-panel` (200ms), `--motion-workspace` (240ms), `--motion-price-flash` (300ms); `--ease-standard`, `--ease-enter`, `--ease-exit`, `--ease-layout`.
- **JS Helpers:** `resolveEffectiveMotionMode`, `getMotionDurationMs`, `applyMotionModeToDom`, `useEffectiveMotionMode`, `useAnimatedPresence`, `getEChartsAnimationOption`.
- **Rules:** System `prefers-reduced-motion: reduce` overrides `standard`/`fast` to `reduced`; `off` stays `off`. Zero geometry scale on buttons; zero count-up on financial numbers; 0ms on Lock Screen, critical errors, and splitter/chart drag.

## 3. UI Primitives (v1.3: 40 / 36 / 32 / 24 px)
| Component | Key Props | Spec Reference |
|---|---|---|
| `TerminalButton` | `variant` (`primary\|secondary\|ghost\|destructive\|trading-buy\|trading-sell`), `size` (`lg` 40 / `md` 36 / `sm` 32 / `xs` 24), `loading`, `leftIcon`, `rightIcon` | MD v1.3 §5 (radius 4px) |
| `IconButton` | `label` (required a11y + tooltip), `icon`, `size` (40/36/32/24 square), `variant`, `active`, `loading` | MD v1.3 §4, §5 |
| `TerminalInput`, `TerminalNumberInput`, `TerminalSearchInput` | `size` (`lg` 40 / `md` 36 / `sm` 32 / `xs` 24 — matches button height in same row), `invalid`, `suffix` | MD v1.3 §5 |
| `TerminalCheckbox`, `TerminalSwitch`, `FormField` | 14×14 checkbox (`indeterminate`), 30×16 switch, label + inline error | MD §5 |
| `PageTabs` | `items`, `value`, `onChange` — Variant A (`control-track` + `surface` active, fits 40px PageToolbar) | MD §6 |
| `SegmentedControl` | `items`, `value`, `onChange`, `size` (`sm` 32px / `xs` 24px), `equalWidth` — Variant B (primary blue active) | MD v1.3 §6 |
| `Panel`, `PanelHeader`, `PanelFooter`, `ScrollArea` | `docked` (0px internal radius), 32px header with Focus/Close actions, explicit `scroll-owner` | MD §3, §10, §12 |
| `StatusIndicator`, `DataSourceStatus` | 6px dot (no pulse), all 11 MD §16 freshness states + source/timestamp | MD §15, §16 |
| `EmptyState`, `ErrorState`, `StaleState`, `LoadingState` | Local non-blocking states; preserves last known values on stale | MD §15 |

## 4. Financial Components & Formatters
- **Formatters:** `formatFinancialCurrency`, `formatSignedPnL`, `formatPrice`, `formatPercent`, `formatLots`, `formatVolume`, `formatLatency`, `formatTerminalDate`, `formatTerminalTime`, `MISSING_VALUE` (`"—"`). Missing data NEVER renders as `0.00`.
- **Display:** `FinancialNumber`, `PriceDisplay` (optional 300ms quote flash), `PnLDisplay` (sign + color).
- **KPIs:** `MetricGrid` (Variant B — single surface, internal dividers, 11px label, 20px value), `MetricStrip` (Variant C — compact horizontal Topbar/workspace strip).

## 5. Layout Engine & Workspace Manager (Zero Empty Bottom Strips)
- **Layouts:** `FixedLayout`, `AnalyticsLayout`, `MultiPaneLayout`, `DashboardLayout` — stretch full viewport height down to bottom edge with zero decorative footer/bottom gaps.
- **StatusBar:** Optional compact functional `StatusBar` (`26px`, within 24–28px standard); returns `null` if empty. Never render non-functional bottom strips.
- **Controls:** `Splitter` (1px line / 6px hit area, 0ms drag, commit-on-end, double-click reset, keyboard arrows), `WorkspaceToolbar` (40px height with 32px Compact controls: Single/Split/Multi, Focus/Restore, Panel visibility toggles, Named Presets).
- **State Hook:** `useWorkspaceLayout({ userId, pageKey, windowId }, defaultPanels, defaultMode)` — scoped versioned storage, transient Focus (non-first panel supported without mutating presets), zero auto-added panels on ultrawide.

## 6. CRUD, Modal & Inspector Patterns
- `useUnsavedChangesGuard(isDirty)` — protects against accidental discard.
- `RecordModal` — widths `sm` (360) / `md` (480) / `lg` (640) / `xl` (800), 44px header, 56px footer, 16px padding, 6px radius, max 85vh, body-only scroll, Cancel before Primary/Destructive.
- `RecordInspector` — right docked 360px default (min 280px, max 50vw), resizable via `Splitter`, independent scroll, sticky header.
- `RecordEditor` — complex multi-section configuration shell with unsaved badge & save/cancel header.

## 7. Stage 2 Normalized Shell Templates & Legacy Compatibility Adapters

### Migrated Shell Templates (Stage 2)
- `TerminalPageShell` (`frontend/src/framework/templates/TerminalPageShell.tsx`): backed by `AnalyticsLayout` (default) or `FixedLayout` (`layout="fixed"`) + `PageHeader` Variant A (`toolbar`, `kpi`, `inspector` slots; deprecated `subtitle` ignored per [UI_COPY_STANDARD.md](./UI_COPY_STANDARD.md)).
- `SettingsPageShell` (`frontend/src/components/core/SettingsPageShell.tsx`): backed by `AnalyticsLayout` / `FixedLayout` + `PageHeader` A.
- `TerminalWorkspaceShell` (`frontend/src/framework/templates/TerminalWorkspaceShell.tsx`): edge-to-edge full-viewport `MultiPaneLayout` supporting independent left Watchlist pane, right DOM/Tick Tape pane, Bottom Dock, drag-resize handles, and transient Focus Mode without unmounting `mainPane` (`KLineChartPro`).
- `SegmentedTabs` & `DropSelect` (`@/components/core`): normalized onto Variant A (`--bg-control`/`--bg-surface`/`--border-active`), v1.3 `32px` Compact heights, normative `--motion-*` tokens, and zero button scale-on-press.

### Legacy Compatibility Adapters (Removal Plan in Stage 3)
The following legacy aliases remain in `tokens.css` / `motion.css` / `styles.css` so any remaining legacy CSS references stay 100% functional until final Stage 3 audit cleanup:
- CSS vars: `--bg-canvas`, `--bg-panel`, `--bg-elevated`, `--bg-input`, `--border-strong`, `--text-muted`, `--bull`, `--bull-bg`, `--bear`, `--bear-bg`, `--accent-amber`, `--accent-blue`, `--dur-*`, `--ease-pro`.
- Components: `AnimatedNumber` (immediate tabular display without count-up), `TerminalModal`, `SplitViewInspector` (normalized onto v1.3 tokens & `useAnimatedPresence`).
