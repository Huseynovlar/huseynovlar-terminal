import { useCallback, useEffect, useMemo, useState } from "react";

import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowRight,
  Copy,
  LayoutGrid,
  List,
  MoreVertical,
  Pencil,
  Plus,
  Search,
  Trash2,
} from "lucide-react";

import { AssetIcon, DataTable, LivePriceCell, SparklineSkeleton } from "@/components/core";
import { formatSignedUsd } from "@/components/m5/chart-indicators";
import { ExternalPortfoliosPanel } from "@/components/portfolio/ExternalPortfoliosPanel";
import { PortfolioOptionsRiskStrip } from "@/components/pro/PortfolioOptionsRiskStrip";
import { PortfolioAznAttributionPanel } from "@/components/research/PortfolioAznAttributionPanel";
import { PortfolioExposureMapPanel } from "@/components/research/PortfolioExposureMapPanel";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { DEFAULT_PAGE_SIZE, PagerBar } from "@/components/ui/pager-bar";
import { notify } from "@/components/ui/toast";
import { apiRequest, apiRequestPaged } from "@/framework/api-client";
import { AssetLogo } from "@/framework/components/AssetLogo";
import { useI18n } from "@/framework/i18n";
import { canonicalMarketSymbol } from "@/framework/open-market-ws";
import { TerminalDataPanel, TerminalDropdown, TerminalPageShell } from "@/framework/templates";
import { useTerminalStore } from "@/framework/terminal-store";
import { useLiveEvents } from "@/framework/use-live-socket";
import { useMarketListStream } from "@/framework/use-market-list-stream";
import { localizeMarketStatus } from "@/lib/status-labels";

export const Route = createFileRoute("/(main)/dashboard/hubs/")({
  component: MyAssetsListPage,
});

export interface AssetHubItem {
  id: string;
  code: string;
  name: string;
  group: string;
  category: string;
  logo_url?: string | null;
  status: string;
  color: string;
  icon: string;
  broker_symbols?: string[];
  news_tags?: string[];
  macro_drivers?: string[];
  notes?: string;
  accounts_count?: number;
  robots_count?: number;
  robots_running?: number;
  robots_paused?: number;
  robots_error?: number;
  open_positions_count?: number;
  open_positions_lots?: number;
  floating_pnl_usd?: number;
  pnl_24h_usd?: number;
  mt5_zone?: "BUY ZONE" | "FAIR" | "SELL ZONE" | null;
  news_sentiment?: "BULL" | "BEAR" | "NEUTRAL";
  market_session?: "ONLINE" | "PRE_MARKET" | "AFTER_HOURS" | "OFFLINE" | string;
}

type SortKey =
  | "code"
  | "price"
  | "change"
  | "zone"
  | "robots_count"
  | "positions"
  | "pnl_24h_usd"
  | "news_sentiment";

const QUICK_FILTERS = [
  { id: "all", label: "Все" },
  { id: "active", label: "В работе" },
  { id: "crypto", label: "Crypto" },
  { id: "metals", label: "Metals" },
  { id: "indices", label: "Indices" },
  { id: "forex", label: "Forex" },
  { id: "etf", label: "ETF" },
  { id: "option", label: "Опционы" },
] as const;

function formatPrice(val: number | null | undefined): string {
  if (val == null || !Number.isFinite(val) || val <= 0) return "—";
  if (val >= 1000) return val.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (val >= 10) return val.toFixed(2);
  return val.toFixed(5);
}

