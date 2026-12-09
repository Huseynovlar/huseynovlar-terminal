import * as React from "react";
import { createPortal } from "react-dom";

import { cn } from "cn";
import { AlertTriangle, X } from "lucide-react";

import { Splitter } from "@/design-system/layout/SplitPane";
import { IconButton, TerminalButton } from "@/design-system/primitives/TerminalButton";
import type { RecordMode } from "@/design-system/tokens";
import { useAnimatedPresence } from "@/lib/motion";

/* ============================================================================
 * 1. Unsaved Changes Guard (MD §13)
 * ========================================================================== */
export interface UnsavedChangesGuardResult {
  confirmDiscard: () => boolean;
}

export function useUnsavedChangesGuard(
  isDirty: boolean,
  message = "Есть несохранённые изменения. Вы уверены, что хотите закрыть форму без сохранения?",
): UnsavedChangesGuardResult {
  React.useEffect(() => {
    if (!isDirty || typeof window === "undefined") return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = message;
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [isDirty, message]);

  const confirmDiscard = React.useCallback(() => {
    if (!isDirty) return true;
    if (typeof window === "undefined") return true;
    return window.confirm(message);
  }, [isDirty, message]);

  return { confirmDiscard };
}

/* ============================================================================
 * 2. RecordModal (MD §13):
 *    Widths 360 / 480 / 640 / 800, max 85vh, header 44px, footer 56px,
 *    padding 16px, radius 6px, overlay shadow, body-only scroll,
 *    focus trap + restore, Cancel before primary/destructive, submit guard.
 * ========================================================================== */
export type RecordModalWidth = "sm" | "md" | "lg" | "xl";

const MODAL_WIDTH_CLASSES: Record<RecordModalWidth, string> = {
  sm: "max-w-[var(--modal-sm)]",
  md: "max-w-[var(--modal-md)]",
  lg: "max-w-[var(--modal-lg)]",
  xl: "max-w-[var(--modal-xl)]",
};

const FOCUSABLE =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface RecordModalProps {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  mode?: RecordMode;
  width?: RecordModalWidth;
  isDirty?: boolean;
  submitting?: boolean;
  serverError?: string | null;
  submitLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  onSubmit?: () => void | Promise<void>;
  footer?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}

export function RecordModal({
  open,
  onClose,
  title,
  subtitle,
  width = "md",
  isDirty = false,
  submitting = false,
  serverError,
  submitLabel = "Сохранить",
  cancelLabel = "Отмена",
  destructive = false,
  onSubmit,
  footer,
  children,
  className,
}: RecordModalProps) {
  const titleId = React.useId();
  const panelRef = React.useRef<HTMLDivElement>(null);
  const { confirmDiscard } = useUnsavedChangesGuard(open && isDirty);
  const { mounted, exiting } = useAnimatedPresence(open, "standard");

  const handleRequestClose = React.useCallback(() => {
    if (submitting) return;
    if (!confirmDiscard()) return;
    onClose();
  }, [submitting, confirmDiscard, onClose]);

  React.useEffect(() => {
    if (!open) return;
    const prevFocus = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    if (panel && !panel.contains(document.activeElement)) {
      const firstFocusable = panel.querySelector<HTMLElement>(FOCUSABLE);
      (firstFocusable ?? panel).focus();
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        handleRequestClose();
        return;
      }
      if (event.key === "Tab" && panel) {
        const focusables = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
          (el) => el.offsetParent !== null,
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && (document.activeElement === first || !panel.contains(document.activeElement))) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (document.activeElement === last || !panel.contains(document.activeElement))) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      prevFocus?.focus?.();
    };
  }, [open, handleRequestClose]);

  if (!mounted || typeof document === "undefined") return null;

  return createPortal(
    <div
      role="presentation"
      className={cn(
        exiting ? "ht-backdrop-exit pointer-events-none" : "ht-backdrop-enter",
        "fixed inset-0 z-[var(--z-modal)] flex items-center justify-center bg-[var(--bg-backdrop)] p-4",
      )}
      onMouseDown={(event) => {
        if (!exiting && event.target === event.currentTarget) handleRequestClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-ds-surface="true"
        style={{ boxShadow: "var(--shadow-overlay)" }}
        className={cn(
          exiting ? "ht-modal-exit" : "ht-modal-enter",
          "flex max-h-[85vh] w-full flex-col overflow-hidden rounded-[var(--radius-modal)] border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)] outline-none",
          MODAL_WIDTH_CLASSES[width],
          className,
        )}
      >
        {/* Header 44px */}
        <div className="flex h-[var(--modal-header-height)] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-[var(--modal-padding)]">
          <div className="min-w-0">
            <h2 id={titleId} className="truncate text-[14px] font-semibold text-[var(--text-primary)]">
              {title}
            </h2>
            {subtitle ? <p className="truncate text-[11px] text-[var(--text-secondary)]">{subtitle}</p> : null}
          </div>
          <IconButton
            size="sm"
            variant="ghost"
            label="Закрыть окно"
            icon={<X />}
            disabled={submitting}
            onClick={handleRequestClose}
          />
        </div>

        {/* Body (sole scroll owner) */}
        <div className="scroll-owner flex-1 p-[var(--modal-padding)]">
          {serverError ? (
            <div
              role="alert"
              className="mb-3 flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)] px-3 py-2 text-[12px] text-[var(--color-loss)]"
            >
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <span>{serverError}</span>
            </div>
          ) : null}
          {children}
        </div>

        {/* Footer 56px: buttons on right, Cancel before Primary/Destructive */}
        <div className="flex h-[var(--modal-footer-height)] shrink-0 items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-[var(--modal-padding)]">
          {footer ?? (
            <>
              <TerminalButton size="md" variant="secondary" disabled={submitting} onClick={handleRequestClose}>
                {cancelLabel}
              </TerminalButton>
              {onSubmit ? (
                <TerminalButton
                  size="md"
                  variant={destructive ? "destructive" : "primary"}
                  loading={submitting}
                  onClick={() => void onSubmit()}
                >
                  {submitLabel}
                </TerminalButton>
              ) : null}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* ============================================================================
 * 3. RecordInspector (MD §13):
 *    Right docked inspector (default 360px, min 280px, max 50% workspace),
 *    resizable via 1px/6px Splitter, independent scroll, sticky header,
 *    action footer in edit mode, overlay fallback on narrow viewports.
 * ========================================================================== */
export interface RecordInspectorProps {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  badge?: React.ReactNode;
  mode?: RecordMode;
  isDirty?: boolean;
  headerActions?: React.ReactNode;
  footer?: React.ReactNode;
  defaultWidth?: number;
  minWidth?: number;
  maxWidth?: number;
  children: React.ReactNode;
  className?: string;
}

export function RecordInspector({
  open,
  onClose,
  title,
  subtitle,
  badge,
  isDirty = false,
  headerActions,
  footer,
  defaultWidth = 360,
  minWidth = 280,
  maxWidth = 720,
  children,
  className,
}: RecordInspectorProps) {
  const [width, setWidth] = React.useState(defaultWidth);
  const { confirmDiscard } = useUnsavedChangesGuard(open && isDirty);
  const { mounted, exiting } = useAnimatedPresence(open, "panel");

  const handleClose = React.useCallback(() => {
    if (!confirmDiscard()) return;
    onClose();
  }, [confirmDiscard, onClose]);

  React.useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
        e.preventDefault();
        handleClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, handleClose]);

  if (!mounted) return null;

  return (
    <div className="flex h-full min-h-0 shrink-0 items-stretch">
      <Splitter
        orientation="vertical"
        reverse
        value={width}
        min={minWidth}
        max={maxWidth}
        defaultSize={defaultWidth}
        onResize={setWidth}
        label="Изменить ширину инспектора"
        className="hidden lg:block"
      />
      <aside
        aria-label={typeof title === "string" ? title : "Инспектор записи"}
        data-ds-surface="true"
        style={{ width }}
        className={cn(
          exiting ? "ht-inspector-exit" : "ht-inspector-enter",
          "flex h-full min-h-0 max-w-[50vw] shrink-0 flex-col overflow-hidden rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)]",
          className,
        )}
      >
        <div className="flex h-[var(--page-header-height)] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <h3 className="truncate text-[var(--font-panel)] font-semibold text-[var(--text-primary)]">{title}</h3>
              {badge ? (
                <span className="shrink-0 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                  {badge}
                </span>
              ) : null}
            </div>
            {subtitle ? <p className="truncate text-[11px] text-[var(--text-secondary)]">{subtitle}</p> : null}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {headerActions}
            <IconButton size="xs" variant="ghost" label="Закрыть инспектор" icon={<X />} onClick={handleClose} />
          </div>
        </div>

        <div className="scroll-owner flex-1 p-[var(--panel-padding)]">{children}</div>

        {footer ? (
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 py-2">
            {footer}
          </div>
        ) : null}
      </aside>
    </div>
  );
}

/* ============================================================================
 * 4. RecordEditor (MD §13):
 *    Full workspace shell for complex multi-section configurations
 *    (Robots, Docker Containers, Roles/Permissions, Strategies).
 * ========================================================================== */
export interface RecordEditorProps {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  isDirty?: boolean;
  submitting?: boolean;
  serverError?: string | null;
  onSave?: () => void | Promise<void>;
  onCancel?: () => void;
  saveLabel?: string;
  cancelLabel?: string;
  headerActions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}

export function RecordEditor({
  title,
  subtitle,
  isDirty = false,
  submitting = false,
  serverError,
  onSave,
  onCancel,
  saveLabel = "Сохранить",
  cancelLabel = "Отмена",
  headerActions,
  children,
  className,
}: RecordEditorProps) {
  const { confirmDiscard } = useUnsavedChangesGuard(isDirty);

  const handleCancel = () => {
    if (!onCancel || submitting) return;
    if (!confirmDiscard()) return;
    onCancel();
  };

  return (
    <div
      data-ds-surface="true"
      className={cn(
        "flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)]",
        className,
      )}
    >
      <div className="flex h-[var(--page-header-height)] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h1 className="truncate text-[var(--font-page)] font-semibold text-[var(--text-primary)]">{title}</h1>
            {isDirty ? (
              <span className="rounded-[var(--radius-control)] border border-[var(--color-warning)]/40 bg-[var(--bg-stale)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--color-warning)]">
                Не сохранено
              </span>
            ) : null}
          </div>
          {subtitle ? <p className="truncate text-[11px] text-[var(--text-secondary)]">{subtitle}</p> : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {headerActions}
          {onCancel ? (
            <TerminalButton size="sm" variant="secondary" disabled={submitting} onClick={handleCancel}>
              {cancelLabel}
            </TerminalButton>
          ) : null}
          {onSave ? (
            <TerminalButton size="sm" variant="primary" loading={submitting} onClick={() => void onSave()}>
              {saveLabel}
            </TerminalButton>
          ) : null}
        </div>
      </div>

      <div className="scroll-owner flex-1 p-4">
        {serverError ? (
          <div
            role="alert"
            className="mb-3 flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)] px-3 py-2 text-[12px] text-[var(--color-loss)]"
          >
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <span>{serverError}</span>
          </div>
        ) : null}
        {children}
      </div>
    </div>
  );
}
