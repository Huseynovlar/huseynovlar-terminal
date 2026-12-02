import { lazy, Suspense } from "react";

import { createFileRoute } from "@tanstack/react-router";

import { RouteSkeleton } from "@/components/core/RouteSkeleton";

const LazyInfraPage = lazy(async () => {
  const mod = await import("../dashboard/infrastructure/route");
  const Comp = mod.Route.options.component ?? (() => null);
  return { default: Comp };
});

export const Route = createFileRoute("/(main)/_terminal/infrastructure")({
  component: function InfrastructureLazyRoute() {
    return (
      <Suspense fallback={<RouteSkeleton />}>
        <LazyInfraPage />
      </Suspense>
    );
  },
});
