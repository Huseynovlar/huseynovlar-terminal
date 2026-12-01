import { useCallback, useEffect, useMemo, useState } from "react";

import type { EChartsOption } from "echarts";

import { ChartSkeleton, TableSkeleton } from "@/components/core";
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

const HORIZONS = ["30D", "90D", "1Y", "ALL"] as const;

export function OnchainSentimentDexPanel() {
  const [horizon, setHorizon] = useState<(typeof HORIZONS)[number]>("90D");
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
      grid: { left: 36, right: 16, top: 20, bottom: 24 },
      xAxis: { type: "category", data: data.fear_greed.history.map((h) => h.date) },
      yAxis: { type: "value", min: 0, max: 100 },
      series: [
        {
          name: "Fear & Greed",
          type: "line",
          smooth: true,
          showSymbol: false,
          data: data.fear_greed.history.map((h) => h.value),
          itemStyle: { color: "#F59E0B" },
        },
      ],
    };
  }, [data]);

  if (loading && !data) {
    return (
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
        <div className="lg:col-span-5">
          <ChartSkeleton height={220} />
        </div>
        <div className="lg:col-span-7">
          <TableSkeleton rows={5} columns={5} />
        </div>
      </div>
    );
  }
  if (!data) return null;

  const fg = data.fear_greed.value;
  const fgColor = fg <= 25 ? "text-red-500" : fg >= 75 ? "text-emerald-500" : "text-amber-500";

  return (
    <section className="grid grid-cols-1 gap-3 border-t border-border pt-4 lg:grid-cols-12">
      <div className="rounded border border-border bg-card p-3 lg:col-span-5">
        <div className="mb-2 flex items-center justify-between">
          <div>
            <div className="text-xs font-semibold">Крипто-сентимент Fear & Greed (Alternative.me)</div>
            <div className="text-[11px] text-muted-foreground">
              Индекс:{" "}
              <span className={`font-mono text-sm font-bold tabular-nums ${fgColor}`}>{fg}/100</span> ({data.fear_greed.label})
            </div>
          </div>
          <div className="flex gap-1">
            {HORIZONS.map((h) => (
              <button
                key={h}
                type="button"
                onClick={() => setHorizon(h)}
                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                  horizon === h ? "border-primary bg-primary text-primary-foreground" : "border-border text-muted-foreground"
                }`}
              >
                {h}
              </button>
            ))}
          </div>
        </div>
        <EChartBox option={fgOption} height={195} />
      </div>

      <div className="rounded border border-border bg-card p-3 lg:col-span-7">
        <div className="mb-2 flex items-center justify-between">
          <div className="text-xs font-semibold">Радар горячих DEX-пар и ликвидности (DEX Screener)</div>
          <span className="font-mono text-[10px] text-muted-foreground">{data.dex_radar.length} пар · 24ч объём</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[11px]">
            <thead className="border-b border-border text-[10px] uppercase text-muted-foreground">
              <tr>
                <th className="py-1.5">Пара</th>
                <th className="py-1.5">DEX / Сеть</th>
                <th className="py-1.5 text-right">Цена ($)</th>
                <th className="py-1.5 text-right">Объём 24ч</th>
                <th className="py-1.5 text-right">Ликвидность</th>
                <th className="py-1.5 text-right">24ч %</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border font-mono tabular-nums">
              {data.dex_radar.map((p, idx) => (
                <tr key={`${p.pair}-${idx}`} className="hover:bg-muted/30">
                  <td className="py-1.5 font-semibold text-foreground">{p.pair}</td>
                  <td className="py-1.5 font-sans text-muted-foreground">
                    {p.dex} · {p.chain}
                  </td>
                  <td className="py-1.5 text-right">${p.price_usd >= 1 ? p.price_usd.toFixed(2) : p.price_usd.toFixed(4)}</td>
                  <td className="py-1.5 text-right">${(p.volume_24h_usd / 1e6).toFixed(1)}M</td>
                  <td className="py-1.5 text-right">${(p.liquidity_usd / 1e6).toFixed(1)}M</td>
                  <td className={`py-1.5 text-right ${p.change_24h_pct >= 0 ? "text-emerald-500" : "text-red-500"}`}>
                    {p.change_24h_pct >= 0 ? "+" : ""}
                    {p.change_24h_pct.toFixed(2)}%
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
