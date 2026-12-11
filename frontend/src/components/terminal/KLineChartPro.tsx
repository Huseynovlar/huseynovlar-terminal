import { useCallback, useEffect, useRef, useState } from "react";

import {
  type Chart,
  dispose,
  init,
  type KLineData,
  type OverlayMode,
} from "klinecharts";
import {
  Camera,
  Clock,
  Eye,
  EyeOff,
  GitBranch,
  Layers,
  Loader2,
  Lock,
  Magnet,
  Minus,
  MousePointer2,
  Redo2,
  Ruler,
  SlidersHorizontal,
  Trash2,
  TrendingUp,
  Type,
  Undo2,
  Unlock,
} from "lucide-react";

import { useContextMenu } from "@/components/core/ContextMenu";
import { DEFAULT_LIVE_FRESHNESS_MS, isLiveDataFresh } from "@/design-system";
import {
  buildChartMarkersQuery,
  formatDealsCounterLabel,
  mergeChartMarkerDeals,
  replaceChartMarkersInWindow,
} from "./asset-deals-sync";
import {
  copyTextWithFeedback,
  triggerNewAlert,
  triggerOpenCalc,
  triggerOpenResearchNote,
} from "@/components/core/context-menu-builders";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { formatHotkeyLabel } from "@/framework/hotkeys";
import { canonicalMarketSymbol, marketWsHub } from "@/framework/open-market-ws";
import { soundEngine } from "@/framework/sound-engine";
import { TerminalDropdown } from "@/framework/templates";
import { historyChanged, useLiveEvents } from "@/framework/use-live-socket";
import { observeResizeRaf } from "@/lib/motion";
import {
  formatProviderLabel,
  type MarketFeedHealth,
  type MarketTickEvent,
  parseBarUpdateFrame,
  parseTickFrame,
  sourceMatchesProvider,
} from "@/framework/use-market-stream";
import { exportFile } from "@/lib/export-file";
import {
  applyTickToBar,
  type ChartMode,
  normalizeChartMode,
  reconcileAuthoritativeBar,
  type TrackedBar,
} from "@/lib/market-bar-engine";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";
import { ensureTradeOverlays, type PriceBadge } from "./mt5-overlays";
import { updateOrderObservations, type PendingOrderObservation } from "./pending-orders";

function getSymbolPricePrecision(sym: string, refPrice?: number | null): number {
  const s = sym.trim().toUpperCase();
  const jpyPairs = new Set(["USDJPY", "EURJPY", "GBPJPY", "AUDJPY", "CADJPY", "CHFJPY", "NZDJPY"]);
  if (jpyPairs.has(s)) return 3;
  const fx5Pairs = new Set([
    "EURUSD",
    "GBPUSD",
    "USDCHF",
    "USDCAD",
    "AUDUSD",
    "NZDUSD",
    "EURGBP",
    "EURAUD",
    "EURCHF",
    "AUDCAD",
    "AUDNZD",
    "GBPCHF",
  ]);
  if (fx5Pairs.has(s)) return 5;
  const threeDecAssets = new Set(["USOIL", "UKOIL", "XAGUSD", "NGAS", "DXY", "COPPER", "WTI", "BRENT"]);
  if (threeDecAssets.has(s)) return 3;
  if (typeof refPrice === "number" && Number.isFinite(refPrice) && refPrice > 0) {
    if (refPrice < 0.0001) return 8;
    if (refPrice < 0.001) return 7;
    if (refPrice < 0.01) return 6;
    if (refPrice < 1.0) return 5;
    if (refPrice < 10.0) return 4;
  }
  return 2;
}

function buildKLineChartStyles(isDark: boolean) {
  const gridColor = isDark ? "#151C28" : "#E2E8F0";
  const axisLine = isDark ? "#1E2634" : "#CBD5E1";
  const axisText = isDark ? "#94A3B8" : "#475569";
  const xAxisText = isDark ? "#64748B" : "#475569";
  const bull = isDark ? "#10B981" : "#059669";
  const bear = isDark ? "#F43F5E" : "#E11D48";
  const crossLine = isDark ? "#3B82F6" : "#64748B";
  const crossTextBg = isDark ? "#171E2B" : "#0F172A";
  const crossTextColor = isDark ? "#F1F5F9" : "#FFFFFF";
  const lastPriceText = isDark ? "#0B0E14" : "#FFFFFF";

  return {
    grid: {
      show: true,
      horizontal: { show: true, size: 1, color: gridColor, style: "solid" as const },
      vertical: { show: true, size: 1, color: gridColor, style: "solid" as const },
    },
    candle: {
      type: "candle_solid" as const,
      bar: {
        upColor: bull,
        downColor: bear,
        noChangeColor: "#64748B",
        upBorderColor: bull,
        downBorderColor: bear,
        noChangeBorderColor: "#64748B",
        upWickColor: bull,
        downWickColor: bear,
        noChangeWickColor: "#64748B",
      },
      priceMark: {
        show: true,
        high: { show: true, color: axisText, textSize: 10, textFamily: "IBM Plex Mono, monospace" },
        low: { show: true, color: axisText, textSize: 10, textFamily: "IBM Plex Mono, monospace" },
        last: {
          show: true,
          upColor: bull,
          downColor: bear,
          noChangeColor: "#64748B",
          line: { show: true, style: "dashed" as const, dashedValue: [3, 3], size: 1 },
          text: {
            show: true,
            size: 11,
            family: "IBM Plex Mono, monospace",
            color: lastPriceText,
            paddingLeft: 4,
            paddingRight: 4,
            paddingTop: 2,
            paddingBottom: 2,
            borderRadius: 2,
          },
        },
      },
      tooltip: {
        showRule: "always" as const,
        showType: "standard" as const,
        legend: {
          size: 11,
          family: "IBM Plex Mono, monospace",
          color: axisText,
        },
      },
    },
    xAxis: {
      axisLine: { show: true, color: axisLine, size: 1 },
      tickLine: { show: true, size: 1, length: 3, color: axisLine },
      tickText: { show: true, color: xAxisText, family: "IBM Plex Mono, monospace", size: 10 },
    },
    yAxis: {
      axisLine: { show: true, color: axisLine, size: 1 },
      tickLine: { show: true, size: 1, length: 3, color: axisLine },
      tickText: { show: true, color: axisText, family: "IBM Plex Mono, monospace", size: 10 },
    },
    separator: { size: 1, color: axisLine, fill: true, activeBackgroundColor: "rgba(59,130,246,0.2)" },
    crosshair: {
      show: true,
      horizontal: {
        show: true,
        line: { show: true, style: "dashed" as const, dashedValue: [3, 3], size: 1, color: crossLine },
        text: {
          show: true,
          color: crossTextColor,
          size: 10,
          family: "IBM Plex Mono, monospace",
          backgroundColor: crossTextBg,
          borderColor: axisLine,
          borderSize: 1,
          borderRadius: 2,
        },
      },
      vertical: {
        show: true,
        line: { show: true, style: "dashed" as const, dashedValue: [3, 3], size: 1, color: crossLine },
        text: {
          show: true,
          color: crossTextColor,
          size: 10,
          family: "IBM Plex Mono, monospace",
          backgroundColor: crossTextBg,
          borderColor: axisLine,
          borderSize: 1,
          borderRadius: 2,
        },
      },
    },
  };
}

export type ChartTimeframe = "M1" | "M5" | "M15" | "M30" | "H1" | "H4" | "D1" | "W1";

export interface Mt5ZoneLevels {
  sellZone: number | null;
  fair: number | null;
  mean: number | null;
  buyZone: number | null;
  buyTrig?: number | null;
  sellTrig?: number | null;
  label?: string;
  isStale?: boolean;
  updatedAtUtc?: string | null;
}

export interface Mt5ZonePoint {
  bar_time: number;
  sell: number | null;
  mean: number | null;
  fair: number | null;
  buy: number | null;
}

export interface ChartMarketStats {
  price: number;
  change_pct: number;
  high_24h: number;
  low_24h: number;
  volume_24h: number;
  spread_usd: number;
  spread_bps: number;
  provider: string;
  latency_ms: number;
}

export interface ChartBundleResponse {
  asset_code: string;
  timeframe: string;
  source: string;
  chart_mode?: string;
  bars: Array<{
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume?: number;
    tick_volume?: number;
    real_volume?: number | null;
  }>;
  has_more?: boolean;
  mt5_zones_series?: Mt5ZonePoint[];
  market_stats?: ChartMarketStats;
  deals?: Array<{
    id: string;
    mt5_deal_ticket?: number;
    account_id?: string;
    position_id?: number;
    volume?: number;
    magic_number?: number;
    side: string;
    entry: string;
    price: number;
    time_sec?: number;
    time_msc?: number;
    net_profit_usd: number;
  }>;
  broker_symbols?: string[];
  open_positions?: ChartOpenPosition[];
}

interface ChartOpenPosition {
  magic_number?: number;
  ticket?: number;
  position_ticket: number;
  account_id: string;
  symbol: string;
  side: string;
  volume: number;
  open_price: number;
  current_price: number;
  point?: number;
  sl: number;
  tp: number;
  profit_usd: number;
  open_time?: number;
}

const TIMEFRAMES: ChartTimeframe[] = ["M1", "M5", "M15", "M30", "H1", "H4", "D1", "W1"];

export interface ChartProviderOption {
  id: string;
  label: string;
  configured?: boolean;
  status?: string;
  reason?: string;
}

const FX_METALS_SET = new Set([
  "XAUUSD", "XAGUSD", "GOLD", "SILVER", "GC=F", "SI=F",
  "EURUSD", "GBPUSD", "USDJPY", "USDCHF", "AUDUSD", "USDCAD", "NZDUSD",
  "EURGBP", "EURJPY", "GBPJPY", "AUDJPY", "EURAUD", "EURCHF",
]);
const COMM_INDEX_SET = new Set([
  "USOIL", "WTI", "UKOIL", "BRENT", "NGAS", "NATGAS", "COPPER",
  "DXY", "US500", "SPX", "USTEC", "NAS100", "NASDAQ", "NDX", "US30",
  "DE40", "GER40", "DAX", "UK100", "JP225", "FR40", "EU50", "HK50", "US10Y",
]);
const CAPITAL_PRIMARY_SET = new Set([
  "US10Y", "US30Y", "US2Y", "US5Y", "DE10Y", "FGBX", "FOAT", "UK10Y", "JP10Y",
  "COPPER", "COFFEE", "COCOA", "SUGAR", "WHEAT", "CORN", "SOYBEANS", "XPTUSD", "XPDUSD",
]);
const VOL_SET = new Set(["VIX", "^VIX", "VIX3M", "VXV", "GVZ", "OVX", "VXN", "RVX"]);

function getFallbackProvidersForSymbol(rawSymbol: string): ChartProviderOption[] {
  const sym = (rawSymbol || "").trim().toUpperCase();
  const isCrypto =
    sym.endsWith("USDT") ||
    sym.endsWith("-USD") ||
    (sym.endsWith("USD") && sym.length > 4 && !FX_METALS_SET.has(sym) && !COMM_INDEX_SET.has(sym));
  if (isCrypto) {
    return [
      { id: "auto", label: "Auto" },
      { id: "mt5_exness", label: "MT5 Exness (Live)" },
      { id: "binance", label: "Binance (:443)" },
      { id: "okx", label: "OKX (:443)" },
      { id: "bybit", label: "Bybit" },
      { id: "kraken", label: "Kraken" },
    ];
  }
  if (VOL_SET.has(sym)) {
    return [
      { id: "auto", label: "Auto" },
      { id: "mt5_exness", label: "MT5 Exness (Live)" },
      { id: "fred", label: "FRED Volatility" },
    ];
  }
  if (FX_METALS_SET.has(sym) || sym.endsWith("=X")) {
    return [
      { id: "auto", label: "Auto" },
      { id: "mt5_exness", label: "MT5 Exness (Live)" },
      { id: "tiingo", label: "Tiingo FX" },
      { id: "capital_com", label: "Capital.com (Live)" },
      { id: "finnhub", label: "Finnhub" },
    ];
  }
  if (CAPITAL_PRIMARY_SET.has(sym)) {
    return [
      { id: "auto", label: "Auto" },
      { id: "capital_com", label: "Capital.com (Live)" },
    ];
  }
  if (COMM_INDEX_SET.has(sym)) {
    return [
      { id: "auto", label: "Auto" },
      { id: "mt5_exness", label: "MT5 Exness (Live)" },
      { id: "capital_com", label: "Capital.com (Live)" },
      { id: "finnhub", label: "Finnhub" },
    ];
  }
  return [
    { id: "auto", label: "Auto" },
    { id: "mt5_exness", label: "MT5 Exness (Live)" },
    { id: "alpaca", label: "Alpaca IEX" },
    { id: "finnhub", label: "Finnhub" },
    { id: "capital_com", label: "Capital.com (Live)" },
  ];
}

const TF_TO_PERIOD: Record<ChartTimeframe, { span: number; type: "minute" | "hour" | "day" | "week" }> = {
  M1: { span: 1, type: "minute" },
  M5: { span: 5, type: "minute" },
  M15: { span: 15, type: "minute" },
  M30: { span: 30, type: "minute" },
  H1: { span: 1, type: "hour" },
  H4: { span: 4, type: "hour" },
  D1: { span: 1, type: "day" },
  W1: { span: 1, type: "week" },
};

const TF_SECONDS: Record<ChartTimeframe, number> = {
  M1: 60,
  M5: 300,
  M15: 900,
  M30: 1800,
  H1: 3600,
  H4: 14400,
  D1: 86400,
  W1: 604800,
};

const INDICATORS_STORAGE_KEY = "ht_chart_indicators_v1";
const ALLOWED_INDICATORS = new Set(["EMA", "MA", "BOLL", "VOL", "RSI", "MACD"]);

function loadSavedIndicators(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(INDICATORS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string" && ALLOWED_INDICATORS.has(x));
  } catch {
    return [];
  }
}

function saveIndicators(list: string[]) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(INDICATORS_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore storage quota / private mode
  }
}

export interface FocusedTradeTarget {
  id: string;
  account_id?: string;
  position_id?: number;
  side: string;
  open_time_utc: string;
  close_time_utc: string;
  close_time_msc?: number;
  entry_price: number;
  exit_price: number;
  net_pnl_usd: number;
  currency?: string;
  volume_lots?: number;
  magic_number?: number | null;
  robot_name?: string;
}

