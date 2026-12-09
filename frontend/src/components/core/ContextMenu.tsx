import * as React from "react";
import { createPortal } from "react-dom";

import { cn } from "cn";
import { Check, ChevronRight } from "lucide-react";

import { useAnimatedPresence } from "@/lib/motion";

export interface ContextMenuItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  separatorBefore?: boolean;
  children?: ContextMenuItem[];
  onSelect?: () => void;
}

export interface ContextMenuState {
  open: boolean;
  x: number;
  y: number;
  items: ContextMenuItem[];
  title?: string;
}

export interface ContextMenuProps {
  open: boolean;
  x: number;
  y: number;
  items: ContextMenuItem[];
  title?: string;
  onClose: () => void;
}

/**
 * Portal-rendered (`z-[9999]`), 100% opaque right-click context menu for Huseynovlar Terminal.
 * - Supports nested hover submenus (`children`), auto-flips at viewport edges,
 *   displays active hotkey hints on the right, and supports keyboard navigation (`↑/↓/→/←/Enter/Esc`).
 */
export function ContextMenu({ open, x, y, items, title, onClose }: ContextMenuProps) {
  const menuRef = React.useRef<HTMLDivElement>(null);
  const [pos, setPos] = React.useState({ left: x, top: y });
  const [activeIndex, setActiveIndex] = React.useState(-1);
  const [openSubId, setOpenSubId] = React.useState<string | null>(null);
  const [subFlipLeft, setSubFlipLeft] = React.useState(false);

  React.useLayoutEffect(() => {
    if (!open) return;
    const el = menuRef.current;
    const width = el?.offsetWidth ?? 230;
    const height = el?.offsetHeight ?? Math.min(items.length * 30 + (title ? 28 : 8), 420);
    const clampedLeft = Math.min(Math.max(8, x), Math.max(8, window.innerWidth - width - 8));
    const clampedTop = Math.min(Math.max(8, y), Math.max(8, window.innerHeight - height - 8));
    setPos({ left: clampedLeft, top: clampedTop });
    setSubFlipLeft(clampedLeft + width + 220 > window.innerWidth);
    setActiveIndex(-1);
    setOpenSubId(null);
  }, [open, x, y, items.length, title]);

  React.useEffect(() => {
    if (!open) return;

    const handleMouseDown = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      onClose();
    };
    const handleScroll = () => onClose();
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((prev) => {
          for (let step = 1; step <= items.length; step++) {
            const next = (prev + step) % items.length;
            if (!items[next]?.disabled) return next;
          }
          return prev;
        });
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((prev) => {
          for (let step = 1; step <= items.length; step++) {
            const next = (prev - step + items.length) % items.length;
            if (!items[next]?.disabled) return next;
          }
          return prev;
        });
      } else if (e.key === "ArrowRight" && activeIndex >= 0) {
        const item = items[activeIndex];
        if (item?.children && item.children.length > 0) {
          e.preventDefault();
          setOpenSubId(item.id);
        }
      } else if (e.key === "ArrowLeft" && openSubId) {
        e.preventDefault();
        setOpenSubId(null);
      } else if (e.key === "Enter" && activeIndex >= 0) {
        e.preventDefault();
        const item = items[activeIndex];
        if (item && !item.disabled) {
          if (item.children && item.children.length > 0) {
            setOpenSubId(item.id);
            return;
          }
          onClose();
          item.onSelect?.();
        }
      }
    };

    document.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", handleScroll);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", handleScroll);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, items, activeIndex, openSubId, onClose]);

  const { mounted: menuMounted, exiting: menuExiting } = useAnimatedPresence(open, 140);

  if (!menuMounted || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      style={{ position: "fixed", left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
      className={cn(
        menuExiting ? "ht-menu-exit" : "ht-menu-enter",
        "z-[9999] min-w-[220px] max-w-[310px] select-none rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-surface)] py-1 text-[var(--text-primary)]",
      )}
    >
      {title ? (
        <div className="border-b border-[var(--border-subtle)] px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
          {title}
        </div>
      ) : null}

      {items.map((item, idx) => {
        const hasChildren = Boolean(item.children && item.children.length > 0);
        const isSubOpen = hasChildren && openSubId === item.id;
        return (
          <React.Fragment key={item.id}>
            {item.separatorBefore && idx > 0 ? <div className="my-1 h-px bg-[var(--border-subtle)]" /> : null}
            <div
              className="relative"
              onMouseEnter={() => {
                setActiveIndex(idx);
                setOpenSubId(hasChildren ? item.id : null);
              }}
            >
              <button
                type="button"
                role="menuitem"
                disabled={item.disabled}
                onClick={() => {
                  if (item.disabled) return;
                  if (hasChildren) {
                    setOpenSubId((cur) => (cur === item.id ? null : item.id));
                    return;
                  }
                  onClose();
                  item.onSelect?.();
                }}
                className={cn(
                  "flex w-full items-center justify-between gap-3 px-2.5 py-1.5 text-left text-[12px] transition-colors disabled:cursor-not-allowed disabled:opacity-40",
                  activeIndex === idx && "bg-[var(--bg-toolbar)]",
                  item.danger
                    ? "text-[var(--color-loss)] hover:bg-[var(--bg-flash-down)]"
                    : "text-[var(--text-primary)] hover:bg-[var(--bg-toolbar)]",
                )}
              >
                <span className="flex min-w-0 items-center gap-2">
                  {item.checked !== undefined ? (
                    <span className="inline-flex size-3.5 shrink-0 items-center justify-center">
                      {item.checked ? <Check className="size-3 text-[var(--color-primary)]" /> : null}
                    </span>
                  ) : item.icon ? (
                    <span className="shrink-0 opacity-85">{item.icon}</span>
                  ) : null}
                  <span className="truncate">{item.label}</span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {item.shortcut ? (
                    <kbd className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                      {item.shortcut}
                    </kbd>
                  ) : null}
                  {hasChildren ? <ChevronRight className="size-3 text-[var(--text-secondary)]" /> : null}
                </span>
              </button>

              {isSubOpen && item.children ? (
                <div
                  role="menu"
                  className={cn(
                    "ht-menu-enter absolute top-0 z-[10000] min-w-[196px] max-w-[260px] rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-surface)] py-1 text-[var(--text-primary)]",
                    subFlipLeft ? "right-full mr-0.5" : "left-full ml-0.5",
                  )}
                >
                  {item.children.map((sub, sIdx) => (
                    <React.Fragment key={sub.id}>
                      {sub.separatorBefore && sIdx > 0 ? (
                        <div className="my-1 h-px bg-[var(--border-subtle)]" />
                      ) : null}
                      <button
                        type="button"
                        role="menuitem"
                        disabled={sub.disabled}
                        onClick={() => {
                          if (sub.disabled) return;
                          onClose();
                          sub.onSelect?.();
                        }}
                        className={cn(
                          "flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[12px] transition-colors disabled:opacity-40",
                          sub.danger
                            ? "text-[var(--color-loss)] hover:bg-[var(--bg-flash-down)]"
                            : "text-[var(--text-primary)] hover:bg-[var(--bg-toolbar)]",
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          {sub.checked !== undefined ? (
                            <span className="inline-flex size-3.5 shrink-0 items-center justify-center">
                              {sub.checked ? <Check className="size-3 text-[var(--color-primary)]" /> : null}
                            </span>
                          ) : sub.icon ? (
                            <span className="shrink-0 opacity-85">{sub.icon}</span>
                          ) : null}
                          <span className="truncate">{sub.label}</span>
                        </span>
                        {sub.shortcut ? (
                          <kbd className="shrink-0 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                            {sub.shortcut}
                          </kbd>
                        ) : null}
                      </button>
                    </React.Fragment>
                  ))}
                </div>
              ) : null}
            </div>
          </React.Fragment>
        );
      })}
    </div>,
    document.body,
  );
}

/**
 * Convenience hook to bind `<ContextMenu />` to any element's `onContextMenu`.
 */
export function useContextMenu() {
  const [state, setState] = React.useState<ContextMenuState>({
    open: false,
    x: 0,
    y: 0,
    items: [],
  });

  const openMenu = React.useCallback((e: React.MouseEvent, items: ContextMenuItem[], title?: string) => {
    e.preventDefault();
    e.stopPropagation();
    setState({ open: true, x: e.clientX, y: e.clientY, items, title });
  }, []);

  const closeMenu = React.useCallback(() => {
    setState((prev) => (prev.open ? { ...prev, open: false } : prev));
  }, []);

  const contextMenuNode = (
    <ContextMenu
      open={state.open}
      x={state.x}
      y={state.y}
      items={state.items}
      title={state.title}
      onClose={closeMenu}
    />
  );

  return { openMenu, closeMenu, contextMenuNode };
}
