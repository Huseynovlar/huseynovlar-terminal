import { cn } from "cn";

export interface TerminalSkeletonProps {
  className?: string;
  width?: number | string;
  height?: number | string;
  rounded?: "none" | "xs" | "sm" | "full";
}

const RADIUS_MAP = {
  none: "rounded-none",
  xs: "rounded-[2px]",
  sm: "rounded-[4px]",
  full: "rounded-full",
};

/**
 * Unified shimmer skeleton primitive (CLS = 0, zero "Loading..." text, zero spinners).
 * Automatically adapts to Dark (`#171E2B` / `#222C3F`) and Light (`#E2E8F0` / `#F1F5F9`) themes.
 */
export function TerminalSkeleton({ className, width, height, rounded = "sm" }: TerminalSkeletonProps) {
  return (
    <div
      aria-hidden="true"
      style={{ width, height }}
      className={cn("ht-shimmer-bar", RADIUS_MAP[rounded], className)}
    />
  );
}

/** Exact 1-to-1 KPI grid skeleton (4 / 5 / 8 cells). */
export function KpiGridSkeleton({ count = 4, className }: { count?: 4 | 5 | 8 | number; className?: string }) {
  const colsClass =
    count === 5
      ? "grid-cols-2 sm:grid-cols-3 lg:grid-cols-5"
      : count === 8
        ? "grid-cols-2 sm:grid-cols-4 lg:grid-cols-8"
        : "grid-cols-2 lg:grid-cols-4";

  return (
    <div className={cn("grid gap-1", colsClass, className)} aria-hidden="true">
      {Array.from({ length: count }).map((_, i) => (
        <div
          key={i}
          className="flex flex-col gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
        >
          <TerminalSkeleton className="h-2.5 w-20" rounded="xs" />
          <TerminalSkeleton className="h-5 w-28" />
          <TerminalSkeleton className="h-2.5 w-16" rounded="xs" />
        </div>
      ))}
    </div>
  );
}

