import * as React from "react";

import { useRouter } from "@tanstack/react-router";
import { cn } from "cn";
import { ArrowLeft, Bot } from "lucide-react";

import { useTerminalStore } from "@/framework/terminal-store";
import { readSavedRouteFilters } from "@/hooks/usePersistedRouteFilters";

export interface PageHeaderProps {
  title: React.ReactNode;
  badge?: React.ReactNode;
  meta?: React.ReactNode;
  actions?: React.ReactNode;
  showBack?: boolean;
  backLabel?: string;
  backTo?: string;
  onBack?: () => void;
  showAiButton?: boolean;
  aiEntityLabel?: string;
  aiSymbol?: string;
  className?: string;
}

/**
 * Compact institutional page header (`4px` geometry, optional `← Назад` button, built-in `AI Сводка`, zero marketing subtitles).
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
  showAiButton = true,
  aiEntityLabel,
  aiSymbol,
  className,
}: PageHeaderProps) {
  const router = useRouter();
  const openAiDrawer = useTerminalStore((s) => s.openAiDrawer);

  const handleBack = () => {
    if (onBack) {
      onBack();
      return;
    }
    if (typeof window !== "undefined" && window.history.length > 1) {
      router.history.back();
      return;
    }
    const target = backTo || "/dashboard";
    const saved = readSavedRouteFilters(target);
    void router.navigate({
      to: target as never,
      search: (Object.keys(saved).length > 0 ? saved : undefined) as never,
    });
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

      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        {actions}
        {showAiButton ? (
          <button
            type="button"
            onClick={() =>
              openAiDrawer({
                pageRoute: typeof window !== "undefined" ? window.location.pathname : "/dashboard",
                entityLabel: aiEntityLabel ?? (typeof title === "string" ? title : undefined),
                symbol: aiSymbol,
                autoRun: true,
              })
            }
            className="ht-pressable inline-flex h-7 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-blue)] hover:text-[var(--accent-blue)]"
            title="AI Сводка текущей страницы (/ws/ai)"
          >
            <Bot className="size-3.5 text-[var(--accent-blue)]" />
            <span>AI Сводка</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
