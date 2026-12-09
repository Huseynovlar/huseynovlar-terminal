import * as React from "react";

import { cn } from "cn";
import {
  Columns2,
  Eye,
  EyeOff,
  LayoutGrid,
  Maximize2,
  Minimize2,
  PanelBottom,
  PanelLeft,
  PanelRight,
  RotateCcw,
  Save,
  Square,
} from "lucide-react";

import { DropSelect } from "@/components/core/DropSelect";
import { SegmentedControl } from "@/design-system/primitives/PageTabs";
import { ScrollArea } from "@/design-system/primitives/Panel";
import { IconButton, TerminalButton } from "@/design-system/primitives/TerminalButton";
import type { ViewMode } from "@/design-system/tokens";
import type { WorkspacePanelConfig, WorkspacePreset } from "./workspace-store";

/* ============================================================================
 * 1. FixedLayout (MD §10):
 *    Fixed height workspace; header/filters/column header/footer stay visible;
 *    table rows are the sole scroll owner inside `children`.
 * ========================================================================== */
export interface FixedLayoutProps {
  header?: React.ReactNode;
  kpi?: React.ReactNode;
  toolbar?: React.ReactNode;
  /** Optional right-side docked RecordInspector */
  inspector?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}

export function FixedLayout({ header, kpi, toolbar, inspector, children, className }: FixedLayoutProps) {
  return (
    <div
      data-layout-kind="fixed"
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-1 flex-col gap-[var(--panel-gap)] overflow-hidden",
        className,
      )}
    >
      {header ? <div className="flex-none">{header}</div> : null}
      {kpi ? <div className="flex-none">{kpi}</div> : null}
      {toolbar ? <div className="flex-none">{toolbar}</div> : null}
      <div className="flex min-h-0 min-w-0 flex-1 gap-[var(--panel-gap)] overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-[var(--panel-gap)] overflow-hidden">{children}</div>
        {inspector}
      </div>
    </div>
  );
}

/* ============================================================================
 * 2. AnalyticsLayout (MD §10):
 *    PageHeader and primary tabs stay fixed; a single vertical scroll owner
 *    scrolls sequential analytical blocks (MetricGrid, charts, summary tables).
 * ========================================================================== */
export interface AnalyticsLayoutProps {
  header?: React.ReactNode;
  tabs?: React.ReactNode;
  filters?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  bodyClassName?: string;
}

export function AnalyticsLayout({
  header,
  tabs,
  filters,
  children,
  className,
  bodyClassName,
}: AnalyticsLayoutProps) {
  return (
    <div
      data-layout-kind="analytics"
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-1 flex-col gap-[var(--panel-gap)] overflow-hidden",
        className,
      )}
    >
      {header ? <div className="flex-none">{header}</div> : null}
      {tabs ? <div className="flex-none">{tabs}</div> : null}
      {filters ? <div className="flex-none">{filters}</div> : null}
      <ScrollArea
        axis="y"
        className={cn("flex-1 pr-0.5", bodyClassName)}
      >
        <div className="flex flex-col gap-[var(--panel-gap)]">{children}</div>
      </ScrollArea>
    </div>
  );
}

/* ============================================================================
 * 3. MultiPaneLayout (MD §10, §12):
 *    Docked or independent trading/analytical panes with explicit per-pane
 *    scroll owners, Focus Mode of any chosen pane, and clean restore.
 * ========================================================================== */
export interface MultiPaneLayoutProps {
  header?: React.ReactNode;
  toolbar?: React.ReactNode;
  /** When true, applies a shared outer border for docked trading workspaces (gap 0, radius 0 internally) */
  docked?: boolean;
  children: React.ReactNode;
  className?: string;
}

export function MultiPaneLayout({
  header,
  toolbar,
  docked = false,
  children,
  className,
}: MultiPaneLayoutProps) {
  return (
    <div
      data-layout-kind="multipane"
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-1 flex-col gap-[var(--panel-gap)] overflow-hidden",
        className,
      )}
    >
      {header ? <div className="flex-none">{header}</div> : null}
      {toolbar ? <div className="flex-none">{toolbar}</div> : null}
      <div
        className={cn(
          "flex min-h-0 min-w-0 flex-1 overflow-hidden",
          docked
            ? "rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)]"
            : "gap-[var(--panel-gap)]",
        )}
      >
        {children}
      </div>
    </div>
  );
}

/* ============================================================================
 * 4. DashboardLayout (MD §8, §10):
 *    Widget grid with its own internal vertical scroll (never global body scroll).
 * ========================================================================== */
export interface DashboardLayoutProps {
  header?: React.ReactNode;
  toolbar?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}

