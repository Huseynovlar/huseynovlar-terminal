import { useEffect, useMemo, useState } from "react";

import { type ErrorComponentProps, Link } from "@tanstack/react-router";
import { AlertTriangle, Check, Copy, RotateCcw } from "lucide-react";

import {
  copyFullErrorReport,
  formatFullErrorReport,
  logTerminalError,
  type ErrorLogEntry,
} from "@/lib/error-logger";

export function RootError({ error, reset }: ErrorComponentProps) {
  const [copied, setCopied] = useState(false);

  const entry = useMemo<ErrorLogEntry>(() => {
    const isErr = error instanceof Error;
    return logTerminalError({
      category: "UI Crash",
      message: isErr ? `${error.name}: ${error.message}` : String(error ?? "Неизвестная ошибка интерфейса"),
      stack: isErr ? error.stack : undefined,
      context: "RootErrorBoundary",
    });
  }, [error]);

  const report = useMemo(() => formatFullErrorReport(entry), [entry]);

  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1200);
    return () => window.clearTimeout(t);
  }, [copied]);

  const handleCopy = async () => {
    const ok = await copyFullErrorReport(entry);
    if (ok) setCopied(true);
  };

  return (
    <main className="flex h-full min-h-dvh flex-col items-center justify-center bg-[var(--bg-workspace)] px-4 py-6 text-[var(--text-primary)]">
      <div className="w-full max-w-2xl space-y-3 rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-4">
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
          <div className="flex items-center gap-2.5">
            <AlertTriangle className="size-5 shrink-0 text-[var(--color-loss)]" />
            <div>
              <h1 className="text-[16px] font-semibold text-[var(--text-primary)]">Ошибка отрисовки экрана</h1>
              <p className="text-[12px] text-[var(--text-secondary)]">
                Сбой компонента. Скопируйте диагностический отчёт или повторите загрузку.
              </p>
            </div>
          </div>
          <button
            type="button"
            data-no-press="true"
            onClick={() => void handleCopy()}
            className="inline-flex h-[var(--control-sm)] shrink-0 items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-[12px] font-medium text-[var(--text-primary)] transition-colors duration-[var(--motion-micro)] hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)]"
          >
            {copied ? <Check className="size-3.5 text-[var(--color-profit)]" /> : <Copy className="size-3.5" />}
            <span>{copied ? "Скопировано" : "Копировать отчёт"}</span>
          </button>
        </div>

        <pre className="scroll-owner max-h-[45dvh] overflow-auto whitespace-pre-wrap break-words rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)] select-text">
          {report}
        </pre>

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <Link
            to="/settings/errors"
            className="inline-flex h-[var(--control-md)] items-center rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-[13px] font-medium text-[var(--text-secondary)] transition-colors duration-[var(--motion-micro)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            Журнал ошибок
          </Link>
          <Link
            to="/"
            replace
            className="inline-flex h-[var(--control-md)] items-center rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 text-[13px] font-medium text-[var(--text-primary)] transition-colors duration-[var(--motion-micro)] hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)]"
          >
            На главную
          </Link>
          <button
            type="button"
            data-no-press="true"
            onClick={reset}
            className="inline-flex h-[var(--control-md)] items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[13px] font-medium text-[var(--text-on-primary)] transition-colors duration-[var(--motion-micro)] hover:bg-[var(--color-primary-hover)]"
          >
            <RotateCcw className="size-3.5" />
            <span>Повторить</span>
          </button>
        </div>
      </div>
    </main>
  );
}
