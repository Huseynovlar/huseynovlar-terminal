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

export interface LastUpdatedMetaProps {
  updatedAt: Date | string | number | null | undefined;
  className?: string;
}

/**
 * Compact header timestamp showing exact last refresh time and elapsed minutes:
 * `Обновлено: HH:MM:SS (X мин назад)` in IBM Plex Mono tabular-nums.
 */
export const LastUpdatedMeta: React.FC<LastUpdatedMetaProps> = ({ updatedAt, className = "" }) => {
  const [nowMs, setNowMs] = React.useState(() => Date.now());

  React.useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      setNowMs(Date.now());
    }, 15_000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") setNowMs(Date.now());
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  if (!updatedAt) return null;
  const d = updatedAt instanceof Date ? updatedAt : new Date(updatedAt);
  if (Number.isNaN(d.getTime())) return null;

  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const diffMin = Math.max(0, Math.floor((nowMs - d.getTime()) / 60_000));

  return (
    <span
      className={`inline-flex items-center gap-1 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums ${className}`}
      title={`Последнее обновление: ${d.toLocaleString("ru-RU")}`}
    >
      Обновлено: {hh}:{mm}:{ss} ({diffMin} мин назад)
    </span>
  );
};

