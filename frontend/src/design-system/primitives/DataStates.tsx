import * as React from "react";

import { cn } from "cn";
import { AlertCircle, Clock, Inbox, RefreshCw } from "lucide-react";

import { formatTerminalTime } from "@/design-system/financial/formatters";
import { TerminalButton } from "./TerminalButton";

export type SemanticStatusTone = "live" | "warning" | "error" | "neutral" | "info";

export interface StatusIndicatorProps {
  tone: SemanticStatusTone;
  label: React.ReactNode;
  title?: string;
  className?: string;
}

const TONE_DOT: Record<SemanticStatusTone, string> = {
  live: "bg-[var(--color-status-live)]",
  warning: "bg-[var(--color-status-delayed)]",
  error: "bg-[var(--color-status-error)]",
  neutral: "bg-[var(--color-status-neutral)]",
  info: "bg-[var(--color-info)]",
};

const TONE_TEXT: Record<SemanticStatusTone, string> = {
  live: "text-[var(--color-status-live)]",
  warning: "text-[var(--color-status-delayed)]",
  error: "text-[var(--color-status-error)]",
  neutral: "text-[var(--color-status-neutral)]",
  info: "text-[var(--color-info)]",
};

/**
 * Institutional Status Indicator (MD §15):
 * 6px solid dot + compact 10-11px label (weight 500), ZERO infinite pulse/glow.
 */
export function StatusIndicator({ tone, label, title, className }: StatusIndicatorProps) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap text-[11px] font-medium leading-none",
        TONE_TEXT[tone],
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn("inline-block size-[var(--status-dot-size)] shrink-0 rounded-full", TONE_DOT[tone])}
      />
      <span>{label}</span>
    </span>
  );
}

import {
  type DataFreshnessState,
  DEFAULT_LIVE_FRESHNESS_MS,
  isLiveDataFresh,
  type LiveFreshnessInput,
  resolveLiveFreshnessState,
} from "./freshness";

export {
  type DataFreshnessState,
  DEFAULT_LIVE_FRESHNESS_MS,
  isLiveDataFresh,
  type LiveFreshnessInput,
  resolveLiveFreshnessState,
};

const FRESHNESS_META: Record<DataFreshnessState, { label: string; tone: SemanticStatusTone }> = {
  LIVE: { label: "LIVE", tone: "live" },
  DELAYED: { label: "DELAYED", tone: "warning" },
  SNAPSHOT: { label: "SNAPSHOT", tone: "neutral" },
  LATEST_RELEASE: { label: "LATEST RELEASE", tone: "info" },
  HISTORICAL: { label: "HISTORICAL", tone: "neutral" },
  DERIVED: { label: "DERIVED", tone: "info" },
  ESTIMATED: { label: "ESTIMATED", tone: "warning" },
  STALE: { label: "STALE", tone: "warning" },
  UNAVAILABLE: { label: "UNAVAILABLE", tone: "error" },
  MARKET_CLOSED: { label: "MARKET CLOSED", tone: "neutral" },
  NO_DATA: { label: "NO DATA", tone: "neutral" },
};

export interface DataSourceMetadata {
  state: DataFreshnessState;
  source?: string;
  updatedAt?: Date | string | number | null;
  delayLabel?: string;
  timezone?: string;
}

export interface DataSourceStatusProps {
  meta: DataSourceMetadata;
  className?: string;
}

/**
 * Honest provenance & freshness indicator (MD §16):
 * Never invents missing source/timestamp; distinguishes connection status from data freshness.
 */
export function DataSourceStatus({ meta, className }: DataSourceStatusProps) {
  const def = FRESHNESS_META[meta.state] ?? FRESHNESS_META.NO_DATA;
  const timeText = meta.updatedAt
    ? formatTerminalTime(meta.updatedAt, { timezone: meta.timezone ?? "UTC", includeZone: true })
    : null;
  const label = meta.delayLabel && meta.state === "DELAYED" ? `${def.label} (${meta.delayLabel})` : def.label;
  const tooltipParts = [label, meta.source, timeText].filter(Boolean);

  return (
    <span
      title={tooltipParts.join(" · ")}
      className={cn(
        "inline-flex items-center gap-2 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]",
        meta.state === "STALE" && "border-[var(--color-warning)]/40 bg-[var(--bg-stale)]",
        className,
      )}
    >
      <StatusIndicator tone={def.tone} label={label} className="text-[10px]" />
      {meta.source ? <span className="truncate max-w-[140px]">{meta.source}</span> : null}
      {timeText ? <span className="financial-number text-[var(--text-secondary)]">{timeText}</span> : null}
    </span>
  );
}

