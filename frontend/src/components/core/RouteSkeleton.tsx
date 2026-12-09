import { type RouteSkeletonKind, resolveRouteSkeletonKind } from "./route-skeleton-kind";
import {
  AnalyticsSkeleton,
  AssetTerminalSkeleton,
  DashboardSkeleton,
  FixedTableSkeleton,
  FormSkeleton,
  MapSkeleton,
  MultiChartSkeleton,
  TreemapSkeleton,
} from "./TerminalSkeleton";

export { resolveRouteSkeletonKind, type RouteSkeletonKind };

/**
 * Route-aware loading fallback matching the exact layout archetype of the destination route.
 */
export function RouteSkeleton({ pathname = "/" }: { pathname?: string }) {
  const kind = resolveRouteSkeletonKind(pathname);
  switch (kind) {
    case "dashboard":
      return <DashboardSkeleton />;
    case "asset-terminal":
      return <AssetTerminalSkeleton />;
    case "multichart":
      return <MultiChartSkeleton />;
    case "map":
      return <MapSkeleton />;
    case "treemap":
      return <TreemapSkeleton />;
    case "form":
      return <FormSkeleton />;
    case "fixed-table":
      return <FixedTableSkeleton />;
    case "analytics":
    default:
      return <AnalyticsSkeleton />;
  }
}
