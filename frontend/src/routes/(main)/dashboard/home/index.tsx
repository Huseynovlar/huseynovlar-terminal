import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createFileRoute, Link } from "@tanstack/react-router";

import {
  HighImpactTimerWidget,
  HotSignalsWidget,
  OpenRiskGuardWidget,
  TotalNetWorthGuardWidget,
} from "@/components/dashboard/DashboardNewBlocks";
import {
  ActiveAlertsWidget,
  BmapChokepointsWidget,
  CommoditiesPulseWidget,
  DividendIncomeWidget,
  ExternalNetWorthWidget,
  FearGreedGaugeWidget,
  MiniConsoleWidget,
  Mt5HealthWidget,
  SecValuationRiskWidget,
  TickerKpiWidget,
} from "@/components/dashboard/DashboardRichWidgets";
import {
  DashboardEditToolbar,
  DynamicDashboardSkeleton,
  EditableWidgetFrame,
  useDashboardLayouts,
} from "@/components/dashboard/DashboardWidgetBuilder";
import {
  type FearGreedData,
  MarketMiniTreemap,
  type TreemapItem,
} from "@/components/dashboard/MarketMiniTreemap";
import { MarketSessionsTimeline } from "@/components/dashboard/MarketSessionsTimeline";
import {
  type EquityCurvePoint,
  type EquityPeriod,
  PortfolioEquityChart,
} from "@/components/dashboard/PortfolioEquityChart";
import { WidgetErrorBoundary } from "@/components/dashboard/WidgetErrorBoundary";
import { DashboardOpenApisStrip } from "@/components/institutional/DashboardOpenApisStrip";
import {
  formatCountdown,
  formatSignedUsd,
  formatUsd,
} from "@/components/m5/chart-indicators";
import { apiRequest } from "@/framework/api-client";
import { canonicalMarketSymbol } from "@/framework/open-market-ws";
import { useTerminalStore } from "@/framework/terminal-store";
import { useLiveEvents } from "@/framework/use-live-socket";
import { useMarketListStream } from "@/framework/use-market-list-stream";
import {
  type LiveNewsItem,
  stripHtmlSafe,
  useNewsStream,
} from "@/framework/use-news-stream";
import { useUtcClock } from "@/framework/use-utc-clock";

export const Route = createFileRoute("/(main)/dashboard/home/")({
  component: HomeCommandCenterPage,
});

interface AccountPulse {
  id: string;
  name: string;
  mt5_login: string;
  currency: string;
  balance_usd: number;
  equity_usd: number;
  floating_pnl_usd: number;
  terminal_connected: boolean;
  algo_trading_enabled: boolean;
  last_seen_at: string | null;
}

interface RobotPulse {
  id: string;
  account_id: string;
  name: string;
  symbol: string;
  magic_number: number;
  live_status: string;
  is_active: boolean;
  seq: number;
  updated_at_utc: string;
  regime: string;
  rsi_m5: number | null;
  er_h1: number | null;
  day_pnl: number | null;
  last_heartbeat_at: string | null;
}

interface UpcomingEvent {
  id: string;
  title: string;
  currency: string;
  impact: string;
  forecast: string;
  previous: string;
  actual: string;
  event_time: string;
}

interface HomeSummary {
  server_time_utc: string;
  period: EquityPeriod;
  ticker_symbols: string[];
  initial_ticker_quotes?: Record<string, { price?: number | null; change_pct?: number | null }>;
  kpis: {
    total_balance_usd: number;
    total_equity_usd: number;
    total_floating_pnl_usd: number;
    today_pnl_usd: number;
    week_pnl_usd: number;
    month_pnl_usd: number;
    win_rate_30d_pct: number;
    profit_factor_30d: number;
    expectancy_30d_usd: number;
    accounts_count: number;
    connected_accounts_count: number;
    open_positions_count: number;
    active_robots_count: number;
    stale_robots_count: number;
  };
  equity_curve: EquityCurvePoint[];
  accounts_pulse: AccountPulse[];
  robots_pulse: RobotPulse[];
  treemap_us: TreemapItem[];
  treemap_crypto: TreemapItem[];
  fear_greed: FearGreedData | null;
  breaking_news: LiveNewsItem[];
  upcoming_events: UpcomingEvent[];
}

const CURRENCY_FLAGS: Record<string, string> = {
  USD: "USD",
  EUR: "EUR",
  GBP: "GBP",
  JPY: "JPY",
  CHF: "CHF",
  CAD: "CAD",
  AUD: "AUD",
  NZD: "NZD",
  CNY: "CNY",
};

function formatAgeSec(isoStr: string | null | undefined, nowMs: number): {
  label: string;
  sec: number;
} {
  if (!isoStr) return { label: "—", sec: 99999 };
  const ts = Date.parse(isoStr);
  if (Number.isNaN(ts)) return { label: "—", sec: 99999 };
  const sec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (sec < 60) return { label: `${sec}s`, sec };
  if (sec < 3600) return { label: `${Math.floor(sec / 60)}m`, sec };
  if (sec < 86400) return { label: `${Math.floor(sec / 3600)}h`, sec };
  return { label: `${Math.floor(sec / 86400)}d`, sec };
}

