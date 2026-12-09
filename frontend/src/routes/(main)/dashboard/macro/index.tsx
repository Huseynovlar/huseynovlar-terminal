import { useCallback, useEffect, useMemo, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";

import { Activity, Globe } from "lucide-react";

import {
  AssetIcon,
  ChartSkeleton,
  DataTable,
  type DataTableColumn,
  KpiGridSkeleton,
  SplitViewInspector,
  TableSkeleton,
} from "@/components/core";
import {
  MacroDualChart,
  type MacroDualSeries,
  NetLiquidityChart,
  YieldCurveChart,
  type YieldCurvePoint,
} from "@/components/institutional/InstitutionalCharts";
import { OpenMacroDeskPanels } from "@/components/institutional/OpenMacroDeskPanels";
import { PolymarketMacroCard } from "@/components/institutional/PolymarketMacroCard";
import { SofazGoldPanel } from "@/components/research/SofazGoldPanel";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { TerminalPageShell } from "@/framework/templates/TerminalPageShell";
import { useQuantStream } from "@/framework/use-quant-stream";
import { useUrlTableState } from "@/framework/use-url-table-state";

export const Route = createFileRoute("/(main)/dashboard/macro/")({
  component: MacroYieldPage,
});

interface InflationLaborRow {
  name: string;
  latest: string;
  previous: string;
  delta: string;
  date: string;
}

interface MacroCountryRow {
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
}

interface CotSummaryRow {
  contract: string;
  linked_symbol: string;
  mm_net: number;
  mm_net_delta_1w: number;
  open_interest: number;
  cot_index_52w: number;
  date: string;
}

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
  inflation_labor: InflationLaborRow[];
  fed_policy_path: {
    effr_pct: number;
    us2y_pct: number;
    implied_delta_bps: number;
    implied_25bp_moves: number;
    bias: string;
  };
  countries: MacroCountryRow[];
  cot_summary?: CotSummaryRow[];
}

const FRED_SERIES_TABS = [
  { value: "CPI_FED", label: "CPI YoY vs Fed Funds" },
  { value: "M2_DXY", label: "M2 vs DXY" },
  { value: "TGA_LIQ", label: "TGA vs Fed" },
] as const;

const HORIZON_OPTIONS = ["1Y", "5Y", "10Y", "MAX"] as const;

const MACRO_TABS = [
  { id: "macro", label: "Макро и Облигации" },
  { id: "cot", label: "CFTC COT" },
  { id: "sofaz", label: "Азербайджан / SOFAZ" },
  { id: "open-api", label: "Открытые API" },
  { id: "polymarket", label: "Polymarket" },
] as const;

