import { useCallback, useEffect, useMemo, useState } from "react";

import { useNavigate } from "@tanstack/react-router";
import { Activity, ArrowUpRight, Flame, TrendingDown, TrendingUp, Zap } from "lucide-react";

import { DataTable, type DataTableColumn, type DataTableSortState, KpiGridSkeleton } from "@/components/core";
import { apiRequest } from "@/framework/api-client";
import { AssetLogo } from "@/framework/components/AssetLogo";
import { canonicalMarketSymbol } from "@/framework/open-market-ws";
import { useMarketListStream } from "@/framework/use-market-list-stream";
import { useQuantStream } from "@/framework/use-quant-stream";
import { formatCurrency } from "@/lib/format-currency";

interface ScannerRow {
  symbol: string;
  exchange_symbol: string;
  price: number;
  change_window_pct: number;
  change_24h_pct: number;
  quote_volume_24h: number;
  rvol: number;
  atr_expansion: number;
  funding_rate_pct: number;
  anomalies: string[];
  anomaly_score: number;
}

interface ScannerResponse {
  window: string;
  status: string;
  updated_at: string;
  summary: {
    total_scanned: number;
    rvol_spikes: number;
    extreme_funding: number;
    atr_expansions: number;
    top_movers: number;
  };
  items: ScannerRow[];
}

type WindowOpt = "5m" | "15m" | "1h" | "24h";
type FilterOpt = "all" | "rvol" | "atr" | "funding" | "movers" | "gainers" | "losers";

const ANOMALY_LABELS: Record<string, string> = {
  RVOL_SPIKE: "RVOL ≥ 2.5x",
  ATR_EXPANSION: "ATR > 2x",
  EXTREME_FUNDING: "Funding",
  TOP_MOVER: "Топ > 3%",
};

function fmtPriceUsd(v: number): string {
  if (!v || !Number.isFinite(v)) return "—";
  if (v >= 1000) return formatCurrency(v, { decimals: 2 });
  if (v >= 1) return formatCurrency(v, { decimals: 3 });
  return `$${v.toFixed(6)}`;
}

function fmtVolUsd(v: number): string {
  if (!v || !Number.isFinite(v)) return "—";
  return formatCurrency(v, { compact: true });
}

function readUrlParam(key: string, fallback: string): string {
  if (typeof window === "undefined") return fallback;
  return new URLSearchParams(window.location.search).get(key) || fallback;
}

const SCANNER_SORT_FIELDS = new Set([
  "symbol",
  "price",
  "change_window_pct",
  "change_24h_pct",
  "rvol",
  "atr_expansion",
  "funding_rate_pct",
  "quote_volume_24h",
  "anomaly_score",
]);

function normalizeScannerSort(raw: string): string {
  if (raw === "change") return "change_24h_pct";
  return SCANNER_SORT_FIELDS.has(raw) ? raw : "anomaly_score";
}

