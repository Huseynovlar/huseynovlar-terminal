import { createFileRoute } from "@tanstack/react-router";

import { Route as LegacyRoute } from "../dashboard/multichart/index";

export const Route = createFileRoute("/(main)/_terminal/multichart")({
  component: function CleanRootRoute() {
    const Comp = LegacyRoute.options.component;
    return Comp ? <Comp /> : null;
  },
});