function HomeCommandCenterPage() {
  const [period, setPeriod] = useState<EquityPeriod>("7D");
  const [summary, setSummary] = useState<HomeSummary | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [curveLoading, setCurveLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const now = useUtcClock();
  const nowMs = now.getTime();

  const livePortfolio = useTerminalStore((s) => s.livePortfolio);
  const privacyMode = useTerminalStore((s) => s.privacyMode);
  const envMode = useTerminalStore((s) => s.envMode);
  const setWsTelemetry = useTerminalStore((s) => s.setWsTelemetry);
  const layoutCtrl = useDashboardLayouts();

  const tradeRefreshTimerRef = useRef<number | null>(null);
  const summaryReqIdRef = useRef(0);

  // Single REST load on mount / period / env switch — ZERO periodic setInterval REST polling!
  const fetchSummary = useCallback(async (targetPeriod: EquityPeriod, targetEnv: string, silent: boolean) => {
    const reqId = ++summaryReqIdRef.current;
    if (!silent) {
      setCurveLoading(true);
    }
    try {
      const data = await apiRequest<HomeSummary>(
        `/analytics/home-summary?period=${encodeURIComponent(targetPeriod)}&env=${encodeURIComponent(targetEnv)}`,
      );
      if (reqId !== summaryReqIdRef.current) return;
      setSummary(data);
      setErrorMsg(null);
    } catch (err) {
      if (reqId !== summaryReqIdRef.current) return;
      if (!silent) {
        setErrorMsg(err instanceof Error ? err.message : "Ошибка загрузки панели");
      }
    } finally {
      if (reqId === summaryReqIdRef.current) {
        setInitialLoading(false);
        setCurveLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void fetchSummary(period, envMode, summary !== null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [period, envMode]);

  useEffect(() => {
    return () => {
      if (tradeRefreshTimerRef.current !== null) {
        window.clearTimeout(tradeRefreshTimerRef.current);
      }
    };
  }, []);

  // Dedicated /ws/market subscription for Live Ticker Strip + custom ticker_kpi / commodities_pulse widgets
  const tickerSymbols = useMemo(() => {
    const base = summary?.ticker_symbols?.length
      ? [...summary.ticker_symbols]
      : ["BTCUSD", "XAUUSD", "USTEC", "EURUSD", "DXY", "US10Y"];
    for (const w of layoutCtrl.widgets) {
      if (w.config.symbol) {
        base.push(canonicalMarketSymbol(w.config.symbol));
      }
      if (w.widget_type === "commodities_pulse") {
        base.push("USOIL", "UKOIL", "NG", "XAUUSD", "XAGUSD");
      }
    }
    return Array.from(new Set(base.filter(Boolean)));
  }, [summary?.ticker_symbols, layoutCtrl.widgets]);
  const liveQuotes = useMarketListStream(tickerSymbols);
  const marketActiveCount = Object.keys(liveQuotes).length;

  // Dedicated /ws/news subscription (auto-unsubscribes on unmount)
  const handleLiveNews = useCallback((item: LiveNewsItem) => {
    setSummary((prev) => {
      if (!prev) return prev;
      if (prev.breaking_news.some((n) => n.id === item.id || n.title === item.title)) {
        return prev;
      }
      return {
        ...prev,
        breaking_news: [item, ...prev.breaking_news].slice(0, 12),
      };
    });
  }, []);
  const { connected: newsWsConnected } = useNewsStream(handleLiveNews);

  // Real-time /ws/account updates — patch in-memory state silently (zero flicker, zero polling)
  useLiveEvents(
    ["account_update", "position_tick", "robot_state", "robot_telemetry", "trade_event", "snapshot"],
    useCallback(
      (evt) => {
        const d = (evt.data ?? {}) as Record<string, unknown>;

        if (evt.type === "position_tick" && d.account_id && Array.isArray(d.positions)) {
          const accId = String(d.account_id);
          const posList = d.positions as Array<{ profit_usd?: number }>;
          if (posList.length > 0) {
            const totalFl = Number(
              posList.reduce((sum, p) => sum + (Number.isFinite(Number(p.profit_usd)) ? Number(p.profit_usd) : 0), 0).toFixed(2),
            );
            setSummary((prev) => {
              if (!prev) return prev;
              const nextAccounts = prev.accounts_pulse.map((a) => {
                if (a.id !== accId) return a;
                const nextEq = Number((a.balance_usd + totalFl).toFixed(2));
                if (a.floating_pnl_usd === totalFl && a.equity_usd === nextEq) return a;
                return { ...a, floating_pnl_usd: totalFl, equity_usd: nextEq };
              });
              return { ...prev, accounts_pulse: nextAccounts };
            });
          }
          return;
        }

        if (evt.type === "account_update" && d.account_id) {
          const accId = String(d.account_id);
          const nextConnected = typeof d.terminal_connected === "boolean" ? d.terminal_connected : undefined;
          const incomingBal = typeof d.balance_usd === "number" ? d.balance_usd : undefined;
          const incomingEq = typeof d.equity_usd === "number" ? d.equity_usd : undefined;
          setSummary((prev) => {
            if (!prev) return prev;
            const nextAccounts = prev.accounts_pulse.map((a) => {
              if (a.id !== accId) return a;
              const online = nextConnected ?? a.terminal_connected;
              const keepPrevBal = !online || (incomingBal === 0 && a.balance_usd > 0);
              return {
                ...a,
                balance_usd: !keepPrevBal && incomingBal !== undefined ? incomingBal : a.balance_usd,
                equity_usd: !keepPrevBal && incomingEq !== undefined ? incomingEq : a.equity_usd,
                floating_pnl_usd:
                  d.floating_pnl_usd != null ? Number(d.floating_pnl_usd) : a.floating_pnl_usd,
                terminal_connected: online,
                last_seen_at: new Date().toISOString(),
              };
            });
            return { ...prev, accounts_pulse: nextAccounts };
          });
        }

        if (evt.type === "robot_state" || evt.type === "robot_telemetry") {
          const robotId = String(d.robot_id ?? d.id ?? "");
          if (robotId) {
            setSummary((prev) => {
              if (!prev) return prev;
              const nowIso = new Date().toISOString();
              const nextRobots = prev.robots_pulse.map((r) =>
                r.id === robotId
                  ? {
                      ...r,
                      live_status: d.live_status ? String(d.live_status) : r.live_status,
                      seq: d.seq != null ? Number(d.seq) : r.seq,
                      updated_at_utc: d.updated_at_utc
                        ? String(d.updated_at_utc)
                        : nowIso,
                      last_heartbeat_at: nowIso,
                      regime: d.regime ? String(d.regime) : r.regime,
                    }
                  : r,
              );
              return { ...prev, robots_pulse: nextRobots };
            });
          }
        }

        // Only refresh closed-deal stats silently when an actual deal closes
        if (evt.type === "trade_event") {
          if (tradeRefreshTimerRef.current !== null) {
            window.clearTimeout(tradeRefreshTimerRef.current);
          }
          tradeRefreshTimerRef.current = window.setTimeout(() => {
            void fetchSummary(period, envMode, true);
          }, 2000);
        }
      },
      [fetchSummary, period, envMode],
    ),
  );

  // Merge live WS portfolio metrics (all computed in USD on backend) without overriding closed-deal stats
  const kpis = useMemo(() => {
    const base = summary?.kpis;
    if (!base) return null;
    const totalBalance =
      livePortfolio && livePortfolio.accounts_count > 0
        ? livePortfolio.total_balance_usd
        : base.total_balance_usd;
    const totalEquity =
      livePortfolio && livePortfolio.accounts_count > 0
        ? livePortfolio.total_equity_usd
        : base.total_equity_usd;
    const totalFloating =
      livePortfolio && livePortfolio.accounts_count > 0
        ? livePortfolio.total_floating_pnl_usd
        : base.total_floating_pnl_usd;
    const openPositions =
      livePortfolio && livePortfolio.accounts_count > 0
        ? livePortfolio.open_positions_count
        : base.open_positions_count;

    return {
      ...base,
      total_balance_usd: totalBalance,
      total_equity_usd: totalEquity,
      total_floating_pnl_usd: totalFloating,
      open_positions_count: openPositions,
    };
  }, [summary?.kpis, livePortfolio]);

  // Live-patched equity curve tail point from WS equity
  const equityCurve = useMemo(() => {
    const pts = summary?.equity_curve ?? [];
    if (!pts.length || !kpis) return pts;
    const last = pts[pts.length - 1];
    if (Math.abs(last.equity_usd - kpis.total_equity_usd) < 0.005) return pts;
    const updatedLast: EquityCurvePoint = {
      ...last,
      equity_usd: kpis.total_equity_usd,
    };
    return [...pts.slice(0, -1), updatedLast];
  }, [summary?.equity_curve, kpis]);

  // Group robots by account_id for the Accounts & Robots Pulse panel
  const robotsByAccount = useMemo(() => {
    const map = new Map<string, RobotPulse[]>();
    for (const r of summary?.robots_pulse ?? []) {
      const list = map.get(r.account_id) ?? [];
      list.push(r);
      map.set(r.account_id, list);
    }
    return map;
  }, [summary?.robots_pulse]);

  // Compute live stale robots count based on current UTC clock (>15s without heartbeat)
  const liveStaleRobotsCount = useMemo(() => {
    let count = 0;
    for (const r of summary?.robots_pulse ?? []) {
      if (!r.is_active) continue;
      const age = formatAgeSec(r.last_heartbeat_at ?? r.updated_at_utc, nowMs);
      if (age.sec > 60 || r.live_status.toUpperCase() === "OFFLINE") {
        count += 1;
      }
    }
    return count;
  }, [summary?.robots_pulse, nowMs]);

  const bridgeConnectedCount = useMemo(
    () => (summary?.accounts_pulse ?? []).filter((a) => a.terminal_connected).length,
    [summary?.accounts_pulse],
  );
  const bridgeTotalCount = summary?.accounts_pulse.length ?? 0;

  // Publish live WS telemetry channel status to the global header "В реальном времени" mini-menu
  useEffect(() => {
    setWsTelemetry({
      marketSubscribed: true,
      marketActiveCount,
      newsConnected: newsWsConnected,
      bridgeOnline: bridgeConnectedCount,
      bridgeTotal: bridgeTotalCount,
    });
  }, [setWsTelemetry, marketActiveCount, newsWsConnected, bridgeConnectedCount, bridgeTotalCount]);

  useEffect(() => {
    return () => {
      setWsTelemetry({
        marketSubscribed: false,
        marketActiveCount: 0,
        newsConnected: false,
      });
    };
  }, [setWsTelemetry]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-[var(--panel-gap)] bg-[var(--bg-workspace)] font-sans text-[var(--text-primary)]">
      {errorMsg && (
        <div className="rounded-[var(--radius-panel)] border border-[var(--color-loss)]/40 bg-[var(--color-loss-bg)] px-3 py-1.5 text-[12px] text-[var(--color-loss)]">
          {errorMsg}
        </div>
      )}

      {/* 1. DASHBOARD WIDGET BUILDER TOOLBAR (View/Edit Mode + Presets + Cmd+Z Undo) */}
      <DashboardEditToolbar
        editMode={layoutCtrl.editMode}
        presets={layoutCtrl.presets}
        activePresetId={layoutCtrl.activePresetId}
        activeWidgets={layoutCtrl.widgets}
        undoItem={layoutCtrl.undoItem}
        onEnterEdit={layoutCtrl.enterEditMode}
        onCancel={layoutCtrl.cancelEditMode}
        onSave={() => void layoutCtrl.saveEditMode()}
        onReset={() => void layoutCtrl.resetDefault()}
        onActivatePreset={(id) => void layoutCtrl.activatePreset(id)}
        onCreatePreset={layoutCtrl.createPreset}
        onAddWidget={layoutCtrl.addWidget}
        onRestoreUndo={layoutCtrl.restoreUndo}
      />

      {initialLoading && !summary ? (
        <DynamicDashboardSkeleton />
      ) : (
        <section className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-12">
          {layoutCtrl.widgets.map((w, idx, arr) => {
            const isTallEquityPair =
              w.widget_type === "equity_curve" &&
              w.w === 8 &&
              arr.some((other) => other.widget_type === "sessions_timeline" && other.w === 4) &&
              arr.some((other) => other.widget_type === "accounts_pulse" && other.w === 4);

            const spanClass =
              w.w >= 12
                ? "md:col-span-2 xl:col-span-12"
                : w.w >= 9
                  ? "md:col-span-2 xl:col-span-9"
                  : w.w >= 8
                    ? `md:col-span-2 xl:col-span-8${isTallEquityPair ? " xl:row-span-2" : ""}`
                    : w.w >= 7
                      ? "md:col-span-2 xl:col-span-7"
                      : w.w >= 6
                        ? "md:col-span-2 xl:col-span-6"
                        : w.w >= 5
                          ? "md:col-span-2 xl:col-span-5"
                          : w.w >= 4
                            ? "xl:col-span-4"
                            : "xl:col-span-3";

            const renderBody = () => {
              switch (w.widget_type) {
                case "open_apis_strip":
                  return <DashboardOpenApisStrip />;

                case "kpi_strip":
                  return kpis ? (
                    <div className="grid shrink-0 grid-cols-2 gap-px overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--border-subtle)] sm:grid-cols-3 lg:grid-cols-6">
                      {/* 1. Баланс портфеля */}
                      <div className="flex h-[56px] flex-col justify-center bg-[var(--bg-surface)] px-3">
                        <span className="text-[10px] font-medium uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                          Баланс портфеля
                        </span>
                        <div className="flex items-baseline justify-between gap-2 tabular-nums">
                          <span className="font-mono text-[16px] font-semibold leading-tight text-[var(--text-primary)]">
                            {privacyMode ? "••••••" : formatUsd(kpis.total_balance_usd)}
                          </span>
                          <span className="truncate text-[10px] text-[var(--text-secondary)]">
                            {kpis.connected_accounts_count}/{kpis.accounts_count} счетов
                          </span>
                        </div>
                      </div>

                      {/* 2. Эквити (Live) */}
                      <div className="flex h-[56px] flex-col justify-center bg-[var(--bg-surface)] px-3">
                        <span className="text-[10px] font-medium uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                          Эквити (Live)
                        </span>
                        <div className="flex items-baseline justify-between gap-2 tabular-nums">
                          <span className="font-mono text-[16px] font-semibold leading-tight text-[var(--text-primary)]">
                            {privacyMode ? "••••••" : formatUsd(kpis.total_equity_usd)}
                          </span>
                          <span className="truncate text-[10px] text-[var(--text-secondary)]">
                            {kpis.open_positions_count} откр. поз.
                          </span>
                        </div>
                      </div>

                      {/* 3. Плавающий PnL */}
                      <div className="flex h-[56px] flex-col justify-center bg-[var(--bg-surface)] px-3">
                        <span className="text-[10px] font-medium uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                          Плавающий PnL
                        </span>
                        <div className="flex items-baseline justify-between gap-2 tabular-nums">
                          <span
                            className="font-mono text-[16px] font-semibold leading-tight"
                            style={{
                              color:
                                kpis.total_floating_pnl_usd > 0
                                  ? "var(--color-profit)"
                                  : kpis.total_floating_pnl_usd < 0
                                    ? "var(--color-loss)"
                                    : "var(--text-primary)",
                            }}
                          >
                            {privacyMode ? "••••" : formatSignedUsd(kpis.total_floating_pnl_usd)}
                          </span>
                        </div>
                      </div>

                      {/* 4. PnL сегодня / 7 дней */}
                      <div className="flex h-[56px] flex-col justify-center bg-[var(--bg-surface)] px-3">
                        <span className="text-[10px] font-medium uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                          PnL сегодня / 7Д
                        </span>
                        <div className="flex items-baseline justify-between gap-2 tabular-nums">
                          <span
                            className="font-mono text-[16px] font-semibold leading-tight"
                            style={{
                              color:
                                kpis.today_pnl_usd > 0
                                  ? "var(--color-profit)"
                                  : kpis.today_pnl_usd < 0
                                    ? "var(--color-loss)"
                                    : "var(--text-primary)",
                            }}
                          >
                            {privacyMode ? "••••" : formatSignedUsd(kpis.today_pnl_usd)}
                          </span>
                          <span className="truncate font-mono text-[10px] text-[var(--text-secondary)]">
                            7Д:{" "}
                            <span
                              style={{
                                color: kpis.week_pnl_usd >= 0 ? "var(--color-profit)" : "var(--color-loss)",
                              }}
                            >
                              {privacyMode ? "••" : formatSignedUsd(kpis.week_pnl_usd)}
                            </span>
                          </span>
                        </div>
                      </div>

                      {/* 5. Винрейт / PF (30д) */}
                      <div className="flex h-[56px] flex-col justify-center bg-[var(--bg-surface)] px-3">
                        <span className="text-[10px] font-medium uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                          Винрейт / PF (30д)
                        </span>
                        <div className="flex items-baseline justify-between gap-2 tabular-nums">
                          <span className="font-mono text-[16px] font-semibold leading-tight text-[var(--text-primary)]">
                            {kpis.win_rate_30d_pct.toFixed(1)}%
                          </span>
                          <span className="truncate font-mono text-[10px] text-[var(--text-secondary)]">
                            PF {kpis.profit_factor_30d.toFixed(2)} · Exp{" "}
                            {privacyMode ? "••" : formatSignedUsd(kpis.expectancy_30d_usd)}
                          </span>
                        </div>
                      </div>

                      {/* 6. Торговые роботы */}
                      <div className="flex h-[56px] flex-col justify-center bg-[var(--bg-surface)] px-3">
                        <div className="flex items-center justify-between">
                          <span className="text-[10px] font-medium uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                            Торговые роботы
                          </span>
                          <Link
                            to="/dashboard/robots"
                            className="text-[10px] font-medium text-[var(--color-primary)] hover:underline"
                          >
                            Роботы →
                          </Link>
                        </div>
                        <div className="flex items-baseline justify-between gap-2 tabular-nums">
                          <span className="font-mono text-[16px] font-semibold leading-tight text-[var(--text-primary)]">
                            {kpis.active_robots_count}{" "}
                            <span className="font-sans text-[11px] font-normal text-[var(--text-secondary)]">акт.</span>
                          </span>
                          {liveStaleRobotsCount > 0 ? (
                            <span className="rounded-[3px] border border-[var(--color-loss)]/40 bg-[var(--color-loss)]/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase text-[var(--color-loss)]">
                              Задержка {liveStaleRobotsCount}
                            </span>
                          ) : (
                            <span className="text-[10px] font-medium text-[var(--color-profit)]">● OK</span>
                          )}
                        </div>
                      </div>
                    </div>
                  ) : null;

                case "equity_curve":
                  return (
                    <PortfolioEquityChart
                      points={equityCurve}
                      period={period}
                      onPeriodChange={setPeriod}
                      loading={curveLoading}
                    />
                  );

                case "sessions_timeline":
                  return <MarketSessionsTimeline now={now} />;

                case "macro_events": {
                  const dedupedEvents = (() => {
                    const seen = new Set<string>();
                    const out: UpcomingEvent[] = [];
                    for (const ev of summary?.upcoming_events ?? []) {
                      const normTitle = stripHtmlSafe(ev.title).trim().toLowerCase().replace(/\s+/g, " ");
                      const normCur = (ev.currency || "").toUpperCase();
                      const dayKey = ev.event_time ? ev.event_time.slice(0, 13) : "";
                      const key = `${normCur}|${normTitle}|${dayKey}`;
                      if (seen.has(key)) continue;
                      seen.add(key);
                      out.push(ev);
                    }
                    return out;
                  })();
                  return (
                    <div className="flex h-full flex-col rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-1.5">
                        <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                          {w.config.customTitle || "Макро-события (Топ-3)"}
                        </span>
                        <Link
                          to="/calendars"
                          className="text-[11px] font-medium text-[var(--color-primary)] hover:underline"
                        >
                          Календарь →
                        </Link>
                      </div>

                      <div className="flex flex-1 flex-col divide-y divide-[var(--border-subtle)]">
                        {dedupedEvents.length > 0 ? (
                          dedupedEvents.slice(0, 3).map((ev) => {
                            const isHigh = ev.impact.toLowerCase().includes("high");
                            const flag = CURRENCY_FLAGS[ev.currency.toUpperCase()] ?? "GLB";
                            const evTs = Date.parse(ev.event_time);
                            const evTimeLabel = Number.isNaN(evTs)
                              ? "—"
                              : new Date(evTs).toLocaleTimeString("ru-RU", {
                                  hour: "2-digit",
                                  minute: "2-digit",
                                  timeZone: "UTC",
                                }) + " UTC";
                            const sourceLabel = (ev as UpcomingEvent & { source?: string }).source || "Макрокалендарь";
                            return (
                              <div
                                key={ev.id}
                                className="flex items-center justify-between gap-2 px-3 py-2 text-[11px]"
                              >
                                <div className="flex min-w-0 items-center gap-2">
                                  <span
                                    className="h-7 w-[3px] shrink-0 rounded-[1px]"
                                    style={{
                                      backgroundColor: isHigh ? "var(--color-loss)" : "var(--color-warning)",
                                    }}
                                  />
                                  <div className="min-w-0">
                                    <div className="flex items-center gap-1.5">
                                      <span className="rounded-[2px] bg-[var(--bg-toolbar)] px-1 font-mono text-[9.5px] font-semibold uppercase text-[var(--text-secondary)]">
                                        {flag}
                                      </span>
                                      <span className="truncate font-medium text-[var(--text-primary)]">
                                        {stripHtmlSafe(ev.title)}
                                      </span>
                                    </div>
                                    <div className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[10px] tabular-nums text-[var(--text-secondary)]">
                                      <span>{evTimeLabel}</span>
                                      <span className="font-sans text-[10px]">{sourceLabel}</span>
                                      <span>F: {ev.forecast || "—"}</span>
                                      <span>P: {ev.previous || "—"}</span>
                                      {ev.actual && (
                                        <span className="font-semibold text-[var(--text-primary)]">
                                          A: {ev.actual}
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                </div>

                                <div className="shrink-0 text-right font-mono tabular-nums">
                                  <div className="rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--color-warning)]">
                                    T-{formatCountdown(ev.event_time, now)}
                                  </div>
                                </div>
                              </div>
                            );
                          })
                        ) : (
                          <div className="flex flex-1 items-center justify-center px-3 py-4 text-[11px] text-[var(--text-secondary)]">
                            Нет ближайших макро-событий
                          </div>
                        )}
                      </div>
                    </div>
                  );
                }

                case "accounts_pulse":
                  return (
                    <div className="flex h-full flex-col rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
                        <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                          {w.config.customTitle || "Пульс счетов MT5 и Роботов"}
                        </span>
                        <Link
                          to="/dashboard/accounts"
                          className="text-[11px] font-medium text-[var(--color-primary)] hover:underline"
                        >
                          Счета →
                        </Link>
                      </div>

                      <div className="max-h-[300px] flex-1 divide-y divide-[var(--border-subtle)] overflow-y-auto">
                        {(summary?.accounts_pulse ?? []).length > 0 ? (
                          (summary?.accounts_pulse ?? []).map((acc) => {
                            const accRobots = robotsByAccount.get(acc.id) ?? [];
                            const isCent = acc.currency.toUpperCase() === "USC";
                            const accAge = formatAgeSec(acc.last_seen_at, nowMs);

                            return (
                              <div key={acc.id} className="px-3 py-2">
                                <div className="flex items-center justify-between gap-2">
                                  <div className="flex min-w-0 items-center gap-1.5">
                                    <span
                                      className="h-2 w-2 shrink-0 rounded-full"
                                      style={{
                                        backgroundColor: acc.terminal_connected
                                          ? "var(--color-profit)"
                                          : "var(--text-secondary)",
                                      }}
                                    />
                                    <span className="truncate text-[12px] font-semibold text-[var(--text-primary)]">
                                      {acc.name}
                                    </span>
                                    {isCent && (
                                      <span className="shrink-0 rounded-[3px] border border-[var(--color-primary)]/40 bg-[var(--color-primary)]/10 px-1 py-0.2 text-[9px] font-semibold text-[var(--color-primary)]">
                                        USC → USD
                                      </span>
                                    )}
                                  </div>

                                  <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] tabular-nums">
                                    <span className="font-semibold text-[var(--text-primary)]">
                                      {privacyMode ? "••••" : formatUsd(acc.balance_usd)}
                                    </span>
                                    <span
                                      className="font-medium"
                                      style={{
                                        color:
                                          acc.floating_pnl_usd > 0
                                            ? "var(--color-profit)"
                                            : acc.floating_pnl_usd < 0
                                              ? "var(--color-loss)"
                                              : "var(--text-secondary)",
                                      }}
                                    >
                                      {privacyMode ? "••" : formatSignedUsd(acc.floating_pnl_usd)}
                                    </span>
                                  </div>
                                </div>

                                <div className="mt-0.5 flex items-center justify-between font-mono text-[10px] tabular-nums text-[var(--text-secondary)]">
                                  <span>MT5 #{acc.mt5_login}</span>
                                  <span>
                                    Eq {privacyMode ? "••••" : formatUsd(acc.equity_usd)} · {accAge.label}
                                  </span>
                                </div>

                                {accRobots.length > 0 && (
                                  <div className="mt-1.5 space-y-1 border-l-2 border-[var(--border-subtle)] pl-2">
                                    {accRobots.map((r) => {
                                      const age = formatAgeSec(
                                        r.last_heartbeat_at ?? r.updated_at_utc,
                                        nowMs,
                                      );
                                      const isStale =
                                        age.sec > 60 ||
                                        r.live_status.toUpperCase() === "OFFLINE";

                                      return (
                                        <div
                                          key={r.id}
                                          className="flex items-center justify-between gap-2 text-[11px]"
                                        >
                                          <div className="flex min-w-0 items-center gap-1.5">
                                            <span className="truncate font-medium text-[var(--text-secondary)]">
                                              {r.name}
                                            </span>
                                            <span className="rounded-[2px] bg-[var(--bg-workspace)] px-1 font-mono text-[10px] text-[var(--text-secondary)]">
                                              {r.symbol}
                                            </span>
                                          </div>

                                          <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] tabular-nums">
                                            {isStale ? (
                                              <span className="rounded-[3px] border border-[var(--color-loss)]/40 bg-[var(--color-loss)]/15 px-1.5 py-0.5 font-semibold text-[var(--color-loss)]">
                                                Офлайн · {age.label}
                                              </span>
                                            ) : (
                                              <span className="rounded-[3px] border border-[var(--color-profit)]/30 bg-[var(--color-profit)]/10 px-1.5 py-0.5 font-medium text-[var(--color-profit)]">
                                                {r.live_status === "RUNNING" ? "Работает" : "Остановлен"} · {age.label}
                                              </span>
                                            )}
                                          </div>
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            );
                          })
                        ) : (
                          <div className="flex h-full items-center justify-center px-3 py-8 text-[11px] text-[var(--text-secondary)]">
                            Нет подключённых MT5 счетов
                          </div>
                        )}
                      </div>
                    </div>
                  );

                case "market_treemap":
                  return (
                    <MarketMiniTreemap
                      usItems={summary?.treemap_us ?? []}
                      cryptoItems={summary?.treemap_crypto ?? []}
                      fearGreed={summary?.fear_greed ?? null}
                    />
                  );

                case "breaking_news":
                  return (
                    <div className="flex h-full flex-col rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
                        <div className="flex items-center gap-2">
                          <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                            {w.config.customTitle || "Срочные новости"}
                          </span>
                          <span
                            className="size-1.5 rounded-full"
                            title={newsWsConnected ? "Поток новостей активен" : "Подключение к потоку новостей"}
                            style={{
                              backgroundColor: newsWsConnected ? "var(--color-profit)" : "var(--text-secondary)",
                            }}
                          />
                        </div>
                        <Link
                          to="/dashboard/news"
                          className="text-[11px] font-medium text-[var(--color-primary)] hover:underline"
                        >
                          Лента новостей →
                        </Link>
                      </div>

                      <div className="max-h-[300px] flex-1 divide-y divide-[var(--border-subtle)] overflow-y-auto">
                        {(summary?.breaking_news ?? []).length > 0 ? (
                          (summary?.breaking_news ?? []).slice(0, 10).map((n) => {
                            const sent = (n.sentiment || "").toUpperCase();
                            const isBull = sent === "BULLISH" || sent === "BULL";
                            const isBear = sent === "BEARISH" || sent === "BEAR";
                            const isHigh = n.is_breaking || n.impact_score >= 7;
                            const age = formatAgeSec(n.published_at, nowMs);

                            return (
                              <div
                                key={n.id}
                                className="px-3 py-2 transition-colors hover:bg-[var(--bg-toolbar)]/40"
                              >
                                <div className="flex items-center justify-between gap-2 text-[10px]">
                                  <div className="flex items-center gap-1.5">
                                    {isHigh && (
                                      <span className="rounded-[2px] border border-[var(--color-loss)]/40 bg-[var(--color-loss)]/15 px-1 py-0.2 font-semibold uppercase text-[var(--color-loss)]">
                                        Важно
                                      </span>
                                    )}
                                    {isBull && (
                                      <span className="rounded-[2px] border border-[var(--color-profit)]/40 bg-[var(--color-profit)]/15 px-1 py-0.2 font-semibold uppercase text-[var(--color-profit)]">
                                        Бычий
                                      </span>
                                    )}
                                    {isBear && (
                                      <span className="rounded-[2px] border border-[var(--color-loss)]/40 bg-[var(--color-loss)]/15 px-1 py-0.2 font-semibold uppercase text-[var(--color-loss)]">
                                        Медвежий
                                      </span>
                                    )}
                                    <span className="truncate font-medium text-[var(--text-secondary)]">
                                      {n.source}
                                    </span>
                                  </div>
                                  <span className="shrink-0 font-mono tabular-nums text-[var(--text-secondary)]">
                                    {age.label} назад
                                  </span>
                                </div>
                                <p className="mt-1 line-clamp-2 text-[11px] leading-snug text-[var(--text-primary)]">
                                  {stripHtmlSafe(n.title)}
                                </p>
                              </div>
                            );
                          })
                        ) : (
                          <div className="flex h-full items-center justify-center px-3 py-8 text-[11px] text-[var(--text-secondary)]">
                            Ожидание новостей...
                          </div>
                        )}
                      </div>
                    </div>
                  );

                case "net_worth_dd":
                  return (
                    <TotalNetWorthGuardWidget
                      mt5EquityUsd={kpis?.total_equity_usd ?? 0}
                      todayPnlUsd={kpis?.today_pnl_usd ?? 0}
                      privacyMode={privacyMode}
                    />
                  );

                case "open_risk_guard":
                  return (
                    <OpenRiskGuardWidget
                      openPositionsCount={kpis?.open_positions_count ?? 0}
                      floatingPnlUsd={kpis?.total_floating_pnl_usd ?? 0}
                      totalEquityUsd={kpis?.total_equity_usd ?? 0}
                      privacyMode={privacyMode}
                    />
                  );

                case "high_impact_timer":
                  return <HighImpactTimerWidget events={summary?.upcoming_events ?? []} nowMs={nowMs} />;

                case "hot_signals":
                  return <HotSignalsWidget quotes={liveQuotes} />;

                case "ticker_kpi": {
                  const sym = canonicalMarketSymbol(w.config.symbol || "XAUUSD");
                  return (
                    <TickerKpiWidget
                      symbol={sym}
                      customTitle={w.config.customTitle}
                      quote={liveQuotes[sym]}
                      fallbackPrice={summary?.initial_ticker_quotes?.[sym]?.price ?? undefined}
                      fallbackPct={summary?.initial_ticker_quotes?.[sym]?.change_pct ?? undefined}
                    />
                  );
                }

                case "mini_console":
                  return <MiniConsoleWidget customTitle={w.config.customTitle} />;

                case "sec_valuation_risk":
                  return <SecValuationRiskWidget customTitle={w.config.customTitle} symbol={w.config.symbol || "NVDA"} />;

                case "commodities_pulse":
                  return <CommoditiesPulseWidget customTitle={w.config.customTitle} quotes={liveQuotes} />;

                case "dividend_income":
                  return <DividendIncomeWidget customTitle={w.config.customTitle} />;

                case "fear_greed_gauge":
                  return <FearGreedGaugeWidget customTitle={w.config.customTitle} />;

                case "bmap_chokepoints":
                  return <BmapChokepointsWidget customTitle={w.config.customTitle} />;

                case "external_net_worth":
                  return <ExternalNetWorthWidget customTitle={w.config.customTitle} />;

                case "active_alerts":
                  return <ActiveAlertsWidget customTitle={w.config.customTitle} />;

                case "mt5_health":
                  return <Mt5HealthWidget customTitle={w.config.customTitle} />;

                case "robots_pulse":
                  return (
                    <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                      <div className="mb-2 flex items-center justify-between text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                        <span>{w.config.customTitle || "Роботы MT5"}</span>
                        <Link to="/robots" className="text-[10px] text-[var(--color-primary)] hover:underline">
                          Все роботы →
                        </Link>
                      </div>
                      <div className="font-mono text-[12px] tabular-nums text-[var(--text-primary)]">
                        Активных: {kpis?.active_robots_count ?? 0} · Задержка: {liveStaleRobotsCount}
                      </div>
                    </div>
                  );

                default:
                  return (
                    <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-xs text-[var(--text-secondary)]">
                      Виджет: {w.config.customTitle || w.widget_type}
                    </div>
                  );
              }
            };

            return (
              <div key={w.instance_id} className={spanClass}>
                <EditableWidgetFrame
                  widget={w}
                  editMode={layoutCtrl.editMode}
                  isFirst={idx === 0}
                  isLast={idx === arr.length - 1}
                  onMove={(delta) => layoutCtrl.moveWidget(w.instance_id, delta)}
                  onResizeW={(nw) => layoutCtrl.resizeWidgetWidth(w.instance_id, nw)}
                  onUpdateConfig={(cfg) => layoutCtrl.updateWidgetConfig(w.instance_id, cfg)}
                  onRemove={() => layoutCtrl.removeWidget(w.instance_id)}
                >
                  <WidgetErrorBoundary
                    widgetTitle={w.config.customTitle || w.widget_type}
                    onRemove={layoutCtrl.editMode ? () => layoutCtrl.removeWidget(w.instance_id) : undefined}
                  >
                    {renderBody()}
                  </WidgetErrorBoundary>
                </EditableWidgetFrame>
              </div>
            );
          })}
        </section>
      )}
    </div>
  );
}
