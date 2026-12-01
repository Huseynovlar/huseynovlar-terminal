import { createFileRoute } from "@tanstack/react-router";

import { Route as LegacyRoute } from "../dashboard/robots/index";

export const Route = createFileRoute("/(main)/_terminal/robots")({
  component: function CleanRootRoute() {
    const Comp = LegacyRoute.options.component;
    return Comp ? <Comp /> : null;
  },
});
