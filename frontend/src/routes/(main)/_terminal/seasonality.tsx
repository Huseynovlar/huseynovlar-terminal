import { useEffect, useMemo, useState } from "react";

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
import { AssetLogo } from "@/framework/components/AssetLogo";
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

function safeNum(val: unknown, fallback = 0): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function safeFmtTs(ts: unknown): string {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "—";
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toISOString().slice(5, 16).replace("T", " ");
}

function ProQuantHubPage() {
  const navigate = useNavigate();
  const search = Route.useSearch();
  const tab = search.tab;
  const { openMenu, contextMenuNode } = useContextMenu();

  // Per-tab isolated data cache so switching tabs NEVER leaks old shapes into the new tab
  const [tabData, setTabData] = useState<Partial<Record<QuantTab, Record<string, any>>>>({});
  const [loading, setLoading] = useState(false);
  const [riskBundle, setRiskBundle] = useState<{
    budget?: Record<string, any> | null;
    playbook?: Record<string, any> | null;
    multiEa?: Record<string, any> | null;
    portRisk?: Record<string, any> | null;
  }>({});

  // Local input states (NEVER unmounted during loading!) + debounced applied states
  const [symbolInput, setSymbolInput] = useState(search.symbol);
  const [appliedSymbol, setAppliedSymbol] = useState(search.symbol);
  const [compInput, setCompInput] = useState(search.symbols);
  const [appliedComp, setAppliedComp] = useState(search.symbols);
  const [formulaInput, setFormulaInput] = useState(search.expr);
  const [appliedFormula, setAppliedFormula] = useState(search.expr);
  const [scrRsiMin, setScrRsiMin] = useState("");
  const [appliedRsiMin, setAppliedRsiMin] = useState("");

  const [fxcTf, setFxcTf] = useState("1h");
  const [rrgUniverse, setRrgUniverse] = useState<"sp500" | "crypto">("sp500");
  const [gexAsset, setGexAsset] = useState<"BTC" | "ETH">("BTC");
  const [scrAboveEma, setScrAboveEma] = useState(true);
  const [scrSqueeze, setScrSqueeze] = useState(false);
  const [presetName, setPresetName] = useState("");

  // Interactive Kelly Calculator state (seeded from DB budget if available)
  const [kellyWinRate, setKellyWinRate] = useState("56");
  const [kellyPayoff, setKellyPayoff] = useState("1.8");
  const [kellyDdLimit, setKellyDdLimit] = useState("10");

  // Debounce text inputs so typing & Ctrl+V / ⌘V paste never interrupt focus
  useEffect(() => {
    const id = window.setTimeout(() => {
      if (symbolInput.trim()) setAppliedSymbol(symbolInput.trim().toUpperCase());
    }, 450);
    return () => window.clearTimeout(id);
  }, [symbolInput]);

  useEffect(() => {
    const id = window.setTimeout(() => {
      if (compInput.trim()) setAppliedComp(compInput.trim().toUpperCase());
    }, 450);
    return () => window.clearTimeout(id);
  }, [compInput]);

  useEffect(() => {
    const id = window.setTimeout(() => {
      if (formulaInput.trim()) setAppliedFormula(formulaInput.trim().toUpperCase());
    }, 450);
    return () => window.clearTimeout(id);
  }, [formulaInput]);

  useEffect(() => {
    const id = window.setTimeout(() => {
      setAppliedRsiMin(scrRsiMin.trim());
    }, 450);
    return () => window.clearTimeout(id);
  }, [scrRsiMin]);

  const setTab = (next: QuantTab) => {
    void navigate({ to: "/seasonality", search: { ...search, tab: next }, replace: true });
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);

    const run = async () => {
      try {
        if (tab === "seasonality") {
          const res = await apiRequest<Record<string, any>>(
            `/pro-analytics/seasonality?symbol=${encodeURIComponent(appliedSymbol || "XAUUSD")}&years=10`,
          );
          if (!cancelled) setTabData((prev) => ({ ...prev, seasonality: res }));
        } else if (tab === "comp") {
          const res = await apiRequest<Record<string, any>>(
            `/pro-analytics/comp?symbols=${encodeURIComponent(appliedComp || "XAUUSD,SPY,BTCUSD")}&points=90`,
          );
          if (!cancelled) setTabData((prev) => ({ ...prev, comp: res }));
        } else if (tab === "formula") {
          const res = await apiRequest<Record<string, any>>(
            `/pro-analytics/formula?expr=${encodeURIComponent(appliedFormula || "XAUUSD/XAGUSD")}&tf=H1&bars=120`,
          );
          if (!cancelled) setTabData((prev) => ({ ...prev, formula: res }));
        } else if (tab === "fxc") {
          const res = await apiRequest<Record<string, any>>(`/pro-analytics/fxc?tf=${fxcTf}`);
          if (!cancelled) setTabData((prev) => ({ ...prev, fxc: res }));
        } else if (tab === "rrg") {
          const res = await apiRequest<Record<string, any>>(`/pro-analytics/rrg?universe=${rrgUniverse}&tail=5`);
          if (!cancelled) setTabData((prev) => ({ ...prev, rrg: res }));
        } else if (tab === "wei") {
          const res = await apiRequest<Record<string, any>>("/pro-analytics/wei-glco");
          if (!cancelled) setTabData((prev) => ({ ...prev, wei: res }));
        } else if (tab === "farv") {
          const res = await apiRequest<Record<string, any>>(
            `/pro-analytics/fa-rv?symbol=${encodeURIComponent(appliedSymbol || "AAPL")}`,
          );
          if (!cancelled) setTabData((prev) => ({ ...prev, farv: res }));
        } else if (tab === "gex") {
          const res = await apiRequest<Record<string, any>>(`/pro-analytics/options/gex?underlying=${gexAsset}`);
          if (!cancelled) setTabData((prev) => ({ ...prev, gex: res }));
        } else if (tab === "levels") {
          const res = await apiRequest<Record<string, any>>(
            `/pro-analytics/market-levels?symbol=${encodeURIComponent(appliedSymbol || "XAUUSD")}`,
          );
          if (!cancelled) setTabData((prev) => ({ ...prev, levels: res }));
        } else if (tab === "carry") {
          const res = await apiRequest<Record<string, any>>("/pro-analytics/fx-carry");
          if (!cancelled) setTabData((prev) => ({ ...prev, carry: res }));
        } else if (tab === "screener") {
          const qs = new URLSearchParams();
          if (appliedRsiMin) qs.set("rsi_min", appliedRsiMin);
          if (scrAboveEma) qs.set("above_ema200", "true");
          if (scrSqueeze) qs.set("bb_squeeze", "true");
          const res = await apiRequest<Record<string, any>>(`/pro-analytics/screener?${qs.toString()}`);
          if (!cancelled) setTabData((prev) => ({ ...prev, screener: res }));
        } else if (tab === "risk") {
          const [budgetR, playbookR, multiEaR, portRiskR] = await Promise.allSettled([
            apiRequest<Record<string, any>>("/pro-analytics/risk-budget?env=live"),
            apiRequest<Record<string, any>>("/pro-analytics/playbook?env=live"),
            apiRequest<Record<string, any>>("/pro-analytics/multi-ea-drawdown?env=live"),
            apiRequest<Record<string, any>>("/pro-analytics/port-risk?env=live"),
          ]);
          if (!cancelled) {
            setRiskBundle({
              budget: budgetR.status === "fulfilled" ? budgetR.value : null,
              playbook: playbookR.status === "fulfilled" ? playbookR.value : null,
              multiEa: multiEaR.status === "fulfilled" ? multiEaR.value : null,
              portRisk: portRiskR.status === "fulfilled" ? portRiskR.value : null,
            });
          }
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
  }, [tab, appliedSymbol, appliedComp, appliedFormula, fxcTf, rrgUniverse, gexAsset, appliedRsiMin, scrAboveEma, scrSqueeze]);

  const d = tabData[tab] ?? null;

  // Interactive Kelly calculations
  const kellyCalc = useMemo(() => {
    const p = Math.min(0.99, Math.max(0.01, (Number(kellyWinRate) || 50) / 100));
    const q = 1 - p;
    const b = Math.max(0.1, Number(kellyPayoff) || 1.5);
    const ddLimit = Math.min(80, Math.max(1, Number(kellyDdLimit) || 10));
    const fullKelly = Math.max(0, (p * b - q) / b);
    const fullPct = fullKelly * 100;
    const halfPct = fullPct / 2;
    const quarterPct = fullPct / 4;
    const edge = p * b - q;
    const riskPerTrade = Math.min(halfPct || 1, ddLimit / 5);
    const unitsToRuin = Math.max(1, ddLimit / Math.max(0.25, riskPerTrade));
    const ror =
      edge <= 0
        ? 100
        : Math.min(100, Math.max(0, Math.pow((1 - edge / b) / (1 + edge / b), unitsToRuin) * 100));

    // Expected geometric growth curve across leverage fractions 0%..2*FullKelly
    const maxF = Math.max(0.1, Math.min(0.8, fullKelly * 2 || 0.25));
    const points: Array<[number, number]> = [];
    for (let i = 0; i <= 20; i++) {
      const f = (maxF * i) / 20;
      const g = p * Math.log(Math.max(1e-6, 1 + f * b)) + q * Math.log(Math.max(1e-6, 1 - f));
      points.push([Number((f * 100).toFixed(1)), Number((g * 100).toFixed(3))]);
    }
    return {
      fullPct,
      halfPct,
      quarterPct,
      riskPerTrade,
      ror,
      expectancyR: edge,
      points,
    };
  }, [kellyWinRate, kellyPayoff, kellyDdLimit]);

  const openMarket = (symbol: string) => {
    if (!symbol) return;
    void navigate({ to: "/markets/$symbol" as never, params: { symbol: symbol.toUpperCase() } as never });
  };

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
        badge="12 модулей · /ws/quant"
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

      {/* Persistent Control Bar OUTSIDE loading state so <input> NEVER unmounts or loses focus */}
      {(tab === "seasonality" || tab === "farv" || tab === "levels") ? (
        <div className="flex flex-wrap items-center gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2">
          <span className="text-[11px] text-[var(--text-muted)]">Тикер:</span>
          <input
            type="text"
            value={symbolInput}
            onChange={(e) => setSymbolInput(e.target.value.toUpperCase())}
            onKeyDown={(e) => {
              if (e.key === "Enter" && symbolInput.trim()) setAppliedSymbol(symbolInput.trim().toUpperCase());
            }}
            placeholder="XAUUSD"
            className="h-8 w-36 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
          />
          <button
            type="button"
            onClick={() => {
              if (symbolInput.trim()) setAppliedSymbol(symbolInput.trim().toUpperCase());
            }}
            className="ht-pressable h-8 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--accent-blue)] px-2.5 text-[11px] font-medium text-white"
          >
            Применить
          </button>
          <div className="flex flex-wrap items-center gap-1">
            {(tab === "farv" ? ["AAPL", "NVDA", "MSFT", "TSLA", "SPY"] : ["XAUUSD", "USTEC", "BTCUSD", "EURUSD", "USOIL"]).map((sym) => (
              <button
                key={sym}
                type="button"
                onClick={() => {
                  setSymbolInput(sym);
                  setAppliedSymbol(sym);
                }}
                className="h-7 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 font-mono text-[10.5px] text-[var(--text-secondary)] hover:border-[var(--accent-blue)] hover:text-[var(--text-primary)]"
              >
                {sym}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {tab === "comp" ? (
        <div className="flex flex-wrap items-center gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2">
          <span className="text-[11px] text-[var(--text-muted)]">Тикеры (до 5):</span>
          <input
            type="text"
            value={compInput}
            onChange={(e) => setCompInput(e.target.value.toUpperCase())}
            onKeyDown={(e) => {
              if (e.key === "Enter" && compInput.trim()) setAppliedComp(compInput.trim().toUpperCase());
            }}
            placeholder="XAUUSD,SPY,BTCUSD"
            className="h-8 w-72 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
          />
          <button
            type="button"
            onClick={() => {
              if (compInput.trim()) setAppliedComp(compInput.trim().toUpperCase());
            }}
            className="ht-pressable h-8 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--accent-blue)] px-2.5 text-[11px] font-medium text-white"
          >
            Сравнить
          </button>
        </div>
      ) : null}

      {tab === "formula" ? (
        <div className="flex flex-wrap items-center gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2">
          <span className="text-[11px] text-[var(--text-muted)]">Формула:</span>
          <input
            type="text"
            value={formulaInput}
            onChange={(e) => setFormulaInput(e.target.value.toUpperCase())}
            onKeyDown={(e) => {
              if (e.key === "Enter" && formulaInput.trim()) setAppliedFormula(formulaInput.trim().toUpperCase());
            }}
            placeholder="XAUUSD/XAGUSD"
            className="h-8 w-64 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
          />
          <button
            type="button"
            onClick={() => {
              if (formulaInput.trim()) setAppliedFormula(formulaInput.trim().toUpperCase());
            }}
            className="ht-pressable h-8 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--accent-blue)] px-2.5 text-[11px] font-medium text-white"
          >
            Построить
          </button>
          {["XAUUSD/XAGUSD", "ETHUSD/BTCUSD", "USTEC/SPX", "USOIL-UKOIL"].map((preset) => (
            <button
              key={preset}
              type="button"
              onClick={() => {
                setFormulaInput(preset);
                setAppliedFormula(preset);
              }}
              className="h-7 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 font-mono text-[10.5px] text-[var(--text-secondary)] hover:border-[var(--accent-blue)]"
            >
              {preset}
            </button>
          ))}
        </div>
      ) : null}

      {tab === "screener" ? (
        <div className="flex flex-wrap items-center gap-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2 text-[11px]">
          <label className="flex items-center gap-1.5">
            <span>RSI ≥</span>
            <input
              type="number"
              value={scrRsiMin}
              onChange={(e) => setScrRsiMin(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") setAppliedRsiMin(scrRsiMin.trim());
              }}
              placeholder="50"
              className="h-7 w-16 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 font-mono text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
            />
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={scrAboveEma} onChange={(e) => setScrAboveEma(e.target.checked)} />
            <span>Выше EMA200</span>
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={scrSqueeze} onChange={(e) => setScrSqueeze(e.target.checked)} />
            <span>Bollinger Squeeze</span>
          </label>
          <div className="ml-auto flex items-center gap-1.5">
            <input
              type="text"
              value={presetName}
              onChange={(e) => setPresetName(e.target.value)}
              placeholder="Название пресета…"
              className="h-7 w-40 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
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
              className="ht-pressable h-7 rounded-[4px] bg-[var(--accent-blue)] px-2.5 text-[11px] font-medium text-white"
            >
              Сохранить пресет
            </button>
          </div>
        </div>
      ) : null}

      {loading && tab !== "risk" ? <TerminalSkeleton className="h-72 w-full" /> : null}

      {/* 1. SEASONALITY & SESSION EDGE */}
      {!loading && tab === "seasonality" && d ? (
        <div className="space-y-3">
          <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
            <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-muted)]">
              Матрица сезонности {appliedSymbol} ({d.years ?? 10} лет)
            </div>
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
                {((d?.grid as Array<{ year: number; months?: number[]; ytd_pct?: number }> | undefined) ?? []).map((row) => (
                  <tr key={row.year}>
                    <td className="py-1.5 text-left font-semibold">{row.year}</td>
                    {(row.months ?? []).map((val, idx) => {
                      const num = safeNum(val);
                      return (
                        <td
                          key={idx}
                          className="py-1.5"
                          style={{
                            color: num >= 0 ? "var(--bull)" : "var(--bear)",
                            backgroundColor: num >= 0 ? "var(--bull-bg)" : "var(--bear-bg)",
                          }}
                        >
                          {num >= 0 ? "+" : ""}{num.toFixed(1)}%
                        </td>
                      );
                    })}
                    <td className={`py-1.5 text-right font-semibold ${safeNum(row.ytd_pct) >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}`}>
                      {safeNum(row.ytd_pct) >= 0 ? "+" : ""}{safeNum(row.ytd_pct).toFixed(1)}%
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {Array.isArray(d?.session_edge) && d.session_edge.length > 0 ? (
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-muted)]">Session Edge (24ч UTC)</div>
              <EChartBox
                height={220}
                option={{
                  xAxis: { type: "category", data: (d.session_edge as Array<{ hour?: number }>).map((h) => `${h?.hour ?? 0}:00`) },
                  yAxis: { type: "value", name: "Avg Return %" },
                  series: [
                    {
                      type: "bar",
                      data: (d.session_edge as Array<{ avg_return_pct?: number }>).map((h) => {
                        const v = safeNum(h?.avg_return_pct);
                        return { value: v, itemStyle: { color: v >= 0 ? "#10B981" : "#F43F5E" } };
                      }),
                    },
                  ],
                }}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 2. COMP */}
      {!loading && tab === "comp" && d ? (
        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
          <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-muted)]">
            Нормализованное сравнение доходности (% от базы 0%)
          </div>
          <EChartBox
            height={360}
            option={{
              legend: { top: 0, textStyle: { color: "#94A3B8" } },
              xAxis: { type: "category", data: Array.isArray(d?.dates) ? d.dates : [] },
              yAxis: { type: "value", name: "%" },
              series: (Array.isArray(d?.series) ? d.series : []).map((s: any) => ({
                name: s?.symbol ?? "—",
                type: "line",
                smooth: true,
                showSymbol: false,
                data: Array.isArray(s?.values) ? s.values : [],
              })),
            }}
          />
        </div>
      ) : null}

      {/* 3. FORMULA CHART */}
      {!loading && tab === "formula" && d ? (
        <div className="space-y-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
          <div className="flex items-center justify-between font-mono text-[12px] tabular-nums">
            <span className="font-semibold text-[var(--text-primary)]">{d?.expression ?? appliedFormula}</span>
            <span className={safeNum(d?.change_pct) >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}>
              {d?.last_value ?? "—"} ({safeNum(d?.change_pct) >= 0 ? "+" : ""}{safeNum(d?.change_pct).toFixed(2)}%)
            </span>
          </div>
          <EChartBox
            height={340}
            option={{
              xAxis: {
                type: "category",
                data: (Array.isArray(d?.bars) ? d.bars : []).map((b: any) => safeFmtTs(b?.timestamp)),
              },
              yAxis: { type: "value", scale: true },
              series: [
                {
                  type: "candlestick",
                  itemStyle: { color: "#10B981", color0: "#F43F5E", borderColor: "#10B981", borderColor0: "#F43F5E" },
                  data: (Array.isArray(d?.bars) ? d.bars : []).map((b: any) => [
                    safeNum(b?.open),
                    safeNum(b?.close),
                    safeNum(b?.low),
                    safeNum(b?.high),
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
                {(Array.isArray(d?.strength) ? d.strength : []).map((s: any, idx: number) => {
                  const strVal = safeNum(s?.strength);
                  const chgVal = safeNum(s?.change_pct);
                  return (
                    <div key={s?.currency ?? idx} className="space-y-0.5 font-mono text-[11px] tabular-nums">
                      <div className="flex justify-between">
                        <span className="font-semibold">{s?.currency ?? "—"}</span>
                        <span className={chgVal >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}>
                          {strVal.toFixed(1)} ({chgVal >= 0 ? "+" : ""}{chgVal.toFixed(2)}%)
                        </span>
                      </div>
                      <div className="h-1.5 w-full rounded-[2px] bg-[var(--bg-canvas)]">
                        <div
                          className="h-full rounded-[2px]"
                          style={{ width: `${Math.min(100, Math.max(0, strVal))}%`, backgroundColor: strVal >= 50 ? "#10B981" : "#F43F5E" }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
            <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 lg:col-span-8">
              <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-muted)]">Матрица кросс-курсов 9×9</div>
              <table className="w-full text-center font-mono text-[10px] tabular-nums">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] text-[var(--text-muted)]">
                    <th className="py-1 text-left">Base\Quote</th>
                    {(Array.isArray(d?.currencies) ? d.currencies : []).map((c: string) => (
                      <th key={c} className="py-1">{c}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {(Array.isArray(d?.matrix) ? d.matrix : []).map((row: any, rIdx: number) => (
                    <tr key={row?.base ?? rIdx} className="hover:bg-[var(--bg-elevated)]/40">
                      <td className="py-1.5 text-left font-semibold text-[var(--accent-blue)]">{row?.base ?? "—"}</td>
                      {(Array.isArray(d?.currencies) ? d.currencies : []).map((q: string) => {
                        const cell = row?.rates?.[q];
                        const isDiag = row?.base === q || !cell;
                        return (
                          <td
                            key={q}
                            onClick={() => !isDiag && openMarket(`${row.base}${q}`)}
                            className={`py-1.5 ${
                              isDiag
                                ? "text-[var(--text-muted)]"
                                : safeNum(cell?.change_pct) >= 0
                                  ? "cursor-pointer text-[var(--bull)] hover:underline"
                                  : "cursor-pointer text-[var(--bear)] hover:underline"
                            }`}
                          >
                            {isDiag ? "—" : cell?.rate ?? "—"}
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
              series: (Array.isArray(d?.nodes) ? d.nodes : []).map((n: any) => ({
                name: `${n?.symbol ?? "—"} (${n?.quadrant ?? ""})`,
                type: "line",
                symbolSize: 7,
                lineStyle: { width: 2 },
                data: (Array.isArray(n?.tail) ? n.tail : []).map((pt: any) => [safeNum(pt?.rs_ratio, 100), safeNum(pt?.rs_momentum, 100)]),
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
                {d?.spreads?.gold_silver_ratio != null ? `${d.spreads.gold_silver_ratio}×` : "—"}
              </div>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="text-[10px] uppercase text-[var(--text-muted)]">Brent – WTI Spread ($)</div>
              <div className="mt-1 font-mono text-[20px] font-bold text-[var(--text-primary)] tabular-nums">
                {formatUsd(safeNum(d?.spreads?.brent_wti_spread_usd))}
              </div>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-muted)]">Мировые индексы (WEI)</div>
              <table className="w-full font-mono text-[11px] tabular-nums">
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {(Array.isArray(d?.indices) ? d.indices : []).map((i: any, idx: number) => (
                    <tr
                      key={i?.symbol ?? idx}
                      onClick={() => openMarket(i?.symbol)}
                      onContextMenu={(e) =>
                        openMenu(
                          e,
                          buildAssetContextMenu({
                            symbol: i?.symbol ?? "",
                            price: safeNum(i?.price),
                            navigate: (to, s) => void navigate({ to: to as never, search: s as never }),
                          }),
                          i?.symbol ?? "",
                        )
                      }
                      className="cursor-pointer hover:bg-[var(--bg-elevated)]"
                    >
                      <td className="py-1.5 font-semibold text-[var(--accent-blue)]">
                        <span className="inline-flex items-center gap-1.5">
                          <AssetLogo symbol={i?.symbol ?? ""} size={16} />
                          {i?.symbol ?? "—"}
                        </span>
                      </td>
                      <td className="py-1.5 font-sans">{i?.name ?? "—"}</td>
                      <td className="py-1.5 text-right">{safeNum(i?.price).toLocaleString()}</td>
                      <td className={`py-1.5 text-right ${safeNum(i?.change_pct) >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}`}>
                        {safeNum(i?.change_pct) >= 0 ? "+" : ""}{safeNum(i?.change_pct).toFixed(2)}%
                      </td>
                      <td className="py-1.5 text-right text-[var(--text-muted)]">YTD {safeNum(i?.ytd_pct).toFixed(1)}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-muted)]">Сырьевая доска (GLCO)</div>
              <table className="w-full font-mono text-[11px] tabular-nums">
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {(Array.isArray(d?.commodities) ? d.commodities : []).map((c: any, idx: number) => (
                    <tr
                      key={c?.symbol ?? idx}
                      onClick={() => openMarket(c?.symbol)}
                      className="cursor-pointer hover:bg-[var(--bg-elevated)]"
                    >
                      <td className="py-1.5 font-semibold text-[var(--accent-amber)]">
                        <span className="inline-flex items-center gap-1.5">
                          <AssetLogo symbol={c?.symbol ?? ""} size={16} />
                          {c?.symbol ?? "—"}
                        </span>
                      </td>
                      <td className="py-1.5 font-sans">{c?.name ?? "—"}</td>
                      <td className="py-1.5 text-right">${safeNum(c?.price).toLocaleString()}</td>
                      <td className={`py-1.5 text-right ${safeNum(c?.change_pct) >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}`}>
                        {safeNum(c?.change_pct) >= 0 ? "+" : ""}{safeNum(c?.change_pct).toFixed(2)}%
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
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
            <div className="mb-2 text-[11px] text-[var(--text-muted)]">
              {d?.source ?? "SEC XBRL"} — Квартальная выручка/EPS (10Q) и Сравнение конкурентов (RV)
            </div>
            <EChartBox
              height={240}
              option={{
                legend: { top: 0, textStyle: { color: "#94A3B8" } },
                xAxis: { type: "category", data: (Array.isArray(d?.quarters) ? d.quarters : []).map((q: any) => q?.quarter ?? "") },
                yAxis: [{ type: "value", name: "Rev ($B)" }, { type: "value", name: "EPS ($)" }],
                series: [
                  { name: "Revenue ($B)", type: "bar", itemStyle: { color: "#3B82F6" }, data: (Array.isArray(d?.quarters) ? d.quarters : []).map((q: any) => safeNum(q?.revenue_b)) },
                  { name: "EPS ($)", type: "line", yAxisIndex: 1, itemStyle: { color: "#10B981" }, data: (Array.isArray(d?.quarters) ? d.quarters : []).map((q: any) => safeNum(q?.eps_usd)) },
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
                {(Array.isArray(d?.peers) ? d.peers : []).map((p: any, idx: number) => (
                  <tr
                    key={p?.symbol ?? idx}
                    onClick={() => openMarket(p?.symbol)}
                    className="cursor-pointer hover:bg-[var(--bg-elevated)]"
                  >
                    <td className="py-1.5 font-semibold text-[var(--accent-blue)]">
                      <span className="inline-flex items-center gap-1.5">
                        <AssetLogo symbol={p?.symbol ?? ""} size={16} />
                        {p?.symbol ?? "—"}
                      </span>
                    </td>
                    <td className="py-1.5 text-right">{p?.pe_ratio ?? "—"}</td>
                    <td className="py-1.5 text-right">{p?.forward_pe ?? "—"}</td>
                    <td className="py-1.5 text-right">{p?.ev_ebitda ?? "—"}</td>
                    <td className="py-1.5 text-right">{p?.roe_pct != null ? `${p.roe_pct}%` : "—"}</td>
                    <td className="py-1.5 text-right">{p?.debt_equity ?? "—"}</td>
                    <td className="py-1.5 text-right text-[var(--bull)]">+{safeNum(p?.revenue_growth_pct)}%</td>
                    <td className="py-1.5 text-right">{p?.fcf_margin_pct != null ? `${p.fcf_margin_pct}%` : "—"}</td>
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
              onClick={() => openMarket(`${gexAsset}USD`)}
              className="ml-auto h-7 rounded-[4px] border border-[var(--accent-blue)] px-2.5 text-[11px] text-[var(--accent-blue)] hover:bg-[var(--accent-blue)] hover:text-white"
            >
              Открыть {gexAsset}USD со слоем GEX →
            </button>
          </div>
          <div className="grid grid-cols-2 gap-2 lg:grid-cols-5">
            {[
              { label: "Spot", val: formatUsd(safeNum(d?.spot_usd)) },
              { label: "Zero-Gamma", val: formatUsd(safeNum(d?.zero_gamma_usd)) },
              { label: "Call Wall", val: formatUsd(safeNum(d?.call_wall_usd)) },
              { label: "Put Wall", val: formatUsd(safeNum(d?.put_wall_usd)) },
              { label: "Max Pain / 25D Skew", val: `${formatUsd(safeNum(d?.max_pain_usd))} · ${safeNum(d?.skew_25d)}%` },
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
                  xAxis: { type: "category", data: (Array.isArray(d?.chain) ? d.chain : []).map((c: any) => `$${c?.strike ?? 0}`) },
                  yAxis: { type: "value", name: "$M" },
                  series: [
                    {
                      type: "bar",
                      data: (Array.isArray(d?.chain) ? d.chain : []).map((c: any) => {
                        const v = safeNum(c?.net_gex_m);
                        return { value: v, itemStyle: { color: v >= 0 ? "#10B981" : "#F43F5E" } };
                      }),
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
                  xAxis: { type: "category", data: (Array.isArray(d?.term_structure) ? d.term_structure : []).map((t: any) => t?.tenor ?? "") },
                  yAxis: { type: "value", name: "IV %" },
                  series: [
                    {
                      type: "line",
                      smooth: true,
                      itemStyle: { color: "#3B82F6" },
                      data: (Array.isArray(d?.term_structure) ? d.term_structure : []).map((t: any) => safeNum(t?.atm_iv)),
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
          <div className="font-mono text-[12px] text-[var(--text-secondary)]">
            RSI(14): {d?.rsi_14 ?? "—"} · Divergence: {d?.rsi_divergence ?? "—"} · Squeeze: {d?.volatility_squeeze ? "ACTIVE" : "OFF"} (BB {d?.bb_width_pct ?? 0}%)
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[
              ["PDH / PDL", `${d?.pdh ?? "—"} / ${d?.pdl ?? "—"}`],
              ["PWH / PWL", `${d?.pwh ?? "—"} / ${d?.pwl ?? "—"}`],
              ["Asia Range", `${d?.asia_high ?? "—"} / ${d?.asia_low ?? "—"}`],
              ["Session VWAP", `${d?.vwap ?? "—"}`],
              ["VWAP ±1σ", `${d?.vwap_plus_1s ?? "—"} / ${d?.vwap_minus_1s ?? "—"}`],
              ["VWAP ±2σ", `${d?.vwap_plus_2s ?? "—"} / ${d?.vwap_minus_2s ?? "—"}`],
              ["VPVR POC", `${d?.vpvr_poc ?? "—"}`],
              ["VPVR VAH / VAL", `${d?.vpvr_vah ?? "—"} / ${d?.vpvr_val ?? "—"}`],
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
            Матрица Керри-трейда (Rate A − Rate B · {d?.source ?? "Central Banks"})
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
              {(Array.isArray(d?.pairs) ? d.pairs : []).map((p: any, idx: number) => {
                const diff = safeNum(p?.differential_pct);
                return (
                  <tr
                    key={p?.pair ?? idx}
                    onClick={() => openMarket(p?.pair)}
                    className="cursor-pointer hover:bg-[var(--bg-elevated)]"
                  >
                    <td className="py-1.5 font-semibold text-[var(--accent-blue)]">
                      <span className="inline-flex items-center gap-1.5">
                        <AssetLogo symbol={p?.pair ?? ""} size={16} />
                        {p?.pair ?? "—"}
                      </span>
                    </td>
                    <td className="py-1.5 text-right">{safeNum(p?.base_rate_pct).toFixed(2)}%</td>
                    <td className="py-1.5 text-right">{safeNum(p?.quote_rate_pct).toFixed(2)}%</td>
                    <td className={`py-1.5 text-right font-semibold ${diff >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}`}>
                      {diff >= 0 ? "+" : ""}{diff.toFixed(2)}%
                    </td>
                    <td className="py-1.5 text-right">{p?.direction_bias ?? "—"}</td>
                    <td className="py-1.5 text-right">{formatUsd(safeNum(p?.est_daily_swap_usd))}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {/* 11. MULTI-FACTOR SCREENER */}
      {!loading && tab === "screener" && d ? (
        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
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
              {(Array.isArray(d?.items) ? d.items : []).map((row: any, idx: number) => (
                <tr
                  key={row?.symbol ?? idx}
                  onClick={() => openMarket(row?.symbol)}
                  className="cursor-pointer hover:bg-[var(--bg-elevated)]"
                >
                  <td className="py-1.5 font-semibold text-[var(--accent-blue)]">
                    <span className="inline-flex items-center gap-1.5">
                      <AssetLogo symbol={row?.symbol ?? ""} size={16} />
                      {row?.symbol ?? "—"}
                    </span>
                  </td>
                  <td className="py-1.5 text-right">{formatUsd(safeNum(row?.price))}</td>
                  <td className="py-1.5 text-right">{row?.rsi ?? "—"}</td>
                  <td className="py-1.5 text-right">{row?.rvol != null ? `${row.rvol}×` : "—"}</td>
                  <td className="py-1.5 text-right">{row?.atr_pct != null ? `${row.atr_pct}%` : "—"}</td>
                  <td className="py-1.5 text-right">{row?.pe || "—"}</td>
                  <td className="py-1.5 text-right">{row?.div_yield_pct != null ? `${row.div_yield_pct}%` : "—"}</td>
                  <td className="py-1.5 text-right">{row?.short_vol_pct != null ? `${row.short_vol_pct}%` : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {/* 12. KELLY / PLAYBOOK / MULTI-EA / PORT RISK */}
      {tab === "risk" ? (
        <div className="space-y-3">
          {/* DB Live Risk Metrics */}
          <div className="grid grid-cols-2 gap-2 lg:grid-cols-5">
            {[
              { label: "Max Trailing DD (БД)", val: `${safeNum(riskBundle.budget?.max_trailing_dd_pct).toFixed(2)}%` },
              { label: "Consistency Score", val: `${safeNum(riskBundle.budget?.consistency_score_pct).toFixed(1)}%` },
              {
                label: "Full / Half / Quarter Kelly",
                val: `${kellyCalc.fullPct.toFixed(1)}% / ${kellyCalc.halfPct.toFixed(1)}% / ${kellyCalc.quarterPct.toFixed(1)}%`,
              },
              { label: "Risk of Ruin (DD Limit)", val: `${kellyCalc.ror.toFixed(2)}%` },
              { label: "Стоимость ошибок", val: formatUsd(safeNum(riskBundle.playbook?.total_mistake_cost_usd)) },
            ].map((k) => (
              <div key={k.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2.5">
                <div className="text-[10px] uppercase text-[var(--text-muted)]">{k.label}</div>
                <div className="mt-0.5 font-mono text-[14px] font-bold text-[var(--text-primary)] tabular-nums">{k.val}</div>
              </div>
            ))}
          </div>

          {/* Interactive Kelly & Risk of Ruin Calculator + Growth Curve */}
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 lg:col-span-5">
              <div className="border-b border-[var(--border-subtle)] pb-2 text-[11px] font-semibold uppercase text-[var(--text-muted)]">
                Калькулятор Kelly Criterion & Risk of Ruin
              </div>
              <div className="grid grid-cols-3 gap-2 text-[11px]">
                <div className="space-y-1">
                  <label className="text-[var(--text-muted)]">Win Rate (%)</label>
                  <input
                    type="number"
                    min={1}
                    max={99}
                    step={0.5}
                    value={kellyWinRate}
                    onChange={(e) => setKellyWinRate(e.target.value)}
                    className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[var(--text-muted)]">Payoff Ratio (R)</label>
                  <input
                    type="number"
                    min={0.1}
                    max={20}
                    step={0.1}
                    value={kellyPayoff}
                    onChange={(e) => setKellyPayoff(e.target.value)}
                    className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[var(--text-muted)]">DD Limit (%)</label>
                  <input
                    type="number"
                    min={1}
                    max={80}
                    step={1}
                    value={kellyDdLimit}
                    onChange={(e) => setKellyDdLimit(e.target.value)}
                    className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2 font-mono text-[11px] tabular-nums">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
                  <div className="text-[10px] text-[var(--text-muted)]">Оптимальный риск / сделку</div>
                  <div className="mt-0.5 text-[14px] font-bold text-[var(--bull)]">{kellyCalc.riskPerTrade.toFixed(2)}%</div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
                  <div className="text-[10px] text-[var(--text-muted)]">Матожидание (Edge)</div>
                  <div className={`mt-0.5 text-[14px] font-bold ${kellyCalc.expectancyR >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}`}>
                    {kellyCalc.expectancyR >= 0 ? "+" : ""}{kellyCalc.expectancyR.toFixed(3)}R
                  </div>
                </div>
              </div>
            </div>

            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 lg:col-span-7">
              <div className="mb-1 text-[11px] font-semibold uppercase text-[var(--text-muted)]">
                Кривая геометрического роста капитала (Log Growth vs Risk %)
              </div>
              <EChartBox
                height={200}
                option={{
                  xAxis: { type: "category", data: kellyCalc.points.map((pt) => `${pt[0]}%`) },
                  yAxis: { type: "value", name: "Growth %" },
                  series: [
                    {
                      name: "Log Growth",
                      type: "line",
                      smooth: true,
                      itemStyle: { color: "#3B82F6" },
                      areaStyle: { color: "rgba(59,130,246,0.12)" },
                      data: kellyCalc.points.map((pt) => pt[1]),
                    },
                  ],
                }}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-muted)]">
                Trade Playbook Analytics (Сетапы и Аудит ошибок)
              </div>
              {((riskBundle.playbook?.setups ?? []) as Array<Record<string, any>>).length === 0 ? (
                <div className="py-6 text-center text-[11px] text-[var(--text-muted)]">
                  Добавьте теги сетапов в Журнале сделок для расчёта статистики Playbook.
                </div>
              ) : (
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
                    {((riskBundle.playbook?.setups ?? []) as Array<Record<string, any>>).map((s, idx) => (
                      <tr key={s?.tag ?? idx}>
                        <td className="py-1 font-sans">{s?.tag ?? "—"}</td>
                        <td className="py-1 text-right">{s?.deals_count ?? 0}</td>
                        <td className="py-1 text-right">{safeNum(s?.winrate_pct).toFixed(1)}%</td>
                        <td className="py-1 text-right">{safeNum(s?.avg_r).toFixed(2)}R</td>
                        <td className={`py-1 text-right ${safeNum(s?.net_pnl_usd) >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}`}>
                          {formatUsd(safeNum(s?.net_pnl_usd))}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-muted)]">
                PORT RISK — Факторная экспозиция открытых позиций MT5
              </div>
              {((riskBundle.portRisk?.factor_exposure ?? []) as Array<Record<string, any>>).length === 0 ? (
                <div className="py-6 text-center text-[11px] text-[var(--text-muted)]">
                  Нет открытых позиций MT5 в выбранной среде.
                </div>
              ) : (
                <div className="space-y-1.5 font-mono text-[11px] tabular-nums">
                  {((riskBundle.portRisk?.factor_exposure ?? []) as Array<Record<string, any>>).map((f, idx) => (
                    <div key={f?.factor ?? idx} className="flex justify-between">
                      <span>{f?.factor ?? "—"}</span>
                      <span>{formatUsd(safeNum(f?.net_usd))} ({safeNum(f?.share_pct).toFixed(1)}%)</span>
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
