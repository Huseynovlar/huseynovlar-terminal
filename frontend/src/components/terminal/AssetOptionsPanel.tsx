import * as React from "react";

import { useNavigate } from "@tanstack/react-router";
import { ArrowUpRight } from "lucide-react";

import { TableSkeleton } from "@/components/core";
import { apiRequest } from "@/framework/api-client";

interface CompactOptionContract {
  contract_symbol: string;
  strike: number;
  bid: number;
  ask: number;
  mark: number;
  iv: number;
  delta: number;
  open_interest: number;
}

interface CompactChainResp {
  symbol: string;
  spot: number;
  provider: string;
  data_status: string;
  selected_expiry: string;
  field_freshness: Record<string, string>;
  analytics: {
    max_pain_strike: number | null;
    pcr_oi: number;
    net_gex_total: number;
  };
  rows: Array<{
    strike: number;
    call: CompactOptionContract | null;
    put: CompactOptionContract | null;
  }>;
}

export function AssetOptionsPanel({ symbol }: { symbol: string }) {
  const navigate = useNavigate();
  const [data, setData] = React.useState<CompactChainResp | null>(null);
  const [loading, setLoading] = React.useState(true);

  React.useEffect(() => {
    let active = true;
    setLoading(true);
    void apiRequest<CompactChainResp>(`/options/chain/${encodeURIComponent(symbol)}?range=atm10`)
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
    };
  }, [symbol]);

  if (loading) {
    return (
      <div className="p-2">
        <TableSkeleton rows={5} columns={7} />
      </div>
    );
  }

  if (!data || !data.rows?.length) {
    return (
      <div className="flex items-center justify-between p-3 text-[11.5px] text-[var(--text-muted)]">
        <span>Опционная цепочка для {symbol} недоступна.</span>
        <button
          type="button"
          onClick={() => void navigate({ to: "/options", search: { symbol } as never })}
          className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--accent-blue)]"
        >
          Открыть /options <ArrowUpRight className="size-3.5" />
        </button>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-1.5 p-2 text-[11px]">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5">
        <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums">
          <span className="font-semibold text-[var(--text-primary)]">
            {data.symbol} · Экспирация {data.selected_expiry}
          </span>
          <span className="text-[var(--text-secondary)]">
            Max Pain: <strong className="text-[var(--accent-amber)]">${data.analytics.max_pain_strike ?? "—"}</strong>
          </span>
          <span className="text-[var(--text-secondary)]">
            PCR (OI): <strong>{data.analytics.pcr_oi.toFixed(2)}</strong>
          </span>
          <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-1.5 py-0.5 text-[9.5px] text-[var(--text-muted)]">
            {data.provider} · {data.field_freshness?.quotes || data.data_status}
          </span>
        </div>
        <button
          type="button"
          onClick={() => void navigate({ to: "/options", search: { symbol: data.symbol } as never })}
          className="ht-pressable inline-flex items-center gap-1 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--bg-panel)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent-blue)]"
        >
          Полный модуль Опционов <ArrowUpRight className="size-3.5" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto rounded-[4px] border border-[var(--border-subtle)]">
        <table className="w-full border-collapse font-mono text-[10.5px] tabular-nums">
          <thead className="sticky top-0 bg-[var(--bg-elevated)] text-[9.5px] uppercase text-[var(--text-muted)]">
            <tr className="border-b border-[var(--border-subtle)]">
              <th className="px-2 py-1 text-right">Call OI</th>
              <th className="px-2 py-1 text-right">Call Δ</th>
              <th className="px-2 py-1 text-right">Call IV</th>
              <th className="border-r border-[var(--border-subtle)] px-2 py-1 text-right">Call Mark</th>
              <th className="border-r border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1 text-center">Strike</th>
              <th className="px-2 py-1 text-right">Put Mark</th>
              <th className="px-2 py-1 text-right">Put IV</th>
              <th className="px-2 py-1 text-right">Put Δ</th>
              <th className="px-2 py-1 text-right">Put OI</th>
            </tr>
          </thead>
          <tbody>
            {data.rows.slice(0, 11).map((r) => (
              <tr key={r.strike} className="h-[26px] border-b border-[var(--border-subtle)]/50">
                <td className="px-2 text-right text-[var(--text-muted)]">{r.call ? r.call.open_interest.toFixed(0) : "—"}</td>
                <td className="px-2 text-right text-[var(--bull)]">{r.call ? r.call.delta.toFixed(2) : "—"}</td>
                <td className="px-2 text-right">{r.call ? `${r.call.iv.toFixed(1)}%` : "—"}</td>
                <td className="border-r border-[var(--border-subtle)] px-2 text-right font-semibold">
                  {r.call ? `$${r.call.mark.toFixed(2)}` : "—"}
                </td>
                <td className="border-r border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-center font-semibold">
                  {r.strike}
                </td>
                <td className="px-2 text-right font-semibold">{r.put ? `$${r.put.mark.toFixed(2)}` : "—"}</td>
                <td className="px-2 text-right">{r.put ? `${r.put.iv.toFixed(1)}%` : "—"}</td>
                <td className="px-2 text-right text-[var(--bear)]">{r.put ? r.put.delta.toFixed(2) : "—"}</td>
                <td className="px-2 text-right text-[var(--text-muted)]">{r.put ? r.put.open_interest.toFixed(0) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
