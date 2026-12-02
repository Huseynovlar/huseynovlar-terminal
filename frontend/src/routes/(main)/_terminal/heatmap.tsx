import { lazy, Suspense } from "react";

import { createFileRoute } from "@tanstack/react-router";

import { RouteSkeleton } from "@/components/core/RouteSkeleton";

const LazyHeatmapPage = lazy(async () => {
  const mod = await import("../dashboard/treemap/route");
  const Comp = mod.Route.options.component ?? (() => null);
  return { default: Comp };
});

export const Route = createFileRoute("/(main)/_terminal/heatmap")({
  component: function HeatmapLazyRoute() {
    return (
      <Suspense fallback={<RouteSkeleton />}>
        <LazyHeatmapPage />
      </Suspense>
    );
  },
});
