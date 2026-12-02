import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { EtfHoldingsPanel } from "@/components/terminal/EtfHoldingsPanel";
import { readSavedRouteFilters } from "@/hooks/usePersistedRouteFilters";
import {
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Copy,
  MoreVertical,
  Pencil,
  Star,
  Trash2,
  TrendingUp,
  X,
} from "lucide-react";

import { formatSignedUsd, formatUsd } from "@/components/m5/chart-indicators";
import {
  type ChartBundleResponse,
  type ChartMarketStats,
  KLineChartPro,
  type Mt5ZoneLevels,
  type Mt5ZonePoint,
} from "@/components/terminal/KLineChartPro";
import {
  formatDynamicVolume,
  MicrostructurePanel,
} from "@/components/terminal/MicrostructurePanel";
import { TerminalModal } from "@/components/core";
import { DividendDetailCard } from "@/components/pro/DividendDetailCard";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { notify } from "@/components/ui/toast";
import { apiRequest, apiRequestPaged } from "@/framework/api-client";
import { AssetLogo } from "@/framework/components/AssetLogo";
import { getMarketSessionStatus } from "@/framework/market-session";
import { canonicalMarketSymbol } from "@/framework/open-market-ws";
import { TerminalDropdown, TerminalWorkspaceShell } from "@/framework/templates";
import { useTerminalStore } from "@/framework/terminal-store";
import { useAiPageContext } from "@/framework/use-ai-page-context";
import { useLiveEvents } from "@/framework/use-live-socket";
import {
  type MarketLiquidationEvent,
  type MarketOrderbookEvent,
  type MarketTickEvent,
  useMarketStream,
} from "@/framework/use-market-stream";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";

interface PortfolioAccountRow {
  id: string;
  name: string;
  mt5_login: string;
  currency: string;
  last_balance_usd: number;
  last_equity_usd: number;
  last_floating_pnl_usd?: number;
  terminal_connected: boolean;
}

interface PortfolioRobotRow {
  id: string;
  account_id: string;
  account_name?: string;
  account_login?: string;
  account_currency?: string;
  name: string;
  program_name?: string;
  version?: string;
  magic_number: number;
  symbol: string;
  live_status?: string;
  live_state_json?: Record<string, unknown>;
  seq?: number;
  updated_at_utc?: string;
  last_execution_ms?: number;
  last_heartbeat_at?: string | null;
  is_active: boolean;
}

interface OpenPositionRow {
  position_ticket: number;
  account_id: string;
  account_name: string;
  magic_number: number;
  symbol: string;
  side: string;
  volume: number;
  open_price: number;
  current_price: number;
  sl: number;
  tp: number;
  profit_usd: number;
  open_time: number;
}

interface DealRow {
  id: string;
  mt5_deal_ticket?: number;
  account_name?: string;
  robot_name?: string;
  symbol: string;
  side: string;
  entry?: string;
  volume: number;
  price: number;
  net_profit_usd: number;
  timestamp: string;
}

interface NewsRow {
  id: string;
  title: string;
  source: string;
  sentiment: string;
  verification_count?: number;
  verified_source_count?: number;
  published_at: string;
  url?: string;
}

interface CalendarRow {
  id: string;
  title: string;
  currency: string;
  impact: string;
  actual?: string;
  forecast?: string;
  previous?: string;
  event_time: string;
}

interface AssetHubDetail {
  id: string;
  code: string;
  name: string;
  group: string;
  broker_symbols?: string[];
  stats: {
    accounts_count: number;
    robots_count: number;
    open_positions_count: number;
    total_balance_usd: number;
    total_equity_usd: number;
    total_floating_pnl_usd: number;
    pnl_24h_usd?: number;
    pnl_7d_usd?: number;
    pnl_30d_usd?: number;
    total_trades: number;
    win_rate_pct: number;
    net_pnl_usd: number;
  };
  accounts: PortfolioAccountRow[];
  robots: PortfolioRobotRow[];
  open_positions?: OpenPositionRow[];
  calendar_events?: CalendarRow[];
  recent_news?: NewsRow[];
}

interface MarketTickerMeta {
  symbol: string;
  name: string;
  asset_class: string;
  exchange: string;
  broker_symbols?: string[];
  news_keywords?: string[];
}

type DockTab = "robots" | "positions" | "deals" | "news" | "calendar" | "derivatives" | "dividends" | "etf_holdings";

const LS_RIGHT_W = "ht:asset-terminal:right-width";
const LS_DOCK_H = "ht:asset-terminal:dock-height";

function readNumStorage(key: string, fallback: number, min: number, max: number): number {
  if (typeof window === "undefined") return fallback;
  try {
    const raw = Number(window.localStorage.getItem(key));
    if (Number.isFinite(raw) && raw >= min && raw <= max) return raw;
  } catch {
    // ignore
  }
  return fallback;
}

function formatQuotePrice(p: number | null | undefined): string {
  if (!p || !Number.isFinite(p) || p <= 0) return "—";
  if (p < 10) return p.toFixed(5);
  if (p < 100) return p.toFixed(3);
  return p.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatRelativeAge(iso?: string | null): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  return `${Math.floor(sec / 3600)}h`;
}

