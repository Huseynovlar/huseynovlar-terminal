import { useEffect, useState } from "react";

import { ExternalLink } from "lucide-react";

import { TableSkeleton } from "@/components/core";
import { apiRequest } from "@/framework/api-client";

interface PolymarketItem {
  id: string;
  question: string;
  category: string;
  yes_prob_pct: number;
  delta_24h_pct: number;
  volume_usd: number;
  end_date: string;
  url: string;
}

interface PolymarketResponse {
  source: string;
  updated_at: string;
  items: PolymarketItem[];
}

function fmtUsdCompact(v: number): string {
  if (!v || !Number.isFinite(v)) return "—";
  if (v >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(0)}K`;
  return `$${v.toFixed(0)}`;
}

export function PolymarketMacroCard({ horizon }: { horizon?: string }) {
  const [data, setData] = useState<PolymarketResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    apiRequest<PolymarketResponse>("/pro/polymarket")
      .then((res) => {
        if (alive) setData(res);
      })
      .catch(() => {
        if (alive) setData(null);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [horizon]);

  return (
    <section className="min-w-0 w-full overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)]">
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
        <h3 className="truncate text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
          Вероятности макро-событий (Polymarket CLOB)
        </h3>
        <span className="shrink-0 font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
          {data?.items?.length ? `${data.items.length} рынков` : "CLOB"}
        </span>
      </div>

      {loading && !data ? (
        <div className="p-3">
          <TableSkeleton rows={5} columns={6} />
        </div>
      ) : (
        <div className="w-full overflow-x-auto">
          <table className="w-full min-w-[680px] table-fixed border-collapse text-left text-[11px]">
            <thead>
              <tr className="h-7 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
                <th className="w-[38%] px-3">Вопрос / Событие</th>
                <th className="w-[12%] px-2">Категория</th>
                <th className="w-[20%] px-2">Вероятность YES (%)</th>
                <th className="w-[8%] px-2 text-right">Δ 24ч</th>
                <th className="w-[10%] px-2 text-right">Объём ($)</th>
                <th className="w-[8%] px-2 text-right">Дата</th>
                <th className="w-[4%] px-2 text-right" />
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {!data?.items?.length ? (
                <tr>
                  <td colSpan={7} className="px-3 py-5 text-center text-[11px] text-[var(--text-muted)]">
                    Нет доступных рынков предсказаний
                  </td>
                </tr>
              ) : (
                data.items.map((m) => {
                  const pos = m.delta_24h_pct >= 0;
                  const barColor = m.yes_prob_pct >= 55 ? "var(--bull)" : "var(--accent-blue)";
                  return (
                    <tr key={m.id} className="h-9 transition-colors hover:bg-[var(--bg-elevated)]/60">
                      <td className="truncate px-3 font-medium text-[var(--text-primary)]" title={m.question}>
                        {m.question}
                      </td>
                      <td className="px-2">
                        <span className="inline-block max-w-full truncate rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                          {m.category}
                        </span>
                      </td>
                      <td className="px-2 font-mono tabular-nums">
                        <div className="flex items-center justify-between text-[10.5px] font-semibold">
                          <span style={{ color: barColor }}>{m.yes_prob_pct.toFixed(1)}%</span>
                          <span className="text-[9.5px] text-[var(--text-muted)]">
                            NO {(100 - m.yes_prob_pct).toFixed(1)}%
                          </span>
                        </div>
                        <div className="mt-1 h-1.5 w-full overflow-hidden rounded-[2px] bg-[var(--bg-canvas)]">
                          <div
                            className="h-full rounded-[2px]"
                            style={{
                              width: `${Math.min(100, Math.max(2, m.yes_prob_pct))}%`,
                              backgroundColor: barColor,
                            }}
                          />
                        </div>
                      </td>
                      <td
                        className="px-2 text-right font-mono text-[11px] font-semibold tabular-nums"
                        style={{ color: pos ? "var(--bull)" : "var(--bear)" }}
                      >
                        {pos ? "+" : ""}
                        {m.delta_24h_pct.toFixed(1)}%
                      </td>
                      <td className="px-2 text-right font-mono text-[11px] tabular-nums text-[var(--text-primary)]">
                        {fmtUsdCompact(m.volume_usd)}
                      </td>
                      <td className="px-2 text-right font-mono text-[10.5px] tabular-nums text-[var(--text-muted)]">
                        {m.end_date}
                      </td>
                      <td className="px-2 text-right">
                        <a
                          href={m.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          title="Открыть на Polymarket"
                          className="inline-flex items-center text-[var(--accent-blue)] hover:opacity-80"
                        >
                          <ExternalLink className="size-3" />
                        </a>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
