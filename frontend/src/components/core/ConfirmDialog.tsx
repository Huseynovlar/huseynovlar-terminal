import * as React from "react";

import { AlertTriangle, ShieldCheck } from "lucide-react";

import { TerminalModal } from "./TerminalModal";

export interface CoreConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  loading?: boolean;
  /** Optional confirmation word/value that user must type to enable confirm button */
  expectedValue?: string;
  expectedLabel?: string;
  onConfirm: () => void | Promise<void>;
}

/**
 * Institutional 100% opaque confirmation dialog built on `<TerminalModal />`.
 */
export function ConfirmDialog({
  open,
  onClose,
  title,
  description,
  confirmLabel = "Подтвердить",
  cancelLabel = "Отмена",
  destructive = false,
  loading = false,
  expectedValue,
  expectedLabel,
  onConfirm,
}: CoreConfirmDialogProps) {
  const [typed, setTyped] = React.useState("");

  React.useEffect(() => {
    if (open) setTyped("");
  }, [open]);

  const mismatch = expectedValue !== undefined && typed.trim() !== expectedValue;

  return (
    <TerminalModal
      open={open}
      onClose={loading ? () => undefined : onClose}
      size="sm"
      title={title}
      icon={
        destructive ? (
          <AlertTriangle className="size-4 text-[var(--color-loss)]" />
        ) : (
          <ShieldCheck className="size-4 text-[var(--color-primary)]" />
        )
      }
      closeOnOverlayClick={!loading}
      closeOnEscape={!loading}
      footer={
        <>
          <button
            type="button"
            disabled={loading}
            onClick={onClose}
            className="ht-pressable h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-[12px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={loading || mismatch}
            onClick={() => void onConfirm()}
            className={
              destructive
                ? "ht-pressable h-8 rounded-[4px] border border-[var(--color-loss)] bg-[var(--color-loss)] px-3 text-[12px] font-medium text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                : "ht-pressable h-8 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[12px] font-medium text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
            }
          >
            {loading ? "Выполняется…" : confirmLabel}
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-[12px] leading-relaxed text-[var(--text-secondary)]">{description}</p>
        {expectedValue !== undefined ? (
          <div className="space-y-1.5">
            <label className="block text-[11px] font-medium text-[var(--text-secondary)]">
              {expectedLabel ?? `Введите «${expectedValue}» для подтверждения`}
            </label>
            <input
              type="text"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder={expectedValue}
              className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
            />
          </div>
        ) : null}
      </div>
    </TerminalModal>
  );
}
