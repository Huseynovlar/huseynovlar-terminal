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
    <main className="flex min-h-dvh flex-col items-center justify-center bg-[var(--bg-canvas)] px-4 py-6 text-[var(--text-primary)]">
      <div className="w-full max-w-2xl space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4">
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
          <div className="flex items-center gap-2.5">
            <AlertTriangle className="size-5 shrink-0 text-[var(--bear)]" />
            <div>
              <h1 className="text-[15px] font-semibold text-[var(--text-primary)]">Ошибка отрисовки экрана</h1>
              <p className="text-[12px] text-[var(--text-secondary)]">
                Произошёл сбой компонента. Вы можете скопировать полный отчёт диагностики или вернуться в терминал.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="ht-pressable inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-blue)]"
          >
            {copied ? <Check className="ht-copy-morph size-3.5 text-[var(--bull)]" /> : <Copy className="size-3.5" />}
            <span>{copied ? "Скопировано" : "Копировать полную ошибку"}</span>
          </button>
        </div>

        <pre className="max-h-[45dvh] overflow-auto whitespace-pre-wrap break-words rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)] select-text">
          {report}
        </pre>

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <Link
            to="/settings/errors"
            className="ht-pressable inline-flex h-8 items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            Журнал ошибок
          </Link>
          <Link
            to="/dashboard"
            replace
            className="ht-pressable inline-flex h-8 items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--border-strong)]"
          >
            На главную
          </Link>
          <button
            type="button"
            onClick={reset}
            className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--accent-blue)] px-3 text-[12px] font-medium text-white hover:opacity-90"
          >
            <RotateCcw className="size-3.5" />
            <span>Повторить</span>
          </button>
        </div>
      </div>
    </main>
  );
}
