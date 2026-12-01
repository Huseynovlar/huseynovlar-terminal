import { createFileRoute } from "@tanstack/react-router";

import { Route as HomeRoute } from "./home/index";

export const Route = createFileRoute("/(main)/dashboard/")({
  component: function DashboardRootPage() {
    const Comp = HomeRoute.options.component;
    return Comp ? <Comp /> : null;
  },
});