function MiniSparkline({ points, positive }: { points: number[]; positive: boolean }) {
  if (points.length < 2) {
    return <span className="inline-block h-3 w-12 rounded-[2px] bg-[var(--bg-toolbar)]" />;
  }
  const w = 52;
  const h = 16;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = Math.max(max - min, min * 0.0001 || 1);
  const coords = points
    .map((p, i) => {
      const x = (i / (points.length - 1)) * w;
      const y = h - 2 - ((p - min) / span) * (h - 4);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="inline-block shrink-0 align-middle">
      <polyline
        fill="none"
        stroke={positive ? "var(--color-profit)" : "var(--color-loss)"}
        strokeWidth="1.25"
        points={coords}
      />
    </svg>
  );
}

function ZoneBadge({ zone }: { zone?: "BUY ZONE" | "FAIR" | "SELL ZONE" | null }) {
  if (!zone) return <span className="font-mono text-[11px] text-[var(--text-secondary)]">—</span>;
  const cls =
    zone === "BUY ZONE"
      ? "border-[var(--color-profit)]/40 bg-[var(--bg-flash-up)] text-[var(--color-profit)]"
      : zone === "SELL ZONE"
        ? "border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)] text-[var(--color-loss)]"
        : "border-[var(--color-warning)]/40 bg-[var(--color-warning)]/10 text-[var(--color-warning)]";
  return (
    <span className={`inline-flex whitespace-nowrap rounded-[3px] border px-1.5 py-0.5 font-mono text-[10px] font-medium ${cls}`}>
      {zone}
    </span>
  );
}

function SentimentBadge({ sentiment }: { sentiment?: "BULL" | "BEAR" | "NEUTRAL" }) {
  const s = sentiment || "NEUTRAL";
  const cls =
    s === "BULL"
      ? "text-[var(--color-profit)] border-[var(--color-profit)]/30 bg-[var(--bg-flash-up)]"
      : s === "BEAR"
        ? "text-[var(--color-loss)] border-[var(--color-loss)]/30 bg-[var(--bg-flash-down)]"
        : "text-[var(--text-secondary)] border-[var(--border-subtle)] bg-[var(--bg-toolbar)]";
  return (
    <span className={`inline-flex whitespace-nowrap rounded-[3px] border px-1.5 py-0.5 font-mono text-[10px] font-medium ${cls}`}>
      {s}
    </span>
  );
}

function MyAssetsListPage() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const privacyMode = useTerminalStore((s) => s.privacyMode);

  const [portfolioTab, setPortfolioTab] = useState<"mt5" | "external" | "azn" | "exposure">("mt5");
  const [hubs, setHubs] = useState<AssetHubItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [quickFilter, setQuickFilter] = useState<(typeof QUICK_FILTERS)[number]["id"]>("all");
  const [viewMode, setViewMode] = useState<"table" | "cards">("table");
  const [sortKey] = useState<SortKey>("robots_count");
  const [sortDir] = useState<"asc" | "desc">("desc");
  const [deleteTarget, setDeleteTarget] = useState<AssetHubItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [extEtfOptions, setExtEtfOptions] = useState<
    Array<{
      id: string;
      portfolio_name: string;
      symbol: string;
      asset_class: string;
      quantity: number;
      avg_price: number;
      current_price: number;
      contract_symbol?: string;
      underlying_symbol?: string;
      option_type?: string;
      side?: string;
      strike?: number | null;
      expiration_date?: string;
      multiplier?: number;
    }>
  >([]);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const qs = search.trim() ? `?q=${encodeURIComponent(search.trim())}` : "";
        const [res, extPfs] = await Promise.all([
          apiRequestPaged<AssetHubItem>(`/assets${qs}`, page, DEFAULT_PAGE_SIZE),
          apiRequest<
            Array<{
              name: string;
              display_label?: string;
              positions?: Array<{
                id: string;
                symbol: string;
                asset_class?: string;
                quantity: number;
                avg_price: number;
                current_price: number;
                contract_symbol?: string;
                underlying_symbol?: string;
                option_type?: string;
                side?: string;
                strike?: number | null;
                expiration_date?: string;
                multiplier?: number;
              }>;
            }>
          >("/portfolio/external").catch(() => []),
        ]);
        setHubs(res.items);
        setTotal(res.total);
        if (Array.isArray(extPfs)) {
          const flat = extPfs.flatMap((pf) =>
            (pf.positions || [])
              .filter((p) => {
                const ac = (p.asset_class || "").toLowerCase();
                return (ac === "etf" || ac === "option") && Number(p.quantity) > 0;
              })
              .map((p) => ({
                ...p,
                asset_class: (p.asset_class || "etf").toLowerCase(),
                portfolio_name: pf.display_label || pf.name,
              })),
          );
          setExtEtfOptions(flat);
        }
      } catch (e) {
        if (!silent) notify.error("Ошибка загрузки", e instanceof Error ? e.message : String(e));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [page, search],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  // Throttled silent updates via /ws/account (zero flicker, zero logo reload, zero REST polling)
  const lastLiveRefreshRef = useState(() => ({ ts: 0 }))[0];
  useLiveEvents(["trade_event", "account_update", "robot_state"], () => {
    const now = Date.now();
    if (now - lastLiveRefreshRef.ts < 5000) return;
    lastLiveRefreshRef.ts = now;
    void load(true);
  });

  const visibleSymbols = useMemo(() => hubs.map((h) => h.code), [hubs]);
  const liveQuotes = useMarketListStream(visibleSymbols);

  const filteredHubs = useMemo(() => {
    if (quickFilter === "all") return hubs;
    if (quickFilter === "active") return hubs.filter((h) => (h.robots_count ?? 0) > 0 || (h.open_positions_count ?? 0) > 0);
    return hubs.filter((h) => {
      const grp = `${h.group} ${h.category}`.toLowerCase();
      return grp.includes(quickFilter);
    });
  }, [hubs, quickFilter]);

  const filteredExtEtfOptions = useMemo(() => {
    if (quickFilter !== "etf" && quickFilter !== "option") return [];
    const q = search.trim().toLowerCase();
    return extEtfOptions.filter((p) => {
      if (p.asset_class !== quickFilter) return false;
      if (!q) return true;
      return `${p.symbol} ${p.contract_symbol || ""} ${p.underlying_symbol || ""} ${p.portfolio_name}`
        .toLowerCase()
        .includes(q);
    });
  }, [extEtfOptions, quickFilter, search]);

  const sortedHubs = useMemo(() => {
    const arr = [...filteredHubs];
    const dir = sortDir === "asc" ? 1 : -1;
    arr.sort((a, b) => {
      const qa = liveQuotes[canonicalMarketSymbol(a.code)];
      const qb = liveQuotes[canonicalMarketSymbol(b.code)];
      switch (sortKey) {
        case "code":
          return a.code.localeCompare(b.code) * dir;
        case "price":
          return ((qa?.price ?? 0) - (qb?.price ?? 0)) * dir;
        case "change":
          return ((qa?.changePct ?? 0) - (qb?.changePct ?? 0)) * dir;
        case "zone":
          return String(a.mt5_zone ?? "").localeCompare(String(b.mt5_zone ?? "")) * dir;
        case "robots_count":
          return ((a.robots_count ?? 0) - (b.robots_count ?? 0)) * dir;
        case "positions":
          return ((a.open_positions_count ?? 0) - (b.open_positions_count ?? 0)) * dir;
        case "pnl_24h_usd":
          return ((a.pnl_24h_usd ?? 0) - (b.pnl_24h_usd ?? 0)) * dir;
        case "news_sentiment":
          return String(a.news_sentiment ?? "").localeCompare(String(b.news_sentiment ?? "")) * dir;
      }
    });
    return arr;
  }, [filteredHubs, liveQuotes, sortKey, sortDir]);

  // Portfolio KPI summary (aggregated from server-computed USD fields)
  const kpi = useMemo(() => {
    let running = 0;
    let totalRobots = 0;
    let positions = 0;
    let floating = 0;
    let pnl24h = 0;
    for (const h of hubs) {
      running += h.robots_running ?? 0;
      totalRobots += h.robots_count ?? 0;
      positions += h.open_positions_count ?? 0;
      floating += h.floating_pnl_usd ?? 0;
      pnl24h += h.pnl_24h_usd ?? 0;
    }
    return { running, totalRobots, positions, floating, pnl24h };
  }, [hubs]);

  async function handleDelete() {
    if (!deleteTarget) return;
    setBusy(true);
    try {
      await apiRequest(`/assets/${encodeURIComponent(deleteTarget.code)}`, { method: "DELETE" });
      notify.success("Актив удалён", deleteTarget.code);
      setDeleteTarget(null);
      await load();
    } catch (e) {
      notify.error("Ошибка удаления", e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <TerminalPageShell
      title="Мой портфель"
      badge={`${total}`}
      actions={
        <>
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-[var(--text-secondary)]" />
            <input
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="Фильтр: XAUUSD, BTC, USTEC..."
              className="h-[var(--control-sm)] w-48 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-2 pl-7 text-[11px] text-[var(--text-primary)] placeholder-[var(--text-secondary)] outline-none focus:border-[var(--color-primary)] sm:w-56"
            />
          </div>

          <div className="inline-flex h-[var(--control-sm)] items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5">
            <button
              type="button"
              onClick={() => setViewMode("table")}
              className={`inline-flex h-6 items-center gap-1 rounded-[3px] px-2 text-[11px] transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] ${
                viewMode === "table"
                  ? "bg-[var(--bg-toolbar)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-secondary)]"
              }`}
              title="Плотная таблица"
            >
              <List className="size-3" />
              Таблица
            </button>
            <button
              type="button"
              onClick={() => setViewMode("cards")}
              className={`inline-flex h-6 items-center gap-1 rounded-[3px] px-2 text-[11px] transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] ${
                viewMode === "cards"
                  ? "bg-[var(--bg-toolbar)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-secondary)]"
              }`}
              title="Кокпит-карточки"
            >
              <LayoutGrid className="size-3" />
              Карточки
            </button>
          </div>

          <Link
            to="/dashboard/hubs/new"
            className="inline-flex h-[var(--control-sm)] items-center gap-1 whitespace-nowrap rounded-[4px] bg-[var(--color-primary)] px-2.5 text-[11px] font-medium text-white transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] hover:opacity-90"
          >
            <Plus className="size-3.5" />
            {t.hubs.newBtn}
          </Link>
        </>
      }
    >
      {/* Portfolio Options Net Greeks & ETF/Option Quick Entry Strip */}
      <div className="mb-2 flex flex-col gap-1.5">
        <PortfolioOptionsRiskStrip onChanged={() => void load(true)} />
      </div>

      {/* Tabs: MT5 Assets vs External / Paper Portfolios */}
      <div className="mb-2 flex items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5">
        <button
          type="button"
          onClick={() => setPortfolioTab("mt5")}
          className={`h-[var(--control-sm)] rounded-[4px] px-3 text-xs font-medium ${
            portfolioTab === "mt5"
              ? "bg-[var(--color-primary)] text-white"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)]"
          }`}
        >
          Мои активы ({total})
        </button>
        <button
          type="button"
          onClick={() => setPortfolioTab("external")}
          className={`h-[var(--control-sm)] rounded-[4px] px-3 text-xs font-medium ${
            portfolioTab === "external"
              ? "bg-[var(--color-primary)] text-white"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)]"
          }`}
        >
          Внешние и Демо-портфели (Manual / IBKR / Paper · XIRR / TWR)
        </button>
        <button
          type="button"
          onClick={() => setPortfolioTab("azn")}
          className={`h-[var(--control-sm)] rounded-[4px] px-3 text-xs font-medium ${
            portfolioTab === "azn"
              ? "bg-[var(--color-primary)] text-white"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)]"
          }`}
        >
          Доходность USD | AZN (cbar.az)
        </button>
        <button
          type="button"
          onClick={() => setPortfolioTab("exposure")}
          className={`h-[var(--control-sm)] rounded-[4px] px-3 text-xs font-medium ${
            portfolioTab === "exposure"
              ? "bg-[var(--color-primary)] text-white"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)]"
          }`}
        >
          Карта экспозиций (ETF)
        </button>
      </div>

      {portfolioTab === "external" ? (
        <ExternalPortfoliosPanel />
      ) : portfolioTab === "azn" ? (
        <PortfolioAznAttributionPanel />
      ) : portfolioTab === "exposure" ? (
        <PortfolioExposureMapPanel />
      ) : (
        <>
          {/* 1-Line Portfolio KPI Strip (44px, server-computed USD) */}
          <div className="flex min-h-11 flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 font-mono text-[11px] tabular-nums">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span>
                <span className="text-[var(--text-secondary)]">Активов: </span>
                <span className="font-semibold text-[var(--text-primary)]">{total}</span>
              </span>
              <span className="hidden h-3.5 w-px bg-[var(--border-subtle)] sm:inline-block" />
              <span>
                <span className="text-[var(--text-secondary)]">Роботов: </span>
                <span className="font-semibold text-[var(--color-profit)]">{kpi.running} Работает</span>
                {kpi.totalRobots > kpi.running ? (
                  <span className="text-[var(--text-secondary)]"> / {kpi.totalRobots}</span>
                ) : null}
              </span>
              <span className="hidden h-3.5 w-px bg-[var(--border-subtle)] sm:inline-block" />
              <span>
                <span className="text-[var(--text-secondary)]">Позиций: </span>
                <span className="font-semibold text-[var(--text-primary)]">{kpi.positions}</span>
              </span>
              <span className="hidden h-3.5 w-px bg-[var(--border-subtle)] sm:inline-block" />
              <span>
                <span className="text-[var(--text-secondary)]">Плавающий PnL: </span>
                <span className={kpi.floating >= 0 ? "font-semibold text-[var(--color-profit)]" : "font-semibold text-[var(--color-loss)]"}>
                  {formatSignedUsd(kpi.floating, privacyMode)}
                </span>
              </span>
              <span className="hidden h-3.5 w-px bg-[var(--border-subtle)] sm:inline-block" />
              <span>
                <span className="text-[var(--text-secondary)]">PnL сегодня: </span>
                <span className={kpi.pnl24h >= 0 ? "font-semibold text-[var(--color-profit)]" : "font-semibold text-[var(--color-loss)]"}>
                  {formatSignedUsd(kpi.pnl24h, privacyMode)}
                </span>
              </span>
            </div>

            {/* Quick filter chips */}
            <div className="flex flex-wrap items-center gap-1">
              {QUICK_FILTERS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setQuickFilter(f.id)}
                  className={`h-6 whitespace-nowrap rounded-[3px] border px-2 text-[10px] font-medium transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] ${
                    quickFilter === f.id
                      ? "border-[var(--color-primary)] bg-[var(--bg-toolbar)] text-[var(--color-primary)]"
                      : "border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          {(quickFilter === "etf" || quickFilter === "option") && filteredExtEtfOptions.length > 0 ? (
            <div className="mt-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-[11.5px]">
              <div className="mb-1.5 flex items-center justify-between text-[10.5px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
                <span>
                  {quickFilter === "option"
                    ? `Опционные контракты в портфелях (${filteredExtEtfOptions.length})`
                    : `Позиции ETF в портфелях (${filteredExtEtfOptions.length})`}
                </span>
                <button
                  type="button"
                  onClick={() => setPortfolioTab("external")}
                  className="font-normal normal-case text-[var(--color-primary)] hover:underline"
                >
                  Открыть все внешние портфели →
                </button>
              </div>
              <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
                {filteredExtEtfOptions.map((pos) => (
                  <div
                    key={pos.id}
                    onClick={() =>
                      void navigate({
                        to: pos.asset_class === "option" ? "/options" : "/markets/$symbol",
                        params:
                          pos.asset_class === "option"
                            ? undefined
                            : { symbol: pos.underlying_symbol || pos.symbol },
                      })
                    }
                    className="flex cursor-pointer flex-wrap items-center justify-between gap-2 px-3 py-1.5 hover:bg-[var(--bg-toolbar)]"
                  >
                    <div className="flex items-center gap-2">
                      <AssetIcon symbol={pos.underlying_symbol || pos.symbol} size={18} />
                      <span className="font-mono font-semibold text-[var(--text-primary)]">
                        {pos.contract_symbol || pos.symbol}
                      </span>
                      <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--text-secondary)]">
                        {pos.portfolio_name}
                      </span>
                      {pos.asset_class === "option" && pos.expiration_date ? (
                        <span className="font-mono text-[10px] text-[var(--color-warning)]">
                          exp {pos.expiration_date}
                        </span>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-3 font-mono text-[11px] tabular-nums">
                      <span className="text-[var(--text-secondary)]">
                        Кол-во: <strong className="text-[var(--text-primary)]">{pos.quantity}</strong>
                      </span>
                      <span className="text-[var(--text-secondary)]">
                        Ср.: <strong className="text-[var(--text-primary)]">${Number(pos.avg_price).toFixed(2)}</strong>
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {viewMode === "table" ? (
            <TerminalDataPanel
              footer={<PagerBar page={page} pageSize={DEFAULT_PAGE_SIZE} total={total} onPage={setPage} />}
            >
              <DataTable
                tableId="portfolio-hubs"
                data={sortedHubs}
                getRowId={(hub) => hub.id}
                loading={loading}
                skeletonRows={6}
                emptyText={
                  quickFilter === "etf" || quickFilter === "option"
                    ? "Добавьте ETF или опцион кнопкой «+ ETF / Опцион» выше."
                    : "Портфель пуст — добавьте актив или откройте «Справочник рынков»."
                }
                searchable={false}
                onRowClick={(hub) => void navigate({ to: "/dashboard/hubs/$code", params: { code: hub.code } })}
                columns={[
                  {
                    id: "code",
                    header: "Актив",
                    sortable: true,
                    sortValue: (hub) => hub.code,
                    render: (hub) => (
                      <div className="flex items-center gap-2">
                        <AssetIcon symbol={hub.code} size={20} />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono font-semibold text-[var(--text-primary)]">{hub.code}</span>
                            {hub.market_session ? (
                              <span
                                className="rounded-[2px] px-1 py-0.5 font-mono text-[8.5px] font-bold uppercase"
                                style={{
                                  backgroundColor:
                                    hub.market_session === "ONLINE"
                                      ? "color-mix(in srgb, var(--color-profit) 16%, transparent)"
                                      : hub.market_session === "OFFLINE"
                                        ? "var(--bg-toolbar)"
                                        : "color-mix(in srgb, var(--color-warning) 16%, transparent)",
                                  color:
                                    hub.market_session === "ONLINE"
                                      ? "var(--color-profit)"
                                      : hub.market_session === "OFFLINE"
                                        ? "var(--text-secondary)"
                                        : "var(--color-warning)",
                                }}
                              >
                                {localizeMarketStatus(hub.market_session)}
                              </span>
                            ) : null}
                            <span className="rounded-[2px] border border-[var(--border-active)] bg-[var(--bg-toolbar)] px-1 py-0 font-mono text-[9px] uppercase text-[var(--text-secondary)]">
                              {hub.group || hub.category}
                            </span>
                          </div>
                          <div className="truncate font-mono text-[10px] text-[var(--text-secondary)]">
                            {hub.name}
                            {hub.broker_symbols?.length ? ` · ${hub.broker_symbols.slice(0, 2).join(", ")}` : ""}
                          </div>
                        </div>
                      </div>
                    ),
                  },
                  {
                    id: "price",
                    header: "Цена (Live)",
                    align: "right",
                    numeric: true,
                    sortable: true,
                    sortValue: (hub) => liveQuotes[canonicalMarketSymbol(hub.code)]?.price ?? 0,
                    render: (hub) => {
                      const q = liveQuotes[canonicalMarketSymbol(hub.code)];
                      return q ? (
                        <div className="flex flex-col items-end font-mono leading-tight tabular-nums">
                          <LivePriceCell
                            symbol={hub.code}
                            price={q.price}
                            formatted={formatPrice(q.price)}
                            className="font-semibold text-[var(--text-primary)]"
                          />
                          <span className="text-[9px] text-[var(--text-secondary)]">{q.source}</span>
                        </div>
                      ) : (
                        <SparklineSkeleton width={64} height={14} />
                      );
                    },
                  },
                  {
                    id: "change",
                    header: "24ч % + Тренд",
                    align: "right",
                    numeric: true,
                    sortable: true,
                    sortValue: (hub) => liveQuotes[canonicalMarketSymbol(hub.code)]?.changePct ?? 0,
                    render: (hub) => {
                      const q = liveQuotes[canonicalMarketSymbol(hub.code)];
                      const hasSpark = Boolean(q?.spark && q.spark.length >= 2);
                      return (
                        <div className="inline-flex items-center justify-end gap-2 font-mono tabular-nums">
                          {q && Number.isFinite(q.changePct) ? (
                            <span className={q.changePct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}>
                              {q.changePct >= 0 ? "+" : ""}
                              {q.changePct.toFixed(2)}%
                            </span>
                          ) : (
                            <SparklineSkeleton width={46} height={14} />
                          )}
                          {hasSpark ? (
                            <MiniSparkline points={q?.spark ?? []} positive={(q?.changePct ?? 0) >= 0} />
                          ) : (
                            <SparklineSkeleton width={56} height={18} />
                          )}
                        </div>
                      );
                    },
                  },
                  {
                    id: "zone",
                    header: "Зона MT5",
                    sortable: true,
                    sortValue: (hub) => hub.mt5_zone ?? "",
                    render: (hub) => <ZoneBadge zone={hub.mt5_zone} />,
                  },
                  {
                    id: "robots_count",
                    header: "Роботы MT5",
                    sortable: true,
                    sortValue: (hub) => hub.robots_running ?? 0,
                    render: (hub) => {
                      const rRun = hub.robots_running ?? 0;
                      const rPause = hub.robots_paused ?? 0;
                      const rErr = hub.robots_error ?? 0;
                      return (
                        <span className="font-mono text-[11px] tabular-nums">
                          {rRun > 0 ? (
                            <span className="whitespace-nowrap font-semibold text-[var(--color-profit)]">{rRun} Работает</span>
                          ) : rErr > 0 ? (
                            <span className="whitespace-nowrap font-semibold text-[var(--color-loss)]">{rErr} Задержка</span>
                          ) : rPause > 0 ? (
                            <span className="whitespace-nowrap font-semibold text-[var(--color-warning)]">{rPause} Пауза</span>
                          ) : (
                            <span className="text-[var(--text-secondary)]">0</span>
                          )}
                        </span>
                      );
                    },
                  },
                  {
                    id: "positions",
                    header: "Позиции / Лот",
                    align: "right",
                    numeric: true,
                    sortable: true,
                    sortValue: (hub) => hub.open_positions_count ?? 0,
                    render: (hub) => {
                      const posCount = hub.open_positions_count ?? 0;
                      const posLots = hub.open_positions_lots ?? 0;
                      return (
                        <span className="font-mono text-[11px] tabular-nums">
                          {posCount > 0 ? (
                            <span className="whitespace-nowrap text-[var(--text-primary)]">
                              {posCount} поз. · {posLots.toFixed(2)}L
                            </span>
                          ) : (
                            <span className="text-[var(--text-secondary)]">0</span>
                          )}
                        </span>
                      );
                    },
                  },
                  {
                    id: "pnl_24h_usd",
                    header: "PnL сегодня",
                    align: "right",
                    numeric: true,
                    sortable: true,
                    sortValue: (hub) => hub.pnl_24h_usd ?? 0,
                    render: (hub) => {
                      const pnl24 = hub.pnl_24h_usd ?? 0;
                      return (
                        <span
                          className={`font-mono font-semibold tabular-nums ${
                            pnl24 > 0 ? "text-[var(--color-profit)]" : pnl24 < 0 ? "text-[var(--color-loss)]" : "text-[var(--text-secondary)]"
                          }`}
                        >
                          {formatSignedUsd(pnl24, privacyMode)}
                        </span>
                      );
                    },
                  },
                  {
                    id: "news_sentiment",
                    header: "Фон",
                    sortable: true,
                    sortValue: (hub) => hub.news_sentiment ?? "",
                    render: (hub) => <SentimentBadge sentiment={hub.news_sentiment} />,
                  },
                  {
                    id: "actions",
                    header: "Действия",
                    align: "right",
                    render: (hub) => (
                      <div className="inline-flex items-center justify-end gap-1.5" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          onClick={() => void navigate({ to: "/dashboard/hubs/$code", params: { code: hub.code } })}
                          className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[11px] text-[var(--text-primary)] transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] hover:border-[var(--color-primary)] hover:text-[var(--color-primary)]"
                        >
                          График
                          <ArrowRight className="size-3" />
                        </button>
                        <TerminalDropdown
                          open={openMenuId === hub.id}
                          onOpenChange={(v) => setOpenMenuId(v ? hub.id : null)}
                          align="right"
                          widthClassName="w-44"
                          trigger={
                            <button
                              type="button"
                              onClick={() => setOpenMenuId((cur) => (cur === hub.id ? null : hub.id))}
                              className="inline-flex size-6 items-center justify-center rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
                              title="Меню актива"
                            >
                              <MoreVertical className="size-3.5" />
                            </button>
                          }
                        >
                          <Link
                            to="/dashboard/hubs/$code/edit"
                            params={{ code: hub.code }}
                            onClick={() => setOpenMenuId(null)}
                            className="flex w-full items-center gap-2 rounded-[2px] px-2 py-1.5 text-[var(--text-primary)] hover:bg-[var(--bg-toolbar)]"
                          >
                            <Pencil className="size-3 text-[var(--text-secondary)]" />
                            Редактировать
                          </Link>
                          <button
                            type="button"
                            onClick={() => {
                              void navigator.clipboard?.writeText(hub.id);
                              notify.success("UUID скопирован", hub.id);
                              setOpenMenuId(null);
                            }}
                            className="flex w-full items-center gap-2 rounded-[2px] px-2 py-1.5 font-mono text-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
                          >
                            <Copy className="size-3" />
                            UUID: {hub.id.slice(0, 8)}...
                          </button>
                          <div className="my-1 h-px bg-[var(--border-subtle)]" />
                          <button
                            type="button"
                            onClick={() => {
                              setOpenMenuId(null);
                              setDeleteTarget(hub);
                            }}
                            className="flex w-full items-center gap-2 rounded-[2px] px-2 py-1.5 text-[var(--color-loss)] hover:bg-[var(--bg-flash-down)]"
                          >
                            <Trash2 className="size-3" />
                            Удалить
                          </button>
                        </TerminalDropdown>
                      </div>
                    ),
                  },
                ]}
              />
            </TerminalDataPanel>
      ) : (
        /* Cockpit Cards Grid (3-4 columns, strict 1px border, 4px radius, zero shadow) */
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {sortedHubs.map((hub) => {
            const q = liveQuotes[canonicalMarketSymbol(hub.code)];
            const pnl24 = hub.pnl_24h_usd ?? 0;
            return (
              <div
                key={hub.id}
                onClick={() => void navigate({ to: "/dashboard/hubs/$code", params: { code: hub.code } })}
                className="flex cursor-pointer flex-col justify-between gap-2.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] hover:border-[var(--color-primary)]"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <AssetLogo symbol={hub.code} size={22} logoUrl={hub.logo_url} />
                    <div className="min-w-0">
                      <div className="font-mono text-[13px] font-semibold text-[var(--text-primary)]">{hub.code}</div>
                      <div className="truncate text-[10px] text-[var(--text-secondary)]">{hub.name}</div>
                    </div>
                  </div>
                  <ZoneBadge zone={hub.mt5_zone} />
                </div>

                <div className="flex items-baseline justify-between gap-2 font-mono tabular-nums">
                  <div>
                    <div className="text-[16px] font-semibold text-[var(--text-primary)]">
                      {q ? formatPrice(q.price) : "—"}
                    </div>
                    <div className={`text-[11px] ${(q?.changePct ?? 0) >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
                      {q ? `${q.changePct >= 0 ? "+" : ""}${q.changePct.toFixed(2)}%` : "—"}
                    </div>
                  </div>
                  <MiniSparkline points={q?.spark ?? []} positive={(q?.changePct ?? 0) >= 0} />
                </div>

                <div className="grid grid-cols-3 gap-1 border-t border-[var(--border-subtle)] pt-2 font-mono text-[10px] tabular-nums">
                  <div>
                    <div className="text-[var(--text-secondary)]">Роботы</div>
                    <div className="font-semibold text-[var(--color-profit)]">{hub.robots_running ?? 0} RUN</div>
                  </div>
                  <div>
                    <div className="text-[var(--text-secondary)]">Позиции</div>
                    <div className="font-semibold text-[var(--text-primary)]">{hub.open_positions_count ?? 0}</div>
                  </div>
                  <div className="text-right">
                    <div className="text-[var(--text-secondary)]">PnL 24ч</div>
                    <div className={pnl24 >= 0 ? "font-semibold text-[var(--color-profit)]" : "font-semibold text-[var(--color-loss)]"}>
                      {formatSignedUsd(pnl24, privacyMode)}
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between border-t border-[var(--border-subtle)] pt-2">
                  <SentimentBadge sentiment={hub.news_sentiment} />
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--color-primary)]">
                    Открыть терминал <ArrowRight className="size-3" />
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
        </>
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title={t.hubs.confirmDeleteTitle}
        description={deleteTarget ? `${deleteTarget.code} — ${deleteTarget.name}` : ""}
        loading={busy}
        onConfirm={handleDelete}
      />
    </TerminalPageShell>
  );
}
