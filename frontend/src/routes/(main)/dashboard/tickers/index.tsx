import { useCallback, useEffect, useMemo, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Plus, Search, Star, X } from "lucide-react";

import {
  AssetIcon,
  DataTable,
  type DataTableColumn,
  LivePriceCell,
  SegmentedTabs,
  SparklineSkeleton,
} from "@/components/core";
import { EtfDirectoryPanel } from "@/components/pro/EtfDirectoryPanel";
import { MarketScannerPanel } from "@/components/pro/MarketScannerPanel";
import { formatDynamicVolume } from "@/components/terminal/MicrostructurePanel";
import { PagerBar } from "@/components/ui/pager-bar";
import { SearchSelect } from "@/components/ui/search-select";
import { notify } from "@/components/ui/toast";
import { apiRequest, apiRequestPaged } from "@/framework/api-client";
import { useI18n } from "@/framework/i18n";
import { canonicalMarketSymbol } from "@/framework/open-market-ws";
import { TerminalPageShell } from "@/framework/templates";
import { useMarketListStream } from "@/framework/use-market-list-stream";
import { usePersistedRouteFilters } from "@/hooks/usePersistedRouteFilters";
import { localizeMarketStatus } from "@/lib/status-labels";

export const Route = createFileRoute("/(main)/dashboard/tickers/")({
  component: MarketTickersPage,
});

export interface MarketTickerItem {
  id?: number;
  symbol: string;
  name: string;
  asset_class: string;
  exchange: string;
  source: string;
  logo_url: string;
  broker_symbols?: string[];
  news_keywords?: string[];
  price?: number | null;
  change_pct_24h?: number | null;
  high_24h?: number | null;
  low_24h?: number | null;
  volume_24h?: number | null;
  spread_bps?: number | null;
  ws_source?: string | null;
  market_session?: "ONLINE" | "PRE_MARKET" | "AFTER_HOURS" | "OFFLINE" | string;
}

const CLASSES = [
  { id: "all", label: "Все" },
  { id: "crypto", label: "Крипто" },
  { id: "forex", label: "Форекс" },
  { id: "metals", label: "Металлы" },
  { id: "indices", label: "Индексы" },
  { id: "equities", label: "Акции США" },
  { id: "etf", label: "ETF" },
  { id: "commodities", label: "Сырьё" },
  { id: "bonds", label: "Облигации / Ставки" },
] as const;

type PresetId = "none" | "top_recent" | "gainers" | "losers" | "volume";
type SortKey = "id" | "symbol" | "asset_class" | "price" | "change" | "high" | "volume" | "spread";

function formatPrice(val: number | null | undefined): string {
  if (val == null || !Number.isFinite(val) || val <= 0) return "—";
  if (val >= 1000) return val.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (val >= 10) return val.toFixed(2);
  if (val >= 1) return val.toFixed(4);
  if (val >= 0.01) return val.toFixed(5);
  return val.toFixed(7);
}

