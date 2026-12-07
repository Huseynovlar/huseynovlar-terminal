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
  xs: "h-[30px] px-2.5 text-[12px]",
  sm: "h-8 px-3 text-[12px]",
  md: "h-8 px-3.5 text-[13px]",
};

interface IndicatorRect {
  x: number;
  y: number;
  width: number;
  height: number;
  ready: boolean;
}

/**
 * Unified institutional SegmentedTabs control (v2.2-1 §5.1 + UI-MOTION-PRO §2.2).
 * - Solid 30-32px height (`h-8`), `px-3`, `12-13px` font-medium, `4px` radius, `1px solid var(--border-subtle)`.
 * - GPU-accelerated sliding active indicator (`180ms cubic-bezier(0.2, 0.8, 0.2, 1)`).
 * - Tactile `active:scale-[0.98]` press (`90ms`).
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
  const listRef = React.useRef<HTMLDivElement | null>(null);
  const tabRefs = React.useRef<Map<string, HTMLButtonElement>>(new Map());
  const [indicator, setIndicator] = React.useState<IndicatorRect>({
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    ready: false,
  });

  const measureIndicator = React.useCallback(() => {
    const container = listRef.current;
    const activeBtn = tabRefs.current.get(value);
    if (!container || !activeBtn) return;
    const x = activeBtn.offsetLeft;
    const y = activeBtn.offsetTop;
    const width = activeBtn.offsetWidth;
    const height = activeBtn.offsetHeight;
    if (width <= 0 || height <= 0) return;
    setIndicator((prev) => {
      if (prev.ready && prev.x === x && prev.y === y && prev.width === width && prev.height === height) {
        return prev;
      }
      return { x, y, width, height, ready: true };
    });
  }, [value]);

  React.useLayoutEffect(() => {
    measureIndicator();
  }, [measureIndicator, items.length, size, fullWidth]);

  React.useEffect(() => {
    const container = listRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measureIndicator());
    ro.observe(container);
    return () => ro.disconnect();
  }, [measureIndicator]);

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={ariaLabel}
      className={cn(
        "relative inline-flex flex-wrap items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5",
        fullWidth && "flex w-full",
        className,
      )}
    >
      {indicator.ready ? (
        <span
          aria-hidden="true"
          style={{
            width: indicator.width,
            height: indicator.height,
            transform: `translate3d(${indicator.x}px, ${indicator.y}px, 0)`,
            transition:
              "transform 180ms var(--ease-pro), width 180ms var(--ease-pro), height 180ms var(--ease-pro)",
          }}
          className="pointer-events-none absolute top-0 left-0 z-0 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-panel)]"
        />
      ) : null}

      {items.map((item) => {
        const active = item.id === value;
        return (
          <button
            key={item.id}
            ref={(el) => {
              if (el) tabRefs.current.set(item.id, el);
              else tabRefs.current.delete(item.id);
            }}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={item.disabled}
            onClick={() => {
              if (!item.disabled && item.id !== value) onChange(item.id);
            }}
            className={cn(
              "relative z-[1] inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[4px] border font-medium select-none transition-[color,border-color,background-color,transform] duration-[150ms] ease-[var(--ease-pro)] active:scale-[0.98]",
              SIZE_CLASSES[size],
              fullWidth && "flex-1",
              active
                ? indicator.ready
                  ? "border-transparent bg-transparent text-[var(--text-primary)]"
                  : "border-[var(--border-strong)] bg-[var(--bg-panel)] text-[var(--text-primary)]"
                : "border-transparent bg-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]",
              item.disabled && "cursor-not-allowed opacity-45",
            )}
          >
            {item.icon ? <span className="shrink-0 opacity-85">{item.icon}</span> : null}
            <span className="truncate">{item.label}</span>
            {item.badge !== undefined && item.badge !== null ? (
              <span
                className={cn(
                  "rounded-[2px] px-1 py-px font-mono text-[10px] tabular-nums transition-colors duration-[150ms]",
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
