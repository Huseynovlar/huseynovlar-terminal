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
  className?: string;
  "aria-label"?: string;
}

/**
 * PageTabs — Variant A (MD §6):
 * - Neutral `control-track` container (`--bg-control`), padding 3px, radius 4px.
 * - Active tab sits on `--bg-surface` with reinforced neutral border `--border-active`.
 * - Inactive tabs are transparent with neutral secondary text.
 * - Fits cleanly inside 40px PageToolbar (tab height 30px + 2*3px padding + 2px border = 38px).
 * - Horizontal scroll overflow instead of uncontrolled two-row wrapping.
 * - Full keyboard navigation (ArrowLeft / ArrowRight / Home / End).
 */
export function PageTabs<T extends string = string>({
  items,
  value,
  onChange,
  className,
  "aria-label": ariaLabel = "Навигация по вкладкам",
}: PageTabsProps<T>) {
  const btnRefs = React.useRef<Map<string, HTMLButtonElement>>(new Map());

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
      onKeyDown={handleKeyDown}
      className={cn(
        "pro-scroll inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-control)] p-[3px]",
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
              "inline-flex h-[30px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[3px] border px-3 text-[var(--font-control)] font-medium select-none transition-[background-color,border-color,color] duration-[var(--motion-fast)] ease-[var(--ease-standard)]",
              active
                ? "border-[var(--border-active)] bg-[var(--bg-surface)] text-[var(--text-primary)]"
                : "border-transparent bg-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]",
              item.disabled && "cursor-not-allowed opacity-45",
            )}
          >
            {item.icon ? <span className="shrink-0 [&_svg]:size-[var(--icon-sm)]">{item.icon}</span> : null}
            <span>{item.label}</span>
            {item.badge !== undefined && item.badge !== null ? (
              <span className="financial-number rounded-[2px] bg-[var(--bg-toolbar)] px-1.5 py-px text-[10px] font-semibold text-[var(--text-secondary)]">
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
  /** sm = 28px (default parameters/periods/modes), xs = 24px (chart micro tools/timeframes) */
  size?: "sm" | "xs";
  /** Equal width items (e.g. 36px timeframe buttons) */
  equalWidth?: boolean;
  className?: string;
  "aria-label"?: string;
}

/**
 * SegmentedControl — Variant B (MD v1.3 §6):
 * - Compact parameter / period / mode / timeframe selector (NOT primary page navigation).
 * - Active item uses primary blue `#2563EB` with `#FFFFFF` text; inactive items are neutral.
 * - Total height: 32px (`sm`, matches Compact controls in 40px PageToolbar) or 24px (`xs`, Micro chart controls).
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
      className={cn(
        "inline-flex items-center gap-0.5 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-control)] p-[2px]",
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
              "inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-[3px] font-medium select-none transition-[background-color,color] duration-[var(--motion-fast)] ease-[var(--ease-standard)]",
              size === "xs"
                ? "h-[18px] px-1.5 text-[11px]"
                : "h-[26px] px-2.5 text-[12px]",
              equalWidth && "min-w-[var(--timeframe-width)]",
              active
                ? "bg-[var(--color-primary)] text-[var(--text-on-primary)]"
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