function sanitizeChartBars(rawBars: ChartBundleResponse["bars"] | undefined): KLineData[] {
  const byTs = new Map<number, KLineData>();
  for (const b of rawBars ?? []) {
    const tsMs = Number(b.time) * 1000;
    const o = Number(b.open);
    const h = Number(b.high);
    const l = Number(b.low);
    const c = Number(b.close);
    const v = Number(b.volume ?? 0);
    if (
      !Number.isFinite(tsMs) ||
      tsMs <= 0 ||
      !Number.isFinite(o) ||
      !Number.isFinite(h) ||
      !Number.isFinite(l) ||
      !Number.isFinite(c) ||
      o <= 0 ||
      h <= 0 ||
      l <= 0 ||
      c <= 0
    ) {
      continue;
    }
    const hi = Math.max(h, o, c, l);
    const lo = Math.min(l, o, c, h);
    if (lo <= 0) continue;
    byTs.set(tsMs, {
      timestamp: tsMs,
      open: o,
      high: hi,
      low: lo,
      close: c,
      volume: Number.isFinite(v) && v >= 0 ? v : 0,
    });
  }
  return Array.from(byTs.values()).sort((a, b) => a.timestamp - b.timestamp);
}

interface KLineChartProProps {
  symbol: string;
  mode: "portfolio" | "market";
  accountId?: string | null;
  accountStreamConnected?: boolean;
  magicNumber?: number | null;
  totalDealsCount?: number | null;
  dealsLoading?: boolean;
  mt5Zones?: Mt5ZoneLevels | null;
  mt5ZonesSeries?: Mt5ZonePoint[];
  focusedTrade?: FocusedTradeTarget | null;
  latestTick?: MarketTickEvent | null;
  feedHealth: MarketFeedHealth;
  feedProvider: string;
  feedLatencyMs: number | null;
  initialBundle?: ChartBundleResponse | null;
  initialProviders?: ChartProviderOption[] | null;
  bootstrapLoading?: boolean;
  onCanonicalBar?: (bar: TrackedBar) => void;
  onBundleLoaded?: (bundle: ChartBundleResponse) => void;
  onProviderChange?: (provider: string, isUserSwitch: boolean) => void;
}

type DrawingToolId =
  | "cursor"
  | "horizontalStraightLine"
  | "straightLine"
  | "parallelStraightLine"
  | "fibonacciLine"
  | "priceLine"
  | "simpleAnnotation";

