import * as React from "react";

import { cn } from "cn";

import { PageHeader } from "./PageHeader";

export interface SettingsPageShellProps {
  title: React.ReactNode;
  badge?: React.ReactNode;
  meta?: React.ReactNode;
  actions?: React.ReactNode;
  showBack?: boolean;
  backTo?: string;
  backLabel?: string;
  onBack?: () => void;
  showAiButton?: boolean;
  className?: string;
  children: React.ReactNode;
}

/**
 * Unified DRY shell for all Settings & Account pages (`/settings`, `/dashboard/profile`,
 * `/dashboard/security`, `/dashboard/users`, `/dashboard/sessions`, `/dashboard/login-history`,
 * `/dashboard/audit`, `/settings/errors`, `/settings/about`).
 * - Full 100% width (`w-full`) with zero empty side columns
 * - Consistent `← Назад` strictly LEFT before title (`router.history.back()` via `<PageHeader />`)
 * - Strictly flat Anti-AI Pro UI geometry (`4px`, `1px solid var(--border-subtle)`, 0 shadows/blur)
 */
export function SettingsPageShell({
  title,
  badge,
  meta,
  actions,
  showBack = true,
  backTo = "/settings",
  backLabel = "Назад",
  onBack,
  showAiButton = false,
  className,
  children,
}: SettingsPageShellProps) {
  return (
    <div className={cn("w-full space-y-3", className)}>
      <PageHeader
        showBack={showBack}
        backTo={backTo}
        backLabel={backLabel}
        onBack={onBack}
        title={title}
        badge={badge}
        meta={meta}
        actions={actions}
        showAiButton={showAiButton}
      />
      <div className="w-full space-y-3">{children}</div>
    </div>
  );
}
