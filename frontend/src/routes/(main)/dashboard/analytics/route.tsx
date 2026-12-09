import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Bot, Download, FileSpreadsheet, X } from "lucide-react";

import {
  type AnalyticsDrawdownPt,
  type AnalyticsEquityPt,
  BrokerRobotAttributionChart,
  type DailyPnlPt,
  HourlyWeekdayCharts,
  type HourlyPnlPt,
  PnlCalendarHeatmap,
  RMultipleAndRollingCharts,
  type RMultipleDist,
  type RollingSharpeWinratePt,
  SyncedEquityDrawdownCharts,
  type WeekdayPnlPt,
} from "@/components/analytics/AnalyticsCharts";
import { ExecutionQualityPanel } from "@/components/analytics/ExecutionQualityPanel";
import { StopOutStressPanel } from "@/components/analytics/StopOutStressPanel";
import { PortfolioAznAttributionPanel } from "@/components/research/PortfolioAznAttributionPanel";
import {
  AssetIcon,
  ChartSkeleton,
  DataTable,
  DropSelect,
  EnvModeSwitcher,
  KpiGridSkeleton,
  SplitViewInspector,
  TableSkeleton,
  TerminalSkeleton,
} from "@/components/core";
import { type RoundTripTrade } from "@/components/terminal/TradeExecutionInspector";
import { AsyncButton } from "@/components/ui/async-button";
import { notify } from "@/components/ui/toast";
import { apiDownload, apiRequest } from "@/framework/api-client";
import { canonicalMarketSymbol } from "@/framework/open-market-ws";
import { TerminalPageShell } from "@/framework/templates/TerminalPageShell";
import { type EnvMode, useTerminalStore } from "@/framework/terminal-store";
import { useLiveEvents } from "@/framework/use-live-socket";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";
import { formatAccountLabel } from "@/lib/account-label";
import { formatSignedUsd, formatUsd } from "@/lib/format-currency";

export const Route = createFileRoute("/(main)/dashboard/analytics")({
  component: AnalyticsLabPage,
});

interface TradeStats {
  total_trades: number;
  win_rate_pct: number;
  profit_factor: number;
  net_pnl_usd: number;
  expectancy_usd: number;
  avg_win_usd: number;
  avg_loss_usd: number;
  max_drawdown_pct: number;
  max_drawdown_usd: number;
  max_consecutive_wins: number;
  max_consecutive_losses: number;
  recovery_factor: number;
  sharpe_ratio: number;
  sortino_ratio?: number;
  calmar_ratio?: number;
  daily_var_95_usd?: number;
  twr_pct?: number;
  profit_share_pct?: number;
}

interface AnalyticsOverview {
  portfolio: {
    total_balance_usd: number;
    total_equity_usd: number;
    total_floating_pnl_usd: number;
    accounts_count: number;
  };
  metrics: TradeStats;
  equity_curve: AnalyticsEquityPt[];
  drawdown_curve: AnalyticsDrawdownPt[];
  daily_pnl: DailyPnlPt[];
  hourly_pnl: HourlyPnlPt[];
  weekday_pnl?: WeekdayPnlPt[];
  by_symbol: Array<{ symbol: string } & TradeStats>;
  by_broker?: Array<{ broker_id: string; broker_name: string } & TradeStats>;
  by_robot: Array<{ robot_name: string; magic_number: number } & TradeStats>;
  r_multiple_dist?: RMultipleDist;
  rolling_sharpe_winrate?: RollingSharpeWinratePt[];
}

interface AiReviewResponse {
  provider: string;
  generated_at_utc: string;
  review: string;
}

const PERIOD_TO_DAYS: Record<string, string> = {
  "7D": "7",
  "30D": "30",
  "90D": "90",
  "1Y": "365",
  ALL: "3650",
};

function readParam(key: string, fallback = ""): string {
  if (typeof window === "undefined") return fallback;
  return new URLSearchParams(window.location.search).get(key) ?? fallback;
}

function setUrlParam(key: string, val: string) {
  if (typeof window === "undefined") return;
  const u = new URL(window.location.href);
  if (val) u.searchParams.set(key, val);
  else u.searchParams.delete(key);
  window.history.replaceState(null, "", u.toString());
}