export interface EmptyStateProps {
  title: React.ReactNode;
  description?: React.ReactNode;
  action?: React.ReactNode;
  icon?: React.ReactNode;
  compact?: boolean;
  className?: string;
}

/**
 * Institutional EmptyState (MD §15): concise message, optional real action, zero decorative illustrations.
 */
export function EmptyState({
  title,
  description,
  action,
  icon,
  compact = false,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center text-center text-[var(--text-secondary)]",
        compact ? "gap-1.5 px-3 py-4" : "gap-2 px-4 py-8",
        className,
      )}
    >
      <span className="text-[var(--text-secondary)]/75 [&_svg]:size-[var(--icon-lg)]">
        {icon ?? <Inbox />}
      </span>
      <p className="text-[var(--font-body)] font-medium text-[var(--text-primary)]">{title}</p>
      {description ? <p className="max-w-sm text-[12px] text-[var(--text-secondary)]">{description}</p> : null}
      {action ? <div className="mt-1">{action}</div> : null}
    </div>
  );
}

export interface ErrorStateProps {
  title?: React.ReactNode;
  message: React.ReactNode;
  onRetry?: () => void;
  retryLabel?: string;
  diagnosticCode?: string;
  compact?: boolean;
  className?: string;
}

/**
 * Local panel ErrorState (MD §15): never blocks unrelated panels, never leaks secrets, 0ms display delay.
 */
export function ErrorState({
  title = "Ошибка загрузки данных",
  message,
  onRetry,
  retryLabel = "Повторить",
  diagnosticCode,
  compact = false,
  className,
}: ErrorStateProps) {
  return (
    <div
      role="alert"
      className={cn(
        "flex flex-col items-center justify-center rounded-[var(--radius-panel)] border border-[var(--color-loss)]/35 bg-[var(--bg-surface)] text-center",
        compact ? "gap-1.5 px-3 py-3" : "gap-2 px-4 py-6",
        className,
      )}
    >
      <AlertCircle className="size-[var(--icon-lg)] text-[var(--color-loss)]" />
      <p className="text-[var(--font-body)] font-semibold text-[var(--text-primary)]">{title}</p>
      <p className="max-w-md text-[12px] text-[var(--text-secondary)]">{message}</p>
      {diagnosticCode ? (
        <code className="font-mono text-[11px] text-[var(--text-secondary)]">{diagnosticCode}</code>
      ) : null}
      {onRetry ? (
        <TerminalButton size="sm" variant="secondary" leftIcon={<RefreshCw />} onClick={onRetry} className="mt-1">
          {retryLabel}
        </TerminalButton>
      ) : null}
    </div>
  );
}

export interface StaleStateProps {
  message?: React.ReactNode;
  updatedAt?: Date | string | number | null;
  timezone?: string;
  onRefresh?: () => void;
  className?: string;
}

/**
 * Non-blocking Stale/Reconnecting banner (MD §15): preserves last known values without replacing them with zeros.
 */
export function StaleState({
  message = "Данные устарели или соединение восстанавливается. Показаны последние известные значения.",
  updatedAt,
  timezone = "UTC",
  onRefresh,
  className,
}: StaleStateProps) {
  const timeText = updatedAt ? formatTerminalTime(updatedAt, { timezone, includeZone: true }) : null;
  return (
    <div
      role="status"
      className={cn(
        "flex items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--color-warning)]/40 bg-[var(--bg-stale)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <Clock className="size-[var(--icon-sm)] shrink-0 text-[var(--color-warning)]" />
        <span className="truncate">{message}</span>
        {timeText ? (
          <span className="financial-number shrink-0 text-[11px] text-[var(--text-secondary)]">({timeText})</span>
        ) : null}
      </div>
      {onRefresh ? (
        <TerminalButton size="xs" variant="secondary" leftIcon={<RefreshCw />} onClick={onRefresh}>
          Обновить
        </TerminalButton>
      ) : null}
    </div>
  );
}

export interface LoadingStateProps {
  rows?: number;
  className?: string;
}

/**
 * Geometry-preserving LoadingState (MD §15): mirrors real 30px table rows without decorative cards.
 */
export function LoadingState({ rows = 5, className }: LoadingStateProps) {
  return (
    <div aria-busy="true" aria-label="Загрузка данных" className={cn("flex flex-col gap-1.5 p-2", className)}>
      {Array.from({ length: rows }).map((_, idx) => (
        <div
          key={idx}
          className="h-[var(--active-table-row-height)] w-full rounded-[var(--radius-control)] bg-[var(--skeleton-base)]"
        />
      ))}
    </div>
  );
}
