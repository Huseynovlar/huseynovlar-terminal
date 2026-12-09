import { useEffect, useState } from "react";

import { useNavigate } from "@tanstack/react-router";
import { Layers } from "lucide-react";

import { TableSkeleton } from "@/components/core";
import { apiRequest } from "@/framework/api-client";

interface EtfHoldingRow {
  ticker: string;
  name: string;
  weight: number;
  sector?: string;
  country?: string;
}

interface EtfSectorRow {
  sector: string;
  weight: number;
}

interface EtfHoldingsResponse {
  symbol: string;
  is_etf: boolean;
  name: string;
  source?: string;
  as_of_date?: string | null;
  aum_usd?: number | null;
  expense_ratio_pct?: number | null;
  dividend_yield_pct?: number | null;
  style?: string | null;
  region?: string | null;
  holdings: EtfHoldingRow[];
  sectors: EtfSectorRow[];
}

function formatAum(val?: number | null): string {
  if (!val || !Number.isFinite(val)) return "—";
  if (val >= 1e9) return `$${(val / 1e9).toFixed(1)}B`;
  if (val >= 1e6) return `$${(val / 1e6).toFixed(0)}M`;
  return `$${val.toLocaleString("en-US")}`;
}

export function EtfHoldingsPanel({ symbol }: { symbol: string }) {
  const navigate = useNavigate();
  const [data, setData] = useState<EtfHoldingsResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setLoading(true);
    apiRequest<EtfHoldingsResponse>(`/pro-analytics/etf/${encodeURIComponent(symbol)}/holdings`, {
      signal: controller.signal,
    })
      .then((res) => {
        if (active) setData(res);
      })
      .catch(() => {
        if (active) setData(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [symbol]);

  if (loading) {
    return (
      <div className="p-2">
        <TableSkeleton rows={6} columns={4} />
      </div>
    );
  }

  if (!data || !data.is_etf || data.holdings.length === 0) {
    return (
      <div className="flex items-center gap-2 p-3 text-[11.5px] text-[var(--text-secondary)]">
        <Layers className="size-4 shrink-0" />
        <span>Данные о составе ETF (SEC EDGAR N-PORT) для {symbol} недоступны.</span>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-2 p-2 lg:grid-cols-3">
      {/* Top-15 Holdings Table */}
      <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] lg:col-span-2">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5 text-[10.5px]">
          <span className="font-semibold uppercase tracking-wider text-[var(--text-primary)]">
            Топ-{data.holdings.length} позиций ({data.symbol}) · SEC EDGAR N-PORT
          </span>
          <div className="flex items-center gap-3 font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
            <span>AUM: {formatAum(data.aum_usd)}</span>
            {data.expense_ratio_pct != null ? <span>ER: {data.expense_ratio_pct.toFixed(2)}%</span> : null}
            {data.dividend_yield_pct != null ? (
              <span className="text-[var(--color-profit)]">Yield: {data.dividend_yield_pct.toFixed(2)}%</span>
            ) : null}
            {data.as_of_date ? <span className="text-[var(--text-secondary)]">as of {data.as_of_date}</span> : null}
          </div>
        </div>
        <table className="w-full border-collapse text-[11px] tabular-nums">
          <thead>
            <tr className="h-[var(--active-table-row-height)] border-b border-[var(--border-subtle)] text-[10px] uppercase text-[var(--text-secondary)]">
              <th className="px-2.5 text-left">Тикер</th>
              <th className="px-2 text-left">Эмитент</th>
              <th className="px-2 text-left">Сектор</th>
              <th className="px-2.5 text-right">Вес %</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]">
            {data.holdings.map((h) => (
              <tr
                key={h.ticker}
                onClick={() => void navigate({ to: "/markets/$symbol" as never, params: { symbol: h.ticker } as never })}
                className="h-[var(--active-table-row-height)] cursor-pointer hover:bg-[var(--bg-toolbar)]"
              >
                <td className="px-2.5 font-mono font-semibold text-[var(--color-primary)]">{h.ticker}</td>
                <td className="max-w-[200px] truncate px-2 text-[var(--text-primary)]">{h.name}</td>
                <td className="px-2 text-[var(--text-secondary)]">{h.sector || "—"}</td>
                <td className="px-2.5 text-right font-mono font-semibold text-[var(--text-primary)]">
                  {Number(h.weight || 0).toFixed(2)}%
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Sector Allocation */}
      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
        <div className="mb-2 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
          Распределение по секторам
        </div>
        <div className="space-y-1.5">
          {data.sectors.map((s) => (
            <div key={s.sector} className="space-y-0.5 text-[11px]">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-[var(--text-secondary)]">{s.sector}</span>
                <span className="font-mono font-semibold tabular-nums text-[var(--text-primary)]">
                  {s.weight.toFixed(1)}%
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-[2px] bg-[var(--bg-toolbar)]">
                <div
                  className="ht-bar-fill h-full bg-[var(--color-primary)]"
                  style={{ width: `${Math.min(100, Math.max(2, s.weight))}%` }}
                />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
