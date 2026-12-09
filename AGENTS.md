# AGENTS.md — Huseynovlar Institutional Terminal

Entry point and operational contract for AI coding agents and engineers working on `Huseynovlar/huseynovlar-terminal`.

---

## 1. Mandatory Reading Order

At the start of every new task or session, before inspecting or modifying project code, verify `git branch --show-current` is `main` and run `git status --short`. If the working tree is clean, run `git pull --ff-only origin main` and verify the result. If the tree is dirty, the pull fails, or local and remote history diverge, stop and report the issue without discarding changes, auto-stashing, rebasing, or force-pushing. Work only on `main`; never create branches or worktrees. Recheck remote changes before pushing; never overwrite concurrent changes.

After successful synchronization, read in this order:

1. [`docs/TERMINAL_MASTER_DEVELOPMENT_GUIDE.md`](./docs/TERMINAL_MASTER_DEVELOPMENT_GUIDE.md) — **Self-contained master guide** (architecture, design system v1.4, real imports/props, layouts, CRUD, API/WSS, Motion System, testing, rules).
2. [`docs/TERMINAL_DESIGN_SYSTEM.md`](./docs/TERMINAL_DESIGN_SYSTEM.md) — Normative UI/UX specification (**v1.0, rev 1.4**).
3. [`docs/UI_COPY_STANDARD.md`](./docs/UI_COPY_STANDARD.md) — Mandatory RU/EN UI copy standard (zero marketing fluff, preserve financial precision & risk warnings).
4. [`frontend/AGENTS.md`](./frontend/AGENTS.md) — Frontend framework conventions (TanStack Start, React 19, Tailwind v4, shadcn `base-nova`, Biome).
5. [`docs/DESIGN_MIGRATION_PROGRESS.md`](./docs/DESIGN_MIGRATION_PROGRESS.md) — Current stage status, motion inventory, and handoff state.

---

## 2. Protected Contracts (NEVER Violate)

1. **Monitoring & Analytics First (MD §0.2):**
   - This terminal monitors and analyzes automated trading.
   - **NEVER** add manual BUY/SELL order execution forms, execution endpoints, trading shortcuts, drag-to-trade, or new trading write paths (`MD §20 = NOT APPLICABLE`).
   - Preserve all existing authorized operational controls (e.g., `KillSwitchModal` with 2FA, MT5 Docker container lifecycle, account/robot/treasury CRUD).
2. **Backend, MT5 Bridge & Financial Integrity:**
   - Do **not** alter trading robot algorithms, MT5 Bridge (`mql5/`), `ep_ipc`, risk calculations, financial math (including `USC ÷ 100 → USD`), WSS protocols, PostgreSQL/Redis schemas, RBAC permissions, or auth/session security unless explicitly tasked in a dedicated backend ticket.
   - Never fabricate `0.00` for missing financial data (`—` via `MISSING_VALUE`).
   - Never display `LIVE` solely from `livePrice !== null` or an open WebSocket; always verify real data freshness (`isLiveDataFresh` / `resolveLiveFreshnessState` from `@/design-system`).
3. **Desktop Multi-Window & Session Integrity (Tauri v2):**
   - Maintain shared session, unified `Lock/Unlock` (0ms instant unlock), single-window-per-action, and independent workspace layouts per window (`windowId`).
4. **Deployment & CI:**
   - Never modify `.github/workflows/deploy-production.yml` or bypass CI/branch rules unless explicitly instructed by the repository owner.
   - Never commit secrets, real financial account credentials, `.env` files, or binary build outputs.

---

## 3. UI & Design System Governance (v1.0, rev 1.4)

- **Single Source of Visual Truth:** `frontend/src/styles/tokens.css` and `import { ... } from "@/design-system"`.
- **Control & Input Scale (`40 / 36 / 32 / 24 px`):** `--control-lg` (40), `--control-md` (36), `--control-sm` (32), `--control-xs` (24 — mandatory inside table rows). Legacy 28px (`h-7`) controls are prohibited on interactive controls. Primary `PageTabs` use a full-width white surface (`--bg-surface`, `40px` bar, `32px` tabs, solid blue `#2563EB` active tab with white text); `SegmentedControl` uses `--bg-toolbar` track (`32px` / `24px`); table pagination uses white `--bg-surface` (`36px`, `24px` controls).
- **No Legacy CSS Aliases in Feature Code:** Always use normative tokens (`--bg-workspace`, `--bg-surface`, `--bg-toolbar`, `--bg-control`, `--border-default`, `--border-subtle`, `--border-active`, `--text-primary`, `--text-secondary`, `--color-primary`, `--color-profit`, `--color-loss`, `--color-warning`, `--motion-*`, `--ease-*`). Never use legacy `--bg-canvas`, `--bg-panel`, `--bg-elevated`, `--border-strong`, `--text-muted`, `--bull`, `--bear`, `--accent-blue`, `--accent-amber`, `--dur-*`, or `--ease-pro`.
- **No Empty Bottom Strips:** Use `FixedLayout`, `AnalyticsLayout`, `MultiPaneLayout`, or `DashboardLayout` with explicit `scroll-owner` (`ScrollArea`) and zero `h-[calc(100d?vh-X)]` hacks.
- **Motion System (MD §31):** See [`docs/MOTION_SYSTEM.md`](./docs/MOTION_SYSTEM.md). Zero `animate-pulse`, zero `transition-all`, zero hardcoded Tailwind `duration-*`, zero permanent `will-change`, zero button scale-on-hover/press, zero financial number count-up, zero forced `offsetWidth` reflows on live ticks (use twin keyframes + `isQuoteFlashEnabled`), rAF-coalesced `observeResizeRaf` for charts/maps, 0ms delay on Lock Screen, critical errors, and live prices.
- **Untouched Shadcn Wrappers:** Do not modify files in `frontend/src/components/ui/` or `frontend/src/components/calendar/`.
- **Reference Templates:** Start any new screen from [`frontend/src/design-system/examples/ReferenceTemplates.tsx`](./frontend/src/design-system/examples/ReferenceTemplates.tsx) and follow [`docs/TERMINAL_DEVELOPMENT_STANDARD.md`](./docs/TERMINAL_DEVELOPMENT_STANDARD.md).

---

## 4. Verification & Documentation Synchronization

After modifying frontend code, ALWAYS run inside `frontend/`:

```bash
npm run lint:safety
npm run typecheck
node --experimental-strip-types --test src/__tests__/*.test.ts
npm run build:vite
```

After modifying backend code (when in scope), run inside `backend/`:

```bash
ruff check app tests ../worker
PYTHONPATH=.:.. pytest -q
```

**Documentation Sync Rule:** Any change to routes, shared components, design tokens, API/WSS contracts, or motion tokens MUST update the corresponding docs (`docs/PAGE_REGISTRY.md`, `docs/UI_COMPONENTS.md`, `docs/DATA_INTEGRATION.md`, `docs/MOTION_SYSTEM.md`, and `docs/TERMINAL_MASTER_DEVELOPMENT_GUIDE.md`) in the same commit set.
