import { TableSkeleton } from "./TerminalSkeleton";

/**
 * Borderless institutional route loading skeleton (anti_ai_pro_ui_guidelines.md).
 * Flat var(--bg-workspace) surface, crisp rectangular placeholders, zero blur/glow/shadows.
 */
export function RouteSkeleton() {
  return (
    <div className="flex h-full min-h-[320px] w-full flex-col gap-3 bg-[var(--bg-workspace)] p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="h-5 w-48 rounded-[2px] ht-shimmer-bar" />
        <div className="flex items-center gap-2">
          <div className="h-7 w-24 rounded-[2px] ht-shimmer-bar" />
          <div className="h-7 w-20 rounded-[2px] ht-shimmer-bar" />
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <div className="h-16 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="h-2.5 w-20 rounded-[2px] ht-shimmer-bar" />
          <div className="mt-2 h-4 w-28 rounded-[2px] ht-shimmer-bar" />
        </div>
        <div className="h-16 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="h-2.5 w-20 rounded-[2px] ht-shimmer-bar" />
          <div className="mt-2 h-4 w-28 rounded-[2px] ht-shimmer-bar" />
        </div>
        <div className="h-16 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="h-2.5 w-20 rounded-[2px] ht-shimmer-bar" />
          <div className="mt-2 h-4 w-28 rounded-[2px] ht-shimmer-bar" />
        </div>
        <div className="h-16 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="h-2.5 w-20 rounded-[2px] ht-shimmer-bar" />
          <div className="mt-2 h-4 w-28 rounded-[2px] ht-shimmer-bar" />
        </div>
      </div>
      <TableSkeleton rows={6} columns={6} showFilterBar={false} showAvatar={false} className="min-h-[220px] flex-1" />
    </div>
  );
}
