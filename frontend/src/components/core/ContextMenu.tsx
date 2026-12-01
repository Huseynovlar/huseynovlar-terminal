import * as React from "react";
import { createPortal } from "react-dom";

import { cn } from "cn";

export interface ContextMenuItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  separatorBefore?: boolean;
  onSelect: () => void;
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
 * Automatically clamps to viewport boundaries and supports keyboard navigation (`ArrowUp`/`ArrowDown`/`Enter`/`Esc`).
 */
export function ContextMenu({ open, x, y, items, title, onClose }: ContextMenuProps) {
  const menuRef = React.useRef<HTMLDivElement>(null);
  const [pos, setPos] = React.useState({ left: x, top: y });
  const [activeIndex, setActiveIndex] = React.useState(-1);

  React.useLayoutEffect(() => {
    if (!open) return;
    const el = menuRef.current;
    const width = el?.offsetWidth ?? 210;
    const height = el?.offsetHeight ?? Math.min(items.length * 30 + (title ? 28 : 8), 320);
    const clampedLeft = Math.min(Math.max(8, x), Math.max(8, window.innerWidth - width - 8));
    const clampedTop = Math.min(Math.max(8, y), Math.max(8, window.innerHeight - height - 8));
    setPos({ left: clampedLeft, top: clampedTop });
    setActiveIndex(-1);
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
      } else if (e.key === "Enter" && activeIndex >= 0) {
        e.preventDefault();
        const item = items[activeIndex];
        if (item && !item.disabled) {
          onClose();
          item.onSelect();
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
  }, [open, items, activeIndex, onClose]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      style={{ position: "fixed", left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
      className="ht-modal-enter z-[9999] min-w-[196px] max-w-[280px] overflow-hidden rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-panel)] py-1 text-[var(--text-primary)]"
    >
      {title ? (
        <div className="border-b border-[var(--border-subtle)] px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
          {title}
        </div>
      ) : null}

      {items.map((item, idx) => (
        <React.Fragment key={item.id}>
          {item.separatorBefore && idx > 0 ? <div className="my-1 h-px bg-[var(--border-subtle)]" /> : null}
          <button
            type="button"
            role="menuitem"
            disabled={item.disabled}
            onMouseEnter={() => setActiveIndex(idx)}
            onClick={() => {
              if (item.disabled) return;
              onClose();
              item.onSelect();
            }}
            className={cn(
              "flex w-full items-center justify-between gap-3 px-2.5 py-1.5 text-left text-[12px] transition-colors disabled:cursor-not-allowed disabled:opacity-40",
              activeIndex === idx && "bg-[var(--bg-elevated)]",
              item.danger
                ? "text-[var(--bear)] hover:bg-[var(--bear-bg)]"
                : "text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]",
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              {item.icon ? <span className="shrink-0 opacity-85">{item.icon}</span> : null}
              <span className="truncate">{item.label}</span>
            </span>
            {item.shortcut ? (
              <kbd className="shrink-0 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                {item.shortcut}
              </kbd>
            ) : null}
          </button>
        </React.Fragment>
      ))}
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
