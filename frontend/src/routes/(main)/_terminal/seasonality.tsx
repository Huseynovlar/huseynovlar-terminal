import { useEffect, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  Activity,
  BarChart2,
  BookOpen,
  Calculator,
  Compass,
  Filter,
  Globe,
  Grid,
  Layers,
  Percent,
  Shield,
  TrendingUp,
} from "lucide-react";

import { PageHeader, TerminalSkeleton, useContextMenu } from "@/components/core";
import { buildAnalyticsWidgetContextMenu, buildAssetContextMenu } from "@/components/core/context-menu-builders";
import { EChartBox } from "@/components/pro/EChartBox";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { formatUsd } from "@/lib/format-currency";

type QuantTab =
  | "seasonality"
  | "comp"
  | "formula"
  | "fxc"
  | "rrg"
  | "wei"
  | "farv"
  | "gex"
  | "levels"
  | "carry"
  | "screener"
  | "risk";

export const Route = createFileRoute("/(main)/_terminal/seasonality")({
  validateSearch: (search: Record<string, unknown>) => ({
    tab: (typeof search.tab === "string" ? search.tab : "seasonality") as QuantTab,
    symbol: typeof search.symbol === "string" ? search.symbol : "XAUUSD",
    symbols: typeof search.symbols === "string" ? search.symbols : "XAUUSD,SPY,BTCUSD",
    expr: typeof search.expr === "string" ? search.expr : "XAUUSD/XAGUSD",
  }),
  component: ProQuantHubPage,
});

const TABS: Array<{ id: QuantTab; label: string; icon: typeof Activity }> = [
  { id: "seasonality", label: "Сезонность & Session Edge", icon: BarChart2 },
  { id: "comp", label: "COMP (до 5 тикеров)", icon: TrendingUp },
  { id: "formula", label: "Formula Chart", icon: Calculator },
  { id: "fxc", label: "FXC 9×9", icon: Grid },
  { id: "rrg", label: "RRG Ротация", icon: Compass },
  { id: "wei", label: "WEI / GLCO", icon: Globe },
  { id: "farv", label: "FA / RV", icon: BookOpen },
  { id: "gex", label: "OMON / OVDV / GEX", icon: Layers },
  { id: "levels", label: "Market Levels", icon: Activity },
  { id: "carry", label: "FX Carry Matrix", icon: Percent },
  { id: "screener", label: "Multi-Factor Screener", icon: Filter },
  { id: "risk", label: "Kelly / Playbook / Multi-EA", icon: Shield },
];

