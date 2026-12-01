import * as React from "react";

import { AlertTriangle, RotateCcw, Trash2 } from "lucide-react";

interface WidgetErrorBoundaryProps {
  widgetTitle: string;
  onRemove?: () => void;
  children: React.ReactNode;
}

interface WidgetErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

/**
 * Per-widget ErrorBoundary (fix-chunk-1 §6.3.5).
 * Ensures a data/render fault in one widget never crashes the rest of Dashboard.
 */
export class WidgetErrorBoundary extends React.Component<WidgetErrorBoundaryProps, WidgetErrorBoundaryState> {
  constructor(props: WidgetErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, errorMessage: "" };
  }

  static getDerivedStateFromError(error: Error): WidgetErrorBoundaryState {
    return { hasError: true, errorMessage: error?.message || "Ошибка отрисовки виджета" };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex h-full min-h-[110px] flex-col items-center justify-center gap-2 rounded-[4px] border border-[var(--bear)]/50 bg-[var(--bg-panel)] p-3 text-center">
          <AlertTriangle className="size-4 text-[var(--bear)]" />
          <div className="text-[11px] font-semibold text-[var(--text-primary)]">{this.props.widgetTitle}</div>
          <div className="max-w-[260px] truncate text-[10px] text-[var(--text-muted)]">{this.state.errorMessage}</div>
          <div className="flex items-center gap-1.5 pt-1">
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, errorMessage: "" })}
              className="inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[10px] font-medium text-[var(--text-primary)]"
            >
              <RotateCcw className="size-3" />
              Повторить
            </button>
            {this.props.onRemove ? (
              <button
                type="button"
                onClick={this.props.onRemove}
                className="inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--bear)]/50 bg-[var(--bear-bg)] px-2 text-[10px] font-medium text-[var(--bear)]"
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
