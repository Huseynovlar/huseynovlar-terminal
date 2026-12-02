import { createFileRoute } from "@tanstack/react-router";

import { AssetTerminalView } from "@/components/terminal/AssetTerminalView";

export const Route = createFileRoute("/(main)/_terminal/asset/$symbol")({
  component: function AssetDirectRoute() {
    const { symbol } = Route.useParams();
    return <AssetTerminalView key={symbol} symbol={symbol} mode="market" />;
  },
});
