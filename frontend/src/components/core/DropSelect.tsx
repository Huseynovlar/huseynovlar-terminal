import * as React from "react";
import { createPortal } from "react-dom";

import { cn } from "cn";
import { Check, ChevronDown, Search } from "lucide-react";

import { useAnimatedPresence } from "@/lib/motion";
import { filterOptions, moveHighlight, type SelectOption } from "@/lib/select-options";

export type DropSelectOption = SelectOption;

type ChangeLike = { target: { value: string; id?: string; name?: string }; currentTarget: { value: string } };

export interface DropSelectProps {
  value?: string;
  selectedLabel?: string;
  onChange?: (event: ChangeLike) => void;
  onValueChange?: (value: string) => void;
  options?: DropSelectOption[];
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  searchable?: boolean;
  /** Optional async server-side search & infinite-scroll pagination */
  onSearchQueryChange?: (query: string) => void;
  onLoadMore?: () => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  totalCount?: number;
  id?: string;
  name?: string;
  disabled?: boolean;
  /** v1.3 control height: lg (40px), md (36px), sm (32px, default), xs (24px). */
  size?: "lg" | "md" | "sm" | "xs";
  className?: string;
  menuClassName?: string;
  title?: string;
  "aria-label"?: string;
  children?: React.ReactNode;
}

const LOCAL_PAGE_STEP = 60;

function textOf(node: React.ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (React.isValidElement(node)) return textOf((node.props as { children?: React.ReactNode }).children);
  return "";
}

function optionsFromChildren(children: React.ReactNode): DropSelectOption[] {
  const out: DropSelectOption[] = [];
  const visit = (nodes: React.ReactNode) => {
    React.Children.forEach(nodes, (child) => {
      if (!React.isValidElement(child)) return;
      const props = child.props as { value?: string | number; children?: React.ReactNode; disabled?: boolean };
      if (child.type === "option") {
        const label = textOf(props.children);
        out.push({
          value: props.value !== undefined ? String(props.value) : label,
          label,
          disabled: props.disabled,
        });
      } else {
        visit(props.children);
      }
    });
  };
  visit(children);
  return out;
}

/**
 * Portal-rendered (`document.body`, `z-[9999]`), 100% opaque dropdown select replacing native `<select>`.
 * Supports keyboard navigation (`ArrowUp`/`ArrowDown`/`Enter`/`Esc`), search filtering, and viewport clamping.
 */
