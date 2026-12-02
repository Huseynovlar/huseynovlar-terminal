import { lazy, Suspense } from "react";

import { createFileRoute } from "@tanstack/react-router";

import { RouteSkeleton } from "@/components/core/RouteSkeleton";

const LazyBmapPage = lazy(async () => {
  const mod = await import("../dashboard/global-map/index");
  const Comp = mod.Route.options.component ?? (() => null);
  return { default: Comp };
});

export const Route = createFileRoute("/(main)/_terminal/bmap")({
  component: function BmapLazyRoute() {
    return (
      <Suspense fallback={<RouteSkeleton />}>
        <LazyBmapPage />
      </Suspense>
    );
  },
});
