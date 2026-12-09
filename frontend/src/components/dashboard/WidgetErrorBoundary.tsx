import * as React from "react";

import { AlertTriangle, Check, Copy, RotateCcw, Trash2 } from "lucide-react";

import { copyFullErrorReport, logTerminalError, type ErrorLogEntry } from "@/lib/error-logger";

interface WidgetErrorBoundaryProps {
  widgetTitle: string;
  onRemove?: () => void;
  children: React.ReactNode;
}

interface WidgetErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
  errorEntry: ErrorLogEntry | null;
  copied: boolean;
}

/**
 * Per-widget ErrorBoundary (fix-chunk-1 §6.3.5 + fix-chunk-6 §8.2).
 * Logs faults to the global Error Logger and exposes a one-click Copy Full Error button.
 */
export class WidgetErrorBoundary extends React.Component<WidgetErrorBoundaryProps, WidgetErrorBoundaryState> {
  constructor(props: WidgetErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, errorMessage: "", errorEntry: null, copied: false };
  }

  static getDerivedStateFromError(error: Error): Partial<WidgetErrorBoundaryState> {
    return { hasError: true, errorMessage: error?.message || "Ошибка отрисовки виджета" };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    const entry = logTerminalError({
      category: "UI Crash",
      message: `[Widget: ${this.props.widgetTitle}] ${error?.message || "Render error"}`,
      stack: [error?.stack, info?.componentStack].filter(Boolean).join("\n"),
      context: `WidgetErrorBoundary(${this.props.widgetTitle})`,
    });
    this.setState({ errorEntry: entry });
  }

  private handleCopy = async () => {
    if (!this.state.errorEntry) return;
    const ok = await copyFullErrorReport(this.state.errorEntry);
    if (ok) {
      this.setState({ copied: true });
      window.setTimeout(() => this.setState({ copied: false }), 1200);
    }
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex h-full min-h-[110px] flex-col items-center justify-center gap-2 rounded-[4px] border border-[var(--color-loss)]/50 bg-[var(--bg-surface)] p-3 text-center">
          <AlertTriangle className="size-4 text-[var(--color-loss)]" />
          <div className="text-[11px] font-semibold text-[var(--text-primary)]">{this.props.widgetTitle}</div>
          <div className="max-w-[260px] truncate text-[10px] text-[var(--text-secondary)]">{this.state.errorMessage}</div>
          <div className="flex flex-wrap items-center justify-center gap-1.5 pt-1">
            {this.state.errorEntry ? (
              <button
                type="button"
                onClick={() => void this.handleCopy()}
                className="ht-pressable inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-toolbar)] px-2 text-[10px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
              >
                {this.state.copied ? <Check className="ht-copy-morph size-3 text-[var(--color-profit)]" /> : <Copy className="size-3" />}
                <span>{this.state.copied ? "Скопировано" : "Копировать полную ошибку"}</span>
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, errorMessage: "", errorEntry: null })}
              className="ht-pressable inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[10px] font-medium text-[var(--text-primary)]"
            >
              <RotateCcw className="size-3" />
              Повторить
            </button>
            {this.props.onRemove ? (
              <button
                type="button"
                onClick={this.props.onRemove}
                className="ht-pressable inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--color-loss)]/50 bg-[var(--bg-flash-down)] px-2 text-[10px] font-medium text-[var(--color-loss)]"
              >
                <Trash2 className="size-3" />
                Удалить виджет
              </button>
            ) : null}
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
