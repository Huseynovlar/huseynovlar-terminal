import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";

export type WorkspaceFocusTarget = "chart" | "intelligence" | "watchlist" | "microstructure" | "dock" | null;

interface TerminalWorkspaceShellProps {
  /** 44px single-line top bar (ticker switcher, price, KPIs, actions). */
  topBar: ReactNode;
  /** Optional 40px WorkspaceToolbar (panel toggles, Focus/Restore, MultiChart link, Named Presets). */
  workspaceToolbar?: ReactNode;
  /** Optional inline banner below top bar (e.g. AI Brief). */
  banner?: ReactNode;
  /** Optional left side pane (e.g. Asset Intelligence). */
  leftPane?: ReactNode;
  /** Desktop pixel width for the left side pane (clamped to 200px..30vw). */
  leftWidth?: number;
  /** Whether the left pane is currently visible (kept hidden via CSS when false). */
  leftVisible?: boolean;
  /** Drag handler for resizing the left side pane on desktop. */
  onLeftResizeStart?: (e: ReactMouseEvent) => void;
  /** Primary center workspace pane (e.g. KLineChartPro). Always stays mounted to preserve chart/WSS state. */
  mainPane: ReactNode;
  /** Optional right side pane (e.g. MicrostructurePanel: DOM + Tick Chart). */
  sidePane?: ReactNode;
  /** Desktop pixel width for the right side pane (clamped to 240px..38vw). */
  sideWidth?: number;
  /** Whether the right side pane is currently visible. */
  sideVisible?: boolean;
  /** Drag handler for resizing the right side pane on desktop. */
  onSideResizeStart?: (e: ReactMouseEvent) => void;
  /** Optional compact strip above bottom dock (e.g. active MT5 robots). */
  strip?: ReactNode;
  /** Optional bottom dock content. */
  bottomDock?: ReactNode;
  /** Desktop pixel height for the bottom dock (clamped to max 45vh). */
  dockHeight?: number;
  /** Whether the bottom dock is collapsed to its 36px tab bar. */
  dockCollapsed?: boolean;
  /** Whether the bottom dock is visible at all. */
  dockVisible?: boolean;
  /** Drag handler for resizing the bottom dock vertically. */
  onDockResizeStart?: (e: ReactMouseEvent) => void;
  /** Transient Focus Mode target (MD §12): expands chosen pane without unmounting chart or mutating presets. */
  focusedPanel?: WorkspaceFocusTarget;
  /** Optional modals/dialogs rendered inside the workspace root. */
  overlays?: ReactNode;
}

/**
 * Unified edge-to-edge full-viewport trading workspace template (MD v1.4 §10, §12).
 * - Stretches cleanly to 100% viewport height with zero empty bottom strips.
 * - Supports independent hide/show/resize of Asset Intelligence (left), DOM/Tick Tape (right), and Bottom Dock.
 * - Supports transient Focus Mode for ANY panel (including chart focus) without unmounting `mainPane`.
 */
