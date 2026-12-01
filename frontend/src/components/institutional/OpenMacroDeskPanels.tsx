import { useCallback, useEffect, useMemo, useState } from "react";

import type { EChartsOption } from "echarts";

import { ChartSkeleton, KpiGridSkeleton, TableSkeleton } from "@/components/core";
import { EChartBox } from "@/components/pro/EChartBox";
import { apiRequest } from "@/framework/api-client";
import { useQuantStream } from "@/framework/use-quant-stream";

interface OpenMacroDeskPayload {
  updated_at_utc: string;
  bis: {
    source: string;
    total_central_banks: number;
    fx_otc_turnover_daily_t: number;
    otc_derivatives_notional_t: number;
    policy_rates: Array<{
      iso2: string;
      iso3: string;
      country: string;
      rate_pct: number;
      prev_pct: number;
      delta_bps: number;
      credit_gap_pct: number;
      dsr_pct: number;
      reer: number;
      neer: number;
    }>;
  };
  ecb: {
    source: string;
    us10y_minus_eu10y_pct: number;
    us10y_minus_eu10y_bps: number;
    yield_curve_comparison: Array<{ tenor: string; eu_aaa: number; us_tsy: number }>;
    hicp_breakdown: Array<{
      region: string;
      code: string;
      hicp_yoy_pct: number;
      core_hicp_pct: number;
      m1_yoy_pct: number;
      m2_yoy_pct: number;
      m3_yoy_pct: number;
    }>;
  };
  eia: {
    configured: boolean;
    note: string | null;
    kpis: {
      crude_stocks_mb: number;
      crude_delta_mb: number;
      cushing_ok_mb: number;
      refinery_utilization_pct: number;
      natgas_storage_bcf: number;
      natgas_delta_bcf: number;
      us_crude_production_mbd: number;
      us_net_imports_mbd: number;
    };
    series: {
      weeks: string[];
      crude_stocks_mb: number[];
      natgas_bcf: number[];
      wti_usd: number[];
      ng_usd: number[];
    };
  };
  gie: {
    configured: boolean;
    note: string | null;
    eu_full_pct: number;
    countries: Array<{ code: string; country: string; gas_full_pct: number; delta_1d_pct: number; gas_twh: number; lng_full_pct: number }>;
  };
  bls: {
    configured: boolean;
    note: string | null;
    series: Array<{ series_id: string; name: string; value: string; prev: string; unit: string; period: string }>;
  };
  usda: {
    configured: boolean;
    note: string | null;
    commodities: Array<{ commodity: string; production_mt: number; ending_stocks_mt: number; exports_mt: number; stocks_to_use_pct: number; yoy_stocks_pct: number }>;
  };
  treasury_fiscal: {
    debt_to_penny_t: number;
    debt_date: string;
    avg_interest_rate_pct: number;
    auctions: Array<{
      issue_date: string;
      tenor: string;
      bid_to_cover: number;
      high_yield_pct: number;
      tail_bps: number;
      indirect_pct: number;
      offering_b: number;
    }>;
  };
  fedwatch_gdpnow: {
    gdpnow: {
      quarter: string;
      estimate_pct: number;
      prev_estimate_pct: number;
      next_update: string;
      subcomponents: Array<{ name: string; contribution_pct: number }>;
    };
    fedwatch: {
      current_target_band: string;
      meetings: Array<{ meeting: string; cut_50_pct: number; cut_25_pct: number; hold_pct: number; hike_25_pct: number }>;
    };
  };
  comex: {
    gold: {
      registered_oz: number;
      eligible_oz: number;
      daily_delta_oz: number;
      registered_share_pct: number;
      dates: string[];
      registered_series_moz: number[];
      eligible_series_moz: number[];
      depositories: Array<{ name: string; registered_oz: number; eligible_oz: number; delta_1d_oz: number }>;
    };
    silver: {
      registered_oz: number;
      eligible_oz: number;
      daily_delta_oz: number;
      registered_share_pct: number;
      dates: string[];
      registered_series_moz: number[];
      eligible_series_moz: number[];
      depositories: Array<{ name: string; registered_oz: number; eligible_oz: number; delta_1d_oz: number }>;
    };
  };
  macro_regime: {
    quadrant: string;
    quadrant_ru: string;
    indicators: {
      hy_oas_pct: number;
      stlfsi4: number;
      sahm_rule: number;
      sahm_triggered: boolean;
      credit_stress_level: string;
    };
    quadrants: Array<{ id: string; label: string; favored: string; active: boolean }>;
  };
  nyfed: {
    rates: { sofr_pct: number; effr_pct: number; sofr_minus_effr_bps: number };
    repo_operations: { reverse_repo_b: number; repo_b: number; counterparties: number };
    soma_qt_pace: {
      total_soma_t: number;
      treasuries_t: number;
      mbs_t: number;
      monthly_runoff_cap_b: number;
      maturity_buckets: Array<{ bucket: string; amount_b: number }>;
    };
    primary_dealers: { net_treasury_pos_b: number; net_mbs_pos_b: number; financing_repo_t: number };
  };
  cleveland_fed: {
    month_label: string;
    cpi_yoy_pct: number;
    core_cpi_yoy_pct: number;
    pce_yoy_pct: number;
    core_pce_yoy_pct: number;
    consensus_cpi_yoy_pct: number;
    surprise_bias: string;
  };
  cboe: {
    indices: Record<string, number>;
    vix_vix3m_ratio: number;
    term_structure: string;
    is_backwardation: boolean;
  };
  tic_oecd: {
    tic_total_foreign_b: number;
    tic_holders: Array<{ iso3: string; country: string; holdings_b: number; delta_1m_b: number; delta_12m_b: number }>;
    oecd_months: string[];
    oecd_cli: Array<{ iso3: string; country: string; latest: number; delta_3m: number; phase: string; series: number[] }>;
  };
}

