import { createFileRoute } from "@tanstack/react-router";

import { Route as LegacyRoute } from "../dashboard/journal/index";

export const Route = createFileRoute("/(main)/_terminal/journal")({
  component: function CleanRootRoute() {
    const Comp = LegacyRoute.options.component;
    return Comp ? <Comp /> : null;
  },
});
