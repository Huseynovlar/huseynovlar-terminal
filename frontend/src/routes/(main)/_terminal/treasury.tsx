import { createFileRoute } from "@tanstack/react-router";

import { Route as LegacyRoute } from "../dashboard/treasury/index";

export const Route = createFileRoute("/(main)/_terminal/treasury")({
  component: function CleanRootRoute() {
    const Comp = LegacyRoute.options.component;
    return Comp ? <Comp /> : null;
  },
});