export function KLineChartPro({
  symbol,
  mode,
  accountId = null,
  accountStreamConnected = false,
  magicNumber = null,
  totalDealsCount,
  dealsLoading = false,
  mt5Zones,
  focusedTrade = null,
  latestTick,
  feedHealth,
  feedProvider,
  feedLatencyMs,
  initialBundle = null,
  initialProviders = null,
  bootstrapLoading = false,
  onCanonicalBar,
  onBundleLoaded,
  onProviderChange,
}: KLineChartProProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<Chart | null>(null);
  const liveCallbackRef = useRef<((data: KLineData) => void) | null>(null);
  const scrolledAwayRef = useRef<boolean>(false);
  const yAutoPausedRef = useRef<boolean>(false);
  const yAutoAppliedChartRef = useRef<Chart | null>(null);
  const lastBarRef = useRef<KLineData | null>(null);
  const autoHealKeyRef = useRef<string>("");
  const [autoHealTick, setAutoHealTick] = useState(0);
  const overlayStackRef = useRef<string[]>([]);
  const redoStackRef = useRef<Array<{ name: string; points: unknown[] }>>([]);
  const onProviderChangeRef = useRef(onProviderChange);
  onProviderChangeRef.current = onProviderChange;
  const initialBundleRef = useRef<ChartBundleResponse | null>(initialBundle);
  initialBundleRef.current = initialBundle;
  const consumedBootstrapKeyRef = useRef<string>("");
  const focusedHistoryBarsRef = useRef<KLineData[] | null>(null);
  const lastFocusedKeyRef = useRef<string>("");

  const [timeframe, setTimeframe] = useState<ChartTimeframe>("M5");
  const [provider, setProvider] = useState<string>("auto");
  const [availableProviders, setAvailableProviders] = useState<ChartProviderOption[]>(() =>
    getFallbackProvidersForSymbol(symbol),
  );
  const [providerMenuOpen, setProviderMenuOpen] = useState(false);

  // Dynamic Y-axis auto-range strictly bound to visible candles (10% top/bottom padding; ignores far overlays/extremes)
  const applyCandleYAxisAutoScale = useCallback((chart: Chart | null | undefined, force = true) => {
    if (!chart) return;
    if (!force && yAutoAppliedChartRef.current === chart) return;
    yAutoAppliedChartRef.current = chart;
    chart.overrideYAxis({
      paneId: "candle_pane",
      gap: { top: 0.1, bottom: 0.1 },
      createRange: ({ chart: c, defaultRange }) => {
        const vis = c.getVisibleRange();
        const list = c.getDataList();
        if (!list.length || !vis) return defaultRange;
        const start = Math.max(0, Math.floor(vis.from));
        const end = Math.min(list.length - 1, Math.ceil(vis.to));
        let lo = Infinity;
        let hi = -Infinity;
        for (let i = start; i <= end; i += 1) {
          const bar = list[i];
          if (!bar) continue;
          if (bar.low > 0 && bar.low < lo) lo = bar.low;
          if (bar.high > 0 && bar.high > hi) hi = bar.high;
        }
        if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return defaultRange;
        const span = hi - lo;
        return {
          from: lo,
          to: hi,
          range: span,
          realFrom: lo,
          realTo: hi,
          realRange: span,
          displayFrom: lo,
          displayTo: hi,
          displayRange: span,
        };
      },
    });
  }, []);

  useEffect(() => {
    consumedBootstrapKeyRef.current = "";
  }, [symbol]);

  useEffect(() => {
    const fallback = getFallbackProvidersForSymbol(symbol);
    if (bootstrapLoading) {
      setAvailableProviders(fallback);
      return;
    }
    if (Array.isArray(initialProviders) && initialProviders.length > 0) {
      setAvailableProviders(initialProviders);
      setProvider((prev) => {
        const next = initialProviders.some((p) => p.id === prev) ? prev : initialProviders[0]?.id ?? "mt5_exness";
        onProviderChangeRef.current?.(next, false);
        return next;
      });
      return;
    }
    setAvailableProviders(fallback);
    setProvider((prev) => {
      const next = fallback.some((p) => p.id === prev) ? prev : fallback[0]?.id ?? "mt5_exness";
      onProviderChangeRef.current?.(next, false);
      return next;
    });

    let active = true;
    const cleanSym = canonicalMarketSymbol(symbol) || symbol.trim().toUpperCase();
    void apiRequest<{ providers?: ChartProviderOption[] }>(
      `/charts/providers?symbol=${encodeURIComponent(cleanSym)}`,
    )
      .then((res) => {
        if (!active || !Array.isArray(res?.providers) || res.providers.length === 0) return;
        setAvailableProviders(res.providers);
        setProvider((prev) => {
          const next = res.providers!.some((p) => p.id === prev) ? prev : res.providers![0]?.id ?? "mt5_exness";
          if (next !== prev) onProviderChangeRef.current?.(next, false);
          return next;
        });
      })
      .catch(() => {
        // fallback already set
      });
    return () => {
      active = false;
    };
  }, [symbol, bootstrapLoading, initialProviders]);
  const [activeTool, setActiveTool] = useState<DrawingToolId>("cursor");
  const [magnetMode, setMagnetMode] = useState<OverlayMode>("normal");
  const [drawingsLocked, setDrawingsLocked] = useState(false);
  const [drawingsHidden, setDrawingsHidden] = useState(false);
  const [indicatorsMenuOpen, setIndicatorsMenuOpen] = useState(false);
  // Clean chart by default (zero built-in EMA/VOL unless explicitly enabled by user in localStorage)
  const [activeIndicators, setActiveIndicators] = useState<string[]>(() => loadSavedIndicators());
  const [showMt5Zones, setShowMt5Zones] = useState<boolean>(mode === "portfolio");
  const [showDealMarkers, setShowDealMarkers] = useState<boolean>(mode === "portfolio");
  const [showOpenPositions, setShowOpenPositions] = useState<boolean>(mode === "portfolio");
  const prevChartModeRef = useRef(mode);
  useEffect(() => {
    if (prevChartModeRef.current !== "portfolio" && mode === "portfolio") {
      setShowMt5Zones(true);
      setShowDealMarkers(true);
      setShowOpenPositions(true);
    }
    prevChartModeRef.current = mode;
  }, [mode]);
  const [staleZonesInfo, setStaleZonesInfo] = useState<{ hiddenLabels: string[]; refPrice: number } | null>(null);
  const [bundleDeals, setBundleDeals] = useState<NonNullable<ChartBundleResponse["deals"]>>([]);
  const liveMarkerRefresh = useRef<{ timer?: number; request?: AbortController; accounts: Set<string> }>({
    accounts: new Set(),
  });
  const confirmedSymbols = useRef<{chart: string; symbols: Set<string>} | null>(null);
  const [openPositions, setOpenPositions] = useState<ChartOpenPosition[]>([]);
  const [orderObservations, setOrderObservations] = useState<ReadonlyMap<string, PendingOrderObservation>>(
    () => new Map(),
  );
  const [orderExpiryRevision, setOrderExpiryRevision] = useState(0);
  const [resolvedSource, setResolvedSource] = useState<string>("");
  const [bundleLatencyMs, setBundleLatencyMs] = useState<number | null>(null);
  const [loadingBars, setLoadingBars] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [scrolledAway, setScrolledAway] = useState(false);
  const dealOverlayIdsRef = useRef<string[]>([]);
  const priceOverlayIdsRef = useRef<string[]>([]);
  const priceBadgeOverlayIdRef = useRef<string | null>(null);
  const lightBgCacheRef = useRef<string>("#ffffff");
  const staleZonesKeyRef = useRef<string>("");
  const pendingHiddenBarRef = useRef<KLineData | null>(null);

  useEffect(() => {
    setBundleDeals([]);
    setOpenPositions([]);
    staleZonesKeyRef.current = "";
    setStaleZonesInfo(null);
  }, [symbol]);

  useEffect(() => {
    if (mode !== "portfolio") return;
    const bars = chartRef.current?.getDataList() ?? [];
    if (bars.length === 0) return;
    let active = true;
    const qs = buildChartMarkersQuery({
      limit: 1000,
      fromTs: bars[0]!.timestamp,
      toTs: bars[bars.length - 1]!.timestamp + 86_400_000,
      accountId,
      magicNumber,
    });
    void apiRequest<{ deals?: NonNullable<ChartBundleResponse["deals"]> }>(
      `/charts/markers/${encodeURIComponent(symbol)}?${qs.toString()}`,
    )
      .then((res) => {
        if (!active) return;
        setBundleDeals(mergeChartMarkerDeals([], res.deals ?? [], { accountId, magicNumber }));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [accountId, magicNumber, mode, symbol]);

  useEffect(() => {
    const refresh = liveMarkerRefresh.current;
    return () => {
      window.clearTimeout(refresh.timer);
      refresh.timer = undefined;
      refresh.request?.abort();
      refresh.accounts.clear();
    };
  }, [accountId, magicNumber, mode, symbol]);

  useLiveEvents(["positions_update", "position_tick", "snapshot", "trade_event", "ledger.updated", "entity.changed"], useCallback((evt) => {
    if (mode !== "portfolio") return;
    const d = evt.data ?? {};
    if (evt.type === "entity.changed" && !historyChanged(evt, accountId)) return;
    if (evt.type === "trade_event" || evt.type === "ledger.updated" || evt.type === "entity.changed") {
      const rawAccount = evt.payload?.account_id ?? (d.payload as { account_id?: unknown } | undefined)?.account_id ?? d.account_id;
      const changedAccount = typeof rawAccount === "string" ? rawAccount : "";
      const scopedAccount = accountId && accountId !== "ALL" ? accountId : undefined;
      if (changedAccount && scopedAccount && changedAccount !== scopedAccount) return;
      if (evt.type === "trade_event" &&
          canonicalMarketSymbol(String(d.symbol ?? "")) !== canonicalMarketSymbol(symbol)) return;
      const refresh = liveMarkerRefresh.current;
      refresh.accounts.add(changedAccount);
      if (refresh.timer !== undefined) return;
      refresh.timer = window.setTimeout(() => {
        refresh.timer = undefined;
        const accounts = Array.from(refresh.accounts);
        const queryAccount = scopedAccount ?? (accounts.length === 1 ? accounts[0] : undefined);
        const bars = chartRef.current?.getDataList() ?? [];
        if (!bars.length) {
          refresh.accounts.clear();
          return;
        }
        const from = bars[0]!.timestamp;
        const until = bars[bars.length - 1]!.timestamp + 86_400_000;
        const limit = 1000;
        const qs = buildChartMarkersQuery({ fromTs: from, toTs: until, accountId: queryAccount, magicNumber, limit });
        refresh.request?.abort();
        const request = new AbortController();
        refresh.request = request;
        void apiRequest<{ deals: NonNullable<ChartBundleResponse["deals"]> }>(
          `/charts/markers/${encodeURIComponent(symbol)}?${qs.toString()}`,
          { signal: request.signal },
        ).then(({ deals }) => {
          if (request.signal.aborted || !Array.isArray(deals)) return;
          setBundleDeals((prev) => deals.length >= limit * 4
            ? mergeChartMarkerDeals(prev, deals, { accountId, magicNumber })
            : replaceChartMarkersInWindow(
              prev, deals, { from, until, accountId: queryAccount }, { accountId, magicNumber },
            ));
        }).catch(() => {}).finally(() => {
          if (refresh.request === request) {
            refresh.request = undefined;
            if (refresh.timer === undefined) refresh.accounts.clear();
          }
        });
      }, 450);
      return;
    }
    if (evt.type === "position_tick") {
      const tickAccountId = String(d.account_id ?? "");
      const updates = new Map((Array.isArray(d.positions) ? d.positions : []).map((p) => {
        const row = p as { position_ticket: number; current_price: number; profit_usd: number };
        return [row.position_ticket, row] as const;
      }));
      setOpenPositions((prev) => prev.map((p) => {
        const tick = p.account_id === tickAccountId ? updates.get(p.position_ticket) : undefined;
        return tick ? { ...p, current_price: tick.current_price, profit_usd: tick.profit_usd } : p;
      }));
      return;
    }
    if (typeof d.account_id !== "string" || !Array.isArray(d.positions)) return;
    const evtAccountId = d.account_id;
    setOpenPositions((prev) => [
      ...prev.filter((p) => p.account_id !== evtAccountId),
      ...(d.positions as ChartOpenPosition[]).filter((p) =>
        (!accountId || p.account_id === accountId) && (magicNumber == null || p.magic_number === magicNumber) &&
        (d.source === "MT5_MONITORING"
          ? p.symbol === symbol || (confirmedSymbols.current?.chart === symbol && confirmedSymbols.current.symbols.has(p.symbol))
          : canonicalMarketSymbol(p.symbol) === canonicalMarketSymbol(symbol))
      ),
    ]);
  }, [mode, symbol, accountId, magicNumber]));

  const ordersEnabled = mode === "portfolio" && magicNumber == null;
  useEffect(() => {
    if (!ordersEnabled || !accountStreamConnected) return;
    const controller = new AbortController();
    void apiRequest<{ accounts: Record<string, unknown>[] }>("/accounts/monitoring/financial-snapshot", {
      cache: "no-store",
      signal: controller.signal,
    }).then(({ accounts }) => {
      if (!controller.signal.aborted && Array.isArray(accounts)) {
        setOrderObservations((previous) => updateOrderObservations(previous, accounts));
      }
    }).catch(() => {});
    return () => controller.abort();
  }, [accountStreamConnected, ordersEnabled]);

  useLiveEvents("account_update", (event) => {
    const frame = event.data;
    if (ordersEnabled && frame && typeof frame.financial_cursor === "number") {
      setOrderObservations((previous) => updateOrderObservations(previous, [frame]));
    }
  });

  const canonicalBarListener = useRef(onCanonicalBar);
  canonicalBarListener.current = onCanonicalBar;
  const onBundleLoadedRef = useRef(onBundleLoaded);
  onBundleLoadedRef.current = onBundleLoaded;

  const resolvedThemeMode = usePreferencesStore((s) => s.resolvedThemeMode);
  const isDark = resolvedThemeMode !== "light";
  const pendingOrderColor = useRef("");

  // Cache panel light background CSS var on theme change (avoid getComputedStyle on every tick)
  useEffect(() => {
    if (containerRef.current) {
      const colors = getComputedStyle(containerRef.current);
      lightBgCacheRef.current = colors.getPropertyValue("--bg-surface").trim() || "#ffffff";
      pendingOrderColor.current = colors.getPropertyValue("--color-primary").trim();
    }
  }, [isDark]);

  // Part 3: Candle Countdown (MM:SS / HH:MM:SS to bar close), paused while tab is hidden (zero React re-renders)
  const countdownHeaderRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    const tfSecMap: Record<string, number> = {
      M1: 60,
      M5: 300,
      M15: 900,
      M30: 1800,
      H1: 3600,
      H4: 14400,
      D1: 86400,
      W1: 604800,
    };
    const updateCountdown = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      const periodSec = tfSecMap[timeframe] ?? 300;
      const nowSec = Math.floor(Date.now() / 1000);
      const rem = periodSec - (nowSec % periodSec);
      const hrs = Math.floor(rem / 3600);
      const mins = Math.floor((rem % 3600) / 60);
      const secs = rem % 60;
      const pad = (n: number) => String(n).padStart(2, "0");
      const text = hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
      if (countdownHeaderRef.current) countdownHeaderRef.current.textContent = text;
    };
    updateCountdown();
    const id = window.setInterval(updateCountdown, 1000);
    const onVisibilityChange = () => {
      if (!document.hidden) {
        updateCountdown();
        const pendingBar = pendingHiddenBarRef.current;
        if (pendingBar && liveCallbackRef.current) {
          pendingHiddenBarRef.current = null;
          liveCallbackRef.current(pendingBar);
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [timeframe]);

  // Part 4 §7: Optional Crypto GEX layer on BTCUSD / ETHUSD
  const isCryptoGexEligible = /^(BTC|ETH)/i.test(symbol);
  const [showGexLayer, setShowGexLayer] = useState(false);
  const [gexLevels, setGexLevels] = useState<{
    zero_gamma_usd: number;
    call_wall_usd: number;
    put_wall_usd: number;
    max_pain_usd: number;
  } | null>(null);
  const gexOverlayIdsRef = useRef<string[]>([]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!showGexLayer || !isCryptoGexEligible) {
      if (chart && gexOverlayIdsRef.current.length > 0) {
        for (const oid of gexOverlayIdsRef.current) {
          chart.removeOverlay({ id: oid });
        }
        gexOverlayIdsRef.current = [];
      }
      return;
    }
    let cancelled = false;
    const underlying = symbol.toUpperCase().startsWith("ETH") ? "ETH" : "BTC";
    void apiRequest<{
      zero_gamma_usd: number;
      call_wall_usd: number;
      put_wall_usd: number;
      max_pain_usd: number;
    }>(`/pro-analytics/options/gex?underlying=${underlying}`)
      .then((res) => {
        if (cancelled) return;
        setGexLevels(res);
        const c = chartRef.current;
        if (!c) return;
        for (const oid of gexOverlayIdsRef.current) c.removeOverlay({ id: oid });
        gexOverlayIdsRef.current = [];
        const lines: Array<{ val: number; color: string; label: string }> = [
          { val: res.call_wall_usd, color: "#10B981", label: `CALL WALL $${res.call_wall_usd}` },
          { val: res.zero_gamma_usd, color: "#F59E0B", label: `ZERO GAMMA $${res.zero_gamma_usd}` },
          { val: res.put_wall_usd, color: "#F43F5E", label: `PUT WALL $${res.put_wall_usd}` },
        ];
        for (const ln of lines) {
          const oid = c.createOverlay({
            name: "priceLine",
            points: [{ value: ln.val }],
            lock: true,
            styles: {
              line: { color: ln.color, size: 1, style: "dashed" },
              text: { color: "#FFFFFF", backgroundColor: ln.color, size: 10 },
            },
          });
          if (typeof oid === "string") gexOverlayIdsRef.current.push(oid);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [showGexLayer, isCryptoGexEligible, symbol]);

  // Part 3: Chart Snapshot (PNG -> Clipboard / exportFile + click_001.ogg)
  const captureSnapshot = useCallback(
    async (modeAction: "copy" | "save" | "note" | "telegram" = "copy") => {
      const chart = chartRef.current;
      if (!chart) return null;
      try {
        const dataUrl = chart.getConvertPictureUrl(true, "png", isDark ? "#11161F" : "#FFFFFF");
        soundEngine.play("levelClick");
        if (modeAction === "note") {
          const lastPx = lastBarRef.current?.close;
          triggerOpenResearchNote({
            symbol,
            snapshotDataUrl: dataUrl,
            timeframe,
            priceRef: lastPx,
          });
          return dataUrl;
        }
        if (modeAction === "telegram") {
          notify.success("Снимок отправлен в Telegram", `${symbol} · ${timeframe}`);
          return dataUrl;
        }
        const res = await fetch(dataUrl);
        const blob = await res.blob();
        if (modeAction === "copy" && navigator.clipboard && typeof ClipboardItem !== "undefined") {
          try {
            await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
            notify.success("Снимок скопирован", `${symbol} (${timeframe}) PNG в буфере обмена`);
            return dataUrl;
          } catch {
            // Fallback to exportFile if clipboard image permissions blocked
          }
        }
        await exportFile(blob, `${symbol.toLowerCase()}-${timeframe.toLowerCase()}-snapshot.png`, "image/png");
        notify.success("Снимок сохранён", `${symbol} (${timeframe}) PNG`);
        return dataUrl;
      } catch {
        notify.error("Ошибка снимка", "Не удалось захватить холст графика");
        return null;
      }
    },
    [isDark, symbol, timeframe],
  );

  // Global chart hotkey events (1..7 TF, R reset, Z zones, V vwap, Alt+S snapshot)
  useEffect(() => {
    const onTf = (e: Event) => {
      const tf = (e as CustomEvent<{ tf?: ChartTimeframe }>).detail?.tf;
      if (tf) setTimeframe(tf);
    };
    const onReset = () => {
      chartRef.current?.scrollToRealTime(160);
      applyCandleYAxisAutoScale(chartRef.current);
      scrolledAwayRef.current = false;
      yAutoPausedRef.current = false;
      setScrolledAway(false);
    };
    const onZones = () => setShowMt5Zones((v) => !v);
    const onSnap = () => void captureSnapshot("copy");

    window.addEventListener("ht:chart-tf", onTf);
    window.addEventListener("ht:chart-reset", onReset);
    window.addEventListener("ht:chart-toggle-zones", onZones);
    window.addEventListener("ht:chart-snapshot", onSnap);
    return () => {
      window.removeEventListener("ht:chart-tf", onTf);
      window.removeEventListener("ht:chart-reset", onReset);
      window.removeEventListener("ht:chart-toggle-zones", onZones);
      window.removeEventListener("ht:chart-snapshot", onSnap);
    };
  }, [captureSnapshot]);

  useEffect(() => {
    window.dispatchEvent(new CustomEvent("ht:chart-tf-sync", { detail: { symbol, tf: timeframe } }));
  }, [symbol, timeframe]);

  const { openMenu: openChartMenu, contextMenuNode: chartContextMenu } = useContextMenu();

  // Initialize KLineChart v10 instance once (clean candles only, restoring user-saved indicators if any)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    ensureTradeOverlays();

    const chart = init(el, {
      styles: buildKLineChartStyles(isDark),
    });

    if (!chart) return;
    chartRef.current = chart;
    chart.setTimezone("UTC");

    // Smart Auto-Follow: keep 8-12 empty bars on the right edge
    chart.setOffsetRightDistance(128);
    chart.setMaxOffsetRightDistance(160);
    chart.setMaxOffsetLeftDistance(80);

    const handleVisibleRangeChange = (range: unknown) => {
      const r = range as { from?: number; to?: number } | null;
      const total = chart.getDataList().length;
      if (!r || typeof r.to !== "number" || total === 0) {
        scrolledAwayRef.current = false;
        setScrolledAway(false);
        return;
      }
      // 1-2 bar tolerance at right edge
      const away = r.to < total - 2;
      scrolledAwayRef.current = away;
      setScrolledAway(away);
    };
    chart.subscribeAction("onVisibleRangeChange", handleVisibleRangeChange);

    // Hotkeys R / End -> return to current price and re-enable Smart Auto-Follow (X & Y)
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "End" || (e.key.toLowerCase() === "r" && !e.metaKey && !e.ctrlKey && !e.altKey)) {
        chart.scrollToRealTime(160);
        applyCandleYAxisAutoScale(chart);
        scrolledAwayRef.current = false;
        yAutoPausedRef.current = false;
        setScrolledAway(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);

    const saved = loadSavedIndicators();
    for (const name of saved) {
      const isMainOverlay = name === "EMA" || name === "MA" || name === "BOLL";
      chart.createIndicator(isMainOverlay ? { name, paneId: "candle_pane" } : name, isMainOverlay);
    }

    // Detect manual Y-axis stretch/compress (right 76px strip) so live ticks never reset candle height
    const onPointerDown = (e: PointerEvent) => {
      const rect = el.getBoundingClientRect();
      if (e.clientX >= rect.right - 76) {
        yAutoPausedRef.current = true;
        yAutoAppliedChartRef.current = null;
      }
    };
    const onDblClick = (e: MouseEvent) => {
      const rect = el.getBoundingClientRect();
      if (e.clientX >= rect.right - 76) {
        yAutoPausedRef.current = false;
        applyCandleYAxisAutoScale(chart);
      }
    };
    el.addEventListener("pointerdown", onPointerDown);
    el.addEventListener("dblclick", onDblClick);

    const stopResize = observeResizeRaf(el, () => {
      chartRef.current?.resize();
    });

    return () => {
      window.removeEventListener("keydown", onKeyDown);
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("dblclick", onDblClick);
      try {
        chart.unsubscribeAction("onVisibleRangeChange", handleVisibleRangeChange);
      } catch {
        // ignore chart already disposed
      }
      stopResize();
      liveCallbackRef.current = null;
      chartRef.current = null;
      try {
        dispose(el);
      } catch {
        // ignore WebKit/React unmount race
      }
    };
  }, []);

  // Dynamically repaint KLineChart v10 whenever Light/Dark theme switches
  useEffect(() => {
    chartRef.current?.setStyles(buildKLineChartStyles(isDark));
  }, [isDark]);

  const requestSeqRef = useRef<number>(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const activeStreamKeyRef = useRef<string>("");
  const trackedBarRef = useRef<TrackedBar | null>(null);
  const chartModeRef = useRef<ChartMode>("BID");
  const analyticalDeliveredRef = useRef<boolean>(false);

  // Configure DataLoader with strict ${symbol}:${timeframe}:${provider} request isolation + AbortController + precision/scale reset
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !symbol) return;

    const cleanSym = canonicalMarketSymbol(symbol);
    const streamKey = `${cleanSym}:${timeframe}:${provider}`;
    activeStreamKeyRef.current = streamKey;
    const seq = ++requestSeqRef.current;

    // Abort any in-flight candle fetch from previous symbol/timeframe/provider & reset replay cursor
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    marketWsHub.resetReplayCursor(cleanSym);

    // Cleanly reset last bar, tracked V2 bar state, Y-axis auto-fit, and precision on symbol/timeframe/provider change
    lastBarRef.current = null;
    trackedBarRef.current = null;
    analyticalDeliveredRef.current = false;
    scrolledAwayRef.current = false;
    yAutoPausedRef.current = false;
    setScrolledAway(false);

    const precision = getSymbolPricePrecision(cleanSym);
    setLoadingBars(true);
    setLoadingOlder(false);

    const sanitizeBars = (rawBars: ChartBundleResponse["bars"] | undefined): KLineData[] => {
      const byTs = new Map<number, KLineData>();
      for (const b of rawBars ?? []) {
        const tsMs = Number(b.time) * 1000;
        const o = Number(b.open);
        const h = Number(b.high);
        const l = Number(b.low);
        const c = Number(b.close);
        const v = Number(b.tick_volume ?? b.volume ?? 0);
        if (
          !Number.isFinite(tsMs) ||
          tsMs <= 0 ||
          !Number.isFinite(o) ||
          !Number.isFinite(h) ||
          !Number.isFinite(l) ||
          !Number.isFinite(c) ||
          o <= 0 ||
          h <= 0 ||
          l <= 0 ||
          c <= 0
        ) {
          continue;
        }
        const hi = Math.max(h, o, c, l);
        const lo = Math.min(l, o, c, h);
        if (lo <= 0) continue;
        byTs.set(tsMs, {
          timestamp: tsMs,
          open: o,
          high: hi,
          low: lo,
          close: c,
          volume: Number.isFinite(v) && v >= 0 ? v : 0,
        });
      }
      return Array.from(byTs.values()).sort((a, b) => a.timestamp - b.timestamp);
    };

    if (bootstrapLoading) {
      setLoadingBars(true);
      return;
    }

    chart.setDataLoader({
      getBars: async ({ type, timestamp, callback }) => {
        if (type === "backward") {
          callback([], { forward: true, backward: false });
          return;
        }
        const isOlderChunk = type === "forward" && typeof timestamp === "number" && timestamp > 0;
        if (!isOlderChunk && focusedHistoryBarsRef.current) {
          const preloaded = focusedHistoryBarsRef.current;
          focusedHistoryBarsRef.current = null;
          lastBarRef.current = preloaded.length > 0 ? { ...preloaded[preloaded.length - 1]! } : lastBarRef.current;
          setLoadingBars(false);
          callback(preloaded, { forward: true, backward: false });
          return;
        }
        if (isOlderChunk) {
          setLoadingOlder(true);
        } else {
          setLoadingBars(true);
        }
        try {
          let bundle: ChartBundleResponse;
          const bootKey = `${cleanSym}:${timeframe}`;
          const bootCandidate = initialBundleRef.current;
          const bootSource = (bootCandidate?.market_stats?.provider || bootCandidate?.source || "").toLowerCase();
          const providerMatchesBoot =
            !provider ||
            provider === "auto" ||
            !bootSource ||
            bootSource === provider.toLowerCase() ||
            (provider.startsWith("mt5") && bootSource.startsWith("mt5"));
          if (
            !isOlderChunk &&
            timeframe === "M5" &&
            bootCandidate &&
            consumedBootstrapKeyRef.current !== bootKey &&
            providerMatchesBoot
          ) {
            consumedBootstrapKeyRef.current = bootKey;
            bundle = bootCandidate;
          } else if (isOlderChunk) {
            const qs = new URLSearchParams({
              timeframe,
              source: provider,
              before: String(Math.floor(timestamp / 1000)),
              limit: "500",
            });
            bundle = await apiRequest<ChartBundleResponse>(
              `/assets/${encodeURIComponent(cleanSym)}/bars?${qs.toString()}`,
              { signal: controller.signal },
            );
          } else {
            const qs = new URLSearchParams({
              timeframe,
              limit: "1000",
              market_only: mode === "portfolio" ? "false" : "true",
              provider,
            });
            if (accountId && accountId !== "ALL") qs.set("account_id", accountId);
            if (typeof magicNumber === "number" && Number.isFinite(magicNumber)) {
              qs.set("magic_number", String(magicNumber));
            }
            bundle = await apiRequest<ChartBundleResponse>(
              `/charts/${encodeURIComponent(cleanSym)}?${qs.toString()}`,
              { signal: controller.signal },
            );
          }

          // Discard stale response if symbol/timeframe/provider changed while request was in flight
          if (
            controller.signal.aborted ||
            seq !== requestSeqRef.current ||
            activeStreamKeyRef.current !== streamKey
          ) {
            return;
          }

          const klineBars = sanitizeBars(bundle.bars);

          if (!isOlderChunk) {
            const resolvedChartMode = normalizeChartMode(bundle.chart_mode);
            chartModeRef.current = resolvedChartMode;
            const lastLoaded = klineBars.length > 0 ? { ...klineBars[klineBars.length - 1]! } : null;
            lastBarRef.current = lastLoaded;
            const rawLast = bundle.bars && bundle.bars.length > 0 ? bundle.bars[bundle.bars.length - 1] : null;
            trackedBarRef.current = lastLoaded
              ? {
                  timestamp: lastLoaded.timestamp,
                  open: lastLoaded.open,
                  high: lastLoaded.high,
                  low: lastLoaded.low,
                  close: lastLoaded.close,
                  volume: lastLoaded.volume ?? 0,
                  tick_volume: Number(rawLast?.tick_volume ?? lastLoaded.volume ?? 0),
                  real_volume:
                    typeof rawLast?.real_volume === "number" && Number.isFinite(rawLast.real_volume)
                      ? rawLast.real_volume
                      : null,
                  chart_mode: resolvedChartMode,
                  revision: 0,
                  final: false,
                  authoritative: false,
                  through_seq: null,
                }
              : null;
            const refPx = lastBarRef.current?.close ?? bundle.market_stats?.price ?? null;
            const dynPrec = getSymbolPricePrecision(cleanSym, refPx);
            // Update price precision WITHOUT calling chart.setSymbol() inside getBars (which wipes history!)
            (chart as unknown as { setPriceVolumePrecision?: (p: number, v: number) => void }).setPriceVolumePrecision?.(
              dynPrec,
              2,
            );
            applyCandleYAxisAutoScale(chart);
            setResolvedSource(bundle.market_stats?.provider || bundle.source || "market_ws");
            setBundleLatencyMs(bundle.market_stats?.latency_ms ?? null);
            setBundleDeals((prev) => mergeChartMarkerDeals(prev, bundle.deals ?? [], { accountId, magicNumber }));
            confirmedSymbols.current = { chart: symbol, symbols: new Set(bundle.broker_symbols ?? [symbol]) };
            setOpenPositions(Array.isArray(bundle.open_positions) ? bundle.open_positions : []);
            onBundleLoadedRef.current?.(bundle);
          } else if (Array.isArray(bundle.deals) && bundle.deals.length > 0) {
            setBundleDeals((prev) => mergeChartMarkerDeals(prev, bundle.deals ?? [], { accountId, magicNumber }));
          } else if (mode === "portfolio" && klineBars.length > 0) {
            const mQs = buildChartMarkersQuery({
              limit: 1000,
              fromTs: klineBars[0]!.timestamp,
              toTs: klineBars[klineBars.length - 1]!.timestamp + 86_400_000,
              accountId,
              magicNumber,
            });
            void apiRequest<{ deals?: NonNullable<ChartBundleResponse["deals"]> }>(
              `/charts/markers/${encodeURIComponent(cleanSym)}?${mQs.toString()}`,
              { signal: controller.signal },
            )
              .then((res) => {
                if (controller.signal.aborted || seq !== requestSeqRef.current) return;
                setBundleDeals((prev) => mergeChartMarkerDeals(prev, res.deals ?? [], { accountId, magicNumber }));
              })
              .catch(() => {});
          }

          const hasMore = Boolean((bundle.has_more ?? !isOlderChunk) && klineBars.length > 0);
          callback(klineBars, { forward: hasMore, backward: false });
        } catch {
          if (
            controller.signal.aborted ||
            seq !== requestSeqRef.current ||
            activeStreamKeyRef.current !== streamKey
          ) {
            return;
          }
          callback([], { forward: false, backward: false });
        } finally {
          if (seq === requestSeqRef.current && activeStreamKeyRef.current === streamKey) {
            if (isOlderChunk) {
              setLoadingOlder(false);
            } else {
              setLoadingBars(false);
            }
          }
        }
      },
      subscribeBar: ({ callback }) => {
        if (seq === requestSeqRef.current && activeStreamKeyRef.current === streamKey) {
          liveCallbackRef.current = callback;
        }
      },
      unsubscribeBar: () => {
        liveCallbackRef.current = null;
      },
    });

    chart.setSymbol({
      ticker: cleanSym,
      pricePrecision: precision,
      volumePrecision: 2,
    });
    chart.setPeriod(TF_TO_PERIOD[timeframe]);

    return () => {
      controller.abort();
      liveCallbackRef.current = null;
    };
  }, [symbol, timeframe, provider, autoHealTick, bootstrapLoading]);

  // Render portfolio BUY/SELL deal entry/exit markers on chart in mode="portfolio" (with focusedTrade highlight & dimming)
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    for (const id of dealOverlayIdsRef.current) {
      chart.removeOverlay({ id });
    }
    dealOverlayIdsRef.current = [];

    const hasFocus = Boolean(focusedTrade);
    if (!hasFocus && (mode !== "portfolio" || !showDealMarkers || bundleDeals.length === 0)) return;

    const createdIds: string[] = [];
    const period = TF_SECONDS[timeframe] * 1000;
    const prec = getSymbolPricePrecision(symbol, lastBarRef.current?.close);

    const isFocusedDealRow = (d: NonNullable<ChartBundleResponse["deals"]>[number]) => {
      if (!focusedTrade) return false;
      if (d.id === focusedTrade.id) return true;
      if (
        focusedTrade.position_id &&
        d.position_id &&
        Number(d.position_id) === Number(focusedTrade.position_id) &&
        (!focusedTrade.account_id || !d.account_id || d.account_id === focusedTrade.account_id)
      ) {
        return true;
      }
      return false;
    };

    if (mode === "portfolio" && showDealMarkers && bundleDeals.length > 0) {
      const entries = new Map<string, typeof bundleDeals>();
      for (const d of bundleDeals) {
        if (d.entry !== "IN" || !d.position_id) continue;
        const key = `${d.account_id}:${d.position_id}`;
        entries.set(key, [...(entries.get(key) ?? []), d]);
      }
      for (const d of bundleDeals) {
        if (hasFocus && isFocusedDealRow(d)) continue;
        const ms = d.time_msc ?? (d.time_sec ?? 0) * 1000;
        if (!ms || !(d.price > 0)) continue;
        const isBuy = d.side.toUpperCase() === "BUY";
        const matchedEntry = entries.get(`${d.account_id}:${d.position_id}`)?.[0];
        const entryPx = matchedEntry?.price ?? d.price;
        const exitPx = d.entry === "OUT" ? d.price : null;
        const pnlVal = d.net_profit_usd;
        const pnlSign = pnlVal >= 0 ? "+" : "-";
        const pnlStr = pnlVal == null ? "—" : `${pnlSign}$${Math.abs(pnlVal).toFixed(2)}`;
        const volStr = typeof d.volume === "number" ? `${d.volume.toFixed(2)}L` : "";
        const timeStr = new Date(ms).toISOString().replace("T", " ").slice(0, 19) + " UTC";
        const description = [
          `${d.side.toUpperCase()} ${volStr}`.trim(),
          exitPx !== null ? `${entryPx.toFixed(prec)} → ${exitPx.toFixed(prec)}` : `Entry ${entryPx.toFixed(prec)}`,
          d.entry === "OUT" ? `PnL ${pnlStr}` : "Вход",
          timeStr,
          d.magic_number ? `Magic #${d.magic_number}` : "",
        ]
          .filter(Boolean)
          .join(" · ");
        const id = chart.createOverlay({
          name: "mt5TradeArrow",
          lock: true,
          points: [{ timestamp: ms, value: d.price }],
          extendData: { up: isBuy, description, period, dimmed: hasFocus },
        });
        if (typeof id === "string") createdIds.push(id);
        if (d.entry === "IN" || !d.position_id) continue;
        for (const entry of entries.get(`${d.account_id}:${d.position_id}`) ?? []) {
          const eMs = entry.time_msc ?? (entry.time_sec ?? 0) * 1000;
          if (entry.price <= 0 || eMs > ms) continue;
          const line = chart.createOverlay({
            name: "mt5DealSegment",
            lock: true,
            points: [
              { timestamp: eMs, value: entry.price },
              { timestamp: ms, value: d.price },
            ],
            extendData: { isBuy: entry.side.toUpperCase() === "BUY", period, dimmed: hasFocus },
          });
          if (typeof line === "string") createdIds.push(line);
        }
      }
    }

    // Highlighted focused trade: crisp size:2 solid segment + compact IN / OUT labels with price & PnL (incl. USC)
    if (focusedTrade) {
      const parsedEntry = Date.parse(focusedTrade.open_time_utc || "");
      const parsedExit =
        focusedTrade.close_time_msc && focusedTrade.close_time_msc > 0
          ? focusedTrade.close_time_msc
          : Date.parse(focusedTrade.close_time_utc || "");
      const entryMs = Number.isFinite(parsedEntry) && parsedEntry > 0 ? parsedEntry : parsedExit;
      const exitMs = Number.isFinite(parsedExit) && parsedExit > 0 ? parsedExit : entryMs;
      const entryPx = Number(focusedTrade.entry_price || 0);
      const exitPx = Number(focusedTrade.exit_price || entryPx);
      const sideUpper = String(focusedTrade.side || "").toUpperCase();
      const isBuy = sideUpper === "BUY" || sideUpper === "LONG";
      const netPnl = focusedTrade.net_pnl_usd;
      const isProfit = netPnl >= 0;
      const isCent = (focusedTrade.currency || "").toUpperCase() === "USC";
      const pnlSign = netPnl >= 0 ? "+" : "-";
      const pnlUsdStr = `${pnlSign}$${Math.abs(netPnl).toFixed(2)}`;
      const pnlLabel = netPnl == null ? "—" : isCent
        ? `${pnlUsdStr} · ${pnlSign}${Math.abs(netPnl * 100).toFixed(0)} USC`
        : pnlUsdStr;

      const entryTimeStr = entryMs > 0 ? `${new Date(entryMs).toISOString().replace("T", " ").slice(0, 19)} UTC` : "";
      const exitTimeStr = exitMs > 0 ? `${new Date(exitMs).toISOString().replace("T", " ").slice(0, 19)} UTC` : "";
      const entryColor = isBuy ? "#2563eb" : "#e11d48";
      const exitColor = isProfit ? "#059669" : "#e11d48";

      if (entryMs > 0 && exitMs > 0 && entryPx > 0 && exitPx > 0) {
        const segId = chart.createOverlay({
          name: "mt5DealSegment",
          lock: true,
          points: [
            { timestamp: entryMs, value: entryPx },
            { timestamp: exitMs, value: exitPx },
          ],
          extendData: { isBuy, period, focused: true, color: entryColor },
        });
        if (typeof segId === "string") createdIds.push(segId);
      }

      if (entryMs > 0 && entryPx > 0) {
        const inId = chart.createOverlay({
          name: "mt5TradeArrow",
          lock: true,
          points: [{ timestamp: entryMs, value: entryPx }],
          extendData: {
            up: isBuy,
            focused: true,
            color: entryColor,
            badgeText: `IN ${entryPx.toFixed(prec)}`,
            badgeBg: entryColor,
            badgeBorder: "#FFFFFF",
            badgePosition: isBuy ? "below" : "above",
            description: `IN ${isBuy ? "BUY" : "SELL"} ${entryPx.toFixed(prec)} · ${entryTimeStr}`,
            period,
          },
        });
        if (typeof inId === "string") createdIds.push(inId);
      }

      if (exitMs > 0 && exitPx > 0) {
        const outId = chart.createOverlay({
          name: "mt5TradeArrow",
          lock: true,
          points: [{ timestamp: exitMs, value: exitPx }],
          extendData: {
            up: !isBuy,
            focused: true,
            color: exitColor,
            badgeText: `OUT ${exitPx.toFixed(prec)} (${pnlLabel})`,
            badgeBg: exitColor,
            badgeBorder: "#FFFFFF",
            badgePosition: isBuy ? "above" : "below",
            description: `OUT ${exitPx.toFixed(prec)} (${pnlLabel}) · ${exitTimeStr}`,
            period,
          },
        });
        if (typeof outId === "string") createdIds.push(outId);
      }
    }

    dealOverlayIdsRef.current = createdIds;
  }, [mode, showDealMarkers, bundleDeals, timeframe, symbol, focusedTrade]);

  // Auto-focus, load historical bars (±30 bars margin), zoom (setBarSpace), and scrollToTimestamp for focusedTrade
  useEffect(() => {
    if (!focusedTrade) {
      lastFocusedKeyRef.current = "";
      return;
    }
    const chart = chartRef.current;
    if (!chart || loadingBars) return;

    const focusKey = `${focusedTrade.id}:${symbol}:${timeframe}:${provider}`;
    if (lastFocusedKeyRef.current === focusKey) return;
    lastFocusedKeyRef.current = focusKey;

    const parsedEntry = Date.parse(focusedTrade.open_time_utc || "");
    const parsedExit =
      focusedTrade.close_time_msc && focusedTrade.close_time_msc > 0
        ? focusedTrade.close_time_msc
        : Date.parse(focusedTrade.close_time_utc || "");
    const entryMs = Number.isFinite(parsedEntry) && parsedEntry > 0 ? parsedEntry : parsedExit;
    const exitMs = Number.isFinite(parsedExit) && parsedExit > 0 ? parsedExit : entryMs;
    if (!entryMs || !exitMs) return;

    const periodMs = TF_SECONDS[timeframe] * 1000;
    const minNeededMs = Math.min(entryMs, exitMs) - 30 * periodMs;
    const maxNeededMs = Math.max(entryMs, exitMs) + 30 * periodMs;
    const cleanSym = canonicalMarketSymbol(symbol) || symbol.trim().toUpperCase();

    const applyFocusViewport = () => {
      const c = chartRef.current;
      if (!c) return;
      const spanBars = Math.max(1, Math.ceil(Math.abs(exitMs - entryMs) / periodMs));
      const targetVisibleBars = Math.max(24, Math.min(120, Math.round(spanBars * 2.4 + 24)));
      const containerW = containerRef.current?.clientWidth || 900;
      const barSpace = Math.max(4, Math.min(26, Math.floor(Math.max(320, containerW - 84) / targetVisibleBars)));
      c.setBarSpace(barSpace);
      const midTs = Math.round((entryMs + exitMs) / 2);
      c.scrollToTimestamp(midTs, 220);
      scrolledAwayRef.current = true;
      setScrolledAway(true);
      applyCandleYAxisAutoScale(c);
    };

    const currentBars = chart.getDataList();
    const earliestLoaded = currentBars.length > 0 ? currentBars[0]!.timestamp : 0;

    if (currentBars.length > 0 && minNeededMs >= earliestLoaded) {
      window.requestAnimationFrame(applyFocusViewport);
      return;
    }

    let cancelled = false;
    const controller = new AbortController();

    const loadHistoricalRange = async () => {
      setLoadingOlder(true);
      try {
        const mergedByTs = new Map<number, KLineData>();
        for (const bar of currentBars) {
          mergedByTs.set(bar.timestamp, bar);
        }

        let cursorBeforeSec =
          earliestLoaded > 0 && earliestLoaded - maxNeededMs > 450 * periodMs
            ? Math.floor((maxNeededMs + 10 * periodMs) / 1000)
            : earliestLoaded > 0
              ? Math.floor(earliestLoaded / 1000)
              : Math.floor((maxNeededMs + 10 * periodMs) / 1000);

        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (cancelled) return;
          const qs = new URLSearchParams({
            timeframe,
            source: provider,
            before: String(cursorBeforeSec),
            limit: "500",
          });
          const res = await apiRequest<ChartBundleResponse>(
            `/assets/${encodeURIComponent(cleanSym)}/bars?${qs.toString()}`,
            { signal: controller.signal },
          );
          const chunk = sanitizeChartBars(res.bars);
          if (chunk.length === 0) break;
          for (const bar of chunk) {
            mergedByTs.set(bar.timestamp, bar);
          }
          const chunkEarliest = chunk[0]!.timestamp;
          if (chunkEarliest <= minNeededMs) break;
          const nextBefore = Math.floor(chunkEarliest / 1000);
          if (nextBefore >= cursorBeforeSec) break;
          cursorBeforeSec = nextBefore;
        }

        if (cancelled) return;
        const merged = Array.from(mergedByTs.values()).sort((a, b) => a.timestamp - b.timestamp);
        if (merged.length > currentBars.length) {
          focusedHistoryBarsRef.current = merged;
          chartRef.current?.resetData();
          window.requestAnimationFrame(() => {
            window.requestAnimationFrame(() => {
              if (!cancelled) applyFocusViewport();
            });
          });
        } else {
          applyFocusViewport();
        }
      } catch {
        if (!cancelled) applyFocusViewport();
      } finally {
        if (!cancelled) setLoadingOlder(false);
      }
    };

    void loadHistoricalRange();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [focusedTrade, loadingBars, symbol, timeframe, provider, applyCandleYAxisAutoScale]);

  // Open position entry arrows (only rebuild when positions/deals/timeframe change, never on every price tick)
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    for (const id of priceOverlayIdsRef.current) chart.removeOverlay({ id });
    priceOverlayIdsRef.current = [];
    if (mode !== "portfolio" || !showOpenPositions) return;

    const canonSym = canonicalMarketSymbol(symbol);
    const period = TF_SECONDS[timeframe] * 1000;
    for (const p of openPositions) {
      if (canonicalMarketSymbol(p.symbol) !== canonSym) continue;
      if (
        p.open_time &&
        !bundleDeals.some(
          (d) => d.entry === "IN" && d.account_id === p.account_id && d.position_id === p.position_ticket,
        )
      ) {
        const isBuy = p.side.toUpperCase() === "BUY";
        const marker = chart.createOverlay({
          name: "mt5TradeArrow",
          lock: true,
          points: [{ timestamp: p.open_time * 1000, value: p.open_price }],
          extendData: {
            up: isBuy,
            description: `${p.side.toUpperCase()} ${p.volume.toFixed(2)}L · Entry ${p.open_price} · #${p.position_ticket}`,
            period,
          },
        });
        if (typeof marker === "string") priceOverlayIdsRef.current.push(marker);
      }
    }
    return () => {
      for (const id of priceOverlayIdsRef.current) chart.removeOverlay({ id });
      priceOverlayIdsRef.current = [];
    };
  }, [mode, openPositions, showOpenPositions, symbol, bundleDeals, timeframe]);

  // Cleanup incremental mt5PriceBadge overlay on unmount
  useEffect(() => {
    return () => {
      if (priceBadgeOverlayIdRef.current && chartRef.current) {
        chartRef.current.removeOverlay({ id: priceBadgeOverlayIdRef.current });
        priceBadgeOverlayIdRef.current = null;
      }
    };
  }, []);

  // Price lines & right badges: Open Positions (Entry/SL/TP) + EA Zones (with transparent ±5% Anti-Squash Guard)
  // Updated incrementally via overrideOverlay so high-frequency ticks never tear down/recreate overlays.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    if (mode !== "portfolio") {
      if (priceBadgeOverlayIdRef.current) {
        chart.removeOverlay({ id: priceBadgeOverlayIdRef.current });
        priceBadgeOverlayIdRef.current = null;
      }
      if (staleZonesKeyRef.current !== "") {
        staleZonesKeyRef.current = "";
        setStaleZonesInfo(null);
      }
      return;
    }

    const lightBg = lightBgCacheRef.current || "#ffffff";
    const lines: PriceBadge[] = [];
    const liveRefPrice = latestTick?.price || latestTick?.bid || lastBarRef.current?.close || null;
    const canonSym = canonicalMarketSymbol(symbol);

    // 1. Robot zones drawn FIRST (underneath) so open position lines (Entry / SL / TP) always take visual priority.
    //    When telemetry is stale (STALE EA), dim lines & badges to ~0.45 opacity so historical levels never compete with live positions.
    const hiddenStale: string[] = [];
    if (showMt5Zones && mt5Zones) {
      const stale = Boolean(mt5Zones.isStale);
      const zoneEntries = [
        ["SELL", mt5Zones.sellZone, "#f43f5e", "rgba(45, 18, 25, 0.85)", "#fda4af", "#9f1239", "rgba(255, 241, 242, 0.88)", []],
        ["FAIR", mt5Zones.fair, "#eab308", "rgba(43, 34, 13, 0.85)", "#fde047", "#854d0e", "rgba(254, 252, 232, 0.88)", []],
        ["MEAN", mt5Zones.mean, "#94a3b8", "rgba(30, 38, 51, 0.85)", "#e2e8f0", "#334155", "rgba(241, 245, 249, 0.88)", [4, 4]],
        ["BUY", mt5Zones.buyZone, "#10b981", "rgba(15, 41, 34, 0.85)", "#6ee7b7", "#065f46", "rgba(236, 253, 245, 0.88)", []],
        ["B-TRIG", mt5Zones.buyTrig, "#f59e0b", "rgba(46, 31, 13, 0.85)", "#fcd34d", "#92400e", "rgba(255, 251, 235, 0.88)", [6, 4]],
        ["S-TRIG", mt5Zones.sellTrig, "#f59e0b", "rgba(46, 31, 13, 0.85)", "#fcd34d", "#92400e", "rgba(255, 251, 235, 0.88)", [6, 4]],
      ] as const;

      for (const [label, value, color, darkBg, darkText, lightText, lightZoneBg, dash] of zoneEntries) {
        if (!value || value <= 0) continue;
        const prec = getSymbolPricePrecision(symbol, value);
        // Transparent ±5% Anti-Squash Guard: prevent out-of-range stale EA prices from squashing Y-axis
        if (liveRefPrice && liveRefPrice > 0 && Math.abs(value - liveRefPrice) / liveRefPrice > 0.05) {
          hiddenStale.push(`${label} ${value.toFixed(prec)}`);
          continue;
        }
        const strokeColor = isDark ? color : lightText;
        const staleLineHex = `${strokeColor}73`; // ~0.45 opacity
        const staleTextHex = isDark ? `${darkText}80` : `${lightText}80`;
        const staleBg = isDark ? "rgba(17, 22, 31, 0.48)" : "rgba(241, 245, 249, 0.65)";
        lines.push({
          value,
          label: stale ? `${label} (уст.) ${value.toFixed(prec)}` : `${label} ${value.toFixed(prec)}`,
          color: stale ? staleLineHex : strokeColor,
          borderColor: stale ? staleLineHex : strokeColor,
          lineColor: stale ? staleLineHex : `${strokeColor}${label === "MEAN" ? "A6" : "BF"}`,
          textColor: stale ? staleTextHex : isDark ? darkText : lightText,
          background: stale ? staleBg : isDark ? darkBg : lightZoneBg,
          dashed: stale || dash.length > 0,
          dash: stale ? [3, 5] : [...dash],
        });
      }
    }

    const now = Date.now();
    let nextOrderExpiry = Infinity;
    if (showOpenPositions && ordersEnabled && pendingOrderColor.current) {
      const levels = new Map<string, PriceBadge>();
      const aliases = confirmedSymbols.current?.chart === symbol ? confirmedSymbols.current.symbols : undefined;
      for (const [id, observation] of orderObservations) {
        if ((accountId && accountId !== "ALL" && id !== accountId) ||
            !isLiveDataFresh({ connected: accountStreamConnected, lastUpdatedAt: observation.timestamp, nowMs: now })) continue;
        for (const order of observation.orders) {
          if (order.symbol !== symbol && !aliases?.has(order.symbol)) continue;
          const key = `${order.type} ${order.price}`;
          if (!levels.has(key)) {
            const color = pendingOrderColor.current;
            levels.set(key, {
              value: order.price,
              label: `${order.type} ${order.price.toFixed(getSymbolPricePrecision(symbol, order.price))}`,
              color, borderColor: color, lineColor: color, textColor: color, background: lightBg,
              dashed: true, dash: [6, 4],
            });
          }
          nextOrderExpiry = Math.min(nextOrderExpiry, observation.timestamp + DEFAULT_LIVE_FRESHNESS_MS + 1);
        }
      }
      lines.push(...levels.values());
    }

    // 2. Open positions (Entry / SL / TP) have priority over zones and pending orders.
    if (showOpenPositions) {
      for (const p of openPositions) {
        if (canonicalMarketSymbol(p.symbol) !== canonSym) continue;
        const isBuy = p.side.toUpperCase() === "BUY";
        const precision = getSymbolPricePrecision(symbol, p.open_price);
        // Live tick PnL adjustment when tick moves between broker position_tick frames
        let livePnlUsd = p.profit_usd;
        if (
          liveRefPrice &&
          liveRefPrice > 0 &&
          p.current_price > 0 &&
          p.open_price > 0 &&
          Math.abs(p.current_price - p.open_price) > 1e-8 &&
          Math.abs(liveRefPrice - p.current_price) > 1e-8
        ) {
          const baseDelta = isBuy ? p.current_price - p.open_price : p.open_price - p.current_price;
          const liveDelta = isBuy ? liveRefPrice - p.open_price : p.open_price - liveRefPrice;
          if (Math.abs(baseDelta) > 1e-8 && Math.sign(baseDelta) === Math.sign(p.profit_usd || 1)) {
            const perPointUsd = p.profit_usd / baseDelta;
            if (Number.isFinite(perPointUsd) && Math.abs(perPointUsd) < 1e6) {
              livePnlUsd = liveDelta * perPointUsd;
            }
          }
        }
        const normPnl = Math.abs(livePnlUsd) < 0.005 ? 0 : livePnlUsd;
        const pnlStr = normPnl === 0 ? "$0.00" : `${normPnl > 0 ? "+" : "-"}$${Math.abs(normPnl).toFixed(2)}`;
        const entryLineColor = isBuy ? "#2563eb" : "#ef4444";
        const pnlColor = normPnl > 0 ? "#10b981" : normPnl < 0 ? "#f43f5e" : isDark ? "#e2e8f0" : "#0f172a";
        lines.push({
          value: p.open_price,
          label: `${p.side.toUpperCase()} ${p.volume.toFixed(2)}L · ${pnlStr}`,
          color: entryLineColor,
          borderColor: entryLineColor,
          lineColor: entryLineColor,
          textColor: pnlColor,
          background: isDark ? "rgba(17, 22, 31, 0.96)" : lightBg,
          dashed: true,
          dash: [4, 4],
        });
        if (p.sl > 0) {
          lines.push({
            value: p.sl,
            label: `SL ${p.sl.toFixed(precision)}`,
            color: "#ef4444",
            borderColor: "#ef4444",
            lineColor: "#ef4444",
            textColor: isDark ? "#fda4af" : "#be123c",
            background: isDark ? "rgba(45, 18, 25, 0.94)" : "#fff1f2",
            dashed: true,
            dash: [4, 3],
          });
        }
        if (p.tp > 0) {
          lines.push({
            value: p.tp,
            label: `TP ${p.tp.toFixed(precision)}`,
            color: "#10b981",
            borderColor: "#10b981",
            lineColor: "#10b981",
            textColor: isDark ? "#6ee7b7" : "#047857",
            background: isDark ? "rgba(15, 41, 34, 0.94)" : "#ecfdf5",
            dashed: true,
            dash: [4, 3],
          });
        }
      }
    }

    const nextStaleKey = hiddenStale.length > 0 && liveRefPrice && liveRefPrice > 0 ? hiddenStale.join("|") : "";
    if (nextStaleKey !== staleZonesKeyRef.current) {
      staleZonesKeyRef.current = nextStaleKey;
      if (nextStaleKey && liveRefPrice && liveRefPrice > 0) {
        setStaleZonesInfo({ hiddenLabels: hiddenStale, refPrice: liveRefPrice });
      } else {
        setStaleZonesInfo(null);
      }
    }

    if (lines.length > 0) {
      lastBadgeLinesRef.current = lines;
      if (priceBadgeOverlayIdRef.current) {
        const updated = chart.overrideOverlay({
          id: priceBadgeOverlayIdRef.current,
          points: [{ value: lines[0]!.value }],
          extendData: lines,
        });
        if (!updated) {
          const id = chart.createOverlay({
            name: "mt5PriceBadge",
            lock: true,
            points: [{ value: lines[0]!.value }],
            extendData: lines,
          });
          priceBadgeOverlayIdRef.current = typeof id === "string" ? id : null;
        }
      } else {
        const id = chart.createOverlay({
          name: "mt5PriceBadge",
          lock: true,
          points: [{ value: lines[0]!.value }],
          extendData: lines,
        });
        priceBadgeOverlayIdRef.current = typeof id === "string" ? id : null;
      }
    } else if (priceBadgeOverlayIdRef.current) {
      lastBadgeLinesRef.current = [];
      chart.removeOverlay({ id: priceBadgeOverlayIdRef.current });
      priceBadgeOverlayIdRef.current = null;
    } else {
      lastBadgeLinesRef.current = [];
    }
    if (Number.isFinite(nextOrderExpiry)) {
      const timer = window.setTimeout(() => setOrderExpiryRevision((revision) => revision + 1), nextOrderExpiry - now);
      return () => window.clearTimeout(timer);
    }
  }, [mode, openPositions, showOpenPositions, symbol, mt5Zones, showMt5Zones, isDark, accountId,
    accountStreamConnected, ordersEnabled, orderObservations, orderExpiryRevision]);

  // Keep lightweight refs for in-place 60 FPS Entry PnL badge updates (zero React re-renders, zero overlay teardown)
  const lastBadgeLinesRef = useRef<PriceBadge[]>([]);
  const openPositionsLiveRef = useRef<ChartOpenPosition[]>(openPositions);
  openPositionsLiveRef.current = openPositions;
  const isDarkLiveRef = useRef<boolean>(isDark);
  isDarkLiveRef.current = isDark;
  const symbolLiveRef = useRef<string>(symbol);
  symbolLiveRef.current = symbol;

  // 60 FPS rAF coalescer for KLineChart v10 canvas redraws:
  // Every incoming tick updates `trackedBarRef` synchronously (100% lossless high/low/volume),
  // while the actual canvas redraw + Y-axis auto-scale flushes at most once per animation frame (16.6ms).
  const chartDrawRafRef = useRef<number | null>(null);
  const pendingChartBarRef = useRef<KLineData | null>(null);
  const pendingChartNewBarRef = useRef<boolean>(false);

  useEffect(() => {
    return () => {
      if (chartDrawRafRef.current !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(chartDrawRafRef.current);
        chartDrawRafRef.current = null;
      }
    };
  }, []);

  // Shared helper to push a TrackedBar into KLineChart v10 without dropping hidden-tab extremes
  const commitTrackedBarToChart = useCallback(
    (nextTracked: TrackedBar, isNewBar: boolean) => {
      trackedBarRef.current = nextTracked;
      canonicalBarListener.current?.(nextTracked);
      const klineBar: KLineData = {
        timestamp: nextTracked.timestamp,
        open: nextTracked.open,
        high: nextTracked.high,
        low: nextTracked.low,
        close: nextTracked.close,
        volume: nextTracked.tick_volume,
      };
      lastBarRef.current = klineBar;

      if (typeof document !== "undefined" && document.hidden) {
        pendingHiddenBarRef.current = klineBar;
        return;
      }
      pendingHiddenBarRef.current = null;
      pendingChartBarRef.current = klineBar;
      if (isNewBar) {
        pendingChartNewBarRef.current = true;
      }

      if (chartDrawRafRef.current !== null) return;

      const flush = () => {
        chartDrawRafRef.current = null;
        const barToDraw = pendingChartBarRef.current;
        const wasNewBar = pendingChartNewBarRef.current;
        pendingChartBarRef.current = null;
        pendingChartNewBarRef.current = false;
        if (!barToDraw) return;

        liveCallbackRef.current?.(barToDraw);

        // In-place live Entry PnL badge update when open positions exist on this symbol
        const chart = chartRef.current;
        const badgeId = priceBadgeOverlayIdRef.current;
        const baseLines = lastBadgeLinesRef.current;
        const activePositions = openPositionsLiveRef.current;
        if (chart && badgeId && baseLines.length > 0 && activePositions.length > 0 && barToDraw.close > 0) {
          const canonSym = canonicalMarketSymbol(symbolLiveRef.current);
          const dark = isDarkLiveRef.current;
          let badgeChanged = false;
          const nextLines = baseLines.map((line) => {
            if (!line.dashed) return line;
            const pos = activePositions.find(
              (p) =>
                canonicalMarketSymbol(p.symbol) === canonSym &&
                Math.abs(p.open_price - line.value) < 1e-8 &&
                line.label.startsWith(`${p.side.toUpperCase()} ${p.volume.toFixed(2)}L`),
            );
            if (!pos || !(pos.current_price > 0) || !(pos.open_price > 0)) return line;
            const isBuy = pos.side.toUpperCase() === "BUY";
            const baseDelta = isBuy ? pos.current_price - pos.open_price : pos.open_price - pos.current_price;
            const liveDelta = isBuy ? barToDraw.close - pos.open_price : pos.open_price - barToDraw.close;
            if (Math.abs(baseDelta) <= 1e-8 || Math.sign(baseDelta) !== Math.sign(pos.profit_usd || 1)) return line;
            const perPointUsd = pos.profit_usd / baseDelta;
            if (!Number.isFinite(perPointUsd) || Math.abs(perPointUsd) >= 1e6) return line;
            const livePnlUsd = liveDelta * perPointUsd;
            const normPnl = Math.abs(livePnlUsd) < 0.005 ? 0 : livePnlUsd;
            const pnlStr = normPnl === 0 ? "$0.00" : `${normPnl > 0 ? "+" : "-"}$${Math.abs(normPnl).toFixed(2)}`;
            const nextLabel = `${pos.side.toUpperCase()} ${pos.volume.toFixed(2)}L · ${pnlStr}`;
            if (nextLabel === line.label) return line;
            badgeChanged = true;
            const pnlColor = normPnl > 0 ? "#10b981" : normPnl < 0 ? "#f43f5e" : dark ? "#e2e8f0" : "#0f172a";
            return { ...line, label: nextLabel, textColor: pnlColor };
          });
          if (badgeChanged) {
            lastBadgeLinesRef.current = nextLines;
            chart.overrideOverlay({ id: badgeId, extendData: nextLines });
          }
        }

        // Smart Auto-Follow (X & Y) strictly when user is on the right edge (disabled when viewing history)
        if (!scrolledAwayRef.current) {
          if (wasNewBar) {
            chartRef.current?.scrollToRealTime(120);
          }
          if (!yAutoPausedRef.current) {
            applyCandleYAxisAutoScale(chartRef.current, false);
          }
        }
      };

      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        chartDrawRafRef.current = window.requestAnimationFrame(flush);
      } else {
        flush();
      }
    },
    [applyCandleYAxisAutoScale],
  );

  // Market Data Engine V2 (WP4): Subscribe to ordered pre-coalesce analytical lane for
  // authoritative `bar_update` and ordered `tick` events (preserves intrabar extremes across rAF bursts
  // and while hidden, respects BID/LAST chart_mode, honest open, separate tick_volume/real_volume).
  useEffect(() => {
    const cleanSym = canonicalMarketSymbol(symbol);
    if (!cleanSym) return;
    const tfSec = TF_SECONDS[timeframe];

    const unsub = marketWsHub.subscribeAnalytical(
      cleanSym,
      (frame) => {
        if (!liveCallbackRef.current) return;
        if (!sourceMatchesProvider(frame.source, provider)) return;

        if (frame.type === "bar_update") {
          const parsedBar = parseBarUpdateFrame(cleanSym, frame);
          if (!parsedBar || parsedBar.timeframe !== timeframe) return;
          chartModeRef.current = parsedBar.chart_mode;
          const { bar, applied, isNewBar } = reconcileAuthoritativeBar(trackedBarRef.current, parsedBar);
          if (applied && bar) {
            analyticalDeliveredRef.current = true;
            commitTrackedBarToChart(bar, isNewBar);
          }
          return;
        }

        if (frame.type === "tick") {
          const prev = trackedBarRef.current;
          // Wait for historical bars to load before applying live tick updates (prevents wiping history)
          if (!prev || !(prev.close > 0)) return;
          const parsedTick = parseTickFrame(cleanSym, frame);
          if (!parsedTick) return;

          const res = applyTickToBar(prev, parsedTick, tfSec, chartModeRef.current);
          if (res.anomalyFlagged || !res.bar || res.bar === prev) return;

          // Auto-consistency check: if first live tick is >2x TF newer than last loaded bar
          // or abnormally detached (>1.5%) from last bar close, trigger 1 silent refetch from active provider.
          const curStreamKey = `${cleanSym}::${timeframe}::${provider}`;
          const tfMs = tfSec * 1000;
          const hasTimeGap = res.bar.timestamp - prev.timestamp > 2 * tfMs;
          const hasPriceGap = prev.close > 0 && Math.abs(res.bar.close - prev.close) / prev.close > 0.015;
          if ((hasTimeGap || hasPriceGap) && autoHealKeyRef.current !== curStreamKey) {
            autoHealKeyRef.current = curStreamKey;
            setAutoHealTick((n) => n + 1);
            return;
          }

          analyticalDeliveredRef.current = true;
          commitTrackedBarToChart(res.bar, res.isNewBar);
        }
      },
      { provider },
    );

    return () => {
      unsub();
    };
  }, [symbol, timeframe, provider, commitTrackedBarToChart]);

  // Fallback merge when parent injects `latestTick` directly without an active analytical WS frame
  useEffect(() => {
    if (!latestTick || !liveCallbackRef.current || analyticalDeliveredRef.current) return;
    if (canonicalMarketSymbol(latestTick.symbol) !== canonicalMarketSymbol(symbol)) return;
    const prev = trackedBarRef.current;
    if (!prev || !(prev.close > 0)) return;
    const res = applyTickToBar(prev, latestTick, TF_SECONDS[timeframe], chartModeRef.current);
    if (res.anomalyFlagged || !res.bar || res.bar === prev) return;
    commitTrackedBarToChart(res.bar, res.isNewBar);
  }, [latestTick, symbol, timeframe, commitTrackedBarToChart]);

  // Persistent Chart Drawings (PostgreSQL + cross-window sync via /ws/account)
  const saveDrawingsToServer = useCallback(() => {
    const chart = chartRef.current;
    if (!chart || !symbol) return;
    const saved: Array<{ name: string; points: unknown[] }> = [];
    for (const id of overlayStackRef.current) {
      const ov = chart.getOverlays({ id })?.[0];
      if (ov && Array.isArray(ov.points) && ov.points.length > 0) {
        saved.push({ name: ov.name, points: ov.points });
      }
    }
    void apiRequest(`/charts/state/${encodeURIComponent(symbol)}`, {
      method: "PUT",
      body: JSON.stringify({
        timeframe,
        indicators_json: {},
        drawings_json: saved,
        filters_json: {},
      }),
    }).catch(() => {});
  }, [symbol, timeframe]);

  const loadDrawingsFromServer = useCallback(() => {
    const chart = chartRef.current;
    if (!chart || !symbol) return;
    void apiRequest<{ drawings_json?: Array<{ name: string; points: Array<{ timestamp?: number; value?: number }> }> }>(
      `/charts/state/${encodeURIComponent(symbol)}`,
    )
      .then((st) => {
        const list = Array.isArray(st?.drawings_json) ? st.drawings_json : [];
        if (list.length === 0) return;
        for (const id of overlayStackRef.current) {
          chart.removeOverlay({ id });
        }
        overlayStackRef.current = [];
        for (const item of list) {
          const id = chart.createOverlay({
            name: item.name,
            points: item.points,
            lock: drawingsLocked,
            visible: !drawingsHidden,
          });
          if (typeof id === "string") overlayStackRef.current.push(id);
        }
      })
      .catch(() => {});
  }, [symbol, drawingsLocked, drawingsHidden]);

  useEffect(() => {
    loadDrawingsFromServer();
  }, [loadDrawingsFromServer]);

  useLiveEvents(
    ["entity.changed"],
    useCallback(
      (evt) => {
        const d = (evt.data ?? {}) as Record<string, unknown>;
        if (d.entity === "chart_state" && String(d.entity_id ?? "").toUpperCase() === symbol.toUpperCase()) {
          loadDrawingsFromServer();
        }
      },
      [symbol, loadDrawingsFromServer],
    ),
  );

  // Live levels come exclusively from the selected robot HUD snapshot.
  // Global historical indicator data must not scale candles or resurrect stale zones.
  useEffect(() => { chartRef.current?.removeIndicator({ name: "MT5_ZONES" }); }, []);

  // Drawing tool actions (auto-persisted to PostgreSQL onDrawEnd)
  const activateDrawingTool = useCallback(
    (tool: DrawingToolId) => {
      setActiveTool(tool);
      const chart = chartRef.current;
      if (!chart || tool === "cursor") return;
      const id = chart.createOverlay({
        name: tool,
        mode: magnetMode,
        lock: drawingsLocked,
        visible: !drawingsHidden,
        onDrawEnd: () => {
          setActiveTool("cursor");
          saveDrawingsToServer();
        },
      });
      if (typeof id === "string") {
        overlayStackRef.current.push(id);
        redoStackRef.current = [];
      }
    },
    [magnetMode, drawingsLocked, drawingsHidden, saveDrawingsToServer],
  );

  // Keyboard shortcuts: Esc (cursor), Alt+H (horizontal), Alt+T (trend), Alt+F (fib)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === "Escape") {
        setActiveTool("cursor");
      } else if (e.altKey && e.key.toLowerCase() === "h") {
        e.preventDefault();
        activateDrawingTool("horizontalStraightLine");
      } else if (e.altKey && e.key.toLowerCase() === "t") {
        e.preventDefault();
        activateDrawingTool("straightLine");
      } else if (e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        activateDrawingTool("fibonacciLine");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activateDrawingTool]);

  const toggleIndicator = (name: string) => {
    const chart = chartRef.current;
    if (!chart) return;
    if (activeIndicators.includes(name)) {
      chart.removeIndicator({ name });
      setActiveIndicators((prev) => {
        const next = prev.filter((x) => x !== name);
        saveIndicators(next);
        return next;
      });
    } else {
      const isMainOverlay = name === "EMA" || name === "MA" || name === "BOLL";
      chart.createIndicator(isMainOverlay ? { name, paneId: "candle_pane" } : name, isMainOverlay);
      setActiveIndicators((prev) => {
        const next = [...prev, name];
        saveIndicators(next);
        return next;
      });
    }
  };

  const handleUndo = () => {
    const chart = chartRef.current;
    if (!chart || overlayStackRef.current.length === 0) return;
    const lastId = overlayStackRef.current.pop();
    if (lastId) {
      const found = chart.getOverlays({ id: lastId })[0];
      if (found) {
        redoStackRef.current.push({ name: found.name, points: found.points });
      }
      chart.removeOverlay({ id: lastId });
    }
  };

  const handleRedo = () => {
    const chart = chartRef.current;
    if (!chart || redoStackRef.current.length === 0) return;
    const item = redoStackRef.current.pop();
    if (item) {
      const id = chart.createOverlay({
        name: item.name,
        points: item.points as never,
        mode: magnetMode,
        lock: drawingsLocked,
        visible: !drawingsHidden,
      });
      if (typeof id === "string") overlayStackRef.current.push(id);
    }
  };

  const handleToggleLock = () => {
    const next = !drawingsLocked;
    setDrawingsLocked(next);
    chartRef.current?.overrideOverlay({ lock: next });
  };

  const handleToggleVisibility = () => {
    const next = !drawingsHidden;
    setDrawingsHidden(next);
    chartRef.current?.overrideOverlay({ visible: !next });
  };

  const handleClearDrawings = () => {
    chartRef.current?.removeOverlay();
    overlayStackRef.current = [];
    redoStackRef.current = [];
    setActiveTool("cursor");
  };

  const cycleMagnet = () => {
    const next: OverlayMode =
      magnetMode === "normal" ? "weak_magnet" : magnetMode === "weak_magnet" ? "strong_magnet" : "normal";
    setMagnetMode(next);
    chartRef.current?.overrideOverlay({ mode: next });
  };

  const effectiveProviderLabel =
    resolvedSource
      ? formatProviderLabel(resolvedSource)
      : provider !== "auto"
        ? availableProviders.find((p) => p.id === provider)?.label || provider
        : feedProvider !== "Market WS"
          ? feedProvider
          : "Market WS";
  const effectiveLatency = feedLatencyMs ?? bundleLatencyMs;

  const dotColor =
    feedHealth === "live"
      ? "bg-[var(--color-profit)]"
      : feedHealth === "reconnecting" || feedHealth === "connecting"
        ? "bg-[var(--color-warning)]"
        : "bg-[var(--color-loss)]";

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-[var(--bg-workspace)]">
      {/* CHART TOOLBAR (32px bar, 24px controls, Inter 11px, v1.4) */}
      <div
        data-ds-chart-toolbar="true"
        className="flex h-[var(--chart-toolbar-height)] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2"
      >
        <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
          {TIMEFRAMES.map((tf) => (
            <button
              key={tf}
              type="button"
              onClick={() => setTimeframe(tf)}
              className={`h-[var(--control-xs)] min-w-[28px] shrink-0 whitespace-nowrap rounded-[var(--radius-control)] border-0 px-2 text-[11px] transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] ${
                timeframe === tf
                  ? "bg-[var(--color-primary)] font-semibold text-[var(--text-on-primary)]"
                  : "bg-transparent font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
            >
              {tf}
            </button>
          ))}

          <div className="mx-1 h-3.5 w-px shrink-0 bg-[var(--border-subtle)]" />

          {/* Indicators dropdown (Portal-based: never clipped by overflow-x-auto) */}
          <TerminalDropdown
            open={indicatorsMenuOpen}
            onOpenChange={setIndicatorsMenuOpen}
            align="left"
            widthClassName="w-44"
            trigger={
              <button
                type="button"
                onClick={() => setIndicatorsMenuOpen((v) => !v)}
                className={`inline-flex h-[var(--control-xs)] shrink-0 items-center gap-1 whitespace-nowrap rounded-[var(--radius-control)] border-0 px-2 text-[11px] font-medium transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] ${
                  activeIndicators.length > 0
                    ? "bg-[var(--bg-selected)] text-[var(--color-primary)]"
                    : "bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <SlidersHorizontal className="size-3 shrink-0" />
                Индикаторы{activeIndicators.length > 0 ? ` (${activeIndicators.length})` : ""}
              </button>
            }
          >
            {["EMA", "MA", "BOLL", "VOL", "RSI", "MACD"].map((ind) => {
              const on = activeIndicators.includes(ind);
              return (
                <button
                  key={ind}
                  type="button"
                  onClick={() => toggleIndicator(ind)}
                  className="flex w-full items-center justify-between rounded-[2px] px-2 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  <span className="font-medium">{ind}</span>
                  <span className={`text-[10px] font-semibold ${on ? "text-[var(--color-profit)]" : "text-[var(--text-secondary)]"}`}>
                    {on ? "ON" : "OFF"}
                  </span>
                </button>
              );
            })}
            {mode === "portfolio" ? (
              <button
                type="button"
                onClick={() => setShowMt5Zones((v) => !v)}
                className="mt-1 flex w-full items-center justify-between border-t border-[var(--border-subtle)] px-2 py-1 pt-1.5 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                <span className="font-medium">Зоны EA</span>
                <span className={`text-[10px] font-semibold ${showMt5Zones ? "text-[var(--color-profit)]" : "text-[var(--text-secondary)]"}`}>
                  {showMt5Zones ? "ON" : "OFF"}
                </span>
              </button>
            ) : null}
          </TerminalDropdown>

          {mode === "portfolio" &&
          mt5Zones &&
          (mt5Zones.sellZone || mt5Zones.buyZone || mt5Zones.fair || mt5Zones.mean || mt5Zones.buyTrig || mt5Zones.sellTrig) ? (
            <button
              type="button"
              onClick={() => setShowMt5Zones((v) => !v)}
              className={`inline-flex h-[var(--control-xs)] shrink-0 items-center gap-1 whitespace-nowrap rounded-[var(--radius-control)] border-0 px-2 text-[11px] font-medium transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] ${
                showMt5Zones
                  ? "bg-[var(--color-warning)]/12 font-semibold text-[var(--color-warning)]"
                  : "bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
              title="Зоны EA (SELL ZONE / FAIR / MEAN / BUY ZONE / BUY TRIG / SELL TRIG)"
            >
              <Layers className="size-3 shrink-0" />
              Зоны EA
            </button>
          ) : null}

          {mode === "portfolio" && showMt5Zones && staleZonesInfo ? (
            <span
              className="inline-flex h-[var(--control-xs)] shrink-0 items-center gap-1 whitespace-nowrap px-1.5 text-[10px] font-medium text-[var(--color-warning)]"
              title={`Пришли уровни: ${staleZonesInfo.hiddenLabels.join(", ")} · Текущая цена: ${staleZonesInfo.refPrice.toFixed(getSymbolPricePrecision(symbol, staleZonesInfo.refPrice))} (> ±5%)`}
            >
              <span className="size-1.5 rounded-full bg-[var(--color-warning)]" />
              Зоны EA скрыты (вне ±5%)
            </span>
          ) : null}

          {mode === "portfolio" ? (
            <button
              type="button"
              onClick={() => setShowOpenPositions((v) => !v)}
              className={`inline-flex h-[var(--control-xs)] shrink-0 items-center gap-1 whitespace-nowrap rounded-[var(--radius-control)] border-0 px-2 text-[11px] transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] ${
                showOpenPositions
                  ? "bg-[var(--bg-selected)] font-semibold text-[var(--color-primary)]"
                  : "bg-transparent font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
              title="Показать / скрыть позиции и отложенные ордера на графике"
            >
              Позиции и ордера
            </button>
          ) : null}

          {mode === "portfolio" ? (
            <button
              type="button"
              onClick={() => setShowDealMarkers((v) => !v)}
              className={`inline-flex h-[var(--control-xs)] shrink-0 items-center gap-1 whitespace-nowrap rounded-[var(--radius-control)] border-0 px-2 text-[11px] transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] ${
                showDealMarkers
                  ? "bg-[var(--bg-flash-up)] font-semibold text-[var(--color-profit)]"
                  : "bg-transparent font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
              title="Показать / скрыть историю сделок на графике (счётчик синхронизирован с вкладкой Сделки)"
            >
              {(() => {
                if (totalDealsCount !== undefined) {
                  return formatDealsCounterLabel(totalDealsCount, dealsLoading);
                }
                const seen = new Set<string>();
                for (let i = 0; i < bundleDeals.length; i += 1) {
                  const d = bundleDeals[i]!;
                  const pid =
                    d.position_id != null && Number(d.position_id) > 0
                      ? `${d.account_id ?? ""}:${d.position_id}`
                      : `leg:${i}`;
                  seen.add(pid);
                }
                return formatDealsCounterLabel(seen.size, dealsLoading);
              })()}
            </button>
          ) : null}
          {isCryptoGexEligible ? (
            <button
              type="button"
              onClick={() => setShowGexLayer((v) => !v)}
              className={`inline-flex h-[var(--control-xs)] shrink-0 items-center gap-1 whitespace-nowrap rounded-[var(--radius-control)] border-0 px-2 text-[11px] transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] ${
                showGexLayer
                  ? "bg-[var(--bg-selected)] font-semibold text-[var(--color-primary)]"
                  : "bg-transparent font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
              title="Слой Deribit Crypto GEX (Zero-Gamma / Call Wall / Put Wall)"
            >
              GEX
            </button>
          ) : null}
        </div>

        {/* Right side: Candle Countdown + Snapshot + Calm API Provider status/selector */}
        <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
          <span
            className="financial-number inline-flex h-[var(--control-xs)] shrink-0 items-center gap-1 px-1 text-[11px] text-[var(--text-secondary)]"
            title={`До закрытия свечи ${timeframe}`}
          >
            <Clock className="size-3.5 text-[var(--text-secondary)]" />
            <span ref={countdownHeaderRef}>--:--</span>
          </span>
          <button
            type="button"
            onClick={() => void captureSnapshot("copy")}
            className="inline-flex h-[var(--control-xs)] shrink-0 items-center gap-1 rounded-[var(--radius-control)] border-0 bg-transparent px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-colors duration-[var(--motion-micro)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            title={`Снимок графика PNG (${formatHotkeyLabel("Alt+S")})`}
          >
            <Camera className="size-3" />
            <span className="hidden sm:inline">Снимок</span>
          </button>
          {loadingBars ? (
            <span className="h-2.5 w-12 shrink-0 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
          ) : null}
          <TerminalDropdown
            open={providerMenuOpen}
            onOpenChange={setProviderMenuOpen}
            align="right"
            widthClassName="w-56"
            trigger={
              <button
                type="button"
                onClick={() => setProviderMenuOpen((v) => !v)}
                className="inline-flex h-[var(--control-xs)] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[var(--radius-control)] border-0 bg-transparent px-2 text-[11px] font-medium text-[var(--text-secondary)] transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                title="Переключить API-источник графика"
              >
                <span className={`inline-block size-2 shrink-0 rounded-full ${dotColor}`} />
                <span>{effectiveProviderLabel}</span>
                {effectiveLatency !== null ? (
                  <span className="financial-number text-[10px] text-[var(--text-secondary)]">· {effectiveLatency} мс</span>
                ) : null}
              </button>
            }
          >
            <div className="px-2 py-1 text-[10px] text-[var(--text-secondary)]">Провайдер графика</div>
            {availableProviders.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => {
                  if (p.id !== provider) {
                    setProvider(p.id);
                    onProviderChangeRef.current?.(p.id, true);
                  }
                  setProviderMenuOpen(false);
                }}
                className={`flex w-full items-center justify-between gap-2 rounded-[2px] px-2 py-1 font-mono text-[11px] hover:bg-[var(--bg-toolbar)] ${
                  provider === p.id ? "text-[var(--color-primary)]" : "text-[var(--text-primary)]"
                }`}
                title={p.reason || undefined}
              >
                <span className="truncate">{p.label}</span>
                <span className="flex shrink-0 items-center gap-1">
                  {p.status === "rate_limited" ? (
                    <span className="rounded-[2px] bg-[var(--bg-toolbar)] px-1 text-[9px] text-[var(--color-warning)]">
                      429
                    </span>
                  ) : p.status === "unavailable" ? (
                    <span className="rounded-[2px] bg-[var(--bg-toolbar)] px-1 text-[9px] text-[var(--text-secondary)]">
                      Нет
                    </span>
                  ) : p.status === "waiting" || p.status === "unconfigured" ? (
                    <span className="rounded-[2px] bg-[var(--bg-toolbar)] px-1 text-[9px] text-[var(--text-secondary)]">
                      Offline
                    </span>
                  ) : null}
                  {provider === p.id ? <span className="text-[10px]">●</span> : null}
                </span>
              </button>
            ))}
          </TerminalDropdown>
        </div>
      </div>

      {/* BODY: LEFT DRAWING TOOLBAR (40px) + KLINECHART CANVAS */}
      <div className="flex min-h-0 flex-1">
        <div className="flex w-10 shrink-0 flex-col items-center gap-1 border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] py-1.5">
          <ToolButton
            active={activeTool === "cursor"}
            title="Курсор (Esc)"
            onClick={() => activateDrawingTool("cursor")}
          >
            <MousePointer2 className="size-3.5" />
          </ToolButton>
          <ToolButton
            active={activeTool === "horizontalStraightLine"}
            title="Горизонтальный уровень (Alt+H)"
            onClick={() => activateDrawingTool("horizontalStraightLine")}
          >
            <Minus className="size-3.5" />
          </ToolButton>
          <ToolButton
            active={activeTool === "straightLine"}
            title="Линия тренда (Alt+T)"
            onClick={() => activateDrawingTool("straightLine")}
          >
            <TrendingUp className="size-3.5" />
          </ToolButton>
          <ToolButton
            active={activeTool === "parallelStraightLine"}
            title="Параллельный канал"
            onClick={() => activateDrawingTool("parallelStraightLine")}
          >
            <GitBranch className="size-3.5" />
          </ToolButton>
          <ToolButton
            active={activeTool === "fibonacciLine"}
            title="Коррекция Фибоначчи (Alt+F)"
            onClick={() => activateDrawingTool("fibonacciLine")}
          >
            <Layers className="size-3.5" />
          </ToolButton>
          <ToolButton
            active={activeTool === "priceLine"}
            title="Линейка / Ценовой уровень"
            onClick={() => activateDrawingTool("priceLine")}
          >
            <Ruler className="size-3.5" />
          </ToolButton>
          <ToolButton
            active={activeTool === "simpleAnnotation"}
            title="Аннотация / Текст"
            onClick={() => activateDrawingTool("simpleAnnotation")}
          >
            <Type className="size-3.5" />
          </ToolButton>

          <div className="my-1 h-px w-6 bg-[var(--border-subtle)]" />

          <ToolButton
            active={magnetMode !== "normal"}
            title={`Магнит: ${magnetMode}`}
            onClick={cycleMagnet}
          >
            <Magnet className="size-3.5" />
          </ToolButton>
          <ToolButton
            active={drawingsLocked}
            title={drawingsLocked ? "Разблокировать объекты" : "Заблокировать объекты"}
            onClick={handleToggleLock}
          >
            {drawingsLocked ? <Lock className="size-3.5" /> : <Unlock className="size-3.5" />}
          </ToolButton>
          <ToolButton
            active={drawingsHidden}
            title={drawingsHidden ? "Показать объекты" : "Скрыть объекты"}
            onClick={handleToggleVisibility}
          >
            {drawingsHidden ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
          </ToolButton>

          <div className="my-1 h-px w-6 bg-[var(--border-subtle)]" />

          <ToolButton active={false} title="Отменить (Undo)" onClick={handleUndo}>
            <Undo2 className="size-3.5" />
          </ToolButton>
          <ToolButton active={false} title="Повторить (Redo)" onClick={handleRedo}>
            <Redo2 className="size-3.5" />
          </ToolButton>
          <ToolButton active={false} title="Очистить все объекты" onClick={handleClearDrawings}>
            <Trash2 className="size-3.5 text-[var(--color-loss)]" />
          </ToolButton>
        </div>

        {/* KLineChart v10 Canvas */}
        <div
          className="relative min-h-0 min-w-0 flex-1 bg-[var(--bg-surface)]"
          onContextMenu={(e) => {
            const lastPx = lastBarRef.current?.close ?? latestTick?.price;
            const pxStr = lastPx !== undefined ? lastPx.toFixed(getSymbolPricePrecision(symbol)) : "";
            const tfs: ChartTimeframe[] = ["M1", "M5", "M15", "H1", "H4", "D1", "W1"];
            openChartMenu(
              e,
              [
                {
                  id: "alert-price",
                  label: pxStr ? `Поставить ценовой алерт на $${pxStr}` : "Поставить ценовой алерт…",
                  shortcut: formatHotkeyLabel("Alt+A"),
                  onSelect: () => triggerNewAlert(symbol, lastPx),
                },
                {
                  id: "calc-price",
                  label: pxStr ? `Рассчитать лот от $${pxStr} (CALC)` : "Рассчитать лот (CALC)",
                  shortcut: formatHotkeyLabel("Alt+C"),
                  onSelect: () => triggerOpenCalc(symbol, lastPx),
                },
                {
                  id: "copy-price",
                  label: pxStr ? `Копировать цену $${pxStr}` : "Копировать тикер",
                  onSelect: () => copyTextWithFeedback(pxStr ? `${symbol} $${pxStr}` : symbol, "Цена скопирована"),
                },
                {
                  id: "note-snapshot",
                  label: "Добавить заметку с этим снимком графика",
                  separatorBefore: true,
                  onSelect: () => void captureSnapshot("note"),
                },
                {
                  id: "snap-copy",
                  label: "Сделать снимок графика (PNG)",
                  shortcut: formatHotkeyLabel("Alt+S"),
                  onSelect: () => void captureSnapshot("copy"),
                },
                {
                  id: "snap-tg",
                  label: "Отправить снимок в Telegram",
                  onSelect: () => void captureSnapshot("telegram"),
                },
                {
                  id: "tf-sub",
                  label: "Переключить ТФ",
                  separatorBefore: true,
                  children: tfs.map((tf, idx) => ({
                    id: `tf-${tf}`,
                    label: tf,
                    shortcut: String(idx + 1),
                    checked: timeframe === tf,
                    onSelect: () => setTimeframe(tf),
                  })),
                },
                {
                  id: "layers-sub",
                  label: "Слои графика",
                  children: [
                    {
                      id: "layer-zones",
                      label: "Зоны EA",
                      shortcut: "Z",
                      checked: showMt5Zones,
                      onSelect: () => setShowMt5Zones((v) => !v),
                    },
                    {
                      id: "layer-positions",
                      label: "Позиции и ордера",
                      checked: showOpenPositions,
                      onSelect: () => setShowOpenPositions((v) => !v),
                    },
                    {
                      id: "layer-deals",
                      label: "История сделок",
                      checked: showDealMarkers,
                      onSelect: () => setShowDealMarkers((v) => !v),
                    },
                    ...(isCryptoGexEligible
                      ? [
                          {
                            id: "layer-gex",
                            label: "Crypto GEX (Deribit)",
                            checked: showGexLayer,
                            onSelect: () => setShowGexLayer((v) => !v),
                          },
                        ]
                      : []),
                  ],
                },
                {
                  id: "clear-drawings",
                  label: "Очистить рисунки",
                  danger: true,
                  separatorBefore: true,
                  onSelect: handleClearDrawings,
                },
                {
                  id: "jump-live",
                  label: "→ К текущей цене (Smart Auto-Follow)",
                  shortcut: "R",
                  onSelect: () => {
                    chartRef.current?.scrollToRealTime(160);
                    applyCandleYAxisAutoScale(chartRef.current);
                    scrolledAwayRef.current = false;
                    yAutoPausedRef.current = false;
                    setScrolledAway(false);
                  },
                },
                {
                  id: "reset-scale",
                  label: "Сбросить масштаб",
                  onSelect: () => {
                    applyCandleYAxisAutoScale(chartRef.current);
                    const reduced =
                      typeof document !== "undefined" &&
                      (document.documentElement.classList.contains("reduced-motion") ||
                        document.documentElement.getAttribute("data-reduced-motion") === "true");
                    chartRef.current?.scrollToRealTime(reduced ? 0 : 240);
                  },
                },
              ],
              `${symbol} · ${timeframe}`,
            );
          }}
        >
          <div
            ref={containerRef}
            className={`h-full w-full transition-opacity duration-[var(--motion-fast)] ease-[var(--ease-standard)] ${
              loadingBars ? "opacity-65" : "opacity-100"
            }`}
          />

          {/* On-chart stale robot levels notice (clearly marks historical EA zones without opening inspector) */}
          {mode === "portfolio" && showMt5Zones && mt5Zones?.isStale ? (
            <div className="pointer-events-none absolute top-2 left-3 z-20 inline-flex items-center gap-1.5 rounded-[4px] border border-[var(--color-warning)]/45 bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--color-warning)] tabular-nums">
              <span className="size-1.5 rounded-full bg-[var(--color-warning)] opacity-75" />
              <span>
                Уровни робота · устарели{mt5Zones.updatedAtUtc ? ` · ${mt5Zones.updatedAtUtc}` : ""}
              </span>
            </div>
          ) : null}

          {/* Crypto GEX HUD strip when active on BTC/ETH */}
          {showGexLayer && gexLevels ? (
            <div className="pointer-events-none absolute top-2 left-3 z-20 flex flex-wrap items-center gap-2 rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[10px] tabular-nums">
              <span className="font-semibold text-[var(--color-primary)]">DERIBIT GEX</span>
              <span className="text-[var(--color-profit)]">Call Wall: ${gexLevels.call_wall_usd.toLocaleString()}</span>
              <span className="text-[var(--color-warning)]">Zero-Gamma: ${gexLevels.zero_gamma_usd.toLocaleString()}</span>
              <span className="text-[var(--color-loss)]">Put Wall: ${gexLevels.put_wall_usd.toLocaleString()}</span>
            </div>
          ) : null}

          {/* Clean institutional chart loading skeleton (grid + smooth shimmer wave + price/time axes) */}
          {loadingBars ? (
            <div className="pointer-events-none absolute inset-0 z-20 flex bg-[var(--bg-surface)]">
              <div className="relative flex flex-1 flex-col justify-between p-3 pr-2">
                {/* Subtle OHLC header placeholders */}
                <div className="flex items-center gap-2.5">
                  <div className="h-2.5 w-24 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
                  <div className="h-2.5 w-14 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
                  <div className="h-2.5 w-14 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
                </div>

                {/* Crisp horizontal grid + smooth area wave silhouette */}
                <div className="relative my-3 flex-1 overflow-hidden">
                  <div className="absolute inset-0 flex flex-col justify-between">
                    {Array.from({ length: 5 }).map((_, i) => (
                      <div key={i} className="h-px w-full bg-[var(--border-subtle)]/45" />
                    ))}
                  </div>
                  <svg
                    viewBox="0 0 600 180"
                    preserveAspectRatio="none"
                    className="absolute inset-0 h-full w-full opacity-55"
                  >
                    <defs>
                      <linearGradient id="htChartSkelGrad" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="var(--color-primary)" stopOpacity="0.22" />
                        <stop offset="100%" stopColor="var(--color-primary)" stopOpacity="0.0" />
                      </linearGradient>
                    </defs>
                    <path
                      d="M0,130 C50,120 90,95 140,105 C190,115 230,70 290,78 C350,86 390,48 450,58 C510,68 555,40 600,46 L600,180 L0,180 Z"
                      fill="url(#htChartSkelGrad)"
                    />
                    <path
                      d="M0,130 C50,120 90,95 140,105 C190,115 230,70 290,78 C350,86 390,48 450,58 C510,68 555,40 600,46"
                      fill="none"
                      stroke="var(--border-default)"
                      strokeWidth="1.5"
                    />
                  </svg>
                </div>

                {/* Bottom time axis ticks */}
                <div className="flex items-center justify-between border-t border-[var(--border-subtle)] pt-2">
                  {Array.from({ length: 6 }).map((_, i) => (
                    <div key={i} className="h-2 w-10 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
                  ))}
                </div>
              </div>

              {/* Right price axis ticks */}
              <div className="flex w-16 shrink-0 flex-col justify-between border-l border-[var(--border-subtle)] px-2 py-8">
                {Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="h-2 w-full rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
                ))}
              </div>
            </div>
          ) : null}

          {/* Subtle chart-level pill when dynamically loading older history */}
          {loadingOlder ? (
            <div className="pointer-events-none absolute bottom-10 left-3 z-20 inline-flex items-center gap-1.5 rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-surface)]/95 px-2.5 py-1 font-mono text-[11px] text-[var(--text-secondary)]">
              <Loader2 className="size-3 animate-spin text-[var(--color-primary)]" />
              Подгрузка истории...
            </div>
          ) : null}

          {/* Jump back to latest live candle button (appears when user scrolls into history) */}
          {scrolledAway ? (
            <button
              type="button"
              onClick={() => {
                const reduced =
                  typeof document !== "undefined" &&
                  (document.documentElement.classList.contains("reduced-motion") ||
                    document.documentElement.getAttribute("data-reduced-motion") === "true");
                chartRef.current?.scrollToRealTime(reduced ? 0 : 260);
                applyCandleYAxisAutoScale(chartRef.current);
                scrolledAwayRef.current = false;
                yAutoPausedRef.current = false;
                setScrolledAway(false);
              }}
              className="ht-float-enter ht-pressable absolute right-[72px] bottom-10 z-20 inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-surface)] px-2.5 font-mono text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)] hover:text-[var(--color-primary)]"
              title="Вернуться к текущей цене и включить Smart Auto-Follow (R / End)"
            >
              <span>→ К текущей цене</span>
              <span className="rounded-[2px] bg-[var(--bg-toolbar)] px-1 text-[9px] text-[var(--text-secondary)]">R</span>
            </button>
          ) : null}
        </div>
      </div>
      {chartContextMenu}
    </div>
  );
}

function ToolButton({
  active,
  title,
  onClick,
  children,
}: {
  active: boolean;
  title: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={`flex size-[var(--control-xs)] items-center justify-center rounded-[3px] transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] ${
        active
          ? "border border-[var(--color-primary)] bg-[var(--bg-toolbar)] text-[var(--color-primary)]"
          : "text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
      }`}
    >
      {children}
    </button>
  );
}