function ProQuantHubPage() {
  const navigate = useNavigate();
  const search = Route.useSearch();
  const tab = search.tab;
  const { openMenu, contextMenuNode } = useContextMenu();

  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<Record<string, unknown> | null>(null);
  const [riskBundle, setRiskBundle] = useState<{
    budget?: Record<string, unknown>;
    playbook?: Record<string, unknown>;
    multiEa?: Record<string, unknown>;
    portRisk?: Record<string, unknown>;
  } | null>(null);

  const [symbolInput, setSymbolInput] = useState(search.symbol);
  const [compInput, setCompInput] = useState(search.symbols);
  const [formulaInput, setFormulaInput] = useState(search.expr);
  const [fxcTf, setFxcTf] = useState("1h");
  const [rrgUniverse, setRrgUniverse] = useState<"sp500" | "crypto">("sp500");
  const [gexAsset, setGexAsset] = useState<"BTC" | "ETH">("BTC");
  const [scrRsiMin, setScrRsiMin] = useState("");
  const [scrAboveEma, setScrAboveEma] = useState(true);
  const [scrSqueeze, setScrSqueeze] = useState(false);
  const [presetName, setPresetName] = useState("");

  const setTab = (next: QuantTab) => {
    void navigate({ to: "/seasonality", search: { ...search, tab: next }, replace: true });
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setData(null);

    const run = async () => {
      try {
        if (tab === "seasonality") {
          const res = await apiRequest<Record<string, unknown>>(`/pro-analytics/seasonality?symbol=${encodeURIComponent(symbolInput)}&years=10`);
          if (!cancelled) setData(res);
        } else if (tab === "comp") {
          const res = await apiRequest<Record<string, unknown>>(`/pro-analytics/comp?symbols=${encodeURIComponent(compInput)}&points=90`);
          if (!cancelled) setData(res);
        } else if (tab === "formula") {
          const res = await apiRequest<Record<string, unknown>>(`/pro-analytics/formula?expr=${encodeURIComponent(formulaInput)}&tf=H1&bars=120`);
          if (!cancelled) setData(res);
        } else if (tab === "fxc") {
          const res = await apiRequest<Record<string, unknown>>(`/pro-analytics/fxc?tf=${fxcTf}`);
          if (!cancelled) setData(res);
        } else if (tab === "rrg") {
          const res = await apiRequest<Record<string, unknown>>(`/pro-analytics/rrg?universe=${rrgUniverse}&tail=5`);
          if (!cancelled) setData(res);
        } else if (tab === "wei") {
          const res = await apiRequest<Record<string, unknown>>("/pro-analytics/wei-glco");
          if (!cancelled) setData(res);
        } else if (tab === "farv") {
          const res = await apiRequest<Record<string, unknown>>(`/pro-analytics/fa-rv?symbol=${encodeURIComponent(symbolInput || "AAPL")}`);
          if (!cancelled) setData(res);
        } else if (tab === "gex") {
          const res = await apiRequest<Record<string, unknown>>(`/pro-analytics/options/gex?underlying=${gexAsset}`);
          if (!cancelled) setData(res);
        } else if (tab === "levels") {
          const res = await apiRequest<Record<string, unknown>>(`/pro-analytics/market-levels?symbol=${encodeURIComponent(symbolInput)}`);
          if (!cancelled) setData(res);
        } else if (tab === "carry") {
          const res = await apiRequest<Record<string, unknown>>("/pro-analytics/fx-carry");
          if (!cancelled) setData(res);
        } else if (tab === "screener") {
          const qs = new URLSearchParams();
          if (scrRsiMin) qs.set("rsi_min", scrRsiMin);
          if (scrAboveEma) qs.set("above_ema200", "true");
          if (scrSqueeze) qs.set("bb_squeeze", "true");
          const res = await apiRequest<Record<string, unknown>>(`/pro-analytics/screener?${qs.toString()}`);
          if (!cancelled) setData(res);
        } else if (tab === "risk") {
          const [budget, playbook, multiEa, portRisk] = await Promise.all([
            apiRequest<Record<string, unknown>>("/pro-analytics/risk-budget?env=live"),
            apiRequest<Record<string, unknown>>("/pro-analytics/playbook?env=live"),
            apiRequest<Record<string, unknown>>("/pro-analytics/multi-ea-drawdown?env=live"),
            apiRequest<Record<string, unknown>>("/pro-analytics/port-risk?env=live"),
          ]);
          if (!cancelled) setRiskBundle({ budget, playbook, multiEa, portRisk });
        }
      } catch {
        // handled gracefully
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [tab, symbolInput, compInput, formulaInput, fxcTf, rrgUniverse, gexAsset, scrRsiMin, scrAboveEma, scrSqueeze]);

  const d = data as Record<string, any> | null;

  return (
    <div
      className="space-y-3"
      onContextMenu={(e) =>
        openMenu(
          e,
          buildAnalyticsWidgetContextMenu({
            title: TABS.find((t) => t.id === tab)?.label ?? "Pro Quant",
          }),
          "Pro Quant Модули",
        )
      }
    >
      <PageHeader
        title="Pro Quant и Аналитические модули"
        meta="COMP · Сезонность & Session Edge · Formula Chart · FXC · RRG · WEI/GLCO · FA/RV · Deribit GEX · Market Levels · FX Carry · Screener · Kelly Guard"
      />

      {/* Module Tabs */}
      <div className="flex flex-wrap items-center gap-1 border-b border-[var(--border-subtle)] pb-2">
        {TABS.map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`inline-flex h-7 items-center gap-1 rounded-[4px] border px-2 text-[11px] font-medium transition-colors ${
                active
                  ? "border-[var(--accent-blue)] bg-[var(--accent-blue)] text-white"
                  : "border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Icon className="size-3" />
              {t.label}
            </button>
          );
        })}
      </div>

      {loading ? <TerminalSkeleton className="h-72 w-full" /> : null}

      {/* 1. SEASONALITY & SESSION EDGE */}
      {!loading && tab === "seasonality" && d ? (
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={symbolInput}
              onChange={(e) => setSymbolInput(e.target.value.toUpperCase())}
              className="h-8 w-36 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px]"
            />
            <span className="text-[11px] text-[var(--text-muted)]">Матрица сезонности ({d.years} лет) и Session Edge (24ч UTC)</span>
          </div>

          <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
            <table className="w-full text-center font-mono text-[11px] tabular-nums">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] text-[10px] text-[var(--text-muted)]">
                  <th className="py-1.5 text-left">Год</th>
                  {((d?.months as string[] | undefined) ?? []).map((m) => (
                    <th key={m} className="py-1.5">{m}</th>
                  ))}
                  <th className="py-1.5 text-right">YTD %</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {((d?.grid as Array<{ year: number; months: number[]; ytd_pct: number }> | undefined) ?? []).map((row) => (
                  <tr key={row.year}>
                    <td className="py-1 text-left font-semibold text-[var(--text-primary)]">{row.year}</td>
                    {(row.months ?? []).map((v, idx) => (
                      <td
                        key={idx}
                        className={`py-1 ${v > 0 ? "text-[var(--bull)]" : v < 0 ? "text-[var(--bear)]" : "text-[var(--text-muted)]"}`}
                      >
                        {v > 0 ? "+" : ""}{(Number(v) || 0).toFixed(1)}%
                      </td>
                    ))}
                    <td className={`py-1 text-right font-semibold ${(Number(row.ytd_pct) || 0) >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}`}>
                      {(Number(row.ytd_pct) || 0) >= 0 ? "+" : ""}{(Number(row.ytd_pct) || 0).toFixed(1)}%
                    </td>
                  </tr>
                ))}
                <tr className="bg-[var(--bg-elevated)] font-semibold">
                  <td className="py-1.5 text-left">Среднее / WR</td>
                  {((d?.monthly_summary as Array<{ month: string; avg_pct: number; winrate_pct: number }> | undefined) ?? []).map((s) => (
                    <td key={s.month} className="py-1.5">
                      <div className={(Number(s.avg_pct) || 0) >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}>
                        {(Number(s.avg_pct) || 0) >= 0 ? "+" : ""}{(Number(s.avg_pct) || 0).toFixed(1)}%
                      </div>
                      <div className="text-[9px] text-[var(--text-muted)]">{s.winrate_pct ?? 0}%</div>
                    </td>
                  ))}
                  <td />
                </tr>
              </tbody>
            </table>
          </div>

          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
            <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-muted)]">
              Session Edge — Средняя доходность по часам (24ч UTC, bps)
            </div>
            <EChartBox
              height={240}
              option={{
                xAxis: { type: "category", data: ((d?.session_edge as Array<{ label: string }> | undefined) ?? []).map((s) => s.label) },
                yAxis: { type: "value", name: "bps" },
                series: [
                  {
                    type: "bar",
                    data: ((d?.session_edge as Array<{ avg_return_bps: number }> | undefined) ?? []).map((s) => ({
                      value: s.avg_return_bps,
                      itemStyle: { color: s.avg_return_bps >= 0 ? "#10B981" : "#F43F5E" },
                    })),
                  },
                ],
              }}
            />
          </div>
        </div>
      ) : null}

      {/* 2. COMP */}
      {!loading && tab === "comp" && d ? (
        <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={compInput}
              onChange={(e) => setCompInput(e.target.value.toUpperCase())}
              placeholder="XAUUSD,SPY,BTCUSD"
              className="h-8 w-72 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px]"
            />
            <span className="text-[11px] text-[var(--text-muted)]">До 5 тикеров от базы 0.00%</span>
          </div>
          <EChartBox
            height={340}
            option={{
              legend: { top: 0, textStyle: { color: "#94A3B8" } },
              xAxis: { type: "category", data: (d?.dates as string[] | undefined) ?? [] },
              yAxis: { type: "value", axisLabel: { formatter: "{value}%" } },
              series: ((d?.series as Array<{ symbol: string; values: number[] }> | undefined) ?? []).map((s) => ({
                name: s.symbol,
                type: "line",
                showSymbol: false,
                data: s.values ?? [],
              })),
            }}
          />
        </div>
      ) : null}

      {/* 3. FORMULA CHART */}
      {!loading && tab === "formula" && d ? (
        <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={formulaInput}
              onChange={(e) => setFormulaInput(e.target.value.toUpperCase())}
              className="h-8 w-64 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px]"
            />
            {["XAUUSD/XAGUSD", "USTEC/SPX500", "BTCUSD/ETHUSD"].map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setFormulaInput(preset)}
                className="h-7 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 font-mono text-[11px] hover:border-[var(--accent-blue)]"
              >
                {preset}
              </button>
            ))}
            <span className="ml-auto font-mono text-[12px] font-semibold text-[var(--text-primary)] tabular-nums">
              {d.expression}: {d.last_value} ({(Number(d.change_pct) || 0) >= 0 ? "+" : ""}{d.change_pct ?? 0}%)
            </span>
          </div>
          <EChartBox
            height={340}
            option={{
              xAxis: {
                type: "category",
                data: ((d?.bars as Array<{ timestamp: number }> | undefined) ?? []).map((b) =>
                  new Date(b.timestamp).toISOString().slice(5, 16).replace("T", " "),
                ),
              },
              yAxis: { type: "value", scale: true },
              series: [
                {
                  type: "candlestick",
                  itemStyle: { color: "#10B981", color0: "#F43F5E", borderColor: "#10B981", borderColor0: "#F43F5E" },
                  data: ((d?.bars as Array<{ open: number; close: number; low: number; high: number }> | undefined) ?? []).map((b) => [
                    b.open,
                    b.close,
                    b.low,
                    b.high,
                  ]),
                },
              ],
            }}
          />
        </div>
      ) : null}

      {/* 4. FXC 9x9 */}
      {!loading && tab === "fxc" && d ? (
        <div className="space-y-3">
          <div className="flex items-center gap-1.5">
            {["15m", "1h", "4h", "24h"].map((tf) => (
              <button
                key={tf}
                type="button"
                onClick={() => setFxcTf(tf)}
                className={`h-7 rounded-[4px] border px-2.5 font-mono text-[11px] ${
                  fxcTf === tf ? "border-[var(--accent-blue)] bg-[var(--accent-blue)] text-white" : "border-[var(--border-subtle)] bg-[var(--bg-panel)]"
                }`}
              >
                {tf}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 lg:col-span-4">
              <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-muted)]">Индекс силы валют + XAU</div>
              <div className="space-y-2">
                {(d.strength as Array<{ currency: string; strength: number; change_pct: number }>).map((s) => (
                  <div key={s.currency} className="space-y-0.5 font-mono text-[11px] tabular-nums">
                    <div className="flex justify-between">
                      <span className="font-semibold">{s.currency}</span>
                      <span className={s.change_pct >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}>
                        {s.strength.toFixed(1)} ({s.change_pct >= 0 ? "+" : ""}{s.change_pct}%)
                      </span>
                    </div>
                    <div className="h-1.5 w-full rounded-[2px] bg-[var(--bg-canvas)]">
                      <div
                        className="h-full rounded-[2px]"
                        style={{ width: `${s.strength}%`, backgroundColor: s.strength >= 50 ? "#10B981" : "#F43F5E" }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
            <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 lg:col-span-8">
              <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-muted)]">Матрица кросс-курсов 9×9</div>
              <table className="w-full text-center font-mono text-[10px] tabular-nums">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] text-[var(--text-muted)]">
                    <th className="py-1 text-left">Base\Quote</th>
                    {(d.currencies as string[]).map((c) => <th key={c} className="py-1">{c}</th>)}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {(d.matrix as Array<{ base: string; rates: Record<string, { rate: number; change_pct: number }> }>).map((row) => (
                    <tr key={row.base}>
                      <td className="py-1.5 text-left font-semibold text-[var(--accent-blue)]">{row.base}</td>
                      {(d.currencies as string[]).map((q) => {
                        const cell = row.rates[q];
                        return (
                          <td
                            key={q}
                            className={`py-1.5 ${row.base === q ? "text-[var(--text-muted)]" : cell.change_pct >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}`}
                          >
                            {row.base === q ? "—" : cell.rate}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : null}

      {/* 5. RRG */}
      {!loading && tab === "rrg" && d ? (
        <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
          <div className="flex items-center gap-2">
            {(["sp500", "crypto"] as const).map((u) => (
              <button
                key={u}
                type="button"
                onClick={() => setRrgUniverse(u)}
                className={`h-7 rounded-[4px] border px-2.5 text-[11px] font-medium ${
                  rrgUniverse === u ? "border-[var(--accent-blue)] bg-[var(--accent-blue)] text-white" : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]"
                }`}
              >
                {u === "sp500" ? "Сектора S&P 500 (vs SPY)" : "Топ Крипта (vs BTC)"}
              </button>
            ))}
          </div>
          <EChartBox
            height={380}
            option={{
              xAxis: { type: "value", name: "RS-Ratio", min: 94, max: 106 },
              yAxis: { type: "value", name: "RS-Momentum", min: 94, max: 106 },
              series: (d.nodes as Array<{ symbol: string; quadrant: string; tail: Array<{ rs_ratio: number; rs_momentum: number }> }>).map((n) => ({
                name: `${n.symbol} (${n.quadrant})`,
                type: "line",
                symbolSize: 7,
                lineStyle: { width: 2 },
                data: n.tail.map((pt) => [pt.rs_ratio, pt.rs_momentum]),
              })),
            }}
          />
        </div>
      ) : null}

      {/* 6. WEI / GLCO */}
      {!loading && tab === "wei" && d ? (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="text-[10px] uppercase text-[var(--text-muted)]">Gold / Silver Ratio</div>
              <div className="mt-1 font-mono text-[20px] font-bold text-[var(--accent-amber)] tabular-nums">
                {d.spreads.gold_silver_ratio}×
              </div>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="text-[10px] uppercase text-[var(--text-muted)]">Brent – WTI Spread ($)</div>
              <div className="mt-1 font-mono text-[20px] font-bold text-[var(--text-primary)] tabular-nums">
                {formatUsd(d.spreads.brent_wti_spread_usd)}
              </div>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-muted)]">Мировые индексы (WEI)</div>
              <table className="w-full font-mono text-[11px] tabular-nums">
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {(d.indices as Array<{ symbol: string; name: string; price: number; change_pct: number; ytd_pct: number }>).map((i) => (
                    <tr
                      key={i.symbol}
                      onContextMenu={(e) =>
                        openMenu(
                          e,
                          buildAssetContextMenu({
                            symbol: i.symbol,
                            price: i.price,
                            navigate: (to, s) => void navigate({ to: to as never, search: s as never }),
                          }),
                          i.symbol,
                        )
                      }
                    >
                      <td className="py-1.5 font-semibold text-[var(--accent-blue)]">{i.symbol}</td>
                      <td className="py-1.5 font-sans">{i.name}</td>
                      <td className="py-1.5 text-right">{i.price.toLocaleString()}</td>
                      <td className={`py-1.5 text-right ${i.change_pct >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}`}>
                        {i.change_pct >= 0 ? "+" : ""}{i.change_pct}%
                      </td>
                      <td className="py-1.5 text-right text-[var(--text-muted)]">YTD {i.ytd_pct}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-muted)]">Сырьевая доска (GLCO)</div>
              <table className="w-full font-mono text-[11px] tabular-nums">
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {(d.commodities as Array<{ symbol: string; name: string; price: number; change_pct: number; unit: string }>).map((c) => (
                    <tr key={c.symbol}>
                      <td className="py-1.5 font-semibold text-[var(--accent-amber)]">{c.symbol}</td>
                      <td className="py-1.5 font-sans">{c.name}</td>
                      <td className="py-1.5 text-right">${c.price.toLocaleString()}</td>
                      <td className={`py-1.5 text-right ${c.change_pct >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}`}>
                        {c.change_pct >= 0 ? "+" : ""}{c.change_pct}%
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : null}

      {/* 7. FA / RV */}
      {!loading && tab === "farv" && d ? (
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={symbolInput}
              onChange={(e) => setSymbolInput(e.target.value.toUpperCase())}
              className="h-8 w-32 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px]"
            />
            <span className="text-[11px] text-[var(--text-muted)]">{d.source} — Квартальная выручка/EPS (10Q) и Сравнение конкурентов (RV)</span>
          </div>
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
            <EChartBox
              height={240}
              option={{
                legend: { top: 0, textStyle: { color: "#94A3B8" } },
                xAxis: { type: "category", data: (d.quarters as Array<{ quarter: string }>).map((q) => q.quarter) },
                yAxis: [{ type: "value", name: "Rev ($B)" }, { type: "value", name: "EPS ($)" }],
                series: [
                  { name: "Revenue ($B)", type: "bar", itemStyle: { color: "#3B82F6" }, data: (d.quarters as Array<{ revenue_b: number }>).map((q) => q.revenue_b) },
                  { name: "EPS ($)", type: "line", yAxisIndex: 1, itemStyle: { color: "#10B981" }, data: (d.quarters as Array<{ eps_usd: number }>).map((q) => q.eps_usd) },
                ],
              }}
            />
          </div>
          <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
            <table className="w-full font-mono text-[11px] tabular-nums">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] text-[10px] text-[var(--text-muted)]">
                  <th className="py-1.5 text-left">Тикер</th>
                  <th className="py-1.5 text-right">P/E</th>
                  <th className="py-1.5 text-right">Fwd P/E</th>
                  <th className="py-1.5 text-right">EV/EBITDA</th>
                  <th className="py-1.5 text-right">ROE %</th>
                  <th className="py-1.5 text-right">Debt/Eq</th>
                  <th className="py-1.5 text-right">Rev Growth</th>
                  <th className="py-1.5 text-right">FCF Margin</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {(d.peers as Array<Record<string, any>>).map((p) => (
                  <tr key={p.symbol}>
                    <td className="py-1.5 font-semibold text-[var(--accent-blue)]">{p.symbol}</td>
                    <td className="py-1.5 text-right">{p.pe_ratio}</td>
                    <td className="py-1.5 text-right">{p.forward_pe}</td>
                    <td className="py-1.5 text-right">{p.ev_ebitda}</td>
                    <td className="py-1.5 text-right">{p.roe_pct}%</td>
                    <td className="py-1.5 text-right">{p.debt_equity}</td>
                    <td className="py-1.5 text-right text-[var(--bull)]">+{p.revenue_growth_pct}%</td>
                    <td className="py-1.5 text-right">{p.fcf_margin_pct}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {/* 8. OMON / OVDV / CRYPTO GEX */}
      {!loading && tab === "gex" && d ? (
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            {(["BTC", "ETH"] as const).map((a) => (
              <button
                key={a}
                type="button"
                onClick={() => setGexAsset(a)}
                className={`h-7 rounded-[4px] border px-3 font-mono text-[11px] font-semibold ${
                  gexAsset === a ? "border-[var(--accent-blue)] bg-[var(--accent-blue)] text-white" : "border-[var(--border-subtle)] bg-[var(--bg-panel)]"
                }`}
              >
                {a} Options & GEX (Deribit)
              </button>
            ))}
            <button
              type="button"
              onClick={() => void navigate({ to: `/markets/${gexAsset}USD` as never })}
              className="ml-auto h-7 rounded-[4px] border border-[var(--accent-blue)] px-2.5 text-[11px] text-[var(--accent-blue)] hover:bg-[var(--accent-blue)] hover:text-white"
            >
              Открыть {gexAsset}USD со слоем GEX →
            </button>
          </div>
          <div className="grid grid-cols-2 gap-2 lg:grid-cols-5">
            {[
              { label: "Spot", val: formatUsd(d.spot_usd) },
              { label: "Zero-Gamma", val: formatUsd(d.zero_gamma_usd) },
              { label: "Call Wall", val: formatUsd(d.call_wall_usd) },
              { label: "Put Wall", val: formatUsd(d.put_wall_usd) },
              { label: "Max Pain / 25D Skew", val: `${formatUsd(d.max_pain_usd)} · ${d.skew_25d}%` },
            ].map((k) => (
              <div key={k.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2.5">
                <div className="text-[10px] uppercase text-[var(--text-muted)]">{k.label}</div>
                <div className="mt-0.5 font-mono text-[14px] font-bold text-[var(--text-primary)] tabular-nums">{k.val}</div>
              </div>
            ))}
          </div>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 lg:col-span-7">
              <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-muted)]">Gamma Exposure (Net GEX $M по страйкам)</div>
              <EChartBox
                height={260}
                option={{
                  xAxis: { type: "category", data: (d.chain as Array<{ strike: number }>).map((c) => `$${c.strike}`) },
                  yAxis: { type: "value", name: "$M" },
                  series: [
                    {
                      type: "bar",
                      data: (d.chain as Array<{ net_gex_m: number }>).map((c) => ({
                        value: c.net_gex_m,
                        itemStyle: { color: c.net_gex_m >= 0 ? "#10B981" : "#F43F5E" },
                      })),
                    },
                  ],
                }}
              />
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 lg:col-span-5">
              <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-muted)]">Term Structure IV (7D..180D)</div>
              <EChartBox
                height={260}
                option={{
                  xAxis: { type: "category", data: (d.term_structure as Array<{ tenor: string }>).map((t) => t.tenor) },
                  yAxis: { type: "value", name: "IV %" },
                  series: [
                    {
                      type: "line",
                      smooth: true,
                      itemStyle: { color: "#3B82F6" },
                      data: (d.term_structure as Array<{ atm_iv: number }>).map((t) => t.atm_iv),
                    },
                  ],
                }}
              />
            </div>
          </div>
        </div>
      ) : null}

      {/* 9. MARKET LEVELS */}
      {!loading && tab === "levels" && d ? (
        <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={symbolInput}
              onChange={(e) => setSymbolInput(e.target.value.toUpperCase())}
              className="h-8 w-36 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px]"
            />
            <span className="font-mono text-[12px] text-[var(--text-secondary)]">
              RSI(14): {d.rsi_14} · Divergence: {d.rsi_divergence} · Squeeze: {d.volatility_squeeze ? "ACTIVE" : "OFF"} (BB {d.bb_width_pct}%)
            </span>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[
              ["PDH / PDL", `${d.pdh} / ${d.pdl}`],
              ["PWH / PWL", `${d.pwh} / ${d.pwl}`],
              ["Asia Range", `${d.asia_high} / ${d.asia_low}`],
              ["Session VWAP", `${d.vwap}`],
              ["VWAP ±1σ", `${d.vwap_plus_1s} / ${d.vwap_minus_1s}`],
              ["VWAP ±2σ", `${d.vwap_plus_2s} / ${d.vwap_minus_2s}`],
              ["VPVR POC", `${d.vpvr_poc}`],
              ["VPVR VAH / VAL", `${d.vpvr_vah} / ${d.vpvr_val}`],
            ].map(([lbl, val]) => (
              <div key={lbl} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5">
                <div className="text-[10px] uppercase text-[var(--text-muted)]">{lbl}</div>
                <div className="mt-0.5 font-mono text-[13px] font-semibold text-[var(--text-primary)] tabular-nums">{val}</div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* 10. FX CARRY TRADE MATRIX */}
      {!loading && tab === "carry" && d ? (
        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
          <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-muted)]">
            Матрица Керри-трейда (Rate A − Rate B · {d.source})
          </div>
          <table className="w-full font-mono text-[11px] tabular-nums">
            <thead>
              <tr className="border-b border-[var(--border-subtle)] text-[10px] text-[var(--text-muted)]">
                <th className="py-1.5 text-left">Пара</th>
                <th className="py-1.5 text-right">Ставка A %</th>
                <th className="py-1.5 text-right">Ставка B %</th>
                <th className="py-1.5 text-right">Дифференциал %</th>
                <th className="py-1.5 text-right">Направление</th>
                <th className="py-1.5 text-right">Оценка Swap/день (1 лот)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {(d.pairs as Array<Record<string, any>>).map((p) => (
                <tr key={p.pair}>
                  <td className="py-1.5 font-semibold text-[var(--accent-blue)]">{p.pair}</td>
                  <td className="py-1.5 text-right">{p.base_rate_pct.toFixed(2)}%</td>
                  <td className="py-1.5 text-right">{p.quote_rate_pct.toFixed(2)}%</td>
                  <td className={`py-1.5 text-right font-semibold ${p.differential_pct >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}`}>
                    {p.differential_pct >= 0 ? "+" : ""}{p.differential_pct.toFixed(2)}%
                  </td>
                  <td className="py-1.5 text-right">{p.direction_bias}</td>
                  <td className="py-1.5 text-right">{formatUsd(p.est_daily_swap_usd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {/* 11. MULTI-FACTOR SCREENER */}
      {!loading && tab === "screener" && d ? (
        <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
          <div className="flex flex-wrap items-center gap-3 text-[11px]">
            <label className="flex items-center gap-1.5">
              <span>RSI ≥</span>
              <input
                type="number"
                value={scrRsiMin}
                onChange={(e) => setScrRsiMin(e.target.value)}
                placeholder="50"
                className="h-7 w-16 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 font-mono"
              />
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input type="checkbox" checked={scrAboveEma} onChange={(e) => setScrAboveEma(e.target.checked)} />
              <span>Выше EMA200</span>
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input type="checkbox" checked={scrSqueeze} onChange={(e) => setScrSqueeze(e.target.checked)} />
              <span>Bollinger Squeeze</span>
            </label>
            <div className="ml-auto flex items-center gap-1.5">
              <input
                type="text"
                value={presetName}
                onChange={(e) => setPresetName(e.target.value)}
                placeholder="Название пресета…"
                className="h-7 w-40 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 text-[11px]"
              />
              <button
                type="button"
                onClick={() => {
                  if (!presetName.trim()) return;
                  void apiRequest("/pro-analytics/screener/presets", {
                    method: "POST",
                    body: JSON.stringify({
                      name: presetName.trim(),
                      filters: { rsi_min: scrRsiMin || null, above_ema200: scrAboveEma, bb_squeeze: scrSqueeze },
                      auto_alert: true,
                    }),
                  }).then(() => {
                    notify.success("Пресет скринера сохранён", "Авто-алерт включён");
                    setPresetName("");
                  });
                }}
                className="h-7 rounded-[4px] bg-[var(--accent-blue)] px-2.5 text-[11px] font-medium text-white"
              >
                Сохранить пресет
              </button>
            </div>
          </div>
          <table className="w-full font-mono text-[11px] tabular-nums">
            <thead>
              <tr className="border-b border-[var(--border-subtle)] text-[10px] text-[var(--text-muted)]">
                <th className="py-1.5 text-left">Тикер</th>
                <th className="py-1.5 text-right">Цена ($)</th>
                <th className="py-1.5 text-right">RSI</th>
                <th className="py-1.5 text-right">RVOL</th>
                <th className="py-1.5 text-right">ATR %</th>
                <th className="py-1.5 text-right">P/E</th>
                <th className="py-1.5 text-right">Div %</th>
                <th className="py-1.5 text-right">Short Vol %</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {(d.items as Array<Record<string, any>>).map((row) => (
                <tr key={row.symbol}>
                  <td className="py-1.5 font-semibold text-[var(--accent-blue)]">{row.symbol}</td>
                  <td className="py-1.5 text-right">{formatUsd(row.price)}</td>
                  <td className="py-1.5 text-right">{row.rsi}</td>
                  <td className="py-1.5 text-right">{row.rvol}×</td>
                  <td className="py-1.5 text-right">{row.atr_pct}%</td>
                  <td className="py-1.5 text-right">{row.pe || "—"}</td>
                  <td className="py-1.5 text-right">{row.div_yield_pct}%</td>
                  <td className="py-1.5 text-right">{row.short_vol_pct}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {/* 12. RISK BUDGET / KELLY / PLAYBOOK / MULTI-EA / PORT RISK */}
      {!loading && tab === "risk" && riskBundle ? (
        <div className="space-y-3">
          {riskBundle.budget ? (
            <div className="grid grid-cols-2 gap-2 lg:grid-cols-5">
              {[
                { label: "Max Trailing DD", val: `${(riskBundle.budget as any).max_trailing_dd_pct}%` },
                { label: "Consistency Score", val: `${(riskBundle.budget as any).consistency_score_pct}%` },
                { label: "Kelly / Half-Kelly", val: `${(riskBundle.budget as any).overall_kelly_pct}% / ${(riskBundle.budget as any).overall_half_kelly_pct}%` },
                { label: "Risk of Ruin (10k MC)", val: `${(riskBundle.budget as any).risk_of_ruin_pct}%` },
                { label: "Стоимость ошибок", val: formatUsd((riskBundle.playbook as any)?.total_mistake_cost_usd ?? 0) },
              ].map((k) => (
                <div key={k.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2.5">
                  <div className="text-[10px] uppercase text-[var(--text-muted)]">{k.label}</div>
                  <div className="mt-0.5 font-mono text-[15px] font-bold text-[var(--text-primary)] tabular-nums">{k.val}</div>
                </div>
              ))}
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-muted)]">
                Trade Playbook Analytics (Сетапы и Аудит ошибок)
              </div>
              <table className="w-full font-mono text-[11px] tabular-nums">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] text-[10px] text-[var(--text-muted)]">
                    <th className="py-1 text-left">Тег / Сетап</th>
                    <th className="py-1 text-right">Сделок</th>
                    <th className="py-1 text-right">WinRate</th>
                    <th className="py-1 text-right">Avg R</th>
                    <th className="py-1 text-right">Net PnL ($)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {(((riskBundle.playbook as any)?.setups ?? []) as Array<Record<string, any>>).map((s) => (
                    <tr key={s.tag}>
                      <td className="py-1 font-sans">{s.tag}</td>
                      <td className="py-1 text-right">{s.deals_count}</td>
                      <td className="py-1 text-right">{s.winrate_pct}%</td>
                      <td className="py-1 text-right">{s.avg_r}R</td>
                      <td className={`py-1 text-right ${s.net_pnl_usd >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}`}>
                        {formatUsd(s.net_pnl_usd)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-muted)]">
                PORT RISK — Факторная экспозиция открытых позиций MT5
              </div>
              {(((riskBundle.portRisk as any)?.factor_exposure ?? []) as Array<Record<string, any>>).length === 0 ? (
                <div className="py-6 text-center text-[11px] text-[var(--text-muted)]">
                  Нет открытых позиций MT5 в выбранной среде.
                </div>
              ) : (
                <div className="space-y-1.5 font-mono text-[11px] tabular-nums">
                  {(((riskBundle.portRisk as any)?.factor_exposure ?? []) as Array<Record<string, any>>).map((f) => (
                    <div key={f.factor} className="flex justify-between">
                      <span>{f.factor}</span>
                      <span>{formatUsd(f.net_usd)} ({f.share_pct}%)</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {contextMenuNode}
    </div>
  );
}
