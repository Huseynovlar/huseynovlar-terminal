import * as React from "react";

import { useRouter } from "@tanstack/react-router";
import { cn } from "cn";
import { ArrowLeft } from "lucide-react";

export interface PageHeaderProps {
  title: React.ReactNode;
  badge?: React.ReactNode;
  meta?: React.ReactNode;
  actions?: React.ReactNode;
  showBack?: boolean;
  backLabel?: string;
  backTo?: string;
  onBack?: () => void;
  className?: string;
}

/**
 * Compact institutional page header (`4px` geometry, optional `← Назад` button, zero marketing subtitles).
 */
export function PageHeader({
  title,
  badge,
  meta,
  actions,
  showBack = false,
  backLabel = "Назад",
  backTo,
  onBack,
  className,
}: PageHeaderProps) {
  const router = useRouter();

  const handleBack = () => {
    if (onBack) {
      onBack();
      return;
    }
    if (backTo) {
      void router.navigate({ to: backTo });
      return;
    }
    if (typeof window !== "undefined" && window.history.length > 1) {
      router.history.back();
    } else {
      void router.navigate({ to: "/dashboard" });
    }
  };

  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        {showBack ? (
          <button
            type="button"
            onClick={handleBack}
            className="ht-pressable inline-flex h-7 shrink-0 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            <ArrowLeft className="size-3.5" />
            <span>{backLabel}</span>
          </button>
        ) : null}

        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-[14px] font-semibold tracking-tight text-[var(--text-primary)]">{title}</h1>
          {badge ? (
            <span className="shrink-0 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-secondary)] tabular-nums">
              {badge}
            </span>
          ) : null}
          {meta ? <div className="hidden items-center gap-2 text-[11px] text-[var(--text-muted)] sm:flex">{meta}</div> : null}
        </div>
      </div>

      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-1.5">{actions}</div> : null}
    </div>
  );
}
