import * as React from "react";

import { cn } from "cn";

import { AnalyticsLayout, FixedLayout } from "@/design-system/layout/LayoutTemplates";
import { PageHeader } from "./PageHeader";

export interface SettingsPageShellProps {
  title: React.ReactNode;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  meta?: React.ReactNode;
  actions?: React.ReactNode;
  toolbar?: React.ReactNode;
  layout?: "analytics" | "fixed";
  showBack?: boolean;
  backTo?: string;
  backLabel?: string;
  onBack?: () => void;
  showAiButton?: boolean;
  className?: string;
  children: React.ReactNode;
}

/**
 * Unified Design System v1.3 shell for Settings & Account pages (`/settings`, `/dashboard/profile`,
 * `/dashboard/security`, `/dashboard/users`, `/dashboard/sessions`, `/dashboard/login-history`,
 * `/dashboard/audit`, `/settings/errors`, `/settings/about`).
 * - Fixed `PageHeader` Variant A + explicit inner `ScrollArea` (no double scrollbars, full viewport reach).
 */
export function SettingsPageShell({
  title,
  icon,
  badge,
  meta,
  actions,
  toolbar,
  layout = "analytics",
  showBack = true,
  backTo = "/settings",
  backLabel = "Назад",
  onBack,
  showAiButton = false,
  className,
  children,
}: SettingsPageShellProps) {
  const header = (
    <PageHeader
      showBack={showBack}
      backTo={backTo}
      backLabel={backLabel}
      onBack={onBack}
      title={title}
      icon={icon}
      badge={badge}
      meta={meta}
      actions={actions}
      toolbar={toolbar}
      showAiButton={showAiButton}
    />
  );

  if (layout === "fixed") {
    return (
      <FixedLayout header={header} className={cn("w-full", className)}>
        {children}
      </FixedLayout>
    );
  }

  return (
    <AnalyticsLayout header={header} className={cn("w-full", className)}>
      {children}
    </AnalyticsLayout>
  );
}
