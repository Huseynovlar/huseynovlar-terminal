import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { AlertTriangle, Bell, ExternalLink } from "lucide-react";

import {
  AssetIcon,
  ChartSkeleton,
  DataTable,
  type DataTableColumn,
  KpiGridSkeleton,
  SegmentedTabs,
  SplitViewInspector,
  TableSkeleton,
} from "@/components/core";
import { CexNetFlowChart, StablecoinsMcapChart } from "@/components/institutional/InstitutionalCharts";
import { OnchainSentimentDexPanel } from "@/components/institutional/OnchainSentimentDexPanel";
import { StablecoinLiquidityPanel } from "@/components/research/StablecoinLiquidityPanel";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { soundEngine } from "@/framework/sound-engine";
import { TerminalPageShell } from "@/framework/templates/TerminalPageShell";
import { useQuantStream } from "@/framework/use-quant-stream";
import { useUrlTableState } from "@/framework/use-url-table-state";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";

export const Route = createFileRoute("/(main)/dashboard/derivatives/")({
  component: OnchainDerivativesPage,
});

interface OnchainResponse {
  updated_at_utc: string;
  kpis: {
    total_defi_tvl_b: number;
    stablecoins_mcap_b: number;
    stablecoins_7d_pct: number;
    dex_vol_24h_b: number;
    btc_etf_net_flow_m: number;
    btc_mempool_fee: number;
    btc_funding_pct: number;
    deribit_dvol_btc: number;
    fear_greed_value: number;
    fear_greed_label: string;
    btc_hashrate_ehs: number;
    btc_difficulty_t: number;
  };
  stablecoin_series: Array<{ date: string; mcap_b: number }>;
  stablecoins_breakdown: Array<{
    symbol: string;
    name: string;
    mcap_b: number;
    share_pct: number;
    delta_7d_pct: number;
    delta_30d_pct: number;
  }>;
  top_chains: Array<{ name: string; tvl_usd: number; share_pct: number }>;
  top_protocols: Array<{
    name: string;
    category: string;
    chain: string;
    tvl_usd: number;
    change_1d_pct: number;
    change_7d_pct: number;
    fees_24h_usd: number;
    revenue_24h_usd: number;
  }>;
  derivatives: Array<{
    symbol: string;
    binance_symbol: string;
    mark_price: number;
    open_interest_usd: number;
    oi_change_24h_pct: number | null;
    funding_rate_pct: number;
    annualized_funding_pct: number;
    long_short_ratio: number;
  }>;
  deribit_options: Array<{
    asset: string;
    dvol: number;
    put_call_oi: number;
    put_call_vol: number;
    max_pain_usd: number;
    skew_25d_pct: number;
    skew_bias: string;
  }>;
  liquidations: Array<{
    window: string;
    longs_m: number;
    shorts_m: number;
    total_m: number;
  }>;
  mining: {
    difficulty_change_pct: number;
    progress_pct: number;
    remaining_blocks: number;
    pools: Array<{ name: string; blocks_7d: number; share_pct: number }>;
  };
  cex_flows: Array<{
    exchange: string;
    clean_assets_b: number;
    net_flow_24h_m: number;
    net_flow_7d_m: number;
    spot_vol_24h_b: number;
    perps_vol_24h_b: number;
    open_interest_b: number;
  }>;
  bridges: Array<{
    chain: string;
    net_flow_24h_m: number;
    net_flow_7d_m: number;
    top_bridge: string;
  }>;
  hacks: Array<{
    date: string;
    protocol: string;
    chain: string;
    amount_usd: number;
    classification: string;
    source_url: string;
  }>;
  whales: Array<{
    id: string;
    timestamp_utc: string;
    network: string;
    asset: string;
    amount: number;
    usd_value: number;
    from_label: string;
    to_label: string;
    flow_type: string;
    tx_hash: string;
    explorer_url: string;
  }>;
  mempool_fees: {
    fastest: number;
    half_hour: number;
    hour: number;
    economy: number;
  };
  mempool_blocks: Array<{
    label: string;
    tx_count: number;
    median_fee: number;
    fee_min: number;
    fee_max: number;
    total_fees_btc: number;
    block_vsize_mb: number;
  }>;
}

type OnchainTab = "overview" | "cex" | "bridges" | "defi_tvl" | "whales" | "sentiment" | "stablecoin_liquidity";
const ONCHAIN_PERIODS = ["24H", "7D", "30D", "90D", "1Y"] as const;

