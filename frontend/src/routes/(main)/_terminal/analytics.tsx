import { createFileRoute } from "@tanstack/react-router";

import { Route as LegacyRoute } from "../dashboard/analytics/route";

export const Route = createFileRoute("/(main)/_terminal/analytics")({
  component: function CleanRootRoute() {
    const Comp = LegacyRoute.options.component;
    return Comp ? <Comp /> : null;
  },
});
