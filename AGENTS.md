# AGENTS.md — Huseynovlar Institutional Terminal

Entry point and operational contract for AI coding agents and engineers working on `Huseynovlar/huseynovlar-terminal`.

---

## 1. Mandatory Reading Order

At the start of every new task or resumed session, verify `git branch --show-current` is `main` and run `git status --short`. Work only on `main`; never create branches or worktrees.

- **New task or clean working tree:** require a clean tree, run `git pull --ff-only origin main`, and verify the result before implementation. If a new task encounters uncommitted changes, stop and report unless the user explicitly authorizes resuming the existing work.
- **Resuming the same unfinished task with a dirty tree:** inspect status and diffs, and reconcile them with verified task progress or user confirmation. Continue only when all outstanding changes are attributable to that task, no other writer is active, and there are no conflicts or unknown changes. Do not pull into a dirty tree. Use `git fetch origin main` to check remote history without modifying the working tree; require `origin/main` to be an ancestor of local `HEAD` before resuming. If the remote has advanced beyond local history, ownership is uncertain, or verification fails, stop and report.
- Before pushing, refresh remote history and verify the push is fast-forward. Never discard changes, auto-stash, rebase, force-push, or overwrite concurrent changes. Stop and report failed synchronization or divergence.

After successful synchronization or verified safe resumption, use task-scoped mandatory reading instead of loading every document in full. All normative requirements remain binding.

- Always read this root AGENTS.md and applicable nested AGENTS.md files.
- Start with the relevant sections of [master guide](./docs/TERMINAL_MASTER_DEVELOPMENT_GUIDE.md); locate headings before extracting sections.
- For UI changes, consult the applicable sections of [design system](./docs/TERMINAL_DESIGN_SYSTEM.md) (v1.0 rev 1.4), [frontend conventions](./frontend/AGENTS.md), and [UI copy standard](./docs/UI_COPY_STANDARD.md) for affected text.
- Consult [migration progress](./docs/DESIGN_MIGRATION_PROGRESS.md) for current stage status and handoff when relevant.
- Follow cross-references and expand reading whenever dependencies, ambiguity, or safety require it. Read complete applicable specifications for broad redesigns, cross-cutting changes, or audits. Never use context savings as a reason to skip a relevant contract or mandatory verification.

### Context and execution efficiency

- Prefer semantic symbol navigation (Serena), structural search (ast-grep), or targeted rg/file reads, whichever is simplest. Use RTK for supported commands and Context Mode for large outputs when available; fall back to ordinary tools otherwise.
- Use Context7 only for relevant external API documentation. Preserve full diagnostic output when compression obscures errors.
- Avoid rereading unchanged material within a task; refresh relevant evidence after synchronization or edits.
- Execute tasks with a single agent. Never spawn or delegate to subagents unless the user explicitly requests it for the current task, and only in exceptional cases. Follow the supplied specification strictly; do not expand scope, initiate unrelated investigations, or duplicate work. Preserve all required acceptance checks. If explicitly authorized, subagents must not edit the shared working tree concurrently or commit/push independently.
- Run targeted tests during implementation, then every applicable mandatory verification in section 4. After repeated unsuccessful fixes, reassess the root cause rather than repeating the same approach.
- Keep final reports concise and evidence-based; explicitly distinguish verified results from blocked checks.
- Never add `[build-desktop]` to commit messages unless explicitly authorized by the repository owner.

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