function fmtCompact(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "—";
  const sign = usd < 0 ? "-" : "";
  const abs = Math.abs(usd);
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(0)}K`;
  return `${sign}$${abs.toFixed(0)}`;
}

function OnchainDerivativesPage() {
  const navigate = useNavigate();
  const { params, setParams } = useUrlTableState({ period: "90D", tab: "overview" });
  const period = ONCHAIN_PERIODS.includes((params.period ?? "90D") as (typeof ONCHAIN_PERIODS)[number])
    ? (params.period as (typeof ONCHAIN_PERIODS)[number])
    : "90D";
  const tab = (["overview", "cex", "bridges", "defi_tvl", "whales", "sentiment"].includes(params.tab ?? "overview")
    ? params.tab
    : "overview") as OnchainTab;

  const [data, setData] = useState<OnchainResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [whaleSoundOn, setWhaleSoundOn] = useState(true);
  const [inspectedItem, setInspectedItem] = useState<{
    title: string;
    subtitle?: string;
    symbol?: string;
    metrics: Array<{ label: string; value: string }>;
    description?: string;
    externalUrl?: string;
    externalLabel?: string;
  } | null>(null);
  const lastWsPatchRef = useRef(0);

  const loadData = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await apiRequest<OnchainResponse>(`/institutional/onchain?period=${encodeURIComponent(period)}`);
        setData(res);
      } catch (err) {
        if (!silent) notify.error("Ошибка загрузки ончейн-данных", err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [period],
  );

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  // Dedicated /ws/quant stream for live OI, Funding, Mark Price, Liquidations, Deribit Options (auto-unsubscribes on unmount)
  useQuantStream((evt) => {
    if (evt.type === "quant_signal" || evt.type === "gex_update") {
      void loadData(true);
    }
  });

  // Live Mempool.space WebSocket — fixed medianFee + feeRange + totalFees BTC, 3s throttled silent patches
  useEffect(() => {
    if (typeof window === "undefined") return;
    let alive = true;
    let ws: WebSocket | null = null;
    try {
      ws = new WebSocket("wss://mempool.space/api/v1/ws");
      ws.onopen = () => {
        if (!alive) {
          ws?.close();
          return;
        }
        ws?.send(JSON.stringify({ action: "want", data: ["mempool-blocks", "stats"] }));
      };
      ws.onmessage = (ev) => {
        if (!alive) return;
        const now = performance.now();
        if (now - lastWsPatchRef.current < 3000) return;
        try {
          const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
          const fees = msg.fees as Record<string, number> | undefined;
          const blocks = msg["mempool-blocks"] as Array<Record<string, unknown>> | undefined;
          if (!fees && !blocks) return;
          lastWsPatchRef.current = now;
          setData((prev) => {
            if (!prev) return prev;
            const nextFees = fees
              ? {
                  fastest: Math.round(fees.fastestFee ?? prev.mempool_fees.fastest),
                  half_hour: Math.round(fees.halfHourFee ?? prev.mempool_fees.half_hour),
                  hour: Math.round(fees.hourFee ?? prev.mempool_fees.hour),
                  economy: Math.round(fees.economyFee ?? prev.mempool_fees.economy),
                }
              : prev.mempool_fees;
            const nextBlocks = Array.isArray(blocks)
              ? blocks.slice(0, 4).map((b, idx) => {
                  const range = Array.isArray(b.feeRange)
                    ? (b.feeRange as number[]).filter((x) => Number.isFinite(x))
                    : [];
                  let rawMed = Number(b.medianFee ?? 0);
                  if (rawMed < 0.5 && range.length > 0) rawMed = range[Math.floor(range.length / 2)];
                  const medClean = rawMed >= 10 ? Math.round(rawMed) : Number(rawMed.toFixed(1));
                  const fMin = range.length > 0 ? Number(range[0].toFixed(1)) : medClean;
                  const fMax = range.length > 0 ? Number(range[range.length - 1].toFixed(1)) : medClean;
                  const totalBtc = Number((Number(b.totalFees ?? 0) / 1e8).toFixed(4));
                  return {
                    label: idx === 0 ? "Next Block" : `+${idx}`,
                    tx_count: Math.round(Number(b.nTx ?? 0)),
                    median_fee: medClean,
                    fee_min: fMin,
                    fee_max: fMax,
                    total_fees_btc: totalBtc,
                    block_vsize_mb: Number((Number(b.blockVSize ?? 0) / 1e6).toFixed(2)),
                  };
                })
              : prev.mempool_blocks;
            return {
              ...prev,
              kpis: { ...prev.kpis, btc_mempool_fee: nextFees.fastest },
              mempool_fees: nextFees,
              mempool_blocks: nextBlocks,
            };
          });
        } catch {
          // ignore malformed frames
        }
      };
    } catch {
      // ignore ws init failure
    }

    return () => {
      alive = false;
      if (ws) {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ action: "want", data: [] }));
          } catch {
            // ignore
          }
        }
        ws.close();
      }
    };
  }, []);

  const k = data?.kpis;

  const stablecoinsColumns: DataTableColumn<OnchainResponse["stablecoins_breakdown"][number]>[] = useMemo(
    () => [
      {
        id: "symbol",
        header: "Монета",
        sortable: true,
        accessor: (s) => s.symbol,
        render: (s) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={s.symbol} size="xs" />
            <span className="font-mono font-semibold text-[var(--text-primary)]">{s.symbol}</span>
          </div>
        ),
      },
      { id: "mcap_b", header: "MCap", numeric: true, align: "right", sortable: true, accessor: (s) => s.mcap_b, render: (s) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">${s.mcap_b.toFixed(1)}B</span> },
      { id: "share_pct", header: "Доля", numeric: true, align: "right", sortable: true, accessor: (s) => s.share_pct, render: (s) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{s.share_pct.toFixed(1)}%</span> },
      {
        id: "delta_7d_pct",
        header: "Δ 7d",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (s) => s.delta_7d_pct,
        render: (s) => (
          <span className="font-mono font-semibold tabular-nums" style={{ color: s.delta_7d_pct >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {s.delta_7d_pct >= 0 ? "+" : ""}{s.delta_7d_pct.toFixed(2)}%
          </span>
        ),
      },
      {
        id: "delta_30d_pct",
        header: "Δ 30d",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (s) => s.delta_30d_pct,
        render: (s) => (
          <span className="font-mono font-semibold tabular-nums" style={{ color: s.delta_30d_pct >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {s.delta_30d_pct >= 0 ? "+" : ""}{s.delta_30d_pct.toFixed(2)}%
          </span>
        ),
      },
    ],
    [],
  );

  const deribitColumns: DataTableColumn<OnchainResponse["deribit_options"][number]>[] = useMemo(
    () => [
      {
        id: "asset",
        header: "Актив",
        sortable: true,
        accessor: (o) => o.asset,
        render: (o) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={o.asset} size="xs" />
            <span className="font-semibold text-[var(--text-primary)]">{o.asset} Options</span>
          </div>
        ),
      },
      { id: "dvol", header: "DVOL", numeric: true, align: "right", sortable: true, accessor: (o) => o.dvol, render: (o) => <span className="font-mono font-semibold text-[var(--color-warning)] tabular-nums">{o.dvol.toFixed(2)}</span> },
      { id: "put_call_oi", header: "Put/Call (OI)", numeric: true, align: "right", sortable: true, accessor: (o) => o.put_call_oi, render: (o) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{o.put_call_oi.toFixed(2)}</span> },
      { id: "put_call_vol", header: "Put/Call (Vol)", numeric: true, align: "right", sortable: true, accessor: (o) => o.put_call_vol, render: (o) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{o.put_call_vol.toFixed(2)}</span> },
      { id: "max_pain_usd", header: "Max Pain", numeric: true, align: "right", sortable: true, accessor: (o) => o.max_pain_usd, render: (o) => <span className="font-mono font-semibold text-[var(--text-primary)] tabular-nums">${o.max_pain_usd.toLocaleString("en-US")}</span> },
      { id: "skew_25d_pct", header: "25-Delta Skew", numeric: true, align: "right", sortable: true, accessor: (o) => o.skew_25d_pct, render: (o) => <span className="font-mono font-semibold text-[var(--color-profit)] tabular-nums">{o.skew_25d_pct.toFixed(1)}% ({o.skew_bias})</span> },
    ],
    [],
  );

  const binanceFuturesColumns: DataTableColumn<OnchainResponse["derivatives"][number]>[] = useMemo(
    () => [
      {
        id: "symbol",
        header: "Актив",
        sortable: true,
        accessor: (d) => d.symbol,
        render: (d) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={d.symbol} size="xs" />
            <span className="font-mono font-semibold text-[var(--text-primary)]">{d.symbol}</span>
          </div>
        ),
      },
      { id: "mark_price", header: "Mark Price", numeric: true, align: "right", sortable: true, accessor: (d) => d.mark_price, render: (d) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">${d.mark_price.toLocaleString("en-US")}</span> },
      { id: "open_interest_usd", header: "Open Interest ($)", numeric: true, align: "right", sortable: true, accessor: (d) => d.open_interest_usd, render: (d) => <span className="font-mono font-semibold text-[var(--text-primary)] tabular-nums">{fmtCompact(d.open_interest_usd)}</span> },
      {
        id: "oi_change_24h_pct",
        header: "OI Δ 24h",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (d) => d.oi_change_24h_pct ?? 0,
        render: (d) => (
          <span className="font-mono font-semibold tabular-nums" style={{ color: d.oi_change_24h_pct === null ? "var(--text-secondary)" : d.oi_change_24h_pct >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {d.oi_change_24h_pct === null ? "—" : `${d.oi_change_24h_pct >= 0 ? "+" : ""}${d.oi_change_24h_pct.toFixed(2)}%`}
          </span>
        ),
      },
      {
        id: "funding_rate_pct",
        header: "Funding (8h)",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (d) => d.funding_rate_pct,
        render: (d) => (
          <span className="font-mono font-semibold tabular-nums" style={{ color: d.funding_rate_pct >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {d.funding_rate_pct >= 0 ? "+" : ""}{d.funding_rate_pct.toFixed(4)}%
          </span>
        ),
      },
      {
        id: "annualized_funding_pct",
        header: "Funding (Годовых)",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (d) => d.annualized_funding_pct,
        render: (d) => (
          <span className="font-mono font-semibold tabular-nums" style={{ color: d.annualized_funding_pct >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {d.annualized_funding_pct >= 0 ? "+" : ""}{d.annualized_funding_pct.toFixed(1)}%
          </span>
        ),
      },
      {
        id: "long_short_ratio",
        header: "Long / Short",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (d) => d.long_short_ratio,
        render: (d) => (
          <span className="font-mono font-semibold tabular-nums" style={{ color: d.long_short_ratio >= 1 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {d.long_short_ratio.toFixed(2)}
          </span>
        ),
      },
    ],
    [],
  );

  const cexColumns: DataTableColumn<OnchainResponse["cex_flows"][number]>[] = useMemo(
    () => [
      {
        id: "exchange",
        header: "Биржа",
        sortable: true,
        accessor: (c) => c.exchange,
        render: (c) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={c.exchange} size="xs" />
            <span className="font-semibold text-[var(--text-primary)]">{c.exchange}</span>
          </div>
        ),
      },
      { id: "clean_assets_b", header: "Clean Assets", numeric: true, align: "right", sortable: true, accessor: (c) => c.clean_assets_b, render: (c) => <span className="font-mono font-semibold text-[var(--text-primary)] tabular-nums">${c.clean_assets_b.toFixed(1)}B</span> },
      {
        id: "net_flow_24h_m",
        header: "Net Flow 24h",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (c) => c.net_flow_24h_m,
        render: (c) => (
          <span className="font-mono font-semibold tabular-nums" style={{ color: c.net_flow_24h_m < 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {c.net_flow_24h_m >= 0 ? "+" : ""}${c.net_flow_24h_m.toFixed(1)}M
          </span>
        ),
      },
      {
        id: "net_flow_7d_m",
        header: "Net Flow 7d",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (c) => c.net_flow_7d_m,
        render: (c) => (
          <span className="font-mono font-semibold tabular-nums" style={{ color: c.net_flow_7d_m < 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {c.net_flow_7d_m >= 0 ? "+" : ""}${c.net_flow_7d_m.toFixed(1)}M
          </span>
        ),
      },
      { id: "spot_vol_24h_b", header: "Spot Vol 24h", numeric: true, align: "right", sortable: true, accessor: (c) => c.spot_vol_24h_b, render: (c) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">${c.spot_vol_24h_b.toFixed(1)}B</span> },
      { id: "perps_vol_24h_b", header: "Perps Vol 24h", numeric: true, align: "right", sortable: true, accessor: (c) => c.perps_vol_24h_b, render: (c) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">${c.perps_vol_24h_b.toFixed(1)}B</span> },
      { id: "open_interest_b", header: "Open Interest", numeric: true, align: "right", sortable: true, accessor: (c) => c.open_interest_b, render: (c) => <span className="font-mono font-semibold text-[var(--text-primary)] tabular-nums">${c.open_interest_b.toFixed(1)}B</span> },
    ],
    [],
  );

  const bridgesColumns: DataTableColumn<OnchainResponse["bridges"][number]>[] = useMemo(
    () => [
      {
        id: "chain",
        header: "Сеть (Chain)",
        sortable: true,
        accessor: (b) => b.chain,
        render: (b) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={b.chain} size="xs" />
            <span className="font-semibold text-[var(--text-primary)]">{b.chain}</span>
          </div>
        ),
      },
      {
        id: "net_flow_24h_m",
        header: "Net Flow 24h",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (b) => b.net_flow_24h_m,
        render: (b) => (
          <span className="font-mono font-semibold tabular-nums" style={{ color: b.net_flow_24h_m >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {b.net_flow_24h_m >= 0 ? "+" : ""}${b.net_flow_24h_m.toFixed(1)}M
          </span>
        ),
      },
      {
        id: "net_flow_7d_m",
        header: "Net Flow 7d",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (b) => b.net_flow_7d_m,
        render: (b) => (
          <span className="font-mono font-semibold tabular-nums" style={{ color: b.net_flow_7d_m >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {b.net_flow_7d_m >= 0 ? "+" : ""}${b.net_flow_7d_m.toFixed(1)}M
          </span>
        ),
      },
      { id: "top_bridge", header: "Top Bridge", align: "right", sortable: true, accessor: (b) => b.top_bridge, render: (b) => <span className="text-[var(--text-secondary)]">{b.top_bridge}</span> },
    ],
    [],
  );

  const hacksColumns: DataTableColumn<OnchainResponse["hacks"][number]>[] = useMemo(
    () => [
      { id: "date", header: "Дата", sortable: true, accessor: (h) => h.date, render: (h) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{h.date}</span> },
      {
        id: "protocol",
        header: "Протокол",
        sortable: true,
        accessor: (h) => `${h.protocol} ${h.chain} ${h.classification}`,
        render: (h) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={h.protocol} size="xs" />
            <div>
              <div className="font-semibold text-[var(--text-primary)]">{h.protocol}</div>
              <div className="text-[9.5px] text-[var(--text-secondary)]">{h.chain} · {h.classification}</div>
            </div>
          </div>
        ),
      },
      { id: "amount_usd", header: "Потери", numeric: true, align: "right", sortable: true, accessor: (h) => h.amount_usd, render: (h) => <span className="font-mono font-semibold text-[var(--color-loss)] tabular-nums">{fmtCompact(h.amount_usd)}</span> },
      {
        id: "source_url",
        header: "Инфо",
        align: "right",
        sortable: false,
        render: (h) => (
          <a
            href={h.source_url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="text-[var(--color-primary)] hover:underline"
          >
            <ExternalLink className="inline size-3" />
          </a>
        ),
      },
    ],
    [],
  );

  const protocolsColumns: DataTableColumn<OnchainResponse["top_protocols"][number]>[] = useMemo(
    () => [
      {
        id: "name",
        header: "Протокол",
        sortable: true,
        accessor: (p) => p.name,
        render: (p) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={p.name} size="xs" />
            <span className="font-semibold text-[var(--text-primary)]">{p.name}</span>
          </div>
        ),
      },
      { id: "category", header: "Категория", sortable: true, accessor: (p) => p.category, render: (p) => <span className="text-[var(--text-secondary)]">{p.category}</span> },
      { id: "chain", header: "Сеть", sortable: true, accessor: (p) => p.chain, render: (p) => <span className="text-[var(--text-secondary)]">{p.chain}</span> },
      { id: "tvl_usd", header: "TVL ($)", numeric: true, align: "right", sortable: true, accessor: (p) => p.tvl_usd, render: (p) => <span className="font-mono font-semibold text-[var(--text-primary)] tabular-nums">{fmtCompact(p.tvl_usd)}</span> },
      {
        id: "change_1d_pct",
        header: "Δ 24h",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (p) => p.change_1d_pct,
        render: (p) => (
          <span className="font-mono font-semibold tabular-nums" style={{ color: p.change_1d_pct >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {p.change_1d_pct >= 0 ? "+" : ""}{p.change_1d_pct.toFixed(2)}%
          </span>
        ),
      },
      {
        id: "change_7d_pct",
        header: "Δ 7d",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (p) => p.change_7d_pct,
        render: (p) => (
          <span className="font-mono font-semibold tabular-nums" style={{ color: p.change_7d_pct >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {p.change_7d_pct >= 0 ? "+" : ""}{p.change_7d_pct.toFixed(2)}%
          </span>
        ),
      },
      { id: "fees_24h_usd", header: "Fees 24h", numeric: true, align: "right", sortable: true, accessor: (p) => p.fees_24h_usd, render: (p) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{fmtCompact(p.fees_24h_usd)}</span> },
      { id: "revenue_24h_usd", header: "Revenue 24h", numeric: true, align: "right", sortable: true, accessor: (p) => p.revenue_24h_usd, render: (p) => <span className="font-mono text-[var(--color-profit)] tabular-nums">{fmtCompact(p.revenue_24h_usd)}</span> },
    ],
    [],
  );

  const whalesColumns: DataTableColumn<OnchainResponse["whales"][number]>[] = useMemo(
    () => [
      { id: "timestamp_utc", header: "Время (UTC)", sortable: true, accessor: (w) => w.timestamp_utc, render: (w) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{formatTerminalDateTime(w.timestamp_utc, { timezone: "UTC" })}</span> },
      {
        id: "network",
        header: "Сеть / Актив",
        sortable: true,
        accessor: (w) => `${w.network} ${w.asset}`,
        render: (w) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={w.asset} size="xs" />
            <span className="font-semibold text-[var(--text-primary)]">{w.network}</span>
          </div>
        ),
      },
      {
        id: "usd_value",
        header: "Сумма",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (w) => w.usd_value,
        render: (w) => (
          <div className="font-mono tabular-nums">
            <div className="font-semibold text-[var(--text-primary)]">
              {w.amount.toLocaleString("en-US")} {w.asset}
            </div>
            <div className="text-[10px] text-[var(--text-secondary)]">{fmtCompact(w.usd_value)}</div>
          </div>
        ),
      },
      {
        id: "from_label",
        header: "Отправитель → Получатель",
        sortable: true,
        accessor: (w) => `${w.from_label} ${w.to_label}`,
        render: (w) => (
          <span className="text-[var(--text-secondary)]">
            {w.from_label} <span className="text-[var(--text-secondary)]">→</span> {w.to_label}
          </span>
        ),
      },
      {
        id: "flow_type",
        header: "Метка потока",
        sortable: true,
        accessor: (w) => w.flow_type,
        render: (w) => {
          const isDeposit = w.flow_type === "Exchange Deposit";
          const isWithdrawal = w.flow_type === "Exchange Withdrawal";
          return (
            <span
              className="rounded-[3px] px-1.5 py-0.5 text-[9.5px] font-bold"
              style={{
                backgroundColor: isWithdrawal
                  ? "color-mix(in srgb, var(--color-profit) 16%, transparent)"
                  : isDeposit
                    ? "color-mix(in srgb, var(--color-loss) 16%, transparent)"
                    : "var(--bg-toolbar)",
                color: isWithdrawal ? "var(--color-profit)" : isDeposit ? "var(--color-loss)" : "var(--text-secondary)",
              }}
            >
              {w.flow_type}
            </span>
          );
        },
      },
      {
        id: "tx_hash",
        header: "Tx Hash ↗",
        align: "right",
        sortable: false,
        render: (w) => (
          <a
            href={w.explorer_url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="inline-flex items-center gap-1 font-mono text-[var(--color-primary)] hover:underline"
          >
            {w.tx_hash}
            <ExternalLink className="size-3" />
          </a>
        ),
      },
    ],
    [],
  );

  return (
    <TerminalPageShell
      title="Деривативы и Ончейн"
      badge={`DERIBIT · DEFILLAMA · ${period}`}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedTabs
            size="xs"
            value={period}
            onChange={(p) => setParams({ period: p })}
            items={ONCHAIN_PERIODS.map((p) => ({ id: p, label: p }))}
          />
          <SegmentedTabs<OnchainTab>
            size="sm"
            value={tab}
            onChange={(nextTab) => {
              setInspectedItem(null);
              setParams({ tab: nextTab });
            }}
            items={[
              { id: "overview", label: "Обзор и Деривативы" },
              { id: "cex", label: "Биржевые потоки CEX" },
              { id: "bridges", label: "Мосты и Взломы" },
              { id: "defi_tvl", label: "Топ-20 DeFi TVL" },
              { id: "whales", label: "Киты (Whales)" },
              { id: "sentiment", label: "Сентимент и DEX" },
              { id: "stablecoin_liquidity", label: "Ликвидность стейблкоинов" },
            ]}
          />
        </div>
      }
    >
      {loading ? (
        <div className="space-y-3">
          <KpiGridSkeleton count={4} />
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="lg:col-span-7">
              <ChartSkeleton height={240} />
            </div>
            <div className="lg:col-span-5">
              <TableSkeleton rows={6} columns={4} />
            </div>
          </div>
        </div>
      ) : data && k ? (
        <div className="space-y-3">
          {/* 8-Cell Institutional KPI Strip */}
          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--border-subtle)] sm:grid-cols-4 lg:grid-cols-8">
            <div className="flex h-[52px] flex-col justify-center bg-[var(--bg-surface)] px-2.5">
              <span className="text-[9px] uppercase text-[var(--text-secondary)]">Total DeFi TVL</span>
              <span className="text-[14px] font-semibold tabular-nums text-[var(--text-primary)]">
                ${k.total_defi_tvl_b.toFixed(2)}B
              </span>
            </div>
            <div className="flex h-[52px] flex-col justify-center bg-[var(--bg-surface)] px-2.5">
              <span className="text-[9px] uppercase text-[var(--text-secondary)]">Stablecoins (Δ 7d)</span>
              <span className="text-[13px] font-semibold tabular-nums text-[var(--text-primary)]">
                ${k.stablecoins_mcap_b.toFixed(1)}B{" "}
                <span style={{ color: k.stablecoins_7d_pct >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
                  ({k.stablecoins_7d_pct >= 0 ? "+" : ""}{k.stablecoins_7d_pct.toFixed(1)}%)
                </span>
              </span>
            </div>
            <div className="flex h-[52px] flex-col justify-center bg-[var(--bg-surface)] px-2.5">
              <span className="text-[9px] uppercase text-[var(--text-secondary)]">DEX Vol 24h</span>
              <span className="text-[14px] font-semibold tabular-nums text-[var(--text-primary)]">
                ${k.dex_vol_24h_b.toFixed(2)}B
              </span>
            </div>
            <div className="flex h-[52px] flex-col justify-center bg-[var(--bg-surface)] px-2.5">
              <span className="text-[9px] uppercase text-[var(--text-secondary)]">BTC ETF Flow (1d)</span>
              <span
                className="text-[14px] font-semibold tabular-nums"
                style={{ color: k.btc_etf_net_flow_m >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
              >
                {k.btc_etf_net_flow_m >= 0 ? "+" : ""}${k.btc_etf_net_flow_m.toFixed(1)}M
              </span>
            </div>
            <div className="flex h-[52px] flex-col justify-center bg-[var(--bg-surface)] px-2.5">
              <span className="text-[9px] uppercase text-[var(--text-secondary)]">BTC Mempool Fast</span>
              <span className="text-[14px] font-semibold tabular-nums text-[var(--color-warning)]">
                {k.btc_mempool_fee} sat/vB
              </span>
            </div>
            <div className="flex h-[52px] flex-col justify-center bg-[var(--bg-surface)] px-2.5">
              <span className="text-[9px] uppercase text-[var(--text-secondary)]">BTC Funding (8h)</span>
              <span
                className="text-[14px] font-semibold tabular-nums"
                style={{ color: k.btc_funding_pct >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
              >
                {k.btc_funding_pct >= 0 ? "+" : ""}{k.btc_funding_pct.toFixed(4)}%
              </span>
            </div>
            <div className="flex h-[52px] flex-col justify-center bg-[var(--bg-surface)] px-2.5">
              <span className="text-[9px] uppercase text-[var(--text-secondary)]">Deribit DVOL</span>
              <span className="text-[14px] font-semibold tabular-nums text-[var(--text-primary)]">
                {k.deribit_dvol_btc.toFixed(2)}
              </span>
            </div>
            <div className="flex h-[52px] flex-col justify-center bg-[var(--bg-surface)] px-2.5">
              <span className="text-[9px] uppercase text-[var(--text-secondary)]">Fear &amp; Greed</span>
              <span
                className="text-[13px] font-semibold tabular-nums"
                style={{
                  color:
                    k.fear_greed_value >= 55
                      ? "var(--color-profit)"
                      : k.fear_greed_value <= 40
                        ? "var(--color-loss)"
                        : "var(--color-warning)",
                }}
              >
                {k.fear_greed_value} ({k.fear_greed_label})
              </span>
            </div>
          </div>

          {/* TAB 1: Overview & Derivatives */}
          {tab === "overview" ? (
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-7">
                  <div className="mb-2 border-b border-[var(--border-subtle)] pb-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                    Капитализация стейблкоинов (90D · DefiLlama)
                  </div>
                  <StablecoinsMcapChart series={data.stablecoin_series} />
                </div>

                <div className="lg:col-span-5">
                  <DataTable
                    tableId="onchain-stablecoins-v1"
                    columns={stablecoinsColumns}
                    data={data.stablecoins_breakdown}
                    getRowId={(s) => s.symbol}
                    searchable
                    searchPlaceholder="Поиск стейблкоина…"
                    toolbarLeft={
                      <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                        Потоки стейблкоинов (USDT / USDC / USDe / DAI)
                      </span>
                    }
                    onRowClick={(s) => void navigate({ to: "/markets/$symbol", params: { symbol: s.symbol } })}
                  />
                </div>
              </div>

              {/* Deribit Options + Liquidations + Mempool & Mining Pools */}
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
                <div className="space-y-3 lg:col-span-8">
                  <DataTable
                    tableId="onchain-deribit-options-v1"
                    columns={deribitColumns}
                    data={data.deribit_options}
                    getRowId={(o) => o.asset}
                    searchable
                    searchPlaceholder="Поиск актива…"
                    toolbarLeft={
                      <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                        Опционы и волатильность (Deribit — BTC &amp; ETH)
                      </span>
                    }
                    onRowClick={(o) => void navigate({ to: "/markets/$symbol", params: { symbol: `${o.asset}USD` } })}
                  />

                  {/* Liquidations */}
                  <div className="grid grid-cols-3 gap-2">
                    {data.liquidations.map((liq) => {
                      const longPct = liq.total_m > 0 ? (liq.longs_m / liq.total_m) * 100 : 50;
                      return (
                        <div key={liq.window} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 tabular-nums">
                          <div className="flex items-center justify-between text-[10px] uppercase text-[var(--text-secondary)]">
                            <span>Ликвидации {liq.window}</span>
                            <span className="font-semibold text-[var(--text-primary)]">${liq.total_m.toFixed(1)}M</span>
                          </div>
                          <div className="my-1.5 flex h-2 overflow-hidden rounded-[2px] bg-[var(--bg-workspace)]">
                            <div style={{ width: `${longPct}%`, backgroundColor: "var(--color-loss)" }} />
                            <div style={{ width: `${100 - longPct}%`, backgroundColor: "var(--color-profit)" }} />
                          </div>
                          <div className="flex justify-between text-[10px]">
                            <span className="text-[var(--color-loss)]">Longs: ${liq.longs_m.toFixed(1)}M</span>
                            <span className="text-[var(--color-profit)]">Shorts: ${liq.shorts_m.toFixed(1)}M</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Mining Pools & Difficulty Adjustment */}
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-1.5 text-[11px] tabular-nums">
                      <span className="font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                        Майнинг-пулы BTC и пересчёт сложности ({k.btc_hashrate_ehs} EH/s · {k.btc_difficulty_t}T)
                      </span>
                      <span className="font-semibold text-[var(--color-warning)]">
                        Difficulty Adj: {data.mining.difficulty_change_pct >= 0 ? "+" : ""}{data.mining.difficulty_change_pct}% ({data.mining.progress_pct}% · {data.mining.remaining_blocks} бл.)
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-5">
                      {data.mining.pools.slice(0, 5).map((pl) => (
                        <div key={pl.name} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2 tabular-nums">
                          <div className="truncate text-[10px] font-semibold text-[var(--text-primary)]">{pl.name}</div>
                          <div className="text-[13px] font-bold text-[var(--color-primary)]">{pl.share_pct}%</div>
                          <div className="text-[9px] text-[var(--text-secondary)]">{pl.blocks_7d} блоков / 7д</div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Live Bitcoin Mempool */}
                <div className="flex flex-col rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-4">
                  <div className="mb-2 flex items-center justify-between border-b border-[var(--border-subtle)] pb-1.5">
                    <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                      Bitcoin Mempool
                    </span>
                  </div>
                  <div className="mb-2.5 grid grid-cols-3 gap-1.5 text-center tabular-nums">
                    <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-1.5">
                      <div className="text-[9px] uppercase text-[var(--text-secondary)]">Fast</div>
                      <div className="text-[13px] font-semibold text-[var(--color-loss)]">{data.mempool_fees.fastest} sat/vB</div>
                    </div>
                    <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-1.5">
                      <div className="text-[9px] uppercase text-[var(--text-secondary)]">Medium</div>
                      <div className="text-[13px] font-semibold text-[var(--color-warning)]">{data.mempool_fees.half_hour} sat/vB</div>
                    </div>
                    <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-1.5">
                      <div className="text-[9px] uppercase text-[var(--text-secondary)]">Economy</div>
                      <div className="text-[13px] font-semibold text-[var(--color-profit)]">{data.mempool_fees.economy} sat/vB</div>
                    </div>
                  </div>
                  <div className="space-y-1.5 text-[11px] tabular-nums">
                    {data.mempool_blocks.map((b) => (
                      <div key={b.label} className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-2">
                        <div>
                          <div className="font-semibold text-[var(--text-primary)]">
                            {b.label} · <span className="text-[var(--color-warning)]">~{b.median_fee} sat/vB</span>
                          </div>
                          <div className="text-[10px] text-[var(--text-secondary)]">
                            {b.tx_count.toLocaleString("en-US")} tx · {b.block_vsize_mb} vMB · {b.total_fees_btc.toFixed(3)} BTC
                          </div>
                        </div>
                        <span className="rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--text-secondary)]">
                          {b.fee_min}–{b.fee_max} sat/vB
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              {/* Binance Futures Table */}
              <DataTable
                tableId="onchain-binance-futures-v1"
                columns={binanceFuturesColumns}
                data={data.derivatives}
                getRowId={(d) => d.symbol}
                searchable
                searchPlaceholder="Поиск фьючерсного контракта…"
                enableExport
                exportFilename="huseynovlar-binance-futures.csv"
                toolbarLeft={
                  <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                    Деривативы Binance Futures — OI, OI Δ 24h, Funding 8h &amp; Annualized (%)
                  </span>
                }
                onRowClick={(d) => void navigate({ to: "/markets/$symbol", params: { symbol: d.symbol } })}
              />
            </div>
          ) : null}

          {/* TAB 2: CEX Transparency & Exchange Flows */}
          {tab === "cex" ? (
            <div className="space-y-3">
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <div className="mb-2 flex items-center justify-between border-b border-[var(--border-subtle)] pb-1.5 text-[11px]">
                  <span className="font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                    Чистый приток / отток средств по биржам (24h · DefiLlama CEX)
                  </span>
                  <span className="text-[10px] text-[var(--text-secondary)]">
                    Зелёный = вывод с бирж (накопление) · Красный = завод на биржи (давление продаж)
                  </span>
                </div>
                <CexNetFlowChart flows={data.cex_flows} />
              </div>

              <div className="flex flex-col gap-3 lg:flex-row lg:items-start">
                <div className="min-w-0 flex-1">
                  <DataTable
                    tableId="onchain-cex-flows-v1"
                    columns={cexColumns}
                    data={data.cex_flows}
                    getRowId={(c) => c.exchange}
                    searchable
                    searchPlaceholder="Поиск биржи…"
                    enableExport
                    exportFilename="huseynovlar-cex-flows.csv"
                    toolbarLeft={
                      <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                        Прозрачность резервов CEX (Clean Assets, Flows, Spot/Perps Vol &amp; OI)
                      </span>
                    }
                    onRowClick={(c) =>
                      setInspectedItem({
                        title: c.exchange,
                        subtitle: "DefiLlama CEX Transparency · Резервы и потоки",
                        symbol: "BTCUSD",
                        metrics: [
                          { label: "Clean Assets", value: `$${c.clean_assets_b.toFixed(2)}B` },
                          {
                            label: "Net Flow 24ч",
                            value: `${c.net_flow_24h_m >= 0 ? "+" : ""}$${c.net_flow_24h_m.toFixed(1)}M`,
                          },
                          {
                            label: "Net Flow 7д",
                            value: `${c.net_flow_7d_m >= 0 ? "+" : ""}$${c.net_flow_7d_m.toFixed(1)}M`,
                          },
                          { label: "Spot Vol 24ч", value: `$${c.spot_vol_24h_b.toFixed(2)}B` },
                          { label: "Perps Vol 24ч", value: `$${c.perps_vol_24h_b.toFixed(2)}B` },
                          { label: "Open Interest", value: `$${c.open_interest_b.toFixed(2)}B` },
                        ],
                        description:
                          c.net_flow_24h_m < 0
                            ? `На бирже ${c.exchange} зафиксирован чистый вывод средств ($${Math.abs(c.net_flow_24h_m).toFixed(1)}M за 24ч), что обычно указывает на накопление и снижение навеса продаж.`
                            : `На бирже ${c.exchange} зафиксирован чистый приток средств (+$${c.net_flow_24h_m.toFixed(1)}M за 24ч), что может формировать краткосрочное давление продаж.`,
                      })
                    }
                    rowClassName={(c) => (inspectedItem?.title === c.exchange ? "bg-[var(--bg-toolbar)]" : "")}
                  />
                </div>
                <SplitViewInspector
                  open={Boolean(inspectedItem)}
                  onClose={() => setInspectedItem(null)}
                  title={inspectedItem?.title ?? ""}
                  subtitle={inspectedItem?.subtitle}
                  assetSymbol={inspectedItem?.symbol}
                  className="sticky top-0 max-h-[calc(100vh-120px)]"
                >
                  {inspectedItem ? (
                    <div className="space-y-3 text-[12px]">
                      <div className="grid grid-cols-2 gap-1.5 font-mono tabular-nums">
                        {inspectedItem.metrics.map((m) => (
                          <div key={m.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                            <div className="font-sans text-[10px] text-[var(--text-secondary)]">{m.label}</div>
                            <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">{m.value}</div>
                          </div>
                        ))}
                      </div>
                      {inspectedItem.description ? (
                        <p className="leading-relaxed text-[var(--text-secondary)]">{inspectedItem.description}</p>
                      ) : null}
                    </div>
                  ) : null}
                </SplitViewInspector>
              </div>
            </div>
          ) : null}

          {/* TAB 3: Cross-Chain Bridges + Top-25 DeFi + Hacks Monitor */}
          {tab === "bridges" ? (
            <div className="flex flex-col gap-3 lg:flex-row lg:items-start">
              <div className="min-w-0 flex-1 space-y-3">
                <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
                  <div className="lg:col-span-7">
                    <DataTable
                      tableId="onchain-bridges-v1"
                      columns={bridgesColumns}
                      data={data.bridges}
                      getRowId={(b) => b.chain}
                      searchable
                      searchPlaceholder="Поиск сети или моста…"
                      toolbarLeft={
                        <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                          Потоки через мосты (Cross-Chain Bridges Net Flows)
                        </span>
                      }
                      onRowClick={(b) => {
                        const up = b.chain.toUpperCase();
                        const sym =
                          up === "ETHEREUM"
                            ? "ETHUSD"
                            : up === "SOLANA"
                              ? "SOLUSD"
                              : up === "BITCOIN"
                                ? "BTCUSD"
                                : up === "ARBITRUM"
                                  ? "ARBUSD"
                                  : up === "OPTIMISM"
                                    ? "OPUSD"
                                    : undefined;
                        setInspectedItem({
                          title: b.chain,
                          subtitle: `Cross-Chain Bridges Net Flows · Лидер: ${b.top_bridge}`,
                          symbol: sym,
                          metrics: [
                            {
                              label: "Net Flow 24ч",
                              value: `${b.net_flow_24h_m >= 0 ? "+" : ""}$${b.net_flow_24h_m.toFixed(1)}M`,
                            },
                            {
                              label: "Net Flow 7д",
                              value: `${b.net_flow_7d_m >= 0 ? "+" : ""}$${b.net_flow_7d_m.toFixed(1)}M`,
                            },
                            { label: "Ключевой мост", value: b.top_bridge || "—" },
                            {
                              label: "Направление потока",
                              value: b.net_flow_24h_m >= 0 ? "Приток ликвидности" : "Отток ликвидности",
                            },
                          ],
                          description:
                            b.net_flow_24h_m >= 0
                              ? `Чистый приток капитала в экосистему ${b.chain} через кроссчейн-мосты (основной канал: ${b.top_bridge}). Устойчивый приток поддерживает рост TVL и ончейн-активности.`
                              : `Зафиксирован чистый отток ликвидности из сети ${b.chain} за последние 24 часа через мост ${b.top_bridge}.`,
                        });
                      }}
                      rowClassName={(b) => (inspectedItem?.title === b.chain ? "bg-[var(--bg-toolbar)]" : "")}
                    />
                  </div>

                  <div className="lg:col-span-5">
                    <DataTable
                      tableId="onchain-hacks-v1"
                      columns={hacksColumns}
                      data={data.hacks}
                      getRowId={(h) => h.protocol + h.date}
                      searchable
                      searchPlaceholder="Поиск инцидента…"
                      toolbarLeft={
                        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                          <AlertTriangle className="size-3.5 text-[var(--color-loss)]" />
                          Лента взломов и инцидентов (DefiLlama Hacks)
                        </span>
                      }
                      onRowClick={(h) =>
                        setInspectedItem({
                          title: h.protocol,
                          subtitle: `DefiLlama Hacks · ${h.date} · ${h.chain}`,
                          metrics: [
                            { label: "Ущерб ($)", value: fmtCompact(h.amount_usd) },
                            { label: "Сеть", value: h.chain || "—" },
                            { label: "Вектор атаки", value: h.classification || "—" },
                            { label: "Дата инцидента", value: h.date || "—" },
                          ],
                          description: `Инцидент безопасности в протоколе ${h.protocol} (сеть ${h.chain}). Классификация: ${h.classification || "эксплойт"}. Оценочный ущерб: ${fmtCompact(h.amount_usd)}.`,
                          externalUrl: h.source_url || undefined,
                          externalLabel: "Отчёт об инциденте ↗",
                        })
                      }
                      rowClassName={(h) => (inspectedItem?.title === h.protocol ? "bg-[var(--bg-toolbar)]" : "")}
                    />
                  </div>
                </div>
              </div>

              <SplitViewInspector
                open={Boolean(inspectedItem)}
                onClose={() => setInspectedItem(null)}
                title={inspectedItem?.title ?? ""}
                subtitle={inspectedItem?.subtitle}
                assetSymbol={inspectedItem?.symbol}
                className="sticky top-0 max-h-[calc(100vh-120px)]"
                footer={
                  inspectedItem?.externalUrl ? (
                    <a
                      href={inspectedItem.externalUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="ht-pressable inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)] hover:text-[var(--color-primary)]"
                    >
                      <span>{inspectedItem.externalLabel ?? "Источник ↗"}</span>
                    </a>
                  ) : null
                }
              >
                {inspectedItem ? (
                  <div className="space-y-3 text-[12px]">
                    <div className="grid grid-cols-2 gap-1.5 font-mono tabular-nums">
                      {inspectedItem.metrics.map((m) => (
                        <div key={m.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                          <div className="font-sans text-[10px] text-[var(--text-secondary)]">{m.label}</div>
                          <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">{m.value}</div>
                        </div>
                      ))}
                    </div>
                    {inspectedItem.description ? (
                      <p className="leading-relaxed text-[var(--text-secondary)]">{inspectedItem.description}</p>
                    ) : null}
                  </div>
                ) : null}
              </SplitViewInspector>
            </div>
          ) : null}

          {/* TAB 4: Dedicated Top-20 DeFi Protocols by TVL (DefiLlama) */}
          {tab === "defi_tvl" ? (
            <div className="flex flex-col gap-3 lg:flex-row">
              <div className="min-w-0 flex-1">
                <DataTable
                  tableId="onchain-top-protocols-v1"
                  columns={protocolsColumns}
                  data={data.top_protocols}
                  getRowId={(p) => p.name}
                  searchable
                  searchPlaceholder="Поиск DeFi-протокола, категории или сети…"
                  enableExport
                  exportFilename="huseynovlar-defi-protocols.csv"
                  enableColumnManager
                  maxHeight={520}
                  toolbarLeft={
                    <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                      Топ-{data.top_protocols.length} DeFi протоколов по TVL (DefiLlama)
                    </span>
                  }
                  onRowClick={(p) =>
                    setInspectedItem({
                      title: p.name,
                      subtitle: `DefiLlama TVL · Сеть: ${p.chain} · ${p.category}`,
                      symbol: p.chain.toUpperCase() === "ETHEREUM" ? "ETHUSD" : p.chain.toUpperCase() === "SOLANA" ? "SOLUSD" : `${p.chain.toUpperCase().slice(0, 4)}USD`,
                      metrics: [
                        { label: "TVL ($)", value: fmtCompact(p.tvl_usd) },
                        { label: "Δ 24ч", value: `${p.change_1d_pct >= 0 ? "+" : ""}${p.change_1d_pct.toFixed(2)}%` },
                        { label: "Δ 7д", value: `${p.change_7d_pct >= 0 ? "+" : ""}${p.change_7d_pct.toFixed(2)}%` },
                        { label: "Сеть", value: p.chain },
                      ],
                      description: `Протокол ${p.name} в категории «${p.category}» (сеть ${p.chain}). Текущий TVL: ${fmtCompact(p.tvl_usd)}.`,
                    })
                  }
                />
              </div>
              <SplitViewInspector
                open={Boolean(inspectedItem)}
                onClose={() => setInspectedItem(null)}
                title={inspectedItem?.title ?? ""}
                subtitle={inspectedItem?.subtitle}
                assetSymbol={inspectedItem?.symbol}
              >
                {inspectedItem ? (
                  <div className="space-y-3 text-[12px]">
                    <div className="grid grid-cols-2 gap-1.5 font-mono tabular-nums">
                      {inspectedItem.metrics.map((m) => (
                        <div key={m.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                          <div className="font-sans text-[10px] text-[var(--text-secondary)]">{m.label}</div>
                          <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">{m.value}</div>
                        </div>
                      ))}
                    </div>
                    {inspectedItem.description ? (
                      <p className="leading-relaxed text-[var(--text-secondary)]">{inspectedItem.description}</p>
                    ) : null}
                  </div>
                ) : null}
              </SplitViewInspector>
            </div>
          ) : null}

          {/* TAB 5: Whale Tracker */}
          {tab === "whales" ? (
            <div className="flex flex-col gap-3 lg:flex-row">
              <div className="min-w-0 flex-1">
                <DataTable
                  tableId="onchain-whales-v1"
                  columns={whalesColumns}
                  data={data.whales}
                  getRowId={(w) => w.id}
                  searchable
                  searchPlaceholder="Поиск актива, сети, биржи или хэша…"
                  enableExport
                  exportFilename="huseynovlar-whale-tracker.csv"
                  maxHeight={480}
                  toolbarLeft={
                    <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                      Киты и крупные ончейн-переводы (Whale Tracker · BTC ≥ $500k / USDT / ETH)
                    </span>
                  }
                  toolbarRight={
                    <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        checked={whaleSoundOn}
                        onChange={(e) => {
                          setWhaleSoundOn(e.target.checked);
                          if (e.target.checked) soundEngine.play("liquidationSpike", true);
                        }}
                      />
                      <Bell className="size-3.5 text-[var(--color-warning)]" />
                      <span>Звук при заводе на биржу</span>
                    </label>
                  }
                  onRowClick={(w) =>
                    setInspectedItem({
                      title: `${w.asset} · ${fmtCompact(w.usd_value)}`,
                      subtitle: `Whale Tracker · ${w.network} · ${w.flow_type}`,
                      symbol: `${w.asset}USD`,
                      metrics: [
                        { label: "Актив", value: w.asset },
                        { label: "Объём ($)", value: fmtCompact(w.usd_value) },
                        { label: "Отправитель", value: w.from_label || "—" },
                        { label: "Получатель", value: w.to_label || "—" },
                      ],
                      description: `Крупный ончейн-перевод ${w.asset} в сети ${w.network} (${w.from_label || "Unknown"} → ${w.to_label || "Unknown"}).`,
                    })
                  }
                />
              </div>
              <SplitViewInspector
                open={Boolean(inspectedItem)}
                onClose={() => setInspectedItem(null)}
                title={inspectedItem?.title ?? ""}
                subtitle={inspectedItem?.subtitle}
                assetSymbol={inspectedItem?.symbol}
              >
                {inspectedItem ? (
                  <div className="space-y-3 text-[12px]">
                    <div className="grid grid-cols-2 gap-1.5 font-mono tabular-nums">
                      {inspectedItem.metrics.map((m) => (
                        <div key={m.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                          <div className="font-sans text-[10px] text-[var(--text-secondary)]">{m.label}</div>
                          <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">{m.value}</div>
                        </div>
                      ))}
                    </div>
                    {inspectedItem.description ? (
                      <p className="leading-relaxed text-[var(--text-secondary)]">{inspectedItem.description}</p>
                    ) : null}
                  </div>
                ) : null}
              </SplitViewInspector>
            </div>
          ) : null}
          {tab === "sentiment" ? (
            <div className="w-full">
              <OnchainSentimentDexPanel period={period} />
            </div>
          ) : null}
          {tab === "stablecoin_liquidity" ? (
            <div className="w-full">
              <StablecoinLiquidityPanel />
            </div>
          ) : null}
        </div>
      ) : null}
    </TerminalPageShell>
  );
}
