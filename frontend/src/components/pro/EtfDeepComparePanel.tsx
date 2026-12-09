import * as React from "react";

import { AssetIcon, DataTable, type DataTableColumn, DropSelect, TableSkeleton } from "@/components/core";
import { apiRequest } from "@/framework/api-client";

interface CompareFund {
  symbol: string;
  name: string;
  category_label: string;
  issuer: string;
  expense_ratio_pct: number;
  aum_billions: number;
  dividend_yield_pct: number;
  ref_price: number;
}

interface CompareResponse {
  symbols: string[];
  funds: CompareFund[];
  pairwise: Array<{
    pair: string;
    symbol_a: string;
    symbol_b: string;
    overlap_pct: number;
    shared_holdings_count: number;
    shared_tickers: string[];
    correlation: number;
  }>;
  correlation_matrix: Record<string, Record<string, number>>;
  holdings_matrix: Array<Record<string, unknown>>;
  summary: {
    lowest_ter_symbol: string;
    lowest_ter_pct: number;
    highest_yield_symbol: string;
    highest_yield_pct: number;
    avg_overlap_pct: number;
  };
}

interface CorrRow {
  symbol: string;
  values: Record<string, number>;
}

export function EtfDeepComparePanel() {
  const [etfList, setEtfList] = React.useState<Array<{ value: string; label: string }>>([]);
  const [sym1, setSym1] = React.useState("SPY");
  const [sym2, setSym2] = React.useState("QQQ");
  const [sym3, setSym3] = React.useState("SCHD");
  const [data, setData] = React.useState<CompareResponse | null>(null);
  const [loading, setLoading] = React.useState(true);

  React.useEffect(() => {
    let active = true;
    void apiRequest<{ items: Array<{ symbol: string; name: string }> }>("/pro-analytics/etf/catalog?category=all")
      .then((res) => {
        if (active && res?.items) {
          setEtfList(res.items.map((i) => ({ value: i.symbol, label: `${i.symbol} — ${i.name}` })));
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  React.useEffect(() => {
    let active = true;
    setLoading(true);
    const chosen = [sym1, sym2, sym3].filter(Boolean).join(",");
    void apiRequest<CompareResponse>(`/pro-analytics/etf/compare?symbols=${encodeURIComponent(chosen)}`)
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
  }, [sym1, sym2, sym3]);

  const corrRows = React.useMemo<CorrRow[]>(() => {
    if (!data) return [];
    return data.symbols.map((rSym) => ({
      symbol: rSym,
      values: data.correlation_matrix[rSym] ?? {},
    }));
  }, [data]);

  const corrColumns = React.useMemo<DataTableColumn<CorrRow>[]>(() => {
    const syms = data?.symbols ?? [];
    return [
      {
        id: "symbol",
        header: "ETF",
        mono: true,
        sortable: true,
        accessor: (r) => r.symbol,
        render: (r) => <span className="font-semibold text-[var(--text-primary)]">{r.symbol}</span>,
      },
      ...syms.map<DataTableColumn<CorrRow>>((cSym) => ({
        id: `corr_${cSym}`,
        header: cSym,
        align: "right",
        mono: true,
        sortable: true,
        accessor: (r) => r.values[cSym] ?? 0,
        render: (r) => {
          const val = r.values[cSym] ?? 0;
          const color =
            r.symbol === cSym
              ? "text-[var(--text-secondary)]"
              : val >= 0.75
                ? "text-[var(--color-loss)]"
                : val <= 0.25
                  ? "text-[var(--color-profit)]"
                  : "text-[var(--text-primary)]";
          return <span className={`font-semibold ${color}`}>{val.toFixed(2)}</span>;
        },
      })),
    ];
  }, [data?.symbols]);

  const holdingsColumns = React.useMemo<DataTableColumn<Record<string, unknown>>[]>(() => {
    const syms = data?.symbols ?? [];
    return [
      {
        id: "ticker",
        header: "Тикер",
        mono: true,
        sortable: true,
        accessor: (row) => String(row.ticker ?? ""),
        render: (row) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={String(row.ticker ?? "")} size={16} />
            <span className="font-semibold text-[var(--text-primary)]">{String(row.ticker ?? "")}</span>
          </div>
        ),
      },
      ...syms.map<DataTableColumn<Record<string, unknown>>>((s) => ({
        id: `w_${s}`,
        header: `${s} %`,
        align: "right",
        mono: true,
        sortable: true,
        accessor: (row) => Number(row[s] || 0),
        render: (row) => {
          const w = Number(row[s] || 0);
          return <span className="text-[var(--text-secondary)]">{w > 0 ? `${w.toFixed(2)}%` : "—"}</span>;
        },
      })),
    ];
  }, [data?.symbols]);

  return (
    <div className="flex flex-col gap-2">
      {/* Selector Row */}
      <div className="flex flex-wrap items-center gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
        <span className="text-[11px] font-semibold text-[var(--text-primary)]">Сравнение 2–3 ETF:</span>
        <div className="w-[210px]">
          <DropSelect value={sym1} onValueChange={setSym1} options={etfList} searchable placeholder="ETF #1" />
        </div>
        <div className="w-[210px]">
          <DropSelect value={sym2} onValueChange={setSym2} options={etfList} searchable placeholder="ETF #2" />
        </div>
        <div className="w-[210px]">
          <DropSelect
            value={sym3}
            onValueChange={setSym3}
            options={[{ value: "", label: "— Не выбран —" }, ...etfList]}
            searchable
            placeholder="ETF #3 (опционально)"
          />
        </div>
      </div>

      {loading || !data ? (
        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <TableSkeleton rows={6} columns={5} />
        </div>
      ) : (
        <>
          {/* Side-by-Side Fund Cards */}
          <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
            {data.funds.map((f) => (
              <div
                key={f.symbol}
                className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-[11.5px]"
              >
                <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
                  <div className="flex items-center gap-2">
                    <AssetIcon symbol={f.symbol} size={22} />
                    <div>
                      <div className="font-mono text-[13px] font-semibold text-[var(--text-primary)]">{f.symbol}</div>
                      <div className="truncate text-[10.5px] text-[var(--text-secondary)]">{f.name}</div>
                    </div>
                  </div>
                  <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                    {f.issuer}
                  </span>
                </div>
                <div className="mt-2 grid grid-cols-3 gap-2 font-mono tabular-nums">
                  <div>
                    <div className="text-[10px] text-[var(--text-secondary)]">TER %</div>
                    <div
                      className={`font-semibold ${
                        f.symbol === data.summary.lowest_ter_symbol ? "text-[var(--color-profit)]" : "text-[var(--text-primary)]"
                      }`}
                    >
                      {f.expense_ratio_pct.toFixed(2)}%
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-[var(--text-secondary)]">AUM</div>
                    <div className="font-semibold text-[var(--text-primary)]">${f.aum_billions.toFixed(1)}B</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-[var(--text-secondary)]">Див. %</div>
                    <div
                      className={`font-semibold ${
                        f.symbol === data.summary.highest_yield_symbol ? "text-[var(--color-profit)]" : "text-[var(--text-primary)]"
                      }`}
                    >
                      {f.dividend_yield_pct > 0 ? `${f.dividend_yield_pct.toFixed(2)}%` : "—"}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* Overlap & Correlation Matrix */}
          <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="mb-2 text-[11px] font-semibold text-[var(--text-primary)]">
                Пересечение бумаг (Holdings Overlap %)
              </div>
              <div className="flex flex-col gap-1.5 text-[11.5px]">
                {data.pairwise.map((pw) => (
                  <div
                    key={pw.pair}
                    className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5"
                  >
                    <div>
                      <span className="font-mono font-semibold text-[var(--text-primary)]">{pw.pair}</span>
                      <span className="ml-2 text-[10.5px] text-[var(--text-secondary)]">
                        общих бумаг: {pw.shared_holdings_count}
                      </span>
                    </div>
                    <span className="font-mono font-semibold text-[var(--color-primary)] tabular-nums">
                      {pw.overlap_pct.toFixed(2)}%
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="mb-2 text-[11px] font-semibold text-[var(--text-primary)]">Матрица корреляций</div>
              <DataTable<CorrRow>
                tableId="etf-compare-correlation"
                columns={corrColumns}
                data={corrRows}
                getRowId={(r) => r.symbol}
                emptyText="Нет данных корреляции"
              />
            </div>
          </div>

          {/* Holdings Comparison Table (Unified DataTable) */}
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
              Веса топ-бумаг по сравниваемым ETF (%)
            </div>
            <DataTable<Record<string, unknown>>
              tableId="etf-compare-holdings"
              columns={holdingsColumns}
              data={data.holdings_matrix}
              getRowId={(row) => String(row.ticker ?? "")}
              searchable
              searchPlaceholder="Поиск тикера в составе ETF..."
              enableExport
              exportFilename="etf_compare_holdings"
              emptyText="Нет общих бумаг"
            />
          </div>
        </>
      )}
    </div>
  );
}
