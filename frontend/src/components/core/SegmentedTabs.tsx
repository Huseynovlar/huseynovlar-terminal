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
  /** v1.3 control scale: xs (24px), sm (32px), md (36px); 'toolbar' (30px) exclusively for 40px PageToolbar (MD §6). */
  size?: "xs" | "toolbar" | "sm" | "md";
  className?: string;
  fullWidth?: boolean;
  "aria-label"?: string;
}

const SIZE_CLASSES: Record<"xs" | "toolbar" | "sm" | "md", string> = {
  xs: "h-[var(--control-xs)] px-2 text-[11px]",
  toolbar: "h-[30px] px-2.5 text-[12px]",
  sm: "h-[var(--control-sm)] px-3 text-[12px]",
  md: "h-[var(--control-md)] px-3.5 text-[13px]",
};

interface IndicatorRect {
  x: number;
  y: number;
  width: number;
  height: number;
  ready: boolean;
}

/**
 * Institutional PageTabs/SegmentedTabs adapter (MD v1.3 §6 Variant A + §31 Motion):
 * - Neutral `control-track` (`--bg-control`), active tab on `--bg-surface` with `--border-active`.
 * - Zero scale-on-press; uses `--motion-standard` & `--ease-standard`.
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
        "relative inline-flex flex-wrap items-center gap-1 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-control)] p-[3px]",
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
              "transform var(--motion-standard) var(--ease-standard), width var(--motion-standard) var(--ease-standard), height var(--motion-standard) var(--ease-standard)",
          }}
          className="pointer-events-none absolute top-0 left-0 z-0 rounded-[3px] border border-[var(--border-active)] bg-[var(--bg-surface)]"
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
            data-no-press="true"
            disabled={item.disabled}
            onClick={() => {
              if (!item.disabled && item.id !== value) onChange(item.id);
            }}
            className={cn(
              "relative z-[1] inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[3px] border font-medium select-none transition-colors duration-[var(--motion-micro)]",
              SIZE_CLASSES[size],
              fullWidth && "flex-1",
              active
                ? indicator.ready
                  ? "border-transparent bg-transparent text-[var(--text-primary)]"
                  : "border-[var(--border-active)] bg-[var(--bg-surface)] text-[var(--text-primary)]"
                : "border-transparent bg-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]",
              item.disabled && "cursor-not-allowed opacity-45",
            )}
          >
            {item.icon ? <span className="shrink-0 opacity-85">{item.icon}</span> : null}
            <span className="truncate">{item.label}</span>
            {item.badge !== undefined && item.badge !== null ? (
              <span
                className={cn(
                  "financial-number rounded-[2px] px-1 py-px text-[10px] font-medium transition-colors duration-[var(--motion-micro)]",
                  active
                    ? "bg-[var(--bg-toolbar)] text-[var(--text-primary)]"
                    : "bg-[var(--bg-surface)]/60 text-[var(--text-secondary)]",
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
