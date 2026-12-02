import { createFileRoute } from "@tanstack/react-router";

import { AssetTerminalView } from "@/components/terminal/AssetTerminalView";

export const Route = createFileRoute("/(main)/_terminal/portfolio/$code")({
  component: function PortfolioAssetRoute() {
    const { code } = Route.useParams();
    return <AssetTerminalView key={code} symbol={code} mode="portfolio" />;
  },
});
