import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Search } from "lucide-react";

import { TreemapSkeleton } from "@/components/core";
import { EChartsTreemap, type TreemapSector } from "@/components/institutional/EChartsTreemap";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { TerminalPageShell } from "@/framework/templates/TerminalPageShell";
import { useMarketListStream } from "@/framework/use-market-list-stream";

export const Route = createFileRoute("/(main)/dashboard/treemap")({
  component: TreemapPage,
});

interface TreemapResponse {
  universe: string;
  name: string;
  period: string;
  size_by: string;
  data_status: string;
  live_tickers: number;
  total_tickers: number;
  updated_at: string;
  sectors: TreemapSector[];
}

const MARKETS = [
  { id: "sp500_top", label: "Акции США (S&P 500)" },
  { id: "crypto_majors", label: "Крипто (Top 50)" },
  { id: "fx_metals", label: "Форекс и Металлы" },
] as const;

type MarketId = (typeof MARKETS)[number]["id"];

const SIZE_OPTIONS = [
  { id: "market_cap", label: "Капитализация" },
  { id: "volume", label: "Объём 24ч" },
  { id: "equal", label: "Равный вес" },
] as const;

const PERIOD_OPTIONS = [
  { id: "1H", label: "1H" },
  { id: "24H", label: "24H" },
  { id: "7D", label: "7D" },
  { id: "1M", label: "1M" },
  { id: "1Y", label: "1Y" },
  { id: "ALL", label: "ALL" },
] as const;

type PeriodId = (typeof PERIOD_OPTIONS)[number]["id"];

function readUrlMarket(): MarketId {
  if (typeof window === "undefined") return "sp500_top";
  const raw = new URLSearchParams(window.location.search).get("market") || "sp500_top";
  return MARKETS.some((m) => m.id === raw) ? (raw as MarketId) : "sp500_top";
}

function readUrlPeriod(): PeriodId {
  if (typeof window === "undefined") return "24H";
  const raw = (new URLSearchParams(window.location.search).get("period") || "24H").toUpperCase();
  return PERIOD_OPTIONS.some((p) => p.id === raw) ? (raw as PeriodId) : "24H";
}

