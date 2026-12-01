import { createFileRoute } from "@tanstack/react-router";

import { Route as LegacyRoute } from "../dashboard/tickers/index";

export const Route = createFileRoute("/(main)/_terminal/markets/")({
  component: function CleanRootRoute() {
    const Comp = LegacyRoute.options.component;
    return Comp ? <Comp /> : null;
  },
});
