import { createFileRoute } from "@tanstack/react-router";

import { Route as LegacyRoute } from "../dashboard/ownership/index";

export const Route = createFileRoute("/(main)/_terminal/ownership")({
  component: function CleanRootRoute() {
    const Comp = LegacyRoute.options.component;
    return Comp ? <Comp /> : null;
  },
});
