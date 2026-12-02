import type { ReactNode } from "react";

import { PageHeader } from "@/components/core";

interface TerminalPageShellProps {
  title: ReactNode;
  subtitle?: string;
  badge?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  showBack?: boolean;
  backTo?: string;
  backLabel?: string;
  onBack?: () => void;
  showAiButton?: boolean;
  aiEntityLabel?: string;
  aiSymbol?: string;
  children: ReactNode;
}

/**
 * Unified Anti-AI Pro UI institutional page template backed by <PageHeader />.
 * Single-line 14px header, zero marketing subtitles, crisp 1px borders, tabular numbers.
 */
export function TerminalPageShell({
  title,
  badge,
  meta,
  actions,
  showBack = false,
  backTo,
  backLabel,
  onBack,
  showAiButton = true,
  aiEntityLabel,
  aiSymbol,
  children,
}: TerminalPageShellProps) {
  return (
    <div className="space-y-3 tabular-nums">
      <PageHeader
        title={title}
        badge={badge}
        meta={meta}
        actions={actions}
        showBack={showBack}
        backTo={backTo}
        backLabel={backLabel}
        onBack={onBack}
        showAiButton={showAiButton}
        aiEntityLabel={aiEntityLabel}
        aiSymbol={aiSymbol}
      />
      <div className="space-y-3">{children}</div>
    </div>
  );
}
