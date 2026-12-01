import { createFileRoute } from "@tanstack/react-router";

import { Route as LegacyRoute } from "../dashboard/infrastructure/route";

export const Route = createFileRoute("/(main)/_terminal/infrastructure")({
  component: function CleanRootRoute() {
    const Comp = LegacyRoute.options.component;
    return Comp ? <Comp /> : null;
  },
});
