import { createFileRoute } from "@tanstack/react-router";

import { Route as LegacyRoute } from "../dashboard/global-map/index";

export const Route = createFileRoute("/(main)/_terminal/bmap")({
  component: function CleanRootRoute() {
    const Comp = LegacyRoute.options.component;
    return Comp ? <Comp /> : null;
  },
});
