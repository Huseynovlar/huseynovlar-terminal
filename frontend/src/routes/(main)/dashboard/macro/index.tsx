import { useCallback, useEffect, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";

import { ChartSkeleton, DropSelect, KpiGridSkeleton, TableSkeleton } from "@/components/core";
import {
  MacroDualChart,
  type MacroDualSeries,
  NetLiquidityChart,
  YieldCurveChart,
  type YieldCurvePoint,
} from "@/components/institutional/InstitutionalCharts";
import { OpenMacroDeskPanels } from "@/components/institutional/OpenMacroDeskPanels";
import { PolymarketMacroCard } from "@/components/institutional/PolymarketMacroCard";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { TerminalPageShell } from "@/framework/templates/TerminalPageShell";
import { useQuantStream } from "@/framework/use-quant-stream";
import { useUrlTableState } from "@/framework/use-url-table-state";

export const Route = createFileRoute("/(main)/dashboard/macro/")({
  component: MacroYieldPage,
});

interface MacroOverviewResponse {
  updated_at_utc: string;
  horizon?: string;
  kpis: {
    fed_funds_rate: number;
    us10y_yield: number;
    us2y_yield: number;
    spread_10y_2y: number;
    spread_10y_3m: number;
    is_inverted: boolean;
    us_cpi_yoy: number;
    core_pce_yoy: number;
    real_yield_10y_tips: number;
    us_unemployment: number;
    dxy_index: number;
  };
  real_yields_summary?: {
    real_yield_10y_tips: number;
    breakeven_10y_inflation: number;
    spread_10y_3m: number;
    spread_10y_2y: number;
    real_fed_funds_rate: number;
    recession_signal: string;
  };
  yield_curve: YieldCurvePoint[];
  macro_chart: MacroDualSeries;
  net_liquidity: {
    dates: string[];
    walcl_t: number[];
    tga_t: number[];
    rrp_t: number[];
    net_liquidity_t: number[];
    latest_t: number;
  };
  inflation_labor: Array<{
    name: string;
    latest: string;
    previous: string;
    delta: string;
    date: string;
  }>;
  fed_policy_path: {
    effr_pct: number;
    us2y_pct: number;
    implied_delta_bps: number;
    implied_25bp_moves: number;
    bias: string;
  };
  countries: Array<{
    code: string;
    country: string;
    policy_rate_pct: number;
    cpi_yoy_pct: number;
    real_rate_pct: number;
    bond_10y_pct: number;
    gdp_yoy_pct: number;
    unemployment_pct: number;
    debt_to_gdp_pct: number;
    next_meeting: string;
  }>;
  cot_summary?: Array<{
    contract: string;
    linked_symbol: string;
    mm_net: number;
    mm_net_delta_1w: number;
    open_interest: number;
    cot_index_52w: number;
    date: string;
  }>;
}

const FRED_SERIES_OPTIONS = [
  { value: "CPI_FED", label: "CPI YoY vs Fed Funds Rate" },
  { value: "M2_DXY", label: "M2 Money Supply vs DXY Index" },
  { value: "TGA_LIQ", label: "TGA Treasury Cash vs Fed Funds" },
];

const HORIZON_OPTIONS = ["1Y", "5Y", "10Y", "MAX"] as const;

function MacroLayoutSkeleton() {
  return (
    <div className="space-y-3">
      <KpiGridSkeleton count={5} />
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <ChartSkeleton height={270} />
        <ChartSkeleton height={270} />
      </div>
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
        <div className="lg:col-span-7">
          <ChartSkeleton height={250} />
        </div>
        <div className="lg:col-span-5">
          <TableSkeleton rows={6} columns={4} />
        </div>
      </div>
    </div>
  );
}

function MacroYieldPage() {
  const navigate = useNavigate();
  const { params, setParams } = useUrlTableState({ period: "5Y" });
  const horizon = HORIZON_OPTIONS.includes((params.period ?? "5Y") as (typeof HORIZON_OPTIONS)[number])
    ? (params.period as (typeof HORIZON_OPTIONS)[number])
    : "5Y";

  const [data, setData] = useState<MacroOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [series, setSeries] = useState<string>("CPI_FED");
  const [showToday, setShowToday] = useState(true);
  const [show1m, setShow1m] = useState(true);
  const [show1y, setShow1y] = useState(true);

  const loadMacro = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await apiRequest<MacroOverviewResponse>(
          `/institutional/macro?series=${encodeURIComponent(series)}&horizon=${encodeURIComponent(horizon)}`,
        );
        setData(res);
      } catch (err) {
        if (!silent) notify.error("Ошибка загрузки макро-данных", err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [horizon, series],
  );

  useEffect(() => {
    void loadMacro(false);
  }, [loadMacro]);

  // Live /ws/quant stream (auto-unsubscribes on unmount, zero manual refresh button)
  useQuantStream((evt) => {
    if (evt.type === "quant_signal" && evt.data?.domain === "macro") {
      void loadMacro(true);
    }
  });

  const k = data?.kpis;
  const ry = data?.real_yields_summary;

  return (
    <TerminalPageShell
      title="Макро, Облигации и COT"
      badge={k?.is_inverted ? "ИНВЕРСИЯ 10Y-2Y" : "FRED · TREASURY · COT"}
      actions={
        <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 font-mono text-[11px] tabular-nums">
          {HORIZON_OPTIONS.map((h) => (
            <button
              key={h}
              type="button"
              onClick={() => setParams({ period: h })}
              className={`rounded-[3px] px-2.5 py-1 font-semibold transition-colors ${
                horizon === h
                  ? "bg-[var(--accent-blue)] text-white"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              {h}
            </button>
          ))}
        </div>
      }
    >
      {loading ? (
        <MacroLayoutSkeleton />
      ) : data && k ? (
        <div className="min-w-0 space-y-3">
          {/* 10-Cell Institutional KPI Strip */}
          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--border-subtle)] sm:grid-cols-5">
            {[
              { label: "Ставка ФРС (EFFR)", val: `${k.fed_funds_rate.toFixed(2)}%`, color: "var(--text-primary)" },
              { label: "Доходность US 10Y", val: `${k.us10y_yield.toFixed(2)}%`, color: "var(--text-primary)" },
              { label: "Доходность US 2Y", val: `${k.us2y_yield.toFixed(2)}%`, color: "var(--text-primary)" },
              {
                label: "Спред 10Y-2Y",
                val: `${k.spread_10y_2y >= 0 ? "+" : ""}${k.spread_10y_2y.toFixed(2)}%`,
                color: k.spread_10y_2y < 0 ? "var(--bear)" : "var(--bull)",
              },
              {
                label: "Спред 10Y-3M",
                val: `${k.spread_10y_3m >= 0 ? "+" : ""}${k.spread_10y_3m.toFixed(2)}%`,
                color: k.spread_10y_3m < 0 ? "var(--bear)" : "var(--bull)",
              },
              { label: "Инфляция CPI YoY", val: `${k.us_cpi_yoy.toFixed(2)}%`, color: "var(--accent-amber)" },
              { label: "Core PCE YoY", val: `${k.core_pce_yoy.toFixed(2)}%`, color: "var(--accent-amber)" },
              { label: "Реальная 10Y (TIPS)", val: `${k.real_yield_10y_tips.toFixed(2)}%`, color: "var(--text-primary)" },
              { label: "Безработица США", val: `${k.us_unemployment.toFixed(1)}%`, color: "var(--text-primary)" },
              { label: "Индекс DXY", val: k.dxy_index.toFixed(2), color: "var(--accent-blue)" },
            ].map((cell) => (
              <div key={cell.label} className="flex h-[52px] flex-col justify-center bg-[var(--bg-panel)] px-3">
                <span className="text-[9.5px] font-medium uppercase tracking-[0.05em] text-[var(--text-muted)]">
                  {cell.label}
                </span>
                <span className="font-mono text-[15px] font-semibold tabular-nums" style={{ color: cell.color }}>
                  {cell.val}
                </span>
              </div>
            ))}
          </div>

          {/* Real Yields, 10Y-3M & Inflation Expectations Summary Strip */}
          {ry ? (
            <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--border-subtle)] sm:grid-cols-5">
              <div className="bg-[var(--bg-panel)] px-3 py-2">
                <div className="text-[9.5px] uppercase text-[var(--text-muted)]">Реальная ставка ФРС</div>
                <div
                  className="font-mono text-[13px] font-semibold tabular-nums"
                  style={{ color: ry.real_fed_funds_rate >= 0 ? "var(--bull)" : "var(--bear)" }}
                >
                  {ry.real_fed_funds_rate >= 0 ? "+" : ""}
                  {ry.real_fed_funds_rate.toFixed(2)}%
                </div>
              </div>
              <div className="bg-[var(--bg-panel)] px-3 py-2">
                <div className="text-[9.5px] uppercase text-[var(--text-muted)]">Инфляционные ожидания 10Y</div>
                <div className="font-mono text-[13px] font-semibold tabular-nums text-[var(--accent-amber)]">
                  {ry.breakeven_10y_inflation.toFixed(2)}%
                </div>
              </div>
              <div className="bg-[var(--bg-panel)] px-3 py-2">
                <div className="text-[9.5px] uppercase text-[var(--text-muted)]">10Y TIPS Реальная</div>
                <div className="font-mono text-[13px] font-semibold tabular-nums text-[var(--text-primary)]">
                  {ry.real_yield_10y_tips.toFixed(2)}%
                </div>
              </div>
              <div className="bg-[var(--bg-panel)] px-3 py-2">
                <div className="text-[9.5px] uppercase text-[var(--text-muted)]">Спред 10Y-3M</div>
                <div
                  className="font-mono text-[13px] font-semibold tabular-nums"
                  style={{ color: ry.spread_10y_3m < 0 ? "var(--bear)" : "var(--bull)" }}
                >
                  {ry.spread_10y_3m >= 0 ? "+" : ""}
                  {ry.spread_10y_3m.toFixed(2)}%
                </div>
              </div>
              <div className="bg-[var(--bg-panel)] px-3 py-2">
                <div className="text-[9.5px] uppercase text-[var(--text-muted)]">Сигнал кривой</div>
                <div
                  className="text-[12px] font-semibold"
                  style={{ color: ry.spread_10y_3m < 0 ? "var(--bear)" : "var(--bull)" }}
                >
                  {ry.recession_signal}
                </div>
              </div>
            </div>
          ) : null}

          {/* Row 1: Yield Curve + FRED Dual Series */}
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            <div className="min-w-0 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-1.5">
                <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                  Кривая доходности США (1M → 30Y)
                </span>
                <div className="flex items-center gap-3 text-[11px] text-[var(--text-secondary)]">
                  <label className="flex cursor-pointer items-center gap-1">
                    <input type="checkbox" checked={showToday} onChange={(e) => setShowToday(e.target.checked)} />
                    Сегодня
                  </label>
                  <label className="flex cursor-pointer items-center gap-1">
                    <input type="checkbox" checked={show1m} onChange={(e) => setShow1m(e.target.checked)} />
                    1 мес
                  </label>
                  <label className="flex cursor-pointer items-center gap-1">
                    <input type="checkbox" checked={show1y} onChange={(e) => setShow1y(e.target.checked)} />
                    1 год
                  </label>
                </div>
              </div>
              <YieldCurveChart points={data.yield_curve} showToday={showToday} showM1={show1m} showY1={show1y} />
            </div>

            <div className="min-w-0 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-1.5">
                <div className="w-60">
                  <DropSelect
                    value={series}
                    onValueChange={(v) => setSeries(v)}
                    options={FRED_SERIES_OPTIONS}
                    aria-label="Выбор макросерии FRED"
                  />
                </div>
                <span className="font-mono text-[10.5px] font-semibold tabular-nums text-[var(--text-muted)]">
                  Период: {horizon}
                </span>
              </div>
              <MacroDualChart data={data.macro_chart} />
            </div>
          </div>

          {/* Row 2: US Net Liquidity + Implied Fed Policy Path + Inflation & Labor */}
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="min-w-0 space-y-3 lg:col-span-7">
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                <div className="mb-2 flex items-center justify-between border-b border-[var(--border-subtle)] pb-1.5">
                  <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                    Чистая ликвидность США (WALCL − TGA − RRP · {horizon})
                  </span>
                  <span className="font-mono text-xs font-bold tabular-nums text-[var(--bull)]">
                    ${data.net_liquidity.latest_t.toFixed(2)}T
                  </span>
                </div>
                <NetLiquidityChart
                  dates={data.net_liquidity.dates}
                  walcl={data.net_liquidity.walcl_t}
                  tga={data.net_liquidity.tga_t}
                  rrp={data.net_liquidity.rrp_t}
                  netLiq={data.net_liquidity.net_liquidity_t}
                />
              </div>

              <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--border-subtle)] sm:grid-cols-4">
                <div className="bg-[var(--bg-panel)] p-2.5 font-mono tabular-nums">
                  <div className="font-sans text-[9.5px] uppercase text-[var(--text-muted)]">Текущая EFFR</div>
                  <div className="text-[14px] font-semibold text-[var(--text-primary)]">
                    {data.fed_policy_path.effr_pct.toFixed(2)}%
                  </div>
                </div>
                <div className="bg-[var(--bg-panel)] p-2.5 font-mono tabular-nums">
                  <div className="font-sans text-[9.5px] uppercase text-[var(--text-muted)]">Рынок (US 2Y)</div>
                  <div className="text-[14px] font-semibold text-[var(--accent-blue)]">
                    {data.fed_policy_path.us2y_pct.toFixed(2)}%
                  </div>
                </div>
                <div className="bg-[var(--bg-panel)] p-2.5 font-mono tabular-nums">
                  <div className="font-sans text-[9.5px] uppercase text-[var(--text-muted)]">Ожидание (bps)</div>
                  <div
                    className="text-[14px] font-semibold"
                    style={{ color: data.fed_policy_path.implied_delta_bps < 0 ? "var(--bull)" : "var(--bear)" }}
                  >
                    {data.fed_policy_path.implied_delta_bps >= 0 ? "+" : ""}
                    {data.fed_policy_path.implied_delta_bps} bps ({data.fed_policy_path.implied_25bp_moves}×25bp)
                  </div>
                </div>
                <div className="bg-[var(--bg-panel)] p-2.5">
                  <div className="text-[9.5px] uppercase text-[var(--text-muted)]">Траектория ФРС</div>
                  <div className="text-[12px] font-semibold text-[var(--accent-amber)]">
                    {data.fed_policy_path.bias}
                  </div>
                </div>
              </div>
            </div>

            <div className="min-w-0 overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] lg:col-span-5">
              <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                Компоненты инфляции и рынка труда (FRED)
              </div>
              <table className="w-full border-collapse text-left text-[11px]">
                <thead>
                  <tr className="h-7 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[10px] uppercase text-[var(--text-muted)]">
                    <th className="px-3">Показатель</th>
                    <th className="px-2 text-right">Последнее</th>
                    <th className="px-2 text-right">Пред.</th>
                    <th className="px-3 text-right">Δ</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {data.inflation_labor.map((row) => (
                    <tr key={row.name} className="h-8 hover:bg-[var(--bg-elevated)]/40">
                      <td className="px-3 font-medium text-[var(--text-primary)]">{row.name}</td>
                      <td className="px-2 text-right font-mono font-semibold tabular-nums text-[var(--text-primary)]">
                        {row.latest}
                      </td>
                      <td className="px-2 text-right font-mono tabular-nums text-[var(--text-muted)]">
                        {row.previous}
                      </td>
                      <td
                        className="px-3 text-right font-mono font-semibold tabular-nums"
                        style={{ color: row.delta.startsWith("-") ? "var(--bull)" : "var(--accent-amber)" }}
                      >
                        {row.delta}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Row 3: COT Summary Table */}
          {data.cot_summary && data.cot_summary.length > 0 ? (
            <div className="min-w-0 overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)]">
              <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
                <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                  Сводка CFTC COT (Managed Money Net · 52W Percentile)
                </span>
                <button
                  type="button"
                  onClick={() => void navigate({ to: "/ownership" })}
                  className="text-[11px] font-medium text-[var(--accent-blue)] hover:underline"
                >
                  Подробно в «Владение и фонды» →
                </button>
              </div>
              <table className="w-full border-collapse text-left text-[11px]">
                <thead>
                  <tr className="h-7 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[10px] uppercase text-[var(--text-muted)]">
                    <th className="px-3">Контракт / Тикер</th>
                    <th className="px-2 text-right">Managed Money Net</th>
                    <th className="px-2 text-right">Δ 1 нед.</th>
                    <th className="px-2 text-right">Open Interest</th>
                    <th className="px-2 text-right">52W COT Index</th>
                    <th className="px-3 text-right">Дата отчёта</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {data.cot_summary.map((c) => (
                    <tr key={c.contract} className="h-8 hover:bg-[var(--bg-elevated)]/40">
                      <td className="px-3 font-semibold text-[var(--text-primary)]">
                        {c.contract}{" "}
                        <span className="font-mono text-[10px] text-[var(--accent-blue)]">({c.linked_symbol})</span>
                      </td>
                      <td
                        className="px-2 text-right font-mono font-semibold tabular-nums"
                        style={{ color: c.mm_net >= 0 ? "var(--bull)" : "var(--bear)" }}
                      >
                        {c.mm_net >= 0 ? "+" : ""}
                        {c.mm_net.toLocaleString("en-US")}
                      </td>
                      <td
                        className="px-2 text-right font-mono font-semibold tabular-nums"
                        style={{ color: c.mm_net_delta_1w >= 0 ? "var(--bull)" : "var(--bear)" }}
                      >
                        {c.mm_net_delta_1w >= 0 ? "+" : ""}
                        {c.mm_net_delta_1w.toLocaleString("en-US")}
                      </td>
                      <td className="px-2 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                        {c.open_interest.toLocaleString("en-US")}
                      </td>
                      <td className="px-2 text-right font-mono font-semibold tabular-nums text-[var(--accent-amber)]">
                        {c.cot_index_52w.toFixed(1)}%
                      </td>
                      <td className="px-3 text-right font-mono tabular-nums text-[var(--text-muted)]">{c.date}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}

          {/* Row 4: 11-Economy Macro Matrix */}
          <div className="min-w-0 overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)]">
            <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
              Глобальная матрица экономик и Центральных банков ({data.countries.length} стран)
            </div>
            <table className="w-full border-collapse text-left text-[11px]">
              <thead>
                <tr className="h-7 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[10px] uppercase text-[var(--text-muted)]">
                  <th className="px-3">Страна / ЦБ</th>
                  <th className="px-2 text-right">Ставка</th>
                  <th className="px-2 text-right">CPI YoY</th>
                  <th className="px-2 text-right">Реальная ставка</th>
                  <th className="px-2 text-right">10Y Yield</th>
                  <th className="px-2 text-right">ВВП YoY</th>
                  <th className="px-2 text-right">Безраб.</th>
                  <th className="px-2 text-right">Debt/GDP</th>
                  <th className="px-3 text-right">Заседание ЦБ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {data.countries.map((c) => (
                  <tr key={c.code} className="h-8 hover:bg-[var(--bg-elevated)]/40">
                    <td className="px-3 font-semibold text-[var(--text-primary)]">{c.country}</td>
                    <td className="px-2 text-right font-mono font-semibold tabular-nums text-[var(--accent-blue)]">
                      {c.policy_rate_pct.toFixed(2)}%
                    </td>
                    <td className="px-2 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                      {c.cpi_yoy_pct.toFixed(2)}%
                    </td>
                    <td
                      className="px-2 text-right font-mono font-semibold tabular-nums"
                      style={{ color: c.real_rate_pct >= 0 ? "var(--bull)" : "var(--bear)" }}
                    >
                      {c.real_rate_pct >= 0 ? "+" : ""}
                      {c.real_rate_pct.toFixed(2)}%
                    </td>
                    <td className="px-2 text-right font-mono tabular-nums text-[var(--text-primary)]">
                      {c.bond_10y_pct.toFixed(2)}%
                    </td>
                    <td className="px-2 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                      {c.gdp_yoy_pct.toFixed(1)}%
                    </td>
                    <td className="px-2 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                      {c.unemployment_pct.toFixed(1)}%
                    </td>
                    <td className="px-2 text-right font-mono tabular-nums text-[var(--text-muted)]">
                      {c.debt_to_gdp_pct.toFixed(1)}%
                    </td>
                    <td className="px-3 text-right text-[var(--text-muted)]">{c.next_meeting}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <PolymarketMacroCard horizon={horizon} />
          <OpenMacroDeskPanels us10yYield={data.kpis.us10y_yield} />
        </div>
      ) : null}
    </TerminalPageShell>
  );
}
