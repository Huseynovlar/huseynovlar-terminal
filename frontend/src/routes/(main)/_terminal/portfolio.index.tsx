import { createFileRoute } from "@tanstack/react-router";

import { Route as LegacyRoute } from "../dashboard/hubs/index";

export const Route = createFileRoute("/(main)/_terminal/portfolio/")({
  component: function CleanRootRoute() {
    const Comp = LegacyRoute.options.component;
    return Comp ? <Comp /> : null;
  },
});
