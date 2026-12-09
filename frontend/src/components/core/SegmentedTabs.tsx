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
  /** v1.4 scale: sm/md/toolbar render 40px white PageTabs bar with 32px tabs; xs renders 32px panel tab bar with 24px tabs. */
  size?: "xs" | "toolbar" | "sm" | "md";
  className?: string;
  fullWidth?: boolean;
  "aria-label"?: string;
}

/**
 * Institutional SegmentedTabs adapter (MD v1.4 §1.1):
 * - Unified with PageTabs: borderless, shadowless transparent container sitting flush inside unified white/dark `PageHeader` (`toolbar` row) or panel header.
 * - Exact 40px primary bar (`32px` tabs, Inter `11px` / `500` inactive, `600` active) or 32px compact panel bar (`24px` tabs, Inter `10px` / `500` inactive, `600` active).
 * - Active tab: solid `--color-primary` with `--text-on-primary` (white); inactive tabs: transparent with zero border; keyboard `focus-visible` ring preserved.
 * - Horizontal scroll overflow only (`flex-nowrap overflow-x-auto`), full keyboard navigation.
 */
export function SegmentedTabs<T extends string = string>({
  items,
  value,
  onChange,
  size = "sm",
  className,
  fullWidth = false,
  "aria-label": ariaLabel = "Навигация по вкладкам",
}: SegmentedTabsProps<T>) {
  const tabRefs = React.useRef<Map<string, HTMLButtonElement>>(new Map());
  const isCompact = size === "xs";

  React.useEffect(() => {
    const activeEl = tabRefs.current.get(value);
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
      tabRefs.current.get(target.id)?.focus();
    }
  };

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      data-ds-tabs={isCompact ? "panel" : "page"}
      onKeyDown={handleKeyDown}
      className={cn(
        "pro-scroll box-border max-w-full flex-nowrap items-center gap-[var(--tight-gap)] overflow-x-auto bg-transparent py-1",
        fullWidth ? "flex w-full" : "inline-flex",
        isCompact ? "h-[var(--control-sm)]" : "h-[var(--page-tabs-height)]",
        className,
      )}
    >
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
            tabIndex={active ? 0 : -1}
            data-no-press="true"
            disabled={item.disabled}
            onClick={() => {
              if (!item.disabled && item.id !== value) onChange(item.id);
            }}
            className={cn(
              "inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[var(--radius-control)] border-0 select-none transition-[background-color,color] duration-[var(--motion-fast)] ease-[var(--ease-standard)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--focus-ring)]",
              isCompact
                ? "h-[var(--control-xs)] px-2.5 text-[10px]"
                : "h-[var(--control-sm)] px-3 text-[11px]",
              fullWidth && "flex-1",
              active
                ? "bg-[var(--color-primary)] font-semibold text-[var(--text-on-primary)]"
                : "bg-transparent font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]",
              item.disabled && "cursor-not-allowed opacity-45",
            )}
          >
            {item.icon ? <span className="shrink-0 [&_svg]:size-[var(--icon-sm)]">{item.icon}</span> : null}
            <span className="truncate">{item.label}</span>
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
