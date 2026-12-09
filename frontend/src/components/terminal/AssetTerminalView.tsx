import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import {
  type AssetOptionInspectionPayload,
  AssetOptionsPanel,
  OptionContractInspector,
} from "@/components/terminal/AssetOptionsPanel";
import { EtfHoldingsPanel } from "@/components/terminal/EtfHoldingsPanel";
import { ExecutableLiquidityPanel } from "@/components/terminal/ExecutableLiquidityPanel";
import { navigateBackWithState } from "@/hooks/usePersistedRouteFilters";
import {
  ArrowLeft,
  ChevronDown,
  Copy,
  Maximize2,
  Minimize2,
  MoreVertical,
  Pencil,
  Star,
  Trash2,
  X,
} from "lucide-react";

import {
  IconButton,
  type MultiChartSlotLayout,
  PageTabs,
  PanelHeader,
  useWorkspaceLayout,
  type ViewMode,
  type WorkspacePanelConfig,
  WorkspaceToolbar,
} from "@/design-system";
import type { WorkspaceFocusTarget } from "@/framework/templates/TerminalWorkspaceShell";

import { formatSignedUsd, formatUsd } from "@/components/m5/chart-indicators";
import {
  ChartCell,
  type ChartCellConfig,
  type ChartTimeframe,
  type CrosshairSyncEvent,
  type ZoomSyncEvent,
} from "@/components/multichart/ChartCell";
import {
  filterRoundTripDeals,
  formatDealsCounterLabel,
} from "@/components/terminal/asset-deals-sync";
import {
  type ChartBundleResponse,
  type ChartMarketStats,
  type ChartProviderOption,
  KLineChartPro,
  type Mt5ZoneLevels,
} from "@/components/terminal/KLineChartPro";
import {
  formatDynamicVolume,
  MicrostructurePanel,
  type TicksApiResponse,
} from "@/components/terminal/MicrostructurePanel";
import {
  formatTradePrice,
  type RoundTripTrade,
  TradeExecutionInspector,
} from "@/components/terminal/TradeExecutionInspector";
import { DataTable, type DataTableColumn, SplitViewInspector, TableSkeleton, TerminalModal, TerminalSkeleton } from "@/components/core";
import { formatAccountLabel } from "@/lib/account-label";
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
  useMarketStream,
} from "@/framework/use-market-stream";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";

import { RobotHud, type PortfolioRobotRow } from "./RobotTelemetryHud";
import {
  extractTelemetryNum,
  formatCleanTimeframe,
  formatCleanVersion,
  freshnessLabel,
  isStaleEaAge,
  telemetryAge,
  telemetryFields,
} from "./robot-telemetry";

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
  point?: number;
  sl: number;
  tp: number;
  profit_usd: number;
  open_time: number;
}

interface NewsRow {
  id: string;
  title: string;
  source: string;
  sentiment: string;
  is_breaking?: boolean;
  impact_score?: number;
  verification_count?: number;
  verified_source_count?: number;
  published_at: string;
  url?: string;
  summary?: string;
  content?: string;
  asset_tags?: string[];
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
  description?: string;
  country?: string;
}

type AssetSideInspector =
  | { kind: "robot"; robotId: string }
  | { kind: "position"; position: OpenPositionRow }
  | { kind: "trade"; trade: RoundTripTrade }
  | { kind: "news"; item: NewsRow }
  | { kind: "calendar"; event: CalendarRow }
  | { kind: "option"; data: AssetOptionInspectionPayload }
  | null;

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

type DockTab =
  | "robots"
  | "positions"
  | "deals"
  | "liquidity"
  | "news"
  | "calendar"
  | "derivatives"
  | "dividends"
  | "etf_holdings"
  | "options";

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
const DEFAULT_ASSET_WORKSPACE_PANELS: WorkspacePanelConfig[] = [
  { id: "watchlist", label: "Watchlist", visible: false, size: 224, defaultSize: 224, minSize: 196, maxSize: 340 },
  { id: "microstructure", label: "DOM / Tick Tape", visible: true, size: 296, defaultSize: 296, minSize: 268, maxSize: 460 },
  { id: "dock", label: "Позиции и данные", visible: true, size: 188, defaultSize: 188, minSize: 140, maxSize: 420 },
];

