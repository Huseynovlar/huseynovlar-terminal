import * as React from "react";

import { useRouter } from "@tanstack/react-router";
import { cn } from "cn";
import { ArrowLeft, Bot } from "lucide-react";

import { useTerminalStore } from "@/framework/terminal-store";
import { navigateBackWithState, useHasInAppOrigin } from "@/hooks/usePersistedRouteFilters";

export interface PageHeaderProps {
  title: React.ReactNode;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  meta?: React.ReactNode;
  actions?: React.ReactNode;
  /** Optional 40px lower toolbar row (PageTabs / filters); omitted cleanly when not provided (MD §6). */
  toolbar?: React.ReactNode;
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
 * Institutional PageHeader — Variant A (TERMINAL_DESIGN_SYSTEM.md §6):
 * - Single outer contour (`4px` radius, `1px solid var(--border-default)`, `--bg-surface`).
 * - Top row `44px`: 18px icon, 16px/600 title, compact metadata, 28px actions + AI Сводка Variant B.
 * - Optional lower toolbar row `40px` separated by 1px `--border-subtle` (never rendered empty).
 */
export function PageHeader({
  title,
  icon,
  badge,
  meta,
  actions,
  toolbar,
  showBack,
  backLabel = "Назад",
  backTo,
  onBack,
  showAiButton = false,
  aiEntityLabel,
  aiSymbol,
  className,
}: PageHeaderProps) {
  const router = useRouter();
  const openAiDrawer = useTerminalStore((s) => s.openAiDrawer);
  const hasOrigin = useHasInAppOrigin();
  const effectiveShowBack = showBack === true || (showBack === undefined && hasOrigin);

  const handleBack = () => {
    if (onBack) {
      onBack();
      return;
    }
    navigateBackWithState(router, backTo || "/dashboard");
  };

  return (
    <div
      data-ds-surface="true"
      className={cn(
        "overflow-hidden rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)]",
        className,
      )}
    >
      <div className="flex min-h-[var(--page-header-height)] flex-wrap items-center justify-between gap-2 px-3 py-1">
        <div className="flex min-w-0 items-center gap-2">
          {effectiveShowBack ? (
            <button
              type="button"
              data-no-press="true"
              onClick={handleBack}
              className="inline-flex h-[var(--control-sm)] shrink-0 items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-[12px] font-medium text-[var(--text-secondary)] transition-colors duration-[var(--motion-micro)] hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <ArrowLeft className="size-3.5" />
              <span>{backLabel}</span>
            </button>
          ) : null}

          <div className="flex min-w-0 items-center gap-2">
            {icon ? <span className="shrink-0 text-[var(--text-secondary)] [&_svg]:size-[var(--icon-lg)]">{icon}</span> : null}
            <h1 className="truncate text-[var(--font-page)] font-semibold tracking-tight text-[var(--text-primary)]">
              {title}
            </h1>
            {badge ? (
              <span className="financial-number shrink-0 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--text-secondary)]">
                {badge}
              </span>
            ) : null}
            {meta ? (
              <div className="hidden items-center gap-2 text-[var(--font-meta)] text-[var(--text-secondary)] sm:flex">
                {meta}
              </div>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {actions}
          {showAiButton ? (
            <button
              type="button"
              data-no-press="true"
              onClick={() =>
                openAiDrawer({
                  pageRoute: typeof window !== "undefined" ? window.location.pathname : "/dashboard",
                  entityLabel: aiEntityLabel ?? (typeof title === "string" ? title : undefined),
                  symbol: aiSymbol,
                  autoRun: true,
                })
              }
              className="inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-[12px] font-medium text-[var(--text-primary)] transition-colors duration-[var(--motion-micro)] hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)]"
              title="AI Сводка текущей страницы"
            >
              <Bot className="size-3.5 text-[var(--text-secondary)]" />
              <span>AI Сводка</span>
            </button>
          ) : null}
        </div>
      </div>

      {toolbar ? (
        <div
          data-ds-header-tabs="true"
          className="flex min-h-[var(--page-toolbar-height)] flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3"
        >
          {toolbar}
        </div>
      ) : null}
    </div>
  );
}
