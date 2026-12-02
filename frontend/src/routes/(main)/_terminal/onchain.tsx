import { lazy, Suspense } from "react";

import { createFileRoute } from "@tanstack/react-router";

import { RouteSkeleton } from "@/components/core/RouteSkeleton";

const LazyOnChainPage = lazy(async () => {
  const mod = await import("../dashboard/derivatives/index");
  const Comp = mod.Route.options.component ?? (() => null);
  return { default: Comp };
});

export const Route = createFileRoute("/(main)/_terminal/onchain")({
  component: function OnChainLazyRoute() {
    return (
      <Suspense fallback={<RouteSkeleton />}>
        <LazyOnChainPage />
      </Suspense>
    );
  },
});