export function DropSelect({
  value = "",
  selectedLabel,
  onChange,
  onValueChange,
  options,
  placeholder = "Выберите…",
  searchPlaceholder = "Поиск…",
  emptyText = "Ничего не найдено",
  searchable,
  onSearchQueryChange,
  onLoadMore,
  hasMore = false,
  loadingMore = false,
  totalCount,
  id,
  name,
  disabled = false,
  size = "sm",
  className,
  menuClassName,
  title,
  "aria-label": ariaLabel,
  children,
}: DropSelectProps) {
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [active, setActive] = React.useState(0);
  const [visibleLimit, setVisibleLimit] = React.useState(LOCAL_PAGE_STEP);
  const [coords, setCoords] = React.useState<{ top: number; left: number; width: number; flipUp: boolean } | null>(
    null,
  );

  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const menuRef = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const listRef = React.useRef<HTMLUListElement>(null);

  const isAsyncServer = Boolean(onSearchQueryChange);
  const all = React.useMemo(() => options ?? optionsFromChildren(children), [options, children]);
  const showSearch = searchable ?? (isAsyncServer || all.length > 6);

  const filtered = React.useMemo(
    () => (isAsyncServer ? all : filterOptions(all, query)),
    [all, isAsyncServer, query],
  );
  const visibleItems = React.useMemo(
    () => (isAsyncServer ? filtered : filtered.slice(0, visibleLimit)),
    [filtered, isAsyncServer, visibleLimit],
  );
  const hasLocalMore = !isAsyncServer && visibleLimit < filtered.length;
  const selected = all.find((o) => o.value === String(value));
  const triggerText = selected ? selected.label : selectedLabel || (value ? String(value) : "");

  const updatePosition = React.useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    const estimatedHeight = Math.min(280, Math.max(120, all.length * 30 + (showSearch ? 44 : 12)));
    const flipUp = spaceBelow < estimatedHeight && rect.top > estimatedHeight;
    const width = Math.max(rect.width, 160);
    const left = Math.min(Math.max(8, rect.left), window.innerWidth - width - 8);
    const top = flipUp ? Math.max(8, rect.top - 4) : rect.bottom + 4;
    setCoords({ top, left, width, flipUp });
  }, [all.length, showSearch]);

  const commit = React.useCallback(
    (opt: DropSelectOption) => {
      if (opt.disabled) return;
      onValueChange?.(opt.value);
      onChange?.({ target: { value: opt.value, id, name }, currentTarget: { value: opt.value } });
      setOpen(false);
      triggerRef.current?.focus();
    },
    [id, name, onChange, onValueChange],
  );

  React.useEffect(() => {
    if (!open) return;
    updatePosition();
    setQuery("");
    setVisibleLimit(LOCAL_PAGE_STEP);
    onSearchQueryChange?.("");
    const idx = all.findIndex((o) => o.value === String(value));
    setActive(Math.max(idx, 0));

    requestAnimationFrame(() => {
      if (showSearch) inputRef.current?.focus();
    });

    const handleOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleEsc = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleEsc);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [open, updatePosition, showSearch]); // eslint-disable-line react-hooks/exhaustive-deps

  React.useEffect(() => {
    setVisibleLimit(LOCAL_PAGE_STEP);
    setActive(visibleItems.length > 0 ? Math.max(moveHighlight(visibleItems, -1, 1), 0) : -1);
  }, [query]); // eslint-disable-line react-hooks/exhaustive-deps

  React.useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  function handleQueryInput(nextQ: string) {
    setQuery(nextQ);
    onSearchQueryChange?.(nextQ);
  }

  function handleScroll(e: React.UIEvent<HTMLUListElement>) {
    const el = e.currentTarget;
    if (el.scrollHeight - el.scrollTop - el.clientHeight > 48) return;
    if (hasLocalMore) {
      setVisibleLimit((prev) => Math.min(filtered.length, prev + LOCAL_PAGE_STEP));
    } else if (isAsyncServer && hasMore && !loadingMore) {
      onLoadMore?.();
    }
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (!open) {
      if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => {
        const next = moveHighlight(visibleItems, a, 1);
        if (next >= visibleItems.length - 3) {
          if (hasLocalMore) setVisibleLimit((p) => Math.min(filtered.length, p + LOCAL_PAGE_STEP));
          else if (isAsyncServer && hasMore && !loadingMore) onLoadMore?.();
        }
        return next;
      });
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => moveHighlight(visibleItems, a, -1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const opt = visibleItems[active];
      if (opt) commit(opt);
    }
  }

  const effectiveTotal = totalCount ?? filtered.length;
  const { mounted: menuMounted, exiting: menuExiting } = useAnimatedPresence(open, 140);

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        data-no-press="true"
        disabled={disabled}
        title={title}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => !disabled && setOpen((prev) => !prev)}
        onKeyDown={handleKeyDown}
        className={cn(
          "inline-flex w-full items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-left text-[var(--text-primary)] outline-none transition-colors duration-[var(--motion-micro)] hover:border-[var(--border-active)] focus-visible:border-[var(--focus-ring)] disabled:cursor-not-allowed disabled:opacity-50",
          size === "lg"
            ? "h-[var(--control-lg)] text-[13px]"
            : size === "md"
              ? "h-[var(--control-md)] text-[13px]"
              : size === "xs"
                ? "h-[var(--control-xs)] px-2 text-[11px]"
                : "h-[var(--control-sm)] text-[12px]",
          className,
        )}
      >
        <span className={cn("truncate", !triggerText && "text-[var(--text-secondary)]")}>
          {triggerText || placeholder}
        </span>
        <ChevronDown
          className={cn(
            "size-3.5 shrink-0 text-[var(--text-secondary)] transition-transform duration-[var(--motion-fast)] ease-[var(--ease-standard)]",
            open && "rotate-180",
          )}
        />
      </button>

      {menuMounted && coords && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={menuRef}
              style={{
                position: "fixed",
                top: coords.top,
                left: coords.left,
                width: coords.width,
                transform: coords.flipUp ? "translateY(-100%)" : undefined,
              }}
              className={cn(
                menuExiting ? "ht-menu-exit" : "ht-menu-enter",
                "z-[9999] flex flex-col overflow-hidden rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-surface)] text-[var(--text-primary)]",
                menuClassName,
              )}
              onKeyDown={handleKeyDown}
            >
              {showSearch ? (
                <div className="flex items-center gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5">
                  <Search className="size-3.5 shrink-0 text-[var(--text-secondary)]" />
                  <input
                    ref={inputRef}
                    type="text"
                    value={query}
                    onChange={(e) => handleQueryInput(e.target.value)}
                    placeholder={searchPlaceholder}
                    className="w-full bg-transparent text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] outline-none"
                  />
                  <span className="shrink-0 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
                    {effectiveTotal}
                  </span>
                </div>
              ) : null}

              <ul
                ref={listRef}
                role="listbox"
                onScroll={handleScroll}
                className="pro-scroll max-h-60 overflow-y-auto py-1"
              >
                {visibleItems.length === 0 ? (
                  <li className="px-3 py-2 text-center text-[11px] text-[var(--text-secondary)]">{emptyText}</li>
                ) : (
                  visibleItems.map((opt, idx) => {
                    const isSelected = opt.value === String(value);
                    const isActive = idx === active;
                    return (
                      <li
                        key={`${opt.value}-${idx}`}
                        role="option"
                        aria-selected={isSelected}
                        data-index={idx}
                        onMouseEnter={() => setActive(idx)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          commit(opt);
                        }}
                        className={cn(
                          "flex cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-[12px] transition-colors",
                          opt.disabled && "cursor-not-allowed opacity-45",
                          isActive && "bg-[var(--bg-toolbar)]",
                          isSelected && "font-medium text-[var(--color-primary)]",
                        )}
                      >
                        <span className="truncate">{opt.label}</span>
                        {isSelected ? <Check className="size-3.5 shrink-0 text-[var(--color-primary)]" /> : null}
                      </li>
                    );
                  })
                )}
              </ul>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
