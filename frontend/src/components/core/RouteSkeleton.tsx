/**
 * Borderless institutional route loading skeleton (anti_ai_pro_ui_guidelines.md).
 * Flat var(--bg-canvas) surface, crisp rectangular placeholders, zero blur/glow/shadows.
 */
export function RouteSkeleton() {
  return (
    <div className="flex h-full min-h-[320px] w-full flex-col gap-3 bg-[var(--bg-canvas)] p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="h-5 w-48 animate-pulse rounded-[2px] bg-[var(--bg-elevated)]" />
        <div className="flex items-center gap-2">
          <div className="h-7 w-24 animate-pulse rounded-[2px] bg-[var(--bg-elevated)]" />
          <div className="h-7 w-20 animate-pulse rounded-[2px] bg-[var(--bg-elevated)]" />
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <div className="h-16 animate-pulse rounded-[2px] bg-[var(--bg-panel)]" />
        <div className="h-16 animate-pulse rounded-[2px] bg-[var(--bg-panel)]" />
        <div className="h-16 animate-pulse rounded-[2px] bg-[var(--bg-panel)]" />
        <div className="h-16 animate-pulse rounded-[2px] bg-[var(--bg-panel)]" />
      </div>
      <div className="min-h-[220px] flex-1 animate-pulse rounded-[2px] bg-[var(--bg-panel)]" />
    </div>
  );
}
