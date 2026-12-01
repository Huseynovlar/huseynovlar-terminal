import { createFileRoute } from "@tanstack/react-router";

import { Route as LegacyRoute } from "../dashboard/calendar/index";

export const Route = createFileRoute("/(main)/_terminal/calendars")({
  component: function CleanRootRoute() {
    const Comp = LegacyRoute.options.component;
    return Comp ? <Comp /> : null;
  },
});
