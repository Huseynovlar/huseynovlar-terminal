import { useCallback, useEffect, useMemo, useState } from "react";

import { useNavigate } from "@tanstack/react-router";
import type { EChartsOption } from "echarts";

import { AssetIcon, ChartSkeleton, DataTable, type DataTableColumn, TableSkeleton } from "@/components/core";
import { EChartBox } from "@/components/pro/EChartBox";
import { apiRequest } from "@/framework/api-client";

interface SentimentDexResponse {
  source: string;
  horizon: string;
  fear_greed: {
    value: number;
    label: string;
    history: Array<{ date: string; value: number }>;
  };
  dex_radar: Array<{
    pair: string;
    dex: string;
    chain: string;
    price_usd: number;
    volume_24h_usd: number;
    liquidity_usd: number;
    change_24h_pct: number;
  }>;
}

function mapPeriodToHorizon(period?: string): "30D" | "90D" | "1Y" | "ALL" {
  const p = (period ?? "90D").toUpperCase();
  if (p === "7D" || p === "30D") return "30D";
  if (p === "1Y" || p === "365D") return "1Y";
  if (p === "ALL" || p === "MAX") return "ALL";
  return "90D";
}

function extractBaseSymbol(pair: string): string {
  const clean = (pair || "BTC").split(/[/_-]/)[0]?.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return clean || "BTC";
}

export function OnchainSentimentDexPanel({ period = "90D" }: { period?: string }) {
  const navigate = useNavigate();
  const horizon = mapPeriodToHorizon(period);
  const [data, setData] = useState<SentimentDexResponse | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<SentimentDexResponse>(`/institutional/onchain/sentiment-dex?horizon=${horizon}`);
      setData(res);
    } catch {
      // graceful fallback
    } finally {
      setLoading(false);
    }
  }, [horizon]);

  useEffect(() => {
    void load();
  }, [load]);

  const fgOption = useMemo<EChartsOption>(() => {
    if (!data) return {};
    return {
      tooltip: { trigger: "axis" },
      grid: { left: 32, right: 12, top: 14, bottom: 20, containLabel: true },
      xAxis: { type: "category", data: data.fear_greed.history.map((h) => h.date) },
      yAxis: { type: "value", min: 0, max: 100 },
      series: [
        {
          name: "Fear & Greed",
          type: "line",
          smooth: true,
          showSymbol: false,
          areaStyle: { opacity: 0.14, color: "#F59E0B" },
          data: data.fear_greed.history.map((h) => h.value),
          lineStyle: { color: "#F59E0B", width: 2 },
          itemStyle: { color: "#F59E0B" },
        },
      ],
    };
  }, [data]);

  type DexRow = SentimentDexResponse["dex_radar"][number];
  const dexColumns: DataTableColumn<DexRow>[] = useMemo(
    () => [
      {
        id: "pair",
        header: "Пара",
        sortable: true,
        accessor: (p) => p.pair,
        render: (p) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={extractBaseSymbol(p.pair)} size="xs" />
            <span className="font-mono font-semibold text-[var(--text-primary)]">{p.pair}</span>
          </div>
        ),
      },
      {
        id: "dex",
        header: "DEX / Сеть",
        sortable: true,
        accessor: (p) => `${p.dex} ${p.chain}`,
        render: (p) => (
          <span className="text-[11px] text-[var(--text-secondary)]">
            {p.dex} · {p.chain}
          </span>
        ),
      },
      {
        id: "price_usd",
        header: "Цена ($)",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (p) => p.price_usd,
        render: (p) => (
          <span className="font-mono tabular-nums">
            ${p.price_usd >= 1 ? p.price_usd.toFixed(2) : p.price_usd.toFixed(4)}
          </span>
        ),
      },
      {
        id: "volume_24h_usd",
        header: "Объём 24ч",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (p) => p.volume_24h_usd,
        render: (p) => <span className="font-mono tabular-nums">${(p.volume_24h_usd / 1e6).toFixed(1)}M</span>,
      },
      {
        id: "liquidity_usd",
        header: "Ликвидность",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (p) => p.liquidity_usd,
        render: (p) => <span className="font-mono tabular-nums">${(p.liquidity_usd / 1e6).toFixed(1)}M</span>,
      },
      {
        id: "change_24h_pct",
        header: "24ч %",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (p) => p.change_24h_pct,
        render: (p) => (
          <span className={`font-mono font-semibold tabular-nums ${p.change_24h_pct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
            {p.change_24h_pct >= 0 ? "+" : ""}
            {p.change_24h_pct.toFixed(2)}%
          </span>
        ),
      },
    ],
    [],
  );

  if (loading && !data) {
    return (
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
        <div className="lg:col-span-5">
          <ChartSkeleton height={280} />
        </div>
        <div className="lg:col-span-7">
          <TableSkeleton rows={5} columns={6} />
        </div>
      </div>
    );
  }
  if (!data) return null;

  const fg = data.fear_greed.value;
  const fgColor = fg <= 25 ? "text-[var(--color-loss)]" : fg >= 75 ? "text-[var(--color-profit)]" : "text-[var(--color-warning)]";

  return (
    <section className="grid grid-cols-1 items-stretch gap-3 border-t border-[var(--border-subtle)] pt-3 lg:grid-cols-12">
      <div className="flex h-full flex-col rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-5">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div>
            <div className="text-[12px] font-semibold text-[var(--text-primary)]">
              Крипто-сентимент Fear & Greed (Alternative.me)
            </div>
            <div className="text-[11px] text-[var(--text-secondary)]">
              Индекс:{" "}
              <span className={`font-mono text-[13px] font-bold tabular-nums ${fgColor}`}>{fg}/100</span> ({data.fear_greed.label})
            </div>
          </div>
          <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
            {horizon}
          </span>
        </div>
        <div className="min-h-[260px] flex-1">
          <EChartBox option={fgOption} height="100%" />
        </div>
      </div>

      <div className="lg:col-span-7">
        <DataTable
          tableId="onchain-dex-screener-v1"
          columns={dexColumns}
          data={data.dex_radar}
          getRowId={(p, idx) => `${p.pair}-${p.dex}-${idx}`}
          searchable
          searchPlaceholder="Поиск DEX-пары или сети…"
          maxHeight={340}
          toolbarLeft={
            <div className="flex items-center gap-2">
              <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                Радар горячих DEX-пар и ликвидности (DEX Screener)
              </span>
              <span className="font-mono text-[10px] text-[var(--text-secondary)]">{data.dex_radar.length} пар · 24ч</span>
            </div>
          }
          onRowClick={(p) => void navigate({ to: "/markets/$symbol", params: { symbol: extractBaseSymbol(p.pair) } })}
        />
      </div>
    </section>
  );
}