/** Exact 1-to-1 chart skeleton (KLineChart / ECharts with grid, candles/bars, and axes). */
export function ChartSkeleton({ height = 320, className }: { height?: number | string; className?: string }) {
  const heights = [38, 52, 44, 66, 58, 74, 48, 62, 70, 54, 80, 64, 50, 68, 76, 60];
  return (
    <div
      aria-hidden="true"
      style={{ height }}
      className={cn(
        "flex flex-col justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <TerminalSkeleton className="h-3.5 w-24" />
          <TerminalSkeleton className="h-3.5 w-16" />
        </div>
        <div className="flex items-center gap-1.5">
          <TerminalSkeleton className="h-5 w-10" />
          <TerminalSkeleton className="h-5 w-10" />
          <TerminalSkeleton className="h-5 w-10" />
        </div>
      </div>

      <div className="my-3 flex flex-1 items-end gap-1.5 border-b border-l border-[var(--border-subtle)] px-2 pb-2 pt-4">
        {heights.map((pct, idx) => (
          <div key={idx} className="flex h-full flex-1 items-end">
            <TerminalSkeleton className="w-full" height={`${pct}%`} rounded="xs" />
          </div>
        ))}
      </div>

      <div className="flex items-center justify-between gap-2">
        {Array.from({ length: 6 }).map((_, i) => (
          <TerminalSkeleton key={i} className="h-2.5 w-10" rounded="xs" />
        ))}
      </div>
    </div>
  );
}

/** Exact 1-to-1 data table skeleton (40px filter bar + sticky header + 8-12 rows of 36px with logo circles). */
export function TableSkeleton({
  rows = 8,
  columns = 6,
  showFilterBar = true,
  showAvatar = true,
  borderless = false,
  className,
}: {
  rows?: number;
  columns?: number;
  showFilterBar?: boolean;
  showAvatar?: boolean;
  borderless?: boolean;
  className?: string;
}) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "flex w-full flex-col overflow-hidden bg-[var(--bg-surface)]",
        borderless ? "" : "rounded-[4px] border border-[var(--border-subtle)]",
        className,
      )}
    >
      {showFilterBar ? (
        <div className="flex h-10 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3">
          <div className="flex items-center gap-2">
            <TerminalSkeleton className="h-6 w-48" />
            <TerminalSkeleton className="h-6 w-24" />
          </div>
          <div className="flex items-center gap-1.5">
            <TerminalSkeleton className="h-6 w-20" />
            <TerminalSkeleton className="h-6 w-20" />
          </div>
        </div>
      ) : null}

      <div
        className="grid items-center border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3"
        style={{
          height: "var(--active-table-header-height, 30px)",
          gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
        }}
      >
        {Array.from({ length: columns }).map((_, c) => (
          <TerminalSkeleton key={c} className={cn("h-2.5 w-16", c > 0 && "ml-auto")} rounded="xs" />
        ))}
      </div>

      <div className="divide-y divide-[var(--border-subtle)]">
        {Array.from({ length: rows }).map((_, r) => (
          <div
            key={r}
            className="grid items-center gap-2 px-3"
            style={{
              height: "var(--active-table-row-height, 30px)",
              gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
            }}
          >
            {Array.from({ length: columns }).map((_, c) => (
              <div key={c} className={cn("flex items-center gap-2", c > 0 && "justify-end")}>
                {c === 0 && showAvatar ? <TerminalSkeleton className="size-4 shrink-0" rounded="full" /> : null}
                <TerminalSkeleton
                  className="h-2.5"
                  width={c === 0 ? "65%" : c === columns - 1 ? "45%" : "55%"}
                  rounded="xs"
                />
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Fixed table page skeleton: 44px PageHeader + 40px toolbar + sticky table header + 30/24px rows + fixed footer. */
export function FixedTableSkeleton({
  rows = 12,
  columns = 7,
  showKpi = false,
  className,
}: {
  rows?: number;
  columns?: number;
  showKpi?: boolean;
  className?: string;
}) {
  return (
    <div
      data-skeleton-variant="fixed-table"
      aria-hidden="true"
      className={cn("flex h-full min-h-0 flex-1 flex-col gap-[var(--panel-gap)] overflow-hidden", className)}
    >
      <div className="flex h-[var(--page-header-height)] shrink-0 items-center justify-between rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3">
        <div className="flex items-center gap-2">
          <TerminalSkeleton className="h-4 w-44" rounded="xs" />
          <TerminalSkeleton className="h-4 w-16" rounded="xs" />
        </div>
        <div className="flex items-center gap-1.5">
          <TerminalSkeleton className="h-[var(--control-sm)] w-28" />
          <TerminalSkeleton className="h-[var(--control-sm)] w-24" />
        </div>
      </div>

      {showKpi ? <KpiGridSkeleton count={4} /> : null}

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)]">
        <TableSkeleton rows={rows} columns={columns} showFilterBar borderless className="min-h-0 flex-1" />
        <div className="flex h-9 shrink-0 items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3">
          <TerminalSkeleton className="h-3 w-36" rounded="xs" />
          <div className="flex items-center gap-1.5">
            <TerminalSkeleton className="h-6 w-14" />
            <TerminalSkeleton className="h-6 w-20" />
          </div>
        </div>
      </div>
    </div>
  );
}

/** Analytics page skeleton: PageHeader + PageTabs + MetricGrid + primary & secondary charts + summary table. */
export function AnalyticsSkeleton({ className }: { className?: string }) {
  return (
    <div
      data-skeleton-variant="analytics"
      aria-hidden="true"
      className={cn("flex h-full min-h-0 flex-1 flex-col gap-[var(--panel-gap)] overflow-hidden", className)}
    >
      <div className="overflow-hidden rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)]">
        <div className="flex h-[var(--page-header-height)] items-center justify-between px-3">
          <TerminalSkeleton className="h-4 w-48" rounded="xs" />
          <div className="flex items-center gap-1.5">
            <TerminalSkeleton className="h-[var(--control-sm)] w-24" />
            <TerminalSkeleton className="h-[var(--control-sm)] w-20" />
          </div>
        </div>
        <div className="flex h-[var(--page-toolbar-height)] items-center gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3">
          <TerminalSkeleton className="h-7 w-28" />
          <TerminalSkeleton className="h-7 w-32" />
          <TerminalSkeleton className="h-7 w-28" />
        </div>
      </div>

      <KpiGridSkeleton count={4} />
      <ChartSkeleton height={260} />
      <div className="grid grid-cols-1 gap-[var(--panel-gap)] lg:grid-cols-2">
        <ChartSkeleton height={180} />
        <ChartSkeleton height={180} />
      </div>
    </div>
  );
}

/** Asset Terminal / MultiPane skeleton: toolbar + candlestick chart + right DOM/Tick Tape + bottom dock (NEVER TableSkeleton). */
export function AssetTerminalSkeleton({ className }: { className?: string }) {
  return (
    <div
      data-skeleton-variant="asset-terminal"
      aria-hidden="true"
      className={cn("flex h-full min-h-0 flex-1 flex-col gap-[var(--panel-gap)] overflow-hidden", className)}
    >
      <div className="flex h-[var(--page-toolbar-height)] shrink-0 items-center justify-between gap-2 rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-toolbar)] px-3">
        <div className="flex items-center gap-2">
          <TerminalSkeleton className="size-[var(--control-sm)]" />
          <TerminalSkeleton className="h-4 w-24" rounded="xs" />
          <TerminalSkeleton className="h-4 w-20" rounded="xs" />
          <TerminalSkeleton className="h-6 w-44" />
        </div>
        <div className="flex items-center gap-1.5">
          <TerminalSkeleton className="size-[var(--control-sm)]" />
          <TerminalSkeleton className="size-[var(--control-sm)]" />
          <TerminalSkeleton className="h-[var(--control-sm)] w-28" />
        </div>
      </div>

      <div className="flex min-h-0 flex-1 gap-[var(--panel-gap)] overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-[var(--panel-gap)]">
          <ChartSkeleton height="100%" className="min-h-0 flex-1" />
          <div className="flex h-[180px] shrink-0 flex-col overflow-hidden rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)]">
            <div className="flex h-8 items-center gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3">
              <TerminalSkeleton className="h-5 w-20" />
              <TerminalSkeleton className="h-5 w-20" />
              <TerminalSkeleton className="h-5 w-20" />
            </div>
            <TableSkeleton rows={4} columns={6} showFilterBar={false} showAvatar={false} borderless className="flex-1" />
          </div>
        </div>

        <div className="hidden w-[300px] shrink-0 flex-col overflow-hidden rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)] xl:flex">
          <div className="flex h-8 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3">
            <TerminalSkeleton className="h-3 w-24" rounded="xs" />
            <TerminalSkeleton className="h-3 w-12" rounded="xs" />
          </div>
          <div className="flex-1 space-y-1 p-2">
            {Array.from({ length: 14 }).map((_, i) => (
              <div key={i} className="flex items-center justify-between gap-2">
                <TerminalSkeleton className="h-4 w-20" rounded="xs" />
                <TerminalSkeleton className="h-4 w-16" rounded="xs" />
                <TerminalSkeleton className="h-4 w-12" rounded="xs" />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/** MultiChart cockpit skeleton: toolbar + 2x2 independent chart grid (NEVER TableSkeleton). */
export function MultiChartSkeleton({ panes = 4, className }: { panes?: number; className?: string }) {
  return (
    <div
      data-skeleton-variant="multichart"
      aria-hidden="true"
      className={cn("flex h-full min-h-0 flex-1 flex-col gap-[var(--panel-gap)] overflow-hidden", className)}
    >
      <div className="flex h-[var(--page-toolbar-height)] shrink-0 items-center justify-between gap-2 rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-toolbar)] px-3">
        <div className="flex items-center gap-1.5">
          <TerminalSkeleton className="h-[var(--control-sm)] w-36" />
          <TerminalSkeleton className="h-[var(--control-sm)] w-24" />
        </div>
        <div className="flex items-center gap-1.5">
          <TerminalSkeleton className="h-[var(--control-sm)] w-44" />
          <TerminalSkeleton className="h-[var(--control-sm)] w-20" />
        </div>
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-[var(--panel-gap)] md:grid-cols-2 md:grid-rows-2">
        {Array.from({ length: panes }).map((_, idx) => (
          <ChartSkeleton key={idx} height="100%" className="min-h-[220px]" />
        ))}
      </div>
    </div>
  );
}

/** Dashboard skeleton matching default institutional row hierarchy (KPI Strip + 8/4 + 6/6 + 6/6). */
export function DashboardSkeleton({ className }: { className?: string }) {
  return (
    <div
      data-skeleton-variant="dashboard"
      aria-hidden="true"
      className={cn("flex h-full min-h-0 flex-1 flex-col gap-[var(--panel-gap)] overflow-hidden", className)}
    >
      <KpiGridSkeleton count={5} />
      <div className="grid grid-cols-1 gap-[var(--panel-gap)] lg:grid-cols-12">
        <ChartSkeleton height={240} className="lg:col-span-8" />
        <div className="flex h-[240px] flex-col gap-2 rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 lg:col-span-4">
          <TerminalSkeleton className="h-3.5 w-32" rounded="xs" />
          <TerminalSkeleton className="h-10 w-full" />
          <TerminalSkeleton className="h-10 w-full" />
          <TerminalSkeleton className="h-10 w-full" />
        </div>
      </div>
      <div className="grid grid-cols-1 gap-[var(--panel-gap)] lg:grid-cols-12">
        <div className="h-[180px] rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 lg:col-span-6">
          <TerminalSkeleton className="mb-3 h-3.5 w-36" rounded="xs" />
          <TerminalSkeleton className="h-28 w-full" />
        </div>
        <div className="h-[180px] rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 lg:col-span-6">
          <TerminalSkeleton className="mb-3 h-3.5 w-36" rounded="xs" />
          <TerminalSkeleton className="h-28 w-full" />
        </div>
      </div>
    </div>
  );
}

/** Docked right Inspector skeleton (360px default width). */
export function InspectorSkeleton({ className }: { className?: string }) {
  return (
    <div
      data-skeleton-variant="inspector"
      aria-hidden="true"
      className={cn(
        "flex w-[var(--inspector-width)] shrink-0 flex-col overflow-hidden rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)]",
        className,
      )}
    >
      <div className="flex h-[var(--panel-header-height)] items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3">
        <TerminalSkeleton className="h-3.5 w-32" rounded="xs" />
        <TerminalSkeleton className="size-5" rounded="xs" />
      </div>
      <div className="flex-1 space-y-3 p-3">
        <TerminalSkeleton className="h-16 w-full" />
        <div className="space-y-2">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="flex items-center justify-between gap-2">
              <TerminalSkeleton className="h-3 w-24" rounded="xs" />
              <TerminalSkeleton className="h-3 w-28" rounded="xs" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Form / Settings page skeleton (PageHeader + 36px form controls + footer actions). */
export function FormSkeleton({ fields = 6, className }: { fields?: number; className?: string }) {
  return (
    <div
      data-skeleton-variant="form"
      aria-hidden="true"
      className={cn("flex h-full min-h-0 flex-1 flex-col gap-[var(--panel-gap)] overflow-hidden", className)}
    >
      <div className="flex h-[var(--page-header-height)] shrink-0 items-center justify-between rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-3">
        <TerminalSkeleton className="h-4 w-44" rounded="xs" />
        <TerminalSkeleton className="h-[var(--control-sm)] w-24" />
      </div>
      <div className="rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-4">
        <div className="grid max-w-2xl grid-cols-1 gap-4 sm:grid-cols-2">
          {Array.from({ length: fields }).map((_, i) => (
            <div key={i} className="space-y-1.5">
              <TerminalSkeleton className="h-3 w-24" rounded="xs" />
              <TerminalSkeleton className="h-[var(--control-md)] w-full" />
            </div>
          ))}
        </div>
        <div className="mt-6 flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] pt-3">
          <TerminalSkeleton className="h-[var(--control-md)] w-24" />
          <TerminalSkeleton className="h-[var(--control-md)] w-28" />
        </div>
      </div>
    </div>
  );
}

/** Exact 1-to-1 div-hub grid skeleton (Settings / Infrastructure / Calculators). */
export function CardHubSkeleton({ count = 6, className }: { count?: number; className?: string }) {
  return (
    <div aria-hidden="true" className={cn("grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3", className)}>
      {Array.from({ length: count }).map((_, i) => (
        <div
          key={i}
          className="flex flex-col gap-2.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
        >
          <div className="flex items-center gap-2">
            <TerminalSkeleton className="size-7 shrink-0" />
            <TerminalSkeleton className="h-3.5 w-32" />
          </div>
          <TerminalSkeleton className="h-2.5 w-full" rounded="xs" />
          <TerminalSkeleton className="h-2.5 w-3/4" rounded="xs" />
        </div>
      ))}
    </div>
  );
}

/** Mosaic 1-to-1 Treemap skeleton (prevents stale tiles or blank flash when switching market/period). */
export function TreemapSkeleton({ className }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "grid h-full min-h-[480px] w-full grid-cols-12 grid-rows-6 gap-1 bg-[var(--bg-workspace)] p-1.5",
        className,
      )}
    >
      <div className="col-span-5 row-span-4 flex flex-col gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5">
        <TerminalSkeleton className="h-3 w-24" rounded="xs" />
        <div className="grid flex-1 grid-cols-2 grid-rows-2 gap-1">
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
        </div>
      </div>
      <div className="col-span-4 row-span-3 flex flex-col gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5">
        <TerminalSkeleton className="h-3 w-20" rounded="xs" />
        <div className="grid flex-1 grid-cols-3 gap-1">
          <TerminalSkeleton className="col-span-2 h-full w-full" rounded="xs" />
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
        </div>
      </div>
      <div className="col-span-3 row-span-3 flex flex-col gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5">
        <TerminalSkeleton className="h-3 w-16" rounded="xs" />
        <TerminalSkeleton className="flex-1 w-full" rounded="xs" />
      </div>
      <div className="col-span-7 row-span-3 flex flex-col gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5">
        <TerminalSkeleton className="h-3 w-28" rounded="xs" />
        <div className="grid flex-1 grid-cols-4 gap-1">
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
        </div>
      </div>
      <div className="col-span-5 row-span-2 flex flex-col gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5">
        <TerminalSkeleton className="h-3 w-20" rounded="xs" />
        <div className="grid flex-1 grid-cols-3 gap-1">
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
        </div>
      </div>
    </div>
  );
}

/** Borderless inline shimmer for 24h mini-sparklines and 24h % trend badges. */
export function SparklineSkeleton({
  width = 72,
  height = 20,
  className,
}: {
  width?: number | string;
  height?: number | string;
  className?: string;
}) {
  return (
    <TerminalSkeleton
      width={width}
      height={height}
      rounded="xs"
      className={cn("inline-block align-middle", className)}
    />
  );
}

/** Map-shaped world/geo contour silhouette shimmer skeleton for BMAP (/bmap). */
export function MapSkeleton({ className }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "relative flex h-full w-full overflow-hidden bg-[var(--bg-workspace)]",
        className,
      )}
    >
      {/* Left Layers Sidebar Skeleton */}
      <div className="hidden w-56 shrink-0 flex-col gap-2 border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 md:flex">
        <TerminalSkeleton className="h-3.5 w-28" rounded="xs" />
        <TerminalSkeleton className="h-7 w-full" />
        <div className="mt-1 space-y-2">
          {Array.from({ length: 7 }).map((_, i) => (
            <div key={i} className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <TerminalSkeleton className="size-3.5" rounded="xs" />
                <TerminalSkeleton className="h-3 w-24" rounded="xs" />
              </div>
              <TerminalSkeleton className="h-3.5 w-7" rounded="full" />
            </div>
          ))}
        </div>
      </div>

      {/* Main Map Area */}
      <div className="relative flex min-w-0 flex-1 flex-col">
        {/* Top Filter Bar Skeleton */}
        <div className="z-10 flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3">
          <div className="flex items-center gap-2">
            <TerminalSkeleton className="h-6 w-36" />
            <TerminalSkeleton className="h-6 w-20" />
            <TerminalSkeleton className="h-6 w-20" />
          </div>
          <div className="flex items-center gap-1.5">
            <TerminalSkeleton className="h-6 w-24" />
            <TerminalSkeleton className="h-6 w-16" />
          </div>
        </div>

        {/* Vector World Map Contour Silhouette */}
        <div className="relative flex flex-1 items-center justify-center overflow-hidden">
          {/* Subtle lat/lon graticule */}
          <div className="pointer-events-none absolute inset-0 grid grid-cols-8 grid-rows-4 opacity-25">
            {Array.from({ length: 32 }).map((_, i) => (
              <div key={i} className="border-r border-b border-[var(--border-subtle)]" />
            ))}
          </div>

          <div className="relative z-10 flex h-[84%] w-[92%] max-w-[1180px] items-center justify-center opacity-85">
            <svg viewBox="0 0 1000 480" className="h-full w-full" preserveAspectRatio="xMidYMid meet">
              <g
                fill="var(--skeleton-base)"
                stroke="var(--border-subtle)"
                strokeWidth="1.2"
                strokeLinejoin="round"
                opacity="0.9"
              >
                {/* Greenland */}
                <path d="M352,24 L410,18 L434,42 L416,74 L378,78 L354,54 Z" />
                {/* North America */}
                <path d="M52,72 L130,52 L212,56 L282,74 L318,108 L294,148 L256,176 L224,204 L208,236 L186,252 L162,238 L150,204 L112,172 L78,136 L58,102 Z" />
                {/* Central America & Caribbean */}
                <path d="M188,248 L212,262 L226,274 L214,278 L192,262 Z" />
                {/* South America */}
                <path d="M226,272 L274,268 L322,298 L342,338 L314,386 L282,436 L258,452 L244,428 L240,368 L222,318 Z" />
                {/* UK & Ireland */}
                <path d="M442,96 L456,92 L462,112 L446,116 Z" />
                {/* Europe */}
                <path d="M456,126 L474,98 L508,68 L552,60 L586,78 L580,118 L556,142 L526,154 L490,152 L462,142 Z" />
                {/* Africa */}
                <path d="M452,170 L506,162 L558,176 L594,208 L602,248 L576,304 L548,368 L516,386 L490,356 L476,294 L444,242 L436,204 Z" />
                {/* Madagascar */}
                <path d="M594,316 L608,312 L606,348 L592,344 Z" />
                {/* Middle East */}
                <path d="M562,158 L612,162 L630,196 L598,214 L574,192 Z" />
                {/* Asia */}
                <path d="M584,74 L668,54 L764,58 L856,80 L908,116 L882,162 L846,196 L798,224 L758,246 L724,226 L696,244 L668,218 L636,204 L612,162 L580,126 Z" />
                {/* Japan */}
                <path d="M874,142 L890,136 L894,166 L876,174 Z" />
                {/* SE Asia Islands */}
                <path d="M754,256 L788,266 L780,278 L748,268 Z" />
                <path d="M800,264 L840,268 L836,282 L796,276 Z" />
                {/* Australia */}
                <path d="M776,312 L848,302 L898,328 L904,376 L868,404 L816,396 L774,368 L766,336 Z" />
                {/* New Zealand */}
                <path d="M926,396 L944,386 L948,412 L928,420 Z" />
              </g>
            </svg>
            <div className="pointer-events-none absolute inset-0 ht-shimmer-bar opacity-20" />
          </div>

          {/* Corner telemetry shimmer pills */}
          <div className="absolute right-3 bottom-3 flex items-center gap-1.5">
            <TerminalSkeleton className="h-6 w-24" />
            <TerminalSkeleton className="h-6 w-24" />
          </div>
        </div>
      </div>
    </div>
  );
}