function MarketTickersPage() {
  const { t } = useI18n();
  const navigate = useNavigate();

  const { filters, setFilter, patchFilters } = usePersistedRouteFilters({
    tab: "directory",
    q: "",
    category: "all",
    preset: "none",
    sort: "id",
    dir: "asc",
    page: "1",
  });

  const activeTab = (filters.tab === "scanner" ? "scanner" : "directory") as "directory" | "scanner";
  const search = filters.q;
  const assetClass = filters.category;
  const preset = filters.preset as PresetId;
  const sortKey = filters.sort as SortKey;
  const sortDir = (filters.dir === "desc" ? "desc" : "asc") as "asc" | "desc";
  const page = Math.max(1, Number.parseInt(filters.page, 10) || 1);

  const setActiveTab = (v: "directory" | "scanner") => setFilter("tab", v);
  const setSearch = (v: string) => patchFilters({ q: v, page: "1" });
  const setAssetClass = (v: string) => patchFilters({ category: v, page: "1" });
  const setPreset = (v: PresetId) => setFilter("preset", v);
  const setSortKey = (v: SortKey) => setFilter("sort", v);
  const setSortDir = (v: "asc" | "desc" | ((prev: "asc" | "desc") => "asc" | "desc")) => {
    const next = typeof v === "function" ? v(sortDir) : v;
    setFilter("dir", next);
  };
  const setPage = (v: number) => setFilter("page", String(Math.max(1, v)));

  const [items, setItems] = useState<MarketTickerItem[]>([]);
  const [portfolioSet, setPortfolioSet] = useState<Set<string>>(new Set());
  const [total, setTotal] = useState(0);
  const [pageSize, setPageSize] = useState<25 | 50 | 100>(50);
  const [loading, setLoading] = useState(true);

  // Manual ticker add inline modal state
  const [manualOpen, setManualOpen] = useState(false);
  const [manualSym, setManualSym] = useState("");
  const [manualName, setManualName] = useState("");
  const [manualClass, setManualClass] = useState("crypto");
  const [manualExchange, setManualExchange] = useState("CUSTOM");
  const [manualSaving, setManualSaving] = useState(false);

  const loadPortfolio = useCallback(async () => {
    try {
      const res = await apiRequestPaged<{ code: string }>("/assets", 1, 200);
      setPortfolioSet(new Set(res.items.map((x) => canonicalMarketSymbol(x.code))));
    } catch {
      // optional
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (search.trim()) params.set("q", search.trim());
      if (assetClass !== "all") params.set("asset_class", assetClass);
      const qs = params.toString() ? `?${params.toString()}` : "";
      const res = await apiRequestPaged<MarketTickerItem>(`/assets/tickers${qs}`, page, pageSize);
      setItems(res.items);
      setTotal(res.total);
    } catch (e) {
      notify.error("Ошибка", e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [page, pageSize, search, assetClass]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void loadPortfolio();
  }, [loadPortfolio]);

  // Automatic background catalog synchronization (throttled every 15m per session)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncKey = "ht_markets_catalog_last_sync_v1";
    const lastTs = Number(window.sessionStorage.getItem(syncKey) || "0");
    if (Date.now() - lastTs < 15 * 60_000) return;
    window.sessionStorage.setItem(syncKey, String(Date.now()));
    void apiRequest<{ added?: number; total?: number; sources_synced?: string[] }>("/assets/tickers/sync", {
      method: "POST",
    })
      .then((res) => {
        const added = Number(res?.added ?? 0);
        if (added > 0) {
          notify.success("Каталог рынков обновлён", `Обнаружено и добавлено новых рынков: ${added}`);
          void load();
        }
      })
      .catch(() => {
        // silent background sync
      });
  }, [load]);

  const visibleSymbols = useMemo(() => items.map((i) => i.symbol), [items]);
  const liveQuotes = useMarketListStream(visibleSymbols);

  const sortedItems = useMemo(() => {
    const arr = [...items];
    const effKey: SortKey =
      preset === "top_recent" || preset === "gainers" || preset === "losers"
        ? "change"
        : preset === "volume"
          ? "volume"
          : sortKey;
    const effDir =
      preset === "losers"
        ? 1
        : preset === "top_recent" || preset === "gainers" || preset === "volume"
          ? -1
          : sortDir === "asc"
            ? 1
            : -1;

    arr.sort((a, b) => {
      const qa = liveQuotes[canonicalMarketSymbol(a.symbol)];
      const qb = liveQuotes[canonicalMarketSymbol(b.symbol)];
      switch (effKey) {
        case "id":
          return ((a.id ?? 0) - (b.id ?? 0)) * effDir;
        case "symbol":
          return a.symbol.localeCompare(b.symbol) * effDir;
        case "asset_class":
          return a.asset_class.localeCompare(b.asset_class) * effDir;
        case "price":
          return ((qa?.price ?? a.price ?? 0) - (qb?.price ?? b.price ?? 0)) * effDir;
        case "change": {
          const rawA = qa?.changePct ?? a.change_pct_24h ?? 0;
          const rawB = qb?.changePct ?? b.change_pct_24h ?? 0;
          const ca = preset === "top_recent" ? Math.abs(rawA) : rawA;
          const cb = preset === "top_recent" ? Math.abs(rawB) : rawB;
          return (ca - cb) * effDir;
        }
        case "high":
          return ((qa?.high24h ?? a.high_24h ?? 0) - (qb?.high24h ?? b.high_24h ?? 0)) * effDir;
        case "volume":
          return ((qa?.volume24h ?? a.volume_24h ?? 0) - (qb?.volume24h ?? b.volume_24h ?? 0)) * effDir;
        case "spread":
          return ((qa?.spreadBps ?? a.spread_bps ?? 0) - (qb?.spreadBps ?? b.spread_bps ?? 0)) * effDir;
      }
    });
    return arr;
  }, [items, liveQuotes, preset, sortKey, sortDir]);

  const handleTableSortChange = useCallback(
    (next: { field: string; dir: "asc" | "desc" }) => {
      setPreset("none");
      setSortKey(next.field as SortKey);
      setSortDir(next.dir);
    },
    [],
  );

  async function handleTogglePortfolio(tk: MarketTickerItem) {
    const canon = canonicalMarketSymbol(tk.symbol);
    const exists = portfolioSet.has(canon);
    try {
      if (exists) {
        await apiRequest(`/assets/${encodeURIComponent(tk.symbol)}`, { method: "DELETE" });
        setPortfolioSet((prev) => {
          const next = new Set(prev);
          next.delete(canon);
          return next;
        });
        notify.success("Удалено из «Моего портфеля»", tk.symbol);
      } else {
        await apiRequest("/assets", {
          method: "POST",
          body: JSON.stringify({
            code: tk.symbol,
            name: tk.name,
            group: tk.asset_class,
            category: tk.asset_class,
            broker_symbols: tk.broker_symbols?.length ? tk.broker_symbols : [tk.symbol],
            news_tags: tk.news_keywords?.length ? tk.news_keywords : [tk.symbol],
          }),
        });
        setPortfolioSet((prev) => new Set(prev).add(canon));
        notify.success("Добавлено в «Мой портфель»", tk.symbol);
      }
    } catch (e) {
      notify.error("Ошибка", e instanceof Error ? e.message : String(e));
    }
  }

  async function handleCreateManualTicker(e: React.FormEvent) {
    e.preventDefault();
    if (!manualSym.trim() || !manualName.trim()) return;
    setManualSaving(true);
    try {
      await apiRequest("/assets/tickers", {
        method: "POST",
        body: JSON.stringify({
          symbol: manualSym.trim().toUpperCase(),
          name: manualName.trim(),
          asset_class: manualClass,
          exchange: manualExchange.trim().toUpperCase() || "CUSTOM",
          source: "manual",
        }),
      });
      notify.success("Тикер добавлен", manualSym.trim().toUpperCase());
      setManualSym("");
      setManualName("");
      setManualOpen(false);
      await load();
    } catch (err) {
      notify.error("Ошибка", err instanceof Error ? err.message : String(err));
    } finally {
      setManualSaving(false);
    }
  }

  const tickerColumns: DataTableColumn<MarketTickerItem>[] = useMemo(
    () => [
      {
        id: "id",
        header: "ID",
        sortable: true,
        sortField: "id",
        accessor: (tk) => tk.id ?? 0,
        render: (tk, idx) => (
          <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">#{tk.id ?? idx + 1}</span>
        ),
      },
      {
        id: "symbol",
        header: "Актив",
        sortable: true,
        sortField: "symbol",
        accessor: (tk) => `${tk.symbol} ${tk.name}`,
        render: (tk) => (
          <div className="flex items-center gap-2">
            <AssetIcon symbol={tk.symbol} src={tk.logo_url} size="sm" />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="font-mono font-semibold text-[var(--text-primary)]">{tk.symbol}</span>
                {tk.market_session ? (
                  <span
                    className="rounded-[2px] px-1 py-0.5 font-mono text-[8.5px] font-bold uppercase"
                    style={{
                      backgroundColor:
                        tk.market_session === "ONLINE"
                          ? "color-mix(in srgb, var(--color-profit) 16%, transparent)"
                          : tk.market_session === "OFFLINE"
                            ? "var(--bg-toolbar)"
                            : "color-mix(in srgb, var(--color-warning) 16%, transparent)",
                      color:
                        tk.market_session === "ONLINE"
                          ? "var(--color-profit)"
                          : tk.market_session === "OFFLINE"
                            ? "var(--text-secondary)"
                            : "var(--color-warning)",
                    }}
                  >
                    {localizeMarketStatus(tk.market_session)}
                  </span>
                ) : null}
              </div>
              <div className="max-w-[200px] truncate text-[10px] text-[var(--text-secondary)]">{tk.name}</div>
            </div>
          </div>
        ),
      },
      {
        id: "asset_class",
        header: "Класс",
        sortable: true,
        sortField: "asset_class",
        accessor: (tk) => tk.asset_class,
        render: (tk) => (
          <span className="rounded-[3px] border border-[var(--border-active)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[var(--text-secondary)]">
            {tk.asset_class}
          </span>
        ),
      },
      {
        id: "price",
        header: "Цена (Live)",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "price",
        accessor: (tk) => liveQuotes[canonicalMarketSymbol(tk.symbol)]?.price ?? tk.price ?? 0,
        render: (tk) => {
          const q = liveQuotes[canonicalMarketSymbol(tk.symbol)];
          const displayPrice = q?.price ?? tk.price ?? null;
          return displayPrice ? (
            <div className="flex flex-col items-end leading-tight font-mono tabular-nums">
              <LivePriceCell
                symbol={tk.symbol}
                price={displayPrice}
                formatted={formatPrice(displayPrice)}
                className="font-semibold text-[var(--text-primary)]"
              />
              <span className="text-[9px] text-[var(--text-secondary)]">{q?.source || tk.ws_source || tk.exchange}</span>
            </div>
          ) : (
            <SparklineSkeleton width={64} height={14} />
          );
        },
      },
      {
        id: "change",
        header: "24ч % + Тренд",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "change",
        accessor: (tk) => liveQuotes[canonicalMarketSymbol(tk.symbol)]?.changePct ?? tk.change_pct_24h ?? 0,
        render: (tk) => {
          const q = liveQuotes[canonicalMarketSymbol(tk.symbol)];
          const displayChange = q?.changePct ?? tk.change_pct_24h ?? null;
          const hasSpark = Boolean(q?.spark && q.spark.length >= 2);
          return (
            <div className="inline-flex items-center justify-end gap-2 font-mono tabular-nums">
              {displayChange !== null && Number.isFinite(displayChange) ? (
                <span className={displayChange >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}>
                  {displayChange >= 0 ? "+" : ""}
                  {displayChange.toFixed(2)}%
                </span>
              ) : (
                <SparklineSkeleton width={46} height={14} />
              )}
              {hasSpark ? (
                <svg width="56" height="18" viewBox="0 0 56 18" className="shrink-0 overflow-visible">
                  <polyline
                    fill="none"
                    stroke={(displayChange ?? 0) >= 0 ? "var(--color-profit)" : "var(--color-loss)"}
                    strokeWidth="1.5"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    points={(() => {
                      const pts = q!.spark;
                      const min = Math.min(...pts);
                      const max = Math.max(...pts);
                      const span = max - min || 1;
                      return pts
                        .map((p, i) => {
                          const x = (i / Math.max(1, pts.length - 1)) * 54 + 1;
                          const y = 16 - ((p - min) / span) * 14;
                          return `${x.toFixed(1)},${y.toFixed(1)}`;
                        })
                        .join(" ");
                    })()}
                  />
                </svg>
              ) : (
                <SparklineSkeleton width={56} height={18} />
              )}
            </div>
          );
        },
      },
      {
        id: "high",
        header: "24ч High / Low",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "high",
        accessor: (tk) => liveQuotes[canonicalMarketSymbol(tk.symbol)]?.high24h ?? tk.high_24h ?? 0,
        render: (tk) => {
          const q = liveQuotes[canonicalMarketSymbol(tk.symbol)];
          const displayHigh = q?.high24h ?? tk.high_24h ?? null;
          const displayLow = q?.low24h ?? tk.low_24h ?? null;
          return displayHigh && displayLow ? (
            <span className="whitespace-nowrap font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
              {formatPrice(displayHigh)} / {formatPrice(displayLow)}
            </span>
          ) : (
            <span className="text-[var(--text-secondary)]">—</span>
          );
        },
      },
      {
        id: "volume",
        header: "Объём 24ч",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "volume",
        accessor: (tk) => liveQuotes[canonicalMarketSymbol(tk.symbol)]?.volume24h ?? tk.volume_24h ?? 0,
        render: (tk) => {
          const q = liveQuotes[canonicalMarketSymbol(tk.symbol)];
          const displayVol = q?.volume24h ?? tk.volume_24h ?? null;
          return displayVol ? (
            <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
              ${formatDynamicVolume(displayVol)}
            </span>
          ) : (
            <span className="text-[var(--text-secondary)]">—</span>
          );
        },
      },
      {
        id: "spread",
        header: "Спред",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "spread",
        accessor: (tk) => liveQuotes[canonicalMarketSymbol(tk.symbol)]?.spreadBps ?? tk.spread_bps ?? 0,
        render: (tk) => {
          const q = liveQuotes[canonicalMarketSymbol(tk.symbol)];
          const displaySpread = q?.spreadBps ?? tk.spread_bps ?? null;
          return displaySpread != null ? (
            <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
              {displaySpread.toFixed(1)} bps
            </span>
          ) : (
            <span className="text-[var(--text-secondary)]">—</span>
          );
        },
      },
      {
        id: "actions",
        header: "Действия",
        align: "right",
        sortable: false,
        render: (tk) => {
          const canon = canonicalMarketSymbol(tk.symbol);
          const inPortfolio = portfolioSet.has(canon);
          return (
            <div className="inline-flex items-center justify-end gap-1.5" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                onClick={() => void handleTogglePortfolio(tk)}
                className={`inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-[3px] border px-2 text-[11px] transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] ${
                  inPortfolio
                    ? "border-[var(--color-profit)]/40 bg-[var(--bg-flash-up)] text-[var(--color-profit)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)] hover:border-[var(--color-warning)] hover:text-[var(--color-warning)]"
                }`}
                title={inPortfolio ? "Убрать из «Моего портфеля»" : "Добавить в «Мой портфель»"}
              >
                <Star className={`size-3 ${inPortfolio ? "fill-current" : ""}`} />
                {inPortfolio ? "В портфеле" : "В мой портфель"}
              </button>
            </div>
          );
        },
      },
    ],
    [liveQuotes, portfolioSet],
  );

  return (
    <TerminalPageShell
      layout="fixed"
      title="Справочник рынков"
      badge={`${total}`}
      actions={
        <button
          type="button"
          onClick={() => setManualOpen((v) => !v)}
          className="inline-flex h-[var(--control-sm)] items-center gap-1 whitespace-nowrap rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] hover:border-[var(--color-primary)] hover:text-[var(--color-primary)]"
        >
          <Plus className="size-3.5" />
          Добавить тикер вручную
        </button>
      }
      toolbar={
        <SegmentedTabs<"directory" | "scanner">
          value={activeTab}
          onChange={(nextTab) => {
            setActiveTab(nextTab);
            if (typeof window !== "undefined") {
              const u = new URL(window.location.href);
              if (nextTab === "scanner") {
                u.searchParams.set("tab", "scanner");
                const rawSort = u.searchParams.get("sort");
                if (rawSort === "change") {
                  u.searchParams.set("sort", "change_24h_pct");
                } else if (
                  rawSort &&
                  ![
                    "symbol",
                    "price",
                    "change_window_pct",
                    "change_24h_pct",
                    "rvol",
                    "atr_expansion",
                    "funding_rate_pct",
                    "quote_volume_24h",
                    "anomaly_score",
                  ].includes(rawSort)
                ) {
                  u.searchParams.set("sort", "anomaly_score");
                }
              } else {
                u.searchParams.delete("tab");
              }
              window.history.replaceState(null, "", u.toString());
            }
          }}
          items={[
            { id: "directory", label: "Справочник рынков", badge: total },
            { id: "scanner", label: "Скринер аномалий (RVOL / ATR / Funding)" },
          ]}
        />
      }
    >
      {activeTab === "scanner" ? (
        <div className="pro-scroll min-h-0 flex-1 overflow-y-auto">
          <MarketScannerPanel />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-[var(--panel-gap)] overflow-hidden">
      {/* Inline Manual Ticker Creation Form */}
      {manualOpen ? (
        <form
          onSubmit={(e) => void handleCreateManualTicker(e)}
          className="flex flex-wrap items-center gap-2 rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-surface)] px-3 py-2 text-[11px]"
        >
          <span className="font-semibold text-[var(--text-primary)]">Новый тикер:</span>
          <input
            required
            value={manualSym}
            onChange={(e) => setManualSym(e.target.value)}
            placeholder="Тикер (напр. PLTR)"
            className="h-[var(--control-sm)] w-32 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
          />
          <input
            required
            value={manualName}
            onChange={(e) => setManualName(e.target.value)}
            placeholder="Название (Palantir Technologies)"
            className="h-[var(--control-sm)] w-52 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
          />
          <div className="w-36">
            <SearchSelect
              value={manualClass}
              onValueChange={setManualClass}
              options={CLASSES.filter((c) => c.id !== "all").map((c) => ({
                value: c.id,
                label: c.label,
              }))}
            />
          </div>
          <input
            value={manualExchange}
            onChange={(e) => setManualExchange(e.target.value)}
            placeholder="Биржа (NASDAQ)"
            className="h-[var(--control-sm)] w-28 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
          />
          <button
            type="submit"
            disabled={manualSaving}
            className="h-[var(--control-sm)] rounded-[3px] bg-[var(--color-primary)] px-3 font-medium text-white hover:opacity-90 disabled:opacity-60"
          >
            {manualSaving ? "Сохранение..." : "Сохранить"}
          </button>
          <button
            type="button"
            onClick={() => setManualOpen(false)}
            className="ml-auto flex size-6 items-center justify-center rounded-[3px] text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
          >
            <X className="size-3.5" />
          </button>
        </form>
      ) : null}

      {/* Compact Single-Row Filter & Preset Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-[var(--text-secondary)]" />
            <input
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="Поиск: XAUUSD, BTC, NVDA, EURUSD..."
              className="h-[var(--control-sm)] w-56 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] pr-2 pl-7 text-[11px] text-[var(--text-primary)] placeholder-[var(--text-secondary)] outline-none focus:border-[var(--color-primary)]"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1">
            {CLASSES.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => {
                  setAssetClass(c.id);
                  setPage(1);
                }}
                className={`h-6 whitespace-nowrap rounded-[3px] border px-2 text-[10px] font-medium transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] ${
                  assetClass === c.id
                    ? "border-[var(--color-primary)] bg-[var(--bg-toolbar)] text-[var(--color-primary)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {c.label}
              </button>
            ))}
          </div>
        </div>

        {/* Screener Presets (#105) */}
        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              { id: "top_recent", label: "Топ за последнее время" },
              { id: "gainers", label: "Лидеры роста" },
              { id: "losers", label: "Лидеры падения" },
              { id: "volume", label: "По объёму" },
            ] as const
          ).map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => setPreset(preset === p.id ? "none" : p.id)}
              className={`h-6 whitespace-nowrap rounded-[3px] border px-2 text-[10px] font-medium transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] ${
                preset === p.id
                  ? "border-[var(--color-warning)] bg-[var(--color-warning)]/10 text-[var(--color-warning)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      {assetClass === "etf" ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <EtfDirectoryPanel search={search} />
        </div>
      ) : (
        <div className="flex max-h-full min-h-0 flex-initial flex-col overflow-hidden rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)]">
          <DataTable
            tableId="markets-directory-v1"
            className="min-h-0 rounded-none border-0"
            columns={tickerColumns}
            data={sortedItems}
            getRowId={(tk) => tk.symbol}
            loading={loading}
            emptyText={t.common.noData}
            serverSort
            sort={{ field: sortKey, dir: sortDir }}
            onSortChange={handleTableSortChange}
            searchable={false}
            enableExport
            exportFilename="huseynovlar-markets-directory.csv"
            enableColumnManager
            onRowClick={(tk) => void navigate({ to: "/markets/$symbol", params: { symbol: tk.symbol } })}
          />
          <div
            data-ds-pagination="true"
            className="flex min-h-[var(--table-footer-height)] shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1 text-[11px] text-[var(--text-secondary)]"
          >
            <div className="inline-flex h-[var(--control-xs)] items-center gap-0.5 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-toolbar)] p-[2px] text-[11px]">
              {([25, 50, 100] as const).map((sz) => (
                <button
                  key={sz}
                  type="button"
                  data-no-press="true"
                  onClick={() => {
                    setPageSize(sz);
                    setPage(1);
                  }}
                  className={`inline-flex h-full items-center rounded-[2px] px-1.5 font-medium tabular-nums transition-colors duration-[var(--motion-micro)] ${
                    pageSize === sz
                      ? "bg-[var(--color-primary)] font-semibold text-[var(--text-on-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {sz}
                </button>
              ))}
            </div>
            <PagerBar page={page} pageSize={pageSize} total={total} onPage={setPage} />
          </div>
        </div>
      )}
        </div>
      )}
    </TerminalPageShell>
  );
}