export function MarketScannerPanel({ compact = false }: { compact?: boolean }) {
  const navigate = useNavigate();
  const [windowOpt, setWindowOpt] = useState<WindowOpt>(() => {
    const raw = readUrlParam("window", "15m");
    return (["5m", "15m", "1h", "24h"].includes(raw) ? raw : "15m") as WindowOpt;
  });
  const [filterOpt, setFilterOpt] = useState<FilterOpt>(() => {
    const raw = readUrlParam("filter", "all");
    return (["all", "rvol", "atr", "funding", "movers", "gainers", "losers"].includes(raw) ? raw : "all") as FilterOpt;
  });
  const [sortState, setSortState] = useState<DataTableSortState>(() => ({
    field: normalizeScannerSort(readUrlParam("sort", "anomaly_score")),
    dir: readUrlParam("dir", "desc") === "asc" ? "asc" : "desc",
  }));

  const [data, setData] = useState<ScannerResponse | null>(null);
  const [loading, setLoading] = useState(true);

  const syncUrl = useCallback((nextWin: WindowOpt, nextFilter: FilterOpt, nextSort: DataTableSortState) => {
    if (typeof window === "undefined") return;
    const u = new URL(window.location.href);
    u.searchParams.set("window", nextWin);
    u.searchParams.set("filter", nextFilter);
    u.searchParams.set("sort", nextSort.field);
    u.searchParams.set("dir", nextSort.dir);
    window.history.replaceState(null, "", u.toString());
  }, []);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const qs = new URLSearchParams({
          window: windowOpt,
          filter: filterOpt,
          sort: sortState.field,
          dir: sortState.dir,
        });
        const res = await apiRequest<ScannerResponse>(`/pro/scanner?${qs.toString()}`);
        setData(res);
      } catch {
        if (!silent) setData(null);
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [windowOpt, filterOpt, sortState.field, sortState.dir],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  // Real-time stream: /ws/quant for anomaly refresh + /ws/market for live prices
  useQuantStream(
    useCallback(
      (evt) => {
        if (evt.type === "rvol_alert" || evt.type === "quant_signal") {
          void load(true);
        }
      },
      [load],
    ),
  );

  const visibleSymbols = useMemo(() => (data?.items ?? []).map((x) => x.symbol), [data?.items]);
  const liveQuotes = useMarketListStream(visibleSymbols);

  const rows = useMemo(() => {
    return (data?.items ?? []).map((row) => {
      const q = liveQuotes[canonicalMarketSymbol(row.symbol)];
      if (!q?.price) return row;
      return {
        ...row,
        price: q.price,
        change_24h_pct:
          typeof q.changePct === "number" && Number.isFinite(q.changePct)
            ? q.changePct
            : row.change_24h_pct,
      };
    });
  }, [data?.items, liveQuotes]);

  const openTicker = useCallback(
    (sym: string) => {
      void navigate({
        to: "/dashboard/tickers/$symbol" as never,
        params: { symbol: sym } as never,
      });
    },
    [navigate],
  );

  const columns = useMemo<DataTableColumn<ScannerRow>[]>(() => {
    const cols: DataTableColumn<ScannerRow>[] = [
      {
        id: "symbol",
        header: "Тикер",
        label: "Тикер",
        sortable: true,
        sortField: "symbol",
        render: (row) => (
          <div className="flex items-center gap-1.5 font-sans">
            <AssetLogo symbol={row.symbol} size={16} />
            <span className="font-semibold text-[var(--text-primary)]">{row.symbol}</span>
            <span className="font-mono text-[10px] text-[var(--text-secondary)]">{row.exchange_symbol}</span>
          </div>
        ),
        exportValue: (row) => row.symbol,
      },
      {
        id: "price",
        header: "Цена ($)",
        label: "Цена ($)",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "price",
        render: (row) => (
          <span className="font-mono tabular-nums text-[var(--text-primary)]">{fmtPriceUsd(row.price)}</span>
        ),
        exportValue: (row) => row.price,
      },
      {
        id: "change_window_pct",
        header: `Δ (${windowOpt.toUpperCase()})`,
        label: `Δ (${windowOpt.toUpperCase()})`,
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "change_window_pct",
        render: (row) => {
          const pos = row.change_window_pct >= 0;
          return (
            <span
              className="inline-flex items-center justify-end gap-0.5 font-mono font-semibold tabular-nums"
              style={{ color: pos ? "var(--color-profit)" : "var(--color-loss)" }}
            >
              {pos ? <TrendingUp className="size-3" /> : <TrendingDown className="size-3" />}
              {pos ? "+" : ""}
              {row.change_window_pct.toFixed(2)}%
            </span>
          );
        },
        exportValue: (row) => row.change_window_pct,
      },
    ];

    if (!compact) {
      cols.push({
        id: "change_24h_pct",
        header: "Δ 24ч",
        label: "Δ 24ч",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "change_24h_pct",
        render: (row) => {
          const pos = row.change_24h_pct >= 0;
          return (
            <span className="font-mono tabular-nums" style={{ color: pos ? "var(--color-profit)" : "var(--color-loss)" }}>
              {pos ? "+" : ""}
              {row.change_24h_pct.toFixed(2)}%
            </span>
          );
        },
        exportValue: (row) => row.change_24h_pct,
      });
    }

    cols.push(
      {
        id: "rvol",
        header: "RVOL (20p)",
        label: "RVOL (20p)",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "rvol",
        render: (row) => (
          <span
            className="font-mono font-semibold tabular-nums"
            style={{ color: row.rvol >= 2.5 ? "var(--color-warning)" : "var(--text-secondary)" }}
          >
            {row.rvol.toFixed(2)}x
          </span>
        ),
        exportValue: (row) => row.rvol,
      },
      {
        id: "atr_expansion",
        header: "ATR Exp",
        label: "ATR Exp",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "atr_expansion",
        render: (row) => (
          <span
            className="font-mono font-semibold tabular-nums"
            style={{ color: row.atr_expansion > 2.0 ? "var(--color-primary)" : "var(--text-secondary)" }}
          >
            {row.atr_expansion.toFixed(2)}x
          </span>
        ),
        exportValue: (row) => row.atr_expansion,
      },
      {
        id: "funding_rate_pct",
        header: "Funding 8h",
        label: "Funding 8h",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "funding_rate_pct",
        render: (row) => {
          const hot = Math.abs(row.funding_rate_pct) >= 0.05;
          return (
            <span
              className="font-mono tabular-nums"
              style={{
                color: hot ? (row.funding_rate_pct > 0 ? "var(--color-loss)" : "var(--color-profit)") : "var(--text-secondary)",
              }}
            >
              {row.funding_rate_pct >= 0 ? "+" : ""}
              {row.funding_rate_pct.toFixed(4)}%
            </span>
          );
        },
        exportValue: (row) => row.funding_rate_pct,
      },
    );

    if (!compact) {
      cols.push({
        id: "quote_volume_24h",
        header: "Объём 24ч ($)",
        label: "Объём 24ч ($)",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "quote_volume_24h",
        render: (row) => (
          <span className="font-mono tabular-nums text-[var(--text-secondary)]">{fmtVolUsd(row.quote_volume_24h)}</span>
        ),
        exportValue: (row) => row.quote_volume_24h,
      });
    }

    cols.push(
      {
        id: "anomalies",
        header: "Сигналы",
        label: "Сигналы",
        render: (row) => (
          <div className="flex flex-wrap gap-1">
            {row.anomalies.length === 0 ? (
              <span className="text-[10px] text-[var(--text-secondary)]">—</span>
            ) : (
              row.anomalies.map((tag) => (
                <span
                  key={tag}
                  className={`rounded-[2px] border px-1.5 py-0.5 font-mono text-[9px] font-semibold ${
                    tag === "RVOL_SPIKE"
                      ? "border-[var(--color-warning)]/40 bg-[var(--color-warning)]/15 text-[var(--color-warning)]"
                      : tag === "ATR_EXPANSION"
                        ? "border-[var(--color-primary)]/40 bg-[var(--color-primary)]/15 text-[var(--color-primary)]"
                        : tag === "TOP_MOVER"
                          ? "border-[var(--color-profit)]/40 bg-[var(--color-profit)]/15 text-[var(--color-profit)]"
                          : "border-[var(--color-loss)]/40 bg-[var(--color-loss)]/15 text-[var(--color-loss)]"
                  }`}
                >
                  {ANOMALY_LABELS[tag] ?? tag}
                </span>
              ))
            )}
          </div>
        ),
        exportValue: (row) => row.anomalies.join(", "),
      },
      {
        id: "open",
        header: "Терминал",
        label: "Терминал",
        align: "right",
        render: () => (
          <span className="inline-flex items-center gap-0.5 font-sans text-[11px] font-medium text-[var(--color-primary)]">
            Открыть
            <ArrowUpRight className="size-3" />
          </span>
        ),
      },
    );

    return cols;
  }, [compact, windowOpt]);

  return (
    <div className="space-y-2.5">
      {/* 5-Counter Institutional KPI Strip */}
      {loading && !data ? (
        <KpiGridSkeleton count={5} />
      ) : (
        <div className="grid grid-cols-2 gap-1 sm:grid-cols-3 lg:grid-cols-5">
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
            <div className="text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
              Просканировано ({windowOpt.toUpperCase()})
            </div>
            <div className="mt-1 font-mono text-[18px] font-bold tabular-nums text-[var(--text-primary)]">
              {data?.summary.total_scanned ?? 0}
            </div>
          </div>

          <button
            type="button"
            onClick={() => {
              setFilterOpt("rvol");
              syncUrl(windowOpt, "rvol", sortState);
            }}
            className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-left transition-colors hover:border-[var(--color-warning)]"
          >
            <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
              <Flame className="size-3 text-[var(--color-warning)]" />
              Аномалии RVOL ≥ 2.5x
            </div>
            <div className="mt-1 font-mono text-[18px] font-bold tabular-nums text-[var(--color-warning)]">
              {data?.summary.rvol_spikes ?? 0}
            </div>
          </button>

          <button
            type="button"
            onClick={() => {
              setFilterOpt("funding");
              syncUrl(windowOpt, "funding", sortState);
            }}
            className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-left transition-colors hover:border-[var(--color-loss)]"
          >
            <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
              <Zap className="size-3 text-[var(--color-loss)]" />
              Экстремальный Funding (|FR| ≥ 0.05%)
            </div>
            <div className="mt-1 font-mono text-[18px] font-bold tabular-nums text-[var(--color-loss)]">
              {data?.summary.extreme_funding ?? 0}
            </div>
          </button>

          <button
            type="button"
            onClick={() => {
              setFilterOpt("atr");
              syncUrl(windowOpt, "atr", sortState);
            }}
            className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-left transition-colors hover:border-[var(--color-primary)]"
          >
            <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
              <Activity className="size-3 text-[var(--color-primary)]" />
              Спайки волатильности (ATR &gt; 2x)
            </div>
            <div className="mt-1 font-mono text-[18px] font-bold tabular-nums text-[var(--color-primary)]">
              {data?.summary.atr_expansions ?? 0}
            </div>
          </button>

          <button
            type="button"
            onClick={() => {
              setFilterOpt("movers");
              syncUrl(windowOpt, "movers", sortState);
            }}
            className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-left transition-colors hover:border-[var(--color-profit)]"
          >
            <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
              <TrendingUp className="size-3 text-[var(--color-profit)]" />
              Топ-движения (&gt; 3%)
            </div>
            <div className="mt-1 font-mono text-[18px] font-bold tabular-nums text-[var(--color-profit)]">
              {data?.summary.top_movers ?? 0}
            </div>
          </button>
        </div>
      )}

      {/* Unified <DataTable /> with server-side sorting, Column Manager, and zero manual Refresh button */}
      <DataTable<ScannerRow>
        tableId="markets-anomaly-scanner"
        data={rows}
        columns={columns}
        getRowId={(row) => row.exchange_symbol}
        loading={loading}
        skeletonRows={10}
        emptyText="По выбранному фильтру аномалий не найдено"
        serverSort
        sort={sortState}
        onSortChange={(next) => {
          setSortState(next);
          syncUrl(windowOpt, filterOpt, next);
        }}
        enableExport
        exportFilename="anomaly_scanner"
        onRowClick={(row) => openTicker(row.symbol)}
        toolbarLeft={
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                { id: "all", label: "Все аномалии" },
                { id: "rvol", label: "RVOL ≥ 2.5x" },
                { id: "atr", label: "ATR > 2x" },
                { id: "funding", label: "Funding" },
                { id: "movers", label: "Топ > 3%" },
                { id: "gainers", label: "Лидеры роста" },
                { id: "losers", label: "Лидеры падения" },
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => {
                  setFilterOpt(f.id);
                  syncUrl(windowOpt, f.id, sortState);
                }}
                className={`rounded-[4px] border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                  filterOpt === f.id
                    ? "border-[var(--color-primary)] bg-[var(--color-primary)]/15 text-[var(--text-primary)]"
                    : "border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        }
        toolbarRight={
          <div className="flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 font-mono">
            {(["5m", "15m", "1h", "24h"] as const).map((w) => (
              <button
                key={w}
                type="button"
                onClick={() => {
                  setWindowOpt(w);
                  syncUrl(w, filterOpt, sortState);
                }}
                className={`rounded-[2px] px-2 py-0.5 text-[10.5px] font-semibold uppercase ${
                  windowOpt === w
                    ? "bg-[var(--color-primary)] text-white"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {w}
              </button>
            ))}
          </div>
        }
      />
    </div>
  );
}
