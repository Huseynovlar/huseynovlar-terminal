import { useCallback, useEffect, useMemo, useState } from "react";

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
import {
  AssetIcon,
  ChartSkeleton,
  DataTable,
  DropSelect,
  EnvModeSwitcher,
  KpiGridSkeleton,
  TableSkeleton,
  TerminalSkeleton,
} from "@/components/core";
import { AsyncButton } from "@/components/ui/async-button";
import { notify } from "@/components/ui/toast";
import { apiDownload, apiRequest } from "@/framework/api-client";
import { TerminalPageShell } from "@/framework/templates/TerminalPageShell";
import { type EnvMode, useTerminalStore } from "@/framework/terminal-store";
import { useLiveEvents } from "@/framework/use-live-socket";
import { formatSignedUsd } from "@/lib/format-currency";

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
              <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-[var(--accent-blue)]" />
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

  const [activeTab, setActiveTab] = useState<"overview" | "execution">(() =>
    readParam("tab") === "execution" ? "execution" : "overview",
  );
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

  useEffect(() => {
    apiRequest<Array<{ id: string; name: string }>>("/brokers")
      .then((rows) => setBrokers(Array.isArray(rows) ? rows : []))
      .catch(() => {});
    apiRequest<Array<{ id: string; name: string; mt5_login: string; display_label?: string }>>("/accounts")
      .then((rows) => setAccounts(Array.isArray(rows) ? rows : []))
      .catch(() => {});
    apiRequest<{ items?: Array<{ id: string; name: string; magic_number: number }> } | Array<{ id: string; name: string; magic_number: number }>>("/robots")
      .then((res) => {
        const list = Array.isArray(res) ? res : (res?.items ?? []);
        setRobots(list);
      })
      .catch(() => {});
    apiRequest<{ items?: Array<{ code: string }> }>("/assets?page=1&page_size=200")
      .then((res) => setAssetSymbols((res?.items ?? []).map((x) => x.code)))
      .catch(() => {});
  }, []);

  const days = PERIOD_TO_DAYS[period] ?? "90";

  const loadAnalytics = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const qs = new URLSearchParams({ days, env });
        if (brokerId) qs.set("broker", brokerId);
        if (accountId) qs.set("account_id", accountId);
        if (symbol.trim()) qs.set("symbol", symbol.trim().toUpperCase());
        if (robotMagic !== "") qs.set("magic_number", robotMagic);
        if (side) qs.set("side", side);
        const res = await apiRequest<AnalyticsOverview>(`/analytics/overview?${qs.toString()}`);
        setData(res);
      } catch (err) {
        if (!silent)
          notify.error("Ошибка загрузки аналитики", err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setLoading(false);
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
  useLiveEvents(
    ["trade_event", "snapshot"],
    useCallback(() => {
      void loadAnalytics(true);
    }, [loadAnalytics]),
  );

  async function handleRunAiReview() {
    setAiOpen(true);
    setAiLoading(true);
    try {
      const res = await apiRequest<AiReviewResponse>("/analytics/ai-review", {
        method: "POST",
        body: JSON.stringify({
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
            className="h-7 rounded-[4px] bg-[var(--accent-blue)] px-2.5 text-xs font-semibold text-white hover:opacity-90"
          >
            <Bot className="mr-1.5 size-3.5" />
            AI Сводка
          </AsyncButton>
          <AsyncButton
            size="sm"
            variant="outline"
            loading={exporting === "csv"}
            loadingText="CSV..."
            onClick={() => void handleExport("csv")}
            className="h-7 rounded-[4px] text-xs"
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
            className="h-7 rounded-[4px] text-xs"
          >
            <FileSpreadsheet className="mr-1 size-3.5" />
            XLSX
          </AsyncButton>
        </div>
      }
    >
      {/* Top Collapsible AI Сводка Panel */}
      {aiOpen ? (
        <div className="mb-2.5 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--bg-panel)] p-3">
          <div className="mb-2 flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-1.5">
            <div className="flex items-center gap-2">
              <Bot className="size-4 text-[var(--accent-blue)]" />
              <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                AI Сводка рисков и эффективности
              </span>
              {aiReview && (
                <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                  {aiReview.provider}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setAiOpen(false)}
              className="rounded-[4px] p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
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

      {/* Tabs: Analytics Overview vs Execution Quality */}
      <div className="mb-2 flex items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1.5">
        <button
          type="button"
          onClick={() => {
            setActiveTab("overview");
            setUrlParam("tab", "");
          }}
          className={`h-7 rounded-[4px] px-3 text-xs font-medium ${
            activeTab === "overview"
              ? "bg-[var(--accent-blue)] text-white"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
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
          className={`h-7 rounded-[4px] px-3 text-xs font-medium ${
            activeTab === "execution"
              ? "bg-[var(--accent-blue)] text-white"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
          }`}
        >
          Качество исполнения (Execution Quality)
        </button>
      </div>

      {activeTab === "execution" ? (
        <ExecutionQualityPanel brokerId={brokerId} accountId={accountId} />
      ) : (
        <>
          {/* Full Multi-Filter Bar (URL ?period=&broker=&account=&asset=&robot=&env=) */}
          <div className="mb-2.5 flex flex-wrap items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-1.5 text-xs">
            <div className="flex items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 font-mono text-[11px] tabular-nums">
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
                      ? "bg-[var(--accent-blue)] text-white"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {p}
                </button>
              ))}
            </div>

            <div className="w-40">
              <DropSelect
                className="h-7 text-xs"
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
                className="h-7 text-xs"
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
                    label: a.display_label || `${a.name} (#${a.mt5_login})`,
                  })),
                ]}
              />
            </div>

            <div className="w-36">
              <DropSelect
                className="h-7 text-xs"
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
                className="h-7 text-xs"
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
                className="h-7 text-xs"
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
              <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--border-subtle)] sm:grid-cols-4">
                {[
                  {
                    label: "Net PnL ($)",
                    value: mask(formatSignedUsd(m.net_pnl_usd)),
                    color: m.net_pnl_usd >= 0 ? "var(--bull)" : "var(--bear)",
                  },
                  { label: "Win Rate (%)", value: `${m.win_rate_pct.toFixed(1)}%` },
                  { label: "Sharpe / Sortino", value: `${m.sharpe_ratio.toFixed(2)} / ${(m.sortino_ratio ?? 0).toFixed(2)}` },
                  { label: "Profit Factor", value: m.profit_factor.toFixed(2) },
                  {
                    label: "Expectancy ($)",
                    value: mask(formatSignedUsd(m.expectancy_usd)),
                    color: m.expectancy_usd >= 0 ? "var(--bull)" : "var(--bear)",
                  },
                  {
                    label: "Max Drawdown ($ / %)",
                    value: `${mask(formatSignedUsd(-Math.abs(m.max_drawdown_usd)))} (${m.max_drawdown_pct.toFixed(1)}%)`,
                    color: m.max_drawdown_pct > 0 ? "var(--bear)" : "var(--text-primary)",
                  },
                  { label: "Recovery / Calmar", value: `${m.recovery_factor.toFixed(2)} / ${(m.calmar_ratio ?? 0).toFixed(2)}` },
                  {
                    label: "Daily VaR 95% ($)",
                    value: mask(formatSignedUsd(m.daily_var_95_usd ?? 0)),
                    color: (m.daily_var_95_usd ?? 0) < 0 ? "var(--bear)" : "var(--text-primary)",
                  },
                ].map((cell) => (
                  <div
                    key={cell.label}
                    className="flex h-[54px] flex-col justify-center bg-[var(--bg-panel)] px-3"
                  >
                    <span className="text-[10px] font-medium uppercase tracking-[0.05em] text-[var(--text-muted)]">
                      {cell.label}
                    </span>
                    <span
                      className="font-mono text-[14px] font-semibold tabular-nums"
                      style={{ color: cell.color ?? "var(--text-primary)" }}
                    >
                      {cell.value}
                    </span>
                  </div>
                ))}
              </div>

              {/* Synchronized Equity / TWR + Underwater Drawdown */}
              <SyncedEquityDrawdownCharts
                equityCurve={data.equity_curve}
                drawdownCurve={data.drawdown_curve}
              />

              {/* New Chunk 5 Charts: R-Multiple Distribution (-3R..+5R) & Rolling Sharpe/Winrate (30) */}
              <RMultipleAndRollingCharts
                rDist={data.r_multiple_dist}
                rolling={data.rolling_sharpe_winrate ?? []}
              />

              {/* New Chunk 5 Chart: Profit Attribution by Brokers and Robots ($ + PF) */}
              <BrokerRobotAttributionChart brokers={brokerAttrRows} robots={robotAttrRows} />

              {/* Calendar Heatmap */}
              <PnlCalendarHeatmap
                daily={data.daily_pnl}
                onSelectDate={() => void navigate({ to: "/dashboard/journal" })}
              />

              {/* Hourly (UTC) & Weekday Attribution */}
              <HourlyWeekdayCharts
                hourly={data.hourly_pnl}
                weekday={data.weekday_pnl ?? []}
              />

              {/* Attribution Tables: By Symbol & By Robot vs Manual */}
              <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
                {/* By Ticker */}
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2.5">
                  <div className="mb-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                    Атрибуция по тикерам ($)
                  </div>
                  <DataTable
                    data={data.by_symbol}
                    getRowId={(s) => s.symbol}
                    searchable={data.by_symbol.length > 5}
                    searchPlaceholder="Фильтр тикера…"
                    onRowClick={(s) => void navigate({ to: "/portfolio/$symbol" as never, params: { symbol: s.symbol } as never })}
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
                        render: (s) => <span className="font-mono text-[var(--text-muted)] tabular-nums">{(s.profit_share_pct ?? 0).toFixed(1)}%</span>,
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
                            style={{ color: s.net_pnl_usd >= 0 ? "var(--bull)" : "var(--bear)" }}
                          >
                            {mask(formatSignedUsd(s.net_pnl_usd))}
                          </span>
                        ),
                      },
                    ]}
                  />
                </div>

                {/* By Robot vs Manual */}
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2.5">
                  <div className="mb-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                    Атрибуция по роботам и ручной торговле ($)
                  </div>
                  <DataTable
                    data={data.by_robot}
                    getRowId={(r, idx) => `${r.magic_number}-${idx}`}
                    searchable={data.by_robot.length > 5}
                    searchPlaceholder="Фильтр робота…"
                    onRowClick={() => void navigate({ to: "/robots" as never })}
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
                            style={{ color: r.net_pnl_usd >= 0 ? "var(--bull)" : "var(--bear)" }}
                          >
                            {mask(formatSignedUsd(r.net_pnl_usd))}
                          </span>
                        ),
                      },
                    ]}
                  />
                </div>
              </div>
            </div>
          ) : null}
        </>
      )}
    </TerminalPageShell>
  );
}
