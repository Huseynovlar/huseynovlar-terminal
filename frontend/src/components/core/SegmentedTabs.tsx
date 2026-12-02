import * as React from "react";

import { cn } from "cn";

export interface SegmentedTabItem<T extends string = string> {
  id: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  disabled?: boolean;
}

export interface SegmentedTabsProps<T extends string = string> {
  items: ReadonlyArray<SegmentedTabItem<T>>;
  value: T;
  onChange: (value: T) => void;
  size?: "xs" | "sm" | "md";
  className?: string;
  fullWidth?: boolean;
  "aria-label"?: string;
}

const SIZE_CLASSES: Record<"xs" | "sm" | "md", string> = {
  xs: "px-2 py-0.5 text-[10.5px]",
  sm: "px-2.5 py-1 text-[11.5px]",
  md: "px-3 py-1.5 text-[12px]",
};

/**
 * Unified institutional SegmentedTabs control (bug-3 §2.2).
 * - Explicit container surface (`bg-[var(--bg-elevated)]` + `1px solid var(--border-subtle)` + `4px` radius).
 * - Unified active tab fill (`bg-[var(--bg-panel)]` + `border-[var(--border-strong)]` + crisp primary text).
 * - Zero orange/ad-hoc colors, zero missing backgrounds, 130ms GPU transition.
 */
export function SegmentedTabs<T extends string = string>({
  items,
  value,
  onChange,
  size = "sm",
  className,
  fullWidth = false,
  "aria-label": ariaLabel,
}: SegmentedTabsProps<T>) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={cn(
        "inline-flex flex-wrap items-center gap-0.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5",
        fullWidth && "flex w-full",
        className,
      )}
    >
      {items.map((item) => {
        const active = item.id === value;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={item.disabled}
            onClick={() => {
              if (!item.disabled && item.id !== value) onChange(item.id);
            }}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 rounded-[3px] border font-medium transition-colors duration-150 select-none",
              SIZE_CLASSES[size],
              fullWidth && "flex-1",
              active
                ? "border-[var(--border-strong)] bg-[var(--bg-panel)] text-[var(--text-primary)]"
                : "border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-panel)]/50 hover:text-[var(--text-primary)]",
              item.disabled && "cursor-not-allowed opacity-45",
            )}
          >
            {item.icon ? <span className="shrink-0 opacity-85">{item.icon}</span> : null}
            <span className="truncate">{item.label}</span>
            {item.badge !== undefined && item.badge !== null ? (
              <span
                className={cn(
                  "rounded-[2px] px-1 py-px font-mono text-[10px] tabular-nums",
                  active
                    ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                    : "bg-[var(--bg-panel)]/60 text-[var(--text-muted)]",
                )}
              >
                {item.badge}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