export function AssetTerminalView({ symbol, mode }: AssetTerminalViewProps) {
  const navigate = useNavigate();
  const privacyMode = useTerminalStore((s) => s.privacyMode);
  const canonSym = useMemo(() => canonicalMarketSymbol(symbol), [symbol]);

  // Centralized Workspace Manager (MD §12): Watchlist / DOM / Dock hide, resize, Single/Split/Multi, Focus & Named Presets
  const workspace = useWorkspaceLayout(
    { userId: "default", pageKey: `asset-terminal-${mode}`, windowId: "main" },
    DEFAULT_ASSET_WORKSPACE_PANELS,
    "split",
  );
  const watchlistPanel = workspace.state.panels.find((p) => p.id === "watchlist");
  const microPanel = workspace.state.panels.find((p) => p.id === "microstructure");
  const dockPanel = workspace.state.panels.find((p) => p.id === "dock");
  const [watchlistFilter, setWatchlistFilter] = useState("");

  // Resizable cockpit layout persisted in localStorage + Workspace store
  const [leftWidth, setLeftWidth] = useState<number>(() => watchlistPanel?.size ?? 224);
  const [rightWidth, setRightWidth] = useState<number>(() =>
    microPanel?.size ?? readNumStorage(LS_RIGHT_W, 296, 268, 460),
  );
  const [dockHeight, setDockHeight] = useState<number>(() =>
    dockPanel?.size ?? readNumStorage(LS_DOCK_H, 188, 140, 420),
  );
  const [dockCollapsed, setDockCollapsed] = useState(false);

  useEffect(() => {
    if (watchlistPanel?.size) setLeftWidth(watchlistPanel.size);
    if (microPanel?.size) setRightWidth(microPanel.size);
    if (dockPanel?.size) setDockHeight(dockPanel.size);
  }, [watchlistPanel?.size, microPanel?.size, dockPanel?.size]);

  useEffect(() => {
    if (!workspace.state.focusedPanelId) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") workspace.focusPanel(null);
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [workspace.state.focusedPanelId, workspace.focusPanel]);

  const handleWorkspaceModeChange = useCallback(
    (nextMode: ViewMode) => {
      workspace.setMode(nextMode);
      workspace.focusPanel(null);
      if (nextMode === "single") {
        workspace.togglePanel("watchlist", false);
        workspace.togglePanel("microstructure", false);
        workspace.togglePanel("dock", false);
      } else if (nextMode === "split") {
        workspace.togglePanel("watchlist", false);
        workspace.togglePanel("microstructure", true);
        workspace.togglePanel("dock", true);
      } else if (nextMode === "multi") {
        workspace.togglePanel("watchlist", true);
        workspace.togglePanel("microstructure", true);
        workspace.togglePanel("dock", true);
      }
    },
    [workspace],
  );

  // Domain state
  const [hub, setHub] = useState<AssetHubDetail | null>(null);
  const [tickerMeta, setTickerMeta] = useState<MarketTickerMeta | null>(null);
  const [deals, setDeals] = useState<RoundTripTrade[]>([]);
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
      oi_change?: number | null;
      noncomm_long: number;
      noncomm_short: number;
      noncomm_net: number;
      noncomm_net_change?: number | null;
      comm_long?: number;
      comm_short?: number;
      comm_net: number;
      comm_net_change?: number | null;
    } | null;
    treasury: Array<{ security: string; rate_pct: number; date: string }>;
  } | null>(null);

  // Synchronous data-source state (single source across Chart, DOM, Tick Chart, and Header Quote)
  const [selectedProvider, setSelectedProvider] = useState<string>("");
  const [sourceSwitchKey, setSourceSwitchKey] = useState<number>(0);
  const [sourceSwitching, setSourceSwitching] = useState<boolean>(false);
  const sourceSwitchingRef = useRef<boolean>(false);
  sourceSwitchingRef.current = sourceSwitching;

  // Zero-rerender live market WS refs (direct DOM price, %, equity & floating PnL updates)
  const [liquidations, setLiquidations] = useState<MarketLiquidationEvent[]>([]);
  const livePriceRef = useRef<number | null>(null);
  const prevPriceRef = useRef<number | null>(null);
  const priceSpanRef = useRef<HTMLSpanElement | null>(null);
  const changeSpanRef = useRef<HTMLSpanElement | null>(null);
  const equitySpanRef = useRef<HTMLSpanElement | null>(null);
  const floatingSpanRef = useRef<HTMLSpanElement | null>(null);
  const basePriceRef = useRef<number | null>(null);
  const hubLiveRef = useRef<AssetHubDetail | null>(null);
  hubLiveRef.current = hub;
  const privacyModeRef = useRef<boolean>(privacyMode);
  privacyModeRef.current = privacyMode;
  const priceFlashTimerRef = useRef<number | null>(null);

  useEffect(() => {
    livePriceRef.current = null;
    prevPriceRef.current = null;
    basePriceRef.current = null;
    return () => {
      if (priceFlashTimerRef.current !== null) {
        window.clearTimeout(priceFlashTimerRef.current);
        priceFlashTimerRef.current = null;
      }
    };
  }, [canonSym]);

  // UI controls
  const [selectedRobotId, setSelectedRobotId] = useState<string | null>(null);
  const [sideInspector, setSideInspector] = useState<AssetSideInspector>(null);
  const [optionsCount, setOptionsCount] = useState<number | null>(null);
  const [selectedAccountId, setSelectedAccountId] = useState<string>("ALL");

  useEffect(() => {
    setSideInspector(null);
    setOptionsCount(null);
  }, [canonSym]);

  useEffect(() => {
    if (!sideInspector) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSideInspector(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [sideInspector]);
  const [epIpcOpen, setEpIpcOpen] = useState(false);
  const [mtfConfluence, setMtfConfluence] = useState<{
    overall: string;
    timeframes: Array<{ timeframe: string; bias: string; rsi: number; adx: number; ema_trend: string; supertrend: string }>;
  } | null>(null);
  const readDealDeepLink = useCallback(() => {
    if (typeof window === "undefined") {
      return { tab: "" as string, dealId: "", ticket: "" };
    }
    const qs = new URLSearchParams(window.location.search);
    const tab = (qs.get("tab") || "").trim().toLowerCase();
    const dealId = (qs.get("dealId") || qs.get("deal_id") || "").trim();
    const ticket = (qs.get("ticket") || qs.get("position") || "").trim();
    return { tab, dealId, ticket };
  }, []);

  const [dockTab, setDockTab] = useState<DockTab>(() => {
    const { tab, dealId, ticket } = readDealDeepLink();
    if (dealId || ticket || tab === "deals") return "deals";
    if (tab === "robots" || tab === "positions" || tab === "news" || tab === "calendar" || tab === "derivatives" || tab === "dividends" || tab === "etf_holdings" || tab === "options") {
      return tab;
    }
    return mode === "portfolio" ? "robots" : "news";
  });
  const pendingDealFocusRef = useRef<{ dealId: string; ticket: string; fetchedFallback?: boolean } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [switcherQuery, setSwitcherQuery] = useState("");
  const [switcherOptions, setSwitcherOptions] = useState<Array<{ code: string; name: string; group: string }>>([]);
  const [portfolioWatchlist, setPortfolioWatchlist] = useState<Array<{ code: string; name: string; group: string }>>([]);
  const [watchlistLoading, setWatchlistLoading] = useState(true);
  const [watchlistError, setWatchlistError] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [addingPortfolio, setAddingPortfolio] = useState(false);
  const [inPortfolio, setInPortfolio] = useState(mode === "portfolio");
  const effectiveMode: "portfolio" | "market" =
    mode === "portfolio" || inPortfolio || deals.length > 0 || Boolean(pendingDealFocusRef.current)
      ? "portfolio"
      : "market";

  // Multi View state (reuses MultiChart ChartCell engine — 2, 3, or 4 independent charts)
  const MULTI_STORAGE_KEY = "ht_asset_multi_view_v1";
  const [multiLayout, setMultiLayout] = useState<MultiChartSlotLayout>(() => {
    if (typeof window === "undefined") return "2x1";
    try {
      const saved = JSON.parse(window.localStorage.getItem(MULTI_STORAGE_KEY) || "null") as {
        layout?: MultiChartSlotLayout;
      } | null;
      if (saved?.layout === "2x1" || saved?.layout === "3" || saved?.layout === "2x2") return saved.layout;
    } catch {
      // ignore
    }
    return "2x1";
  });
  const [multiSlots, setMultiSlots] = useState<ChartCellConfig[]>(() => {
    const primarySym = canonicalMarketSymbol(symbol) || symbol.toUpperCase();
    const fallbackSymbols = [primarySym, "USTEC", "US500", "BTCUSD"].map((s, idx) =>
      idx === 0 ? primarySym : s === primarySym ? "XAUUSD" : s,
    );
    if (typeof window !== "undefined") {
      try {
        const saved = JSON.parse(window.localStorage.getItem(MULTI_STORAGE_KEY) || "null") as {
          slots?: ChartCellConfig[];
        } | null;
        if (Array.isArray(saved?.slots) && saved.slots.length >= 2) {
          return saved.slots.slice(0, 4).map((slot, idx) => ({
            id: slot.id || `slot-${idx + 1}`,
            symbol: idx === 0 ? primarySym : slot.symbol || fallbackSymbols[idx] || "USTEC",
            timeframe: slot.timeframe || (idx === 0 ? "M5" : "M15"),
            indicators: Array.isArray(slot.indicators) ? slot.indicators : [],
            showMt5Zones: Boolean(slot.showMt5Zones),
          }));
        }
      } catch {
        // ignore
      }
    }
    return fallbackSymbols.map((sym, idx) => ({
      id: `slot-${idx + 1}`,
      symbol: sym,
      timeframe: (idx === 0 ? "M5" : idx === 1 ? "M15" : idx === 2 ? "H1" : "H4") as ChartTimeframe,
      indicators: [],
      showMt5Zones: idx === 0,
    }));
  });
  const [activeMultiSlotId, setActiveMultiSlotId] = useState<string>("slot-1");
  const [maximizedMultiSlotId, setMaximizedMultiSlotId] = useState<string | null>(null);
  const [multiCrosshairEvent, setMultiCrosshairEvent] = useState<CrosshairSyncEvent | null>(null);
  const [multiZoomEvent, setMultiZoomEvent] = useState<ZoomSyncEvent | null>(null);

  const visibleMultiSlotCount = multiLayout === "2x1" ? 2 : multiLayout === "3" ? 3 : 4;
  const visibleMultiSlots = useMemo(
    () => multiSlots.slice(0, visibleMultiSlotCount),
    [multiSlots, visibleMultiSlotCount],
  );
  const activeMultiSlot = useMemo(
    () => visibleMultiSlots.find((s) => s.id === activeMultiSlotId) ?? visibleMultiSlots[0] ?? null,
    [visibleMultiSlots, activeMultiSlotId],
  );

  // Persist Multi View layout & slots
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(MULTI_STORAGE_KEY, JSON.stringify({ layout: multiLayout, slots: multiSlots }));
    } catch {
      // ignore
    }
  }, [multiLayout, multiSlots]);

  // Keep slot-1 synced when route symbol changes directly
  useEffect(() => {
    const nextSym = canonicalMarketSymbol(symbol) || symbol.toUpperCase();
    setMultiSlots((prev) => {
      if (prev.length === 0) return prev;
      if (prev[0]?.symbol === nextSym) return prev;
      return prev.map((s, idx) => (idx === 0 ? { ...s, symbol: nextSym } : s));
    });
  }, [symbol]);

  // Auto-load authorized portfolio assets for Watchlist panel by default (§3.22)
  useEffect(() => {
    let active = true;
    setWatchlistLoading(true);
    setWatchlistError(null);
    apiRequestPaged<{ code: string; name: string; group?: string; asset_class?: string }>("/assets", 1, 100)
      .then((res) => {
        if (!active) return;
        const seen = new Set<string>();
        const deduped: Array<{ code: string; name: string; group: string }> = [];
        for (const item of res.items ?? []) {
          if (!item?.code) continue;
          const canon = canonicalMarketSymbol(item.code) || item.code.toUpperCase();
          const group = item.group || item.asset_class || "";
          const key = `${canon}::${group.toUpperCase()}`;
          if (seen.has(key)) continue;
          seen.add(key);
          deduped.push({ code: item.code, name: item.name || item.code, group });
        }
        setPortfolioWatchlist(deduped);
        setSwitcherOptions((prev) => (prev.length > 0 ? prev : deduped));
      })
      .catch((err) => {
        if (!active) return;
        setWatchlistError(err instanceof Error ? err.message : "Не удалось загрузить портфель");
      })
      .finally(() => {
        if (active) setWatchlistLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  // Load quick switcher options when dropdown is opened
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

  // Reset dock tab & capture deep-link dealId/ticket if mode or symbol changes
  useEffect(() => {
    const { tab, dealId, ticket } = readDealDeepLink();
    if (dealId || ticket) {
      pendingDealFocusRef.current = { dealId, ticket, fetchedFallback: false };
      setDockTab("deals");
      setDockCollapsed(false);
    } else {
      pendingDealFocusRef.current = null;
      if (tab === "deals" || tab === "robots" || tab === "positions" || tab === "news" || tab === "calendar" || tab === "derivatives" || tab === "dividends" || tab === "etf_holdings" || tab === "options") {
        setDockTab(tab);
      } else {
        setDockTab(mode === "portfolio" ? "robots" : "news");
      }
    }
    setInPortfolio(mode === "portfolio");
    setDerivativesData(null);
  }, [mode, canonSym, readDealDeepLink]);

  // Lazy-load live derivatives / CFTC COT / US Treasury when tab is active (skip if already hydrated from /bootstrap)
  useEffect(() => {
    if (dockTab !== "derivatives" || !canonSym || derivativesData) return;
    let active = true;
    apiRequest<typeof derivativesData>(`/intelligence/derivatives/${encodeURIComponent(canonSym)}`)
      .then((res) => {
        if (active && res) setDerivativesData(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [dockTab, canonSym, derivativesData]);

  const resolvedProviderRef = useRef<string>("");
  resolvedProviderRef.current = marketStats?.provider || "";

  const resolveEffectiveSource = (raw?: string, fallbackResolved?: string): string => {
    const norm = (v?: string): string => {
      const s = (v || "").trim().toLowerCase();
      if (!s || s === "auto") return "auto";
      if (s === "exness" || s.startsWith("mt5")) return "mt5_exness";
      if (s.startsWith("binance")) return "binance";
      if (s.startsWith("capital")) return "capital_com";
      if (s.startsWith("tiingo")) return "tiingo";
      if (s.startsWith("alpaca")) return "alpaca";
      if (s.startsWith("fred")) return "fred";
      return s;
    };
    const p = norm(raw);
    if (p !== "auto") return p;
    const fb = norm(fallbackResolved);
    return fb !== "auto" ? fb : "auto";
  };

  const sourceSwitchTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (sourceSwitchTimerRef.current !== null) {
        window.clearTimeout(sourceSwitchTimerRef.current);
      }
    };
  }, []);

  // Dedicated `/api/v1/ws/market` stream with automatic `unsubscribe` on symbol change / unmount
  const handleProviderChange = useCallback((nextProvider: string, isUserSwitch: boolean) => {
    setSelectedProvider((prevProvider) => {
      if (isUserSwitch) {
        const curEffective = resolveEffectiveSource(prevProvider, resolvedProviderRef.current);
        const nextEffective = resolveEffectiveSource(nextProvider, resolvedProviderRef.current);
        const effectiveChanged =
          curEffective === "auto" ||
          nextEffective === "auto" ||
          curEffective !== nextEffective ||
          prevProvider !== nextProvider;
        if (effectiveChanged) {
          setSourceSwitching(true);
          if (sourceSwitchTimerRef.current !== null) {
            window.clearTimeout(sourceSwitchTimerRef.current);
          }
          sourceSwitchTimerRef.current = window.setTimeout(() => {
            sourceSwitchTimerRef.current = null;
            sourceSwitchingRef.current = false;
            setSourceSwitching(false);
          }, 1500);
          setSourceSwitchKey((k) => k + 1);
          livePriceRef.current = null;
          prevPriceRef.current = null;
          setMarketStats(null);
        }
      }
      return nextProvider;
    });
  }, []);

  const effectiveStreamProvider = useMemo(() => {
    const selNorm = resolveEffectiveSource(selectedProvider);
    // In Auto mode, let backend market_ws_hub's priority stream flow uninterrupted (never lock to stale/REST stats)
    if (selNorm === "auto") return undefined;
    const statsNorm = resolveEffectiveSource(marketStats?.provider);
    const isLiveFallbackWs =
      statsNorm === "mt5_exness" ||
      statsNorm === "binance" ||
      statsNorm === "capital_com" ||
      statsNorm === "tiingo" ||
      statsNorm === "alpaca" ||
      statsNorm === "okx";
    if (isLiveFallbackWs && statsNorm !== selNorm) {
      // Backend fell back from requested provider (e.g. Capital.com or MT5) to an active live WS provider (e.g. Tiingo FX or Binance)
      return statsNorm;
    }
    return selNorm;
  }, [selectedProvider, marketStats?.provider]);

  const { health: feedHealth, provider: feedProvider, latencyMs: feedLatencyMs } = useMarketStream({
    symbol: canonSym,
    provider: effectiveStreamProvider,
    onTick: (tk) => {
      if (sourceSwitchingRef.current) {
        sourceSwitchingRef.current = false;
        setSourceSwitching(false);
      }
      const nextP = tk.price > 0 ? tk.price : tk.bid;
      if (nextP > 0) {
        const prev = prevPriceRef.current;
        prevPriceRef.current = nextP;
        livePriceRef.current = nextP;

        const el = priceSpanRef.current;
        if (el) {
          el.textContent = formatQuotePrice(nextP);
          if (prev !== null && nextP !== prev) {
            el.classList.remove("ht-flash-bull", "ht-flash-bear");
            el.classList.add(nextP > prev ? "ht-flash-bull" : "ht-flash-bear");
            if (priceFlashTimerRef.current !== null) {
              window.clearTimeout(priceFlashTimerRef.current);
            }
            priceFlashTimerRef.current = window.setTimeout(() => {
              priceFlashTimerRef.current = null;
              priceSpanRef.current?.classList.remove("ht-flash-bull", "ht-flash-bear");
            }, 160);
          }
        }
        const chEl = changeSpanRef.current;
        const basePx = basePriceRef.current;
        if (chEl && basePx && basePx > 0) {
          const livePct = ((nextP - basePx) / basePx) * 100;
          chEl.textContent = `${livePct >= 0 ? "+" : ""}${livePct.toFixed(2)}%`;
          chEl.className = `text-[12px] font-medium ${livePct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`;
        }
        // 60 FPS mark-to-market Equity & Floating PnL update in header (0 React re-renders)
        const curHub = hubLiveRef.current;
        if (curHub && (curHub.open_positions?.length ?? 0) > 0 && !privacyModeRef.current) {
          let mtmDeltaUsd = 0;
          for (const pos of curHub.open_positions!) {
            if (canonicalMarketSymbol(pos.symbol) !== canonSym) continue;
            if (!(pos.current_price > 0) || !(pos.open_price > 0)) continue;
            const isBuy = pos.side.toUpperCase() === "BUY";
            const baseDelta = isBuy ? pos.current_price - pos.open_price : pos.open_price - pos.current_price;
            const liveDelta = isBuy ? nextP - pos.open_price : pos.open_price - nextP;
            if (Math.abs(baseDelta) <= 1e-8 || Math.sign(baseDelta) !== Math.sign(pos.profit_usd || 1)) continue;
            const perPointUsd = pos.profit_usd / baseDelta;
            if (!Number.isFinite(perPointUsd) || Math.abs(perPointUsd) >= 1e6) continue;
            mtmDeltaUsd += liveDelta * perPointUsd - pos.profit_usd;
          }
          if (Math.abs(mtmDeltaUsd) >= 0.005) {
            const liveEq = curHub.stats.total_equity_usd + mtmDeltaUsd;
            const liveFl = (curHub.stats.total_floating_pnl_usd ?? 0) + mtmDeltaUsd;
            if (equitySpanRef.current) {
              equitySpanRef.current.textContent = formatUsd(liveEq, false);
            }
            if (floatingSpanRef.current) {
              floatingSpanRef.current.textContent = formatSignedUsd(liveFl, false);
              floatingSpanRef.current.className = `font-mono text-[12px] font-semibold tabular-nums ${
                liveFl >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
              }`;
            }
          }
        }
      }
    },
    onLiquidation: (liq) => {
      setLiquidations((prev) => [liq, ...prev].slice(0, 40));
    },
  });

  // Load initial portfolio or market state via single-request /assets/{symbol}/bootstrap (1 round-trip)
  const [loadingMeta, setLoadingMeta] = useState(true);
  const [dealsLoading, setDealsLoading] = useState(false);
  const [bootstrapLoading, setBootstrapLoading] = useState(true);
  const [bootstrapBars, setBootstrapBars] = useState<ChartBundleResponse | null>(null);
  const [bootstrapProviders, setBootstrapProviders] = useState<ChartProviderOption[] | null>(null);
  const [bootstrapTicks, setBootstrapTicks] = useState<TicksApiResponse | null>(null);
  const metaAbortRef = useRef<AbortController | null>(null);
  const metaSeqRef = useRef<number>(0);

  const loadData = useCallback(async (opts?: { silent?: boolean }) => {
    const silent = Boolean(opts?.silent);
    metaAbortRef.current?.abort();
    const controller = new AbortController();
    metaAbortRef.current = controller;
    const seq = ++metaSeqRef.current;
    const isStale = () => controller.signal.aborted || seq !== metaSeqRef.current;

    if (!silent) {
      setLoadingMeta(true);
      setDealsLoading(false);
      setBootstrapLoading(true);
    }
    try {
      const boot = await apiRequest<{
        symbol: string;
        active_provider?: string;
        providers?: ChartProviderOption[];
        in_portfolio?: boolean;
        asset?: AssetHubDetail | null;
        ticker_meta?: MarketTickerMeta | null;
        bars?: ChartBundleResponse | null;
        ticks?: TicksApiResponse | null;
        deals?: { trades?: RoundTripTrade[]; items?: RoundTripTrade[]; total?: number };
        news?: { items?: NewsRow[]; total?: number };
        calendar?: { items?: CalendarRow[]; total?: number };
        derivatives?: typeof derivativesData;
        mtf_confluence?: typeof mtfConfluence;
        errors?: Record<string, string>;
      }>(
        `/assets/${encodeURIComponent(canonSym)}/bootstrap?timeframe=M5&source=auto&deals_limit=500&page_size=25`,
        { signal: controller.signal },
      );
      if (isStale()) return;

      if (boot.errors?.asset || (mode === "portfolio" && !boot.asset)) {
        throw new Error(boot.errors?.asset || "bootstrap_asset_missing");
      }

      if (Array.isArray(boot.providers) && boot.providers.length > 0) {
        setBootstrapProviders(boot.providers);
      } else {
        setBootstrapProviders(null);
      }
      setBootstrapBars(boot.bars ?? null);
      setBootstrapTicks(boot.ticks ?? null);

      const bootAsset = boot.asset ?? null;
      const isPortfolioAsset = Boolean(
        boot.in_portfolio ||
          (mode === "portfolio" && bootAsset && bootAsset.id && canonicalMarketSymbol(bootAsset.code) === canonSym),
      );
      if (bootAsset && (mode === "portfolio" || isPortfolioAsset)) {
        setHub((previous) => ({
          ...bootAsset,
          robots: (bootAsset.robots ?? []).map((robot) => {
            const live = previous?.robots.find((r) => r.id === robot.id);
            return live && telemetryAge(live.live_state_json, Date.now()) < telemetryAge(robot.live_state_json, Date.now())
              ? live
              : robot;
          }),
        }));
        setInPortfolio(isPortfolioAsset);
      } else {
        setHub(null);
        setInPortfolio(mode === "portfolio");
      }

      if (boot.ticker_meta) {
        setTickerMeta(boot.ticker_meta);
      }
      const rawDeals = boot.deals as
        | { trades?: RoundTripTrade[]; items?: RoundTripTrade[]; total?: number }
        | RoundTripTrade[]
        | undefined;
      const bootTrades = Array.isArray(rawDeals)
        ? rawDeals
        : Array.isArray(rawDeals?.trades) && rawDeals.trades.length > 0
          ? rawDeals.trades
          : Array.isArray(rawDeals?.items)
            ? rawDeals.items
            : [];
      const expectedDealsTotal = Array.isArray(rawDeals) ? rawDeals.length : Number(rawDeals?.total ?? 0);
      if (bootTrades.length > 0) {
        setDeals(bootTrades);
      } else if (boot.errors?.deals || expectedDealsTotal > 0 || isPortfolioAsset) {
        setDealsLoading(true);
        void apiRequest<{ trades?: RoundTripTrade[]; items?: RoundTripTrade[] }>(
          `/journal/trades?symbol=${encodeURIComponent(canonSym)}&period=ALL&sort_by=close_time_msc&sort_dir=desc`,
          { signal: controller.signal },
        )
          .then((dRes) => {
            if (isStale()) return;
            const list = Array.isArray(dRes?.trades)
              ? dRes.trades
              : Array.isArray(dRes?.items)
                ? dRes.items
                : [];
            setDeals(list);
          })
          .catch(() => {
            if (!isStale()) setDeals([]);
          })
          .finally(() => {
            if (!isStale()) setDealsLoading(false);
          });
      } else {
        setDeals([]);
      }
      const bootNews = boot.news?.items ?? bootAsset?.recent_news ?? [];
      setMarketNews(Array.isArray(bootNews) ? bootNews : []);
      const bootCal = boot.calendar?.items ?? bootAsset?.calendar_events ?? [];
      setMarketCalendar(Array.isArray(bootCal) ? bootCal : []);
      if (boot.derivatives) {
        setDerivativesData(boot.derivatives);
      }
      if (boot.mtf_confluence && Array.isArray(boot.mtf_confluence.timeframes)) {
        setMtfConfluence(boot.mtf_confluence);
      }
    } catch {
      if (isStale()) return;
      // Clean fallback to individual endpoints if /bootstrap fails
      setBootstrapBars(null);
      setBootstrapProviders(null);
      setBootstrapTicks(null);
      if (mode === "portfolio") {
        try {
          const [h, dRes] = await Promise.all([
            apiRequest<AssetHubDetail>(`/assets/${encodeURIComponent(canonSym)}`, { signal: controller.signal }),
            apiRequest<{ trades?: RoundTripTrade[] }>(
              `/journal/trades?symbol=${encodeURIComponent(canonSym)}&period=ALL&sort_by=close_time_msc&sort_dir=desc`,
              { signal: controller.signal },
            ).catch(() => ({ trades: [] as RoundTripTrade[] })),
          ]);
          if (isStale()) return;
          setHub((previous) => ({
            ...h,
            robots: h.robots.map((robot) => {
              const live = previous?.robots.find((r) => r.id === robot.id);
              return live && telemetryAge(live.live_state_json, Date.now()) < telemetryAge(robot.live_state_json, Date.now())
                ? live
                : robot;
            }),
          }));
          setDeals(Array.isArray(dRes?.trades) ? dRes.trades : []);
          setMarketNews(h.recent_news ?? []);
          setMarketCalendar(h.calendar_events ?? []);
        } catch (err) {
          if (isStale()) return;
          notify.error("Ошибка загрузки актива", err instanceof Error ? err.message : String(err));
        }
      } else {
        try {
          const [tRes, nRes, cRes] = await Promise.all([
            apiRequest<MarketTickerMeta[]>(`/assets/tickers?q=${encodeURIComponent(canonSym)}&limit=5`, {
              signal: controller.signal,
            }).catch(() => []),
            apiRequest<NewsRow[]>(`/intelligence/news/explore?symbol=${encodeURIComponent(canonSym)}`, {
              signal: controller.signal,
            }).catch(() => []),
            apiRequestPaged<CalendarRow>("/intelligence/calendar", 1, 20).catch(() => ({
              items: [] as CalendarRow[],
            })),
          ]);
          if (isStale()) return;
          const list = Array.isArray(tRes) ? tRes : [];
          const exact = list.find((r) => r.symbol.toUpperCase() === canonSym) ?? list[0] ?? null;
          setTickerMeta(exact);
          setMarketNews(Array.isArray(nRes) ? nRes : []);
          setMarketCalendar(Array.isArray(cRes.items) ? cRes.items : []);
          apiRequest<AssetHubDetail>(`/assets/${encodeURIComponent(canonSym)}`, { signal: controller.signal })
            .then((foundHub) => {
              if (isStale()) return;
              if (foundHub && foundHub.id && canonicalMarketSymbol(foundHub.code) === canonSym) {
                setHub(foundHub);
                setInPortfolio(true);
                void apiRequest<{ trades?: RoundTripTrade[] }>(
                  `/journal/trades?symbol=${encodeURIComponent(canonSym)}&period=ALL&sort_by=close_time_msc&sort_dir=desc`,
                  { signal: controller.signal },
                )
                  .then((dRes) => {
                    if (!isStale()) setDeals(Array.isArray(dRes?.trades) ? dRes.trades : []);
                  })
                  .catch(() => {});
              } else {
                setHub(null);
                setInPortfolio(false);
              }
            })
            .catch(() => {
              if (!isStale()) {
                setHub(null);
                setInPortfolio(false);
              }
            });
        } catch {
          // ignore
        }
      }
      apiRequest<{
        overall: string;
        timeframes: Array<{
          timeframe: string;
          bias: string;
          rsi: number;
          adx: number;
          ema_trend: string;
          supertrend: string;
        }>;
      }>(`/charts/mtf-confluence/${encodeURIComponent(canonSym)}`, { signal: controller.signal })
        .then((res) => {
          if (!isStale() && res && Array.isArray(res.timeframes)) setMtfConfluence(res);
        })
        .catch(() => {});
    } finally {
      if (!isStale()) {
        setLoadingMeta(false);
        setBootstrapLoading(false);
      }
    }
  }, [mode, canonSym]);

  useEffect(() => {
    // Immediate full state reset on symbol/mode change — URL route param is the single source of truth
    setHub(null);
    setTickerMeta(null);
    setDeals([]);
    setMarketNews([]);
    setMarketCalendar([]);
    setMarketStats(null);
    setDerivativesData(null);
    setMtfConfluence(null);
    setBootstrapBars(null);
    setBootstrapProviders(null);
    setBootstrapTicks(null);
    setSelectedRobotId(null);
    setSelectedAccountId("ALL");
    setLiquidations([]);
    livePriceRef.current = null;
    setInPortfolio(mode === "portfolio");
    prevPriceRef.current = null;
    void loadData();
    return () => {
      metaAbortRef.current?.abort();
    };
  }, [loadData, mode]);

  useEffect(() => {
    const resync = () => { void loadData({ silent: true }); };
    window.addEventListener("ht:ws-resync", resync);
    return () => window.removeEventListener("ht:ws-resync", resync);
  }, [loadData]);

  // Resolve deep-linked ?tab=deals&dealId=...&ticket=... into right SplitViewInspector + chart focus
  useEffect(() => {
    const pending = pendingDealFocusRef.current;
    if (!pending) return;

    const findMatch = (list: RoundTripTrade[]) =>
      list.find(
        (d) =>
          (pending.dealId && d.id === pending.dealId) ||
          (pending.ticket && String(d.position_id) === pending.ticket),
      ) ?? null;

    const localMatch = findMatch(deals);
    if (localMatch) {
      pendingDealFocusRef.current = null;
      setDockTab("deals");
      setDockCollapsed(false);
      setSideInspector({ kind: "trade", trade: localMatch });
      return;
    }

    if (loadingMeta || dealsLoading || pending.fetchedFallback) return;
    pending.fetchedFallback = true;

    let active = true;
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await apiRequest<{ trades?: RoundTripTrade[]; items?: RoundTripTrade[] }>(
          `/journal/trades?symbol=${encodeURIComponent(canonSym)}&period=ALL&sort_by=close_time_msc&sort_dir=desc`,
          { signal: controller.signal },
        );
        if (!active) return;
        const list = Array.isArray(res?.trades) ? res.trades : Array.isArray(res?.items) ? res.items : [];
        let found = findMatch(list);
        if (!found && (pending.ticket || pending.dealId)) {
          const qRes = await apiRequest<{ trades?: RoundTripTrade[]; items?: RoundTripTrade[] }>(
            `/journal/trades?period=ALL&q=${encodeURIComponent(pending.ticket || pending.dealId)}`,
            { signal: controller.signal },
          ).catch(() => ({ trades: [] as RoundTripTrade[], items: [] as RoundTripTrade[] }));
          if (!active) return;
          const qList = Array.isArray(qRes?.trades) ? qRes.trades : Array.isArray(qRes?.items) ? qRes.items : [];
          found = findMatch(qList);
        }
        if (found) {
          pendingDealFocusRef.current = null;
          setDeals((prev) => (prev.some((x) => x.id === found.id) ? prev : [found, ...prev]));
          setDockTab("deals");
          setDockCollapsed(false);
          setSideInspector({ kind: "trade", trade: found });
        } else {
          pendingDealFocusRef.current = null;
        }
      } catch {
        if (active) pendingDealFocusRef.current = null;
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, [deals, loadingMeta, dealsLoading, canonSym]);

  // Live `/ws/account` & `/ws/news` telemetry updates (zero polling — updates tables AND tab counts)
  useLiveEvents(
    [
      "snapshot",
      "account_update",
      "positions_update",
      "position_tick",
      "mt5_zones.update",
      "robot_state",
      "robot_telemetry",
      "ea_telemetry_update",
      "trade_event",
      "breaking_news",
      "calendar_alert",
      "entity.changed",
    ],
    (evt) => {
      if (evt.type === "breaking_news" || evt.type === "calendar_alert") {
        // Silent background news refresh — never call loadData() which flashes the entire terminal & chart
        void apiRequest<NewsRow[]>(
          `/intelligence/news/explore?symbol=${encodeURIComponent(canonSym)}`,
        )
          .then((rows) => {
            if (!Array.isArray(rows)) return;
            const sliced = rows.slice(0, 25);
            setMarketNews(sliced);
            setHub((prev) => (prev ? { ...prev, recent_news: sliced } : prev));
          })
          .catch(() => {});
        return;
      }
      if (effectiveMode !== "portfolio") return;
      const d = (evt.data ?? {}) as Record<string, unknown>;

    if (evt.type === "position_tick") {
      const accountId = String(d.account_id ?? "");
      const updates = new Map((Array.isArray(d.positions) ? d.positions : []).map((p) => {
        const row = p as { position_ticket: number; current_price: number; profit_usd: number };
        return [row.position_ticket, row] as const;
      }));
      if (updates.size === 0) return;
      setHub((prev) => {
        if (!prev) return prev;
        let deltaPnlUsd = 0;
        let changed = false;
        const nextPositions = (prev.open_positions ?? []).map((p) => {
          const tick = p.account_id === accountId ? updates.get(p.position_ticket) : undefined;
          if (!tick) return p;
          const prevPnl = Number(p.profit_usd ?? 0);
          const nextPnl = Number(tick.profit_usd ?? prevPnl);
          deltaPnlUsd += nextPnl - prevPnl;
          if (p.current_price !== tick.current_price || prevPnl !== nextPnl) {
            changed = true;
          }
          return { ...p, current_price: tick.current_price, profit_usd: nextPnl };
        });
        if (!changed) return prev;
        const nextAccounts = prev.accounts.map((a) => {
          if (a.id !== accountId) return a;
          const nextFl = Number(((a.last_floating_pnl_usd ?? 0) + deltaPnlUsd).toFixed(2));
          const nextEq = Number((a.last_balance_usd + nextFl).toFixed(2));
          return { ...a, last_floating_pnl_usd: nextFl, last_equity_usd: nextEq };
        });
        const totalBal = Number(nextAccounts.reduce((s, a) => s + a.last_balance_usd, 0).toFixed(2));
        const totalEq = Number(nextAccounts.reduce((s, a) => s + a.last_equity_usd, 0).toFixed(2));
        const totalFl = Number(nextAccounts.reduce((s, a) => s + (a.last_floating_pnl_usd ?? 0), 0).toFixed(2));
        return {
          ...prev,
          open_positions: nextPositions,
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

    if (evt.type === "positions_update" || (evt.type === "snapshot" && Array.isArray(d.positions))) {
      const accountId = String(d.account_id ?? "");
      if (!accountId) return;
      setHub((prev) => {
        if (!prev) return prev;
        const fromAccount = (d.positions as OpenPositionRow[]).filter(
          (p) => canonicalMarketSymbol(p.symbol) === canonSym,
        );
        const open_positions = [
          ...(prev.open_positions ?? []).filter((p) => p.account_id !== accountId),
          ...fromAccount,
        ];
        return { ...prev, open_positions,
          stats: { ...prev.stats, open_positions_count: open_positions.length } };
      });
      if (evt.type === "positions_update") return;
    }
    if (evt.type === "snapshot" || evt.type === "account_update") {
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

    if (evt.type === "robot_state" || evt.type === "robot_telemetry" || evt.type === "ea_telemetry_update") {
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
            program_name: String(d.program_name ?? ""),
            version: String(d.version ?? ""),
            account_currency: String(d.account_currency ?? ""),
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
        const nowMs = Date.now();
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
          const incomingSeq = Number(d.seq ?? incomingState.seq ?? 0);
          const existingSeq = Number(r.seq ?? 0);
          const incomingAge = telemetryAge(incomingState, nowMs);
          const existingAge = telemetryAge(r.live_state_json, nowMs);
          // Reject ONLY strictly older snapshots (never drop fresher seq or same-second real-time updates)
          const isStrictlyOlder =
            incomingSeq > 0 && existingSeq > 0
              ? incomingSeq < existingSeq
              : Number.isFinite(existingAge) && incomingAge > existingAge + 0.5;
          if (isStrictlyOlder) return r;
          return {
            ...r,
            program_name: String(d.program_name ?? r.program_name ?? ""),
            version: String(d.version ?? r.version ?? ""),
            account_currency: String(d.account_currency ?? r.account_currency ?? ""),
            symbol: String(d.symbol || r.symbol),
            live_status: String(d.live_status ?? r.live_status ?? "RUNNING"),
            live_state_json: d.live_state_json && typeof d.live_state_json === "object"
              ? incomingState : (r.live_state_json ?? {}),
            seq: Math.max(existingSeq, incomingSeq),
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

    if (evt.type === "mt5_zones.update" && effectiveMode === "portfolio") {
      const d = (evt.data ?? {}) as Record<string, unknown>;
      const evSym = canonicalMarketSymbol(String(d.symbol ?? ""));
      if (evSym === canonSym) {
        const rId = String(d.robot_id ?? "");
        const accId = String(d.account_id ?? "");
        const magic = Number(d.magic_number ?? 0);
        setHub((prev) => {
          if (!prev || prev.robots.length === 0) return prev;
          const nextRobots = prev.robots.map((r) => {
            const match =
              (rId && r.id === rId) ||
              (magic > 0 && r.magic_number === magic && (!accId || r.account_id === accId)) ||
              (!rId && !magic && canonicalMarketSymbol(r.symbol) === canonSym);
            if (!match) return r;
            const prevState = r.live_state_json && typeof r.live_state_json === "object" ? r.live_state_json : {};
            const prevZones =
              prevState.zones && typeof prevState.zones === "object"
                ? (prevState.zones as Record<string, unknown>)
                : {};
            return {
              ...r,
              live_state_json: {
                ...prevState,
                zones: {
                  ...prevZones,
                  ...(d.sell != null ? { sell: Number(d.sell) } : {}),
                  ...(d.mean != null ? { mean: Number(d.mean) } : {}),
                  ...(d.fair != null ? { fair: Number(d.fair) } : {}),
                  ...(d.buy != null ? { buy: Number(d.buy) } : {}),
                  ...(d.buy_trig != null ? { buy_trig: Number(d.buy_trig) } : {}),
                  ...(d.sell_trig != null ? { sell_trig: Number(d.sell_trig) } : {}),
                  ...(d.bar_time != null ? { bar_time: Number(d.bar_time) } : {}),
                },
              },
            };
          });
          return { ...prev, robots: nextRobots };
        });
      }
      return;
    }

    if (evt.type === "trade_event" || evt.type === "entity.changed") {
      void loadData({ silent: true });
    }
  });

  const handleBundleLoaded = useCallback((bundle: ChartBundleResponse) => {
    sourceSwitchingRef.current = false;
    setSourceSwitching(false);
    if (bundle.market_stats) {
      setMarketStats(bundle.market_stats);
      if (bundle.market_stats.price > 0 && prevPriceRef.current === null) {
        prevPriceRef.current = bundle.market_stats.price;
        livePriceRef.current = bundle.market_stats.price;
        if (priceSpanRef.current) {
          priceSpanRef.current.textContent = formatQuotePrice(bundle.market_stats.price);
        }
      }
    } else if (bundle.bars.length > 0) {
      const last = bundle.bars[bundle.bars.length - 1]!;
      if (last.close > 0 && prevPriceRef.current === null) {
        prevPriceRef.current = last.close;
        livePriceRef.current = last.close;
        if (priceSpanRef.current) {
          priceSpanRef.current.textContent = formatQuotePrice(last.close);
        }
      }
    }
  }, []);

  const robots = hub?.robots ?? [];
  const openPositions = hub?.open_positions ?? [];
  const filteredOpenPositions = useMemo(
    () => openPositions.filter((p) => selectedAccountId === "ALL" || p.account_id === selectedAccountId),
    [openPositions, selectedAccountId],
  );

  const activeRobot = useMemo(() => {
    if (robots.length === 0) return null;
    if (selectedRobotId) {
      const f = robots.find((r) => r.id === selectedRobotId);
      if (f && (selectedAccountId === "ALL" || f.account_id === selectedAccountId)) return f;
    }
    const nowMs = Date.now();
    return [...robots].filter((r) => selectedAccountId === "ALL" || r.account_id === selectedAccountId)
      .sort((a, b) => telemetryAge(a.live_state_json, nowMs) - telemetryAge(b.live_state_json, nowMs))[0] ?? null;
  }, [robots, selectedRobotId, selectedAccountId]);

  const isActiveRobotStale = isStaleEaAge(telemetryAge(activeRobot?.live_state_json, Date.now()));

  const mt5Zones: Mt5ZoneLevels | null = useMemo(() => {
    if (effectiveMode !== "portfolio" || !activeRobot) return null;
    const st = activeRobot.live_state_json;
    const telemetry = st?.telemetry && typeof st.telemetry === "object" ? (st.telemetry as Record<string, unknown>) : null;
    const zones = st?.zones ?? telemetry?.zones;
    const zObj = zones && typeof zones === "object" ? (zones as Record<string, unknown>) : null;
    const pick = (...keys: string[]): number | null => {
      for (const k of keys) {
        const raw = zObj?.[k] ?? telemetry?.[k] ?? st?.[k];
        if (raw !== null && raw !== undefined && raw !== "") {
          const n = Number(raw);
          if (Number.isFinite(n) && n > 0) return n;
        }
      }
      return null;
    };
    const sellZone = pick("sell", "sell_zone", "bb_upper", "upper_band", "sellZone");
    const fair = pick("fair", "fair_price", "fairValue");
    const mean = pick("mean", "vwap", "bb_mid", "meanPrice");
    const buyZone = pick("buy", "buy_zone", "bb_lower", "lower_band", "buyZone");
    const buyTrig = pick("buy_trig", "buy_trigger", "buyTrigger");
    const sellTrig = pick("sell_trig", "sell_trigger", "sellTrigger");
    if (!sellZone && !fair && !mean && !buyZone && !buyTrig && !sellTrig) return null;
    const isStale = isActiveRobotStale;
    const rawTs =
      (st?.updated_at_utc as string | undefined) ??
      (st?.updated_at as string | undefined) ??
      (telemetry?.updated_at as string | undefined) ??
      activeRobot.updated_at_utc ??
      activeRobot.last_heartbeat_at ??
      null;
    let updatedAtUtc: string | null = null;
    if (rawTs) {
      const ms = typeof rawTs === "number" ? (rawTs > 1e12 ? rawTs : rawTs * 1000) : Date.parse(String(rawTs));
      if (Number.isFinite(ms)) {
        const d = new Date(ms);
        const pad = (n: number) => String(n).padStart(2, "0");
        updatedAtUtc = `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
      }
    }
    return {
      sellZone,
      fair,
      mean,
      buyZone,
      buyTrig,
      sellTrig,
      label: activeRobot.name,
      isStale,
      updatedAtUtc,
    };
  }, [effectiveMode, activeRobot, isActiveRobotStale]);

  useAiPageContext(
    typeof window !== "undefined" ? window.location.pathname : `/markets/${canonSym}`,
    {
      symbol: canonSym,
      mode,
      price: livePriceRef.current ?? marketStats?.price ?? 0,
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

  // Interactive drag-resize handlers (0ms direct manipulation, commit-on-end to workspace store)
  const startLeftResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = leftWidth;
    let latest = startW;
    const onMove = (mv: MouseEvent) => {
      latest = Math.max(200, Math.min(360, startW + (mv.clientX - startX)));
      setLeftWidth(latest);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      workspace.commitPanelSize("watchlist", Math.round(latest));
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const startRightResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = rightWidth;
    let latest = startW;
    const onMove = (mv: MouseEvent) => {
      latest = Math.max(280, Math.min(480, startW + (startX - mv.clientX)));
      setRightWidth(latest);
      try {
        window.localStorage.setItem(LS_RIGHT_W, String(Math.round(latest)));
      } catch {
        // ignore
      }
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      workspace.commitPanelSize("microstructure", Math.round(latest));
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const startDockResize = (e: React.MouseEvent) => {
    e.preventDefault();
    setDockCollapsed(false);
    const startY = e.clientY;
    const startH = dockHeight;
    let latest = startH;
    const onMove = (mv: MouseEvent) => {
      latest = Math.max(140, Math.min(420, startH + (startY - mv.clientY)));
      setDockHeight(latest);
      try {
        window.localStorage.setItem(LS_DOCK_H, String(Math.round(latest)));
      } catch {
        // ignore
      }
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      workspace.commitPanelSize("dock", Math.round(latest));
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

  const displayCode = canonSym;
  const displayName = (hub && canonicalMarketSymbol(hub.code) === canonSym ? hub.name : null) || tickerMeta?.name || canonSym;
  const displayClass = (hub && canonicalMarketSymbol(hub.code) === canonSym ? hub.group : null) || tickerMeta?.asset_class || "MARKET";
  const displayPrice = livePriceRef.current ?? marketStats?.price ?? null;
  const changePct = marketStats?.change_pct ?? 0;
  if (marketStats?.price && marketStats.price > 0) {
    const denom = 1 + (marketStats.change_pct ?? 0) / 100;
    if (denom > 0.01) {
      basePriceRef.current = marketStats.price / denom;
    }
  }

  const [activeTimeframe, setActiveTimeframe] = useState<string>("M5");

  useEffect(() => {
    const onTfSync = (ev: Event) => {
      const detail = (ev as CustomEvent<{ tf?: string }>).detail;
      if (detail?.tf) setActiveTimeframe(detail.tf);
    };
    window.addEventListener("ht:chart-tf-sync", onTfSync);
    return () => window.removeEventListener("ht:chart-tf-sync", onTfSync);
  }, []);

  useEffect(() => {
    const formattedPrice =
      displayPrice !== null && Number.isFinite(displayPrice)
        ? displayPrice >= 1000
          ? displayPrice.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
          : displayPrice >= 10
            ? displayPrice.toFixed(2)
            : displayPrice.toFixed(4)
        : "—";
    window.dispatchEvent(
      new CustomEvent("ht:asset-context", {
        detail: {
          symbol: displayCode,
          price: formattedPrice,
          changePct,
          timeframe: activeTimeframe,
          inWatchlist: inPortfolio,
        },
      }),
    );
  }, [displayCode, displayPrice, changePct, activeTimeframe, inPortfolio]);

  useEffect(() => {
    return () => {
      window.dispatchEvent(new CustomEvent("ht:asset-context", { detail: { symbol: "" } }));
    };
  }, []);

  useEffect(() => {
    const onTouchBarAction = (ev: Event) => {
      const detail = (ev as CustomEvent<{ action?: string; value?: string }>).detail;
      if (!detail?.action) return;
      if (detail.action === "timeframe" && detail.value) {
        setActiveTimeframe(detail.value);
        window.dispatchEvent(new CustomEvent("ht:chart-tf", { detail: { tf: detail.value } }));
      } else if (detail.action === "asset_ai") {
        useTerminalStore.getState().openAiDrawer(
          {
            pageRoute: `/asset/${displayCode}`,
            symbol: displayCode,
            pageContext: { price: displayPrice ?? 0, changePct },
            autoRun: true,
          },
          "chat",
        );
      } else if (detail.action === "asset_watchlist") {
        if (!inPortfolio) {
          void handleAddToPortfolio();
        } else {
          notify.info("В избранном", `${displayCode} уже в вашем портфеле/списке`);
        }
      } else if (detail.action === "asset_alert") {
        void navigate({ to: "/alerts", search: { symbol: displayCode } as never });
      }
    };
    window.addEventListener("ht:touchbar-action", onTouchBarAction);
    return () => window.removeEventListener("ht:touchbar-action", onTouchBarAction);
  }, [displayCode, displayPrice, changePct, inPortfolio, navigate]);

  const KNOWN_ETFS = new Set([
    "SPY", "QQQ", "VOO", "VTI", "IWM", "DIA", "SCHD", "VYM", "JEPI", "JEPQ",
    "TLT", "IEF", "HYG", "GLD", "SLV", "USO", "XLF", "XLK", "XLE", "XLV", "SMH", "VNQ", "EEM",
  ]);
  const NON_EQUITY_SYMBOLS = new Set([
    "XAUUSD", "XAGUSD", "XPTUSD", "XPDUSD", "GOLD", "SILVER", "USOIL", "UKOIL", "WTI", "BRENT", "NGAS", "NATGAS", "COPPER",
    "USTEC", "NAS100", "NASDAQ", "US500", "SPX", "US30", "DJI", "US2000", "DE40", "GER40", "DAX", "UK100", "FR40", "EU50",
    "HK50", "JP225", "DXY", "US10Y", "VIX", "GVZ", "OVX",
    "EURUSD", "GBPUSD", "USDJPY", "USDCHF", "AUDUSD", "USDCAD", "NZDUSD", "EURGBP", "EURJPY", "GBPJPY", "AUDJPY", "EURAUD", "EURCHF",
    "BTCUSD", "ETHUSD", "SOLUSD", "BNBUSD", "XRPUSD", "ADAUSD", "DOGEUSD", "TONUSD", "LTCUSD", "AVAXUSD", "LINKUSD", "DOTUSD", "PAXGUSD",
  ]);
  const isEtfAsset =
    displayClass.toLowerCase() === "etf" || KNOWN_ETFS.has(canonSym.toUpperCase());
  const clsLow = displayClass.toLowerCase();
  const isNonEquityClass =
    clsLow.includes("crypto") ||
    clsLow.includes("forex") ||
    clsLow.includes("fx") ||
    clsLow.includes("metal") ||
    clsLow.includes("commod") ||
    clsLow.includes("index") ||
    clsLow.includes("indices") ||
    clsLow.includes("future") ||
    clsLow.includes("bond");
  const isDividendEligible =
    !isNonEquityClass &&
    !NON_EQUITY_SYMBOLS.has(canonSym.toUpperCase()) &&
    !canonSym.toUpperCase().endsWith("USD") &&
    !canonSym.toUpperCase().endsWith("USDT") &&
    /^[A-Z]{1,5}(\.[A-Z])?$/.test(canonSym.toUpperCase());

  const isOptionsEligible =
    isEtfAsset ||
    isDividendEligible ||
    ["BTCUSD", "ETHUSD", "SOLUSD", "BTC", "ETH", "SOL"].includes(canonSym.toUpperCase());

  const optionsTabLabel = optionsCount !== null ? `Опционы (${optionsCount})` : "Опционы";

  const filteredDeals = useMemo(
    () => filterRoundTripDeals(deals, { symbol: canonSym, accountId: selectedAccountId }),
    [deals, canonSym, selectedAccountId],
  );

  const filteredRobotsList = useMemo(
    () => robots.filter((r) => selectedAccountId === "ALL" || r.account_id === selectedAccountId),
    [robots, selectedAccountId],
  );

  const activeWorkspaceSymbol =
    workspace.state.mode === "multi" && activeMultiSlot ? activeMultiSlot.symbol : displayCode;

  // Register contextual AI actions (AI Прогноз + AI Обзор) under single global Topbar AI Сводка (§1.4, §3.22)
  useEffect(() => {
    useTerminalStore.getState().setAiContextActions([
      {
        id: "asset-ai-forecast",
        label: `AI Прогноз — ${activeWorkspaceSymbol}`,
        description: "Структурированный прогноз движения цены и уровней",
        onSelect: () => {
          useTerminalStore.getState().openAiDrawer(
            {
              pageRoute: typeof window !== "undefined" ? window.location.pathname : `/markets/${activeWorkspaceSymbol}`,
              symbol: activeWorkspaceSymbol,
              entityLabel: `${activeWorkspaceSymbol} — Прогноз`,
              initialQuestion: `Построй структурированный AI-прогноз движения цены по ${activeWorkspaceSymbol} на основе текущих данных, MTF-конфлюэнса и зон EA.`,
              autoRun: true,
              includePriceForecast: true,
              pageContext: {
                symbol: activeWorkspaceSymbol,
                price: displayPrice ?? 0,
                change_pct: marketStats?.change_pct ?? 0,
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
                open_positions_count: filteredOpenPositions.length,
                robots_count: filteredRobotsList.length,
              },
            },
            "chat",
          );
        },
      },
      {
        id: "asset-ai-brief",
        label: aiLoading ? "AI Обзор (анализ…)" : `AI Обзор — ${activeWorkspaceSymbol}`,
        description: "Краткая сводка по активу за 24 часа",
        disabled: aiLoading,
        onSelect: () => void handleAiBrief(),
      },
    ]);
    return () => {
      useTerminalStore.getState().setAiContextActions([]);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeWorkspaceSymbol, aiLoading, displayPrice, filteredOpenPositions.length, filteredRobotsList.length]);

  const dockTabs: Array<{ id: DockTab; label: string }> =
    effectiveMode === "portfolio"
      ? [
          { id: "robots", label: `Роботы (${filteredRobotsList.length})` },
          { id: "positions", label: `Открытые позиции (${filteredOpenPositions.length})` },
          { id: "deals", label: formatDealsCounterLabel(filteredDeals.length, loadingMeta || dealsLoading) },
          { id: "liquidity", label: "Ликвидность и сессии" },
          { id: "news", label: `Новости (${marketNews.length})` },
          { id: "calendar", label: `Календарь (${marketCalendar.length})` },
          { id: "derivatives", label: "Деривативы / COT" },
          ...(isOptionsEligible ? [{ id: "options" as const, label: optionsTabLabel }] : []),
          ...(isDividendEligible ? [{ id: "dividends" as const, label: "Дивиденды" }] : []),
          ...(isEtfAsset ? [{ id: "etf_holdings" as const, label: "Состав ETF (Holdings)" }] : []),
        ]
      : [
          { id: "liquidity", label: "Ликвидность и сессии" },
          { id: "news", label: `Новости (${marketNews.length})` },
          { id: "calendar", label: `Календарь (${marketCalendar.length})` },
          { id: "derivatives", label: "Деривативы / COT" },
          ...(isOptionsEligible ? [{ id: "options" as const, label: optionsTabLabel }] : []),
          ...(isDividendEligible ? [{ id: "dividends" as const, label: "Дивиденды" }] : []),
          ...(isEtfAsset ? [{ id: "etf_holdings" as const, label: "Состав ETF (Holdings)" }] : []),
        ];

  const marketSession = getMarketSessionStatus(displayClass, displayCode);
  const router = useRouter();

  const handleBackNavigation = () => {
    navigateBackWithState(router, mode === "portfolio" ? "/portfolio" : "/markets");
  };

  const filteredWatchlist = useMemo(() => {
    const q = watchlistFilter.trim().toLowerCase();
    if (!q) return portfolioWatchlist;
    return portfolioWatchlist.filter(
      (opt) =>
        opt.code.toLowerCase().includes(q) ||
        opt.name.toLowerCase().includes(q) ||
        opt.group.toLowerCase().includes(q),
    );
  }, [portfolioWatchlist, watchlistFilter]);

  return (
    <TerminalWorkspaceShell
      leftWidth={leftWidth}
      leftVisible={watchlistPanel?.visible ?? false}
      onLeftResizeStart={startLeftResize}
      sideWidth={rightWidth}
      sideVisible={microPanel?.visible ?? true}
      onSideResizeStart={startRightResize}
      dockHeight={dockHeight}
      dockCollapsed={dockCollapsed}
      dockVisible={dockPanel?.visible ?? true}
      onDockResizeStart={startDockResize}
      focusedPanel={(workspace.state.focusedPanelId as WorkspaceFocusTarget) ?? null}
      workspaceToolbar={
        <WorkspaceToolbar
          mode={workspace.state.mode}
          onModeChange={handleWorkspaceModeChange}
          multiLayout={multiLayout}
          onMultiLayoutChange={setMultiLayout}
          panels={workspace.state.panels}
          onTogglePanel={workspace.togglePanel}
          focusedPanelId={workspace.state.focusedPanelId}
          onExitFocus={() => workspace.focusPanel(null)}
          presets={workspace.state.presets}
          activePresetId={workspace.state.activePresetId}
          onSelectPreset={workspace.selectPreset}
          onSavePreset={workspace.savePreset}
          onResetLayout={workspace.resetLayout}
          className="border-0 bg-transparent px-0.5"
        />
      }
      leftPane={
        <div className="flex h-full min-h-0 flex-1 flex-col">
          <PanelHeader
            title="Watchlist"
            meta={watchlistLoading ? "…" : `Портфель · ${filteredWatchlist.length}`}
            focused={workspace.state.focusedPanelId === "watchlist"}
            onToggleFocus={() => workspace.focusPanel("watchlist")}
            onClose={() => {
              if (workspace.state.focusedPanelId === "watchlist") workspace.focusPanel(null);
              workspace.togglePanel("watchlist", false);
            }}
          />
          <div className="border-b border-[var(--border-subtle)] p-1.5">
            <input
              type="search"
              value={watchlistFilter}
              onChange={(e) => setWatchlistFilter(e.target.value)}
              placeholder="Поиск в портфеле…"
              className="h-[var(--control-sm)] w-full rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] outline-none focus:border-[var(--focus-ring)]"
            />
          </div>
          <div className="scroll-owner min-h-0 flex-1 overflow-y-auto">
            {watchlistLoading ? (
              <div className="space-y-1 p-2">
                <TerminalSkeleton className="h-6 w-full" />
                <TerminalSkeleton className="h-6 w-full" />
                <TerminalSkeleton className="h-6 w-full" />
              </div>
            ) : watchlistError ? (
              <div className="px-2 py-4 text-center text-[11px] text-[var(--color-loss)]">{watchlistError}</div>
            ) : filteredWatchlist.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-2 py-4 text-center text-[11px] text-[var(--text-secondary)]">
                <span>
                  {portfolioWatchlist.length === 0
                    ? "В портфеле пока нет отслеживаемых инструментов"
                    : "По фильтру ничего не найдено"}
                </span>
                {portfolioWatchlist.length === 0 ? (
                  <Link
                    to="/portfolio"
                    className="inline-flex h-[var(--control-xs)] items-center rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--color-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    Открыть портфель
                  </Link>
                ) : null}
              </div>
            ) : (
              filteredWatchlist.map((opt) => {
                const isCurrent =
                  canonicalMarketSymbol(opt.code) === canonicalMarketSymbol(activeWorkspaceSymbol);
                return (
                  <button
                    key={`${opt.code}:${opt.group}`}
                    type="button"
                    onClick={() => {
                      if (workspace.state.mode === "multi" && activeMultiSlot) {
                        setMultiSlots((prev) =>
                          prev.map((slot) =>
                            slot.id === activeMultiSlot.id ? { ...slot, symbol: opt.code } : slot,
                          ),
                        );
                        return;
                      }
                      if (mode === "portfolio") {
                        void navigate({ to: "/dashboard/hubs/$code", params: { code: opt.code } });
                      } else {
                        void navigate({ to: "/dashboard/tickers/$symbol", params: { symbol: opt.code } });
                      }
                    }}
                    className={`flex h-[var(--table-row-compact)] w-full items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-2 text-left text-[11px] transition-colors duration-[var(--motion-micro)] ${
                      isCurrent
                        ? "bg-[var(--bg-selected)] font-semibold text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <AssetLogo symbol={opt.code} size={14} />
                      <span className="truncate font-semibold text-[var(--text-primary)]">{opt.code}</span>
                    </span>
                    <span className="max-w-[90px] truncate text-[10px] text-[var(--text-secondary)]">
                      {opt.name}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      }
      topBar={
        <>
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={handleBackNavigation}
              className="flex size-[var(--control-sm)] shrink-0 items-center justify-center rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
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
                  className="flex items-center gap-2 rounded-[4px] border border-transparent px-1.5 py-1 transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] hover:border-[var(--border-active)] hover:bg-[var(--bg-toolbar)]"
                  title="Быстрое переключение инструмента"
                >
                  <AssetLogo symbol={displayCode} size={22} />
                  <span className="font-mono text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
                    {displayCode}
                  </span>
                  <ChevronDown className="size-3.5 text-[var(--text-secondary)]" />
                </button>
              }
            >
              <input
                autoFocus
                value={switcherQuery}
                onChange={(e) => setSwitcherQuery(e.target.value)}
                placeholder="Перейти к тикеру..."
                className="mb-1.5 h-[var(--control-sm)] w-full rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 text-[11px] text-[var(--text-primary)] placeholder-[var(--text-secondary)] outline-none focus:border-[var(--color-primary)]"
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
                    className="flex w-full items-center justify-between rounded-[2px] px-2 py-1.5 text-left text-[11px] hover:bg-[var(--bg-toolbar)]"
                  >
                    <span className="flex items-center gap-2">
                      <AssetLogo symbol={opt.code} size={16} />
                      <span className="font-mono font-semibold text-[var(--text-primary)]">{opt.code}</span>
                    </span>
                    <span className="max-w-[110px] truncate text-[10px] text-[var(--text-secondary)]">{opt.name}</span>
                  </button>
                ))}
                {switcherOptions.length === 0 ? (
                  <div className="px-2 py-3 text-center text-[11px] text-[var(--text-secondary)]">Ничего не найдено</div>
                ) : null}
              </div>
            </TerminalDropdown>

            <span className="hidden max-w-[140px] truncate text-[12px] text-[var(--text-secondary)] 2xl:inline">
              {displayName}
            </span>
            <span className="hidden shrink-0 rounded-[3px] border border-[var(--border-active)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[var(--text-secondary)] sm:inline-block">
              {displayClass}
            </span>

            <div className="mx-0.5 hidden h-5 w-px shrink-0 bg-[var(--border-subtle)] sm:block" />

            {/* Live Price + 24h % + Market Closed / Extended Session Indicator */}
            <div className="flex shrink-0 items-center gap-2 font-mono tabular-nums">
              {!sourceSwitching ? (
                <span
                  ref={priceSpanRef}
                  className="rounded-[2px] px-1 text-[15px] font-semibold text-[var(--text-primary)]"
                >
                  {displayPrice !== null ? formatQuotePrice(displayPrice) : "—"}
                </span>
              ) : (
                <span className="inline-block h-3.5 w-16 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar align-middle" />
              )}
              {sourceSwitching ? (
                <span className="inline-block h-3 w-12 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar align-middle" />
              ) : (
                <span
                  ref={changeSpanRef}
                  className={`text-[12px] font-medium ${
                    changePct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                  }`}
                >
                  {changePct >= 0 ? "+" : ""}
                  {changePct.toFixed(2)}%
                </span>
              )}
              {!marketSession.isOpen ? (
                <span
                  title={marketSession.detail}
                  className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[4px] border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
                    marketSession.tone === "extended"
                      ? "border-[var(--color-warning)]/60 bg-[var(--color-warning)]/15 text-[var(--color-warning)]"
                      : "border-[var(--color-loss)]/60 bg-[var(--color-loss)]/15 text-[var(--color-loss)]"
                  }`}
                >
                  <span
                    className="h-1.5 w-1.5 rounded-full"
                    style={{
                      backgroundColor:
                        marketSession.tone === "extended" ? "var(--color-warning)" : "var(--color-loss)",
                    }}
                  />
                  {marketSession.label}
                </span>
              ) : null}
            </div>

            <div className="mx-1 hidden h-5 w-px shrink-0 bg-[var(--border-subtle)] xl:block" />

            {/* Mode-specific 1-line KPIs or 24h Market Stats */}
            {effectiveMode === "portfolio" ? (
              <div className="hidden items-center gap-4 font-mono text-[11px] tabular-nums xl:flex">
                <KpiInline
                  label="Эквити"
                  value={hub ? formatUsd(hub.stats.total_equity_usd, privacyMode) : "—"}
                  valueRef={equitySpanRef}
                />
                {hub && (hub.stats.open_positions_count > 0 || Math.abs(hub.stats.total_floating_pnl_usd ?? 0) >= 0.01) ? (
                  <KpiInline
                    label="Плав. PnL"
                    value={formatSignedUsd(hub.stats.total_floating_pnl_usd ?? 0, privacyMode)}
                    tone={(hub.stats.total_floating_pnl_usd ?? 0) >= 0 ? "bull" : "bear"}
                    valueRef={floatingSpanRef}
                  />
                ) : null}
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

          {/* Right Actions (AI Прогноз & AI Обзор consolidated under global Topbar AI Сводка per §1.4) */}
          <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
            {mode === "market" ? (
              inPortfolio ? (
                <Link
                  to="/dashboard/hubs/$code"
                  params={{ code: displayCode }}
                  className="inline-flex h-[var(--control-sm)] shrink-0 items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--color-profit)]/40 bg-[var(--color-profit)]/10 px-2.5 text-[11px] font-medium text-[var(--color-profit)] transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] hover:bg-[var(--color-profit)]/20"
                >
                  <Star className="size-3 shrink-0 fill-current" />
                  В Моих активах
                </Link>
              ) : (
                <button
                  type="button"
                  disabled={addingPortfolio}
                  onClick={() => void handleAddToPortfolio()}
                  className="inline-flex h-[var(--control-sm)] shrink-0 items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2.5 text-[11px] font-medium text-white transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] hover:bg-[var(--color-primary)]/90 disabled:opacity-60"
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
                    className="flex size-7 shrink-0 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)] transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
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
                        setMenuOpen(false);
                      }}
                      className="flex w-full items-center gap-2 rounded-[2px] px-2 py-1.5 font-mono text-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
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
                      className="flex w-full items-center gap-2 rounded-[2px] px-2 py-1.5 text-[var(--color-loss)] hover:bg-[var(--color-loss)]/10"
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
          <div className="shrink-0 border-b border-[var(--border-active)] bg-[var(--bg-surface)] px-3 py-2">
            <div className="mb-1 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-semibold text-[var(--text-primary)]">AI Обзор 24ч — {displayCode}</span>
                {aiModel ? (
                  <span className="rounded-[2px] border border-[var(--border-active)] bg-[var(--bg-workspace)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                    {aiModel}
                  </span>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => setAiOpen(false)}
                className="flex size-5 items-center justify-center rounded-[2px] text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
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
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px]">
            <div className="flex flex-wrap items-center gap-1.5">
              {effectiveMode === "portfolio" && hub && hub.accounts.length > 0 ? (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedAccountId("ALL");
                      setSelectedRobotId(null);
                    }}
                    className={`inline-flex h-8 items-center rounded-[4px] border px-3 font-mono text-[12px] font-medium transition-colors ${
                      selectedAccountId === "ALL"
                        ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                        : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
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
                        className={`inline-flex h-8 items-center rounded-[4px] border px-3 font-mono text-[12px] font-medium transition-colors ${
                          isAct
                            ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                            : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {acc.name && acc.name.trim() && acc.name.trim() !== acc.mt5_login
                          ? `${acc.name.trim()} (#${acc.mt5_login})`
                          : `#${acc.mt5_login}`}
                        {accRobot ? ` · EA #${accRobot.magic_number}` : ""}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    onClick={() => setEpIpcOpen(true)}
                    className="ml-1 inline-flex h-8 items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 font-mono text-[12px] font-medium text-[var(--color-primary)] transition-colors hover:border-[var(--color-primary)] hover:bg-[var(--bg-toolbar)]"
                    title="Открыть полный инспектор телеметрии ep_ipc"
                  >
                    ep_ipc HUD
                  </button>
                </>
              ) : (
                <span className="font-mono text-[11px] uppercase tracking-wider text-[var(--text-secondary)]">
                  MTF Confluence
                </span>
              )}
            </div>

            {mtfConfluence && mtfConfluence.timeframes.length > 0 ? (
              <div className="flex items-center gap-1 font-mono text-[10px] tabular-nums">
                <span className="text-[var(--text-secondary)]">MTF:</span>
                {mtfConfluence.timeframes.map((tf) => {
                  const isBull = tf.bias === "BULL";
                  const isBear = tf.bias === "BEAR";
                  return (
                    <span
                      key={tf.timeframe}
                      title={`${tf.timeframe}: EMA ${tf.ema_trend} · RSI ${tf.rsi} · ADX ${tf.adx} · ST ${tf.supertrend}`}
                      className={`inline-flex items-center gap-0.5 rounded-[2px] border px-1.5 py-0.5 font-semibold ${
                        isBull
                          ? "border-[var(--color-profit)]/40 bg-[var(--bg-flash-up)] text-[var(--color-profit)]"
                          : isBear
                            ? "border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)] text-[var(--color-loss)]"
                            : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)]"
                      }`}
                    >
                      {tf.timeframe} {isBull ? "▲" : isBear ? "▼" : "•"}
                    </span>
                  );
                })}
              </div>
            ) : null}
          </div>

          <div className="min-h-0 flex-1 overflow-hidden">
            {workspace.state.mode === "multi" ? (
              <div
                data-multi-view-grid={multiLayout}
                className={`grid h-full min-h-0 w-full gap-1 bg-[var(--bg-workspace)] p-1 ${
                  maximizedMultiSlotId
                    ? "grid-cols-1 grid-rows-1"
                    : multiLayout === "2x1"
                      ? "grid-cols-1 md:grid-cols-2 grid-rows-1"
                      : multiLayout === "3"
                        ? "grid-cols-1 md:grid-cols-2 grid-rows-2"
                        : "grid-cols-1 md:grid-cols-2 grid-rows-2"
                }`}
              >
                {visibleMultiSlots
                  .filter((slot) => !maximizedMultiSlotId || slot.id === maximizedMultiSlotId)
                  .map((slot, idx) => (
                    <div
                      key={slot.id}
                      className={`min-h-0 min-w-0 ${
                        !maximizedMultiSlotId && multiLayout === "3" && idx === 0 ? "md:col-span-2" : ""
                      }`}
                    >
                      <ChartCell
                        cell={slot}
                        isActive={activeMultiSlot?.id === slot.id}
                        isMaximized={maximizedMultiSlotId === slot.id}
                        canClose={visibleMultiSlots.length > 2}
                        syncCrosshair={true}
                        syncZoom={false}
                        crosshairEvent={multiCrosshairEvent}
                        zoomEvent={multiZoomEvent}
                        onBroadcastCrosshair={setMultiCrosshairEvent}
                        onBroadcastZoom={setMultiZoomEvent}
                        replayActive={false}
                        replayPickingStart={false}
                        replayStartTs={null}
                        replayCursorTs={null}
                        paperTrade={null}
                        onSelect={() => setActiveMultiSlotId(slot.id)}
                        onChangeSymbol={(nextSym) =>
                          setMultiSlots((prev) =>
                            prev.map((item) => (item.id === slot.id ? { ...item, symbol: nextSym } : item)),
                          )
                        }
                        onChangeTimeframe={(nextTf) =>
                          setMultiSlots((prev) =>
                            prev.map((item) => (item.id === slot.id ? { ...item, timeframe: nextTf } : item)),
                          )
                        }
                        onToggleIndicator={(ind) =>
                          setMultiSlots((prev) =>
                            prev.map((item) =>
                              item.id === slot.id
                                ? {
                                    ...item,
                                    indicators: item.indicators.includes(ind)
                                      ? item.indicators.filter((x) => x !== ind)
                                      : [...item.indicators, ind],
                                  }
                                : item,
                            ),
                          )
                        }
                        onToggleMt5Zones={() =>
                          setMultiSlots((prev) =>
                            prev.map((item) =>
                              item.id === slot.id ? { ...item, showMt5Zones: !item.showMt5Zones } : item,
                            ),
                          )
                        }
                        onToggleMaximize={() =>
                          setMaximizedMultiSlotId((prev) => (prev === slot.id ? null : slot.id))
                        }
                        onClose={() => {
                          if (multiLayout === "2x2") setMultiLayout("3");
                          else if (multiLayout === "3") setMultiLayout("2x1");
                        }}
                      />
                    </div>
                  ))}
              </div>
            ) : (
              <KLineChartPro
                symbol={displayCode}
                mode={effectiveMode}
                accountId={selectedAccountId === "ALL" ? null : selectedAccountId}
                totalDealsCount={filteredDeals.length}
                dealsLoading={loadingMeta || dealsLoading}
                mt5Zones={mt5Zones}
                focusedTrade={sideInspector?.kind === "trade" ? sideInspector.trade : null}
                feedHealth={feedHealth}
                feedProvider={feedProvider}
                feedLatencyMs={feedLatencyMs}
                initialBundle={bootstrapBars}
                initialProviders={bootstrapProviders}
                bootstrapLoading={bootstrapLoading}
                onBundleLoaded={handleBundleLoaded}
                onProviderChange={handleProviderChange}
              />
            )}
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
                  .map((r) => <RobotHud key={r.id} r={r} />)}
              </div>
            ) : (
              <div className="py-6 text-center text-xs text-[var(--text-secondary)]">
                Нет активной телеметрии ep_ipc по этому активу
              </div>
            )}
          </TerminalModal>
        </div>
      }
      sidePane={
        sideInspector ? (
          <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-[var(--bg-surface)]">
            {sideInspector.kind === "trade" ? (
              <div className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden">
                <div className="sticky top-0 z-10 flex h-8 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5">
                  <button
                    type="button"
                    onClick={() => setSideInspector(null)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-[3px] px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                  >
                    <ArrowLeft className="size-3" />
                    <span>Стакан</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setSideInspector(null)}
                    title="Закрыть (Esc)"
                    className="shrink-0 rounded-[3px] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
                <div className="pro-scroll min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
                  <TradeExecutionInspector
                    trade={sideInspector.trade}
                    onClose={() => setSideInspector(null)}
                    privacyMode={privacyMode}
                    hideChartAction
                    className="w-full min-w-0 max-w-full border-0"
                  />
                </div>
              </div>
            ) : sideInspector.kind === "robot" ? (
              (() => {
                const inspected = robots.find((r) => r.id === sideInspector.robotId) ?? null;
                if (!inspected) return null;
                const iFields = telemetryFields(inspected.live_state_json);
                const iVer = formatCleanVersion(iFields.version ?? inspected.version);
                const iTf = formatCleanTimeframe(iFields.timeframe ?? inspected.timeframe);
                const iAge = telemetryAge(inspected.live_state_json, Date.now());
                return (
                  <SplitViewInspector
                    open
                    onClose={() => setSideInspector(null)}
                    title={[inspected.program_name || inspected.name, iVer].filter(Boolean).join(" ")}
                    subtitle={[
                      [inspected.symbol, iTf].filter(Boolean).join(" "),
                      `Magic #${inspected.magic_number}`,
                      inspected.account_login ? `MT5 #${inspected.account_login}` : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                    badge={freshnessLabel(iAge)}
                    headerActions={
                      <button
                        type="button"
                        onClick={() => setSideInspector(null)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        <ArrowLeft className="size-3" /> Стакан
                      </button>
                    }
                    className="h-full w-full min-w-0 max-w-full border-0 lg:w-full"
                    bodyClassName="p-0"
                  >
                    <RobotHud r={inspected} />
                  </SplitViewInspector>
                );
              })()
            ) : sideInspector.kind === "position" ? (
              (() => {
                const p =
                  openPositions.find((x) => x.position_ticket === sideInspector.position.position_ticket) ??
                  sideInspector.position;
                const isBuy = String(p.side || "").toUpperCase() === "BUY";
                const delta = p.open_price > 0 ? (p.current_price - p.open_price) * (isBuy ? 1 : -1) : 0;
                const deltaPct = p.open_price > 0 ? (delta / p.open_price) * 100 : 0;
                return (
                  <SplitViewInspector
                    open
                    onClose={() => setSideInspector(null)}
                    title={`${p.side} ${p.symbol} · ${p.volume.toFixed(2)} лот`}
                    subtitle={`Тикет #${p.position_ticket} · ${p.account_name || "MT5"}`}
                    badge={formatSignedUsd(p.profit_usd, privacyMode)}
                    headerActions={
                      <button
                        type="button"
                        onClick={() => setSideInspector(null)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        <ArrowLeft className="size-3" /> Стакан
                      </button>
                    }
                    className="h-full w-full min-w-0 max-w-full border-0 lg:w-full"
                    bodyClassName="p-0"
                  >
                    <div className="w-full min-w-0 divide-y divide-[var(--border-subtle)] overflow-x-hidden text-xs">
                      <div className="grid grid-cols-2 gap-2 px-3 py-2.5">
                        <div className="min-w-0">
                          <div className="text-[10px] uppercase text-[var(--text-secondary)]">Цена входа</div>
                          <div className="mt-0.5 truncate font-mono text-[13px] font-semibold tabular-nums text-[var(--text-primary)]">
                            {formatTradePrice(p.open_price)}
                          </div>
                        </div>
                        <div className="min-w-0">
                          <div className="text-[10px] uppercase text-[var(--text-secondary)]">Текущая цена</div>
                          <div className="mt-0.5 truncate font-mono text-[13px] font-semibold tabular-nums text-[var(--text-primary)]">
                            {formatTradePrice(p.current_price)}
                          </div>
                        </div>
                        <div className="min-w-0">
                          <div className="text-[10px] uppercase text-[var(--text-secondary)]">Stop Loss</div>
                          <div className="mt-0.5 truncate font-mono text-xs font-semibold tabular-nums text-[var(--color-loss)]">
                            {p.sl > 0 ? formatTradePrice(p.sl) : "—"}
                          </div>
                        </div>
                        <div className="min-w-0">
                          <div className="text-[10px] uppercase text-[var(--text-secondary)]">Take Profit</div>
                          <div className="mt-0.5 truncate font-mono text-xs font-semibold tabular-nums text-[var(--color-profit)]">
                            {p.tp > 0 ? formatTradePrice(p.tp) : "—"}
                          </div>
                        </div>
                      </div>
                      <div className="space-y-1.5 px-3 py-2.5 font-mono text-[11px] tabular-nums">
                        <div className="flex justify-between gap-2 min-w-0">
                          <span className="font-sans text-[var(--text-secondary)]">Плавающий PnL</span>
                          <span className={p.profit_usd >= 0 ? "shrink-0 font-semibold text-[var(--color-profit)]" : "shrink-0 font-semibold text-[var(--color-loss)]"}>
                            {formatSignedUsd(p.profit_usd, privacyMode)}
                          </span>
                        </div>
                        <div className="flex justify-between gap-2 min-w-0">
                          <span className="font-sans text-[var(--text-secondary)]">Дельта цены</span>
                          <span className={delta >= 0 ? "shrink-0 text-[var(--color-profit)]" : "shrink-0 text-[var(--color-loss)]"}>
                            {delta >= 0 ? "+" : ""}
                            {delta.toFixed(3)} ({deltaPct >= 0 ? "+" : ""}
                            {deltaPct.toFixed(2)}%)
                          </span>
                        </div>
                        <div className="flex justify-between gap-2 min-w-0">
                          <span className="font-sans text-[var(--text-secondary)]">Открыта</span>
                          <span className="truncate text-[var(--text-secondary)]">
                            {p.open_time ? formatTerminalDateTime(new Date(p.open_time * 1000).toISOString()) : "—"}
                          </span>
                        </div>
                        <div className="pt-0.5">
                          <div className="font-sans text-[10px] text-[var(--text-secondary)]">Счёт / Magic</div>
                          <div className="mt-0.5 break-words text-[var(--text-secondary)]">
                            {p.account_name} · {p.magic_number > 0 ? `#${p.magic_number}` : "Ручная"}
                          </div>
                        </div>
                      </div>
                    </div>
                  </SplitViewInspector>
                );
              })()
            ) : sideInspector.kind === "news" ? (
              (() => {
                const n = sideInspector.item;
                const s = (n.sentiment || "neutral").toLowerCase();
                const isBull = s.includes("bull") || s.includes("pos");
                const isBear = s.includes("bear") || s.includes("neg");
                return (
                  <SplitViewInspector
                    open
                    onClose={() => setSideInspector(null)}
                    title={n.source || "Новость"}
                    subtitle={formatTerminalDateTime(n.published_at)}
                    badge={isBull ? "БЫЧИЙ" : isBear ? "МЕДВЕЖИЙ" : "НЕЙТРАЛЬНЫЙ"}
                    headerActions={
                      <button
                        type="button"
                        onClick={() => setSideInspector(null)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        <ArrowLeft className="size-3" /> Стакан
                      </button>
                    }
                    className="h-full w-full min-w-0 max-w-full border-0 lg:w-full"
                    bodyClassName="p-0"
                  >
                    <div className="w-full min-w-0 divide-y divide-[var(--border-subtle)] overflow-x-hidden text-xs">
                      <div className="space-y-2 px-3 py-2.5">
                        <h3 className="break-words text-[12.5px] font-semibold leading-snug text-[var(--text-primary)]">
                          {n.title}
                        </h3>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                            Влияние: {n.is_breaking ? "ВАЖНО" : (n.impact_score ?? 5) >= 7 ? "ВАЖНО" : "СРЕДНЕ"}
                          </span>
                          <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--color-primary)]">
                            Актив: {displayCode}
                          </span>
                        </div>
                      </div>
                      <div className="space-y-2.5 px-3 py-2.5">
                        {n.summary || n.content ? (
                          <p className="select-text break-words whitespace-pre-wrap text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                            {n.summary || n.content}
                          </p>
                        ) : (
                          <p className="text-[11px] text-[var(--text-secondary)]">
                            Краткая сводка недоступна — откройте первоисточник для полного текста.
                          </p>
                        )}
                        {n.url ? (
                          <a
                            href={n.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--color-primary)] hover:opacity-90"
                          >
                            Открыть первоисточник →
                          </a>
                        ) : null}
                      </div>
                    </div>
                  </SplitViewInspector>
                );
              })()
            ) : sideInspector.kind === "option" ? (
              <OptionContractInspector
                data={sideInspector.data}
                onClose={() => setSideInspector(null)}
                onSideChange={(nextSide) =>
                  setSideInspector((prev) =>
                    prev?.kind === "option" ? { kind: "option", data: { ...prev.data, side: nextSide } } : prev,
                  )
                }
              />
            ) : (
              (() => {
                const ev = sideInspector.event;
                return (
                  <SplitViewInspector
                    open
                    onClose={() => setSideInspector(null)}
                    title={ev.title}
                    subtitle={`${ev.currency} · ${formatTerminalDateTime(ev.event_time)}`}
                    badge={String(ev.impact || "Medium").toUpperCase()}
                    headerActions={
                      <button
                        type="button"
                        onClick={() => setSideInspector(null)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        <ArrowLeft className="size-3" /> Стакан
                      </button>
                    }
                    className="h-full w-full min-w-0 max-w-full border-0 lg:w-full"
                    bodyClassName="p-0"
                  >
                    <div className="w-full min-w-0 divide-y divide-[var(--border-subtle)] overflow-x-hidden text-xs">
                      <div className="grid grid-cols-3 gap-1.5 px-3 py-2.5 font-mono tabular-nums">
                        <div className="min-w-0">
                          <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Факт</div>
                          <div className="mt-0.5 truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                            {ev.actual || "—"}
                          </div>
                        </div>
                        <div className="min-w-0">
                          <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Прогноз</div>
                          <div className="mt-0.5 truncate text-[12.5px] font-semibold text-[var(--text-secondary)]">
                            {ev.forecast || "—"}
                          </div>
                        </div>
                        <div className="min-w-0">
                          <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Пред.</div>
                          <div className="mt-0.5 truncate text-[12.5px] font-semibold text-[var(--text-secondary)]">
                            {ev.previous || "—"}
                          </div>
                        </div>
                      </div>
                      <div className="px-3 py-2.5 text-[11.5px] leading-relaxed break-words text-[var(--text-secondary)]">
                        {ev.description ||
                          `Макроэкономическое событие (${ev.currency}), влияющее на волатильность ${displayCode}.`}
                      </div>
                    </div>
                  </SplitViewInspector>
                );
              })()
            )}
          </div>
        ) : (
          <div key="microstructure" className="ht-inspector-content-swap flex h-full min-h-0 flex-1 flex-col">
            <PanelHeader
              title="DOM / Tick Tape"
              meta={
                <span className="text-[12px] font-normal text-[var(--text-secondary)]">
                  {activeWorkspaceSymbol}
                </span>
              }
              focused={workspace.state.focusedPanelId === "microstructure"}
              onToggleFocus={() => workspace.focusPanel("microstructure")}
              onClose={() => {
                if (workspace.state.focusedPanelId === "microstructure") workspace.focusPanel(null);
                workspace.togglePanel("microstructure", false);
              }}
            />
            <div className="min-h-0 flex-1 overflow-hidden">
              <MicrostructurePanel
                symbol={activeWorkspaceSymbol}
                initialPrice={activeWorkspaceSymbol === displayCode ? displayPrice : null}
                liquidations={liquidations}
                feedHealth={feedHealth}
                feedProvider={feedProvider}
                feedLatencyMs={feedLatencyMs}
                activeProvider={effectiveStreamProvider}
                resolvedProvider={marketStats?.provider || undefined}
                sourceSwitchKey={sourceSwitchKey}
                sourceSwitching={sourceSwitching}
                initialTicks={activeWorkspaceSymbol === displayCode ? bootstrapTicks : null}
                bootstrapLoading={bootstrapLoading}
              />
            </div>
          </div>
        )
      }
      strip={null}
      bottomDock={
        <>
          {/* Dock Tab Bar (v1.4: white surface + compact blue active panel tabs) */}
          <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2">
            <PageTabs<DockTab>
              variant="panel"
              fullWidth={false}
              aria-label="Вкладки нижней панели актива"
              items={dockTabs}
              value={dockTab}
              onChange={(next) => {
                setDockTab(next);
                setDockCollapsed(false);
              }}
              className="border-0 bg-transparent px-0"
            />

          <div className="flex shrink-0 items-center gap-1">
            <IconButton
              size="xs"
              variant="ghost"
              active={workspace.state.focusedPanelId === "dock"}
              label={workspace.state.focusedPanelId === "dock" ? "Восстановить раскладку" : "Развернуть панель (Focus)"}
              icon={workspace.state.focusedPanelId === "dock" ? <Minimize2 /> : <Maximize2 />}
              onClick={() => {
                setDockCollapsed(false);
                workspace.focusPanel("dock");
              }}
            />
            <button
              type="button"
              onClick={() => setDockCollapsed((v) => !v)}
              className="flex size-6 items-center justify-center rounded-[var(--radius-control)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              title={dockCollapsed ? "Развернуть нижнюю панель" : "Свернуть нижнюю панель"}
            >
              <ChevronDown
                data-open={dockCollapsed ? "true" : "false"}
                className="ht-chevron size-3.5"
              />
            </button>
            <IconButton
              size="xs"
              variant="ghost"
              label="Скрыть нижнюю панель"
              icon={<X />}
              onClick={() => {
                if (workspace.state.focusedPanelId === "dock") workspace.focusPanel(null);
                workspace.togglePanel("dock", false);
              }}
            />
          </div>
        </div>

        {/* Dock Content: table tabs own internal row scroll with sticky thead & white footer; analytics tabs scroll independently */}
        {!dockCollapsed ? (
          <div
            key={dockTab}
            className={
              dockTab === "robots" ||
              dockTab === "positions" ||
              dockTab === "deals" ||
              dockTab === "news" ||
              dockTab === "calendar"
                ? "ht-tab-panel-enter flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg-surface)]"
                : "ht-tab-panel-enter pro-scroll min-h-0 flex-1 overflow-y-auto bg-[var(--bg-workspace)] p-2"
            }
          >
            {dockTab === "robots" && effectiveMode === "portfolio" ? (
              <DataTable
                key="asset-robots-v1"
                tableId="asset-robots-v1"
                data={filteredRobotsList}
                className="h-full rounded-none border-0"
                loading={loadingMeta}
                skeletonRows={5}
                getRowId={(r) => r.id}
                selectable={false}
                enableColumnManager={false}
                enableExport={false}
                paginate
                emptyText={`Нет подключённых роботов для ${displayCode}`}
                rowClassName={(r) =>
                  sideInspector?.kind === "robot" && sideInspector.robotId === r.id ? "bg-[var(--bg-toolbar)]" : ""
                }
                onRowClick={(r) => {
                  setSelectedRobotId(r.id);
                  setSideInspector((prev) =>
                    prev?.kind === "robot" && prev.robotId === r.id ? null : { kind: "robot", robotId: r.id },
                  );
                }}
                columns={[
                      {
                        id: "name",
                        header: "Робот MT5 / Статус",
                        sortable: true,
                        accessor: (r) => r.name,
                        render: (r) => {
                          const label = r.name.includes(String(r.magic_number)) ? r.name : `${r.name} #${r.magic_number}`;
                          const age = telemetryAge(r.live_state_json, Date.now());
                          const stale = isStaleEaAge(age);
                          const fields = telemetryFields(r.live_state_json);
                          const state = String(fields.state ?? fields.regime ?? r.live_status ?? "—");
                          const cleanVer = formatCleanVersion(fields.version ?? r.version);
                          const cleanTf = formatCleanTimeframe(fields.timeframe ?? r.timeframe);
                          const stBadge = {
                            text: stale ? freshnessLabel(age) : `${state} · ${freshnessLabel(age)}`,
                            color: stale || state !== "ACTIVE" ? "var(--color-warning)" : "var(--color-profit)",
                          };
                          const metaParts = [
                            [r.symbol, cleanTf].filter(Boolean).join(" "),
                            cleanVer,
                            r.account_login ? `MT5 ${r.account_login}` : "",
                            r.seq ? `seq #${r.seq}` : "",
                          ].filter(Boolean);
                          return (
                            <div>
                              <div className="flex items-center gap-1.5">
                                <span className="font-medium text-[var(--text-primary)]">{label}</span>
                                <span
                                  className="rounded-[2px] border px-1 font-mono text-[9px] font-semibold tabular-nums"
                                  style={{ borderColor: stBadge.color, color: stBadge.color }}
                                >
                                  {stBadge.text}
                                </span>
                              </div>
                              <div className="font-mono text-[10px] tabular-nums text-[var(--text-secondary)]">
                                {metaParts.join(" · ")}
                              </div>
                            </div>
                          );
                        },
                      },
                      {
                        id: "regime",
                        header: "Режим / Тренд",
                        sortable: true,
                        accessor: (r) => String((r.live_state_json as Record<string, unknown> | undefined)?.regime ?? r.live_status ?? ""),
                        render: (r) => {
                          const st = telemetryFields(r.live_state_json);
                          const regime = String(st.regime ?? r.live_status ?? "Ожидание");
                          const bias = String(st.signal_bias ?? "");
                          return (
                            <div>
                              <div style={{ color: regime === "ACTIVE" ? "var(--color-profit)" : "var(--color-warning)" }}>{regime}</div>
                              <div className="text-[10px] text-[var(--text-secondary)]">{bias || "—"}</div>
                            </div>
                          );
                        },
                      },
                      {
                        id: "wait_reason",
                        header: "Условие входа",
                        accessor: (r) => String((r.live_state_json as Record<string, unknown> | undefined)?.wait_reason ?? "—"),
                        render: (r) => {
                          const st = telemetryFields(r.live_state_json);
                          const reason = String(st.next_entry_condition ?? st.wait_reason ?? st.day_reason ?? "—");
                          return (
                            <span
                              className="block max-w-[220px] whitespace-normal break-words text-[10.5px] text-[var(--text-secondary)]"
                              title={reason}
                            >
                              {reason}
                            </span>
                          );
                        },
                      },
                      {
                        id: "rsi_er",
                        header: "RSI / ER",
                        numeric: true,
                        align: "right",
                        sortable: true,
                        accessor: (r) => extractTelemetryNum(r.live_state_json, "rsi_m5") ?? 0,
                        render: (r) => {
                          const rsi = extractTelemetryNum(r.live_state_json, "rsi_m5");
                          const er = extractTelemetryNum(r.live_state_json, "er_h1");
                          return (
                            <span className="font-mono tabular-nums">
                              {rsi !== null ? rsi.toFixed(1) : "—"} / {er !== null ? er.toFixed(2) : "—"}
                            </span>
                          );
                        },
                      },
                      {
                        id: "balance_work",
                        header: "Balance / Work",
                        numeric: true,
                        align: "right",
                        sortable: true,
                        accessor: (r) => extractTelemetryNum(r.live_state_json, "balance") ?? 0,
                        render: (r) => {
                          const money = (r.live_state_json?.money_display ?? {}) as Record<string, string | null>;
                          if (privacyMode) return <span className="font-mono tabular-nums">••••</span>;
                          const balStr = money.balance ?? "—";
                          const workStr = money.work_balance ?? "—";
                          return (
                            <div className="font-mono text-[10.5px] tabular-nums">
                              <div className="text-[var(--text-primary)]">{balStr}</div>
                              {workStr !== "—" && workStr !== balStr ? (
                                <div className="text-[9.5px] text-[var(--text-secondary)]">{workStr}</div>
                              ) : null}
                            </div>
                          );
                        },
                      },
                      {
                        id: "day_pnl",
                        header: "Day PnL",
                        numeric: true,
                        align: "right",
                        sortable: true,
                        accessor: (r) => extractTelemetryNum(r.live_state_json, "day_pnl") ?? 0,
                        render: (r) => {
                          const dayPnl = extractTelemetryNum(r.live_state_json, "day_pnl");
                          return (
                            <span
                              className={`font-mono font-semibold tabular-nums ${
                                (dayPnl ?? 0) > 0
                                  ? "text-[var(--color-profit)]"
                                  : (dayPnl ?? 0) < 0
                                    ? "text-[var(--color-loss)]"
                                    : "text-[var(--text-secondary)]"
                              }`}
                            >
                              {privacyMode
                                ? "••••"
                                : String((r.live_state_json?.money_display as Record<string, unknown> | undefined)?.day_pnl ?? "—")}
                            </span>
                          );
                        },
                      },
                    ]}
              />
            ) : dockTab === "positions" && effectiveMode === "portfolio" ? (
              <DataTable
                key="asset-positions-v1"
                tableId="asset-positions-v1"
                data={filteredOpenPositions}
                className="h-full rounded-none border-0"
                loading={loadingMeta}
                skeletonRows={5}
                getRowId={(p) => String(p.position_ticket)}
                selectable={false}
                enableColumnManager={false}
                enableExport={false}
                searchable
                paginate
                searchPlaceholder="Поиск по позициям…"
                emptyText={`Нет открытых позиций по ${displayCode}`}
                rowClassName={(p) =>
                  sideInspector?.kind === "position" && sideInspector.position.position_ticket === p.position_ticket
                    ? "bg-[var(--bg-toolbar)]"
                    : ""
                }
                onRowClick={(p) =>
                  setSideInspector((prev) =>
                    prev?.kind === "position" && prev.position.position_ticket === p.position_ticket
                      ? null
                      : { kind: "position", position: p },
                  )
                }
                columns={[
                  {
                    id: "position_ticket",
                    header: "Тикет",
                    sortable: true,
                    accessor: (p) => p.position_ticket,
                    render: (p) => <span className="font-mono text-[var(--text-secondary)]">#{p.position_ticket}</span>,
                  },
                  {
                    id: "account_name",
                    header: "Счёт",
                    sortable: true,
                    accessor: (p) => p.account_name,
                  },
                  {
                    id: "symbol",
                    header: "Символ",
                    sortable: true,
                    accessor: (p) => p.symbol,
                    render: (p) => <span className="font-mono font-semibold text-[var(--text-primary)]">{p.symbol}</span>,
                  },
                  {
                    id: "side",
                    header: "Сторона",
                    sortable: true,
                    accessor: (p) => p.side,
                    render: (p) => (
                      <span className={`font-mono font-semibold ${p.side.toUpperCase() === "BUY" ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
                        {p.side}
                      </span>
                    ),
                  },
                  {
                    id: "volume",
                    header: "Лот",
                    numeric: true,
                    align: "right",
                    sortable: true,
                    accessor: (p) => p.volume,
                    render: (p) => <span className="font-mono tabular-nums">{p.volume.toFixed(2)}</span>,
                  },
                  {
                    id: "open_price",
                    header: "Вход",
                    numeric: true,
                    align: "right",
                    sortable: true,
                    accessor: (p) => p.open_price,
                    render: (p) => <span className="font-mono tabular-nums text-[var(--text-secondary)]">{formatQuotePrice(p.open_price)}</span>,
                  },
                  {
                    id: "current_price",
                    header: "Текущая",
                    numeric: true,
                    align: "right",
                    sortable: true,
                    accessor: (p) => p.current_price,
                    render: (p) => <span className="font-mono tabular-nums">{formatQuotePrice(p.current_price)}</span>,
                  },
                  {
                    id: "sl_tp",
                    header: "SL / TP",
                    numeric: true,
                    align: "right",
                    render: (p) => (
                      <span className="font-mono tabular-nums text-[var(--text-secondary)]">
                        {p.sl > 0 ? formatQuotePrice(p.sl) : "—"} / {p.tp > 0 ? formatQuotePrice(p.tp) : "—"}
                        {p.point && p.point > 0 ? (
                          <small className="block text-[9px]">
                            SL {p.sl > 0 ? Math.round(Math.abs(p.current_price - p.sl) / p.point) : "—"} п. · TP {p.tp > 0 ? Math.round(Math.abs(p.tp - p.current_price) / p.point) : "—"} п.
                          </small>
                        ) : null}
                      </span>
                    ),
                  },
                  {
                    id: "profit_usd",
                    header: "PnL (USD)",
                    numeric: true,
                    align: "right",
                    sortable: true,
                    accessor: (p) => p.profit_usd,
                    render: (p) => (
                      <span className={`font-mono font-semibold tabular-nums ${p.profit_usd >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
                        {formatSignedUsd(p.profit_usd, privacyMode)}
                        {p.open_price > 0 ? (
                          <small className="block text-[9px]">
                            {((p.current_price / p.open_price - 1) * 100 * (p.side === "SELL" ? -1 : 1)).toFixed(2)}%
                            {p.point && p.point > 0 ? ` · ${Math.round(Math.abs(p.current_price - p.open_price) / p.point)} п.` : ""}
                          </small>
                        ) : null}
                      </span>
                    ),
                  },
                ]}
              />
            ) : dockTab === "deals" && effectiveMode === "portfolio" ? (
              <DataTable<RoundTripTrade>
                key="asset-deals-v2"
                tableId="asset-deals-v2"
                data={filteredDeals}
                className="h-full rounded-none border-0"
                loading={loadingMeta || dealsLoading}
                skeletonRows={5}
                getRowId={(d) => d.id}
                selectable={false}
                enableColumnManager={false}
                enableExport={false}
                searchable
                paginate
                searchPlaceholder="Поиск по сделкам…"
                emptyText={`История сделок по ${displayCode} пуста`}
                onRowClick={(d) =>
                  setSideInspector((prev) =>
                    prev?.kind === "trade" && prev.trade.id === d.id ? null : { kind: "trade", trade: d },
                  )
                }
                rowClassName={(d) =>
                  sideInspector?.kind === "trade" && sideInspector.trade.id === d.id ? "bg-[var(--bg-toolbar)]" : ""
                }
                columns={[
                      {
                        id: "position_id",
                        header: "ID",
                        sortable: true,
                        accessor: (d) => d.position_id,
                        render: (d) => (
                          <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                            #{d.position_id}
                          </span>
                        ),
                      },
                      {
                        id: "time_range",
                        header: "Вход / Выход (UTC)",
                        sortable: true,
                        accessor: (d) => d.close_time_msc,
                        render: (d) => (
                          <div className="font-mono text-[10.5px] leading-tight tabular-nums">
                            <div className="text-[var(--text-secondary)]">
                              {formatTerminalDateTime(d.open_time_utc)}
                            </div>
                            <div className="text-[var(--text-secondary)]">
                              → {formatTerminalDateTime(d.close_time_utc)}
                            </div>
                          </div>
                        ),
                      },
                      {
                        id: "account_display",
                        header: "Счёт",
                        sortable: true,
                        accessor: (d) => d.account_display || d.account_name,
                        render: (d) => (
                          <span className="font-sans text-[11px] text-[var(--text-primary)]">
                            {d.account_display ||
                              formatAccountLabel({
                                name: d.account_name,
                                mt5_login: d.account_login,
                                broker_name: d.broker_name,
                                id: d.account_id,
                              })}
                          </span>
                        ),
                      },
                      {
                        id: "side",
                        header: "Направление",
                        sortable: true,
                        accessor: (d) => d.side,
                        render: (d) => {
                          const isLong = String(d.side || "").toUpperCase() === "LONG" || String(d.side || "").toUpperCase() === "BUY";
                          return (
                            <span className={`font-mono text-[11px] font-semibold ${isLong ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
                              {isLong ? "BUY" : "SELL"}
                            </span>
                          );
                        },
                      },
                      {
                        id: "volume_lots",
                        header: "Объём",
                        numeric: true,
                        align: "right",
                        sortable: true,
                        accessor: (d) => d.volume_lots,
                        render: (d) => <span className="font-mono text-[11px] tabular-nums">{Number(d.volume_lots || 0).toFixed(2)}</span>,
                      },
                      {
                        id: "entry_price",
                        header: "Цена входа",
                        numeric: true,
                        align: "right",
                        sortable: true,
                        accessor: (d) => d.entry_price,
                        render: (d) => (
                          <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                            {formatTradePrice(d.entry_price)}
                          </span>
                        ),
                      },
                      {
                        id: "exit_price",
                        header: "Цена выхода",
                        numeric: true,
                        align: "right",
                        sortable: true,
                        accessor: (d) => d.exit_price,
                        render: (d) => (
                          <span className="font-mono text-[11px] text-[var(--text-primary)] tabular-nums">
                            {formatTradePrice(d.exit_price)}
                          </span>
                        ),
                      },
                      {
                        id: "commission_swap_usd",
                        header: "Ком. / Своп",
                        numeric: true,
                        align: "right",
                        sortable: true,
                        accessor: (d) => d.commission_swap_usd ?? Number(d.commission_usd || 0) + Number(d.swap_usd || 0),
                        render: (d) => (
                          <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                            {formatSignedUsd(d.commission_swap_usd ?? Number(d.commission_usd || 0) + Number(d.swap_usd || 0), privacyMode)}
                          </span>
                        ),
                      },
                      {
                        id: "net_pnl_usd",
                        header: "Чистый PnL",
                        numeric: true,
                        align: "right",
                        sortable: true,
                        accessor: (d) => d.net_pnl_usd,
                        render: (d) => {
                          const isCent = (d.currency || "").toUpperCase() === "USC";
                          return (
                            <div className="font-mono leading-tight tabular-nums">
                              <div className={`text-[11px] font-semibold ${d.net_pnl_usd >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
                                {formatSignedUsd(d.net_pnl_usd, privacyMode)}
                              </div>
                              {isCent && !privacyMode ? (
                                <div className="text-[9.5px] text-[var(--text-secondary)]">
                                  {d.net_pnl_usd >= 0 ? "+" : "-"}
                                  {Math.abs(d.net_pnl_usd * 100).toFixed(0)} USC
                                </div>
                              ) : null}
                            </div>
                          );
                        },
                      },
                      {
                        id: "robot_name",
                        header: "Робот / Magic",
                        sortable: true,
                        accessor: (d) => d.robot_name || "Ручная",
                        render: (d) => (
                          <span className="font-sans text-[11px] text-[var(--text-secondary)]">
                            {d.magic_number > 0 ? `${d.robot_name} (#${d.magic_number})` : "Ручная"}
                          </span>
                        ),
                      },
                    ]}
              />
            ) : dockTab === "news" ? (
              <DataTable
                key="asset-news-v2"
                tableId="asset-news-v2"
                data={marketNews}
                className="h-full rounded-none border-0"
                loading={loadingMeta}
                skeletonRows={5}
                getRowId={(n) => n.id}
                selectable={false}
                enableColumnManager={false}
                enableExport={false}
                searchable
                paginate
                searchPlaceholder="Поиск по новостям…"
                emptyText={`Нет свежих новостей по ${displayCode}`}
                rowClassName={(n) =>
                  sideInspector?.kind === "news" && sideInspector.item.id === n.id ? "bg-[var(--bg-toolbar)]" : ""
                }
                onRowClick={(n) =>
                  setSideInspector((prev) =>
                    prev?.kind === "news" && prev.item.id === n.id ? null : { kind: "news", item: n },
                  )
                }
                columns={
                  [
                    {
                      id: "published_at",
                      header: "Время",
                      sortable: true,
                      accessor: (n) => n.published_at,
                      render: (n) => (
                        <span className="whitespace-nowrap pl-1 font-mono text-[11px] tabular-nums text-[var(--text-secondary)]">
                          {formatTerminalDateTime(n.published_at)}
                        </span>
                      ),
                    },
                    {
                      id: "impact",
                      header: "Важность",
                      sortable: true,
                      accessor: (n) => (n.is_breaking ? 10 : n.impact_score ?? 5),
                      render: (n) => {
                        const score = n.is_breaking ? 10 : (n.impact_score ?? 5);
                        if (score >= 7) {
                          return (
                            <span className="rounded-[2px] border border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)] px-1.5 py-0.5 font-mono text-[9.5px] font-bold uppercase text-[var(--color-loss)]">
                              ВАЖНО
                            </span>
                          );
                        }
                        if (score >= 4) {
                          return (
                            <span className="rounded-[2px] border border-[var(--color-warning)]/40 bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[9.5px] font-semibold uppercase text-[var(--color-warning)]">
                              СРЕДНЕ
                            </span>
                          );
                        }
                        return (
                          <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[9.5px] uppercase text-[var(--text-secondary)]">
                            ОБЗОР
                          </span>
                        );
                      },
                    },
                    {
                      id: "source",
                      header: "Источник",
                      sortable: true,
                      accessor: (n) => n.source,
                      render: (n) => (
                        <span className="whitespace-nowrap font-mono text-[11px] text-[var(--text-secondary)]">
                          {n.source}
                        </span>
                      ),
                    },
                    {
                      id: "title",
                      header: "Заголовок",
                      sortable: true,
                      accessor: (n) => n.title,
                      render: (n) => <span className="text-[11.5px] text-[var(--text-primary)]">{n.title}</span>,
                    },
                    {
                      id: "sentiment",
                      header: "Тональность",
                      align: "right",
                      sortable: true,
                      accessor: (n) => n.sentiment || "neutral",
                      render: (n) => {
                        const s = (n.sentiment || "neutral").toLowerCase();
                        const isBull = s.includes("bull") || s.includes("pos");
                        const isBear = s.includes("bear") || s.includes("neg");
                        return (
                          <span
                            className="inline-block rounded-[2px] border px-1.5 py-0.5 font-mono text-[9.5px] font-semibold uppercase"
                            style={{
                              borderColor: isBull ? "var(--color-profit)" : isBear ? "var(--color-loss)" : "var(--border-subtle)",
                              backgroundColor: isBull ? "var(--bg-flash-up)" : isBear ? "var(--bg-flash-down)" : "var(--bg-toolbar)",
                              color: isBull ? "var(--color-profit)" : isBear ? "var(--color-loss)" : "var(--text-secondary)",
                            }}
                          >
                            {isBull ? "БЫЧИЙ" : isBear ? "МЕДВЕЖИЙ" : "НЕЙТРАЛЬНЫЙ"}
                          </span>
                        );
                      },
                    },
                  ] as DataTableColumn<typeof marketNews[number]>[]
                }
              />
            ) : dockTab === "calendar" ? (
              <DataTable
                key="asset-calendar-v2"
                tableId="asset-calendar-v2"
                data={marketCalendar}
                className="h-full rounded-none border-0"
                loading={loadingMeta}
                skeletonRows={5}
                getRowId={(ev) => ev.id}
                selectable={false}
                enableColumnManager={false}
                enableExport={false}
                searchable
                paginate
                searchPlaceholder="Поиск по календарю…"
                emptyText="Ближайших макрособытий не найдено"
                rowClassName={(ev) =>
                  sideInspector?.kind === "calendar" && sideInspector.event.id === ev.id ? "bg-[var(--bg-toolbar)]" : ""
                }
                onRowClick={(ev) =>
                  setSideInspector((prev) =>
                    prev?.kind === "calendar" && prev.event.id === ev.id ? null : { kind: "calendar", event: ev },
                  )
                }
                columns={
                  [
                    {
                      id: "event_time",
                      header: "Время",
                      sortable: true,
                      accessor: (ev) => ev.event_time,
                      render: (ev) => (
                        <span className="whitespace-nowrap pl-1 font-mono text-[11px] tabular-nums text-[var(--text-secondary)]">
                          {formatTerminalDateTime(ev.event_time)}
                        </span>
                      ),
                    },
                    {
                      id: "impact",
                      header: "Важность",
                      sortable: true,
                      accessor: (ev) => ev.impact || "medium",
                      render: (ev) => {
                        const imp = String(ev.impact || "medium").toLowerCase();
                        const isHigh = imp.includes("high") || imp === "3";
                        const isMed = imp.includes("med") || imp === "2";
                        const activeColor = isHigh
                          ? "var(--color-loss)"
                          : isMed
                            ? "var(--color-warning)"
                            : "var(--color-profit)";
                        const level = isHigh ? 3 : isMed ? 2 : 1;
                        const label = isHigh ? "Высокая важность" : isMed ? "Средняя важность" : "Низкая важность";
                        return (
                          <span
                            title={label}
                            aria-label={label}
                            className="inline-flex items-center gap-1 rounded-[2px] px-1.5 py-0.5"
                            style={{
                              backgroundColor: isHigh
                                ? "var(--bg-flash-down)"
                                : isMed
                                  ? "rgba(217, 119, 6, 0.14)"
                                  : "var(--bg-flash-up)",
                            }}
                          >
                            <span className="inline-flex items-end gap-[2px]" aria-hidden="true">
                              {[1, 2, 3].map((bar) => (
                                <span
                                  key={bar}
                                  className="inline-block w-[3px] rounded-[1px]"
                                  style={{
                                    height: bar === 1 ? "5px" : bar === 2 ? "8px" : "11px",
                                    backgroundColor: bar <= level ? activeColor : "var(--border-subtle)",
                                  }}
                                />
                              ))}
                            </span>
                            <span
                              className="inline-block size-1.5 rounded-full"
                              style={{ backgroundColor: activeColor }}
                            />
                          </span>
                        );
                      },
                    },
                    {
                      id: "currency",
                      header: "Валюта",
                      sortable: true,
                      accessor: (ev) => ev.currency,
                      render: (ev) => (
                        <span className="rounded-[2px] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--color-warning)]">
                          {ev.currency}
                        </span>
                      ),
                    },
                    {
                      id: "title",
                      header: "Событие",
                      sortable: true,
                      accessor: (ev) => ev.title,
                      render: (ev) => <span className="text-[11.5px] text-[var(--text-primary)]">{ev.title}</span>,
                    },
                    {
                      id: "actual",
                      header: "Факт",
                      numeric: true,
                      align: "right",
                      sortable: true,
                      accessor: (ev) => ev.actual || "",
                      render: (ev) => {
                        const aNum = Number.parseFloat(String(ev.actual || "").replace(/[^0-9.-]/g, ""));
                        const fNum = Number.parseFloat(String(ev.forecast || "").replace(/[^0-9.-]/g, ""));
                        const hasCompare = !Number.isNaN(aNum) && !Number.isNaN(fNum);
                        const cls = !ev.actual
                          ? "text-[var(--text-secondary)]"
                          : hasCompare
                            ? aNum >= fNum
                              ? "font-semibold text-[var(--color-profit)]"
                              : "font-semibold text-[var(--color-loss)]"
                            : "font-semibold text-[var(--text-primary)]";
                        return <span className={`font-mono tabular-nums ${cls}`}>{ev.actual || "—"}</span>;
                      },
                    },
                    {
                      id: "forecast",
                      header: "Прогноз",
                      numeric: true,
                      align: "right",
                      sortable: true,
                      accessor: (ev) => ev.forecast || "",
                      render: (ev) => <span className="font-mono tabular-nums text-[var(--text-secondary)]">{ev.forecast || "—"}</span>,
                    },
                    {
                      id: "previous",
                      header: "Пред.",
                      numeric: true,
                      align: "right",
                      sortable: true,
                      accessor: (ev) => ev.previous || "",
                      render: (ev) => <span className="font-mono tabular-nums text-[var(--text-secondary)]">{ev.previous || "—"}</span>,
                    },
                  ] as DataTableColumn<typeof marketCalendar[number]>[]
                }
              />
            ) : dockTab === "derivatives" ? (
              <div className="flex flex-col gap-2 px-1.5 py-1.5 font-sans">
                {/* Compact metadata bar with report date and sources (no repeated title per §3.22) */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="financial-number text-[11px] font-medium text-[var(--text-secondary)]">
                      {displayCode}
                    </span>
                    {derivativesData?.cot?.report_date ? (
                      <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] tabular-nums">
                        Отчёт от {derivativesData.cot.report_date}
                      </span>
                    ) : derivativesData?.treasury?.[0]?.date ? (
                      <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] tabular-nums">
                        Данные от {derivativesData.treasury[0].date}
                      </span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    {derivativesData ? (
                      (derivativesData.sources?.length ? derivativesData.sources : ["CFTC COT", "U.S. Treasury"]).map((src) => (
                        <span
                          key={src}
                          className="whitespace-nowrap rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--text-secondary)]"
                        >
                          {src}
                        </span>
                      ))
                    ) : (
                      <TerminalSkeleton className="h-5 w-44" />
                    )}
                  </div>
                </div>

                {!derivativesData ? (
                  <TableSkeleton rows={5} columns={4} showFilterBar={false} showAvatar={false} borderless />
                ) : derivativesData.kind === "crypto" ? (
                  /* CRYPTO DERIVATIVES (Binance Futures / Deribit) */
                  <div className="space-y-2">
                    <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-5">
                      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                        <div className="text-[11px] text-[var(--text-secondary)]">Funding Rate (8ч)</div>
                        <div
                          className="mt-0.5 font-mono text-[15px] font-semibold leading-tight tabular-nums"
                          style={{ color: (derivativesData.metrics.funding_rate_pct ?? 0) >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
                        >
                          {derivativesData.metrics.funding_rate_pct !== undefined
                            ? `${derivativesData.metrics.funding_rate_pct >= 0 ? "+" : ""}${derivativesData.metrics.funding_rate_pct.toFixed(4)}%`
                            : "—"}
                        </div>
                        <div className="mt-0.5 text-[10px] text-[var(--text-secondary)]">
                          {(derivativesData.metrics.funding_rate_pct ?? 0) > 0
                            ? "Лонги платят шортам"
                            : (derivativesData.metrics.funding_rate_pct ?? 0) < 0
                              ? "Шорты платят лонгам"
                              : "Нейтральная ставка"}
                        </div>
                      </div>

                      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                        <div className="text-[11px] text-[var(--text-secondary)]">Открытый интерес (OI)</div>
                        <div className="mt-0.5 font-mono text-[15px] font-semibold leading-tight text-[var(--text-primary)] tabular-nums">
                          {derivativesData.metrics.open_interest
                            ? formatDynamicVolume(derivativesData.metrics.open_interest)
                            : "—"}
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
                          Mark: {formatQuotePrice(derivativesData.metrics.mark_price)}
                        </div>
                      </div>

                      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                        <div className="text-[11px] text-[var(--text-secondary)]">Long / Short Ratio</div>
                        <div
                          className="mt-0.5 font-mono text-[15px] font-semibold leading-tight tabular-nums"
                          style={{
                            color:
                              (derivativesData.metrics.long_short_ratio ?? 1) >= 1
                                ? "var(--color-profit)"
                                : "var(--color-loss)",
                          }}
                        >
                          {derivativesData.metrics.long_short_ratio
                            ? derivativesData.metrics.long_short_ratio.toFixed(2)
                            : "—"}
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
                          {derivativesData.metrics.long_account_pct
                            ? `L ${derivativesData.metrics.long_account_pct.toFixed(1)}% / S ${(derivativesData.metrics.short_account_pct ?? 0).toFixed(1)}%`
                            : "Аккаунты Binance 1ч"}
                        </div>
                      </div>

                      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                        <div className="text-[11px] text-[var(--text-secondary)]">Ликвидации (лента)</div>
                        <div className="mt-0.5 font-mono text-[15px] font-semibold leading-tight text-[var(--color-warning)] tabular-nums">
                          {liquidations.length > 0
                            ? `$${formatDynamicVolume(liquidations.reduce((s, l) => s + (l.usd_value || 0), 0))}`
                            : "$0"}
                        </div>
                        <div className="mt-0.5 text-[10px] text-[var(--text-secondary)]">
                          {liquidations.length} событий в сессии
                        </div>
                      </div>

                      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                        <div className="text-[11px] text-[var(--text-secondary)]">Deribit IV / HV</div>
                        <div className="mt-0.5 font-mono text-[15px] font-semibold leading-tight text-[var(--text-primary)] tabular-nums">
                          {derivativesData.metrics.deribit_hv_pct
                            ? `${derivativesData.metrics.deribit_hv_pct.toFixed(1)}%`
                            : "—"}
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
                          Index: {formatQuotePrice(derivativesData.metrics.index_price)}
                        </div>
                      </div>
                    </div>

                    {derivativesData.metrics.long_account_pct ? (
                      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                        <div className="mb-1 flex items-center justify-between text-[11px]">
                          <span className="font-mono font-medium text-[var(--color-profit)] tabular-nums">
                            Long {derivativesData.metrics.long_account_pct.toFixed(1)}%
                          </span>
                          <span className="text-[10.5px] text-[var(--text-secondary)]">Баланс позиций Binance Futures</span>
                          <span className="font-mono font-medium text-[var(--color-loss)] tabular-nums">
                            Short {(derivativesData.metrics.short_account_pct ?? 100 - derivativesData.metrics.long_account_pct).toFixed(1)}%
                          </span>
                        </div>
                        <div className="flex h-2 w-full overflow-hidden rounded-[2px] bg-[var(--bg-toolbar)]">
                          <div
                            className="ht-bar-fill h-full bg-[var(--color-profit)]"
                            style={{ width: `${Math.min(100, Math.max(0, derivativesData.metrics.long_account_pct))}%` }}
                          />
                          <div
                            className="ht-bar-fill h-full bg-[var(--color-loss)]"
                            style={{ width: `${Math.min(100, Math.max(0, 100 - derivativesData.metrics.long_account_pct))}%` }}
                          />
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : derivativesData.kind === "equity" ? (
                  /* US EQUITIES & ETFs OPTIONS METRICS */
                  <div className="space-y-2">
                    <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                        <div className="text-[11px] text-[var(--text-secondary)]">Put / Call Ratio</div>
                        <div
                          className="mt-0.5 font-mono text-[15px] font-semibold leading-tight tabular-nums"
                          style={{
                            color:
                              (derivativesData.metrics.put_call_ratio ?? 0) > 1
                                ? "var(--color-loss)"
                                : (derivativesData.metrics.put_call_ratio ?? 0) > 0
                                  ? "var(--color-profit)"
                                  : "var(--text-primary)",
                          }}
                        >
                          {derivativesData.metrics.put_call_ratio
                            ? derivativesData.metrics.put_call_ratio.toFixed(2)
                            : "—"}
                        </div>
                        <div className="mt-0.5 text-[10px] text-[var(--text-secondary)]">
                          {(derivativesData.metrics.put_call_ratio ?? 0) > 1
                            ? "Перевес защитных путов"
                            : "Бычий опционный настрой"}
                        </div>
                      </div>

                      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                        <div className="text-[11px] text-[var(--text-secondary)]">Implied Volatility (IV)</div>
                        <div className="mt-0.5 font-mono text-[15px] font-semibold leading-tight text-[var(--text-primary)] tabular-nums">
                          {derivativesData.metrics.iv_pct ? `${derivativesData.metrics.iv_pct.toFixed(1)}%` : "—"}
                        </div>
                        <div className="mt-0.5 text-[10px] text-[var(--text-secondary)]">Средняя IV цепочки</div>
                      </div>

                      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                        <div className="text-[11px] text-[var(--text-secondary)]">Объём опционов</div>
                        <div className="mt-0.5 font-mono text-[15px] font-semibold leading-tight text-[var(--text-primary)] tabular-nums">
                          {derivativesData.metrics.options_volume
                            ? formatDynamicVolume(derivativesData.metrics.options_volume)
                            : "—"}
                        </div>
                        <div className="mt-0.5 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
                          OI: {derivativesData.metrics.options_oi ? formatDynamicVolume(derivativesData.metrics.options_oi) : "—"}
                        </div>
                      </div>

                      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                        <div className="text-[11px] text-[var(--text-secondary)]">Max Pain</div>
                        <div className="mt-0.5 font-mono text-[15px] font-semibold leading-tight text-[var(--color-warning)] tabular-nums">
                          {derivativesData.metrics.max_pain ? `$${derivativesData.metrics.max_pain.toFixed(2)}` : "—"}
                        </div>
                        <div className="mt-0.5 text-[10px] text-[var(--text-secondary)]">Уровень экспирации</div>
                      </div>
                    </div>
                  </div>
                ) : (
                  /* COMMODITIES / FX / INDICES: CFTC COT + U.S. TREASURY YIELDS */
                  <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
                    {/* CFTC COT Positioning Block */}
                    <div className="flex flex-col gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 lg:col-span-7">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="text-[12px] font-semibold text-[var(--text-primary)]">
                            CFTC COT — Позиционирование крупных игроков
                          </div>
                          {derivativesData.cot?.market ? (
                            <div className="text-[10.5px] text-[var(--text-secondary)]">{derivativesData.cot.market}</div>
                          ) : null}
                        </div>
                        {derivativesData.cot ? (
                          <span
                            className="rounded-[2px] border px-1.5 py-0.5 text-[10px] font-semibold"
                            style={{
                              borderColor:
                                derivativesData.cot.noncomm_net >= 0 ? "var(--color-profit)" : "var(--color-loss)",
                              color:
                                derivativesData.cot.noncomm_net >= 0 ? "var(--color-profit)" : "var(--color-loss)",
                              backgroundColor:
                                derivativesData.cot.noncomm_net >= 0 ? "var(--bg-flash-up)" : "var(--bg-flash-down)",
                            }}
                          >
                            {derivativesData.cot.noncomm_net >= 0
                              ? "Бычий перевес фондов"
                              : "Медвежий перевес фондов"}
                            {derivativesData.cot.comm_net < 0 ? " · Хеджеры в чистом шорте" : " · Хеджеры в чистом лонге"}
                          </span>
                        ) : null}
                      </div>

                      {derivativesData.cot ? (
                        (() => {
                          const cot = derivativesData.cot;
                          const totalFund = Math.max(1, cot.noncomm_long + cot.noncomm_short);
                          const longPct = (cot.noncomm_long / totalFund) * 100;
                          const shortPct = 100 - longPct;
                          const fmtDelta = (v?: number | null) => {
                            if (v === null || v === undefined) return "—";
                            return `${v >= 0 ? "+" : ""}${v.toLocaleString("en-US")}`;
                          };
                          return (
                            <>
                              <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                                  <div className="text-[10.5px] text-[var(--text-secondary)]">Нетто фондов</div>
                                  <div
                                    className="mt-0.5 font-mono text-[15px] font-semibold leading-tight tabular-nums"
                                    style={{ color: cot.noncomm_net >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
                                  >
                                    {cot.noncomm_net >= 0 ? "+" : ""}
                                    {cot.noncomm_net.toLocaleString("en-US")}
                                  </div>
                                  <div className="mt-0.5 text-[10px] text-[var(--text-secondary)]">Managed Money</div>
                                </div>

                                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                                  <div className="text-[10.5px] text-[var(--text-secondary)]">Нетто хеджеров</div>
                                  <div
                                    className="mt-0.5 font-mono text-[15px] font-semibold leading-tight tabular-nums"
                                    style={{ color: cot.comm_net >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
                                  >
                                    {cot.comm_net >= 0 ? "+" : ""}
                                    {cot.comm_net.toLocaleString("en-US")}
                                  </div>
                                  <div className="mt-0.5 text-[10px] text-[var(--text-secondary)]">Commercials</div>
                                </div>

                                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                                  <div className="text-[10.5px] text-[var(--text-secondary)]">Открытый интерес</div>
                                  <div className="mt-0.5 font-mono text-[15px] font-semibold leading-tight text-[var(--text-primary)] tabular-nums">
                                    {cot.open_interest.toLocaleString("en-US")}
                                  </div>
                                  <div className="mt-0.5 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
                                    OI Δ: {fmtDelta(cot.oi_change)}
                                  </div>
                                </div>

                                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                                  <div className="text-[10.5px] text-[var(--text-secondary)]">Изм. за неделю Δ</div>
                                  <div
                                    className="mt-0.5 font-mono text-[15px] font-semibold leading-tight tabular-nums"
                                    style={{
                                      color:
                                        (cot.noncomm_net_change ?? 0) >= 0 ? "var(--color-profit)" : "var(--color-loss)",
                                    }}
                                  >
                                    {fmtDelta(cot.noncomm_net_change)}
                                  </div>
                                  <div className="mt-0.5 text-[10px] text-[var(--text-secondary)]">Фонды (WoW)</div>
                                </div>
                              </div>

                              {/* Visual Long vs Short Balance Bar */}
                              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                                <div className="mb-1 flex items-center justify-between font-mono text-[10.5px] tabular-nums">
                                  <span className="font-semibold text-[var(--color-profit)]">
                                    Long {longPct.toFixed(1)}% ({cot.noncomm_long.toLocaleString("en-US")} контр.)
                                  </span>
                                  <span className="font-sans text-[10px] text-[var(--text-secondary)]">
                                    Баланс фондов Long vs Short
                                  </span>
                                  <span className="font-semibold text-[var(--color-loss)]">
                                    Short {shortPct.toFixed(1)}% ({cot.noncomm_short.toLocaleString("en-US")} контр.)
                                  </span>
                                </div>
                                <div className="flex h-2 w-full overflow-hidden rounded-[2px] bg-[var(--bg-workspace)]">
                                  <div
                                    className="ht-bar-fill h-full bg-[var(--color-profit)]"
                                    style={{ width: `${longPct}%` }}
                                  />
                                  <div
                                    className="ht-bar-fill h-full bg-[var(--color-loss)]"
                                    style={{ width: `${shortPct}%` }}
                                  />
                                </div>
                              </div>
                            </>
                          );
                        })()
                      ) : (
                        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2.5 text-[11.5px] text-[var(--text-secondary)]">
                          Отчёт CFTC COT недоступен для инструмента {displayCode}.
                        </div>
                      )}
                    </div>

                    {/* U.S. Treasury Yields Block */}
                    <div className="flex flex-col gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 lg:col-span-5">
                      <div className="flex items-center justify-between">
                        <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                          Доходности казначейства США
                        </span>
                        <span className="font-mono text-[10px] text-[var(--text-secondary)]">
                          U.S. Treasury
                        </span>
                      </div>

                      {derivativesData.treasury?.length ? (
                        (() => {
                          const bills = derivativesData.treasury.find((t) =>
                            t.security.toLowerCase().includes("bills"),
                          );
                          const bonds = derivativesData.treasury.find((t) =>
                            t.security.toLowerCase().includes("bonds"),
                          );
                          const spread =
                            bills && bonds ? bonds.rate_pct - bills.rate_pct : null;
                          const isMetal = ["XAUUSD", "XAGUSD", "GOLD", "SILVER"].includes(canonSym);
                          const impactNote = isMetal
                            ? "Рост доходностей Treasuries усиливает доллар и оказывает давление на золото; снижение ставок поддерживает рост металлов."
                            : "Динамика кривой доходностей США задаёт стоимость капитала и спрос на доллар (USD) в кросс-активах.";
                          return (
                            <>
                              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                                {derivativesData.treasury.slice(0, 4).map((t) => (
                                  <div
                                    key={t.security}
                                    className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 py-1.5"
                                  >
                                    <span className="text-[11px] text-[var(--text-secondary)]">
                                      {t.security}
                                    </span>
                                    <span className="font-mono text-[13px] font-semibold text-[var(--text-primary)] tabular-nums">
                                      {t.rate_pct.toFixed(2)}%
                                    </span>
                                  </div>
                                ))}
                              </div>

                              {spread !== null ? (
                                <div className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 py-1.5 text-[11px]">
                                  <span className="text-[var(--text-secondary)]">Спред Bonds − Bills</span>
                                  <span
                                    className="font-mono text-[13px] font-semibold tabular-nums"
                                    style={{ color: spread >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
                                  >
                                    {spread >= 0 ? "+" : ""}
                                    {spread.toFixed(2)}%
                                  </span>
                                </div>
                              ) : null}

                              <p className="text-[11px] leading-snug text-[var(--text-secondary)]">
                                {impactNote}
                              </p>
                            </>
                          );
                        })()
                      ) : (
                        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2.5 text-[11.5px] text-[var(--text-secondary)]">
                          Нет свежих данных по доходностям казначейства США.
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            ) : dockTab === "liquidity" ? (
              <ExecutableLiquidityPanel symbol={canonSym} />
            ) : dockTab === "dividends" ? (
              <div className="p-1">
                <DividendDetailCard symbol={canonSym} compact />
              </div>
            ) : dockTab === "etf_holdings" ? (
              <EtfHoldingsPanel symbol={canonSym} />
            ) : dockTab === "options" ? (
              <AssetOptionsPanel
                symbol={canonSym}
                livePrice={displayPrice}
                selectedStrike={sideInspector?.kind === "option" ? sideInspector.data.row.strike : null}
                selectedSide={sideInspector?.kind === "option" ? sideInspector.data.side : null}
                onInspectOption={(payload) => setSideInspector({ kind: "option", data: payload })}
                onCountChange={setOptionsCount}
              />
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
  valueRef,
}: {
  label: string;
  value: string;
  tone?: "bull" | "bear" | "neutral";
  valueRef?: React.RefObject<HTMLSpanElement | null>;
}) {
  const color =
    tone === "bull" ? "text-[var(--color-profit)]" : tone === "bear" ? "text-[var(--color-loss)]" : "text-[var(--text-primary)]";
  return (
    <div className="flex flex-col leading-tight">
      <span className="text-[10px] text-[var(--text-secondary)]">{label}</span>
      <span ref={valueRef} className={`font-mono text-[12px] font-semibold tabular-nums ${color}`}>
        {value}
      </span>
    </div>
  );
}