function extractTelemetryNum(state: Record<string, unknown> | undefined, key: string): number | null {
  if (!state) return null;
  const nested =
    state.telemetry && typeof state.telemetry === "object"
      ? (state.telemetry as Record<string, unknown>)
      : {};
  const val = nested[key] ?? state[key];
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export interface AssetTerminalViewProps {
  symbol: string;
  mode: "portfolio" | "market";
}

/**
 * Universal institutional Asset Terminal View (`100vh` Cockpit Grid).
 * Reused across both:
 * - "Мои активы" (`mode="portfolio"`): server-computed USD KPIs, MT5 Zones, active MT5 robots strip & personal dock tabs.
 * - "Справочник рынков" (`mode="market"`): 24h market statistics, clean market chart & "★ Добавить в Мои активы" action.
 */
export function AssetTerminalView({ symbol, mode }: AssetTerminalViewProps) {
  const navigate = useNavigate();
  const privacyMode = useTerminalStore((s) => s.privacyMode);
  const canonSym = useMemo(() => canonicalMarketSymbol(symbol), [symbol]);

  // Resizable cockpit layout persisted in localStorage
  const [rightWidth, setRightWidth] = useState<number>(() => readNumStorage(LS_RIGHT_W, 300, 280, 460));
  const [dockHeight, setDockHeight] = useState<number>(() => readNumStorage(LS_DOCK_H, 200, 120, 420));
  const [dockCollapsed, setDockCollapsed] = useState(false);

  // Domain state
  const [hub, setHub] = useState<AssetHubDetail | null>(null);
  const [tickerMeta, setTickerMeta] = useState<MarketTickerMeta | null>(null);
  const [deals, setDeals] = useState<DealRow[]>([]);
  const [marketNews, setMarketNews] = useState<NewsRow[]>([]);
  const [marketCalendar, setMarketCalendar] = useState<CalendarRow[]>([]);
  const [marketStats, setMarketStats] = useState<ChartMarketStats | null>(null);
  const [derivativesData, setDerivativesData] = useState<{
    kind: string;
    sources: string[];
    metrics: Record<string, number>;
    cot: {
      report_date: string;
      market: string;
      open_interest: number;
      noncomm_long: number;
      noncomm_short: number;
      noncomm_net: number;
      comm_net: number;
    } | null;
    treasury: Array<{ security: string; rate_pct: number; date: string }>;
  } | null>(null);

  // Live market WS state
  const [latestTick, setLatestTick] = useState<MarketTickEvent | null>(null);
  const [latestOrderbook, setLatestOrderbook] = useState<MarketOrderbookEvent | null>(null);
  const [liquidations, setLiquidations] = useState<MarketLiquidationEvent[]>([]);
  const [livePrice, setLivePrice] = useState<number | null>(null);
  const [priceFlash, setPriceFlash] = useState<"bull" | "bear" | null>(null);
  const [liveZoneSeries, setLiveZoneSeries] = useState<Mt5ZonePoint[]>([]);
  const prevPriceRef = useRef<number | null>(null);

  useEffect(() => {
    setLiveZoneSeries([]);
  }, [canonSym]);

  // UI controls
  const [selectedRobotId, setSelectedRobotId] = useState<string | null>(null);
  const [selectedAccountId, setSelectedAccountId] = useState<string>("ALL");
  const [epIpcOpen, setEpIpcOpen] = useState(false);
  const [mtfConfluence, setMtfConfluence] = useState<{
    overall: string;
    timeframes: Array<{ timeframe: string; bias: string; rsi: number; adx: number; ema_trend: string; supertrend: string }>;
  } | null>(null);
  const [dockTab, setDockTab] = useState<DockTab>(mode === "portfolio" ? "robots" : "news");
  const [menuOpen, setMenuOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [switcherQuery, setSwitcherQuery] = useState("");
  const [switcherOptions, setSwitcherOptions] = useState<Array<{ code: string; name: string; group: string }>>([]);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [addingPortfolio, setAddingPortfolio] = useState(false);
  const [inPortfolio, setInPortfolio] = useState(mode === "portfolio");
  const effectiveMode: "portfolio" | "market" = mode === "portfolio" || inPortfolio ? "portfolio" : "market";

  // Load quick switcher options when opened
  useEffect(() => {
    if (!switcherOpen) return;
    let active = true;
    const q = switcherQuery.trim();
    if (mode === "portfolio") {
      apiRequestPaged<{ code: string; name: string; group: string }>(
        `/assets${q ? `?q=${encodeURIComponent(q)}` : ""}`,
        1,
        25,
      )
        .then((res) => {
          if (active) setSwitcherOptions(res.items ?? []);
        })
        .catch(() => {});
    } else {
      apiRequestPaged<{ symbol: string; name: string; asset_class: string }>(
        `/assets/tickers${q ? `?q=${encodeURIComponent(q)}` : ""}`,
        1,
        25,
      )
        .then((res) => {
          if (active) {
            setSwitcherOptions(
              (res.items ?? []).map((x) => ({ code: x.symbol, name: x.name, group: x.asset_class })),
            );
          }
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [switcherOpen, switcherQuery, mode]);

  // AI Brief state (plain text + bullets only, no Markdown tables)
  const [aiOpen, setAiOpen] = useState(false);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiModel, setAiModel] = useState("");
  const [aiText, setAiText] = useState<string | null>(null);

  // Reset dock tab if mode switches
  useEffect(() => {
    setDockTab(mode === "portfolio" ? "robots" : "news");
    setInPortfolio(mode === "portfolio");
    setDerivativesData(null);
  }, [mode, canonSym]);

  // Lazy-load live derivatives / CFTC COT / US Treasury when tab is active
  useEffect(() => {
    if (dockTab !== "derivatives" || !canonSym) return;
    let active = true;
    apiRequest<typeof derivativesData>(`/intelligence/derivatives/${encodeURIComponent(canonSym)}`)
      .then((res) => {
        if (active && res) setDerivativesData(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [dockTab, canonSym]);

  // Dedicated `/api/v1/ws/market` stream with automatic `unsubscribe` on symbol change / unmount
  const { health: feedHealth, provider: feedProvider, latencyMs: feedLatencyMs } = useMarketStream({
    symbol: canonSym,
    onTick: (tk) => {
      setLatestTick(tk);
      const nextP = tk.price > 0 ? tk.price : tk.bid;
      if (nextP > 0) {
        const prev = prevPriceRef.current;
        if (prev !== null && nextP !== prev) {
          setPriceFlash(nextP > prev ? "bull" : "bear");
          window.setTimeout(() => setPriceFlash(null), 160);
        }
        prevPriceRef.current = nextP;
        setLivePrice(nextP);
      }
    },
    onOrderbook: (ob) => {
      setLatestOrderbook(ob);
    },
    onLiquidation: (liq) => {
      setLiquidations((prev) => [liq, ...prev].slice(0, 40));
    },
  });

  // Load initial portfolio or market metadata (zero REST polling!)
  const loadData = useCallback(async () => {
    if (mode === "portfolio") {
      try {
        const [h, dRes] = await Promise.all([
          apiRequest<AssetHubDetail>(`/assets/${encodeURIComponent(symbol)}`),
          apiRequestPaged<DealRow>(`/journal/deals?symbol=${encodeURIComponent(symbol)}`, 1, 50).catch(() => ({
            items: [] as DealRow[],
            total: 0,
          })),
        ]);
        setHub(h);
        setDeals(dRes.items);
        setMarketNews(h.recent_news ?? []);
        setMarketCalendar(h.calendar_events ?? []);
      } catch (err) {
        notify.error("Ошибка загрузки актива", err instanceof Error ? err.message : String(err));
      }
    } else {
      try {
        const [tRes, nRes, cRes] = await Promise.all([
          apiRequest<MarketTickerMeta[]>(`/assets/tickers?q=${encodeURIComponent(canonSym)}&limit=5`).catch(() => []),
          apiRequest<NewsRow[]>(`/intelligence/news/explore?symbol=${encodeURIComponent(canonSym)}`).catch(() => []),
          apiRequestPaged<CalendarRow>("/intelligence/calendar", 1, 20).catch(() => ({ items: [] as CalendarRow[] })),
        ]);
        const list = Array.isArray(tRes) ? tRes : [];
        const exact = list.find((r) => r.symbol.toUpperCase() === canonSym) ?? list[0] ?? null;
        setTickerMeta(exact);
        setMarketNews(Array.isArray(nRes) ? nRes : []);
        setMarketCalendar(Array.isArray(cRes.items) ? cRes.items : []);
        // Auto-detect portfolio asset when navigating from anywhere (Markets, Command Bar, Treemap, News)
        apiRequest<AssetHubDetail>(`/assets/${encodeURIComponent(canonSym)}`)
          .then((foundHub) => {
            if (foundHub && foundHub.id) {
              setHub(foundHub);
              setInPortfolio(true);
              void apiRequestPaged<DealRow>(`/journal/deals?symbol=${encodeURIComponent(canonSym)}`, 1, 50)
                .then((dRes) => setDeals(dRes.items ?? []))
                .catch(() => {});
            } else {
              setInPortfolio(false);
            }
          })
          .catch(() => setInPortfolio(false));
      } catch {
        // ignore
      }
    }
    // Load MTF Confluence (M5 | M15 | H1 | H4 | D1)
    apiRequest<{
      overall: string;
      timeframes: Array<{ timeframe: string; bias: string; rsi: number; adx: number; ema_trend: string; supertrend: string }>;
    }>(`/charts/mtf-confluence/${encodeURIComponent(canonSym)}`)
      .then((res) => {
        if (res && Array.isArray(res.timeframes)) setMtfConfluence(res);
      })
      .catch(() => {});
  }, [mode, symbol, canonSym]);

  useEffect(() => {
    setSelectedRobotId(null);
    setLatestTick(null);
    setLatestOrderbook(null);
    setLiquidations([]);
    setLivePrice(null);
    prevPriceRef.current = null;
    void loadData();
  }, [loadData]);

  // Live `/ws/account` (and `/ws/live`) telemetry updates in portfolio mode (zero polling)
  useLiveEvents(["snapshot", "robot_state", "robot_telemetry", "trade_event", "breaking_news", "calendar_alert"], (evt) => {
    if (mode !== "portfolio") return;
    const d = (evt.data ?? {}) as Record<string, unknown>;

    if (evt.type === "snapshot") {
      const accId = String(d.account_id ?? "");
      if (!accId) return;
      setHub((prev) => {
        if (!prev || !prev.accounts.some((a) => a.id === accId)) return prev;
        const nextAccounts = prev.accounts.map((a) =>
          a.id === accId
            ? {
                ...a,
                last_balance_usd: Number(d.balance_usd ?? a.last_balance_usd),
                last_equity_usd: Number(d.equity_usd ?? a.last_equity_usd),
                last_floating_pnl_usd: Number(d.floating_pnl_usd ?? a.last_floating_pnl_usd ?? 0),
                terminal_connected: Boolean(d.terminal_connected ?? a.terminal_connected),
              }
            : a,
        );
        const totalBal = Number(nextAccounts.reduce((s, a) => s + a.last_balance_usd, 0).toFixed(2));
        const totalEq = Number(nextAccounts.reduce((s, a) => s + a.last_equity_usd, 0).toFixed(2));
        const totalFl = Number(nextAccounts.reduce((s, a) => s + (a.last_floating_pnl_usd ?? 0), 0).toFixed(2));
        return {
          ...prev,
          accounts: nextAccounts,
          stats: {
            ...prev.stats,
            total_balance_usd: totalBal,
            total_equity_usd: totalEq,
            total_floating_pnl_usd: totalFl,
          },
        };
      });
      return;
    }

    if (evt.type === "robot_state" || evt.type === "robot_telemetry") {
      const rId = String(d.robot_id ?? "");
      const rSym = canonicalMarketSymbol(String(d.symbol ?? ""));
      if (!rId && rSym !== canonSym) return;
      setHub((prev) => {
        if (!prev) return prev;
        const exists = prev.robots.some(
          (r) =>
            r.id === rId ||
            (d.magic_number &&
              r.magic_number === Number(d.magic_number) &&
              r.account_id === String(d.account_id ?? "")),
        );
        if (!exists && rSym === canonSym && rId) {
          const added: PortfolioRobotRow = {
            id: rId,
            account_id: String(d.account_id ?? ""),
            account_name: String(d.account_name ?? ""),
            account_login: String(d.account_login ?? ""),
            name: String(d.name ?? `EA #${String(d.magic_number ?? "")}`),
            magic_number: Number(d.magic_number ?? 0),
            symbol: String(d.symbol ?? prev.code),
            live_status: String(d.live_status ?? "RUNNING"),
            live_state_json:
              d.live_state_json && typeof d.live_state_json === "object"
                ? (d.live_state_json as Record<string, unknown>)
                : {},
            seq: Number(d.seq ?? 0),
            updated_at_utc: String(d.updated_at_utc ?? d.last_heartbeat_at ?? new Date().toISOString()),
            last_execution_ms: Number(d.last_execution_ms ?? 0),
            last_heartbeat_at: String(d.last_heartbeat_at ?? new Date().toISOString()),
            is_active: true,
          };
          const nextRobots = [...prev.robots, added];
          return {
            ...prev,
            robots: nextRobots,
            stats: { ...prev.stats, robots_count: nextRobots.length },
          };
        }
        const nextRobots = prev.robots.map((r) => {
          const match =
            r.id === rId ||
            (d.magic_number &&
              r.magic_number === Number(d.magic_number) &&
              r.account_id === String(d.account_id ?? ""));
          if (!match) return r;
          const incomingState =
            d.live_state_json && typeof d.live_state_json === "object"
              ? (d.live_state_json as Record<string, unknown>)
              : {};
          return {
            ...r,
            symbol: String(d.symbol || r.symbol),
            live_status: String(d.live_status ?? r.live_status ?? "RUNNING"),
            live_state_json: { ...(r.live_state_json ?? {}), ...incomingState },
            seq: Number(d.seq ?? incomingState.seq ?? r.seq ?? 0),
            updated_at_utc: String(
              d.updated_at_utc ?? incomingState.updated_at_utc ?? d.last_heartbeat_at ?? r.updated_at_utc ?? "",
            ),
            last_execution_ms: Number(d.last_execution_ms ?? r.last_execution_ms ?? 0),
            last_heartbeat_at: String(d.last_heartbeat_at ?? r.last_heartbeat_at ?? ""),
          };
        });
        return { ...prev, robots: nextRobots };
      });
      return;
    }

    if (evt.type === "mt5_zones.update" && mode === "portfolio") {
      const d = (evt.data ?? {}) as Record<string, unknown>;
      const evSym = canonicalMarketSymbol(String(d.symbol ?? ""));
      if (evSym === canonSym && Number(d.bar_time ?? 0) > 0) {
        const pt: Mt5ZonePoint = {
          bar_time: Number(d.bar_time),
          sell: d.sell != null ? Number(d.sell) : null,
          mean: d.mean != null ? Number(d.mean) : null,
          fair: d.fair != null ? Number(d.fair) : null,
          buy: d.buy != null ? Number(d.buy) : null,
        };
        setLiveZoneSeries((prev) => {
          const next = prev.filter((x) => x.bar_time !== pt.bar_time);
          next.push(pt);
          next.sort((a, b) => a.bar_time - b.bar_time);
          return next.slice(-2000);
        });
      }
      return;
    }

    if (evt.type === "trade_event" || evt.type === "breaking_news") {
      void loadData();
    }
  });

  const handleBundleLoaded = useCallback((bundle: ChartBundleResponse) => {
    if (bundle.market_stats) {
      setMarketStats(bundle.market_stats);
      if (bundle.market_stats.price > 0 && prevPriceRef.current === null) {
        prevPriceRef.current = bundle.market_stats.price;
        setLivePrice(bundle.market_stats.price);
      }
    } else if (bundle.bars.length > 0) {
      const last = bundle.bars[bundle.bars.length - 1]!;
      if (last.close > 0 && prevPriceRef.current === null) {
        prevPriceRef.current = last.close;
        setLivePrice(last.close);
      }
    }
  }, []);

  const robots = hub?.robots ?? [];
  const openPositions = hub?.open_positions ?? [];

  const activeRobot = useMemo(() => {
    if (robots.length === 0) return null;
    if (selectedRobotId) {
      const f = robots.find((r) => r.id === selectedRobotId);
      if (f) return f;
    }
    return robots.find((r) => r.live_state_json && Object.keys(r.live_state_json).length > 0) ?? robots[0] ?? null;
  }, [robots, selectedRobotId]);

  const mt5Zones: Mt5ZoneLevels | null = useMemo(() => {
    if (mode !== "portfolio" || !activeRobot) return null;
    const st = activeRobot.live_state_json;
    const zObj = st?.zones && typeof st.zones === "object" ? (st.zones as Record<string, unknown>) : null;
    const sellZone = zObj?.sell != null ? Number(zObj.sell) : extractTelemetryNum(st, "bb_upper");
    const fair = zObj?.fair != null ? Number(zObj.fair) : extractTelemetryNum(st, "vwap");
    const mean = zObj?.mean != null ? Number(zObj.mean) : extractTelemetryNum(st, "bb_mid");
    const buyZone = zObj?.buy != null ? Number(zObj.buy) : extractTelemetryNum(st, "bb_lower");
    return {
      sellZone: sellZone && sellZone > 0 ? sellZone : null,
      fair: fair && fair > 0 ? fair : null,
      mean: mean && mean > 0 ? mean : null,
      buyZone: buyZone && buyZone > 0 ? buyZone : null,
      label: activeRobot.name,
    };
  }, [mode, activeRobot]);

  useAiPageContext(
    typeof window !== "undefined" ? window.location.pathname : `/markets/${canonSym}`,
    {
      symbol: canonSym,
      mode,
      price: livePrice ?? marketStats?.price ?? 0,
      change_24h_pct: marketStats?.change_pct ?? 0,
      high_24h: marketStats?.high_24h ?? 0,
      low_24h: marketStats?.low_24h ?? 0,
      volume_24h: marketStats?.volume_24h ?? 0,
      spread_bps: marketStats?.spread_bps ?? 0,
      mtf_confluence: mtfConfluence?.timeframes ?? [],
      mt5_zones: mt5Zones
        ? {
            sell_zone: mt5Zones.sellZone,
            fair: mt5Zones.fair,
            mean: mt5Zones.mean,
            buy_zone: mt5Zones.buyZone,
          }
        : undefined,
      open_positions_count: openPositions.length,
      robots_count: robots.length,
    },
    { symbol: canonSym, entityLabel: canonSym },
  );

  // Interactive drag-resize handlers
  const startRightResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = rightWidth;
    const onMove = (mv: MouseEvent) => {
      const next = Math.max(280, Math.min(460, startW + (startX - mv.clientX)));
      setRightWidth(next);
      try {
        window.localStorage.setItem(LS_RIGHT_W, String(Math.round(next)));
      } catch {
        // ignore
      }
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const startDockResize = (e: React.MouseEvent) => {
    e.preventDefault();
    setDockCollapsed(false);
    const startY = e.clientY;
    const startH = dockHeight;
    const onMove = (mv: MouseEvent) => {
      const next = Math.max(120, Math.min(420, startH + (startY - mv.clientY)));
      setDockHeight(next);
      try {
        window.localStorage.setItem(LS_DOCK_H, String(Math.round(next)));
      } catch {
        // ignore
      }
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  async function handleAiBrief() {
    setAiOpen(true);
    setAiLoading(true);
    try {
      const res = await apiRequest<{ response_md?: string; content_md?: string; summary?: string; model?: string }>(
        "/intelligence/ai/analyze",
        {
          method: "POST",
          body: JSON.stringify({
            mode: "asset_deep_dive",
            symbol: canonSym,
            prompt: `Сделай краткий обзор по активу ${canonSym} (${displayName}) за 24ч: ключевые уровни, новости, риски. Строго чистый текст и буллеты, без таблиц.`,
          }),
        },
      );
      setAiModel(res.model || "AI");
      setAiText(res.response_md || res.content_md || res.summary || "Анализ завершён.");
    } catch (err) {
      notify.error("Ошибка AI Обзора", err instanceof Error ? err.message : String(err));
    } finally {
      setAiLoading(false);
    }
  }

  async function handleAddToPortfolio() {
    setAddingPortfolio(true);
    try {
      const created = await apiRequest<{ id: string; code: string }>("/assets", {
        method: "POST",
        body: JSON.stringify({
          code: canonSym,
          name: tickerMeta?.name || canonSym,
          group: tickerMeta?.asset_class || "markets",
          category: tickerMeta?.asset_class || "markets",
          broker_symbols: tickerMeta?.broker_symbols?.length ? tickerMeta.broker_symbols : [canonSym, `${canonSym}c`, `${canonSym}m`],
          news_tags: tickerMeta?.news_keywords?.length ? tickerMeta.news_keywords : [canonSym],
        }),
      });
      setInPortfolio(true);
      notify.success("Добавлено в «Мой портфель»", created.code || canonSym);
      void navigate({ to: "/dashboard/hubs/$code", params: { code: created.code || canonSym } });
    } catch (err) {
      notify.error("Не удалось добавить актив", err instanceof Error ? err.message : String(err));
    } finally {
      setAddingPortfolio(false);
    }
  }

  async function handleDeletePortfolioAsset() {
    if (!hub) return;
    setDeleting(true);
    try {
      await apiRequest(`/assets/${encodeURIComponent(hub.code)}`, { method: "DELETE" });
      notify.success("Актив удалён", hub.code);
      void navigate({ to: "/dashboard/hubs" });
    } catch (err) {
      notify.error("Ошибка удаления", err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  }

  const displayCode = hub?.code || canonSym;
  const displayName = hub?.name || tickerMeta?.name || canonSym;
  const displayClass = hub?.group || tickerMeta?.asset_class || "MARKET";
  const displayPrice = livePrice ?? marketStats?.price ?? null;
  const changePct = marketStats?.change_pct ?? 0;

  const KNOWN_ETFS = new Set([
    "SPY", "QQQ", "VOO", "VTI", "IWM", "DIA", "SCHD", "VYM", "JEPI", "JEPQ",
    "TLT", "IEF", "HYG", "GLD", "SLV", "USO", "XLF", "XLK", "XLE", "XLV", "SMH", "VNQ", "EEM",
  ]);
  const isEtfAsset =
    displayClass.toLowerCase() === "etf" || KNOWN_ETFS.has(canonSym.toUpperCase());

  const dockTabs: Array<{ id: DockTab; label: string }> =
    mode === "portfolio"
      ? [
          { id: "robots", label: `Роботы (${robots.length})` },
          { id: "positions", label: `Открытые позиции (${openPositions.length})` },
          { id: "deals", label: `Сделки (${deals.length})` },
          { id: "news", label: `Новости (${marketNews.length})` },
          { id: "calendar", label: `Календарь (${marketCalendar.length})` },
          { id: "derivatives", label: "Деривативы / COT" },
          { id: "dividends", label: "Дивиденды" },
          ...(isEtfAsset ? [{ id: "etf_holdings" as const, label: "Состав ETF (Holdings)" }] : []),
        ]
      : [
          { id: "news", label: `Новости (${marketNews.length})` },
          { id: "calendar", label: `Календарь (${marketCalendar.length})` },
          { id: "derivatives", label: "Деривативы / COT" },
          { id: "dividends", label: "Дивиденды" },
          ...(isEtfAsset ? [{ id: "etf_holdings" as const, label: "Состав ETF (Holdings)" }] : []),
        ];

  const marketSession = getMarketSessionStatus(displayClass, displayCode);
  const router = useRouter();

  const handleBackNavigation = () => {
    if (typeof window !== "undefined" && window.history.length > 1) {
      router.history.back();
      return;
    }
    const fallback = mode === "portfolio" ? "/portfolio" : "/markets";
    const saved = readSavedRouteFilters(fallback);
    void navigate({
      to: fallback as never,
      search: (Object.keys(saved).length > 0 ? saved : undefined) as never,
    });
  };

  return (
    <TerminalWorkspaceShell
      sideWidth={rightWidth}
      onSideResizeStart={startRightResize}
      dockHeight={dockHeight}
      dockCollapsed={dockCollapsed}
      onDockResizeStart={startDockResize}
      topBar={
        <>
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={handleBackNavigation}
              className="flex size-7 shrink-0 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] transition-colors duration-75 hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              title="Назад (с сохранением фильтров)"
            >
              <ArrowLeft className="size-3.5" />
            </button>

            {/* Clickable Quick Ticker Switcher [Icon BTCUSD v] (Portal-based) */}
            <TerminalDropdown
              open={switcherOpen}
              onOpenChange={setSwitcherOpen}
              align="left"
              widthClassName="w-64 p-1.5"
              trigger={
                <button
                  type="button"
                  onClick={() => setSwitcherOpen((v) => !v)}
                  className="flex items-center gap-2 rounded-[4px] border border-transparent px-1.5 py-1 transition-colors duration-75 hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]"
                  title="Быстрое переключение инструмента"
                >
                  <AssetLogo symbol={displayCode} size={22} />
                  <span className="font-mono text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
                    {displayCode}
                  </span>
                  <ChevronDown className="size-3.5 text-[var(--text-muted)]" />
                </button>
              }
            >
              <input
                autoFocus
                value={switcherQuery}
                onChange={(e) => setSwitcherQuery(e.target.value)}
                placeholder="Перейти к тикеру..."
                className="mb-1.5 h-7 w-full rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-[11px] text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none focus:border-[var(--accent-blue)]"
              />
              <div className="pro-scroll max-h-56 overflow-y-auto">
                {switcherOptions.map((opt) => (
                  <button
                    key={opt.code}
                    type="button"
                    onClick={() => {
                      setSwitcherOpen(false);
                      setSwitcherQuery("");
                      if (mode === "portfolio") {
                        void navigate({ to: "/dashboard/hubs/$code", params: { code: opt.code } });
                      } else {
                        void navigate({ to: "/dashboard/tickers/$symbol", params: { symbol: opt.code } });
                      }
                    }}
                    className="flex w-full items-center justify-between rounded-[2px] px-2 py-1.5 text-left text-[11px] hover:bg-[var(--bg-elevated)]"
                  >
                    <span className="flex items-center gap-2">
                      <AssetLogo symbol={opt.code} size={16} />
                      <span className="font-mono font-semibold text-[var(--text-primary)]">{opt.code}</span>
                    </span>
                    <span className="max-w-[110px] truncate text-[10px] text-[var(--text-muted)]">{opt.name}</span>
                  </button>
                ))}
                {switcherOptions.length === 0 ? (
                  <div className="px-2 py-3 text-center text-[11px] text-[var(--text-muted)]">Ничего не найдено</div>
                ) : null}
              </div>
            </TerminalDropdown>

            <span className="hidden max-w-[140px] truncate text-[12px] text-[var(--text-secondary)] 2xl:inline">
              {displayName}
            </span>
            <span className="hidden shrink-0 rounded-[3px] border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[var(--text-secondary)] sm:inline-block">
              {displayClass}
            </span>

            <div className="mx-0.5 hidden h-5 w-px shrink-0 bg-[var(--border-subtle)] sm:block" />

            {/* Live Price + 24h % + Market Closed / Extended Session Indicator */}
            <div className="flex shrink-0 items-center gap-2 font-mono tabular-nums">
              <span
                className={`rounded-[2px] px-1 text-[15px] font-semibold text-[var(--text-primary)] ${
                  priceFlash === "bull" ? "ht-flash-bull" : priceFlash === "bear" ? "ht-flash-bear" : ""
                }`}
              >
                {displayPrice !== null ? (
                  formatQuotePrice(displayPrice)
                ) : (
                  <span className="inline-block h-3.5 w-16 rounded-[2px] bg-[var(--bg-elevated)] ht-shimmer-bar align-middle" />
                )}
              </span>
              <span
                className={`text-[12px] font-medium ${
                  changePct >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"
                }`}
              >
                {changePct >= 0 ? "+" : ""}
                {changePct.toFixed(2)}%
              </span>
              {!marketSession.isOpen ? (
                <span
                  title={marketSession.detail}
                  className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[4px] border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
                    marketSession.tone === "extended"
                      ? "border-[var(--accent-amber)]/60 bg-[var(--accent-amber)]/15 text-[var(--accent-amber)]"
                      : "border-[var(--bear)]/60 bg-[var(--bear)]/15 text-[var(--bear)]"
                  }`}
                >
                  <span
                    className="h-1.5 w-1.5 rounded-full"
                    style={{
                      backgroundColor:
                        marketSession.tone === "extended" ? "var(--accent-amber)" : "var(--bear)",
                    }}
                  />
                  {marketSession.label}
                </span>
              ) : null}
            </div>

            <div className="mx-1 hidden h-5 w-px shrink-0 bg-[var(--border-subtle)] xl:block" />

            {/* Mode-specific 1-line KPIs or 24h Market Stats */}
            {mode === "portfolio" ? (
              <div className="hidden items-center gap-4 font-mono text-[11px] tabular-nums xl:flex">
                <KpiInline
                  label="Эквити"
                  value={hub ? formatUsd(hub.stats.total_equity_usd, privacyMode) : "—"}
                />
                <KpiInline
                  label="PnL 24ч"
                  value={hub ? formatSignedUsd(hub.stats.pnl_24h_usd ?? 0, privacyMode) : "—"}
                  tone={hub ? ((hub.stats.pnl_24h_usd ?? 0) >= 0 ? "bull" : "bear") : "neutral"}
                />
                <KpiInline
                  label="Win Rate"
                  value={hub ? `${hub.stats.win_rate_pct.toFixed(1)}%` : "—"}
                />
                <KpiInline
                  label="Роботы"
                  value={hub ? `${hub.stats.robots_count}` : "—"}
                />
              </div>
            ) : (
              <div className="hidden items-center gap-4 font-mono text-[11px] tabular-nums xl:flex">
                <KpiInline label="24h High" value={formatQuotePrice(marketStats?.high_24h)} />
                <KpiInline label="24h Low" value={formatQuotePrice(marketStats?.low_24h)} />
                <KpiInline
                  label="24h Vol"
                  value={marketStats?.volume_24h ? formatDynamicVolume(marketStats.volume_24h) : "—"}
                />
                <KpiInline
                  label="Spread"
                  value={
                    marketStats?.spread_bps
                      ? `${marketStats.spread_bps.toFixed(1)} bps`
                      : "—"
                  }
                />
              </div>
            )}
          </div>

          {/* Right Actions */}
          <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
            <button
              type="button"
              onClick={() =>
                useTerminalStore.getState().openAiDrawer(
                  {
                    pageRoute: typeof window !== "undefined" ? window.location.pathname : `/markets/${displayCode}`,
                    entityLabel: displayCode,
                    symbol: displayCode,
                    includePriceForecast: true,
                    initialQuestion: `Сформируй структурированный прогноз движения цены по ${displayCode} (базовый сценарий Intraday / 1–3 дня, уровни поддержки/сопротивления, зоны MT5/VWAP/GEX/COMEX, макро-драйверы и уровень отмены).`,
                    autoRun: true,
                    pageContext: {
                      symbol: displayCode,
                      mode,
                      price: livePrice ?? marketStats?.price ?? 0,
                      change_24h_pct: marketStats?.change_pct ?? 0,
                      high_24h: marketStats?.high_24h ?? 0,
                      low_24h: marketStats?.low_24h ?? 0,
                      spread_bps: marketStats?.spread_bps ?? 0,
                      mtf_confluence: mtfConfluence?.timeframes ?? [],
                      mt5_zones: mt5Zones
                        ? {
                            sell_zone: mt5Zones.sellZone,
                            fair: mt5Zones.fair,
                            mean: mt5Zones.mean,
                            buy_zone: mt5Zones.buyZone,
                          }
                        : undefined,
                      open_positions_count: openPositions.length,
                      robots_count: robots.length,
                    },
                  },
                  "chat",
                )
              }
              className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--accent-blue)]/50 bg-[var(--bg-elevated)] px-2.5 text-[11px] font-medium text-[var(--accent-blue)] transition-colors duration-75 hover:border-[var(--accent-blue)] hover:bg-[var(--accent-blue)] hover:text-white"
              title="Структурированный AI Прогноз движения цены (/ws/ai)"
            >
              <TrendingUp className="size-3 shrink-0" />
              AI Прогноз
            </button>
            <button
              type="button"
              disabled={aiLoading}
              onClick={() => void handleAiBrief()}
              className="inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] transition-colors duration-75 hover:border-[var(--accent-blue)] hover:text-[var(--accent-blue)] disabled:opacity-60"
            >
              {aiLoading ? "Анализ..." : "AI Обзор"}
            </button>

            {mode === "market" ? (
              inPortfolio ? (
                <Link
                  to="/dashboard/hubs/$code"
                  params={{ code: displayCode }}
                  className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--bull)]/40 bg-[var(--bull)]/10 px-2.5 text-[11px] font-medium text-[var(--bull)] transition-colors duration-75 hover:bg-[var(--bull)]/20"
                >
                  <Star className="size-3 shrink-0 fill-current" />
                  В Моих активах
                </Link>
              ) : (
                <button
                  type="button"
                  disabled={addingPortfolio}
                  onClick={() => void handleAddToPortfolio()}
                  className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--accent-blue)] bg-[var(--accent-blue)] px-2.5 text-[11px] font-medium text-white transition-colors duration-75 hover:bg-[var(--accent-blue)]/90 disabled:opacity-60"
                >
                  <Star className="size-3 shrink-0" />
                  {addingPortfolio ? "Добавление…" : "Добавить в Мой портфель"}
                </button>
              )
            ) : (
              <TerminalDropdown
                open={Boolean(menuOpen && hub)}
                onOpenChange={setMenuOpen}
                align="right"
                widthClassName="w-48"
                trigger={
                  <button
                    type="button"
                    onClick={() => setMenuOpen((v) => !v)}
                    className="flex size-7 shrink-0 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] transition-colors duration-75 hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                    title="Действия актива"
                  >
                    <MoreVertical className="size-3.5" />
                  </button>
                }
              >
                {hub ? (
                  <>
                    <Link
                      to="/dashboard/hubs/$code/edit"
                      params={{ code: hub.code }}
                      onClick={() => setMenuOpen(false)}
                      className="flex w-full items-center gap-2 rounded-[2px] px-2 py-1.5 text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
                    >
                      <Pencil className="size-3 text-[var(--text-secondary)]" />
                      Редактировать
                    </Link>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard?.writeText(hub.id);
                        notify.success("UUID скопирован", hub.id);
                        setMenuOpen(false);
                      }}
                      className="flex w-full items-center gap-2 rounded-[2px] px-2 py-1.5 font-mono text-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                      title={hub.id}
                    >
                      <Copy className="size-3" />
                      UUID: {hub.id.slice(0, 8)}...
                    </button>
                    <div className="my-1 h-px bg-[var(--border-subtle)]" />
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        setDeleteOpen(true);
                      }}
                      className="flex w-full items-center gap-2 rounded-[2px] px-2 py-1.5 text-[var(--bear)] hover:bg-[var(--bear)]/10"
                    >
                      <Trash2 className="size-3" />
                      Удалить актив
                    </button>
                  </>
                ) : null}
              </TerminalDropdown>
            )}
          </div>
        </>
      }
      banner={
        aiOpen ? (
          <div className="shrink-0 border-b border-[var(--border-strong)] bg-[var(--bg-panel)] px-3 py-2">
            <div className="mb-1 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-semibold text-[var(--text-primary)]">AI Обзор 24ч — {displayCode}</span>
                {aiModel ? (
                  <span className="rounded-[2px] border border-[var(--border-strong)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                    {aiModel}
                  </span>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => setAiOpen(false)}
                className="flex size-5 items-center justify-center rounded-[2px] text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
              >
                <X className="size-3.5" />
              </button>
            </div>
            <div className="pro-scroll max-h-36 overflow-y-auto whitespace-pre-wrap text-[12px] leading-relaxed text-[var(--text-secondary)]">
              {aiLoading ? "Формирование сводки по рынку и новостям..." : aiText}
            </div>
          </div>
        ) : null
      }
      mainPane={
        <div className="flex h-full min-h-0 flex-col">
          {/* N×M Account Context Switcher + Live MTF Confluence Strip (M5 | M15 | H1 | H4 | D1) */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-1 text-[11px]">
            <div className="flex flex-wrap items-center gap-1">
              {effectiveMode === "portfolio" && hub && hub.accounts.length > 0 ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedAccountId("ALL");
                      setSelectedRobotId(null);
                    }}
                    className={`h-6 rounded-[3px] px-2 font-mono text-[10px] font-semibold transition-colors ${
                      selectedAccountId === "ALL"
                        ? "bg-[var(--accent-blue)] text-white"
                        : "border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    Все счета ({hub.accounts.length})
                  </button>
                  {hub.accounts.map((acc) => {
                    const accRobot = hub.robots.find((r) => r.account_id === acc.id);
                    const isAct = selectedAccountId === acc.id;
                    return (
                      <button
                        key={acc.id}
                        type="button"
                        onClick={() => {
                          setSelectedAccountId(acc.id);
                          setSelectedRobotId(accRobot?.id ?? null);
                        }}
                        className={`h-6 rounded-[3px] px-2 font-mono text-[10px] font-medium transition-colors ${
                          isAct
                            ? "bg-[var(--accent-blue)] text-white"
                            : "border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        #{acc.mt5_login} ({acc.name}){accRobot ? ` · EA #${accRobot.magic_number}` : ""}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    onClick={() => setEpIpcOpen(true)}
                    className="ml-1 h-6 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 font-mono text-[10px] text-[var(--accent-blue)] hover:border-[var(--accent-blue)]"
                    title="Открыть полный инспектор телеметрии ep_ipc"
                  >
                    ep_ipc HUD
                  </button>
                </>
              ) : (
                <span className="font-mono text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                  MTF Confluence
                </span>
              )}
            </div>

            {mtfConfluence && mtfConfluence.timeframes.length > 0 ? (
              <div className="flex items-center gap-1 font-mono text-[10px] tabular-nums">
                <span className="text-[var(--text-muted)]">MTF:</span>
                {mtfConfluence.timeframes.map((tf) => {
                  const isBull = tf.bias === "BULL";
                  const isBear = tf.bias === "BEAR";
                  return (
                    <span
                      key={tf.timeframe}
                      title={`${tf.timeframe}: EMA ${tf.ema_trend} · RSI ${tf.rsi} · ADX ${tf.adx} · ST ${tf.supertrend}`}
                      className={`inline-flex items-center gap-0.5 rounded-[2px] border px-1.5 py-0.5 font-semibold ${
                        isBull
                          ? "border-[var(--bull)]/40 bg-[var(--bull-bg)] text-[var(--bull)]"
                          : isBear
                            ? "border-[var(--bear)]/40 bg-[var(--bear-bg)] text-[var(--bear)]"
                            : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]"
                      }`}
                    >
                      {tf.timeframe} {isBull ? "▲" : isBear ? "▼" : "•"}
                    </span>
                  );
                })}
              </div>
            ) : null}
          </div>

          <div className="min-h-0 flex-1">
            <KLineChartPro
              symbol={displayCode}
              mode={effectiveMode}
              mt5Zones={mt5Zones}
              mt5ZonesSeries={liveZoneSeries}
              latestTick={latestTick}
              feedHealth={feedHealth}
              feedProvider={feedProvider}
              feedLatencyMs={feedLatencyMs}
              onBundleLoaded={handleBundleLoaded}
            />
          </div>

          {/* Full ep_ipc Inspector Modal */}
          <TerminalModal
            open={epIpcOpen}
            onClose={() => setEpIpcOpen(false)}
            title={`Полный ep_ipc инспектор — ${displayCode}`}
            size="lg"
          >
            {hub && hub.robots.length > 0 ? (
              <div className="flex flex-col gap-3">
                {hub.robots
                  .filter((r) => selectedAccountId === "ALL" || r.account_id === selectedAccountId)
                  .map((r) => {
                    const raw = (r.live_state_json || {}) as Record<string, unknown>;
                    const tel = (
                      raw.telemetry && typeof raw.telemetry === "object" ? raw.telemetry : raw
                    ) as Record<string, unknown>;
                    const num = (k: string) => {
                      const v = tel[k] ?? raw[k];
                      return typeof v === "number" && Number.isFinite(v) ? v : null;
                    };
                    const str = (k: string, fb = "—") => {
                      const v = tel[k] ?? raw[k];
                      return v !== undefined && v !== null && String(v).trim() !== "" ? String(v) : fb;
                    };
                    const stUp = String(r.live_status || "RUNNING").toUpperCase();
                    const stRu = stUp.includes("OFF")
                      ? "Отключён"
                      : stUp.includes("PAUSE") || stUp.includes("STOP")
                        ? "На паузе"
                        : stUp.includes("SKIP") || stUp.includes("IDLE")
                          ? "Вне сессии"
                          : "Работает";
                    return (
                      <div
                        key={r.id}
                        className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 font-mono text-[11px] tabular-nums"
                      >
                        <div className="mb-2.5 flex items-center justify-between border-b border-[var(--border-subtle)] pb-1.5">
                          <span className="font-sans text-xs font-semibold text-[var(--text-primary)]">
                            {r.name} (Magic #{r.magic_number}) · #{r.account_login}
                          </span>
                          <span className="rounded-[2px] border border-[var(--bull)]/40 bg-[var(--bull-bg)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--bull)]">
                            {stRu}
                          </span>
                        </div>

                        <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
                          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
                            <div className="mb-1 text-[9.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                              Режим и Ожидание
                            </div>
                            <div className="space-y-1 text-[11px]">
                              <div className="flex justify-between gap-2">
                                <span className="text-[var(--text-muted)]">Режим</span>
                                <span className="font-semibold text-[var(--text-primary)]">{str("regime", stRu)}</span>
                              </div>
                              <div className="flex justify-between gap-2">
                                <span className="text-[var(--text-muted)]">Смещение</span>
                                <span className="text-[var(--text-primary)]">{str("signal_bias")}</span>
                              </div>
                              <div className="flex justify-between gap-2">
                                <span className="text-[var(--text-muted)]">Ожидание</span>
                                <span className="truncate text-[var(--accent-amber)]">
                                  {str("wait_reason", str("day_reason"))}
                                </span>
                              </div>
                            </div>
                          </div>

                          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
                            <div className="mb-1 text-[9.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                              Сигнал и Индикаторы
                            </div>
                            <div className="space-y-1 text-[11px]">
                              <div className="flex justify-between gap-2">
                                <span className="text-[var(--text-muted)]">RSI (M5) / ER (H1)</span>
                                <span className="text-[var(--text-primary)]">
                                  {num("rsi_m5")?.toFixed(1) ?? "—"} / {num("er_h1")?.toFixed(2) ?? "—"}
                                </span>
                              </div>
                              <div className="flex justify-between gap-2">
                                <span className="text-[var(--text-muted)]">VWAP Z / ATR</span>
                                <span className="text-[var(--text-primary)]">
                                  {num("vwap_z")?.toFixed(2) ?? "—"} / {num("atr_val")?.toFixed(2) ?? "—"}
                                </span>
                              </div>
                              <div className="flex justify-between gap-2">
                                <span className="text-[var(--text-muted)]">Спред / BB</span>
                                <span className="text-[var(--text-primary)]">
                                  {num("spread")?.toFixed(1) ?? "—"} / {num("bb_width")?.toFixed(2) ?? "—"}
                                </span>
                              </div>
                            </div>
                          </div>

                          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
                            <div className="mb-1 text-[9.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                              Риск и Баланс
                            </div>
                            <div className="space-y-1 text-[11px]">
                              <div className="flex justify-between gap-2">
                                <span className="text-[var(--text-muted)]">Режим риска</span>
                                <span className="text-[var(--text-primary)]">{str("risk_mode")}</span>
                              </div>
                              <div className="flex justify-between gap-2">
                                <span className="text-[var(--text-muted)]">Work / Bank</span>
                                <span className="text-[var(--text-primary)]">
                                  {num("work_balance") != null ? `$${num("work_balance")!.toFixed(2)}` : "—"} /{" "}
                                  {num("bank_balance") != null ? `$${num("bank_balance")!.toFixed(2)}` : "—"}
                                </span>
                              </div>
                              <div className="flex justify-between gap-2">
                                <span className="text-[var(--text-muted)]">Day PnL / DD%</span>
                                <span
                                  style={{
                                    color:
                                      (num("day_pnl") ?? 0) > 0
                                        ? "var(--bull)"
                                        : (num("day_pnl") ?? 0) < 0
                                          ? "var(--bear)"
                                          : "var(--text-primary)",
                                  }}
                                >
                                  {num("day_pnl") != null
                                    ? `${num("day_pnl")! >= 0 ? "+" : "-"}$${Math.abs(num("day_pnl")!).toFixed(2)}`
                                    : "—"}{" "}
                                  / {num("dd_pct") != null ? `${num("dd_pct")!.toFixed(2)}%` : "—"}
                                </span>
                              </div>
                            </div>
                          </div>
                        </div>

                        <details className="mt-2 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1">
                          <summary className="cursor-pointer select-none font-sans text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)]">
                            Показать сырой JSON
                          </summary>
                          <pre className="mt-1.5 max-h-[200px] overflow-auto whitespace-pre-wrap text-[10px] text-[var(--text-secondary)]">
                            {JSON.stringify(raw, null, 2)}
                          </pre>
                        </details>
                      </div>
                    );
                  })}
              </div>
            ) : (
              <div className="py-6 text-center text-xs text-[var(--text-muted)]">
                Нет активной телеметрии ep_ipc по этому активу
              </div>
            )}
          </TerminalModal>
        </div>
      }
      sidePane={
        <MicrostructurePanel
          symbol={displayCode}
          initialPrice={displayPrice}
          latestTick={latestTick}
          latestOrderbook={latestOrderbook}
          liquidations={liquidations}
          feedHealth={feedHealth}
          feedProvider={feedProvider}
          feedLatencyMs={feedLatencyMs}
        />
      }
      strip={
        effectiveMode === "portfolio" ? (
          <div className="flex h-9 shrink-0 items-center gap-2 overflow-x-auto border-t border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 font-mono text-[11px] tabular-nums">
            <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              MT5 EA ({robots.length})
            </span>
            <div className="h-3.5 w-px shrink-0 bg-[var(--border-subtle)]" />
            {robots.length === 0 ? (
              <span className="text-[11px] text-[var(--text-muted)]">
                Активных роботов по {displayCode} не обнаружено (автоподключение через /ws/account)
              </span>
            ) : (
              robots.map((r) => {
                const isSelected = activeRobot?.id === r.id;
                const rsi = extractTelemetryNum(r.live_state_json, "rsi_m5");
                const er = extractTelemetryNum(r.live_state_json, "er_h1");
                const dayPnl = extractTelemetryNum(r.live_state_json, "day_pnl");
                const statusUpper = (r.live_status || "RUNNING").toUpperCase();
                const isRunning = statusUpper.includes("RUN") || statusUpper.includes("ACTIVE");
                return (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => {
                      setSelectedRobotId(r.id);
                      setDockTab("robots");
                      setDockCollapsed(false);
                    }}
                    className={`inline-flex h-6 shrink-0 items-center gap-2 rounded-[3px] border px-2 transition-colors duration-75 ${
                      isSelected
                        ? "border-[var(--accent-blue)] bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <span
                      className={`inline-block size-1.5 rounded-full ${
                        isRunning ? "bg-[var(--bull)]" : "bg-[var(--accent-amber)]"
                      }`}
                    />
                    <span className="font-semibold text-[var(--text-primary)]">
                      {r.name.includes(String(r.magic_number)) ? r.name : `${r.name} #${r.magic_number}`}
                    </span>
                    <span className="text-[var(--text-muted)]">
                      ({r.symbol || displayCode}
                      {r.account_login ? ` · MT5 ${r.account_login}` : ""} · {statusUpper}
                      {r.seq ? ` · seq #${r.seq}` : ""} · {formatRelativeAge(r.updated_at_utc || r.last_heartbeat_at)})
                    </span>
                    {rsi !== null ? <span className="text-[var(--text-secondary)]">RSI {rsi.toFixed(1)}</span> : null}
                    {er !== null ? <span className="text-[var(--text-secondary)]">ER {er.toFixed(2)}</span> : null}
                    {dayPnl !== null ? (
                      <span className={dayPnl >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}>
                        {formatSignedUsd(dayPnl, privacyMode)}
                      </span>
                    ) : null}
                  </button>
                );
              })
            )}
          </div>
        ) : null
      }
      bottomDock={
        <>
          {/* Dock Tab Bar (36px) */}
          <div className="flex h-9 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3">
          <div className="flex h-full items-center gap-4 overflow-x-auto">
            {dockTabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setDockTab(tab.id);
                  setDockCollapsed(false);
                }}
                className={`flex h-full shrink-0 items-center border-b-2 text-[11px] font-medium transition-colors duration-75 ${
                  dockTab === tab.id && !dockCollapsed
                    ? "border-[var(--accent-blue)] text-[var(--text-primary)]"
                    : "border-transparent text-[var(--text-muted)] hover:text-[var(--text-secondary)]"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setDockCollapsed((v) => !v)}
            className="flex size-6 items-center justify-center rounded-[3px] text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            title={dockCollapsed ? "Развернуть нижнюю панель" : "Свернуть нижнюю панель"}
          >
            {dockCollapsed ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
          </button>
        </div>

        {/* Dock Content */}
        {!dockCollapsed ? (
          <div className="pro-scroll min-h-0 flex-1 overflow-auto bg-[var(--bg-canvas)]">
            {dockTab === "robots" && mode === "portfolio" ? (
              <div className="flex flex-col">
                {activeRobot ? (() => {
                  const ast = activeRobot.live_state_json ?? {};
                  const aZones = (ast.zones && typeof ast.zones === "object" ? ast.zones : {}) as Record<string, unknown>;
                  const hbTs = Date.parse(activeRobot.updated_at_utc || activeRobot.last_heartbeat_at || "");
                  const ageSec = Number.isNaN(hbTs) ? 99999 : Math.max(0, Math.floor((Date.now() - hbTs) / 1000));
                  const stUp = String(activeRobot.live_status || "").toUpperCase();
                  const isPaused = stUp.includes("PAUSE") || stUp.includes("OFF") || stUp.includes("STOP");
                  const isOffline = !activeRobot.is_active || ageSec > 60 || stUp.includes("OFF");
                  const isStale = !isOffline && ageSec > 15;
                  const hudStatus = isOffline
                    ? { label: "Отключён", color: "var(--bear)" }
                    : isPaused
                      ? { label: "На паузе", color: "var(--accent-amber)" }
                      : isStale
                        ? { label: `Задержка (${ageSec}с)`, color: "var(--accent-amber)" }
                        : { label: "Подключён", color: "var(--bull)" };
                  return (
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-1.5 text-[10px] tabular-nums">
                      <span className="font-semibold text-[var(--text-primary)]">
                        HUD · {activeRobot.name}
                      </span>
                      <span
                        className="rounded-[3px] border px-1.5 py-0.5 font-semibold"
                        style={{ borderColor: hudStatus.color, color: hudStatus.color }}
                      >
                        ● {hudStatus.label}
                      </span>
                      {aZones.sell != null ? (
                        <span className="text-[var(--text-secondary)]">
                          Sell <strong className="text-[var(--bear)]">{Number(aZones.sell).toFixed(2)}</strong>
                        </span>
                      ) : null}
                      {aZones.fair != null ? (
                        <span className="text-[var(--text-secondary)]">
                          Fair <strong className="text-[var(--text-primary)]">{Number(aZones.fair).toFixed(2)}</strong>
                        </span>
                      ) : null}
                      {aZones.buy != null ? (
                        <span className="text-[var(--text-secondary)]">
                          Buy <strong className="text-[var(--bull)]">{Number(aZones.buy).toFixed(2)}</strong>
                        </span>
                      ) : null}
                      {ast.wait_reason || ast.day_reason ? (
                        <span className="truncate text-[var(--accent-amber)]">
                          Причина: {String(ast.wait_reason ?? ast.day_reason)}
                        </span>
                      ) : null}
                    </div>
                  );
                })() : null}
              <table className="w-full border-collapse text-[11px]">
                <thead className="sticky top-0 z-10 border-b border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-muted)]">
                  <tr className="h-7">
                    <th className="px-3 text-left font-medium">Робот MT5 / Статус</th>
                    <th className="px-3 text-left font-medium">Режим / Тренд</th>
                    <th className="px-3 text-left font-medium">Условие входа</th>
                    <th className="px-3 text-right font-medium">RSI / ER</th>
                    <th className="px-3 text-right font-medium">Спред / Лот</th>
                    <th className="px-3 text-right font-medium">Сделки / DD%</th>
                    <th className="px-3 text-right font-medium">Work / Bank</th>
                    <th className="px-3 text-right font-medium">Day PnL</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]/60">
                  {robots.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="px-3 py-4 text-center text-[var(--text-muted)]">
                        Нет подключённых роботов для {displayCode}
                      </td>
                    </tr>
                  ) : (
                    robots.map((r) => {
                      const rawSt = (r.live_state_json ?? {}) as Record<string, unknown>;
                      const nestedTel =
                        rawSt.telemetry && typeof rawSt.telemetry === "object"
                          ? (rawSt.telemetry as Record<string, unknown>)
                          : {};
                      const st = { ...rawSt, ...nestedTel };
                      const rsi = extractTelemetryNum(st, "rsi_m5");
                      const er = extractTelemetryNum(st, "er_h1");
                      const spread = extractTelemetryNum(st, "spread");
                      const nextLot = extractTelemetryNum(st, "next_lot");
                      const ddPct = extractTelemetryNum(st, "dd_pct");
                      const dayTrades = extractTelemetryNum(st, "day_trades");
                      const dayWins = extractTelemetryNum(st, "day_wins");
                      const workBal = extractTelemetryNum(st, "work_balance");
                      const bankBal = extractTelemetryNum(st, "bank_balance");
                      const dayPnl = extractTelemetryNum(st, "day_pnl");
                      const regime = String(st.regime ?? r.live_status ?? "Ожидание");
                      const bias = String(st.signal_bias ?? "");
                      const waitReason = String(st.wait_reason ?? st.day_reason ?? "—");
                      const riskMode = String(st.risk_mode ?? "");
                      const label = r.name.includes(String(r.magic_number))
                        ? r.name
                        : `${r.name} #${r.magic_number}`;
                      const hbTs = Date.parse(r.updated_at_utc || r.last_heartbeat_at || "");
                      const ageSec = Number.isNaN(hbTs) ? 99999 : Math.max(0, Math.floor((Date.now() - hbTs) / 1000));
                      const stUp = String(r.live_status || "").toUpperCase();
                      const isOff = !r.is_active || ageSec > 60 || stUp.includes("OFF");
                      const isPaused = !isOff && (stUp.includes("PAUSE") || stUp.includes("STOP"));
                      const isStale = !isOff && !isPaused && ageSec > 15;
                      const stBadge = isOff
                        ? { text: "Отключён", color: "var(--bear)" }
                        : isPaused
                          ? { text: "На паузе", color: "var(--accent-amber)" }
                          : isStale
                            ? { text: "Задержка", color: "var(--accent-amber)" }
                            : { text: "Подключён", color: "var(--bull)" };

                      return (
                        <tr
                          key={r.id}
                          onClick={() => setSelectedRobotId(r.id)}
                          className={`h-9 cursor-pointer transition-colors duration-75 hover:bg-[var(--bg-elevated)] ${
                            activeRobot?.id === r.id ? "bg-[var(--bg-elevated)]/70" : ""
                          }`}
                        >
                          <td className="px-3 text-left font-medium text-[var(--text-primary)]">
                            <div className="flex items-center gap-1.5">
                              <span>{label}</span>
                              <span
                                className="rounded-[3px] border px-1 py-0.2 text-[9px] font-semibold"
                                style={{ borderColor: stBadge.color, color: stBadge.color }}
                              >
                                {stBadge.text}
                              </span>
                            </div>
                            <div className="text-[10px] tabular-nums text-[var(--text-muted)]">
                              {r.symbol}
                              {r.account_login ? ` · MT5 ${r.account_login}` : ""}
                              {r.seq ? ` · seq #${r.seq}` : ""} ·{" "}
                              {formatRelativeAge(r.updated_at_utc || r.last_heartbeat_at)}
                            </div>
                          </td>
                          <td className="px-3 text-left">
                            <div style={{ color: isOff ? "var(--bear)" : isPaused ? "var(--accent-amber)" : "var(--bull)" }}>
                              {isOff ? "OFF" : regime}
                            </div>
                            <div className="text-[10px] text-[var(--text-secondary)]">
                              {bias || "—"}
                              {riskMode ? ` · ${riskMode}` : ""}
                            </div>
                          </td>
                          <td
                            className="max-w-[220px] truncate px-3 text-left text-[10px] text-[var(--text-secondary)]"
                            title={waitReason}
                          >
                            {waitReason}
                          </td>
                          <td className="px-3 text-right font-mono tabular-nums text-[var(--text-primary)]">
                            {rsi !== null ? rsi.toFixed(1) : "—"} / {er !== null ? er.toFixed(2) : "—"}
                          </td>
                          <td className="px-3 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                            {spread !== null ? spread.toFixed(2) : "—"} ·{" "}
                            {nextLot !== null ? `${nextLot.toFixed(2)}L` : "—"}
                          </td>
                          <td className="px-3 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                            {dayTrades !== null ? `${Math.round(dayTrades)} (${Math.round(dayWins ?? 0)}W)` : "—"} ·{" "}
                            {ddPct !== null ? `${ddPct.toFixed(1)}%` : "0.0%"}
                          </td>
                          <td className="px-3 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                            {workBal !== null ? workBal.toFixed(0) : "—"} /{" "}
                            {bankBal !== null ? bankBal.toFixed(0) : "0"}
                          </td>
                          <td
                            className={`px-3 text-right font-mono font-semibold tabular-nums ${
                              (dayPnl ?? 0) >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"
                            }`}
                          >
                            {dayPnl !== null ? formatSignedUsd(dayPnl, privacyMode) : "—"}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
              </div>
            ) : dockTab === "positions" && mode === "portfolio" ? (
              <table className="w-full border-collapse text-[11px]">
                <thead className="sticky top-0 z-10 border-b border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-muted)]">
                  <tr className="h-7">
                    <th className="px-3 text-left font-medium">Тикет</th>
                    <th className="px-3 text-left font-medium">Счёт</th>
                    <th className="px-3 text-left font-medium">Символ</th>
                    <th className="px-3 text-left font-medium">Сторона</th>
                    <th className="px-3 text-right font-medium">Лот</th>
                    <th className="px-3 text-right font-medium">Вход</th>
                    <th className="px-3 text-right font-medium">Текущая</th>
                    <th className="px-3 text-right font-medium">SL / TP</th>
                    <th className="px-3 text-right font-medium">PnL (USD)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]/60">
                  {openPositions.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="px-3 py-4 text-center text-[var(--text-muted)]">
                        Нет открытых позиций по {displayCode}
                      </td>
                    </tr>
                  ) : (
                    openPositions.map((p) => (
                      <tr key={p.position_ticket} className="h-8 hover:bg-[var(--bg-elevated)]">
                        <td className="px-3 text-left font-mono text-[var(--text-secondary)]">#{p.position_ticket}</td>
                        <td className="px-3 text-left text-[var(--text-primary)]">{p.account_name}</td>
                        <td className="px-3 text-left font-mono text-[var(--text-primary)]">{p.symbol}</td>
                        <td
                          className={`px-3 text-left font-mono font-semibold ${
                            p.side.toUpperCase() === "BUY" ? "text-[var(--bull)]" : "text-[var(--bear)]"
                          }`}
                        >
                          {p.side}
                        </td>
                        <td className="px-3 text-right font-mono tabular-nums text-[var(--text-primary)]">
                          {p.volume.toFixed(2)}
                        </td>
                        <td className="px-3 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                          {formatQuotePrice(p.open_price)}
                        </td>
                        <td className="px-3 text-right font-mono tabular-nums text-[var(--text-primary)]">
                          {formatQuotePrice(p.current_price)}
                        </td>
                        <td className="px-3 text-right font-mono tabular-nums text-[var(--text-muted)]">
                          {p.sl > 0 ? formatQuotePrice(p.sl) : "—"} / {p.tp > 0 ? formatQuotePrice(p.tp) : "—"}
                        </td>
                        <td
                          className={`px-3 text-right font-mono font-semibold tabular-nums ${
                            p.profit_usd >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"
                          }`}
                        >
                          {formatSignedUsd(p.profit_usd, privacyMode)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            ) : dockTab === "deals" && mode === "portfolio" ? (
              <table className="w-full border-collapse text-[11px]">
                <thead className="sticky top-0 z-10 border-b border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-muted)]">
                  <tr className="h-7">
                    <th className="px-3 text-left font-medium">Время (UTC)</th>
                    <th className="px-3 text-left font-medium">Символ</th>
                    <th className="px-3 text-left font-medium">Сторона</th>
                    <th className="px-3 text-right font-medium">Объём</th>
                    <th className="px-3 text-right font-medium">Цена</th>
                    <th className="px-3 text-right font-medium">Net PnL (USD)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]/60">
                  {deals.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-3 py-4 text-center text-[var(--text-muted)]">
                        История сделок по {displayCode} пуста
                      </td>
                    </tr>
                  ) : (
                    deals.map((d) => (
                      <tr key={d.id} className="h-8 hover:bg-[var(--bg-elevated)]">
                        <td className="px-3 text-left font-mono text-[var(--text-secondary)]">
                          {formatTerminalDateTime(d.timestamp)}
                        </td>
                        <td className="px-3 text-left font-mono text-[var(--text-primary)]">{d.symbol}</td>
                        <td
                          className={`px-3 text-left font-mono font-semibold ${
                            d.side.toUpperCase() === "BUY" ? "text-[var(--bull)]" : "text-[var(--bear)]"
                          }`}
                        >
                          {d.side} {d.entry ? `(${d.entry})` : ""}
                        </td>
                        <td className="px-3 text-right font-mono tabular-nums text-[var(--text-primary)]">
                          {d.volume.toFixed(2)}
                        </td>
                        <td className="px-3 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                          {formatQuotePrice(d.price)}
                        </td>
                        <td
                          className={`px-3 text-right font-mono font-semibold tabular-nums ${
                            d.net_profit_usd >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"
                          }`}
                        >
                          {formatSignedUsd(d.net_profit_usd, privacyMode)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            ) : dockTab === "news" ? (
              <table className="w-full border-collapse text-[11px]">
                <thead className="sticky top-0 z-10 border-b border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-muted)]">
                  <tr className="h-7">
                    <th className="px-3 text-left font-medium">Время</th>
                    <th className="px-3 text-left font-medium">Источник</th>
                    <th className="px-3 text-left font-medium">Заголовок</th>
                    <th className="px-3 text-right font-medium">Тон</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]/60">
                  {marketNews.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="px-3 py-4 text-center text-[var(--text-muted)]">
                        Нет свежих новостей по {displayCode}
                      </td>
                    </tr>
                  ) : (
                    marketNews.map((n) => (
                      <tr key={n.id} className="h-8 hover:bg-[var(--bg-elevated)]">
                        <td className="whitespace-nowrap px-3 text-left font-mono text-[var(--text-muted)]">
                          {formatTerminalDateTime(n.published_at)}
                        </td>
                        <td className="whitespace-nowrap px-3 text-left font-mono text-[var(--text-secondary)]">
                          {n.source}
                        </td>
                        <td className="px-3 text-left text-[var(--text-primary)]">{n.title}</td>
                        <td
                          className={`whitespace-nowrap px-3 text-right font-mono uppercase ${
                            n.sentiment === "bullish"
                              ? "text-[var(--bull)]"
                              : n.sentiment === "bearish"
                                ? "text-[var(--bear)]"
                                : "text-[var(--text-muted)]"
                          }`}
                        >
                          {n.sentiment}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            ) : dockTab === "calendar" ? (
              <table className="w-full border-collapse text-[11px]">
                <thead className="sticky top-0 z-10 border-b border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-muted)]">
                  <tr className="h-7">
                    <th className="px-3 text-left font-medium">Время</th>
                    <th className="px-3 text-left font-medium">Валюта</th>
                    <th className="px-3 text-left font-medium">Событие</th>
                    <th className="px-3 text-right font-medium">Факт</th>
                    <th className="px-3 text-right font-medium">Прогноз</th>
                    <th className="px-3 text-right font-medium">Пред.</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]/60">
                  {marketCalendar.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-3 py-4 text-center text-[var(--text-muted)]">
                        Ближайших макрособытий не найдено
                      </td>
                    </tr>
                  ) : (
                    marketCalendar.map((ev) => (
                      <tr key={ev.id} className="h-8 hover:bg-[var(--bg-elevated)]">
                        <td className="whitespace-nowrap px-3 text-left font-mono text-[var(--text-muted)]">
                          {formatTerminalDateTime(ev.event_time)}
                        </td>
                        <td className="px-3 text-left font-mono font-semibold text-[var(--accent-amber)]">
                          {ev.currency}
                        </td>
                        <td className="px-3 text-left text-[var(--text-primary)]">{ev.title}</td>
                        <td className="px-3 text-right font-mono tabular-nums text-[var(--text-primary)]">
                          {ev.actual || "—"}
                        </td>
                        <td className="px-3 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                          {ev.forecast || "—"}
                        </td>
                        <td className="px-3 text-right font-mono tabular-nums text-[var(--text-muted)]">
                          {ev.previous || "—"}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            ) : dockTab === "derivatives" ? (
              <div className="flex flex-col gap-2 px-3 py-2 font-mono text-[11px] tabular-nums">
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-[var(--border-subtle)] pb-1.5">
                  <span className="font-semibold text-[var(--text-primary)]">
                    Деривативы / Институциональные данные — {displayCode}
                  </span>
                  <span className="max-w-full break-words text-[10px] text-[var(--text-muted)]">
                    Источники: {derivativesData?.sources?.length ? derivativesData.sources.join(" · ") : "Загрузка..."}
                  </span>
                </div>

                {derivativesData?.kind === "crypto" ? (
                  <div className="grid grid-cols-2 gap-2 py-2 sm:grid-cols-5">
                    <KpiInline
                      label="Open Interest"
                      value={
                        derivativesData.metrics.open_interest
                          ? formatDynamicVolume(derivativesData.metrics.open_interest)
                          : "—"
                      }
                    />
                    <KpiInline
                      label="Funding Rate"
                      value={
                        derivativesData.metrics.funding_rate_pct !== undefined
                          ? `${derivativesData.metrics.funding_rate_pct >= 0 ? "+" : ""}${derivativesData.metrics.funding_rate_pct.toFixed(4)}%`
                          : "—"
                      }
                      tone={(derivativesData.metrics.funding_rate_pct ?? 0) >= 0 ? "bull" : "bear"}
                    />
                    <KpiInline
                      label="Mark Price"
                      value={formatQuotePrice(derivativesData.metrics.mark_price)}
                    />
                    <KpiInline
                      label="Index Price"
                      value={formatQuotePrice(derivativesData.metrics.index_price)}
                    />
                    <KpiInline
                      label="Deribit HV"
                      value={
                        derivativesData.metrics.deribit_hv_pct
                          ? `${derivativesData.metrics.deribit_hv_pct.toFixed(1)}%`
                          : "—"
                      }
                    />
                  </div>
                ) : (
                  <div className="grid grid-cols-1 gap-2 py-1.5 md:grid-cols-2">
                    <div className="rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2">
                      <div className="mb-1 flex items-center justify-between text-[10px] text-[var(--text-muted)]">
                        <span>CFTC COT Positioning</span>
                        <span>{derivativesData?.cot?.report_date || "—"}</span>
                      </div>
                      {derivativesData?.cot ? (
                        <div className="grid grid-cols-3 gap-2">
                          <KpiInline
                            label="Funds Net"
                            value={derivativesData.cot.noncomm_net.toLocaleString("en-US")}
                            tone={derivativesData.cot.noncomm_net >= 0 ? "bull" : "bear"}
                          />
                          <KpiInline
                            label="Comm Net"
                            value={derivativesData.cot.comm_net.toLocaleString("en-US")}
                            tone={derivativesData.cot.comm_net >= 0 ? "bull" : "bear"}
                          />
                          <KpiInline
                            label="Open Interest"
                            value={derivativesData.cot.open_interest.toLocaleString("en-US")}
                          />
                        </div>
                      ) : (
                        <div className="text-[10px] text-[var(--text-muted)]">Нет отчёта CFTC для {displayCode}</div>
                      )}
                    </div>

                    <div className="rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2">
                      <div className="mb-1 text-[10px] text-[var(--text-muted)]">U.S. Treasury Yields (Fiscal Data)</div>
                      {derivativesData?.treasury?.length ? (
                        <div className="space-y-0.5 text-[10px]">
                          {derivativesData.treasury.slice(0, 3).map((t) => (
                            <div key={t.security} className="flex items-center justify-between">
                              <span className="truncate text-[var(--text-secondary)]">{t.security}</span>
                              <span className="font-semibold text-[var(--text-primary)]">{t.rate_pct.toFixed(3)}%</span>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="text-[10px] text-[var(--text-muted)]">Загрузка доходностей США...</div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            ) : dockTab === "dividends" ? (
              <div className="p-2">
                <DividendDetailCard symbol={canonSym} compact />
              </div>
            ) : dockTab === "etf_holdings" ? (
              <EtfHoldingsPanel symbol={canonSym} />
            ) : null}
          </div>
        ) : null}
        </>
      }
      overlays={
        <ConfirmDialog
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          title="Удалить актив из «Моего портфеля»?"
          description={`${displayCode} — ${displayName}`}
          loading={deleting}
          onConfirm={handleDeletePortfolioAsset}
        />
      }
    />
  );
}

function KpiInline({
  label,
  value,
  tone = "neutral",
}: {
  label: string;
  value: string;
  tone?: "bull" | "bear" | "neutral";
}) {
  const color =
    tone === "bull" ? "text-[var(--bull)]" : tone === "bear" ? "text-[var(--bear)]" : "text-[var(--text-primary)]";
  return (
    <div className="flex flex-col leading-tight">
      <span className="text-[10px] text-[var(--text-muted)]">{label}</span>
      <span className={`font-mono text-[12px] font-semibold tabular-nums ${color}`}>{value}</span>
    </div>
  );
}
