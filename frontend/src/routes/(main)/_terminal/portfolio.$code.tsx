import { lazy, Suspense } from "react";

import { createFileRoute } from "@tanstack/react-router";

import { RouteSkeleton } from "@/components/core/RouteSkeleton";

const LazyAssetTerminalView = lazy(async () => {
  const mod = await import("@/components/terminal/AssetTerminalView");
  return { default: mod.AssetTerminalView };
});

export const Route = createFileRoute("/(main)/_terminal/portfolio/$code")({
  component: function PortfolioAssetRoute() {
    const { code } = Route.useParams();
    return (
      <Suspense fallback={<RouteSkeleton />}>
        <LazyAssetTerminalView key={code} symbol={code} mode="portfolio" />
      </Suspense>
    );
  },
});
