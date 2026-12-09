import * as React from "react";

import { cn } from "cn";

export interface MetricItem {
  id: string;
  label: React.ReactNode;
  value: React.ReactNode;
  subValue?: React.ReactNode;
  tone?: "default" | "profit" | "loss" | "warning";
  title?: string;
}

export interface MetricGridProps {
  items: ReadonlyArray<MetricItem>;
  /** Number of columns on desktop (default adapts to items.length, max 6) */
  columns?: 2 | 3 | 4 | 5 | 6;
  className?: string;
}

const TONE_CLASS: Record<NonNullable<MetricItem["tone"]>, string> = {
  default: "text-[var(--text-primary)]",
  profit: "text-[var(--color-profit)]",
  loss: "text-[var(--color-loss)]",
  warning: "text-[var(--color-warning)]",
};

const COL_CLASSES: Record<2 | 3 | 4 | 5 | 6, string> = {
  2: "grid-cols-1 sm:grid-cols-2",
  3: "grid-cols-1 sm:grid-cols-3",
  4: "grid-cols-2 lg:grid-cols-4",
  5: "grid-cols-2 lg:grid-cols-5",
  6: "grid-cols-2 md:grid-cols-3 lg:grid-cols-6",
};

/**
 * MetricGrid — Variant B (MD §8):
 * Standard unified KPI block for analytical & financial pages.
 * Single surface, shared outer border (4px radius), 1px internal dividers,
 * 11px label, 20px semibold tabular value, ZERO decorative icons or separate cards.
 */
export function MetricGrid({ items, columns, className }: MetricGridProps) {
  const colCount = columns ?? (Math.min(6, Math.max(2, items.length)) as 2 | 3 | 4 | 5 | 6);
  return (
    <div
      data-ds-surface="true"
      className={cn(
        "grid overflow-hidden rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)] divide-y sm:divide-y-0 sm:divide-x divide-[var(--border-subtle)]",
        COL_CLASSES[colCount],
        className,
      )}
    >
      {items.map((item) => (
        <div key={item.id} title={item.title} className="flex min-w-0 flex-col justify-center gap-0.5 px-3 py-2.5">
          <span className="truncate text-[var(--font-meta)] font-medium text-[var(--text-secondary)]">
            {item.label}
          </span>
          <div className="flex items-baseline justify-between gap-2">
            <span
              className={cn(
                "financial-number truncate text-[var(--font-kpi)] font-semibold leading-tight",
                TONE_CLASS[item.tone ?? "default"],
              )}
            >
              {item.value}
            </span>
            {item.subValue ? (
              <span className="financial-number shrink-0 text-[11px] font-medium text-[var(--text-secondary)]">
                {item.subValue}
              </span>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  );
}

export interface MetricStripProps {
  items: ReadonlyArray<MetricItem>;
  className?: string;
}

/**
 * MetricStrip — Variant C (MD §8, §9):
 * Compact horizontal metric row for Topbar, Asset Terminal, and dense trading toolbars.
 * No cards, stable tabular numbers, 11px label + 12-13px medium value.
 */
export function MetricStrip({ items, className }: MetricStripProps) {
  return (
    <div className={cn("inline-flex min-w-0 items-center divide-x divide-[var(--border-subtle)]", className)}>
      {items.map((item) => (
        <div key={item.id} title={item.title} className="flex shrink-0 items-baseline gap-1.5 px-2.5 first:pl-0 last:pr-0">
          <span className="text-[11px] text-[var(--text-secondary)]">{item.label}</span>
          <span
            className={cn(
              "financial-number text-[12px] font-semibold",
              TONE_CLASS[item.tone ?? "default"],
            )}
          >
            {item.value}
          </span>
        </div>
      ))}
    </div>
  );
}
