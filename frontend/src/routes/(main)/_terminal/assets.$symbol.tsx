import { lazy, Suspense } from "react";

import { createFileRoute } from "@tanstack/react-router";

import { RouteSkeleton } from "@/components/core/RouteSkeleton";

const LazyAssetTerminalView = lazy(async () => {
  const mod = await import("@/components/terminal/AssetTerminalView");
  return { default: mod.AssetTerminalView };
});

export const Route = createFileRoute("/(main)/_terminal/assets/$symbol")({
  component: function AssetsDirectRoute() {
    const { symbol } = Route.useParams();
    return (
      <Suspense fallback={<RouteSkeleton />}>
        <LazyAssetTerminalView key={symbol} symbol={symbol} mode="portfolio" />
      </Suspense>
    );
  },
});
