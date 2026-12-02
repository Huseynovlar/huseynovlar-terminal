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
          className="flex flex-col gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3"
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
        "flex flex-col justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3",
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
        "flex w-full flex-col overflow-hidden bg-[var(--bg-panel)]",
        borderless ? "" : "rounded-[4px] border border-[var(--border-subtle)]",
        className,
      )}
    >
      {showFilterBar ? (
        <div className="flex h-10 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3">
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

      <div className="grid border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2"
        style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
      >
        {Array.from({ length: columns }).map((_, c) => (
          <TerminalSkeleton key={c} className={cn("h-2.5 w-16", c > 0 && "ml-auto")} rounded="xs" />
        ))}
      </div>

      <div className="divide-y divide-[var(--border-subtle)]">
        {Array.from({ length: rows }).map((_, r) => (
          <div
            key={r}
            className="grid h-9 items-center gap-2 px-3"
            style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
          >
            {Array.from({ length: columns }).map((_, c) => (
              <div key={c} className={cn("flex items-center gap-2", c > 0 && "justify-end")}>
                {c === 0 && showAvatar ? <TerminalSkeleton className="size-5 shrink-0" rounded="full" /> : null}
                <TerminalSkeleton
                  className="h-3"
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

/** Exact 1-to-1 div-hub grid skeleton (Settings / Infrastructure / Calculators). */
export function CardHubSkeleton({ count = 6, className }: { count?: number; className?: string }) {
  return (
    <div aria-hidden="true" className={cn("grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3", className)}>
      {Array.from({ length: count }).map((_, i) => (
        <div
          key={i}
          className="flex flex-col gap-2.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3.5"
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
        "grid h-full min-h-[480px] w-full grid-cols-12 grid-rows-6 gap-1 bg-[var(--bg-canvas)] p-1.5",
        className,
      )}
    >
      <div className="col-span-5 row-span-4 flex flex-col gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-1.5">
        <TerminalSkeleton className="h-3 w-24" rounded="xs" />
        <div className="grid flex-1 grid-cols-2 grid-rows-2 gap-1">
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
        </div>
      </div>
      <div className="col-span-4 row-span-3 flex flex-col gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-1.5">
        <TerminalSkeleton className="h-3 w-20" rounded="xs" />
        <div className="grid flex-1 grid-cols-3 gap-1">
          <TerminalSkeleton className="col-span-2 h-full w-full" rounded="xs" />
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
        </div>
      </div>
      <div className="col-span-3 row-span-3 flex flex-col gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-1.5">
        <TerminalSkeleton className="h-3 w-16" rounded="xs" />
        <TerminalSkeleton className="flex-1 w-full" rounded="xs" />
      </div>
      <div className="col-span-7 row-span-3 flex flex-col gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-1.5">
        <TerminalSkeleton className="h-3 w-28" rounded="xs" />
        <div className="grid flex-1 grid-cols-4 gap-1">
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
          <TerminalSkeleton className="h-full w-full" rounded="xs" />
        </div>
      </div>
      <div className="col-span-5 row-span-2 flex flex-col gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-1.5">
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
        "relative flex h-full w-full items-center justify-center overflow-hidden bg-[var(--bg-canvas)]",
        className,
      )}
    >
      {/* Subtle lat/lon graticule */}
      <div className="pointer-events-none absolute inset-0 grid grid-cols-6 grid-rows-4 opacity-30">
        {Array.from({ length: 24 }).map((_, i) => (
          <div key={i} className="border-r border-b border-[var(--border-subtle)]" />
        ))}
      </div>

      {/* World continent silhouette shimmer */}
      <div className="relative z-10 flex h-[78%] w-[88%] max-w-[1100px] items-center justify-center">
        <svg viewBox="0 0 1000 460" className="h-full w-full" preserveAspectRatio="xMidYMid meet">
          <defs>
            <linearGradient id="ht-map-shimmer-grad" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="var(--skeleton-base)" />
              <stop offset="50%" stopColor="var(--skeleton-shimmer)" />
              <stop offset="100%" stopColor="var(--skeleton-base)" />
            </linearGradient>
          </defs>
          {/* North America */}
          <path
            d="M85,90 L185,55 L280,72 L305,125 L260,185 L220,215 L195,250 L165,245 L145,205 L105,165 Z"
            fill="url(#ht-map-shimmer-grad)"
            opacity="0.85"
          />
          {/* South America */}
          <path
            d="M235,260 L295,275 L335,325 L310,395 L270,435 L245,405 L235,335 Z"
            fill="url(#ht-map-shimmer-grad)"
            opacity="0.85"
          />
          {/* Europe */}
          <path
            d="M445,75 L535,60 L575,95 L555,145 L495,155 L455,135 Z"
            fill="url(#ht-map-shimmer-grad)"
            opacity="0.85"
          />
          {/* Africa */}
          <path
            d="M450,170 L535,165 L590,210 L585,295 L535,375 L490,365 L465,280 L435,220 Z"
            fill="url(#ht-map-shimmer-grad)"
            opacity="0.85"
          />
          {/* Asia */}
          <path
            d="M575,65 L755,55 L865,95 L885,165 L825,225 L750,245 L680,220 L610,195 L575,140 Z"
            fill="url(#ht-map-shimmer-grad)"
            opacity="0.85"
          />
          {/* Australia */}
          <path
            d="M775,305 L865,300 L900,350 L875,395 L795,385 L765,345 Z"
            fill="url(#ht-map-shimmer-grad)"
            opacity="0.85"
          />
        </svg>
        <div className="pointer-events-none absolute inset-0 ht-shimmer-bar opacity-25" />
      </div>

      {/* Corner telemetry shimmer pills */}
      <div className="absolute top-3 left-3 flex items-center gap-1.5">
        <TerminalSkeleton className="h-6 w-28" />
        <TerminalSkeleton className="h-6 w-20" />
      </div>
      <div className="absolute right-3 bottom-3 flex items-center gap-1.5">
        <TerminalSkeleton className="h-6 w-24" />
        <TerminalSkeleton className="h-6 w-24" />
      </div>
    </div>
  );
}

