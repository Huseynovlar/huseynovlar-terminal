import * as React from "react";

import {
  AssetIcon,
  DataTable,
  type DataTableColumn,
  LivePriceCell,
  SegmentedTabs,
  SparklineSkeleton,
  SplitViewInspector,
  TableSkeleton,
} from "@/components/core";
import { apiRequest } from "@/framework/api-client";

interface EtfHolding {
  ticker: string;
  name: string;
  weight_pct: number;
  sector: string;
}

interface EtfSector {
  sector: string;
  weight_pct: number;
}

export interface EtfCatalogItem {
  symbol: string;
  name: string;
  category: string;
  category_label: string;
  issuer: string;
  expense_ratio_pct: number;
  aum_usd: number;
  aum_billions: number;
  dividend_yield_pct: number;
  ref_price: number;
  top_holdings: EtfHolding[];
  sectors: EtfSector[];
  data_source: string;
}

interface RollingWindowEntry {
  symbol: string;
  price: number;
  change_24h_pct: number;
  sparkline_24h: number[];
}

interface EtfCatalogResp {
  categories: Array<{ id: string; label: string }>;
  total: number;
  items: EtfCatalogItem[];
}

function MiniSparkline({ points, positive }: { points: number[]; positive: boolean }) {
  if (!points || points.length < 2) {
    return <SparklineSkeleton width={64} height={20} />;
  }
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const w = 64;
  const h = 20;
  const coords = points
    .map((v, i) => {
      const x = (i / (points.length - 1)) * w;
      const y = h - 2 - ((v - min) / span) * (h - 4);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="inline-block align-middle">
      <polyline
        fill="none"
        stroke={positive ? "var(--color-profit)" : "var(--color-loss)"}
        strokeWidth="1.4"
        points={coords}
      />
    </svg>
  );
}

export function EtfDirectoryPanel({ search }: { search: string }) {
  const [category, setCategory] = React.useState<string>("all");
  const [categories, setCategories] = React.useState<Array<{ id: string; label: string }>>([
    { id: "all", label: "Все" },
    { id: "us_indices", label: "Индексы США" },
    { id: "sectors", label: "Сектора" },
    { id: "bonds", label: "Облигации" },
    { id: "commodities", label: "Сырьё" },
    { id: "crypto_etf", label: "Крипто-ETF" },
    { id: "dividends", label: "Дивидендные" },
    { id: "international", label: "Международные" },
    { id: "leveraged", label: "Плечевые" },
  ]);
  const [items, setItems] = React.useState<EtfCatalogItem[]>([]);
  const [loading, setLoading] = React.useState<boolean>(true);
  const [rolling, setRolling] = React.useState<Record<string, RollingWindowEntry>>({});
  const [selected, setSelected] = React.useState<EtfCatalogItem | null>(null);

  React.useEffect(() => {
    let active = true;
    setLoading(true);
    const params = new URLSearchParams({ category });
    if (search.trim()) params.set("q", search.trim());
    void apiRequest<EtfCatalogResp>(`/pro-analytics/etf/catalog?${params.toString()}`)
      .then((res) => {
        if (!active || !res) return;
        if (res.categories?.length) setCategories(res.categories);
        setItems(res.items || []);
      })
      .catch(() => {
        if (active) setItems([]);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [category, search]);

  // Load 24h rolling windows (prices, 24h %, sparklines) for visible ETFs
  React.useEffect(() => {
    if (!items.length) return;
    let active = true;
    const syms = items.slice(0, 35).map((i) => i.symbol).join(",");
    void apiRequest<{ items: Record<string, RollingWindowEntry> }>(
      `/markets/rolling-windows?symbols=${encodeURIComponent(syms)}`,
    )
      .then((res) => {
        if (active && res?.items) {
          setRolling((prev) => ({ ...prev, ...res.items }));
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [items]);

  const columns = React.useMemo<DataTableColumn<EtfCatalogItem>[]>(
    () => [
      {
        id: "symbol",
        header: "Тикер",
        sortable: true,
        sortField: "symbol",
        accessor: (row) => row.symbol,
        render: (row) => (
          <div className="flex items-center gap-2">
            <AssetIcon symbol={row.symbol} size={20} />
            <span className="font-mono text-[11.5px] font-semibold text-[var(--text-primary)]">{row.symbol}</span>
          </div>
        ),
      },
      {
        id: "name",
        header: "Название",
        sortable: true,
        sortField: "name",
        accessor: (row) => row.name,
        render: (row) => <span className="truncate text-[11.5px] text-[var(--text-primary)]">{row.name}</span>,
      },
      {
        id: "category",
        header: "Категория",
        sortable: true,
        sortField: "category_label",
        accessor: (row) => row.category_label,
        render: (row) => (
          <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
            {row.category_label}
          </span>
        ),
      },
      {
        id: "issuer",
        header: "Эмитент",
        sortable: true,
        sortField: "issuer",
        accessor: (row) => row.issuer,
        render: (row) => <span className="text-[11px] text-[var(--text-secondary)]">{row.issuer}</span>,
      },
      {
        id: "price",
        header: "Цена",
        align: "right",
        sortable: true,
        sortField: "ref_price",
        accessor: (row) => rolling[row.symbol]?.price ?? row.ref_price,
        render: (row) => {
          const px = rolling[row.symbol]?.price ?? row.ref_price;
          return <LivePriceCell symbol={row.symbol} price={px} prefix="$" />;
        },
      },
      {
        id: "change_24h",
        header: "24ч % / Тренд",
        align: "right",
        sortable: true,
        accessor: (row) => rolling[row.symbol]?.change_24h_pct ?? 0,
        render: (row) => {
          const rw = rolling[row.symbol];
          const chg = rw?.change_24h_pct;
          const hasChg = Number.isFinite(Number(chg));
          const pos = (chg ?? 0) >= 0;
          return (
            <div className="inline-flex items-center justify-end gap-2 font-mono text-[11px] tabular-nums">
              <span className={hasChg ? (pos ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]") : "text-[var(--text-secondary)]"}>
                {hasChg ? `${pos ? "+" : ""}${Number(chg).toFixed(2)}%` : "—"}
              </span>
              <MiniSparkline points={rw?.sparkline_24h || []} positive={pos} />
            </div>
          );
        },
      },
      {
        id: "ter",
        header: "TER %",
        align: "right",
        sortable: true,
        sortField: "expense_ratio_pct",
        accessor: (row) => row.expense_ratio_pct,
        render: (row) => (
          <span className="font-mono text-[11px] text-[var(--text-primary)] tabular-nums">
            {row.expense_ratio_pct.toFixed(2)}%
          </span>
        ),
      },
      {
        id: "aum",
        header: "AUM",
        align: "right",
        sortable: true,
        sortField: "aum_billions",
        accessor: (row) => row.aum_billions,
        render: (row) => (
          <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
            ${row.aum_billions.toFixed(1)}B
          </span>
        ),
      },
      {
        id: "div_yield",
        header: "Див. дох. %",
        align: "right",
        sortable: true,
        sortField: "dividend_yield_pct",
        accessor: (row) => row.dividend_yield_pct,
        render: (row) => (
          <span className="font-mono text-[11px] text-[var(--color-profit)] tabular-nums">
            {row.dividend_yield_pct > 0 ? `${row.dividend_yield_pct.toFixed(2)}%` : "—"}
          </span>
        ),
      },
    ],
    [rolling],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      {/* Secondary 8-Category ETF Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
        <SegmentedTabs
          size="xs"
          value={category}
          onChange={setCategory}
          items={categories.map((c) => ({ id: c.id, label: c.label }))}
        />
        <span className="font-mono text-[10.5px] text-[var(--text-secondary)] tabular-nums">
          Фондов в каталоге: {items.length}
        </span>
      </div>

      {/* Table + Right-Side SplitViewInspector */}
      <div className="flex min-h-0 flex-1 gap-1 overflow-hidden">
        <div className="min-h-0 flex-1 overflow-hidden">
          {loading ? (
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <TableSkeleton rows={12} columns={8} />
            </div>
          ) : (
            <DataTable<EtfCatalogItem>
              tableId="markets-etf-catalog"
              data={items}
              columns={columns}
              getRowId={(r) => r.symbol}
              onRowClick={(r) => setSelected(r)}
              emptyText="ETF по заданному фильтру не найдены"
            />
          )}
        </div>

        <SplitViewInspector
          open={Boolean(selected)}
          onClose={() => setSelected(null)}
          title={selected ? `${selected.symbol} — ${selected.name}` : "Обзор ETF"}
          subtitle={selected ? `${selected.issuer} · ${selected.category_label}` : undefined}
          badge={selected ? `TER ${selected.expense_ratio_pct.toFixed(2)}%` : undefined}
          assetSymbol={selected?.symbol}
          assetButtonLabel="Открыть терминал актива"
          width={390}
        >
          {selected ? (
            <div className="flex flex-col gap-3 p-3 text-[11.5px]">
              {/* KPI Summary */}
              <div className="grid grid-cols-3 gap-1.5 font-mono tabular-nums">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                  <div className="text-[10px] text-[var(--text-secondary)]">AUM</div>
                  <div className="font-semibold text-[var(--text-primary)]">${selected.aum_billions.toFixed(1)}B</div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                  <div className="text-[10px] text-[var(--text-secondary)]">Комиссия (TER)</div>
                  <div className="font-semibold text-[var(--text-primary)]">{selected.expense_ratio_pct.toFixed(2)}%</div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                  <div className="text-[10px] text-[var(--text-secondary)]">Див. дох.</div>
                  <div className="font-semibold text-[var(--color-profit)]">
                    {selected.dividend_yield_pct > 0 ? `${selected.dividend_yield_pct.toFixed(2)}%` : "—"}
                  </div>
                </div>
              </div>

              {/* Sector Breakdown */}
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2.5">
                <div className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
                  Структура по секторам
                </div>
                <div className="flex flex-col gap-1.5">
                  {selected.sectors.map((sec) => (
                    <div key={sec.sector} className="flex flex-col gap-0.5">
                      <div className="flex justify-between text-[11px]">
                        <span className="text-[var(--text-secondary)]">{sec.sector}</span>
                        <span className="font-mono font-semibold text-[var(--text-primary)] tabular-nums">
                          {sec.weight_pct.toFixed(1)}%
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-[2px] bg-[var(--bg-surface)]">
                        <div
                          className="ht-bar-fill h-full bg-[var(--color-primary)]"
                          style={{ width: `${Math.min(100, sec.weight_pct)}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Top-10 Holdings */}
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2.5">
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-[10.5px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
                    Топ-10 позиций (SEC EDGAR N-PORT)
                  </span>
                </div>
                <div className="flex flex-col divide-y divide-[var(--border-subtle)]/50">
                  {selected.top_holdings.map((h) => (
                    <div key={h.ticker} className="flex items-center justify-between py-1 text-[11px]">
                      <div className="min-w-0 pr-2">
                        <span className="font-mono font-semibold text-[var(--text-primary)]">{h.ticker}</span>
                        <span className="ml-1.5 truncate text-[var(--text-secondary)]">{h.name}</span>
                      </div>
                      <span className="shrink-0 font-mono font-semibold text-[var(--text-primary)] tabular-nums">
                        {h.weight_pct.toFixed(2)}%
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ) : null}
        </SplitViewInspector>
      </div>
    </div>
  );
}
