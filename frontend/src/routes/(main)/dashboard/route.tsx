import { createFileRoute, redirect } from "@tanstack/react-router";

import { TerminalShellLayout } from "@/framework/TerminalShellLayout";
import { getDashboardLayout } from "@/server/server-actions";

const LEGACY_DASHBOARD_REDIRECTS: Record<string, string> = {
  "/dashboard/home": "/dashboard",
  "/dashboard/hubs": "/portfolio",
  "/dashboard/tickers": "/markets",
  "/dashboard/accounts": "/accounts",
  "/dashboard/robots": "/robots",
  "/dashboard/journal": "/journal",
  "/dashboard/treasury": "/treasury",
  "/dashboard/analytics": "/analytics",
  "/dashboard/multichart": "/multichart",
  "/dashboard/treemap": "/heatmap",
  "/dashboard/stat-arb": "/stat-arb",
  "/dashboard/derivatives": "/onchain",
  "/dashboard/macro": "/macro",
  "/dashboard/ownership": "/ownership",
  "/dashboard/global-map": "/bmap",
  "/dashboard/news": "/news",
  "/dashboard/calendar": "/calendars",
  "/dashboard/infrastructure": "/infrastructure",
  "/dashboard/settings": "/settings",
};

export const Route = createFileRoute("/(main)/dashboard")({
  beforeLoad: ({ location }) => {
    const clean = location.pathname.replace(/\/+$/, "");
    const target = LEGACY_DASHBOARD_REDIRECTS[clean];
    if (target) {
      throw redirect({ to: target as never, search: location.search as never, replace: true });
    }
  },
  loader: () => getDashboardLayout(),
  component: DashboardLayout,
});

function DashboardLayout() {
  const loaderData = Route.useLoaderData();
  return <TerminalShellLayout loaderData={loaderData} />;
}
