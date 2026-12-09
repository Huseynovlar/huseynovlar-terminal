import { useEffect, useMemo, useState } from "react";

import { ExternalLink, Scale } from "lucide-react";

import { DataTable, type DataTableColumn, SplitViewInspector } from "@/components/core";
import { apiRequest } from "@/framework/api-client";

interface PolymarketItem {
  id: string;
  question: string;
  category: string;
  yes_prob_pct: number;
  delta_24h_pct: number;
  delta_period_pct?: number;
  volume_usd: number;
  total_volume_usd?: number;
  liquidity_usd?: number;
  description?: string;
  end_date: string;
  url: string;
}

interface PolymarketResponse {
  source: string;
  period?: string;
  period_label?: string;
  updated_at: string;
  items: PolymarketItem[];
}

function fmtUsdCompact(v: number | undefined): string {
  if (!v || !Number.isFinite(v)) return "—";
  if (v >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(0)}K`;
  return `$${v.toFixed(0)}`;
}

export function PolymarketMacroCard({ horizon = "5Y" }: { horizon?: string }) {
  const [data, setData] = useState<PolymarketResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<PolymarketItem | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    apiRequest<PolymarketResponse>(`/pro/polymarket?period=${encodeURIComponent(horizon)}`)
      .then((res) => {
        if (!alive) return;
        setData(res);
        setSelected((prev) => (prev ? (res.items.find((m) => m.id === prev.id) ?? null) : null));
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

  const periodLabel = data?.period_label || horizon;

  const columns = useMemo<DataTableColumn<PolymarketItem>[]>(
    () => [
      {
        id: "question",
        header: "Вопрос / Событие",
        accessor: (m) => m.question,
        sortable: true,
        render: (m) => (
          <span className="line-clamp-1 font-medium text-[var(--text-primary)]" title={m.question}>
            {m.question}
          </span>
        ),
      },
      {
        id: "category",
        header: "Категория",
        accessor: (m) => m.category,
        sortable: true,
        render: (m) => (
          <span className="inline-block rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
            {m.category}
          </span>
        ),
      },
      {
        id: "yes_prob_pct",
        header: "Вероятность YES (%)",
        align: "right",
        mono: true,
        accessor: (m) => m.yes_prob_pct,
        sortable: true,
        render: (m) => {
          const barColor = m.yes_prob_pct >= 55 ? "var(--color-profit)" : "var(--color-primary)";
          return (
            <div className="ml-auto w-[130px] font-mono tabular-nums">
              <div className="flex items-center justify-between text-[10.5px] font-semibold">
                <span style={{ color: barColor }}>{m.yes_prob_pct.toFixed(1)}%</span>
                <span className="text-[9.5px] text-[var(--text-secondary)]">NO {(100 - m.yes_prob_pct).toFixed(1)}%</span>
              </div>
              <div className="mt-1 h-1.5 w-full overflow-hidden rounded-[2px] bg-[var(--bg-workspace)]">
                <div
                  className="ht-bar-fill h-full rounded-[2px]"
                  style={{
                    width: `${Math.min(100, Math.max(2, m.yes_prob_pct))}%`,
                    backgroundColor: barColor,
                  }}
                />
              </div>
            </div>
          );
        },
      },
      {
        id: "delta_period_pct",
        header: `Δ (${horizon})`,
        align: "right",
        mono: true,
        accessor: (m) => m.delta_period_pct ?? m.delta_24h_pct,
        sortable: true,
        render: (m) => {
          const d = m.delta_period_pct ?? m.delta_24h_pct;
          return (
            <span className="font-semibold" style={{ color: d >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
              {d >= 0 ? "+" : ""}
              {d.toFixed(1)}%
            </span>
          );
        },
      },
      {
        id: "volume_usd",
        header: `Объём (${horizon})`,
        align: "right",
        mono: true,
        accessor: (m) => m.volume_usd,
        sortable: true,
        render: (m) => <span className="text-[var(--text-primary)]">{fmtUsdCompact(m.volume_usd)}</span>,
      },
      {
        id: "end_date",
        header: "Экспирация",
        align: "right",
        mono: true,
        accessor: (m) => m.end_date,
        sortable: true,
        render: (m) => <span className="text-[var(--text-secondary)]">{m.end_date}</span>,
      },
    ],
    [horizon],
  );

  return (
    <div className={`grid grid-cols-1 gap-3 ${selected ? "lg:grid-cols-12 items-start" : ""}`}>
      <section
        className={`min-w-0 w-full overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] ${
          selected ? "lg:col-span-8" : ""
        }`}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
          <h3 className="truncate text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
            Вероятности макро-событий (Polymarket CLOB)
          </h3>
          <span className="shrink-0 font-mono text-[10px] tabular-nums text-[var(--text-secondary)]">
            Период: {periodLabel} · {data?.items?.length ? `${data.items.length} рынков` : "CLOB"}
          </span>
        </div>

        <DataTable<PolymarketItem>
          tableId="macro-polymarket-clob"
          columns={columns}
          data={data?.items ?? []}
          getRowId={(m) => m.id}
          loading={loading}
          skeletonRows={6}
          searchable
          searchPlaceholder="Поиск макро-рынка Polymarket..."
          emptyText="Нет доступных рынков предсказаний"
          onRowClick={(m) => setSelected(m)}
          rowClassName={(m) => (selected?.id === m.id ? "bg-[var(--bg-toolbar)]" : "")}
        />
      </section>

      {selected ? (
        <SplitViewInspector
          open={Boolean(selected)}
          onClose={() => setSelected(null)}
          title={selected.question}
          subtitle={`Polymarket CLOB · ${selected.category}`}
          badge={horizon}
          icon={<Scale className="size-4" />}
          className="sticky top-0 max-h-[calc(100vh-120px)] w-full lg:col-span-4 lg:w-full"
          footer={
            <a
              href={selected.url}
              target="_blank"
              rel="noopener noreferrer"
              className="ht-pressable inline-flex items-center gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2.5 py-1 text-[11px] font-semibold text-white hover:opacity-90"
            >
              <span>Открыть на Polymarket</span>
              <ExternalLink className="size-3.5" />
            </a>
          }
        >
          {(() => {
            const delta = selected.delta_period_pct ?? selected.delta_24h_pct;
            const noProb = Math.max(0, 100 - selected.yes_prob_pct);
            return (
              <div className="space-y-3 text-[11.5px]">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                  <div className="mb-1 flex items-center justify-between font-mono text-[12px] font-bold tabular-nums">
                    <span className="text-[var(--color-profit)]">YES {selected.yes_prob_pct.toFixed(1)}%</span>
                    <span className="text-[var(--color-loss)]">NO {noProb.toFixed(1)}%</span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-[2px] bg-[var(--bg-toolbar)]">
                    <div
                      className="ht-bar-fill h-full rounded-[2px] bg-[var(--color-profit)]"
                      style={{ width: `${Math.min(100, Math.max(2, selected.yes_prob_pct))}%` }}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2 font-mono tabular-nums">
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                    <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Динамика ({horizon})</div>
                    <div
                      className="mt-0.5 text-[13px] font-bold"
                      style={{ color: delta >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
                    >
                      {delta >= 0 ? "+" : ""}
                      {delta.toFixed(1)}%
                    </div>
                  </div>
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                    <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Объём ({horizon})</div>
                    <div className="mt-0.5 text-[13px] font-bold text-[var(--text-primary)]">
                      {fmtUsdCompact(selected.volume_usd)}
                    </div>
                  </div>
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                    <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Ликвидность</div>
                    <div className="mt-0.5 text-[12px] font-semibold text-[var(--text-primary)]">
                      {fmtUsdCompact(selected.liquidity_usd)}
                    </div>
                  </div>
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                    <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Всего объём</div>
                    <div className="mt-0.5 text-[12px] font-semibold text-[var(--text-secondary)]">
                      {fmtUsdCompact(selected.total_volume_usd ?? selected.volume_usd)}
                    </div>
                  </div>
                </div>

                <div className="space-y-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 text-[11px]">
                  <div className="flex justify-between gap-2">
                    <span className="text-[var(--text-secondary)]">Категория</span>
                    <span className="font-medium text-[var(--text-primary)]">{selected.category}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-[var(--text-secondary)]">Дата разрешения</span>
                    <span className="font-mono text-[var(--text-primary)] tabular-nums">{selected.end_date}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="text-[var(--text-secondary)]">Горизонт фильтра</span>
                    <span className="font-mono text-[var(--color-primary)]">{periodLabel}</span>
                  </div>
                </div>

                {selected.description ? (
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                    <div className="mb-1 text-[10px] font-semibold uppercase text-[var(--text-secondary)]">
                      Описание рынка
                    </div>
                    <p className="leading-relaxed text-[var(--text-secondary)]">{selected.description}</p>
                  </div>
                ) : null}
              </div>
            );
          })()}
        </SplitViewInspector>
      ) : null}
    </div>
  );
}
