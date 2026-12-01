import { createFileRoute } from "@tanstack/react-router";

import { Route as LegacyRoute } from "../dashboard/derivatives/index";

export const Route = createFileRoute("/(main)/_terminal/onchain")({
  component: function CleanRootRoute() {
    const Comp = LegacyRoute.options.component;
    return Comp ? <Comp /> : null;
  },
});