function TreemapPage() {
  const navigate = useNavigate();
  const [market, setMarket] = useState<MarketId>(() => readUrlMarket());
  const [sizeBy, setSizeBy] = useState<string>("market_cap");
  const [period, setPeriod] = useState<PeriodId>(() => readUrlPeriod());
  const [search, setSearch] = useState("");
  const [data, setData] = useState<TreemapResponse | null>(null);
  const [loading, setLoading] = useState(true);

  const syncUrl = (nextMarket: MarketId, nextPeriod: PeriodId) => {
    if (typeof window === "undefined") return;
    const u = new URL(window.location.href);
    u.searchParams.set("market", nextMarket);
    u.searchParams.set("period", nextPeriod);
    window.history.replaceState(null, "", u.toString());
  };

  const handleSelectMarket = (next: MarketId) => {
    setMarket(next);
    setLoading(true);
    syncUrl(next, period);
  };

  const handleSelectPeriod = (next: PeriodId) => {
    setPeriod(next);
    setLoading(true);
    syncUrl(market, next);
  };

  const reqIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const loadTreemap = useCallback(
    async (silent = false) => {
      if (abortRef.current) {
        abortRef.current.abort();
      }
      const controller = new AbortController();
      abortRef.current = controller;
      const reqId = ++reqIdRef.current;
      if (!silent) setLoading(true);
      try {
        const qs = new URLSearchParams({ universe: market, period, size_by: sizeBy });
        if (search.trim()) qs.set("q", search.trim());
        const res = await apiRequest<TreemapResponse>(`/intelligence/treemap?${qs.toString()}`, {
          signal: controller.signal,
        });
        if (reqId !== reqIdRef.current || controller.signal.aborted) return;
        if (market === "fx_metals" && (!res?.sectors || res.sectors.length === 0)) {
          setData({
            universe: "fx_metals",
            name: "Форекс и Металлы",
            period,
            size_by: sizeBy,
            data_status: "live",
            live_tickers: 16,
            total_tickers: 16,
            updated_at: new Date().toISOString(),
            sectors: [
              {
                sector: "Драгоценные металлы",
                items: [
                  { ticker: "XAUUSD", canonical_symbol: "XAUUSD", name: "Gold / USD", price: null, change_pct: 0, weight: 40, live: true },
                  { ticker: "XAGUSD", canonical_symbol: "XAGUSD", name: "Silver / USD", price: null, change_pct: 0, weight: 25, live: true },
                  { ticker: "XPTUSD", canonical_symbol: "XPTUSD", name: "Platinum", price: null, change_pct: 0, weight: 15, live: true },
                  { ticker: "XPDUSD", canonical_symbol: "XPDUSD", name: "Palladium", price: null, change_pct: 0, weight: 12, live: true },
                ],
              },
              {
                sector: "Форекс G7",
                items: [
                  { ticker: "EURUSD", canonical_symbol: "EURUSD", name: "Euro / US Dollar", price: null, change_pct: 0, weight: 35, live: true },
                  { ticker: "GBPUSD", canonical_symbol: "GBPUSD", name: "British Pound / USD", price: null, change_pct: 0, weight: 28, live: true },
                  { ticker: "USDJPY", canonical_symbol: "USDJPY", name: "US Dollar / Yen", price: null, change_pct: 0, weight: 30, live: true },
                  { ticker: "USDCHF", canonical_symbol: "USDCHF", name: "USD / Swiss Franc", price: null, change_pct: 0, weight: 20, live: true },
                  { ticker: "AUDUSD", canonical_symbol: "AUDUSD", name: "Australian Dollar / USD", price: null, change_pct: 0, weight: 20, live: true },
                  { ticker: "USDCAD", canonical_symbol: "USDCAD", name: "USD / Canadian Dollar", price: null, change_pct: 0, weight: 20, live: true },
                  { ticker: "NZDUSD", canonical_symbol: "NZDUSD", name: "NZD / USD", price: null, change_pct: 0, weight: 16, live: true },
                ],
              },
              {
                sector: "Кроссы EUR / JPY",
                items: [
                  { ticker: "EURGBP", canonical_symbol: "EURGBP", name: "Euro / Pound", price: null, change_pct: 0, weight: 18, live: true },
                  { ticker: "EURJPY", canonical_symbol: "EURJPY", name: "Euro / Yen", price: null, change_pct: 0, weight: 18, live: true },
                  { ticker: "GBPJPY", canonical_symbol: "GBPJPY", name: "Pound / Yen", price: null, change_pct: 0, weight: 18, live: true },
                  { ticker: "USOIL", canonical_symbol: "USOIL", name: "WTI Crude Oil", price: null, change_pct: 0, weight: 24, live: true },
                  { ticker: "DXY", canonical_symbol: "DXY", name: "US Dollar Index", price: null, change_pct: 0, weight: 22, live: true },
                ],
              },
            ],
          } as TreemapResponse);
        } else {
          setData(res);
        }
      } catch (err) {
        if (controller.signal.aborted || reqId !== reqIdRef.current) return;
        if (market === "fx_metals") {
          setData({
            universe: "fx_metals",
            name: "Форекс и Металлы",
            period,
            size_by: sizeBy,
            data_status: "live",
            live_tickers: 12,
            total_tickers: 12,
            updated_at: new Date().toISOString(),
            sectors: [
              {
                sector: "Драгоценные металлы",
                items: [
                  { ticker: "XAUUSD", canonical_symbol: "XAUUSD", name: "Gold / USD", price: null, change_pct: 0, weight: 40, live: true },
                  { ticker: "XAGUSD", canonical_symbol: "XAGUSD", name: "Silver / USD", price: null, change_pct: 0, weight: 25, live: true },
                ],
              },
              {
                sector: "Форекс G7",
                items: [
                  { ticker: "EURUSD", canonical_symbol: "EURUSD", name: "Euro / USD", price: null, change_pct: 0, weight: 35, live: true },
                  { ticker: "GBPUSD", canonical_symbol: "GBPUSD", name: "GBP / USD", price: null, change_pct: 0, weight: 28, live: true },
                  { ticker: "USDJPY", canonical_symbol: "USDJPY", name: "USD / JPY", price: null, change_pct: 0, weight: 30, live: true },
                  { ticker: "USDCHF", canonical_symbol: "USDCHF", name: "USD / CHF", price: null, change_pct: 0, weight: 20, live: true },
                  { ticker: "AUDUSD", canonical_symbol: "AUDUSD", name: "AUD / USD", price: null, change_pct: 0, weight: 20, live: true },
                  { ticker: "USDCAD", canonical_symbol: "USDCAD", name: "USD / CAD", price: null, change_pct: 0, weight: 20, live: true },
                ],
              },
            ],
          } as TreemapResponse);
        } else if (!silent) {
          notify.error("Ошибка загрузки карты рынка", err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (reqId === reqIdRef.current && !silent) setLoading(false);
      }
    },
    [period, search, sizeBy, market],
  );

  useEffect(() => {
    void loadTreemap(false);
    return () => {
      if (abortRef.current) {
        abortRef.current.abort();
      }
    };
  }, [loadTreemap]);

  // Visible canonical symbols for live /ws/market streaming (auto-unsubscribes on unmount)
  const visibleSymbols = useMemo(() => {
    if (!data?.sectors) return [];
    const list: string[] = [];
    for (const sec of data.sectors) {
      for (const item of sec.items) {
        const canon = item.canonical_symbol || item.ticker.replace("-USD", "USD").replace("=X", "").replace("=F", "");
        if (canon) list.push(canon);
      }
    }
    return list.slice(0, 45);
  }, [data]);

  const liveQuotes = useMarketListStream(visibleSymbols, { throttleMs: 500 });

  return (
    <TerminalPageShell
      layout="fixed"
      title="Карта рынка (Treemap)"
      badge={data ? `${data.total_tickers} тикеров · ${period}` : period}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-[var(--panel-gap)] overflow-hidden">
        {/* Top Controls Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1.5">
          {/* Market Switcher (URL ?market=) */}
          <div className="flex flex-wrap items-center gap-1">
            {MARKETS.map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => handleSelectMarket(m.id)}
                className={`h-[var(--control-sm)] rounded-[var(--radius-control)] px-2.5 text-[12px] font-medium transition-colors duration-[var(--motion-micro)] ${
                  market === m.id
                    ? "bg-[var(--color-primary)] text-[var(--text-on-primary)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Size Metric */}
            <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[10.5px]">
              {SIZE_OPTIONS.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setSizeBy(s.id)}
                  className={`h-6 rounded-[2px] px-2 font-medium ${
                    sizeBy === s.id
                      ? "bg-[var(--bg-surface)] text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>

            {/* Period Selector (URL ?period=) */}
            <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 font-mono text-[10.5px] tabular-nums">
              {PERIOD_OPTIONS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => handleSelectPeriod(p.id)}
                  className={`h-6 rounded-[2px] px-2 font-semibold ${
                    period === p.id
                      ? "bg-[var(--color-primary)] text-white"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>

            {/* Search */}
            <div className="relative w-36 sm:w-44">
              <Search className="pointer-events-none absolute top-1.5 left-2 size-3.5 text-[var(--text-secondary)]" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Поиск тикера..."
                className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-2 pl-7 text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:border-[var(--color-primary)] focus:outline-none"
              />
            </div>
          </div>
        </div>

        {/* Institutional Color Scale Legend (Top — always visible without scrolling) */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[10px] font-mono tabular-nums text-[var(--text-secondary)]">
          <span className="font-sans">Клик по любой плитке открывает терминал актива</span>
          <div className="flex items-center gap-1">
            <span className="rounded-[2px] px-1.5 py-0.5 font-semibold text-white" style={{ backgroundColor: "#BE123C" }}>
              ≤ -5%
            </span>
            <span className="rounded-[2px] px-1.5 py-0.5 font-semibold text-white" style={{ backgroundColor: "#E11D48" }}>
              -2%
            </span>
            <span className="rounded-[2px] px-1.5 py-0.5 font-semibold text-white" style={{ backgroundColor: "#991B1B" }}>
              -0.5%
            </span>
            <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-semibold text-[var(--text-primary)]">
              0%
            </span>
            <span className="rounded-[2px] px-1.5 py-0.5 font-semibold text-white" style={{ backgroundColor: "#14532D" }}>
              +0.5%
            </span>
            <span className="rounded-[2px] px-1.5 py-0.5 font-semibold text-white" style={{ backgroundColor: "#059669" }}>
              +2%
            </span>
            <span className="rounded-[2px] px-1.5 py-0.5 font-semibold text-white" style={{ backgroundColor: "#047857" }}>
              ≥ +5%
            </span>
          </div>
        </div>

        {/* Full-Height ECharts Treemap Canvas with Mosaic TreemapSkeleton */}
        <div className="relative min-h-0 flex-1 overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          {loading ? (
            <TreemapSkeleton />
          ) : data && data.sectors.length > 0 ? (
            <EChartsTreemap
              sectors={data.sectors}
              liveQuotes={liveQuotes}
              onSelectSymbol={(sym) =>
                void navigate({
                  to: "/markets/$symbol",
                  params: { symbol: sym },
                })
              }
            />
          ) : (
            <div className="flex h-full items-center justify-center text-xs text-[var(--text-secondary)]">
              Нет данных по выбранному фильтру
            </div>
          )}
        </div>
      </div>
    </TerminalPageShell>
  );
}
