import type { ReactNode } from "react";

import { cn } from "cn";

interface TerminalDataPanelProps {
  /** Optional toolbar row rendered above the panel body (search, category pills, sort controls). */
  toolbar?: ReactNode;
  /** Optional footer row rendered below the panel body (pagination, totals, hints). */
  footer?: ReactNode;
  /** Wrap children in a horizontal scroll container for dense data tables (default: true). */
  scrollable?: boolean;
  className?: string;
  bodyClassName?: string;
  children: ReactNode;
}

/**
 * Unified institutional data panel container (Variant A):
 * Crisp 1px border, 4px radius, zero box-shadow, Light/Dark CSS-variable reactive,
 * and responsive horizontal overflow for tables at any viewport width.
 */
export function TerminalDataPanel({
  toolbar,
  footer,
  scrollable = true,
  className,
  bodyClassName,
  children,
}: TerminalDataPanelProps) {
  return (
    <div
      className={cn(
        "flex max-h-full min-h-0 min-w-0 flex-initial flex-col overflow-hidden rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)] tabular-nums",
        className,
      )}
    >
      {toolbar ? (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)]/50 px-3 py-2">
          {toolbar}
        </div>
      ) : null}
      <div
        className={cn(
          "flex min-h-0 flex-initial flex-col",
          scrollable ? "pro-scroll overflow-x-auto overflow-y-hidden" : "overflow-hidden",
          bodyClassName,
        )}
      >
        {children}
      </div>
      {footer ? (
        <div
          data-ds-pagination="true"
          className="flex min-h-[var(--table-footer-height)] shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1 text-[11px] text-[var(--text-secondary)]"
        >
          {footer}
        </div>
      ) : null}
    </div>
  );
}