export function DashboardLayout({ header, toolbar, children, className }: DashboardLayoutProps) {
  return (
    <div
      data-layout-kind="dashboard"
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-1 flex-col gap-[var(--panel-gap)] overflow-hidden",
        className,
      )}
    >
      {header ? <div className="flex-none">{header}</div> : null}
      {toolbar ? <div className="flex-none">{toolbar}</div> : null}
      <ScrollArea axis="y" className="flex-1 pr-0.5">
        <div>{children}</div>
      </ScrollArea>
    </div>
  );
}

/* ============================================================================
 * 5. StatusBar (MD v1.3 §10 — Optional Compact Functional System Bar, 24–28px):
 *    Render ONLY when explicit functional telemetry/status content is present.
 *    Never render an empty placeholder footer strip.
 * ========================================================================== */
export interface StatusBarProps {
  left?: React.ReactNode;
  right?: React.ReactNode;
  className?: string;
}

export function StatusBar({ left, right, className }: StatusBarProps) {
  if (!left && !right) return null;
  return (
    <footer
      data-ds-surface="true"
      className={cn(
        "flex h-[var(--statusbar-height)] shrink-0 items-center justify-between gap-3 border-t border-[var(--border-default)] bg-[var(--bg-toolbar)] px-3 text-[11px] font-medium text-[var(--text-secondary)]",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-3">{left}</div>
      <div className="flex shrink-0 items-center gap-3">{right}</div>
    </footer>
  );
}

/* ============================================================================
 * 6. WorkspaceToolbar (MD v1.3 §12):
 *    Height remains 40px with adapted 3px vertical padding for 32px Compact controls.
 * ========================================================================== */
export type MultiChartSlotLayout = "2x1" | "3" | "2x2";

export interface WorkspaceToolbarProps {
  mode?: ViewMode;
  onModeChange?: (mode: ViewMode) => void;
  multiLayout?: MultiChartSlotLayout;
  onMultiLayoutChange?: (layout: MultiChartSlotLayout) => void;
  panels?: readonly WorkspacePanelConfig[];
  onTogglePanel?: (panelId: string) => void;
  focusedPanelId?: string | null;
  onFocusChart?: () => void;
  onExitFocus?: () => void;
  extraActions?: React.ReactNode;
  presets?: readonly WorkspacePreset[];
  activePresetId?: string;
  onSelectPreset?: (presetId: string) => void;
  onSavePreset?: (name: string) => void;
  onResetLayout?: () => void;
  className?: string;
}

const VIEW_MODE_ITEMS: ReadonlyArray<{ id: ViewMode; label: string; icon: React.ReactNode }> = [
  { id: "single", label: "Single", icon: <Square /> },
  { id: "split", label: "Split", icon: <Columns2 /> },
  { id: "multi", label: "Multi", icon: <LayoutGrid /> },
];

const MULTI_LAYOUT_ITEMS: ReadonlyArray<{ id: MultiChartSlotLayout; label: string }> = [
  { id: "2x1", label: "2" },
  { id: "3", label: "3" },
  { id: "2x2", label: "4" },
];

function resolvePanelIcon(panelId: string, visible: boolean): React.ReactNode {
  if (panelId === "intelligence" || panelId === "watchlist") return <PanelLeft />;
  if (panelId === "microstructure" || panelId === "dom") return <PanelRight />;
  if (panelId === "dock" || panelId === "positions") return <PanelBottom />;
  return visible ? <Eye /> : <EyeOff />;
}

export function WorkspaceToolbar({
  mode,
  onModeChange,
  multiLayout,
  onMultiLayoutChange,
  panels,
  onTogglePanel,
  focusedPanelId,
  onFocusChart,
  onExitFocus,
  extraActions,
  presets,
  activePresetId,
  onSelectPreset,
  onSavePreset,
  onResetLayout,
  className,
}: WorkspaceToolbarProps) {
  const [saving, setSaving] = React.useState(false);
  const [presetName, setPresetName] = React.useState("");
  const popoverRef = React.useRef<HTMLDivElement | null>(null);

  React.useEffect(() => {
    if (!saving) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSaving(false);
    };
    const onOutside = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setSaving(false);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onOutside);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onOutside);
    };
  }, [saving]);

  const handleSaveSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!presetName.trim() || !onSavePreset) return;
    onSavePreset(presetName.trim());
    setPresetName("");
    setSaving(false);
  };

  return (
    <div
      data-ds-workspace-toolbar="true"
      className={cn(
        "relative flex h-[var(--page-toolbar-height)] shrink-0 items-center justify-between gap-2 rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-[3px]",
        className,
      )}
    >
      {/* Left: Compact borderless IconButtons for Asset Intelligence / DOM / Bottom Dock visibility */}
      <div className="flex min-w-0 items-center gap-1">
        {panels && onTogglePanel
          ? panels.map((panel) => (
              <IconButton
                key={panel.id}
                size="sm"
                variant="ghost"
                icon={resolvePanelIcon(panel.id, panel.visible)}
                onClick={() => onTogglePanel(panel.id)}
                aria-pressed={panel.visible}
                label={panel.visible ? `Скрыть: ${panel.label}` : `Показать: ${panel.label}`}
                className={
                  panel.visible
                    ? "border-0 bg-[var(--bg-selected)] text-[var(--color-primary)] hover:bg-[var(--bg-selected)]"
                    : "border-0 bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }
              />
            ))
          : null}
      </div>

      {/* Right: Optional mode selector, Focus/Restore Chart, extraActions (MultiChart), Presets, Save, Reset */}
      <div className="flex shrink-0 items-center gap-1.5">
        {mode && onModeChange ? (
          <SegmentedControl
            size="sm"
            aria-label="Режим рабочего пространства"
            items={VIEW_MODE_ITEMS}
            value={mode}
            onChange={onModeChange}
          />
        ) : null}

        {mode === "multi" && multiLayout && onMultiLayoutChange ? (
          <SegmentedControl<MultiChartSlotLayout>
            size="sm"
            aria-label="Количество графиков в Multi View"
            items={MULTI_LAYOUT_ITEMS}
            value={multiLayout}
            onChange={onMultiLayoutChange}
          />
        ) : null}

        {focusedPanelId && onExitFocus ? (
          <TerminalButton
            size="sm"
            variant="primary"
            leftIcon={<Minimize2 />}
            onClick={onExitFocus}
            title="Восстановить раскладку (Esc)"
          >
            Восстановить
          </TerminalButton>
        ) : onFocusChart ? (
          <IconButton
            size="sm"
            variant="ghost"
            icon={<Square />}
            onClick={onFocusChart}
            label="Фокус на основном графике"
            className="border-0 bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          />
        ) : null}

        {extraActions}

        {presets && presets.length > 0 && onSelectPreset ? (
          <DropSelect
            size="sm"
            aria-label="Сохранённые рабочие пространства"
            value={activePresetId ?? "default"}
            onValueChange={onSelectPreset}
            options={presets.map((p) => ({ value: p.id, label: p.name }))}
            className="w-[156px]"
          />
        ) : null}

        {onSavePreset ? (
          <div ref={popoverRef} className="relative">
            <IconButton
              size="sm"
              variant="ghost"
              label="Сохранить текущую раскладку"
              icon={<Save />}
              onClick={() => setSaving((v) => !v)}
              className={
                saving
                  ? "border-0 bg-[var(--bg-selected)] text-[var(--color-primary)]"
                  : "border-0 bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }
            />
            {saving ? (
              <form
                onSubmit={handleSaveSubmit}
                style={{ boxShadow: "var(--shadow-overlay)" }}
                className="ht-menu-enter absolute right-0 top-[calc(var(--control-sm)+6px)] z-[var(--z-popover)] flex w-64 flex-col gap-2 rounded-[var(--radius-menu)] border border-[var(--border-active)] bg-[var(--bg-surface)] p-2.5"
              >
                <div className="text-[11px] font-semibold text-[var(--text-primary)]">
                  Сохранить раскладку
                </div>
                <input
                  type="text"
                  value={presetName}
                  onChange={(e) => setPresetName(e.target.value)}
                  placeholder="Имя раскладки…"
                  autoFocus
                  className="h-[var(--control-sm)] w-full rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-[12px] text-[var(--text-primary)] outline-none focus-visible:border-[var(--focus-ring)]"
                />
                <div className="flex items-center justify-end gap-1.5">
                  <TerminalButton size="sm" variant="ghost" onClick={() => setSaving(false)}>
                    Отмена
                  </TerminalButton>
                  <TerminalButton size="sm" variant="primary" type="submit" disabled={!presetName.trim()}>
                    Сохранить
                  </TerminalButton>
                </div>
              </form>
            ) : null}
          </div>
        ) : null}

        {onResetLayout ? (
          <IconButton
            size="sm"
            variant="ghost"
            label="Сбросить раскладку по умолчанию"
            icon={<RotateCcw />}
            onClick={onResetLayout}
            className="border-0 bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          />
        ) : null}
      </div>
    </div>
  );
}

export { Maximize2 };
