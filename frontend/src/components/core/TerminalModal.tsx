import * as React from "react";
import { createPortal } from "react-dom";

import { cn } from "cn";
import { X } from "lucide-react";

import { isReducedMotionEnabled } from "@/lib/motion";

export type TerminalModalSize = "sm" | "md" | "lg" | "xl" | "2xl" | "full";

export interface TerminalModalProps {
  open: boolean;
  onClose: () => void;
  title?: React.ReactNode;
  subtitle?: React.ReactNode;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  headerActions?: React.ReactNode;
  footer?: React.ReactNode;
  children: React.ReactNode;
  size?: TerminalModalSize;
  closeOnOverlayClick?: boolean;
  closeOnEscape?: boolean;
  showCloseButton?: boolean;
  className?: string;
  bodyClassName?: string;
  "aria-label"?: string;
}

const SIZE_CLASSES: Record<TerminalModalSize, string> = {
  sm: "max-w-sm",
  md: "max-w-lg",
  lg: "max-w-2xl",
  xl: "max-w-4xl",
  "2xl": "max-w-6xl",
  full: "max-w-[calc(100vw-2rem)]",
};

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Institutional 100% opaque modal window for Huseynovlar Terminal.
 * - Background: `var(--bg-panel)` (#11161F in dark, #FFFFFF in light), 0% transparency, 0% backdrop-blur, 0% box-shadow.
 * - Border: `1px solid var(--border-strong)`, radius: `4px`.
 * - Portal-mounted to `document.body` (`z-[9990]`) with Focus Trap and `Esc` handling.
 */
export function TerminalModal({
  open,
  onClose,
  title,
  subtitle,
  icon,
  badge,
  headerActions,
  footer,
  children,
  size = "md",
  closeOnOverlayClick = true,
  closeOnEscape = true,
  showCloseButton = true,
  className,
  bodyClassName,
  "aria-label": ariaLabel,
}: TerminalModalProps) {
  const panelRef = React.useRef<HTMLDivElement>(null);
  const titleId = React.useId();
  const onCloseRef = React.useRef(onClose);
  const closeOnEscapeRef = React.useRef(closeOnEscape);
  onCloseRef.current = onClose;
  closeOnEscapeRef.current = closeOnEscape;

  React.useEffect(() => {
    if (!open) return;

    const previouslyFocused = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const panel = panelRef.current;
    if (panel && !panel.contains(document.activeElement)) {
      const firstInput = panel.querySelector<HTMLElement>(
        'input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled])',
      );
      const firstFocusable = firstInput ?? panel.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      (firstFocusable ?? panel).focus();
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && closeOnEscapeRef.current) {
        event.stopPropagation();
        onCloseRef.current();
        return;
      }

      if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && panel) {
        const form = panel.querySelector<HTMLFormElement>("form");
        if (form) {
          event.preventDefault();
          event.stopPropagation();
          form.requestSubmit();
          return;
        }
        const submitBtn = panel.querySelector<HTMLButtonElement>(
          'button[type="submit"]:not([disabled]), button[data-primary-action="true"]:not([disabled])',
        );
        if (submitBtn) {
          event.preventDefault();
          event.stopPropagation();
          submitBtn.click();
          return;
        }
        const footerEl = panel.querySelector<HTMLElement>('[data-modal-footer="true"]');
        if (footerEl) {
          const enabledBtns = Array.from(footerEl.querySelectorAll<HTMLButtonElement>("button:not([disabled])")).filter(
            (btn) => !/отмена|cancel|закрыть|close/i.test((btn.textContent || "").trim()),
          );
          const primaryBtn = enabledBtns[enabledBtns.length - 1];
          if (primaryBtn) {
            event.preventDefault();
            event.stopPropagation();
            primaryBtn.click();
            return;
          }
        }
      }

      if (event.key === "Tab" && panel) {
        const focusables = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
          (el) => el.offsetParent !== null,
        );
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey) {
          if (document.activeElement === first || !panel.contains(document.activeElement)) {
            event.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last || !panel.contains(document.activeElement)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = prevOverflow;
      previouslyFocused?.focus?.();
    };
  }, [open]);

  const [mounted, setMounted] = React.useState(open);
  const [exiting, setExiting] = React.useState(false);

  React.useEffect(() => {
    if (open) {
      setMounted(true);
      setExiting(false);
      return;
    }
    if (!mounted) return;
    if (isReducedMotionEnabled()) {
      setMounted(false);
      setExiting(false);
      return;
    }
    setExiting(true);
    const t = window.setTimeout(() => {
      setMounted(false);
      setExiting(false);
    }, 130);
    return () => window.clearTimeout(t);
  }, [open, mounted]);

  if (!mounted || typeof document === "undefined") return null;

  return createPortal(
    <div
      role="presentation"
      className={cn(
        exiting ? "ht-backdrop-exit pointer-events-none" : "ht-backdrop-enter",
        "fixed inset-0 z-[9990] flex items-center justify-center bg-black/65 p-4",
      )}
      onMouseDown={(event) => {
        if (!exiting && closeOnOverlayClick && event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        aria-label={!title ? ariaLabel : undefined}
        tabIndex={-1}
        className={cn(
          exiting ? "ht-modal-exit" : "ht-modal-enter",
          "flex max-h-[88vh] w-full flex-col overflow-hidden rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-panel)] text-[var(--text-primary)] outline-none",
          SIZE_CLASSES[size],
          className,
        )}
      >
        {(title || icon || badge || headerActions || showCloseButton) && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-4 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              {icon ? <span className="shrink-0 text-[var(--accent-blue)]">{icon}</span> : null}
              <div className="min-w-0">
                {title ? (
                  <h2
                    id={titleId}
                    className="truncate text-[12px] font-semibold tracking-wide text-[var(--text-primary)] uppercase"
                  >
                    {title}
                  </h2>
                ) : null}
                {subtitle ? <p className="truncate text-[11px] text-[var(--text-muted)]">{subtitle}</p> : null}
              </div>
              {badge ? (
                <span className="shrink-0 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-secondary)] tabular-nums">
                  {badge}
                </span>
              ) : null}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {headerActions}
              {showCloseButton ? (
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="Закрыть окно"
                  title="Закрыть (Esc)"
                  className="ht-pressable inline-flex size-6 items-center justify-center rounded-[4px] border border-transparent text-[var(--text-muted)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-panel)] hover:text-[var(--text-primary)]"
                >
                  <X className="size-3.5" />
                </button>
              ) : null}
            </div>
          </div>
        )}

        <div className={cn("pro-scroll min-h-0 flex-1 overflow-y-auto p-4", bodyClassName)}>{children}</div>

        {footer ? (
          <div
            data-modal-footer="true"
            className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-4 py-2.5"
          >
            {footer}
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}