function renderAiReviewBlocks(text: string) {
  const lines = text.split("\n");
  return (
    <div className="space-y-1.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
      {lines.map((raw, idx) => {
        const line = raw.trim();
        if (!line) return null;
        if (line.startsWith("### ") || line.startsWith("## ")) {
          return (
            <h4
              key={idx}
              className="pt-2 text-[11px] font-semibold uppercase tracking-[0.05em] text-[var(--text-primary)] first:pt-0"
            >
              {line.replace(/^#{2,3}\s+/, "")}
            </h4>
          );
        }
        if (line.startsWith("- ") || line.startsWith("• ")) {
          return (
            <div key={idx} className="flex items-start gap-2 pl-1">
              <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-[var(--color-primary)]" />
              <span>{line.replace(/^[-•]\s+/, "")}</span>
            </div>
          );
        }
        return <p key={idx}>{line}</p>;
      })}
    </div>
  );
}

function AnalyticsLabPage() {
  const navigate = useNavigate();
  const privacyMode = useTerminalStore((s) => s.privacyMode);
  const storeEnv = useTerminalStore((s) => s.envMode);

  const [activeTab, setActiveTab] = useState<"overview" | "execution" | "stop_out" | "azn">(() => {
    const t = readParam("tab");
    if (t === "execution") return "execution";
    if (t === "stop_out") return "stop_out";
    if (t === "azn") return "azn";
    return "overview";
  });
  const [period, setPeriod] = useState<string>(() => {
    const p = readParam("period", "90D").toUpperCase();
    return PERIOD_TO_DAYS[p] ? p : "90D";
  });
  const [env, setEnv] = useState<EnvMode>(() => {
    const raw = readParam("env");
    if (raw === "live" || raw === "demo" || raw === "all") return raw;
    return storeEnv;
  });
  const [brokerId, setBrokerId] = useState(() => readParam("broker"));
  const [accountId, setAccountId] = useState(() => readParam("account"));
  const [symbol, setSymbol] = useState(() => readParam("asset"));
  const [robotMagic, setRobotMagic] = useState(() => readParam("robot"));
  const [side, setSide] = useState(() => readParam("side"));

  const [brokers, setBrokers] = useState<Array<{ id: string; name: string }>>([]);
  const [accounts, setAccounts] = useState<Array<{ id: string; name: string; mt5_login: string; display_label?: string }>>(
    [],
  );
  const [robots, setRobots] = useState<Array<{ id: string; name: string; magic_number: number }>>([]);
  const [assetSymbols, setAssetSymbols] = useState<string[]>([]);

  const [data, setData] = useState<AnalyticsOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState<string | null>(null);

  // Top AI Review state (triggered from page header)
  const [aiOpen, setAiOpen] = useState(false);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiReview, setAiReview] = useState<AiReviewResponse | null>(null);

  // Robot / Manual Attribution SplitViewInspector state
  const [inspectedRobot, setInspectedRobot] = useState<AnalyticsOverview["by_robot"][number] | null>(null);
  const [robotTrades, setRobotTrades] = useState<RoundTripTrade[]>([]);
  const [robotTradesLoading, setRobotTradesLoading] = useState(false);

  useEffect(() => {
    setEnv(storeEnv);
  }, [storeEnv]);

  useEffect(() => {
    if (!inspectedRobot) {
      setRobotTrades([]);
      return;
    }
    let active = true;
    setRobotTradesLoading(true);
    const params = new URLSearchParams({
      env,
      period: period === "1Y" ? "ALL" : period,
      robot: inspectedRobot.magic_number === 0 ? "MANUAL" : String(inspectedRobot.magic_number),
      sort_by: "close_time_msc",
      sort_dir: "desc",
    });
    if (brokerId) params.set("broker", brokerId);
    if (accountId) params.set("account_id", accountId);
    apiRequest<{ trades?: RoundTripTrade[] }>(`/journal/trades?${params.toString()}`)
      .then((res) => {
        if (active) setRobotTrades(Array.isArray(res?.trades) ? res.trades : []);
      })
      .catch(() => {
        if (active) setRobotTrades([]);
      })
      .finally(() => {
        if (active) setRobotTradesLoading(false);
      });
    return () => {
      active = false;
    };
  }, [inspectedRobot, env, period, brokerId, accountId]);

  useEffect(() => {
    apiRequest<Array<{ id: string; name: string }>>("/brokers")
      .then((rows) => setBrokers(Array.isArray(rows) ? rows : []))
      .catch(() => {});
    apiRequest<{ items?: Array<{ code: string }> }>("/assets?page=1&page_size=200")
      .then((res) => setAssetSymbols((res?.items ?? []).map((x) => x.code)))
      .catch(() => {});
  }, []);

  useEffect(() => {
    const envQs = `?env=${encodeURIComponent(env)}`;
    apiRequest<Array<{ id: string; name: string; mt5_login: string; display_label?: string }>>(`/accounts${envQs}`)
      .then((rows) => setAccounts(Array.isArray(rows) ? rows : []))
      .catch(() => {});
    apiRequest<
      | { items?: Array<{ id: string; name: string; magic_number: number }> }
      | Array<{ id: string; name: string; magic_number: number }>
    >(`/robots${envQs}`)
      .then((res) => {
        const list = Array.isArray(res) ? res : (res?.items ?? []);
        setRobots(list);
      })
      .catch(() => {});
  }, [env]);

  const days = PERIOD_TO_DAYS[period] ?? "90";
  const analyticsReqIdRef = useRef(0);

  const loadAnalytics = useCallback(
    async (silent = false) => {
      const reqId = ++analyticsReqIdRef.current;
      if (!silent) setLoading(true);
      try {
        const qs = new URLSearchParams({ days, env });
        if (brokerId) qs.set("broker", brokerId);
        if (accountId) qs.set("account_id", accountId);
        if (symbol.trim()) qs.set("symbol", symbol.trim().toUpperCase());
        if (robotMagic !== "") qs.set("magic_number", robotMagic);
        if (side) qs.set("side", side);
        const res = await apiRequest<AnalyticsOverview>(`/analytics/overview?${qs.toString()}`);
        if (reqId !== analyticsReqIdRef.current) return;
        setData(res);
      } catch (err) {
        if (reqId !== analyticsReqIdRef.current) return;
        if (!silent)
          notify.error("Ошибка загрузки аналитики", err instanceof Error ? err.message : String(err));
      } finally {
        if (reqId === analyticsReqIdRef.current && !silent) setLoading(false);
      }
    },
    [days, env, brokerId, accountId, symbol, robotMagic, side],
  );

  useEffect(() => {
    const id = window.setTimeout(() => {
      void loadAnalytics(false);
    }, 100);
    return () => window.clearTimeout(id);
  }, [loadAnalytics]);

  // Zero REST polling — silent refresh on /ws/account trade_event / snapshot
  const liveRefreshTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (liveRefreshTimerRef.current !== null) {
        window.clearTimeout(liveRefreshTimerRef.current);
      }
    };
  }, []);

  useLiveEvents(
    ["trade_event", "snapshot"],
    useCallback(() => {
      if (liveRefreshTimerRef.current !== null) return;
      liveRefreshTimerRef.current = window.setTimeout(() => {
        liveRefreshTimerRef.current = null;
        void loadAnalytics(true);
      }, 450);
    }, [loadAnalytics]),
  );

  async function handleRunAiReview() {
    setAiOpen(true);
    setAiLoading(true);
    try {
      const res = await apiRequest<AiReviewResponse>("/analytics/ai-review", {
        method: "POST",
        body: JSON.stringify({
          env,
          account_id: accountId || null,
          symbol: symbol.trim() ? symbol.trim().toUpperCase() : null,
          side: side || null,
          days: Number(days) || 90,
        }),
      });
      setAiReview(res);
    } catch (err) {
      notify.error("Ошибка AI Сводки", err instanceof Error ? err.message : String(err));
    } finally {
      setAiLoading(false);
    }
  }

  async function handleExport(fmt: "csv" | "xlsx") {
    setExporting(fmt);
    try {
      const qs = accountId ? `?account_id=${encodeURIComponent(accountId)}` : "";
      const fn = await apiDownload(`/analytics/statement.${fmt}${qs}`, `huseynovlar_analytics.${fmt}`);
      notify.success("Отчёт экспортирован", fn);
    } catch (err) {
      notify.error("Ошибка экспорта", err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(null);
    }
  }

  const allSymbolOptions = useMemo(() => {
    const set = new Set<string>(assetSymbols);
    for (const s of data?.by_symbol ?? []) set.add(s.symbol);
    return [{ value: "", label: "Все активы" }, ...Array.from(set).sort().map((s) => ({ value: s, label: s }))];
  }, [assetSymbols, data?.by_symbol]);

  const robotOptions = useMemo(() => {
    const seen = new Set<string>();
    const opts: Array<{ value: string; label: string }> = [
      { value: "", label: "Все роботы" },
      { value: "0", label: "Ручная торговля (Magic #0)" },
    ];
    for (const r of robots) {
      const k = String(r.magic_number);
      if (k === "0" || seen.has(k)) continue;
      seen.add(k);
      opts.push({ value: k, label: `${r.name} (#${k})` });
    }
    for (const r of data?.by_robot ?? []) {
      const k = String(r.magic_number);
      if (k === "0" || seen.has(k)) continue;
      seen.add(k);
      opts.push({ value: k, label: `${r.robot_name} (#${k})` });
    }
    return opts;
  }, [robots, data?.by_robot]);

  const mask = (v: string) => (privacyMode ? "$••••" : v);
  const m = data?.metrics;

  const brokerAttrRows = useMemo(
    () =>
      (data?.by_broker ?? []).map((b) => ({
        label: b.broker_name,
        net_pnl_usd: b.net_pnl_usd,
        profit_factor: b.profit_factor,
        total_trades: b.total_trades,
      })),
    [data?.by_broker],
  );

  const robotAttrRows = useMemo(
    () =>
      (data?.by_robot ?? []).map((r) => ({
        label: r.robot_name || (r.magic_number === 0 ? "Ручная торговля" : `EA #${r.magic_number}`),
        net_pnl_usd: r.net_pnl_usd,
        profit_factor: r.profit_factor,
        total_trades: r.total_trades,
      })),
    [data?.by_robot],
  );

  return (
    <TerminalPageShell
      title="Аналитика и риски"
      badge={m ? `${m.total_trades} сделок` : undefined}
      showAiButton={false}
      actions={
        <div className="flex flex-wrap items-center gap-1.5">
          <EnvModeSwitcher
            value={env}
            onChange={(next) => {
              setEnv(next);
            }}
          />
          <AsyncButton
            size="sm"
            loading={aiLoading}
            loadingText="AI анализ..."
            onClick={() => void handleRunAiReview()}
            className="h-[var(--control-sm)] rounded-[4px] bg-[var(--color-primary)] px-2.5 text-xs font-semibold text-white hover:opacity-90"
          >
            <Bot className="mr-1.5 size-3.5" />
            Разобрать риск портфеля
          </AsyncButton>
          <AsyncButton
            size="sm"
            variant="outline"
            loading={exporting === "csv"}
            loadingText="CSV..."
            onClick={() => void handleExport("csv")}
            className="h-[var(--control-sm)] rounded-[4px] text-xs"
          >
            <Download className="mr-1 size-3.5" />
            CSV
          </AsyncButton>
          <AsyncButton
            size="sm"
            variant="outline"
            loading={exporting === "xlsx"}
            loadingText="XLSX..."
            onClick={() => void handleExport("xlsx")}
            className="h-[var(--control-sm)] rounded-[4px] text-xs"
          >
            <FileSpreadsheet className="mr-1 size-3.5" />
            XLSX
          </AsyncButton>
        </div>
      }
    >
      {/* Top Collapsible AI Сводка Panel */}
      {aiOpen ? (
        <div className="mb-2.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--bg-surface)] p-3">
          <div className="mb-2 flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-1.5">
            <div className="flex items-center gap-2">
              <Bot className="size-4 text-[var(--color-primary)]" />
              <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                AI Сводка рисков и эффективности
              </span>
              {aiReview && (
                <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                  {aiReview.provider}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setAiOpen(false)}
              className="rounded-[4px] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
              title="Свернуть"
            >
              <X className="size-3.5" />
            </button>
          </div>
          {aiLoading ? (
            <div className="space-y-2 py-1">
              <TerminalSkeleton className="h-3 w-1/3" />
              <TerminalSkeleton className="h-3 w-full" />
              <TerminalSkeleton className="h-3 w-5/6" />
              <TerminalSkeleton className="h-3 w-2/3" />
            </div>
          ) : aiReview ? (
            renderAiReviewBlocks(aiReview.review)
          ) : null}
        </div>
      ) : null}

      {/* Tabs: Analytics Overview vs Execution Quality vs Stop Out Stress Test */}
      <div className="mb-2 flex flex-wrap items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5">
        <button
          type="button"
          onClick={() => {
            setActiveTab("overview");
            setUrlParam("tab", "");
          }}
          className={`h-8 rounded-[4px] border px-3 text-[12px] font-medium transition-colors ${
            activeTab === "overview"
              ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
              : "border-transparent text-[var(--text-secondary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
          }`}
        >
          Аналитика и риски
        </button>
        <button
          type="button"
          onClick={() => {
            setActiveTab("execution");
            setUrlParam("tab", "execution");
          }}
          className={`h-8 rounded-[4px] border px-3 text-[12px] font-medium transition-colors ${
            activeTab === "execution"
              ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
              : "border-transparent text-[var(--text-secondary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
          }`}
        >
          Качество исполнения (Execution Quality)
        </button>
        <button
          type="button"
          onClick={() => {
            setActiveTab("stop_out");
            setUrlParam("tab", "stop_out");
          }}
          className={`h-8 rounded-[4px] border px-3 text-[12px] font-medium transition-colors ${
            activeTab === "stop_out"
              ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
              : "border-transparent text-[var(--text-secondary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
          }`}
        >
          Стресс-тест маржи / Stop Out
        </button>
        <button
          type="button"
          onClick={() => {
            setActiveTab("azn");
            setUrlParam("tab", "azn");
          }}
          className={`h-8 rounded-[4px] border px-3 text-[12px] font-medium transition-colors ${
            activeTab === "azn"
              ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
              : "border-transparent text-[var(--text-secondary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
          }`}
        >
          Валютная атрибуция USD | AZN
        </button>
      </div>

      {activeTab === "execution" ? (
        <ExecutionQualityPanel brokerId={brokerId} accountId={accountId} />
      ) : activeTab === "stop_out" ? (
        <StopOutStressPanel initialAccountId={accountId || undefined} />
      ) : activeTab === "azn" ? (
        <PortfolioAznAttributionPanel envMode={env === "demo" ? "demo" : "live"} period={period.toLowerCase()} />
      ) : (
        <>
          {/* Full Multi-Filter Bar (URL ?period=&broker=&account=&asset=&robot=&env=) */}
          <div className="mb-2.5 flex flex-wrap items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs">
            <div className="flex items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 font-mono text-[11px] tabular-nums">
              {(["7D", "30D", "90D", "1Y", "ALL"] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => {
                    setPeriod(p);
                    setUrlParam("period", p);
                  }}
                  className={`rounded-[2px] px-2 py-0.5 font-semibold ${
                    period === p
                      ? "bg-[var(--color-primary)] text-white"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {p}
                </button>
              ))}
            </div>

            <div className="w-40">
              <DropSelect
                className="h-[var(--control-sm)] text-xs"
                value={brokerId}
                onValueChange={(v) => {
                  setBrokerId(v);
                  setUrlParam("broker", v);
                }}
                placeholder="Все брокеры"
                options={[{ value: "", label: "Все брокеры" }, ...brokers.map((b) => ({ value: b.id, label: b.name }))]}
              />
            </div>

            <div className="w-48">
              <DropSelect
                className="h-[var(--control-sm)] text-xs"
                value={accountId}
                onValueChange={(v) => {
                  setAccountId(v);
                  setUrlParam("account", v);
                }}
                placeholder="Все счета"
                searchable
                options={[
                  { value: "", label: "Все счета" },
                  ...accounts.map((a) => ({
                    value: a.id,
                    label: a.display_label || formatAccountLabel(a),
                  })),
                ]}
              />
            </div>

            <div className="w-36">
              <DropSelect
                className="h-[var(--control-sm)] text-xs"
                value={symbol}
                onValueChange={(v) => {
                  setSymbol(v);
                  setUrlParam("asset", v);
                }}
                placeholder="Все активы"
                searchable
                options={allSymbolOptions}
              />
            </div>

            <div className="w-48">
              <DropSelect
                className="h-[var(--control-sm)] text-xs"
                value={robotMagic}
                onValueChange={(v) => {
                  setRobotMagic(v);
                  setUrlParam("robot", v);
                }}
                placeholder="Все роботы"
                searchable
                options={robotOptions}
              />
            </div>

            <div className="w-32">
              <DropSelect
                className="h-[var(--control-sm)] text-xs"
                value={side}
                onValueChange={(v) => {
                  setSide(v);
                  setUrlParam("side", v);
                }}
                placeholder="Все стороны"
                options={[
                  { value: "", label: "Все стороны" },
                  { value: "LONG", label: "LONG" },
                  { value: "SHORT", label: "SHORT" },
                ]}
              />
            </div>
          </div>

          {loading ? (
            <div className="space-y-3">
              <KpiGridSkeleton count={8} />
              <ChartSkeleton height={340} />
              <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
                <ChartSkeleton height={210} />
                <ChartSkeleton height={210} />
              </div>
              <TableSkeleton rows={6} columns={6} showFilterBar={false} showAvatar={false} />
            </div>
          ) : data && m ? (
            <div className="space-y-2.5">
              {/* 2x4 Institutional Risk Metrics Grid (all monetary values with $) */}
              {(() => {
                const hasTrades = m.total_trades > 0;
                const netZero = Math.abs(m.net_pnl_usd) < 0.005;
                const expZero = Math.abs(m.expectancy_usd) < 0.005;
                return (
                  <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--border-subtle)] sm:grid-cols-4">
                    {[
                      {
                        label: "Net PnL ($)",
                        value: !hasTrades || netZero ? mask(formatUsd(0)) : mask(formatSignedUsd(m.net_pnl_usd)),
                        sub: !hasTrades ? "0 сделок" : undefined,
                        color: !hasTrades || netZero ? "var(--text-primary)" : m.net_pnl_usd > 0 ? "var(--color-profit)" : "var(--color-loss)",
                      },
                      { label: "Win Rate (%)", value: hasTrades ? `${m.win_rate_pct.toFixed(1)}%` : "—" },
                      {
                        label: "Sharpe / Sortino",
                        value: hasTrades ? `${m.sharpe_ratio.toFixed(2)} / ${(m.sortino_ratio ?? 0).toFixed(2)}` : "—",
                      },
                      { label: "Profit Factor", value: hasTrades ? m.profit_factor.toFixed(2) : "—" },
                      {
                        label: "Expectancy ($)",
                        value: !hasTrades ? "—" : expZero ? mask(formatUsd(0)) : mask(formatSignedUsd(m.expectancy_usd)),
                        color: !hasTrades || expZero ? "var(--text-primary)" : m.expectancy_usd > 0 ? "var(--color-profit)" : "var(--color-loss)",
                      },
                      {
                        label: "Max Drawdown ($ / %)",
                        value: hasTrades
                          ? `${mask(formatSignedUsd(-Math.abs(m.max_drawdown_usd)))} (${m.max_drawdown_pct.toFixed(1)}%)`
                          : "—",
                        color: hasTrades && m.max_drawdown_pct > 0 ? "var(--color-loss)" : "var(--text-primary)",
                      },
                      {
                        label: "Recovery / Calmar",
                        value: hasTrades ? `${m.recovery_factor.toFixed(2)} / ${(m.calmar_ratio ?? 0).toFixed(2)}` : "—",
                      },
                      {
                        label: "Daily VaR 95% ($)",
                        value: hasTrades ? mask(formatSignedUsd(m.daily_var_95_usd ?? 0)) : "—",
                        color: hasTrades && (m.daily_var_95_usd ?? 0) < 0 ? "var(--color-loss)" : "var(--text-primary)",
                      },
                    ].map((cell) => (
                      <div
                        key={cell.label}
                        className="flex h-[54px] flex-col justify-center bg-[var(--bg-surface)] px-3"
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-[10px] font-medium uppercase tracking-[0.05em] text-[var(--text-secondary)]">
                            {cell.label}
                          </span>
                          {cell.sub ? (
                            <span className="font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
                              {cell.sub}
                            </span>
                          ) : null}
                        </div>
                        <span
                          className="font-mono text-[14px] font-semibold tabular-nums"
                          style={{ color: cell.color ?? "var(--text-primary)" }}
                        >
                          {cell.value}
                        </span>
                      </div>
                    ))}
                  </div>
                );
              })()}

              {/* Synchronized Equity / TWR + Underwater Drawdown */}
              <SyncedEquityDrawdownCharts
                equityCurve={data.equity_curve}
                drawdownCurve={data.drawdown_curve}
              />

              {/* New Chunk 5 Charts: R-Multiple Distribution (-3R..+5R) & Rolling Sharpe/Winrate (30) */}
              <RMultipleAndRollingCharts
                rDist={data.r_multiple_dist}
                rolling={data.rolling_sharpe_winrate ?? []}
                totalTrades={m.total_trades}
              />

              {/* New Chunk 5 Chart: Profit Attribution by Brokers and Robots ($ + PF) */}
              <BrokerRobotAttributionChart brokers={brokerAttrRows} robots={robotAttrRows} />

              {/* Calendar Heatmap */}
              <PnlCalendarHeatmap
                daily={data.daily_pnl}
                onSelectDate={(date) => void navigate({ to: "/dashboard/journal", search: { date } as never })}
              />

              {/* Hourly (UTC) & Weekday Attribution */}
              <HourlyWeekdayCharts
                hourly={data.hourly_pnl}
                weekday={data.weekday_pnl ?? []}
              />

              {/* Attribution Tables: By Symbol & By Robot vs Manual */}
              <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
                {/* By Ticker */}
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                  <div className="mb-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                    Атрибуция по тикерам ($)
                  </div>
                  <DataTable
                    tableId="analytics-by-symbol"
                    data={data.by_symbol}
                    getRowId={(s) => s.symbol}
                    searchable={data.by_symbol.length > 5}
                    searchPlaceholder="Фильтр тикера…"
                    onRowClick={(s) => void navigate({ to: "/portfolio/$code", params: { code: s.symbol } })}
                    columns={[
                      {
                        id: "symbol",
                        header: "Тикер",
                        sortable: true,
                        sortValue: (s) => s.symbol,
                        render: (s) => (
                          <span className="inline-flex items-center gap-1.5 font-sans font-semibold text-[var(--text-primary)]">
                            <AssetIcon symbol={s.symbol} size={15} />
                            <span>{s.symbol}</span>
                          </span>
                        ),
                      },
                      {
                        id: "total_trades",
                        header: "Сделок",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (s) => s.total_trades,
                        render: (s) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{s.total_trades}</span>,
                      },
                      {
                        id: "win_rate_pct",
                        header: "WR %",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (s) => s.win_rate_pct,
                        render: (s) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{s.win_rate_pct.toFixed(1)}%</span>,
                      },
                      {
                        id: "profit_factor",
                        header: "PF",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (s) => s.profit_factor,
                        render: (s) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{s.profit_factor.toFixed(2)}</span>,
                      },
                      {
                        id: "profit_share_pct",
                        header: "Доля %",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (s) => s.profit_share_pct ?? 0,
                        render: (s) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{(s.profit_share_pct ?? 0).toFixed(1)}%</span>,
                      },
                      {
                        id: "net_pnl_usd",
                        header: "Net PnL ($)",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (s) => s.net_pnl_usd,
                        render: (s) => (
                          <span
                            className="font-mono font-semibold tabular-nums"
                            style={{ color: s.net_pnl_usd >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
                          >
                            {mask(formatSignedUsd(s.net_pnl_usd))}
                          </span>
                        ),
                      },
                    ]}
                  />
                </div>

                {/* By Robot vs Manual */}
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                      Атрибуция по роботам и ручной торговле ($)
                    </span>
                    <span className="text-[10px] text-[var(--text-secondary)]">Клик → инспектор робота</span>
                  </div>
                  <DataTable
                    tableId="analytics-by-robot"
                    data={data.by_robot}
                    getRowId={(r, idx) => `${r.magic_number}-${idx}`}
                    searchable={data.by_robot.length > 5}
                    searchPlaceholder="Фильтр робота…"
                    onRowClick={(r) => setInspectedRobot(r)}
                    rowClassName={(r) =>
                      inspectedRobot && inspectedRobot.magic_number === r.magic_number && inspectedRobot.robot_name === r.robot_name
                        ? "bg-[var(--bg-toolbar)]"
                        : ""
                    }
                    columns={[
                      {
                        id: "robot_name",
                        header: "Робот / Magic",
                        sortable: true,
                        sortValue: (r) => r.robot_name || `EA #${r.magic_number}`,
                        render: (r) => (
                          <span className="font-sans font-semibold text-[var(--text-primary)]">
                            {r.robot_name || (r.magic_number === 0 ? "Ручная торговля" : `EA #${r.magic_number}`)}
                          </span>
                        ),
                      },
                      {
                        id: "total_trades",
                        header: "Сделок",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (r) => r.total_trades,
                        render: (r) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{r.total_trades}</span>,
                      },
                      {
                        id: "win_rate_pct",
                        header: "WR %",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (r) => r.win_rate_pct,
                        render: (r) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{r.win_rate_pct.toFixed(1)}%</span>,
                      },
                      {
                        id: "profit_factor",
                        header: "PF",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (r) => r.profit_factor,
                        render: (r) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{r.profit_factor.toFixed(2)}</span>,
                      },
                      {
                        id: "net_pnl_usd",
                        header: "Net PnL ($)",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (r) => r.net_pnl_usd,
                        render: (r) => (
                          <span
                            className="font-mono font-semibold tabular-nums"
                            style={{ color: r.net_pnl_usd >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
                          >
                            {mask(formatSignedUsd(r.net_pnl_usd))}
                          </span>
                        ),
                      },
                    ]}
                  />
                </div>
              </div>

              {/* Robot / Manual Attribution SplitViewInspector */}
              {inspectedRobot ? (
                (() => {
                  const wins = robotTrades.filter((t) => t.net_pnl_usd > 0);
                  const losses = robotTrades.filter((t) => t.net_pnl_usd < 0);
                  const avgWin = wins.length ? wins.reduce((s, t) => s + t.net_pnl_usd, 0) / wins.length : 0;
                  const avgLoss = losses.length ? losses.reduce((s, t) => s + t.net_pnl_usd, 0) / losses.length : 0;
                  const bestTrade = robotTrades.length
                    ? Math.max(...robotTrades.map((t) => t.net_pnl_usd))
                    : 0;
                  const worstTrade = robotTrades.length
                    ? Math.min(...robotTrades.map((t) => t.net_pnl_usd))
                    : 0;
                  const tradedAssets = Array.from(
                    new Set(robotTrades.map((t) => canonicalMarketSymbol(t.symbol) || t.symbol).filter(Boolean)),
                  );
                  const robotTitle =
                    inspectedRobot.robot_name ||
                    (inspectedRobot.magic_number === 0 ? "Ручная торговля" : `EA #${inspectedRobot.magic_number}`);
                  return (
                    <SplitViewInspector
                      open={Boolean(inspectedRobot)}
                      onClose={() => setInspectedRobot(null)}
                      title={robotTitle}
                      subtitle={
                        inspectedRobot.magic_number === 0
                          ? "Ручные сделки без Magic"
                          : `Magic #${inspectedRobot.magic_number} · Атрибуция эффективности`
                      }
                      badge={`${inspectedRobot.total_trades} сд.`}
                      icon={<Bot className="size-4" />}
                      className="w-full lg:w-full"
                    >
                      <div className="space-y-3 text-xs">
                        {/* Key Metrics Grid */}
                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 font-mono tabular-nums">
                          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                            <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Чистый PnL</div>
                            <div
                              className="mt-0.5 text-[15px] font-semibold"
                              style={{ color: inspectedRobot.net_pnl_usd >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
                            >
                              {mask(formatSignedUsd(inspectedRobot.net_pnl_usd))}
                            </div>
                          </div>
                          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                            <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Winrate</div>
                            <div className="mt-0.5 text-[15px] font-semibold text-[var(--text-primary)]">
                              {inspectedRobot.win_rate_pct.toFixed(1)}%
                            </div>
                          </div>
                          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                            <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Profit Factor</div>
                            <div className="mt-0.5 text-[15px] font-semibold text-[var(--text-primary)]">
                              {inspectedRobot.profit_factor.toFixed(2)}
                            </div>
                          </div>
                          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                            <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Сделок</div>
                            <div className="mt-0.5 text-[15px] font-semibold text-[var(--text-primary)]">
                              {inspectedRobot.total_trades}
                            </div>
                          </div>
                        </div>

                        {/* Avg Win / Loss & Best / Worst */}
                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 font-mono text-[11px] tabular-nums">
                          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                            <div className="font-sans text-[10px] text-[var(--text-secondary)]">Средний профит</div>
                            <div className="mt-0.5 font-semibold text-[var(--color-profit)]">{mask(formatSignedUsd(avgWin))}</div>
                          </div>
                          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                            <div className="font-sans text-[10px] text-[var(--text-secondary)]">Средний убыток</div>
                            <div className="mt-0.5 font-semibold text-[var(--color-loss)]">{mask(formatSignedUsd(avgLoss))}</div>
                          </div>
                          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                            <div className="font-sans text-[10px] text-[var(--text-secondary)]">Лучшая сделка</div>
                            <div className="mt-0.5 font-semibold text-[var(--color-profit)]">{mask(formatSignedUsd(bestTrade))}</div>
                          </div>
                          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                            <div className="font-sans text-[10px] text-[var(--text-secondary)]">Худшая сделка</div>
                            <div className="mt-0.5 font-semibold text-[var(--color-loss)]">{mask(formatSignedUsd(worstTrade))}</div>
                          </div>
                        </div>

                        {/* Traded Assets — each ticker is an explicit clickable link */}
                        {tradedAssets.length > 0 ? (
                          <div>
                            <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                              Торгуемые активы
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              {tradedAssets.map((sym) => (
                                <button
                                  key={sym}
                                  type="button"
                                  onClick={() =>
                                    void navigate({
                                      to: "/dashboard/tickers/$symbol",
                                      params: { symbol: sym },
                                    })
                                  }
                                  className="ht-pressable inline-flex items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 font-mono text-[11px] font-semibold text-[var(--color-primary)] hover:border-[var(--color-primary)]"
                                >
                                  <AssetIcon symbol={sym} size={14} />
                                  {sym}
                                </button>
                              ))}
                            </div>
                          </div>
                        ) : null}

                        {/* Recent Trades List */}
                        <div>
                          <div className="mb-1.5 flex items-center justify-between">
                            <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                              Последние сделки ({robotTrades.length})
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                void navigate({
                                  to: "/dashboard/journal",
                                  search: {
                                    robot:
                                      inspectedRobot.magic_number === 0
                                        ? "MANUAL"
                                        : String(inspectedRobot.magic_number),
                                  } as never,
                                })
                              }
                              className="text-[10.5px] font-medium text-[var(--color-primary)] hover:underline"
                            >
                              Открыть все в журнале →
                            </button>
                          </div>

                          {robotTradesLoading ? (
                            <TableSkeleton rows={5} columns={4} showFilterBar={false} showAvatar={false} borderless />
                          ) : robotTrades.length === 0 ? (
                            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3 text-center text-[11px] text-[var(--text-secondary)]">
                              Нет закрытых сделок за выбранный период
                            </div>
                          ) : (
                            <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
                              {robotTrades.slice(0, 10).map((tr) => (
                                <div
                                  key={tr.id}
                                  className="grid grid-cols-[1fr_auto_auto] items-center gap-2 px-2.5 py-1.5 font-mono text-[11px] tabular-nums"
                                >
                                  <div className="min-w-0">
                                    <div className="flex items-center gap-1.5">
                                      <span className="font-semibold text-[var(--text-primary)]">{tr.symbol}</span>
                                      <span
                                        className="text-[10px] font-semibold"
                                        style={{ color: tr.side === "LONG" ? "var(--color-profit)" : "var(--color-loss)" }}
                                      >
                                        {tr.side === "LONG" ? "BUY" : "SELL"}
                                      </span>
                                      <span className="text-[10px] text-[var(--text-secondary)]">
                                        {tr.volume_lots.toFixed(2)} л.
                                      </span>
                                    </div>
                                    <div className="truncate font-sans text-[10px] text-[var(--text-secondary)]">
                                      {formatTerminalDateTime(tr.close_time_utc)} ·{" "}
                                      {tr.account_display || formatAccountLabel({ name: tr.account_name, mt5_login: tr.account_login, broker_name: tr.broker_name })}
                                    </div>
                                  </div>
                                  <span
                                    className="font-semibold"
                                    style={{ color: tr.net_pnl_usd >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
                                  >
                                    {mask(formatSignedUsd(tr.net_pnl_usd))}
                                  </span>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    </SplitViewInspector>
                  );
                })()
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </TerminalPageShell>
  );
}