type DeskTab = "bis_ecb" | "energy_agro" | "liquidity_nyfed" | "regime_fedwatch" | "comex_cboe_tic";

const DESK_TABS: Array<{ id: DeskTab; label: string }> = [
  { id: "bis_ecb", label: "ЦБ мира (BIS) + ЕС (ECB)" },
  { id: "energy_agro", label: "Энергетика (EIA / GIE) и Агро (USDA)" },
  { id: "liquidity_nyfed", label: "Минфин США + NY Fed (SOMA / Repo)" },
  { id: "regime_fedwatch", label: "FedWatch / GDPNow / Режим FRED / BLS" },
  { id: "comex_cboe_tic", label: "COMEX + Cboe VIX/GVZ/OVX + TIC / OECD" },
];

export function OpenMacroDeskPanels({ us10yYield = 4.38 }: { us10yYield?: number }) {
  const [desk, setDesk] = useState<OpenMacroDeskPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<DeskTab>("bis_ecb");
  const [bisQuery, setBisQuery] = useState("");
  const [comexMetal, setComexMetal] = useState<"gold" | "silver">("gold");

  const loadDesk = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await apiRequest<OpenMacroDeskPayload>(
        `/institutional/macro/open-desk?us10y=${encodeURIComponent(us10yYield.toFixed(2))}`,
      );
      setDesk(res);
    } catch {
      // Graceful degradation: never crash /macro
    } finally {
      if (!silent) setLoading(false);
    }
  }, [us10yYield]);

  useEffect(() => {
    void loadDesk(false);
  }, [loadDesk]);

  useQuantStream((evt) => {
    if (evt.type === "quant_signal" && evt.data?.domain === "macro") {
      void loadDesk(true);
    }
  });

  const ecbCurveOption = useMemo<EChartsOption>(() => {
    if (!desk) return {};
    const pts = desk.ecb.yield_curve_comparison;
    return {
      tooltip: { trigger: "axis" },
      legend: { top: 0, textStyle: { fontSize: 11 } },
      grid: { left: 42, right: 16, top: 32, bottom: 26 },
      xAxis: { type: "category", data: pts.map((p) => p.tenor) },
      yAxis: { type: "value", axisLabel: { formatter: "{value}%" } },
      series: [
        { name: "США Treasury (%)", type: "line", smooth: true, data: pts.map((p) => p.us_tsy), itemStyle: { color: "#2563EB" } },
        { name: "Еврозона AAA (%)", type: "line", smooth: true, data: pts.map((p) => p.eu_aaa), itemStyle: { color: "#10B981" } },
      ],
    };
  }, [desk]);

  const eiaChartOption = useMemo<EChartsOption>(() => {
    if (!desk) return {};
    return {
      tooltip: { trigger: "axis" },
      legend: { top: 0, textStyle: { fontSize: 11 } },
      grid: { left: 48, right: 48, top: 32, bottom: 26 },
      xAxis: { type: "category", data: desk.eia.series.weeks },
      yAxis: [
        { type: "value", name: "Запасы (М барр.)", splitLine: { show: true } },
        { type: "value", name: "WTI ($)", splitLine: { show: false } },
      ],
      series: [
        { name: "Запасы нефти США (М барр.)", type: "bar", data: desk.eia.series.crude_stocks_mb, itemStyle: { color: "#3B82F6" } },
        { name: "Цена WTI ($)", type: "line", yAxisIndex: 1, smooth: true, data: desk.eia.series.wti_usd, itemStyle: { color: "#F59E0B" } },
      ],
    };
  }, [desk]);

  const somaChartOption = useMemo<EChartsOption>(() => {
    if (!desk) return {};
    const buckets = desk.nyfed.soma_qt_pace.maturity_buckets;
    return {
      tooltip: { trigger: "axis" },
      grid: { left: 48, right: 16, top: 24, bottom: 26 },
      xAxis: { type: "category", data: buckets.map((b) => b.bucket) },
      yAxis: { type: "value", axisLabel: { formatter: "${value}B" } },
      series: [
        { name: "Погашения SOMA ($B)", type: "bar", data: buckets.map((b) => b.amount_b), itemStyle: { color: "#6366F1" } },
      ],
    };
  }, [desk]);

  const fedwatchOption = useMemo<EChartsOption>(() => {
    if (!desk) return {};
    const mtgs = desk.fedwatch_gdpnow.fedwatch.meetings;
    return {
      tooltip: { trigger: "axis", axisPointer: { type: "shadow" } },
      legend: { top: 0, textStyle: { fontSize: 11 } },
      grid: { left: 40, right: 16, top: 32, bottom: 26 },
      xAxis: { type: "category", data: mtgs.map((m) => m.meeting) },
      yAxis: { type: "value", max: 100, axisLabel: { formatter: "{value}%" } },
      series: [
        { name: "Снижение -50 bps", type: "bar", stack: "fomc", data: mtgs.map((m) => m.cut_50_pct), itemStyle: { color: "#059669" } },
        { name: "Снижение -25 bps", type: "bar", stack: "fomc", data: mtgs.map((m) => m.cut_25_pct), itemStyle: { color: "#10B981" } },
        { name: "Пауза (Hold)", type: "bar", stack: "fomc", data: mtgs.map((m) => m.hold_pct), itemStyle: { color: "#64748B" } },
        { name: "Повышение +25 bps", type: "bar", stack: "fomc", data: mtgs.map((m) => m.hike_25_pct), itemStyle: { color: "#EF4444" } },
      ],
    };
  }, [desk]);

  const comexChartOption = useMemo<EChartsOption>(() => {
    if (!desk) return {};
    const m = desk.comex[comexMetal];
    return {
      tooltip: { trigger: "axis" },
      legend: { top: 0, textStyle: { fontSize: 11 } },
      grid: { left: 48, right: 16, top: 32, bottom: 26 },
      xAxis: { type: "category", data: m.dates },
      yAxis: { type: "value", axisLabel: { formatter: "{value}M oz" } },
      series: [
        { name: "Registered (к поставке)", type: "line", smooth: true, data: m.registered_series_moz, itemStyle: { color: "#F59E0B" } },
        { name: "Eligible (на хранении)", type: "line", smooth: true, data: m.eligible_series_moz, itemStyle: { color: "#3B82F6" } },
      ],
    };
  }, [desk, comexMetal]);

  const oecdChartOption = useMemo<EChartsOption>(() => {
    if (!desk) return {};
    const colors = ["#2563EB", "#EF4444", "#10B981", "#F59E0B", "#8B5CF6"];
    return {
      tooltip: { trigger: "axis" },
      legend: { top: 0, textStyle: { fontSize: 11 } },
      grid: { left: 44, right: 16, top: 32, bottom: 26 },
      xAxis: { type: "category", data: desk.tic_oecd.oecd_months },
      yAxis: { type: "value", min: 98.5, max: 101.5 },
      series: desk.tic_oecd.oecd_cli.map((c, idx) => ({
        name: c.country,
        type: "line",
        smooth: true,
        data: c.series,
        itemStyle: { color: colors[idx % colors.length] },
      })),
    };
  }, [desk]);

  if (loading) {
    return (
      <div className="space-y-3 border-t border-border pt-4">
        <KpiGridSkeleton count={4} />
        <ChartSkeleton height={240} />
        <TableSkeleton rows={6} columns={5} />
      </div>
    );
  }

  if (!desk) return null;

  const filteredBis = desk.bis.policy_rates.filter((r) => {
    if (!bisQuery.trim()) return true;
    const q = bisQuery.trim().toLowerCase();
    return r.country.toLowerCase().includes(q) || r.iso3.toLowerCase().includes(q) || r.iso2.toLowerCase().includes(q);
  });

  return (
    <section className="space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold tracking-tight text-foreground">
            Открытые институциональные API (BIS · ECB · EIA · NY Fed · COMEX · Cboe · OECD)
          </h2>
          <p className="text-[11px] text-muted-foreground">
            Серверный кэш, обновление по потоку /ws/quant · Опциональные ключи читаются из /etc/huseynovlar/config.env
          </p>
        </div>
        <div className="flex flex-wrap gap-1">
          {DESK_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`rounded border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                tab === t.id
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-card text-muted-foreground hover:text-foreground"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* TAB 1: BIS Stats SDMX + ECB Data Portal */}
      {tab === "bis_ecb" && (
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="rounded border border-border bg-card p-3 lg:col-span-7">
              <div className="mb-2 flex items-center justify-between">
                <div>
                  <div className="text-xs font-semibold text-foreground">Кривая доходности: США Treasury vs Еврозона AAA (ECB)</div>
                  <div className="text-[11px] text-muted-foreground">
                    Спред US10Y − EU10Y:{" "}
                    <span className="font-mono font-semibold tabular-nums text-foreground">
                      {desk.ecb.us10y_minus_eu10y_pct >= 0 ? "+" : ""}
                      {desk.ecb.us10y_minus_eu10y_pct.toFixed(2)}% ({desk.ecb.us10y_minus_eu10y_bps} bps)
                    </span>
                  </div>
                </div>
                <span className="rounded border border-border px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                  EURUSD Драйвер
                </span>
              </div>
              <EChartBox option={ecbCurveOption} height={220} />
            </div>

            <div className="rounded border border-border bg-card p-3 lg:col-span-5">
              <div className="mb-2 text-xs font-semibold text-foreground">Еврозона: HICP и Денежная масса M1 / M2 / M3 (ECB)</div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[11px]">
                  <thead className="border-b border-border text-[10px] uppercase text-muted-foreground">
                    <tr>
                      <th className="py-1.5">Регион</th>
                      <th className="py-1.5 text-right">HICP</th>
                      <th className="py-1.5 text-right">Core</th>
                      <th className="py-1.5 text-right">M1</th>
                      <th className="py-1.5 text-right">M3</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border font-mono tabular-nums">
                    {desk.ecb.hicp_breakdown.map((row) => (
                      <tr key={row.code}>
                        <td className="py-1.5 font-sans font-medium text-foreground">{row.region}</td>
                        <td className="py-1.5 text-right">{row.hicp_yoy_pct.toFixed(1)}%</td>
                        <td className="py-1.5 text-right">{row.core_hicp_pct.toFixed(1)}%</td>
                        <td className="py-1.5 text-right text-emerald-500">+{row.m1_yoy_pct.toFixed(1)}%</td>
                        <td className="py-1.5 text-right">+{row.m3_yoy_pct.toFixed(1)}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2 border-t border-border pt-2 text-[11px]">
                <div className="rounded border border-border bg-muted/40 p-2">
                  <div className="text-[10px] text-muted-foreground">BIS Глобальный FX оборот</div>
                  <div className="font-mono text-sm font-semibold tabular-nums">${desk.bis.fx_otc_turnover_daily_t.toFixed(1)}T / день</div>
                </div>
                <div className="rounded border border-border bg-muted/40 p-2">
                  <div className="text-[10px] text-muted-foreground">BIS OTC-деривативы (Номинал)</div>
                  <div className="font-mono text-sm font-semibold tabular-nums">${desk.bis.otc_derivatives_notional_t.toFixed(0)}T</div>
                </div>
              </div>
            </div>
          </div>

          <div className="rounded border border-border bg-card p-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-semibold text-foreground">
                Глобальные ставки ЦБ мира ({desk.bis.total_central_banks} стран) · Credit-to-GDP Gap · DSR · REER/NEER (BIS SDMX)
              </div>
              <input
                type="text"
                value={bisQuery}
                onChange={(e) => setBisQuery(e.target.value)}
                placeholder="Поиск страны (США, Япония, AZ…)"
                className="w-56 rounded border border-border bg-background px-2 py-1 text-xs text-foreground outline-none focus:border-primary"
              />
            </div>
            <div className="max-h-72 overflow-y-auto">
              <table className="w-full text-left text-[11px]">
                <thead className="sticky top-0 border-b border-border bg-card text-[10px] uppercase text-muted-foreground">
                  <tr>
                    <th className="py-1.5">Центральный банк</th>
                    <th className="py-1.5 text-right">Ставка</th>
                    <th className="py-1.5 text-right">Δ (bps)</th>
                    <th className="py-1.5 text-right">Credit Gap</th>
                    <th className="py-1.5 text-right">DSR %</th>
                    <th className="py-1.5 text-right">REER</th>
                    <th className="py-1.5 text-right">NEER</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border font-mono tabular-nums">
                  {filteredBis.map((r) => (
                    <tr key={r.iso3} className="hover:bg-muted/30">
                      <td className="py-1.5 font-sans font-medium text-foreground">{r.country}</td>
                      <td className="py-1.5 text-right font-semibold">{r.rate_pct.toFixed(2)}%</td>
                      <td className={`py-1.5 text-right ${r.delta_bps > 0 ? "text-red-500" : r.delta_bps < 0 ? "text-emerald-500" : "text-muted-foreground"}`}>
                        {r.delta_bps > 0 ? `+${r.delta_bps}` : r.delta_bps}
                      </td>
                      <td className={`py-1.5 text-right ${r.credit_gap_pct >= 5 ? "font-semibold text-amber-500" : ""}`}>
                        {r.credit_gap_pct >= 0 ? "+" : ""}
                        {r.credit_gap_pct.toFixed(1)}%
                      </td>
                      <td className="py-1.5 text-right">{r.dsr_pct.toFixed(1)}%</td>
                      <td className="py-1.5 text-right">{r.reer.toFixed(1)}</td>
                      <td className="py-1.5 text-right text-muted-foreground">{r.neer.toFixed(1)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: EIA Energy + GIE AGSI+/ALSI + USDA Agro */}
      {tab === "energy_agro" && (
        <div className="space-y-3">
          {(desk.eia.note || desk.gie.note || desk.usda.note) && (
            <div className="rounded border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-600 dark:text-amber-400">
              {desk.eia.note || desk.gie.note || desk.usda.note}
            </div>
          )}
          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            <div className="rounded border border-border bg-card p-2.5">
              <div className="text-[10px] uppercase text-muted-foreground">Запасы нефти США (EIA)</div>
              <div className="font-mono text-base font-semibold tabular-nums">{desk.eia.kpis.crude_stocks_mb}M барр.</div>
              <div className="font-mono text-[11px] text-muted-foreground">Δ {desk.eia.kpis.crude_delta_mb >= 0 ? "+" : ""}{desk.eia.kpis.crude_delta_mb}M · Cushing {desk.eia.kpis.cushing_ok_mb}M</div>
            </div>
            <div className="rounded border border-border bg-card p-2.5">
              <div className="text-[10px] uppercase text-muted-foreground">Загрузка НПЗ США</div>
              <div className="font-mono text-base font-semibold tabular-nums">{desk.eia.kpis.refinery_utilization_pct}%</div>
              <div className="font-mono text-[11px] text-muted-foreground">Добыча {desk.eia.kpis.us_crude_production_mbd}M б/д</div>
            </div>
            <div className="rounded border border-border bg-card p-2.5">
              <div className="text-[10px] uppercase text-muted-foreground">Газ США (Подземные ПХГ)</div>
              <div className="font-mono text-base font-semibold tabular-nums">{desk.eia.kpis.natgas_storage_bcf} Bcf</div>
              <div className="font-mono text-[11px] text-muted-foreground">Δ {desk.eia.kpis.natgas_delta_bcf} Bcf / нед.</div>
            </div>
            <div className="rounded border border-border bg-card p-2.5">
              <div className="text-[10px] uppercase text-muted-foreground">ПХГ Газа ЕС (GIE AGSI+)</div>
              <div className="font-mono text-base font-semibold tabular-nums">{desk.gie.eu_full_pct.toFixed(1)}%</div>
              <div className="font-mono text-[11px] text-muted-foreground">Ежедневный баланс ЕС и СПГ</div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="rounded border border-border bg-card p-3 lg:col-span-7">
              <div className="mb-2 text-xs font-semibold">Запасы сырой нефти США (EIA) vs Цена WTI ($)</div>
              <EChartBox option={eiaChartOption} height={220} />
            </div>
            <div className="rounded border border-border bg-card p-3 lg:col-span-5">
              <div className="mb-2 text-xs font-semibold">Хранилища газа и СПГ ЕС (GIE AGSI+ / ALSI)</div>
              <table className="w-full text-left text-[11px]">
                <thead className="border-b border-border text-[10px] uppercase text-muted-foreground">
                  <tr>
                    <th className="py-1">Страна</th>
                    <th className="py-1 text-right">ПХГ %</th>
                    <th className="py-1 text-right">Δ 1Д</th>
                    <th className="py-1 text-right">СПГ %</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border font-mono tabular-nums">
                  {desk.gie.countries.map((c) => (
                    <tr key={c.code}>
                      <td className="py-1.5 font-sans font-medium">{c.country}</td>
                      <td className="py-1.5 text-right font-semibold">{c.gas_full_pct.toFixed(1)}%</td>
                      <td className="py-1.5 text-right text-red-500">{c.delta_1d_pct.toFixed(2)}%</td>
                      <td className="py-1.5 text-right">{c.lng_full_pct.toFixed(1)}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="rounded border border-border bg-card p-3">
            <div className="mb-2 text-xs font-semibold">Глобальный баланс агро-сырья (USDA FAS PSD)</div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[11px]">
                <thead className="border-b border-border text-[10px] uppercase text-muted-foreground">
                  <tr>
                    <th className="py-1">Культура</th>
                    <th className="py-1 text-right">Производство (Мт)</th>
                    <th className="py-1 text-right">Конечные запасы (Мт)</th>
                    <th className="py-1 text-right">Экспорт (Мт)</th>
                    <th className="py-1 text-right">Stocks/Use %</th>
                    <th className="py-1 text-right">Запасы YoY</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border font-mono tabular-nums">
                  {desk.usda.commodities.map((c) => (
                    <tr key={c.commodity}>
                      <td className="py-1.5 font-sans font-medium">{c.commodity}</td>
                      <td className="py-1.5 text-right">{c.production_mt.toFixed(1)}</td>
                      <td className="py-1.5 text-right">{c.ending_stocks_mt.toFixed(1)}</td>
                      <td className="py-1.5 text-right">{c.exports_mt.toFixed(1)}</td>
                      <td className="py-1.5 text-right">{c.stocks_to_use_pct.toFixed(1)}%</td>
                      <td className={`py-1.5 text-right ${c.yoy_stocks_pct < 0 ? "text-amber-500" : "text-emerald-500"}`}>
                        {c.yoy_stocks_pct >= 0 ? "+" : ""}
                        {c.yoy_stocks_pct.toFixed(1)}%
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: U.S. Treasury Fiscal Data + NY Fed (SOMA / Repo / PD) */}
      {tab === "liquidity_nyfed" && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            <div className="rounded border border-border bg-card p-2.5">
              <div className="text-[10px] uppercase text-muted-foreground">Госдолг США (Debt to the Penny)</div>
              <div className="font-mono text-base font-semibold tabular-nums">${desk.treasury_fiscal.debt_to_penny_t.toFixed(2)}T</div>
              <div className="font-mono text-[11px] text-muted-foreground">Ср. ставка: {desk.treasury_fiscal.avg_interest_rate_pct}%</div>
            </div>
            <div className="rounded border border-border bg-card p-2.5">
              <div className="text-[10px] uppercase text-muted-foreground">NY Fed SOFR / EFFR</div>
              <div className="font-mono text-base font-semibold tabular-nums">{desk.nyfed.rates.sofr_pct}% / {desk.nyfed.rates.effr_pct}%</div>
              <div className="font-mono text-[11px] text-muted-foreground">Спред {desk.nyfed.rates.sofr_minus_effr_bps} bps</div>
            </div>
            <div className="rounded border border-border bg-card p-2.5">
              <div className="text-[10px] uppercase text-muted-foreground">Reverse Repo (ON RRP)</div>
              <div className="font-mono text-base font-semibold tabular-nums">${desk.nyfed.repo_operations.reverse_repo_b.toFixed(1)}B</div>
              <div className="font-mono text-[11px] text-muted-foreground">Контрагентов: {desk.nyfed.repo_operations.counterparties}</div>
            </div>
            <div className="rounded border border-border bg-card p-2.5">
              <div className="text-[10px] uppercase text-muted-foreground">Портфель ФРС SOMA (QT)</div>
              <div className="font-mono text-base font-semibold tabular-nums">${desk.nyfed.soma_qt_pace.total_soma_t.toFixed(2)}T</div>
              <div className="font-mono text-[11px] text-muted-foreground">Лимит QT: ${desk.nyfed.soma_qt_pace.monthly_runoff_cap_b}B/мес · PD: ${desk.nyfed.primary_dealers.net_treasury_pos_b}B</div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="rounded border border-border bg-card p-3 lg:col-span-7">
              <div className="mb-2 text-xs font-semibold">Свежие аукционы Минфина США (2Y / 5Y / 10Y / 30Y)</div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[11px]">
                  <thead className="border-b border-border text-[10px] uppercase text-muted-foreground">
                    <tr>
                      <th className="py-1">Дата</th>
                      <th className="py-1">Выпуск</th>
                      <th className="py-1 text-right">Bid/Cover</th>
                      <th className="py-1 text-right">High Yield</th>
                      <th className="py-1 text-right">Tail (bps)</th>
                      <th className="py-1 text-right">Indirect %</th>
                      <th className="py-1 text-right">Объём</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border font-mono tabular-nums">
                    {desk.treasury_fiscal.auctions.map((a, idx) => (
                      <tr key={`${a.issue_date}-${idx}`}>
                        <td className="py-1.5 text-muted-foreground">{a.issue_date}</td>
                        <td className="py-1.5 font-sans font-medium">{a.tenor}</td>
                        <td className="py-1.5 text-right font-semibold">{a.bid_to_cover.toFixed(2)}x</td>
                        <td className="py-1.5 text-right">{a.high_yield_pct.toFixed(3)}%</td>
                        <td className={`py-1.5 text-right ${a.tail_bps > 0 ? "text-red-500" : "text-emerald-500"}`}>
                          {a.tail_bps > 0 ? `+${a.tail_bps.toFixed(1)}` : a.tail_bps.toFixed(1)}
                        </td>
                        <td className="py-1.5 text-right">{a.indirect_pct.toFixed(1)}%</td>
                        <td className="py-1.5 text-right">${a.offering_b.toFixed(0)}B</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="rounded border border-border bg-card p-3 lg:col-span-5">
              <div className="mb-2 text-xs font-semibold">Профиль погашений SOMA ФРС (NY Fed)</div>
              <EChartBox option={somaChartOption} height={210} />
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: FedWatch + GDPNow + FRED Macro Regime + Cleveland Fed + BLS */}
      {tab === "regime_fedwatch" && (
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="rounded border border-border bg-card p-3 lg:col-span-5">
              <div className="mb-2 flex items-center justify-between">
                <div className="text-xs font-semibold">Макро-режим (4-квадрантный классификатор FRED)</div>
                <span className="rounded border border-primary/50 bg-primary/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-primary">
                  {desk.macro_regime.quadrant}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {desk.macro_regime.quadrants.map((q) => (
                  <div
                    key={q.id}
                    className={`rounded border p-2 text-[11px] ${
                      q.active ? "border-primary bg-primary/10 text-foreground" : "border-border bg-muted/20 text-muted-foreground"
                    }`}
                  >
                    <div className="font-semibold">{q.label}</div>
                    <div className="mt-0.5 text-[10px]">{q.favored}</div>
                  </div>
                ))}
              </div>
              <div className="mt-2.5 grid grid-cols-3 gap-2 border-t border-border pt-2 font-mono text-[11px] tabular-nums">
                <div>
                  <div className="text-[10px] text-muted-foreground">HY OAS</div>
                  <div className="font-semibold">{desk.macro_regime.indicators.hy_oas_pct.toFixed(2)}%</div>
                </div>
                <div>
                  <div className="text-[10px] text-muted-foreground">STLFSI4</div>
                  <div className="font-semibold">{desk.macro_regime.indicators.stlfsi4.toFixed(2)}</div>
                </div>
                <div>
                  <div className="text-[10px] text-muted-foreground">Sahm Rule</div>
                  <div className={`font-semibold ${desk.macro_regime.indicators.sahm_triggered ? "text-red-500" : "text-emerald-500"}`}>
                    {desk.macro_regime.indicators.sahm_rule.toFixed(2)}
                  </div>
                </div>
              </div>
            </div>

            <div className="rounded border border-border bg-card p-3 lg:col-span-7">
              <div className="mb-1 flex items-center justify-between">
                <div className="text-xs font-semibold">Вероятности ставки ФРС (FedWatch · {desk.fedwatch_gdpnow.fedwatch.current_target_band})</div>
                <div className="font-mono text-[11px] font-semibold tabular-nums text-emerald-500">
                  Atlanta Fed GDPNow ({desk.fedwatch_gdpnow.gdpnow.quarter}): +{desk.fedwatch_gdpnow.gdpnow.estimate_pct}%
                </div>
              </div>
              <EChartBox option={fedwatchOption} height={200} />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="rounded border border-border bg-card p-3 lg:col-span-5">
              <div className="mb-2 text-xs font-semibold">Cleveland Fed Inflation Nowcasting ({desk.cleveland_fed.month_label})</div>
              <div className="grid grid-cols-2 gap-2 font-mono tabular-nums">
                <div className="rounded border border-border bg-muted/30 p-2">
                  <div className="text-[10px] text-muted-foreground">CPI YoY Nowcast</div>
                  <div className="text-base font-semibold">{desk.cleveland_fed.cpi_yoy_pct.toFixed(2)}%</div>
                </div>
                <div className="rounded border border-border bg-muted/30 p-2">
                  <div className="text-[10px] text-muted-foreground">Core CPI YoY</div>
                  <div className="text-base font-semibold">{desk.cleveland_fed.core_cpi_yoy_pct.toFixed(2)}%</div>
                </div>
                <div className="rounded border border-border bg-muted/30 p-2">
                  <div className="text-[10px] text-muted-foreground">PCE YoY Nowcast</div>
                  <div className="text-base font-semibold">{desk.cleveland_fed.pce_yoy_pct.toFixed(2)}%</div>
                </div>
                <div className="rounded border border-border bg-muted/30 p-2">
                  <div className="text-[10px] text-muted-foreground">Core PCE YoY</div>
                  <div className="text-base font-semibold">{desk.cleveland_fed.core_pce_yoy_pct.toFixed(2)}%</div>
                </div>
              </div>
              <div className="mt-2 text-[11px] text-muted-foreground">
                Консенсус CPI: {desk.cleveland_fed.consensus_cpi_yoy_pct.toFixed(2)}% · {desk.cleveland_fed.surprise_bias}
              </div>
            </div>

            <div className="rounded border border-border bg-card p-3 lg:col-span-7">
              <div className="mb-2 flex items-center justify-between">
                <div className="text-xs font-semibold">Первоисточник рынка труда и цен США (BLS Public API v2)</div>
                {desk.bls.note && <span className="text-[10px] text-amber-500">Ключ BLS_API_KEY не задан</span>}
              </div>
              <table className="w-full text-left text-[11px]">
                <thead className="border-b border-border text-[10px] uppercase text-muted-foreground">
                  <tr>
                    <th className="py-1">Показатель</th>
                    <th className="py-1 text-right">Текущее</th>
                    <th className="py-1 text-right">Пред.</th>
                    <th className="py-1 text-right">Период</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border font-mono tabular-nums">
                  {desk.bls.series.map((s) => (
                    <tr key={s.series_id}>
                      <td className="py-1.5 font-sans font-medium">{s.name}</td>
                      <td className="py-1.5 text-right font-semibold">{s.value}</td>
                      <td className="py-1.5 text-right text-muted-foreground">{s.prev}</td>
                      <td className="py-1.5 text-right text-muted-foreground">{s.period}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 5: COMEX Vaults + Cboe Volatility + Treasury TIC + OECD CLI */}
      {tab === "comex_cboe_tic" && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2 md:grid-cols-6">
            {Object.entries(desk.cboe.indices).map(([sym, val]) => (
              <div key={sym} className="rounded border border-border bg-card p-2">
                <div className="text-[10px] uppercase text-muted-foreground">Cboe {sym}</div>
                <div className="font-mono text-sm font-semibold tabular-nums">{val.toFixed(2)}</div>
              </div>
            ))}
          </div>
          <div className="rounded border border-border bg-card px-3 py-1.5 text-[11px] flex flex-wrap items-center justify-between gap-2">
            <span>
              Терм-структура VIX / VIX3M:{" "}
              <strong className="font-mono tabular-nums">{desk.cboe.vix_vix3m_ratio.toFixed(3)}</strong> —{" "}
              <span className={desk.cboe.is_backwardation ? "font-semibold text-red-500" : "font-semibold text-emerald-500"}>
                {desk.cboe.term_structure}
              </span>
            </span>
            <span className="text-muted-foreground">
              GVZ (Золото): <strong className="font-mono text-foreground">{desk.cboe.indices.GVZ?.toFixed(2)}</strong> · OVX (Нефть):{" "}
              <strong className="font-mono text-foreground">{desk.cboe.indices.OVX?.toFixed(2)}</strong>
            </span>
          </div>

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="rounded border border-border bg-card p-3 lg:col-span-6">
              <div className="mb-2 flex items-center justify-between">
                <div className="text-xs font-semibold">Физические запасы COMEX (Registered vs Eligible)</div>
                <div className="flex gap-1">
                  <button
                    type="button"
                    onClick={() => setComexMetal("gold")}
                    className={`rounded border px-2 py-0.5 text-[10px] ${comexMetal === "gold" ? "border-primary bg-primary text-primary-foreground" : "border-border"}`}
                  >
                    Золото (XAU)
                  </button>
                  <button
                    type="button"
                    onClick={() => setComexMetal("silver")}
                    className={`rounded border px-2 py-0.5 text-[10px] ${comexMetal === "silver" ? "border-primary bg-primary text-primary-foreground" : "border-border"}`}
                  >
                    Серебро (XAG)
                  </button>
                </div>
              </div>
              <EChartBox option={comexChartOption} height={190} />
              <div className="mt-2 overflow-x-auto">
                <table className="w-full text-left text-[11px]">
                  <thead className="border-b border-border text-[10px] uppercase text-muted-foreground">
                    <tr>
                      <th className="py-1">Депозитарий</th>
                      <th className="py-1 text-right">Registered (oz)</th>
                      <th className="py-1 text-right">Eligible (oz)</th>
                      <th className="py-1 text-right">Δ 1Д</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border font-mono tabular-nums">
                    {desk.comex[comexMetal].depositories.map((d) => (
                      <tr key={d.name}>
                        <td className="py-1 font-sans">{d.name}</td>
                        <td className="py-1 text-right">{d.registered_oz.toLocaleString("en-US")}</td>
                        <td className="py-1 text-right text-muted-foreground">{d.eligible_oz.toLocaleString("en-US")}</td>
                        <td className={`py-1 text-right ${d.delta_1d_oz < 0 ? "text-red-500" : "text-emerald-500"}`}>
                          {d.delta_1d_oz >= 0 ? "+" : ""}
                          {d.delta_1d_oz.toLocaleString("en-US")}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="space-y-3 lg:col-span-6">
              <div className="rounded border border-border bg-card p-3">
                <div className="mb-2 text-xs font-semibold">Опережающие индикаторы G20 (OECD SDMX CLI)</div>
                <EChartBox option={oecdChartOption} height={180} />
              </div>

              <div className="rounded border border-border bg-card p-3">
                <div className="mb-2 flex items-center justify-between text-xs font-semibold">
                  <span>Иностранные держатели госдолга США (Treasury TIC)</span>
                  <span className="font-mono text-[11px] tabular-nums text-muted-foreground">Всего: ${desk.tic_oecd.tic_total_foreign_b.toFixed(0)}B</span>
                </div>
                <div className="max-h-48 overflow-y-auto">
                  <table className="w-full text-left text-[11px]">
                    <thead className="sticky top-0 border-b border-border bg-card text-[10px] uppercase text-muted-foreground">
                      <tr>
                        <th className="py-1">Страна</th>
                        <th className="py-1 text-right">Владение ($B)</th>
                        <th className="py-1 text-right">Δ 1M ($B)</th>
                        <th className="py-1 text-right">Δ 12M ($B)</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border font-mono tabular-nums">
                      {desk.tic_oecd.tic_holders.map((h) => (
                        <tr key={h.iso3}>
                          <td className="py-1 font-sans font-medium">{h.country}</td>
                          <td className="py-1 text-right font-semibold">${h.holdings_b.toFixed(1)}B</td>
                          <td className={`py-1 text-right ${h.delta_1m_b < 0 ? "text-red-500" : "text-emerald-500"}`}>
                            {h.delta_1m_b >= 0 ? "+" : ""}${h.delta_1m_b.toFixed(1)}B
                          </td>
                          <td className={`py-1 text-right ${h.delta_12m_b < 0 ? "text-red-500" : "text-emerald-500"}`}>
                            {h.delta_12m_b >= 0 ? "+" : ""}${h.delta_12m_b.toFixed(1)}B
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
