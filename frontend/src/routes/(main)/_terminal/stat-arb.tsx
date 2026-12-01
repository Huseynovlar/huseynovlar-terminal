import { createFileRoute } from "@tanstack/react-router";

import { Route as LegacyRoute } from "../dashboard/stat-arb/index";

export const Route = createFileRoute("/(main)/_terminal/stat-arb")({
  component: function CleanRootRoute() {
    const Comp = LegacyRoute.options.component;
    return Comp ? <Comp /> : null;
  },
});
