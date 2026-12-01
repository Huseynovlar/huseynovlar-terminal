import { createFileRoute } from "@tanstack/react-router";

import { TerminalShellLayout } from "@/framework/TerminalShellLayout";
import { getDashboardLayout } from "@/server/server-actions";

export const Route = createFileRoute("/(main)/_terminal")({
  loader: () => getDashboardLayout(),
  component: TerminalRootLayout,
});

function TerminalRootLayout() {
  const loaderData = Route.useLoaderData();
  return <TerminalShellLayout loaderData={loaderData} />;
}
