import { createFileRoute } from "@tanstack/react-router";

import { Route as LegacyRoute } from "../dashboard/treemap/route";

export const Route = createFileRoute("/(main)/_terminal/heatmap")({
  component: function CleanRootRoute() {
    const Comp = LegacyRoute.options.component;
    return Comp ? <Comp /> : null;
  },
});