type MacroTabId = (typeof MACRO_TABS)[number]["id"];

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
  const { params, setParams } = useUrlTableState({ period: "5Y", tab: "macro" });
  const horizon = HORIZON_OPTIONS.includes((params.period ?? "5Y") as (typeof HORIZON_OPTIONS)[number])
    ? (params.period as (typeof HORIZON_OPTIONS)[number])
    : "5Y";
  const activeTab: MacroTabId = MACRO_TABS.some((t) => t.id === params.tab)
    ? (params.tab as MacroTabId)
    : "macro";

  const [data, setData] = useState<MacroOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [series, setSeries] = useState<string>("CPI_FED");
  const [selectedCountry, setSelectedCountry] = useState<MacroCountryRow | null>(null);
  const [selectedFred, setSelectedFred] = useState<InflationLaborRow | null>(null);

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

  useQuantStream((evt) => {
    if (evt.type === "quant_signal" && evt.data?.domain === "macro") {
      void loadMacro(true);
    }
  });

  const inflationColumns = useMemo<DataTableColumn<InflationLaborRow>[]>(
    () => [
      {
        id: "name",
        header: "Показатель",
        accessor: (r) => r.name,
        sortable: true,
        render: (r) => <span className="font-medium text-[var(--text-primary)]">{r.name}</span>,
      },
      {
        id: "latest",
        header: "Последнее",
        align: "right",
        mono: true,
        accessor: (r) => r.latest,
        sortable: true,
        render: (r) => <span className="font-semibold text-[var(--text-primary)]">{r.latest}</span>,
      },
      {
        id: "previous",
        header: "Пред.",
        align: "right",
        mono: true,
        accessor: (r) => r.previous,
        render: (r) => <span className="text-[var(--text-secondary)]">{r.previous}</span>,
      },
      {
        id: "delta",
        header: "Δ",
        align: "right",
        mono: true,
        accessor: (r) => r.delta,
        sortable: true,
        render: (r) => (
          <span
            className="font-semibold"
            style={{ color: r.delta.startsWith("-") ? "var(--color-profit)" : "var(--color-warning)" }}
          >
            {r.delta}
          </span>
        ),
      },
    ],
    [],
  );

  const cotColumns = useMemo<DataTableColumn<CotSummaryRow>[]>(
    () => [
      {
        id: "contract",
        header: "Контракт / Тикер",
        accessor: (r) => `${r.contract} ${r.linked_symbol}`,
        sortable: true,
        render: (r) => (
          <div className="flex items-center gap-2">
            <AssetIcon symbol={r.linked_symbol} size={20} />
            <span className="font-semibold text-[var(--text-primary)]">{r.contract}</span>
            <span className="font-mono text-[10px] text-[var(--color-primary)]">({r.linked_symbol})</span>
          </div>
        ),
      },
      {
        id: "mm_net",
        header: "Managed Money Net",
        align: "right",
        mono: true,
        accessor: (r) => r.mm_net,
        sortable: true,
        render: (r) => (
          <span className="font-semibold" style={{ color: r.mm_net >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {r.mm_net >= 0 ? "+" : ""}
            {r.mm_net.toLocaleString("en-US")}
          </span>
        ),
      },
      {
        id: "delta",
        header: "Δ 1 нед.",
        align: "right",
        mono: true,
        accessor: (r) => r.mm_net_delta_1w,
        sortable: true,
        render: (r) => (
          <span className="font-semibold" style={{ color: r.mm_net_delta_1w >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {r.mm_net_delta_1w >= 0 ? "+" : ""}
            {r.mm_net_delta_1w.toLocaleString("en-US")}
          </span>
        ),
      },
      {
        id: "oi",
        header: "Open Interest",
        align: "right",
        mono: true,
        accessor: (r) => r.open_interest,
        sortable: true,
        render: (r) => <span className="text-[var(--text-secondary)]">{r.open_interest.toLocaleString("en-US")}</span>,
      },
      {
        id: "cot_index",
        header: "52W COT Index",
        align: "right",
        mono: true,
        accessor: (r) => r.cot_index_52w,
        sortable: true,
        render: (r) => <span className="font-semibold text-[var(--color-warning)]">{r.cot_index_52w.toFixed(1)}%</span>,
      },
      {
        id: "date",
        header: "Дата отчёта",
        align: "right",
        mono: true,
        accessor: (r) => r.date,
        sortable: true,
        render: (r) => <span className="text-[var(--text-secondary)]">{r.date}</span>,
      },
    ],
    [],
  );

  const countryColumns = useMemo<DataTableColumn<MacroCountryRow>[]>(
    () => [
      {
        id: "country",
        header: "Страна / ЦБ",
        accessor: (r) => `${r.country} ${r.code}`,
        sortable: true,
        render: (r) => <span className="font-semibold text-[var(--text-primary)]">{r.country}</span>,
      },
      {
        id: "policy_rate_pct",
        header: "Ставка",
        align: "right",
        mono: true,
        accessor: (r) => r.policy_rate_pct,
        sortable: true,
        render: (r) => <span className="font-semibold text-[var(--color-primary)]">{r.policy_rate_pct.toFixed(2)}%</span>,
      },
      {
        id: "cpi_yoy_pct",
        header: "CPI YoY",
        align: "right",
        mono: true,
        accessor: (r) => r.cpi_yoy_pct,
        sortable: true,
        render: (r) => <span className="text-[var(--text-secondary)]">{r.cpi_yoy_pct.toFixed(2)}%</span>,
      },
      {
        id: "real_rate_pct",
        header: "Реальная ставка",
        align: "right",
        mono: true,
        accessor: (r) => r.real_rate_pct,
        sortable: true,
        render: (r) => (
          <span className="font-semibold" style={{ color: r.real_rate_pct >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {r.real_rate_pct >= 0 ? "+" : ""}
            {r.real_rate_pct.toFixed(2)}%
          </span>
        ),
      },
      {
        id: "bond_10y_pct",
        header: "10Y Yield",
        align: "right",
        mono: true,
        accessor: (r) => r.bond_10y_pct,
        sortable: true,
        render: (r) => <span className="text-[var(--text-primary)]">{r.bond_10y_pct.toFixed(2)}%</span>,
      },
      {
        id: "gdp_yoy_pct",
        header: "ВВП YoY",
        align: "right",
        mono: true,
        accessor: (r) => r.gdp_yoy_pct,
        sortable: true,
        render: (r) => <span className="text-[var(--text-secondary)]">{r.gdp_yoy_pct.toFixed(1)}%</span>,
      },
      {
        id: "unemployment_pct",
        header: "Безраб.",
        align: "right",
        mono: true,
        accessor: (r) => r.unemployment_pct,
        sortable: true,
        render: (r) => <span className="text-[var(--text-secondary)]">{r.unemployment_pct.toFixed(1)}%</span>,
      },
      {
        id: "debt_to_gdp_pct",
        header: "Debt/GDP",
        align: "right",
        mono: true,
        accessor: (r) => r.debt_to_gdp_pct,
        sortable: true,
        render: (r) => <span className="text-[var(--text-secondary)]">{r.debt_to_gdp_pct.toFixed(1)}%</span>,
      },
      {
        id: "next_meeting",
        header: "Заседание ЦБ",
        align: "right",
        accessor: (r) => r.next_meeting,
        render: (r) => <span className="text-[var(--text-secondary)]">{r.next_meeting}</span>,
      },
    ],
    [],
  );

  const k = data?.kpis;
  const ry = data?.real_yields_summary;

  return (
    <TerminalPageShell
      title="Макро, Облигации и COT"
      badge={k?.is_inverted ? "ИНВЕРСИЯ 10Y-2Y" : "FRED · TREASURY · COT"}
      actions={
        <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 font-mono text-[11px] tabular-nums">
          {HORIZON_OPTIONS.map((h) => (
            <button
              key={h}
              type="button"
              onClick={() => setParams({ period: h })}
              className={`rounded-[3px] px-2.5 py-1 font-semibold transition-colors ${
                horizon === h
                  ? "bg-[var(--color-primary)] text-white"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {h}
            </button>
          ))}
        </div>
      }
    >
      {/* Unified 4-Tab Bar */}
      <div className="mb-3 flex flex-wrap items-center gap-1 border-b border-[var(--border-subtle)] pb-2">
        {MACRO_TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setParams({ tab: t.id })}
            className={`h-[var(--control-sm)] rounded-[4px] border px-3 text-[11px] font-semibold transition-colors ${
              activeTab === t.id
                ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {loading ? (
        <MacroLayoutSkeleton />
      ) : data && k ? (
        <div className="min-w-0 space-y-3">
          {activeTab === "macro" && (
            <>
              {/* 10-Cell Institutional KPI Strip */}
              <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--border-subtle)] sm:grid-cols-5">
                {[
                  { label: "Ставка ФРС (EFFR)", val: `${k.fed_funds_rate.toFixed(2)}%`, color: "var(--text-primary)" },
                  { label: "Доходность US 10Y", val: `${k.us10y_yield.toFixed(2)}%`, color: "var(--text-primary)" },
                  { label: "Доходность US 2Y", val: `${k.us2y_yield.toFixed(2)}%`, color: "var(--text-primary)" },
                  {
                    label: "Спред 10Y-2Y",
                    val: `${k.spread_10y_2y >= 0 ? "+" : ""}${k.spread_10y_2y.toFixed(2)}%`,
                    color: k.spread_10y_2y < 0 ? "var(--color-loss)" : "var(--color-profit)",
                  },
                  {
                    label: "Спред 10Y-3M",
                    val: `${k.spread_10y_3m >= 0 ? "+" : ""}${k.spread_10y_3m.toFixed(2)}%`,
                    color: k.spread_10y_3m < 0 ? "var(--color-loss)" : "var(--color-profit)",
                  },
                  { label: "Инфляция CPI YoY", val: `${k.us_cpi_yoy.toFixed(2)}%`, color: "var(--color-warning)" },
                  { label: "Core PCE YoY", val: `${k.core_pce_yoy.toFixed(2)}%`, color: "var(--color-warning)" },
                  { label: "Реальная 10Y (TIPS)", val: `${k.real_yield_10y_tips.toFixed(2)}%`, color: "var(--text-primary)" },
                  { label: "Безработица США", val: `${k.us_unemployment.toFixed(1)}%`, color: "var(--text-primary)" },
                  { label: "Индекс DXY", val: k.dxy_index.toFixed(2), color: "var(--color-primary)" },
                ].map((cell) => (
                  <div key={cell.label} className="flex h-[52px] flex-col justify-center bg-[var(--bg-surface)] px-3">
                    <span className="text-[9.5px] font-medium uppercase tracking-[0.05em] text-[var(--text-secondary)]">
                      {cell.label}
                    </span>
                    <span className="font-mono text-[15px] font-semibold tabular-nums" style={{ color: cell.color }}>
                      {cell.val}
                    </span>
                  </div>
                ))}
              </div>

              {/* Real Yields & Recession Signal Strip */}
              {ry ? (
                <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--border-subtle)] sm:grid-cols-5">
                  <div className="bg-[var(--bg-surface)] px-3 py-2">
                    <div className="text-[9.5px] uppercase text-[var(--text-secondary)]">Реальная ставка ФРС</div>
                    <div
                      className="font-mono text-[13px] font-semibold tabular-nums"
                      style={{ color: ry.real_fed_funds_rate >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
                    >
                      {ry.real_fed_funds_rate >= 0 ? "+" : ""}
                      {ry.real_fed_funds_rate.toFixed(2)}%
                    </div>
                  </div>
                  <div className="bg-[var(--bg-surface)] px-3 py-2">
                    <div className="text-[9.5px] uppercase text-[var(--text-secondary)]">Инфляционные ожидания 10Y</div>
                    <div className="font-mono text-[13px] font-semibold tabular-nums text-[var(--color-warning)]">
                      {ry.breakeven_10y_inflation.toFixed(2)}%
                    </div>
                  </div>
                  <div className="bg-[var(--bg-surface)] px-3 py-2">
                    <div className="text-[9.5px] uppercase text-[var(--text-secondary)]">10Y TIPS Реальная</div>
                    <div className="font-mono text-[13px] font-semibold tabular-nums text-[var(--text-primary)]">
                      {ry.real_yield_10y_tips.toFixed(2)}%
                    </div>
                  </div>
                  <div className="bg-[var(--bg-surface)] px-3 py-2">
                    <div className="text-[9.5px] uppercase text-[var(--text-secondary)]">Спред 10Y-3M</div>
                    <div
                      className="font-mono text-[13px] font-semibold tabular-nums"
                      style={{ color: ry.spread_10y_3m < 0 ? "var(--color-loss)" : "var(--color-profit)" }}
                    >
                      {ry.spread_10y_3m >= 0 ? "+" : ""}
                      {ry.spread_10y_3m.toFixed(2)}%
                    </div>
                  </div>
                  <div className="bg-[var(--bg-surface)] px-3 py-2">
                    <div className="text-[9.5px] uppercase text-[var(--text-secondary)]">Сигнал кривой</div>
                    <div
                      className="text-[12px] font-semibold"
                      style={{ color: ry.spread_10y_3m < 0 ? "var(--color-loss)" : "var(--color-profit)" }}
                    >
                      {ry.recession_signal}
                    </div>
                  </div>
                </div>
              ) : null}

              {/* Row 1: Yield Curve (synced to global period, zero local checkboxes) + FRED Dual Series */}
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                <div className="min-w-0 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-1.5">
                    <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                      Кривая доходности США (1M → 30Y)
                    </span>
                    <span className="font-mono text-[10.5px] font-semibold tabular-nums text-[var(--text-secondary)]">
                      Сегодня · 1М {horizon !== "1Y" ? "· 1Г" : ""} ({horizon})
                    </span>
                  </div>
                  <YieldCurveChart
                    points={data.yield_curve}
                    showToday={true}
                    showM1={true}
                    showY1={horizon !== "1Y"}
                  />
                </div>

                <div className="min-w-0 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-1.5">
                    <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[10.5px]">
                      {FRED_SERIES_TABS.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => setSeries(opt.value)}
                          className={`rounded-[3px] px-2 py-0.5 font-semibold transition-colors ${
                            series === opt.value
                              ? "bg-[var(--color-primary)] text-white"
                              : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                    <span className="font-mono text-[10.5px] font-semibold tabular-nums text-[var(--text-secondary)]">
                      Период: {horizon}
                    </span>
                  </div>
                  <MacroDualChart data={data.macro_chart} />
                </div>
              </div>

              {/* Row 2: US Net Liquidity + Implied Fed Policy Path + Inflation & Labor DataTable */}
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
                <div className="min-w-0 space-y-3 lg:col-span-7">
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                    <div className="mb-2 flex items-center justify-between border-b border-[var(--border-subtle)] pb-1.5">
                      <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                        Чистая ликвидность США (WALCL − TGA − RRP · {horizon})
                      </span>
                      <span className="font-mono text-xs font-bold tabular-nums text-[var(--color-profit)]">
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
                    <div className="bg-[var(--bg-surface)] p-2.5 font-mono tabular-nums">
                      <div className="font-sans text-[9.5px] uppercase text-[var(--text-secondary)]">Текущая EFFR</div>
                      <div className="text-[14px] font-semibold text-[var(--text-primary)]">
                        {data.fed_policy_path.effr_pct.toFixed(2)}%
                      </div>
                    </div>
                    <div className="bg-[var(--bg-surface)] p-2.5 font-mono tabular-nums">
                      <div className="font-sans text-[9.5px] uppercase text-[var(--text-secondary)]">Рынок (US 2Y)</div>
                      <div className="text-[14px] font-semibold text-[var(--color-primary)]">
                        {data.fed_policy_path.us2y_pct.toFixed(2)}%
                      </div>
                    </div>
                    <div className="bg-[var(--bg-surface)] p-2.5 font-mono tabular-nums">
                      <div className="font-sans text-[9.5px] uppercase text-[var(--text-secondary)]">Ожидание (bps)</div>
                      <div
                        className="text-[14px] font-semibold"
                        style={{ color: data.fed_policy_path.implied_delta_bps < 0 ? "var(--color-profit)" : "var(--color-loss)" }}
                      >
                        {data.fed_policy_path.implied_delta_bps >= 0 ? "+" : ""}
                        {data.fed_policy_path.implied_delta_bps} bps ({data.fed_policy_path.implied_25bp_moves}×25bp)
                      </div>
                    </div>
                    <div className="bg-[var(--bg-surface)] p-2.5">
                      <div className="text-[9.5px] uppercase text-[var(--text-secondary)]">Траектория ФРС</div>
                      <div className="text-[12px] font-semibold text-[var(--color-warning)]">
                        {data.fed_policy_path.bias}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="min-w-0 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] lg:col-span-5">
                  <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                    Компоненты инфляции и рынка труда (FRED)
                  </div>
                  <DataTable
                    tableId="macro-inflation-labor"
                    columns={inflationColumns}
                    data={data.inflation_labor}
                    getRowId={(r) => r.name}
                    emptyText="Нет данных FRED"
                    onRowClick={(row) => {
                      setSelectedCountry(null);
                      setSelectedFred(row);
                    }}
                    rowClassName={(r) => (selectedFred?.name === r.name ? "bg-[var(--bg-toolbar)]" : "")}
                  />
                </div>
              </div>

              {selectedFred ? (
                <div className="flex justify-end">
                  <SplitViewInspector
                    open={Boolean(selectedFred)}
                    onClose={() => setSelectedFred(null)}
                    title={selectedFred.name}
                    subtitle={`FRED · Федеральная резервная система США (${horizon})`}
                    badge={selectedFred.date || "FRED"}
                    icon={<Activity className="size-4" />}
                    className="w-full lg:w-[440px]"
                  >
                    {(() => {
                      const parseNum = (s: string) => {
                        const m = String(s || "").replace(",", ".").match(/-?\d+(\.\d+)?/);
                        return m ? Number.parseFloat(m[0]) : null;
                      };
                      const latestNum = parseNum(selectedFred.latest);
                      const prevNum = parseNum(selectedFred.previous);
                      const maxRef = Math.max(Math.abs(latestNum ?? 0), Math.abs(prevNum ?? 0), 1);
                      const isCool = selectedFred.delta.startsWith("-");
                      return (
                        <div className="space-y-3 text-[11.5px]">
                          <div className="grid grid-cols-3 gap-2 font-mono tabular-nums">
                            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                              <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Последнее</div>
                              <div className="mt-0.5 text-[13px] font-bold text-[var(--text-primary)]">
                                {selectedFred.latest}
                              </div>
                            </div>
                            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                              <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Предыдущее</div>
                              <div className="mt-0.5 text-[13px] font-semibold text-[var(--text-secondary)]">
                                {selectedFred.previous}
                              </div>
                            </div>
                            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                              <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Изменение</div>
                              <div
                                className="mt-0.5 text-[13px] font-bold"
                                style={{ color: isCool ? "var(--color-profit)" : "var(--color-warning)" }}
                              >
                                {selectedFred.delta}
                              </div>
                            </div>
                          </div>

                          {latestNum != null && prevNum != null ? (
                            <div className="space-y-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                              <div className="text-[10px] font-semibold uppercase text-[var(--text-secondary)]">
                                Сравнение релизов (тренд)
                              </div>
                              <div className="space-y-1 font-mono text-[10.5px] tabular-nums">
                                <div className="flex items-center gap-2">
                                  <span className="w-16 text-[var(--text-secondary)]">Пред.</span>
                                  <div className="h-2 flex-1 rounded-[2px] bg-[var(--bg-toolbar)]">
                                    <div
                                      className="ht-bar-fill h-full rounded-[2px] bg-[var(--text-secondary)]"
                                      style={{ width: `${Math.min(100, Math.max(4, (Math.abs(prevNum) / maxRef) * 100))}%` }}
                                    />
                                  </div>
                                  <span className="w-16 text-right text-[var(--text-secondary)]">{selectedFred.previous}</span>
                                </div>
                                <div className="flex items-center gap-2">
                                  <span className="w-16 text-[var(--text-primary)]">Факт</span>
                                  <div className="h-2 flex-1 rounded-[2px] bg-[var(--bg-toolbar)]">
                                    <div
                                      className="ht-bar-fill h-full rounded-[2px]"
                                      style={{
                                        width: `${Math.min(100, Math.max(4, (Math.abs(latestNum) / maxRef) * 100))}%`,
                                        backgroundColor: isCool ? "var(--color-profit)" : "var(--color-warning)",
                                      }}
                                    />
                                  </div>
                                  <span className="w-16 text-right font-semibold text-[var(--text-primary)]">
                                    {selectedFred.latest}
                                  </span>
                                </div>
                              </div>
                            </div>
                          ) : null}

                          <div className="space-y-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 text-[11px]">
                            <div className="flex justify-between gap-2">
                              <span className="text-[var(--text-secondary)]">Дата публикации</span>
                              <span className="font-mono text-[var(--text-primary)] tabular-nums">
                                {selectedFred.date || "Актуальный релиз"}
                              </span>
                            </div>
                            <div className="flex justify-between gap-2">
                              <span className="text-[var(--text-secondary)]">Источник</span>
                              <span className="font-mono text-[var(--color-primary)]">FRED / BLS / BEA</span>
                            </div>
                            <div className="flex justify-between gap-2">
                              <span className="text-[var(--text-secondary)]">Сигнал ДКП</span>
                              <span
                                className="font-medium"
                                style={{ color: isCool ? "var(--color-profit)" : "var(--color-warning)" }}
                              >
                                {isCool ? "Охлаждение / дезинфляция" : "Ускорение / инфляционное давление"}
                              </span>
                            </div>
                          </div>
                        </div>
                      );
                    })()}
                  </SplitViewInspector>
                </div>
              ) : null}

              {/* Row 3: Global Central Banks & Economies Matrix (DataTable + SplitViewInspector) */}
              <div className={`grid grid-cols-1 gap-3 ${selectedCountry ? "lg:grid-cols-12 items-start" : ""}`}>
                <div
                  className={`min-w-0 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] ${
                    selectedCountry ? "lg:col-span-8" : ""
                  }`}
                >
                  <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                    Глобальная матрица экономик и Центральных банков ({data.countries.length} стран)
                  </div>
                  <DataTable
                    tableId="macro-countries"
                    columns={countryColumns}
                    data={data.countries}
                    getRowId={(r) => r.code}
                    searchable
                    searchPlaceholder="Поиск страны или ЦБ..."
                    onRowClick={(row) => {
                      setSelectedFred(null);
                      setSelectedCountry(row);
                    }}
                    rowClassName={(r) => (selectedCountry?.code === r.code ? "bg-[var(--bg-toolbar)]" : "")}
                  />
                </div>

                {selectedCountry ? (
                  <SplitViewInspector
                    open={Boolean(selectedCountry)}
                    onClose={() => setSelectedCountry(null)}
                    title={selectedCountry.country}
                    subtitle={`Центральный банк · ${selectedCountry.code}`}
                    badge={`${selectedCountry.policy_rate_pct.toFixed(2)}%`}
                    icon={<Globe className="size-4" />}
                    className="sticky top-0 max-h-[calc(100vh-120px)] w-full lg:col-span-4 lg:w-full"
                  >
                    <div className="space-y-3 text-[11.5px]">
                      <div className="grid grid-cols-2 gap-2 font-mono tabular-nums">
                        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                          <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Ключевая ставка</div>
                          <div className="mt-0.5 text-[14px] font-bold text-[var(--color-primary)]">
                            {selectedCountry.policy_rate_pct.toFixed(2)}%
                          </div>
                        </div>
                        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                          <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Инфляция CPI YoY</div>
                          <div className="mt-0.5 text-[14px] font-bold text-[var(--color-warning)]">
                            {selectedCountry.cpi_yoy_pct.toFixed(2)}%
                          </div>
                        </div>
                        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                          <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Реальная ставка</div>
                          <div
                            className="mt-0.5 text-[14px] font-bold"
                            style={{ color: selectedCountry.real_rate_pct >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
                          >
                            {selectedCountry.real_rate_pct >= 0 ? "+" : ""}
                            {selectedCountry.real_rate_pct.toFixed(2)}%
                          </div>
                        </div>
                        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                          <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Облигации 10Y</div>
                          <div className="mt-0.5 text-[14px] font-bold text-[var(--text-primary)]">
                            {selectedCountry.bond_10y_pct.toFixed(2)}%
                          </div>
                        </div>
                      </div>

                      <div className="space-y-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 text-[11px]">
                        <div className="flex justify-between gap-2">
                          <span className="text-[var(--text-secondary)]">Рост ВВП (YoY)</span>
                          <span className="font-mono font-semibold text-[var(--text-primary)] tabular-nums">
                            {selectedCountry.gdp_yoy_pct >= 0 ? "+" : ""}
                            {selectedCountry.gdp_yoy_pct.toFixed(1)}%
                          </span>
                        </div>
                        <div className="flex justify-between gap-2">
                          <span className="text-[var(--text-secondary)]">Безработица</span>
                          <span className="font-mono text-[var(--text-primary)] tabular-nums">
                            {selectedCountry.unemployment_pct.toFixed(1)}%
                          </span>
                        </div>
                        <div className="flex justify-between gap-2">
                          <span className="text-[var(--text-secondary)]">Госдолг / ВВП</span>
                          <span className="font-mono text-[var(--text-secondary)] tabular-nums">
                            {selectedCountry.debt_to_gdp_pct.toFixed(1)}%
                          </span>
                        </div>
                        <div className="flex justify-between gap-2">
                          <span className="text-[var(--text-secondary)]">Следующее заседание ЦБ</span>
                          <span className="font-mono font-semibold text-[var(--color-primary)] tabular-nums">
                            {selectedCountry.next_meeting}
                          </span>
                        </div>
                        <div className="flex justify-between gap-2">
                          <span className="text-[var(--text-secondary)]">Режим ДКП</span>
                          <span
                            className="font-medium"
                            style={{
                              color:
                                selectedCountry.real_rate_pct > 1
                                  ? "var(--color-loss)"
                                  : selectedCountry.real_rate_pct < 0
                                    ? "var(--color-profit)"
                                    : "var(--color-warning)",
                            }}
                          >
                            {selectedCountry.real_rate_pct > 1
                              ? "Ограничительный (Hawkish)"
                              : selectedCountry.real_rate_pct < 0
                                ? "Стимулирующий (Dovish)"
                                : "Нейтральный"}
                          </span>
                        </div>
                      </div>
                    </div>
                  </SplitViewInspector>
                ) : null}
              </div>
            </>
          )}

          {activeTab === "cot" && (
            <div className="min-w-0 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
              <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
                <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                  Сводка CFTC COT (Managed Money Net · 52W Percentile)
                </span>
                <button
                  type="button"
                  onClick={() => void navigate({ to: "/ownership", search: { tab: "cot" } as never })}
                  className="text-[11px] font-medium text-[var(--color-primary)] hover:underline"
                >
                  Подробно в «Владение и фонды» →
                </button>
              </div>
              <DataTable
                tableId="macro-cot-summary"
                columns={cotColumns}
                data={data.cot_summary ?? []}
                getRowId={(r) => r.contract}
                searchable
                searchPlaceholder="Поиск контракта или тикера..."
                onRowClick={(r) =>
                  void navigate({ to: "/markets/$symbol", params: { symbol: r.linked_symbol } })
                }
                emptyText="Нет данных CFTC COT"
              />
            </div>
          )}

          {activeTab === "sofaz" && <SofazGoldPanel />}

          {activeTab === "open-api" && <OpenMacroDeskPanels us10yYield={data.kpis.us10y_yield} />}

          {activeTab === "polymarket" && <PolymarketMacroCard horizon={horizon} />}
        </div>
      ) : null}
    </TerminalPageShell>
  );
}
