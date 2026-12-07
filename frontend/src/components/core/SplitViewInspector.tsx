import * as React from "react";

import { useNavigate } from "@tanstack/react-router";
import { cn } from "cn";
import { ArrowUpRight, X } from "lucide-react";

import { isReducedMotionEnabled } from "@/lib/motion";
import { AssetIcon } from "./AssetIcon";

export interface SplitViewInspectorProps {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  badge?: React.ReactNode;
  icon?: React.ReactNode;
  /** Optional tradable asset ticker. When set, renders explicit "Открыть терминал актива" button unless hideAssetButton is true. */
  assetSymbol?: string | null;
  /** Hide the default footer "Открыть терминал актива" button while still keeping the header asset icon. */
  hideAssetButton?: boolean;
  /** Custom label for the asset terminal button. */
  assetButtonLabel?: string;
  headerActions?: React.ReactNode;
  footer?: React.ReactNode;
  width?: number | string;
  className?: string;
  bodyClassName?: string;
  children: React.ReactNode;
}

/**
 * Unified right-side Split-View Inspector (`<SplitViewInspector />`).
 * - Always provides a working Close (`×`) button and `Escape` key dismissal.
 * - Consistent institutional header (`4px` radius, `1px solid var(--border-subtle)`, zero shadows/blur).
 * - Smooth 140ms GPU enter animation (respects `prefers-reduced-motion`).
 * - When `assetSymbol` is provided, renders an explicit **"Открыть терминал актива"** CTA button
 *   instead of force-redirecting on row click.
 */
export function SplitViewInspector({
  open,
  onClose,
  title,
  subtitle,
  badge,
  icon,
  assetSymbol,
  hideAssetButton = false,
  assetButtonLabel = "Открыть терминал актива",
  headerActions,
  footer,
  width,
  className,
  bodyClassName,
  children,
}: SplitViewInspectorProps) {
  const navigate = useNavigate();
  const onCloseRef = React.useRef(onClose);
  onCloseRef.current = onClose;

  const [mounted, setMounted] = React.useState(open);
  const [exiting, setExiting] = React.useState(false);

  React.useEffect(() => {
    if (open) {
      setMounted(true);
      setExiting(false);
      return;
    }
    if (!mounted) return;
    if (isReducedMotionEnabled()) {
      setMounted(false);
      setExiting(false);
      return;
    }
    setExiting(true);
    const t = window.setTimeout(() => {
      setMounted(false);
      setExiting(false);
    }, 200);
    return () => window.clearTimeout(t);
  }, [open, mounted]);

  React.useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // Do not hijack Escape if a modal dialog is open above the inspector
        if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
        event.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open]);

  if (!mounted) return null;

  const cleanAsset = assetSymbol?.trim().toUpperCase() || "";
  const showAssetFooterBtn = Boolean(cleanAsset && !hideAssetButton);
  const contentKey = `${typeof title === "string" ? title : ""}|${typeof subtitle === "string" ? subtitle : ""}|${cleanAsset}`;

  return (
    <aside
      aria-label={typeof title === "string" ? title : "Инспектор деталей"}
      style={width ? { width } : undefined}
      className={cn(
        exiting ? "ht-inspector-exit" : "ht-inspector-enter",
        "flex h-full min-h-0 w-full min-w-0 max-w-full shrink-0 flex-col overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-primary)] lg:w-[400px]",
        className,
      )}
    >
      {/* Sticky Header: left min-w-0 flex-1 truncate + shrink-0 badge; right shrink-0 controls */}
      <div className="sticky top-0 z-10 flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-2 min-w-0">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {icon ? (
            <span className="shrink-0 text-[var(--accent-blue)]">{icon}</span>
          ) : cleanAsset ? (
            <AssetIcon symbol={cleanAsset} size={20} />
          ) : null}
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1.5">
              <h3
                title={typeof title === "string" ? title : undefined}
                className="min-w-0 flex-1 truncate text-[12px] font-semibold tracking-wide text-[var(--text-primary)]"
              >
                {title}
              </h3>
              {badge ? (
                <span className="shrink-0 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-secondary)] tabular-nums">
                  {badge}
                </span>
              ) : null}
            </div>
            {subtitle ? (
              <p
                title={typeof subtitle === "string" ? subtitle : undefined}
                className="truncate text-[10.5px] text-[var(--text-muted)]"
              >
                {subtitle}
              </p>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {headerActions}
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть инспектор"
            title="Закрыть (Esc)"
            className="ht-pressable inline-flex size-6 shrink-0 items-center justify-center rounded-[4px] border border-transparent text-[var(--text-muted)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-panel)] hover:text-[var(--text-primary)]"
          >
            <X className="size-3.5" />
          </button>
        </div>
      </div>

      {/* Scrollable Body */}
      <div
        key={contentKey}
        className={cn("ht-inspector-content-swap pro-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-3", bodyClassName)}
      >
        {children}
      </div>

      {/* Footer / Asset Terminal CTA */}
      {(footer || showAssetFooterBtn) && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">{footer}</div>
          {showAssetFooterBtn ? (
            <button
              type="button"
              onClick={() => void navigate({ to: "/markets/$symbol", params: { symbol: cleanAsset } })}
              className="ht-pressable ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--accent-blue)] px-2.5 py-1 text-[11px] font-semibold text-white hover:opacity-90"
            >
              <span>{assetButtonLabel}</span>
              <ArrowUpRight className="size-3.5" />
            </button>
          ) : null}
        </div>
      )}
    </aside>
  );
}
