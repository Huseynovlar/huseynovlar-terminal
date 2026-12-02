import { lazy, Suspense } from "react";

import { createFileRoute } from "@tanstack/react-router";

import { RouteSkeleton } from "@/components/core/RouteSkeleton";

const LazyStatArbPage = lazy(async () => {
  const mod = await import("../dashboard/stat-arb/index");
  const Comp = mod.Route.options.component ?? (() => null);
  return { default: Comp };
});

export const Route = createFileRoute("/(main)/_terminal/stat-arb")({
  component: function StatArbLazyRoute() {
    return (
      <Suspense fallback={<RouteSkeleton />}>
        <LazyStatArbPage />
      </Suspense>
    );
  },
});
