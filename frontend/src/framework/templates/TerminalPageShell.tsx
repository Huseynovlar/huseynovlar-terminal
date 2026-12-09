import type { ReactNode } from "react";

import { AnalyticsLayout, FixedLayout, PageHeader } from "@/design-system";

interface TerminalPageShellProps {
  title: ReactNode;
  icon?: ReactNode;
  /** @deprecated Ignored per docs/UI_COPY_STANDARD.md (no decorative page subtitles). */
  subtitle?: string;
  badge?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  /** Optional 40px lower PageHeader toolbar row (PageTabs / filters). */
  toolbar?: ReactNode;
  /** Optional fixed KPI strip above content (for FixedLayout). */
  kpi?: ReactNode;
  /** Optional right-side docked RecordInspector (for FixedLayout). */
  inspector?: ReactNode;
  /** Layout template: "analytics" (fixed header + single vertical scroll) or "fixed" (table/pane fills viewport). */
  layout?: "analytics" | "fixed";
  showBack?: boolean;
  backTo?: string;
  backLabel?: string;
  onBack?: () => void;
  showAiButton?: boolean;
  aiEntityLabel?: string;
  aiSymbol?: string;
  className?: string;
  children: ReactNode;
}

/**
 * Institutional page template backed by Design System v1.3 (`AnalyticsLayout` / `FixedLayout` + `PageHeader` A).
 * - Fixed PageHeader (44px) + optional PageToolbar (40px), zero decorative subtitles.
 * - Explicit scroll owner stretching cleanly to the bottom viewport edge with 8px panel gap.
 */
export function TerminalPageShell({
  title,
  icon,
  badge,
  meta,
  actions,
  toolbar,
  kpi,
  inspector,
  layout = "analytics",
  showBack,
  backTo,
  backLabel,
  onBack,
  showAiButton = false,
  aiEntityLabel,
  aiSymbol,
  className,
  children,
}: TerminalPageShellProps) {
  const header = (
    <PageHeader
      title={title}
      icon={icon}
      badge={badge}
      meta={meta}
      actions={actions}
      toolbar={toolbar}
      showBack={showBack}
      backTo={backTo}
      backLabel={backLabel}
      onBack={onBack}
      showAiButton={showAiButton}
      aiEntityLabel={aiEntityLabel}
      aiSymbol={aiSymbol}
    />
  );

  if (layout === "fixed") {
    return (
      <FixedLayout
        header={header}
        kpi={kpi}
        inspector={inspector}
        className={className ? `tabular-nums ${className}` : "tabular-nums"}
      >
        {children}
      </FixedLayout>
    );
  }

  return (
    <AnalyticsLayout
      header={header}
      className={className ? `tabular-nums ${className}` : "tabular-nums"}
    >
      {kpi}
      {children}
    </AnalyticsLayout>
  );
}