export function TerminalWorkspaceShell({
  topBar,
  workspaceToolbar,
  banner,
  leftPane,
  leftWidth = 240,
  leftVisible = true,
  onLeftResizeStart,
  mainPane,
  sidePane,
  sideWidth = 280,
  sideVisible = true,
  onSideResizeStart,
  strip,
  bottomDock,
  dockHeight = 188,
  dockCollapsed = false,
  dockVisible = true,
  onDockResizeStart,
  focusedPanel = null,
  overlays,
}: TerminalWorkspaceShellProps) {
  const isLeftFocused = focusedPanel === "intelligence" || focusedPanel === "watchlist";
  const showLeft = Boolean(leftPane) && (isLeftFocused || (!focusedPanel && leftVisible));
  const showChart = !focusedPanel || focusedPanel === "chart";
  const showRight = Boolean(sidePane) && (focusedPanel === "microstructure" || (!focusedPanel && sideVisible));
  const showStrip = Boolean(strip) && !focusedPanel;
  const showDock = Boolean(bottomDock) && (focusedPanel === "dock" || (!focusedPanel && dockVisible));
  const showUpperRow = showLeft || showChart || showRight;

  return (
    <div
      data-content-padding="false"
      data-layout-kind="multipane"
      className="flex h-full min-h-0 w-full flex-1 flex-col bg-[var(--bg-workspace)] text-[var(--text-primary)] lg:overflow-hidden"
    >
      {/* 1. TOP BAR (44px) */}
      <div className="flex min-h-[var(--page-header-height)] shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-1 lg:h-[var(--page-header-height)] lg:flex-nowrap lg:py-0">
        {topBar}
      </div>

      {/* OPTIONAL WORKSPACE TOOLBAR (40px, white surface v1.4) */}
      {workspaceToolbar ? (
        <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5">
          {workspaceToolbar}
        </div>
      ) : null}

      {/* OPTIONAL INLINE BANNER */}
      {banner}

      {/* 2. MAIN WORKSPACE: LEFT ASSET INTELLIGENCE + CHART + RIGHT DOM/TAPE */}
      <div
        className={`flex min-h-0 flex-col lg:flex-row lg:overflow-hidden ${
          showUpperRow ? "flex-1" : "hidden"
        }`}
      >
        {/* LEFT PANE (Asset Intelligence) */}
        {leftPane ? (
          <>
            <div
              className={
                !showLeft
                  ? "hidden"
                  : isLeftFocused
                    ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface)]"
                    : "flex h-[320px] min-h-0 w-full shrink-0 flex-col overflow-hidden border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] lg:h-auto lg:w-[var(--ws-left-w)] lg:min-w-[200px] lg:max-w-[30vw] lg:border-b-0"
              }
              style={isLeftFocused ? undefined : { ["--ws-left-w" as string]: `${leftWidth}px` }}
            >
              {leftPane}
            </div>
            {showLeft && (showChart || showRight) ? (
              onLeftResizeStart ? (
                <div
                  role="separator"
                  aria-orientation="vertical"
                  onMouseDown={onLeftResizeStart}
                  className="hidden w-1 shrink-0 cursor-col-resize bg-[var(--border-subtle)] hover:bg-[var(--color-primary)] lg:block"
                  title="Изменить ширину Watchlist"
                />
              ) : (
                <div className="hidden w-px shrink-0 bg-[var(--border-subtle)] lg:block" />
              )
            ) : null}
          </>
        ) : null}

        {/* CENTER MAIN PANE (Chart — ALWAYS MOUNTED to preserve timeframe/zoom/indicators/overlays/WSS) */}
        <div
          className={
            showChart
              ? "h-[440px] min-h-[320px] min-w-0 shrink-0 lg:h-auto lg:min-h-0 lg:flex-1 lg:shrink"
              : "hidden"
          }
        >
          {mainPane}
        </div>

        {/* RIGHT PANE (DOM + Tick Tape) */}
        {sidePane ? (
          <>
            {showRight && showChart ? (
              onSideResizeStart ? (
                <div
                  role="separator"
                  aria-orientation="vertical"
                  onMouseDown={onSideResizeStart}
                  className="hidden w-1 shrink-0 cursor-col-resize bg-[var(--border-subtle)] hover:bg-[var(--color-primary)] lg:block"
                  title="Изменить ширину DOM / Tick Tape"
                />
              ) : (
                <div className="hidden w-px shrink-0 bg-[var(--border-subtle)] lg:block" />
              )
            ) : null}

            <div
              className={
                !showRight
                  ? "hidden"
                  : focusedPanel === "microstructure"
                    ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface)]"
                    : "h-[440px] min-h-0 w-full shrink-0 overflow-hidden border-t border-[var(--border-subtle)] lg:h-auto lg:w-[var(--ws-side-w)] lg:min-w-[280px] lg:max-w-[38vw] lg:border-t-0"
              }
              style={focusedPanel === "microstructure" ? undefined : { ["--ws-side-w" as string]: `${sideWidth}px` }}
            >
              {sidePane}
            </div>
          </>
        ) : null}
      </div>

      {/* 3. OPTIONAL COMPACT STRIP */}
      {showStrip ? strip : null}

      {/* 4. VERTICAL RESIZE HANDLE + BOTTOM DOCK */}
      {bottomDock ? (
        <>
          {showDock && showUpperRow ? (
            onDockResizeStart ? (
              <div
                role="separator"
                aria-orientation="horizontal"
                onMouseDown={onDockResizeStart}
                className="hidden h-1 shrink-0 cursor-row-resize bg-[var(--border-subtle)] hover:bg-[var(--color-primary)] lg:block"
                title="Изменить высоту нижней панели"
              />
            ) : (
              <div className="h-px shrink-0 bg-[var(--border-subtle)]" />
            )
          ) : null}

          <div
            className={
              !showDock
                ? "hidden"
                : focusedPanel === "dock"
                  ? "flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--bg-surface)]"
                  : "flex shrink-0 flex-col border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] lg:max-h-[45vh] lg:border-t-0"
            }
            style={
              !showDock || focusedPanel === "dock"
                ? undefined
                : { height: dockCollapsed ? 36 : Math.max(200, dockHeight) }
            }
          >
            {bottomDock}
          </div>
        </>
      ) : null}

      {overlays}
    </div>
  );
}
