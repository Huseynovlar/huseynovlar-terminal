import { createFileRoute } from "@tanstack/react-router";

import { AssetTerminalView } from "@/components/terminal/AssetTerminalView";

export const Route = createFileRoute("/(main)/_terminal/markets/$symbol")({
  component: function MarketAssetRoute() {
    const { symbol } = Route.useParams();
    return <AssetTerminalView symbol={symbol} mode="market" />;
  },
});
