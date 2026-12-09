import * as React from "react";

import { cn } from "cn";
import { Maximize2, Minimize2, X } from "lucide-react";

import { IconButton } from "./TerminalButton";

export interface PanelProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Docked panels share an outer container border with 0px internal radius (MD §3, §12). */
  docked?: boolean;
  /** Optional PanelHeader slot */
  header?: React.ReactNode;
  /** Optional PanelFooter slot */
  footer?: React.ReactNode;
  /** Apply default 12px inner padding to body */
  padded?: boolean;
  /** When true, body becomes the explicit vertical/horizontal scroll owner */
  scrollable?: boolean;
  bodyClassName?: string;
}

/**
 * Institutional Panel (MD §3, §10, §12):
 * - Independent panel: radius 4px, border 1px `--border-default`, surface `--bg-surface`, zero shadow.
 * - Docked panel: radius 0px, no redundant double border.
 */
export const Panel = React.forwardRef<HTMLDivElement, PanelProps>(function Panel(
  {
    docked = false,
    header,
    footer,
    padded = false,
    scrollable = false,
    className,
    bodyClassName,
    children,
    ...props
  },
  ref,
) {
  return (
    <section
      ref={ref}
      data-ds-surface="true"
      className={cn(
        "flex min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--bg-surface)] text-[var(--text-primary)]",
        docked
          ? "rounded-[var(--radius-internal-docked)]"
          : "rounded-[var(--radius-panel)] border border-[var(--border-default)]",
        className,
      )}
      {...props}
    >
      {header}
      <div
        className={cn(
          "min-h-0 min-w-0 flex-1",
          scrollable ? "scroll-owner" : "overflow-hidden",
          padded && "p-[var(--panel-padding)]",
          bodyClassName,
        )}
      >
        {children}
      </div>
      {footer}
    </section>
  );
});

export interface PanelHeaderProps {
  title: React.ReactNode;
  icon?: React.ReactNode;
  meta?: React.ReactNode;
  actions?: React.ReactNode;
  /** Focus / Restore toggle for MultiPane / Dashboard panels (MD §12) */
  focused?: boolean;
  onToggleFocus?: () => void;
  /** Hide/Close panel button (MD §12) */
  onClose?: () => void;
  closeLabel?: string;
  className?: string;
}

/**
 * Compact 32px PanelHeader (MD §3, §4, §12).
 */
export function PanelHeader({
  title,
  icon,
  meta,
  actions,
  focused = false,
  onToggleFocus,
  onClose,
  closeLabel = "Скрыть панель",
  className,
}: PanelHeaderProps) {
  return (
    <div
      className={cn(
        "flex h-[var(--panel-header-height)] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        {icon ? <span className="shrink-0 text-[var(--text-secondary)] [&_svg]:size-[var(--icon-sm)]">{icon}</span> : null}
        <h2 className="truncate text-[var(--font-panel)] font-semibold text-[var(--text-primary)]">{title}</h2>
        {meta ? <span className="shrink-0 text-[var(--font-meta)] text-[var(--text-secondary)]">{meta}</span> : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {actions}
        {onToggleFocus ? (
          <IconButton
            size="xs"
            variant="ghost"
            active={focused}
            label={focused ? "Восстановить раскладку" : "Развернуть панель (Focus)"}
            icon={focused ? <Minimize2 /> : <Maximize2 />}
            onClick={onToggleFocus}
          />
        ) : null}
        {onClose ? (
          <IconButton size="xs" variant="ghost" label={closeLabel} icon={<X />} onClick={onClose} />
        ) : null}
      </div>
    </div>
  );
}

export interface PanelFooterProps extends React.HTMLAttributes<HTMLDivElement> {
  children: React.ReactNode;
}

export function PanelFooter({ children, className, ...props }: PanelFooterProps) {
  return (
    <div
      className={cn(
        "flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5 text-[var(--font-meta)] text-[var(--text-secondary)]",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

export interface ScrollAreaProps extends React.HTMLAttributes<HTMLDivElement> {
  axis?: "y" | "x" | "both";
}

/**
 * Explicit scroll owner container with `min-h-0 min-w-0`, 6px neutral scrollbar,
 * `overscroll-behavior: contain`, and `scrollbar-gutter: stable` (MD §10).
 */
export const ScrollArea = React.forwardRef<HTMLDivElement, ScrollAreaProps>(function ScrollArea(
  { axis = "y", className, children, ...props },
  ref,
) {
  const overflowClass =
    axis === "x"
      ? "overflow-x-auto overflow-y-hidden"
      : axis === "both"
        ? "overflow-auto"
        : "overflow-y-auto overflow-x-hidden";

  return (
    <div ref={ref} className={cn("scroll-owner", overflowClass, className)} {...props}>
      {children}
    </div>
  );
});
