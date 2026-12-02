import React from "react";

export type FeedFreshnessTag =
  | "LIVE"
  | "NEAR_REALTIME"
  | "DELAYED_15M"
  | "DELAYED_8H"
  | "DAILY"
  | "WEEKLY"
  | "MONTHLY"
  | "ANNUAL"
  | "FORECAST";

export interface FreshnessBadgeProps {
  freshness: FeedFreshnessTag | string;
  attribution?: string;
  stale?: boolean;
  className?: string;
}

const BADGE_STYLES: Record<string, string> = {
  LIVE: "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  NEAR_REALTIME: "border-sky-500/40 bg-sky-500/10 text-sky-600 dark:text-sky-400",
  DELAYED_15M: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400",
  DELAYED_8H: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400",
  DAILY: "border-slate-400/40 bg-slate-500/10 text-slate-700 dark:text-slate-300",
  WEEKLY: "border-slate-400/40 bg-slate-500/10 text-slate-700 dark:text-slate-300",
  MONTHLY: "border-slate-400/40 bg-slate-500/10 text-slate-700 dark:text-slate-300",
  ANNUAL: "border-slate-400/40 bg-slate-500/10 text-slate-700 dark:text-slate-300",
  FORECAST: "border-indigo-500/40 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300",
};

const BADGE_LABELS: Record<string, string> = {
  LIVE: "LIVE",
  NEAR_REALTIME: "NEAR RT",
  DELAYED_15M: "15M DELAY",
  DELAYED_8H: "8H DELAY",
  DAILY: "DAILY",
  WEEKLY: "WEEKLY",
  MONTHLY: "MONTHLY",
  ANNUAL: "ANNUAL",
  FORECAST: "FORECAST",
};

/**
 * Institutional honest data-freshness badge (Anti-AI Pro UI: 1px border, 2px radius, IBM Plex Mono,
 * zero blur/glow/gradients, Dark + Light theme compliant).
 */
export const FreshnessBadge: React.FC<FreshnessBadgeProps> = ({
  freshness,
  attribution,
  stale = false,
  className = "",
}) => {
  const norm = String(freshness || "DAILY").toUpperCase();
  const label = stale ? `STALE · ${BADGE_LABELS[norm] || norm}` : BADGE_LABELS[norm] || norm;
  const style = stale
    ? "border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-400"
    : BADGE_STYLES[norm] || BADGE_STYLES.DAILY;

  return (
    <span
      title={attribution ? `${label} — ${attribution}` : label}
      className={`inline-flex items-center gap-1 rounded-[2px] border px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase leading-none tracking-wider tabular-nums ${style} ${className}`}
    >
      <span>{label}</span>
      {attribution ? <span className="opacity-75">· {attribution}</span> : null}
    </span>
  );
};
