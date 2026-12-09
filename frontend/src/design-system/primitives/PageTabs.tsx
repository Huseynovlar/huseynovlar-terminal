import * as React from "react";

import { cn } from "cn";

export interface TabOption<T extends string = string> {
  id: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  disabled?: boolean;
}

export interface PageTabsProps<T extends string = string> {
  items: ReadonlyArray<TabOption<T>>;
  value: T;
  onChange: (value: T) => void;
  /**
   * "page" (default): full-width 40px white/dark surface bar with 32px tabs (v1.4 §1.1).
   * "panel": compact 32px surface bar with 24px tabs for internal panes (Bottom Dock / DOM).
   */
  variant?: "page" | "panel";
  /** Expand to full available width (defaults to true for page tabs). */
  fullWidth?: boolean;
  className?: string;
  "aria-label"?: string;
}

/**
 * PageTabs — v1.4 Normative Primary Navigation Tabs (§1.1):
 * - White surface (`--bg-surface` / dark `#171E28`), 1px `--border-default`, radius 4px.
 * - Exact outer height 40px (`box-border`: 2px border + 6px vertical padding + 32px tab = 40px).
 * - Active tab: solid primary blue (`--color-primary`) with white text (`--text-on-primary`), font 12/600.
 * - Inactive tab: transparent with `--text-secondary`, hover `--bg-hover` / `--text-primary`, font 12/500.
 * - Horizontal scroll overflow only (`flex-nowrap overflow-x-auto`), auto-scroll active tab into view, full keyboard support.
 */
export function PageTabs<T extends string = string>({
  items,
  value,
  onChange,
  variant = "page",
  fullWidth,
  className,
  "aria-label": ariaLabel = "Навигация по вкладкам",
}: PageTabsProps<T>) {
  const btnRefs = React.useRef<Map<string, HTMLButtonElement>>(new Map());
  const isPanel = variant === "panel";
  const effectiveFullWidth = fullWidth ?? !isPanel;

  React.useEffect(() => {
    const activeEl = btnRefs.current.get(value);
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ inline: "nearest", block: "nearest" });
    }
  }, [value]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const enabled = items.filter((i) => !i.disabled);
    if (enabled.length === 0) return;
    const currentIdx = enabled.findIndex((i) => i.id === value);
    let nextIdx = currentIdx;
    if (event.key === "ArrowRight") nextIdx = (currentIdx + 1) % enabled.length;
    else if (event.key === "ArrowLeft") nextIdx = (currentIdx - 1 + enabled.length) % enabled.length;
    else if (event.key === "Home") nextIdx = 0;
    else if (event.key === "End") nextIdx = enabled.length - 1;
    else return;

    event.preventDefault();
    const target = enabled[nextIdx];
    if (target) {
      onChange(target.id);
      btnRefs.current.get(target.id)?.focus();
    }
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      data-ds-tabs={variant}
      onKeyDown={handleKeyDown}
      className={cn(
        "pro-scroll box-border max-w-full flex-nowrap items-center gap-[var(--tight-gap)] overflow-x-auto rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[3px]",
        effectiveFullWidth ? "flex w-full" : "inline-flex",
        isPanel ? "h-[var(--control-sm)]" : "h-[var(--page-tabs-height)]",
        className,
      )}
    >
      {items.map((item) => {
        const active = item.id === value;
        return (
          <button
            key={item.id}
            ref={(el) => {
              if (el) btnRefs.current.set(item.id, el);
              else btnRefs.current.delete(item.id);
            }}
            type="button"
            role="tab"
            data-no-press="true"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            disabled={item.disabled}
            onClick={() => !item.disabled && item.id !== value && onChange(item.id)}
            className={cn(
              "inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[3px] border select-none transition-[background-color,border-color,color] duration-[var(--motion-fast)] ease-[var(--ease-standard)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--focus-ring)]",
              isPanel
                ? "h-[var(--control-xs)] px-2.5 text-[var(--font-control-xs)]"
                : "h-[var(--control-sm)] px-3 text-[var(--font-control-sm)]",
              active
                ? "border-[var(--color-primary)] bg-[var(--color-primary)] font-semibold text-[var(--text-on-primary)]"
                : "border-transparent bg-transparent font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]",
              item.disabled && "cursor-not-allowed opacity-45",
            )}
          >
            {item.icon ? <span className="shrink-0 [&_svg]:size-[var(--icon-sm)]">{item.icon}</span> : null}
            <span>{item.label}</span>
            {item.badge !== undefined && item.badge !== null ? (
              <span
                className={cn(
                  "financial-number rounded-[2px] px-1.5 py-px text-[10px] font-semibold",
                  active
                    ? "bg-white/20 text-[var(--text-on-primary)]"
                    : "bg-[var(--bg-toolbar)] text-[var(--text-secondary)]",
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

export interface SegmentedControlProps<T extends string = string> {
  items: ReadonlyArray<TabOption<T>>;
  value: T;
  onChange: (value: T) => void;
  /** sm = 32px (standard toolbar parameters/Real-Demo-All/periods/modes), xs = 24px (chart micro tools/timeframes) */
  size?: "sm" | "xs";
  /** Equal width items (e.g. 36px timeframe buttons) */
  equalWidth?: boolean;
  className?: string;
  "aria-label"?: string;
}

/**
 * SegmentedControl — v1.4 Normative Mode / Parameter Switcher (§1.1):
 * - Track uses `--bg-toolbar` (`#F1F4F8` light / `#202936` dark) with 1px `--border-default`.
 * - Active item uses primary blue `--color-primary` with white text `--text-on-primary`; inactive items are neutral.
 * - Outer height: 32px (`sm`, standard toolbar) or 24px (`xs`, chart/table micro controls).
 */
export function SegmentedControl<T extends string = string>({
  items,
  value,
  onChange,
  size = "sm",
  equalWidth = false,
  className,
  "aria-label": ariaLabel = "Выбор параметра",
}: SegmentedControlProps<T>) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      data-ds-segmented={size}
      className={cn(
        "box-border inline-flex shrink-0 items-center gap-0.5 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-toolbar)] p-[2px]",
        size === "xs" ? "h-[var(--control-xs)]" : "h-[var(--control-sm)]",
        className,
      )}
    >
      {items.map((item) => {
        const active = item.id === value;
        return (
          <button
            key={item.id}
            type="button"
            role="radio"
            data-no-press="true"
            aria-checked={active}
            disabled={item.disabled}
            onClick={() => !item.disabled && item.id !== value && onChange(item.id)}
            className={cn(
              "inline-flex h-full shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-[3px] select-none transition-[background-color,color] duration-[var(--motion-fast)] ease-[var(--ease-standard)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--focus-ring)]",
              size === "xs"
                ? "px-1.5 text-[var(--font-control-xs)] font-medium"
                : "px-2.5 text-[var(--font-control-sm)] font-medium",
              equalWidth && "min-w-[var(--timeframe-width)]",
              active
                ? "bg-[var(--color-primary)] font-semibold text-[var(--text-on-primary)]"
                : "bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]",
              item.disabled && "cursor-not-allowed opacity-45",
            )}
          >
            {item.icon ? <span className="shrink-0 [&_svg]:size-3.5">{item.icon}</span> : null}
            <span>{item.label}</span>
          </button>
        );
      })}
    </div>
  );
}
